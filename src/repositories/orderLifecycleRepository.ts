import { RowDataPacket, ResultSetHeader } from 'mysql2';
import pool from '../config/db';
import { canCancel, canTransition, isShippingEligible, normalizeOrderStatus, OrderStatus } from '../utils/orderLifecycle';

type ActorType = 'customer' | 'admin' | 'system';

function numericId(value: string | number): number | null {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function isOnlineOrder(order: any): boolean {
  const reference = String(order?.order_reference || '').trim().toUpperCase();
  const paymentStatus = String(order?.payment_status || '').trim().toLowerCase();
  return !reference.startsWith('TGP-OFF-') && ['paid', 'captured'].includes(paymentStatus);
}

export function isCapturedOnlinePayment(payment: any, order: any): boolean {
  const orderReference = String(order?.order_reference || '').trim().toUpperCase();
  if (orderReference.startsWith('TGP-OFF-')) return false;
  const paymentStatus = String(payment?.payment_status || '').trim().toUpperCase();
  const paymentOrderId = payment?.order_id == null ? null : Number(payment.order_id);
  const paymentReference = String(payment?.order_reference || '').trim();
  const normalizedOrderReference = String(order?.order_reference || '').trim();
  const linksToOrder = paymentOrderId === Number(order?.id) || Boolean(paymentReference && paymentReference === normalizedOrderReference);
  return linksToOrder && ['SUCCESS', 'CAPTURED', 'PAID'].includes(paymentStatus);
}

export function validateShippingInput(input: { courierName: string; trackingNumber: string; trackingUrl?: string; estimatedDeliveryDate?: string }): {
  courierName: string;
  trackingNumber: string;
  trackingUrl: string | null;
  estimatedDeliveryDate: string | null;
} {
  const courierName = String(input?.courierName || '').trim();
  const trackingNumber = String(input?.trackingNumber || '').trim();
  const trackingUrl = String(input?.trackingUrl || '').trim();
  const estimatedDeliveryDate = String(input?.estimatedDeliveryDate || '').trim();
  if (!courierName || !trackingNumber) {
    throw Object.assign(new Error('Courier name and tracking number are required.'), { statusCode: 400 });
  }
  if (courierName.length > 100 || trackingNumber.length > 100) {
    throw Object.assign(new Error('Courier name or tracking number is too long.'), { statusCode: 400 });
  }
  if (trackingUrl) {
    try {
      const parsed = new URL(trackingUrl);
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('protocol');
    } catch {
      throw Object.assign(new Error('Tracking URL must be a valid HTTP or HTTPS URL.'), { statusCode: 400 });
    }
    if (trackingUrl.length > 2048) {
      throw Object.assign(new Error('Tracking URL is too long.'), { statusCode: 400 });
    }
  }
  if (estimatedDeliveryDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(estimatedDeliveryDate)) {
      throw Object.assign(new Error('Estimated delivery date must use YYYY-MM-DD format.'), { statusCode: 400 });
    }
    const parsed = new Date(`${estimatedDeliveryDate}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== estimatedDeliveryDate) {
      throw Object.assign(new Error('Estimated delivery date is invalid.'), { statusCode: 400 });
    }
  }
  return { courierName, trackingNumber, trackingUrl: trackingUrl || null, estimatedDeliveryDate: estimatedDeliveryDate || null };
}

async function selectOrder(connection: any, identifier: string | number, forUpdate = false): Promise<any | null> {
  const id = numericId(identifier);
  const suffix = forUpdate ? ' FOR UPDATE' : '';
  const [rows] = id
    ? await connection.query(`SELECT * FROM orders WHERE id = ? OR order_reference = ? LIMIT 1${suffix}`, [id, String(identifier).trim()])
    : await connection.query(`SELECT * FROM orders WHERE order_reference = ? LIMIT 1${suffix}`, [String(identifier).trim()]);
  return rows[0] || null;
}

async function writeHistory(connection: any, orderId: number, fromStatus: string | null, toStatus: string, actor: ActorType, actorId: number | null, reason?: string): Promise<void> {
  await connection.query(
    `INSERT INTO order_status_history (order_id, from_status, to_status, changed_by_type, changed_by_id, reason)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [orderId, fromStatus, toStatus, actor, actorId, reason || null]
  );
}


export function validateCapturedPaymentForRefund(payment: any, requestedAmount: number): number {
  const status = String(payment?.payment_status || '').toUpperCase();
  const capturedAmount = Number(payment?.amount);
  if (!payment || !['SUCCESS', 'CAPTURED', 'PAID'].includes(status) || !Number.isFinite(capturedAmount) || capturedAmount <= 0) {
    throw Object.assign(new Error('A valid captured payment is required before cancellation.'), { statusCode: 409 });
  }
  if (!Number.isFinite(requestedAmount) || requestedAmount <= 0 || requestedAmount > capturedAmount) {
    throw Object.assign(new Error('Cancellation refund amount exceeds the captured payment amount.'), { statusCode: 409 });
  }
  return capturedAmount;
}
export class OrderLifecycleRepository {
  public static async changeStatus(identifier: string | number, rawStatus: unknown, actor: ActorType, actorId: number | null): Promise<any> {
    const next = normalizeOrderStatus(rawStatus);
    if (!next) throw Object.assign(new Error('Invalid order status.'), { statusCode: 400 });

    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const order = await selectOrder(connection, identifier, true);
      if (!order) throw Object.assign(new Error('Order not found.'), { statusCode: 404 });
      if (!canTransition(order.order_status, next)) {
        throw Object.assign(new Error(`Invalid order status transition from ${order.order_status} to ${next}.`), { statusCode: 409 });
      }

      const nowFields: string[] = ['order_status = ?', 'updated_at = CURRENT_TIMESTAMP'];
      const params: any[] = [next];
      if (next === 'Delivered') {
        nowFields.push('delivered_at = CURRENT_TIMESTAMP');
      }
      await connection.query(`UPDATE orders SET ${nowFields.join(', ')} WHERE id = ?`, [...params, order.id]);
      await writeHistory(connection, Number(order.id), order.order_status || null, next, actor, actorId);
      await connection.commit();
      const updated = await selectOrder(pool, order.id);
      return updated;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  public static async cancel(identifier: string | number, actor: ActorType, actorId: number | null, reason: string, ownerId?: string): Promise<{ order: any; refundCreated: boolean; refund?: any }> {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const order = await selectOrder(connection, identifier, true);
      if (!order) throw Object.assign(new Error('Order not found.'), { statusCode: 404 });
      if (ownerId && String(order.user_id || '') !== String(ownerId)) {
        throw Object.assign(new Error('Order not found.'), { statusCode: 404 });
      }
      if (!canCancel(order.order_status)) {
        throw Object.assign(new Error('Only Pending orders can be cancelled.'), { statusCode: 409 });
      }

      const [paymentRows] = await connection.query(
        'SELECT id, transaction_id, payment_status, amount FROM payments WHERE (order_id = ? OR order_reference = ?) ORDER BY id DESC LIMIT 1 FOR UPDATE',
        [order.id, order.order_reference]
      ) as [any[], any];
      const paymentRecord: any = paymentRows[0] || null;
      const paymentStatus = String(paymentRecord?.payment_status || '').toUpperCase();
      const orderPaymentStatus = String(order.payment_status || '').toUpperCase();
      const paid = ['SUCCESS', 'CAPTURED', 'PAID'].includes(paymentStatus) || ['SUCCESS', 'CAPTURED', 'PAID'].includes(orderPaymentStatus);
      let refund: any = null;
      if (paid) {
        validateCapturedPaymentForRefund(paymentRecord, Number(order.total_price || 0));
        const key = `cancel-${order.id}`;
        const [existing] = await connection.query('SELECT * FROM refunds WHERE idempotency_key = ? LIMIT 1 FOR UPDATE', [key]) as [any[], any];
        if (existing.length > 0) {
          throw Object.assign(new Error('A cancellation refund already exists for this order.'), { statusCode: 409 });
        }
      }

      await connection.query(
        `UPDATE orders SET order_status = 'Cancelled', cancellation_reason = ?, cancelled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [reason || null, order.id]
      );

      if (paid) {
        const [itemRows] = await connection.query('SELECT product_id, quantity FROM order_items WHERE order_id = ?', [order.id]) as [any[], any];
        for (const item of itemRows) {
          await connection.query('UPDATE products SET stock_quantity = stock_quantity + ? WHERE id = ?', [Number(item.quantity), Number(item.product_id)]);
        }
        if (itemRows.length === 0 && order.product_id && order.quantity) {
          await connection.query('UPDATE products SET stock_quantity = stock_quantity + ? WHERE id = ?', [Number(order.quantity), Number(order.product_id)]);
        }
      }
      await writeHistory(connection, Number(order.id), order.order_status || null, 'Cancelled', actor, actorId, reason);

      if (paid) {
        const key = `cancel-${order.id}`;
        const [inserted] = await connection.query(
          `INSERT INTO refunds (order_id, payment_id, amount, source_type, status, gateway_name, gateway_transaction_id, idempotency_key, failure_reason, initiated_by)
           VALUES (?, ?, ?, 'cancellation', 'Initiated', ?, ?, ?, ?, ?)`,
          [order.id, paymentRecord.id, Number(order.total_price || 0), 'PayU', paymentRecord.transaction_id || null, key, 'Gateway verification required before initiation.', actorId]
        ) as [any, any];
        const [refundRows] = await connection.query('SELECT * FROM refunds WHERE id = ?', [inserted.insertId]) as [any[], any];
        refund = refundRows[0] || null;
      }
      await connection.commit();
      const [updatedRows] = await pool.query<RowDataPacket[]>('SELECT * FROM orders WHERE id = ?', [order.id]);
      return { order: updatedRows[0], refundCreated: Boolean(refund), refund };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }
  public static async saveShipping(identifier: string | number, input: { courierName: string; trackingNumber: string; trackingUrl?: string; estimatedDeliveryDate?: string }, adminId: number | null): Promise<any> {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const order = await selectOrder(connection, identifier, true);
      if (!order) throw Object.assign(new Error('Order not found.'), { statusCode: 404 });
      const [paymentRows] = await connection.query(
        'SELECT id, order_id, order_reference, payment_status, gateway_name FROM payments WHERE (order_id = ? OR order_reference = ?) ORDER BY id DESC LIMIT 1 FOR UPDATE',
        [order.id, order.order_reference]
      ) as [any[], any];
      const payment = paymentRows[0] || null;
      if (!isOnlineOrder(order) || !isCapturedOnlinePayment(payment, order)) {
        throw Object.assign(new Error('Only captured online orders can enter the shipping workflow.'), { statusCode: 409 });
      }
      if (!isShippingEligible(order.order_status) && normalizeOrderStatus(order.order_status) !== 'Shipped') {
        throw Object.assign(new Error('Only Confirmed or Processing orders can be shipped.'), { statusCode: 409 });
      }
      const shipping = validateShippingInput(input);
      await connection.query(
        `UPDATE orders SET courier_name = ?, tracking_number = ?, tracking_url = ?, estimated_delivery_date = ?,
         order_status = 'Shipped', dispatched_at = COALESCE(dispatched_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [shipping.courierName, shipping.trackingNumber, shipping.trackingUrl, shipping.estimatedDeliveryDate, order.id]
      );
      if (normalizeOrderStatus(order.order_status) !== 'Shipped') {
        await writeHistory(connection, Number(order.id), order.order_status || null, 'Shipped', 'admin', adminId);
      }
      await connection.commit();
      const [rows] = await pool.query<RowDataPacket[]>('SELECT * FROM orders WHERE id = ?', [order.id]);
      return rows[0];
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }
}
