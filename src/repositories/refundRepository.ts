import { RowDataPacket, ResultSetHeader } from 'mysql2';
import pool from '../config/db';

export function validateGatewayCompletion(status: 'Completed' | 'Failed', gatewayConfirmed: boolean, gatewayRequestId?: string, gatewayTransactionId?: string, failureReason?: string): void {
  if (status === 'Completed') {
    throw Object.assign(new Error('Refund completion is unavailable until independently verified gateway confirmation is implemented.'), { statusCode: 503 });
  }
  if (status === 'Failed' && !String(failureReason || '').trim()) {
    throw Object.assign(new Error('A failure reason is required for a failed refund.'), { statusCode: 400 });
  }
}

export class RefundRepository {
  public static async findAll(): Promise<any[]> {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT r.*, o.order_reference, o.customer_name, o.email, o.payment_status, o.payment_id
       FROM refunds r INNER JOIN orders o ON o.id = r.order_id ORDER BY r.created_at DESC`
    );
    return rows;
  }

  public static async findAllForUser(userId: string): Promise<any[]> {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT r.*, o.order_reference FROM refunds r INNER JOIN orders o ON o.id = r.order_id WHERE o.user_id = ? ORDER BY r.created_at DESC`,
      [Number(userId)]
    );
    return rows;
  }

  public static async findForUser(id: string | number, userId: string): Promise<any | null> {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT r.*, o.order_reference FROM refunds r INNER JOIN orders o ON o.id = r.order_id WHERE r.id = ? AND o.user_id = ? LIMIT 1`,
      [Number(id), Number(userId)]
    );
    return rows[0] || null;
  }

  public static async initiate(id: string | number, adminId: number): Promise<any> {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [refundRows] = await connection.query<RowDataPacket[]>('SELECT * FROM refunds WHERE id = ? FOR UPDATE', [Number(id)]);
      const refund = refundRows[0];
      if (!refund) throw Object.assign(new Error('Refund not found.'), { statusCode: 404 });
      if (refund.status === 'Completed') return refund;
      if (refund.status === 'Processing') throw Object.assign(new Error('Refund is already processing.'), { statusCode: 409 });
      const [paymentRows] = await connection.query<RowDataPacket[]>(
        `SELECT p.*, o.total_price FROM payments p LEFT JOIN orders o ON o.id = p.order_id WHERE p.id = ? FOR UPDATE`, [refund.payment_id]
      );
      const payment = paymentRows[0];
      if (!payment || !['SUCCESS', 'CAPTURED', 'PAID'].includes(String(payment.payment_status || '').toUpperCase())) {
        throw Object.assign(new Error('A captured payment is required before refund initiation.'), { statusCode: 409 });
      }
      if (Number(refund.amount) <= 0 || Number(refund.amount) > Number(payment.amount || payment.total_price || 0)) {
        throw Object.assign(new Error('Refund amount exceeds the captured payment amount.'), { statusCode: 409 });
      }
      throw Object.assign(new Error('PayU refund initiation is unavailable until the merchant refund contract and credentials are verified.'), { statusCode: 503 });
      await connection.query(
        `UPDATE refunds SET status = 'Processing', gateway_name = COALESCE(gateway_name, 'PayU'), failure_reason = NULL, initiated_by = ?, initiated_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [adminId, refund.id]
      );
      await connection.commit();
      const [rows] = await pool.query<RowDataPacket[]>('SELECT * FROM refunds WHERE id = ?', [refund.id]);
      return rows[0];
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  public static async markGatewayResult(id: string | number, status: 'Completed' | 'Failed', gatewayRequestId?: string, gatewayTransactionId?: string, failureReason?: string, gatewayConfirmed = false): Promise<any | null> {
    validateGatewayCompletion(status, gatewayConfirmed, gatewayRequestId, gatewayTransactionId, failureReason);
    const [result] = await pool.query<ResultSetHeader>(
      `UPDATE refunds SET status = ?, gateway_request_id = COALESCE(?, gateway_request_id), gateway_transaction_id = COALESCE(?, gateway_transaction_id), failure_reason = ?, completed_at = CASE WHEN ? = 'Completed' THEN CURRENT_TIMESTAMP ELSE completed_at END, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [status, gatewayRequestId || null, gatewayTransactionId || null, failureReason || null, status, Number(id)]
    );
    if (!result.affectedRows) return null;
    const [rows] = await pool.query<RowDataPacket[]>('SELECT * FROM refunds WHERE id = ?', [Number(id)]);
    return rows[0] || null;
  }
}
