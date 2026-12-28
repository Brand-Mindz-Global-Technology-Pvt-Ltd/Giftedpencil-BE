import { RowDataPacket, ResultSetHeader } from 'mysql2';
import pool from '../config/db';

export const ACTIVE_RETURN_STATUSES = ['Requested', 'Approved', 'Received'] as const;
export function isActiveReturnStatus(status: string): boolean {
  return (ACTIVE_RETURN_STATUSES as readonly string[]).includes(String(status));
}

export const RETURN_TRANSITIONS: Record<string, string[]> = {
  Requested: ['Approved', 'Rejected'],
  Approved: ['Received'],
  Received: ['Completed'],
  Rejected: [],
  Completed: []
};
export function canTransitionReturn(from: string, to: string): boolean {
  return RETURN_TRANSITIONS[String(from)]?.includes(String(to)) === true;
}
export function shouldRestoreReturnStock(from: string, to: string): boolean {
  return String(from) === 'Approved' && String(to) === 'Received';
}

export class ReturnRepository {
  public static async findForUser(userId: string): Promise<any[]> {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT r.*, o.order_reference, o.total_price, o.order_status, o.payment_status, o.delivered_at
       FROM returns r INNER JOIN orders o ON o.id = r.order_id
       WHERE r.user_id = ? ORDER BY r.created_at DESC`, [Number(userId)]
    );
    return rows;
  }

  public static async findAll(): Promise<any[]> {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT r.*, o.order_reference, o.customer_name, o.email, o.phone, o.total_price, o.order_status, o.payment_status, o.delivered_at
       FROM returns r INNER JOIN orders o ON o.id = r.order_id ORDER BY r.created_at DESC`
    );
    return rows;
  }

  public static async findById(id: string | number): Promise<any | null> {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT r.*, o.order_reference, o.customer_name, o.email, o.phone, o.total_price, o.order_status, o.payment_status, o.delivered_at
       FROM returns r INNER JOIN orders o ON o.id = r.order_id WHERE r.id = ? LIMIT 1`, [Number(id)]
    );
    return rows[0] || null;
  }

  public static async getOrderForReturn(orderId: number, userId: number): Promise<any | null> {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT id, order_status, delivered_at FROM orders WHERE id = ? AND user_id = ? LIMIT 1', [orderId, userId]);
    return rows[0] || null;
  }

  public static async create(input: { orderId: number; userId: number; reasonCode: string; reasonText?: string; evidencePath?: string }): Promise<any> {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [orders] = await connection.query<RowDataPacket[]>('SELECT * FROM orders WHERE id = ? AND user_id = ? FOR UPDATE', [input.orderId, input.userId]);
      const order = orders[0];
      if (!order) throw Object.assign(new Error('Order not found.'), { statusCode: 404 });
      if (String(order.order_status || '').toLowerCase() !== 'delivered') {
        throw Object.assign(new Error('Only Delivered orders can be returned.'), { statusCode: 409 });
      }
      const activeStatuses = ACTIVE_RETURN_STATUSES.map(() => '?').join(',');
      const [active] = await connection.query<RowDataPacket[]>(
        `SELECT id FROM returns WHERE order_id = ? AND status IN (${activeStatuses}) LIMIT 1`,
        [input.orderId, ...ACTIVE_RETURN_STATUSES]
      );
      if (active.length > 0) throw Object.assign(new Error('An active return already exists for this order.'), { statusCode: 409 });
      const [result] = await connection.query<ResultSetHeader>(
        `INSERT INTO returns (order_id, user_id, reason_code, reason_text, evidence_image_path) VALUES (?, ?, ?, ?, ?)`,
        [input.orderId, input.userId, input.reasonCode, input.reasonText?.trim() || null, input.evidencePath || null]
      );
      await connection.commit();
      return this.findById(result.insertId);
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  public static async updateStatus(id: string | number, status: string, adminId: number, rejectionReason?: string): Promise<any | null> {
    const allowed = new Set(['Approved', 'Rejected', 'Received', 'Completed']);
    if (!allowed.has(status)) throw Object.assign(new Error('Invalid return status.'), { statusCode: 400 });
    if (status === 'Rejected' && !String(rejectionReason || '').trim()) {
      throw Object.assign(new Error('A rejection reason is required.'), { statusCode: 400 });
    }

    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [returnRows] = await connection.query<RowDataPacket[]>(
        `SELECT r.*, o.order_reference, o.total_price FROM returns r INNER JOIN orders o ON o.id = r.order_id WHERE r.id = ? FOR UPDATE`,
        [Number(id)]
      );
      const returnRow = returnRows[0];
      if (!returnRow) {
        await connection.rollback();
        return null;
      }
      if (!canTransitionReturn(String(returnRow.status), status)) {
        throw Object.assign(new Error(`Invalid return status transition from ${returnRow.status} to ${status}.`), { statusCode: 409 });
      }

      const [orderRows] = await connection.query<RowDataPacket[]>('SELECT * FROM orders WHERE id = ? FOR UPDATE', [returnRow.order_id]);
      const order = orderRows[0];
      if (!order) throw Object.assign(new Error('Order not found.'), { statusCode: 404 });

      if (shouldRestoreReturnStock(String(returnRow.status), status)) {
        const [itemRows] = await connection.query<RowDataPacket[]>('SELECT product_id, quantity FROM order_items WHERE order_id = ? ORDER BY id ASC', [order.id]);
        const items = itemRows.length > 0 ? itemRows : (order.product_id && order.quantity ? [{ product_id: order.product_id, quantity: order.quantity }] : []);
        if (items.length === 0) throw Object.assign(new Error('No returnable order items were found.'), { statusCode: 409 });
        for (const item of items) {
          const productId = Number(item.product_id);
          const quantity = Number(item.quantity);
          if (!Number.isInteger(productId) || productId <= 0 || !Number.isInteger(quantity) || quantity <= 0) {
            throw Object.assign(new Error('Invalid returned product quantity.'), { statusCode: 409 });
          }
          const [productRows] = await connection.query<RowDataPacket[]>('SELECT id FROM products WHERE id = ? FOR UPDATE', [productId]);
          if (productRows.length === 0) throw Object.assign(new Error(`Product ${productId} was not found.`), { statusCode: 404 });
          const [stockResult] = await connection.query<ResultSetHeader>(
            'UPDATE products SET stock_quantity = stock_quantity + ? WHERE id = ?',
            [quantity, productId]
          );
          if (!stockResult.affectedRows) throw Object.assign(new Error(`Stock restoration failed for product ${productId}.`), { statusCode: 409 });
        }
      }

      if (status === 'Completed') {
        const [paymentRows] = await connection.query<RowDataPacket[]>(
          'SELECT id, transaction_id, payment_status, amount FROM payments WHERE (order_id = ? OR order_reference = ?) ORDER BY id DESC LIMIT 1 FOR UPDATE',
          [order.id, order.order_reference]
        );
        const payment = paymentRows[0] || null;
        const paymentStatus = String(payment?.payment_status || '').toUpperCase();
        const capturedAmount = Number(payment?.amount);
        const requestedAmount = Number(order.total_price);
        if (!payment || !['SUCCESS', 'CAPTURED', 'PAID'].includes(paymentStatus) || !Number.isFinite(capturedAmount) || capturedAmount <= 0) {
          throw Object.assign(new Error('A valid captured payment is required before completing a return.'), { statusCode: 409 });
        }
        if (!Number.isFinite(requestedAmount) || requestedAmount <= 0 || requestedAmount > capturedAmount) {
          throw Object.assign(new Error('Return refund amount exceeds the captured payment amount.'), { statusCode: 409 });
        }
        const key = `return-${returnRow.id}`;
        const [existingRefunds] = await connection.query<RowDataPacket[]>('SELECT * FROM refunds WHERE idempotency_key = ? LIMIT 1 FOR UPDATE', [key]);
        if (existingRefunds.length === 0) {
          await connection.query(
            `INSERT INTO refunds (order_id, return_id, payment_id, amount, source_type, status, gateway_name, gateway_transaction_id, idempotency_key, failure_reason, initiated_by)
             VALUES (?, ?, ?, ?, 'return', 'Initiated', ?, ?, ?, ?, ?)`,
            [order.id, returnRow.id, payment.id, requestedAmount, 'PayU', payment.transaction_id || null, key, 'Gateway verification required before initiation.', adminId]
          );
        }
      }

      await connection.query(
        `UPDATE returns SET status = ?, rejection_reason = ?, admin_id = ?, reviewed_at = CASE WHEN ? IN ('Approved','Rejected') THEN CURRENT_TIMESTAMP ELSE reviewed_at END,
         received_at = CASE WHEN ? = 'Received' THEN CURRENT_TIMESTAMP ELSE received_at END,
         completed_at = CASE WHEN ? = 'Completed' THEN CURRENT_TIMESTAMP ELSE completed_at END,
         updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [status, rejectionReason?.trim() || null, adminId, status, status, status, Number(id)]
      );
      await connection.commit();
      return this.findById(id);
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }
}
