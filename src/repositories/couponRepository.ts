import pool from '../config/db';
import { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { NormalizedCouponPayload } from '../validators/couponValidator';

/**
 * Expected MySQL Schema (Deferred — NOT created yet):
 *
 * 1. `coupons`:
 *    - id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY
 *    - code VARCHAR(32) NOT NULL UNIQUE
 *    - discount_type ENUM('percentage', 'fixed') NOT NULL
 *    - discount_value DECIMAL(10, 2) NOT NULL
 *    - min_order_amount DECIMAL(10, 2) NOT NULL DEFAULT 0.00
 *    - max_discount_amount DECIMAL(10, 2) NULL
 *    - starts_at DATETIME NULL
 *    - expires_at DATETIME NOT NULL
 *    - usage_limit INT NULL
 *    - per_user_limit INT NULL
 *    - used_count INT NOT NULL DEFAULT 0
 *    - is_active TINYINT(1) NOT NULL DEFAULT 1
 *    - created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
 *    - updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
 *    - INDEX idx_coupons_active_expiry (is_active, expires_at)
 *
 * 2. `coupon_usage`:
 *    - id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY
 *    - coupon_id INT UNSIGNED NOT NULL (FK -> coupons.id, ON DELETE RESTRICT)
 *    - user_id INT UNSIGNED NULL (FK -> users.id)
 *    - order_id INT NOT NULL UNIQUE (signed; FK -> orders.id, prevents duplicate recording)
 *    - discount_applied DECIMAL(10, 2) NOT NULL
 *    - used_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
 *    - INDEX idx_coupon_usage_coupon_user (coupon_id, user_id)
 *
 * 3. `orders` additions:
 *    - coupon_id INT UNSIGNED NULL (FK -> coupons.id, ON DELETE RESTRICT)
 *    - coupon_code VARCHAR(32) NULL
 */

export interface CouponRecord {
  id: number;
  code: string;
  discount_type: 'percentage' | 'fixed' | 'shipping';
  shipping_discount_method: 'fixed' | 'percentage' | 'free_shipping' | null;
  discount_value: number;
  min_order_amount: number;
  max_discount_amount: number | null;
  starts_at: string | null;
  expires_at: string;
  usage_limit: number | null;
  per_user_limit: number | null;
  used_count: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface ListCouponsParams {
  search?: string;
  is_active?: boolean;
  page?: number;
  limit?: number;
}

export function isMissingCouponSchemaError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: string; errno?: number };
  return (
    err.code === 'ER_NO_SUCH_TABLE' ||
    err.code === 'ER_BAD_FIELD_ERROR' ||
    err.errno === 1146 ||
    err.errno === 1054
  );
}

export function wrapSchemaUnavailableError(error: unknown): never {
  if (isMissingCouponSchemaError(error)) {
    const err: any = new Error(
      'Coupon service is unavailable because the required coupon database tables have not been provisioned yet.'
    );
    err.statusCode = 503;
    err.code = 'COUPON_SCHEMA_UNAVAILABLE';
    throw err;
  }
  throw error;
}

const COUPON_SELECT_COLUMNS = `
  id,
  code,
  discount_type,
  shipping_discount_method,
  discount_value,
  min_order_amount,
  max_discount_amount,
  DATE_FORMAT(starts_at, '%Y-%m-%dT%H:%i:%sZ') AS starts_at,
  DATE_FORMAT(expires_at, '%Y-%m-%dT%H:%i:%sZ') AS expires_at,
  usage_limit,
  per_user_limit,
  used_count,
  is_active,
  created_at,
  updated_at
`.trim();

function mapUtcDateTime(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  const raw = String(value).trim();
  if (!raw) return null;

  const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw);
  const normalized = hasTimezone
    ? raw
    : `${raw.includes('T') ? raw : raw.replace(' ', 'T')}Z`;
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function mapRowToCoupon(row: RowDataPacket): CouponRecord {
  const expiresAt = mapUtcDateTime(row.expires_at);
  return {
    id: Number(row.id),
    code: String(row.code),
    discount_type: row.discount_type === 'fixed' || row.discount_type === 'shipping' ? row.discount_type : 'percentage',
    shipping_discount_method: ['fixed', 'percentage', 'free_shipping'].includes(String(row.shipping_discount_method)) ? row.shipping_discount_method : null,
    discount_value: Number(row.discount_value),
    min_order_amount: Number(row.min_order_amount || 0),
    max_discount_amount: row.max_discount_amount !== null ? Number(row.max_discount_amount) : null,
    starts_at: mapUtcDateTime(row.starts_at),
    expires_at: expiresAt ?? new Date(row.expires_at).toISOString(),
    usage_limit: row.usage_limit !== null ? Number(row.usage_limit) : null,
    per_user_limit: row.per_user_limit !== null ? Number(row.per_user_limit) : null,
    used_count: Number(row.used_count || 0),
    is_active: Boolean(row.is_active),
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString()
  };
}

export class CouponRepository {
  public static async listCoupons(params: ListCouponsParams = {}): Promise<{
    coupons: CouponRecord[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(params.limit) || 20));
    const offset = (page - 1) * limit;

    const conditions: string[] = [];
    const values: any[] = [];

    if (params.search && params.search.trim()) {
      conditions.push('code LIKE ?');
      values.push(`%${params.search.trim().toUpperCase()}%`);
    }

    if (params.is_active !== undefined) {
      conditions.push('is_active = ?');
      values.push(params.is_active ? 1 : 0);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    try {
      const [countRows] = await pool.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS total FROM coupons ${whereClause}`,
        values
      );
      const total = Number(countRows[0]?.total || 0);

      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT ${COUPON_SELECT_COLUMNS} FROM coupons ${whereClause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        [...values, limit, offset]
      );

      return {
        coupons: rows.map(mapRowToCoupon),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit))
      };
    } catch (error) {
      wrapSchemaUnavailableError(error);
    }
  }

  public static async findById(id: number): Promise<CouponRecord | null> {
    try {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT ${COUPON_SELECT_COLUMNS} FROM coupons WHERE id = ? LIMIT 1`,
        [id]
      );
      return rows.length > 0 ? mapRowToCoupon(rows[0]) : null;
    } catch (error) {
      wrapSchemaUnavailableError(error);
    }
  }

  public static async findByCode(code: string): Promise<CouponRecord | null> {
    try {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT ${COUPON_SELECT_COLUMNS} FROM coupons WHERE code = ? LIMIT 1`,
        [code.trim().toUpperCase()]
      );
      return rows.length > 0 ? mapRowToCoupon(rows[0]) : null;
    } catch (error) {
      wrapSchemaUnavailableError(error);
    }
  }

  public static async createCoupon(data: NormalizedCouponPayload): Promise<CouponRecord> {
    try {
      const [result] = await pool.query<ResultSetHeader>(
        `INSERT INTO coupons (
          code, discount_type, shipping_discount_method, discount_value, min_order_amount,
          max_discount_amount, starts_at, expires_at,
          usage_limit, per_user_limit, is_active
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          data.code,
          data.discount_type,
          data.shipping_discount_method,
          data.discount_value,
          data.min_order_amount,
          data.max_discount_amount,
          data.starts_at,
          data.expires_at,
          data.usage_limit,
          data.per_user_limit,
          data.is_active ? 1 : 0
        ]
      );

      const created = await this.findById(result.insertId);
      if (!created) {
        throw new Error('Failed to retrieve created coupon.');
      }
      return created;
    } catch (error: any) {
      if (error?.code === 'ER_DUP_ENTRY' || error?.errno === 1062) {
        const dupErr: any = new Error('A coupon with this code already exists.');
        dupErr.statusCode = 409;
        throw dupErr;
      }
      wrapSchemaUnavailableError(error);
    }
  }

  public static async updateCoupon(
    id: number,
    data: Partial<NormalizedCouponPayload>
  ): Promise<CouponRecord | null> {
    const fields: string[] = [];
    const values: any[] = [];

    if (data.code !== undefined) {
      fields.push('code = ?');
      values.push(data.code);
    }
    if (data.discount_type !== undefined) {
      fields.push('discount_type = ?');
      values.push(data.discount_type);
    }
    if (data.shipping_discount_method !== undefined) {
      fields.push('shipping_discount_method = ?');
      values.push(data.shipping_discount_method);
    }
    if (data.discount_value !== undefined) {
      fields.push('discount_value = ?');
      values.push(data.discount_value);
    }
    if (data.min_order_amount !== undefined) {
      fields.push('min_order_amount = ?');
      values.push(data.min_order_amount);
    }
    if (data.max_discount_amount !== undefined) {
      fields.push('max_discount_amount = ?');
      values.push(data.max_discount_amount);
    }
    if (data.starts_at !== undefined) {
      fields.push('starts_at = ?');
      values.push(data.starts_at);
    }
    if (data.expires_at !== undefined) {
      fields.push('expires_at = ?');
      values.push(data.expires_at);
    }
    if (data.usage_limit !== undefined) {
      fields.push('usage_limit = ?');
      values.push(data.usage_limit);
    }
    if (data.per_user_limit !== undefined) {
      fields.push('per_user_limit = ?');
      values.push(data.per_user_limit);
    }
    if (data.is_active !== undefined) {
      fields.push('is_active = ?');
      values.push(data.is_active ? 1 : 0);
    }

    if (fields.length === 0) {
      return this.findById(id);
    }

    values.push(id);

    try {
      const [result] = await pool.query<ResultSetHeader>(
        `UPDATE coupons SET ${fields.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        values
      );
      if (result.affectedRows === 0) return null;
      return this.findById(id);
    } catch (error: any) {
      if (error?.code === 'ER_DUP_ENTRY' || error?.errno === 1062) {
        const dupErr: any = new Error('A coupon with this code already exists.');
        dupErr.statusCode = 409;
        throw dupErr;
      }
      wrapSchemaUnavailableError(error);
    }
  }

  public static async updateStatus(id: number, isActive: boolean): Promise<CouponRecord | null> {
    try {
      const [result] = await pool.query<ResultSetHeader>(
        'UPDATE coupons SET is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
        [isActive ? 1 : 0, id]
      );
      if (result.affectedRows === 0) return null;
      return this.findById(id);
    } catch (error) {
      wrapSchemaUnavailableError(error);
    }
  }

  public static async countUserUsage(couponId: number, userId: number): Promise<number> {
    try {
      const [rows] = await pool.query<RowDataPacket[]>(
        'SELECT COUNT(*) AS usage_count FROM coupon_usage WHERE coupon_id = ? AND user_id = ?',
        [couponId, userId]
      );
      return Number(rows[0]?.usage_count || 0);
    } catch (error) {
      wrapSchemaUnavailableError(error);
    }
  }

  /**
   * Atomically record coupon usage inside an active MySQL transaction
   * ONLY when an order transitions to 'Paid' for the first time.
   * Protected by:
   * - SELECT ... FOR UPDATE on coupons row
   * - UNIQUE(order_id) on coupon_usage to prevent webhook/verify double-counting
   * - Any recording or limit failure is propagated so the surrounding payment transaction rolls back
   */
  public static async recordUsageInTransaction(
    connection: PoolConnection,
    params: {
      couponId: number;
      userId: number | null;
      orderId: number;
      discountApplied: number;
    }
  ): Promise<void> {
    try {
      const [existingUsage] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM coupon_usage WHERE order_id = ? LIMIT 1',
        [params.orderId]
      );
      if (existingUsage.length > 0) {
        return; // Idempotent: already recorded for this order
      }

      const [couponRows] = await connection.query<RowDataPacket[]>(
        'SELECT id, usage_limit, per_user_limit, used_count FROM coupons WHERE id = ? FOR UPDATE',
        [params.couponId]
      );

      if (couponRows.length === 0) {
        const error: any = new Error('Applied coupon no longer exists while recording usage.');
        error.code = 'COUPON_MISSING_ON_PAID_ORDER';
        throw error;
      }

      // Re-check after acquiring the coupon row lock so concurrent retries for the same
      // order remain idempotent after the first transaction commits.
      const [lockedExistingUsage] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM coupon_usage WHERE order_id = ? LIMIT 1',
        [params.orderId]
      );
      if (lockedExistingUsage.length > 0) {
        return;
      }

      const coupon = couponRows[0];
      const usageLimitExceeded =
        coupon.usage_limit !== null && Number(coupon.used_count) >= Number(coupon.usage_limit);

      let perUserLimitExceeded = false;
      if (coupon.per_user_limit !== null && params.userId) {
        const [userUsageRows] = await connection.query<RowDataPacket[]>(
          'SELECT COUNT(*) AS cnt FROM coupon_usage WHERE coupon_id = ? AND user_id = ?',
          [params.couponId, params.userId]
        );
        perUserLimitExceeded = Number(userUsageRows[0]?.cnt || 0) >= Number(coupon.per_user_limit);
      }

      if (usageLimitExceeded || perUserLimitExceeded) {
        console.warn('COUPON_LIMIT_CONCURRENT_OVERFLOW', {
          couponId: params.couponId,
          orderId: params.orderId,
          userId: params.userId,
          usedCount: Number(coupon.used_count),
          usageLimit: coupon.usage_limit !== null ? Number(coupon.usage_limit) : null,
          perUserLimit: coupon.per_user_limit !== null ? Number(coupon.per_user_limit) : null,
          usageLimitExceeded,
          perUserLimitExceeded
        });
        const error: any = new Error('Coupon usage limit was reached before payment completion.');
        error.code = 'COUPON_USAGE_LIMIT_REACHED';
        throw error;
      }

      await connection.query('SAVEPOINT coupon_usage_record');
      let savepointActive = true;

      try {
        await connection.query<ResultSetHeader>(
          `UPDATE coupons
           SET used_count = used_count + 1,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          [params.couponId]
        );

        await connection.query(
          `INSERT INTO coupon_usage (coupon_id, user_id, order_id, discount_applied)
           VALUES (?, ?, ?, ?)`,
          [params.couponId, params.userId, params.orderId, params.discountApplied]
        );

        await connection.query('RELEASE SAVEPOINT coupon_usage_record');
        savepointActive = false;
      } catch (writeError: any) {
        if (savepointActive) {
          try {
            await connection.query('ROLLBACK TO SAVEPOINT coupon_usage_record');
            await connection.query('RELEASE SAVEPOINT coupon_usage_record');
          } catch (rollbackError: any) {
            console.error('COUPON_USAGE_SAVEPOINT_ROLLBACK_ERROR', {
              couponId: params.couponId,
              orderId: params.orderId,
              userId: params.userId,
              code: rollbackError?.code,
              message: rollbackError?.message
            });
          }
        }
        throw writeError;
      }
    } catch (error: any) {
      if (error?.code === 'ER_DUP_ENTRY' || error?.errno === 1062) {
        return; // Idempotent: concurrent insert already recorded for this order
      }
      console.error('COUPON_USAGE_RECORD_ERROR', {
        couponId: params.couponId,
        orderId: params.orderId,
        userId: params.userId,
        discountApplied: params.discountApplied,
        code: error?.code,
        message: error?.message
      });
      throw error;
    }
  }
}
