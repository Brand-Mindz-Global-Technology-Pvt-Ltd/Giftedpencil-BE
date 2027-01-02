import pool from '../config/db';
import { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { isProductionEnv } from '../config/security';
import { Order } from '../types';
import { EmailService } from './emailService';

export const DEFAULT_ADMIN_ORDER_EMAIL = 'thegiftedpenciladmin@gmail.com';
const NOTIFICATION_TYPE = 'ADMIN_NEW_ORDER';
export const MAX_DELIVERY_ATTEMPTS = 5;
export const RETRY_BACKOFF_SECONDS = [60, 300, 900, 1800] as const;
export const STALE_PROCESSING_MINUTES = 5;

const inMemorySentKeys = new Set<string>();
let loggedMissingTableInProd = false;

export interface AdminOrderNotificationResult {
  sent: boolean;
  skipped?: boolean;
  reason?: string;
  messageId?: string;
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatInr(amount: unknown): string {
  const num = Number(amount || 0);
  return `₹${num.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

function formatIstDateTime(rawDate: unknown): string {
  const date = rawDate ? new Date(String(rawDate)) : new Date();
  if (Number.isNaN(date.getTime())) return String(rawDate || '');
  return `${date.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  })} IST`;
}

function resolveAdminOrdersUrl(): string {
  const rawOrigins = (process.env.FRONTEND_URL || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const httpsOrigin = rawOrigins.find((u) => u.startsWith('https://'));
  const base = (httpsOrigin || rawOrigins[0] || 'https://thegiftedpencil.com').replace(/\/+$/, '');
  return `${base}/admin/orders`;
}

function isAmbiguousDeliveryError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err || '').toLowerCase();
  return msg.includes('ambiguous') || msg.includes('data timeout') || msg.includes('after data');
}

export class OrderNotificationService {
  /**
   * Resolve configured admin recipient.
   * In production, requires explicit `ADMIN_ORDER_NOTIFICATION_EMAIL` (never silently falls back).
   */
  public static getRecipientEmail(): string | null {
    const configured = (process.env.ADMIN_ORDER_NOTIFICATION_EMAIL || '').trim();
    if (configured) {
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(configured) ? configured : null;
    }
    if (isProductionEnv()) {
      return null;
    }
    return DEFAULT_ADMIN_ORDER_EMAIL;
  }

  public static isOrderEligible(order: Order): boolean {
    if (!order || !order.id || !order.order_reference) return false;
    if (String(order.order_reference).toUpperCase().startsWith('TGP-OFF-')) return false;
    if (String(order.order_status || '').trim().toLowerCase() === 'cancelled') return false;

    const payStatus = String(order.payment_status || '').trim().toLowerCase();
    const payMethod = String(order.payment_method || '').trim().toUpperCase();

    return payStatus === 'paid' || payStatus === 'captured' || payMethod === 'COD';
  }

  public static buildNewOrderEmailContent(
    order: Order,
    options: { payuTransactionId?: string; recipientEmail?: string } = {}
  ): { to: string; subject: string; text: string; html: string } {
    const to = options.recipientEmail || this.getRecipientEmail() || '';
    const orderRef = String(order.order_reference || order.id);
    const subject = `New Order Received – ${orderRef}`;
    const orderDateIst = formatIstDateTime(order.created_at);
    const adminOrderUrl = resolveAdminOrdersUrl();

    const snapshot = order.delivery_address;
    const customerName = snapshot?.customer_name || order.customer_name || 'Customer';
    const customerEmail = snapshot?.email || order.email || 'Not provided';
    const customerPhone = snapshot?.phone || order.phone || 'Not provided';
    const shippingAddress =
      snapshot?.addressLine ||
      [order.address, snapshot?.city, snapshot?.state, snapshot?.pincode].filter(Boolean).join(', ') ||
      'Not provided';

    const items = Array.isArray(order.items) ? order.items : [];
    const payuTxnId = options.payuTransactionId || order.payment_id || '';
    const couponLine = order.coupon_code
      ? `${order.coupon_code} (-${formatInr(order.discount_amount || 0)})`
      : Number(order.discount_amount || 0) > 0
        ? `-${formatInr(order.discount_amount)}`
        : 'None';

    const textItems =
      items.length > 0
        ? items
            .map(
              (it, idx) =>
                `${idx + 1}. ${it.product_name} | Qty: ${it.quantity} | Unit: ${formatInr(it.price)} | Total: ${formatInr(it.total_price)}`
            )
            .join('\n')
        : 'No line items recorded.';

    const text = [
      `New Order Received — The Gifted Pencil`,
      ``,
      `Order Reference: ${orderRef}`,
      `Order Date & Time: ${orderDateIst}`,
      ``,
      `Customer Details:`,
      `Name: ${customerName}`,
      `Email: ${customerEmail}`,
      `Phone: ${customerPhone}`,
      `Shipping Address: ${shippingAddress}`,
      ``,
      `Items:`,
      textItems,
      ``,
      `Payment & Totals:`,
      `Subtotal: ${formatInr(order.subtotal)}`,
      `Shipping Charges: ${Number(order.shipping_fee || 0) === 0 ? 'Free (₹0.00)' : formatInr(order.shipping_fee)}`,
      `Coupon / Discount: ${couponLine}`,
      `Final Order Total: ${formatInr(order.total_price)}`,
      `Payment Method: ${order.payment_method || 'Online'}`,
      `Payment Status: ${order.payment_status || 'Paid'}`,
      `Order Status: ${order.order_status || 'Processing'}`,
      ...(payuTxnId ? [`PayU Transaction ID: ${payuTxnId}`] : []),
      ``,
      `View Orders in Admin: ${adminOrderUrl}`
    ].join('\n');

    const itemRowsHtml = items
      .map(
        (it) => `
        <tr>
          <td style="padding:10px 12px;border-bottom:1px solid #EFE4DE;font-size:13px;color:#252020;">${escapeHtml(it.product_name)}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #EFE4DE;font-size:13px;color:#4E4440;text-align:center;">${escapeHtml(it.quantity)}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #EFE4DE;font-size:13px;color:#4E4440;text-align:right;white-space:nowrap;">${escapeHtml(formatInr(it.price))}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #EFE4DE;font-size:13px;color:#7E3540;font-weight:600;text-align:right;white-space:nowrap;">${escapeHtml(formatInr(it.total_price))}</td>
        </tr>`
      )
      .join('');

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#FFF7F1;font-family:'Segoe UI',Arial,sans-serif;color:#252020;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:28px 12px;background-color:#FFF7F1;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;background-color:#FFFFFF;border-radius:12px;border:1px solid #E3CFC6;overflow:hidden;">
          <tr>
            <td style="background-color:#7E3540;padding:22px 26px;">
              <p style="margin:0 0 4px;font-size:11px;letter-spacing:1.4px;text-transform:uppercase;color:#FAECE0;">The Gifted Pencil Admin</p>
              <h1 style="margin:0;font-size:20px;font-weight:700;color:#FFFFFF;">New Order Received</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 26px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#FFF7F1;border:1px solid #E3CFC6;border-radius:8px;margin-bottom:20px;">
                <tr>
                  <td style="padding:14px 16px;font-size:13px;line-height:1.6;">
                    <div><strong>Order Reference:</strong> <span style="color:#7E3540;font-weight:700;">${escapeHtml(orderRef)}</span></div>
                    <div><strong>Order Date &amp; Time:</strong> ${escapeHtml(orderDateIst)}</div>
                    <div><strong>Payment:</strong> ${escapeHtml(order.payment_method || 'Online')} &bull; <strong>${escapeHtml(order.payment_status || 'Paid')}</strong></div>
                    <div><strong>Order Status:</strong> ${escapeHtml(order.order_status || 'Processing')}</div>
                    ${payuTxnId ? `<div><strong>PayU Transaction ID:</strong> ${escapeHtml(payuTxnId)}</div>` : ''}
                  </td>
                </tr>
              </table>

              <h2 style="margin:0 0 10px;font-size:14px;text-transform:uppercase;letter-spacing:0.6px;color:#7E3540;">Customer &amp; Shipping</h2>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="4" style="font-size:13.5px;color:#4E4440;margin-bottom:20px;">
                <tr><td style="width:130px;color:#6A5E57;"><strong>Name</strong></td><td>${escapeHtml(customerName)}</td></tr>
                <tr><td style="color:#6A5E57;"><strong>Email</strong></td><td>${escapeHtml(customerEmail)}</td></tr>
                <tr><td style="color:#6A5E57;"><strong>Phone</strong></td><td>${escapeHtml(customerPhone)}</td></tr>
                <tr><td style="color:#6A5E57;vertical-align:top;"><strong>Shipping Address</strong></td><td>${escapeHtml(shippingAddress)}</td></tr>
              </table>

              <h2 style="margin:0 0 10px;font-size:14px;text-transform:uppercase;letter-spacing:0.6px;color:#7E3540;">Order Items</h2>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #E3CFC6;border-radius:8px;border-collapse:collapse;margin-bottom:20px;">
                <thead>
                  <tr style="background-color:#7E3540;color:#FFFFFF;font-size:12px;text-align:left;">
                    <th style="padding:10px 12px;">Product</th>
                    <th style="padding:10px 12px;text-align:center;">Qty</th>
                    <th style="padding:10px 12px;text-align:right;">Unit Price</th>
                    <th style="padding:10px 12px;text-align:right;">Total</th>
                  </tr>
                </thead>
                <tbody>${itemRowsHtml}</tbody>
              </table>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="5" style="font-size:13.5px;color:#4E4440;margin-bottom:24px;">
                <tr><td>Subtotal</td><td align="right">${escapeHtml(formatInr(order.subtotal))}</td></tr>
                <tr><td>Shipping Charges</td><td align="right">${Number(order.shipping_fee || 0) === 0 ? 'Free' : escapeHtml(formatInr(order.shipping_fee))}</td></tr>
                <tr><td>Coupon / Discount</td><td align="right">${escapeHtml(couponLine)}</td></tr>
                <tr>
                  <td style="padding-top:10px;border-top:1px solid #E3CFC6;font-size:15px;font-weight:700;color:#7E3540;">Final Order Total</td>
                  <td align="right" style="padding-top:10px;border-top:1px solid #E3CFC6;font-size:16px;font-weight:700;color:#7E3540;">${escapeHtml(formatInr(order.total_price))}</td>
                </tr>
              </table>

              <div style="text-align:center;">
                <a href="${escapeHtml(adminOrderUrl)}" style="display:inline-block;background-color:#7E3540;color:#FFFFFF;text-decoration:none;font-size:14px;font-weight:600;padding:12px 26px;border-radius:8px;">
                  View Order
                </a>
              </div>
            </td>
          </tr>
          <tr>
            <td style="background-color:#FAF3EF;padding:14px 26px;text-align:center;border-top:1px solid #E3CFC6;font-size:12px;color:#6A5E57;">
              The Gifted Pencil &bull; Automated Order Notification
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

    return { to, subject, text, html };
  }

  public static computeRetryDelaySeconds(attempts: number): number | null {
    if (attempts >= MAX_DELIVERY_ATTEMPTS) {
      return null;
    }
    const idx = Math.min(Math.max(attempts - 1, 0), RETRY_BACKOFF_SECONDS.length - 1);
    return RETRY_BACKOFF_SECONDS[idx];
  }

  /**
   * Enqueue a durable `PENDING` notification inside the order commit transaction
   * using a SAVEPOINT so outbox issues can never roll back a committed order.
   */
  public static async enqueueInTransaction(
    connection: PoolConnection,
    order: {
      id: number | string;
      order_reference: string;
      payment_method?: string;
      payment_status?: string;
      order_status?: string;
    }
  ): Promise<'ENQUEUED' | 'SKIPPED' | 'UNAVAILABLE'> {
    if (!this.isOrderEligible(order as Order)) {
      return 'SKIPPED';
    }
    const recipient = this.getRecipientEmail();
    if (!recipient) {
      return 'SKIPPED';
    }

    const orderId = Number(order.id);
    if (!Number.isFinite(orderId) || orderId <= 0) {
      return 'SKIPPED';
    }

    try {
      await connection.query('SAVEPOINT admin_notif_outbox');
      await connection.query(
        `INSERT IGNORE INTO admin_order_notifications (
          order_id, order_reference, notification_type, recipient_email, status, attempts, next_retry_at
        ) VALUES (?, ?, ?, ?, 'PENDING', 0, CURRENT_TIMESTAMP)`,
        [orderId, String(order.order_reference), NOTIFICATION_TYPE, recipient]
      );
      await connection.query('RELEASE SAVEPOINT admin_notif_outbox');
      return 'ENQUEUED';
    } catch (err: any) {
      try {
        await connection.query('ROLLBACK TO SAVEPOINT admin_notif_outbox');
        await connection.query('RELEASE SAVEPOINT admin_notif_outbox');
      } catch {
        // Ignore savepoint cleanup error
      }
      if (err?.code === 'ER_NO_SUCH_TABLE') {
        if (isProductionEnv() && !loggedMissingTableInProd) {
          loggedMissingTableInProd = true;
          console.warn('[OrderNotification] admin_order_notifications table missing; durable outbox enqueue skipped.');
        }
        return 'UNAVAILABLE';
      }
      console.error(`[OrderNotification] Outbox enqueue failed for ${order.order_reference}:`, err?.message || err);
      return 'UNAVAILABLE';
    }
  }

  /**
   * Mark stale `PROCESSING` rows as `AMBIGUOUS` instead of resending them,
   * preventing duplicate emails when a process crashes mid-SMTP.
   */
  public static async markStaleProcessingAsAmbiguous(staleMinutes = STALE_PROCESSING_MINUTES): Promise<number> {
    try {
      const [res] = await pool.query<ResultSetHeader>(
        `UPDATE admin_order_notifications
         SET status = 'AMBIGUOUS',
             last_error = COALESCE(last_error, 'STALE_PROCESSING_TIMEOUT: Worker or process stopped before SMTP outcome was recorded'),
             next_retry_at = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE status = 'PROCESSING'
           AND updated_at <= DATE_SUB(CURRENT_TIMESTAMP, INTERVAL ? MINUTE)`,
        [staleMinutes]
      );
      return Number(res?.affectedRows || 0);
    } catch (err: any) {
      if (err?.code === 'ER_NO_SUCH_TABLE') {
        return 0;
      }
      throw err;
    }
  }

  public static async fetchDueNotifications(
    limit = 10
  ): Promise<Array<{ id: number; order_id: number; order_reference: string; status: string; attempts: number }>> {
    try {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT id, order_id, order_reference, status, attempts
         FROM admin_order_notifications
         WHERE notification_type = ?
           AND (
             status = 'PENDING'
             OR (
               status = 'FAILED'
               AND attempts < ?
               AND (next_retry_at IS NULL OR next_retry_at <= CURRENT_TIMESTAMP)
             )
           )
         ORDER BY created_at ASC
         LIMIT ?`,
        [NOTIFICATION_TYPE, MAX_DELIVERY_ATTEMPTS, limit]
      );
      return rows.map((r) => ({
        id: Number(r.id),
        order_id: Number(r.order_id),
        order_reference: String(r.order_reference),
        status: String(r.status),
        attempts: Number(r.attempts || 0)
      }));
    } catch (err: any) {
      if (err?.code === 'ER_NO_SUCH_TABLE') {
        if (isProductionEnv() && !loggedMissingTableInProd) {
          loggedMissingTableInProd = true;
          console.warn('[OrderNotification] admin_order_notifications table missing; background worker idle.');
        }
        return [];
      }
      throw err;
    }
  }

  public static async markTerminalIneligible(orderId: number, reason: string): Promise<void> {
    try {
      await pool.query(
        `UPDATE admin_order_notifications
         SET status = 'FAILED',
             last_error = ?,
             next_retry_at = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE order_id = ? AND notification_type = ?`,
        [reason.slice(0, 450), orderId, NOTIFICATION_TYPE]
      );
    } catch {
      // Do not throw from worker cleanup
    }
  }

  private static async tryAtomicClaimExisting(orderId: number): Promise<number | null> {
    const [upd] = await pool.query<ResultSetHeader>(
      `UPDATE admin_order_notifications
       SET status = 'PROCESSING',
           attempts = attempts + 1,
           next_retry_at = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE order_id = ?
         AND notification_type = ?
         AND (
           status = 'PENDING'
           OR (
             status = 'FAILED'
             AND attempts < ?
             AND (next_retry_at IS NULL OR next_retry_at <= CURRENT_TIMESTAMP)
           )
         )`,
      [orderId, NOTIFICATION_TYPE, MAX_DELIVERY_ATTEMPTS]
    );
    if (upd.affectedRows !== 1) {
      return null;
    }
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT attempts FROM admin_order_notifications WHERE order_id = ? AND notification_type = ? LIMIT 1`,
      [orderId, NOTIFICATION_TYPE]
    );
    return Number(rows[0]?.attempts || 1);
  }

  /**
   * Atomically claim durable idempotency slot in `admin_order_notifications`.
   * Claims `PENDING` or due `FAILED` rows via conditional UPDATE; never resends `PROCESSING` or `AMBIGUOUS`.
   * In production, if the durable table does not exist, returns `'UNAVAILABLE'` so delivery is safely disabled.
   */
  private static async claimNotificationSlot(
    orderId: number,
    orderReference: string,
    recipient: string
  ): Promise<{ mode: 'CLAIMED' | 'SKIP' | 'UNAVAILABLE' | 'MEMORY_FALLBACK'; attempts: number }> {
    const memKey = `${orderId}:${NOTIFICATION_TYPE}`;
    try {
      const claimedAttempts = await this.tryAtomicClaimExisting(orderId);
      if (claimedAttempts !== null) {
        return { mode: 'CLAIMED', attempts: claimedAttempts };
      }

      const [existingRows] = await pool.query<RowDataPacket[]>(
        `SELECT status FROM admin_order_notifications WHERE order_id = ? AND notification_type = ? LIMIT 1`,
        [orderId, NOTIFICATION_TYPE]
      );
      if (existingRows.length > 0) {
        return { mode: 'SKIP', attempts: 0 };
      }

      try {
        await pool.query<ResultSetHeader>(
          `INSERT INTO admin_order_notifications (
            order_id, order_reference, notification_type, recipient_email, status, attempts
          ) VALUES (?, ?, ?, ?, 'PROCESSING', 1)`,
          [orderId, orderReference, NOTIFICATION_TYPE, recipient]
        );
        return { mode: 'CLAIMED', attempts: 1 };
      } catch (insertErr: any) {
        if (insertErr?.code === 'ER_DUP_ENTRY') {
          const retryAttempts = await this.tryAtomicClaimExisting(orderId);
          return retryAttempts !== null
            ? { mode: 'CLAIMED', attempts: retryAttempts }
            : { mode: 'SKIP', attempts: 0 };
        }
        throw insertErr;
      }
    } catch (err: any) {
      if (err?.code === 'ER_NO_SUCH_TABLE') {
        if (isProductionEnv()) {
          return { mode: 'UNAVAILABLE', attempts: 0 };
        }
        if (inMemorySentKeys.has(memKey)) return { mode: 'SKIP', attempts: 0 };
        inMemorySentKeys.add(memKey);
        return { mode: 'MEMORY_FALLBACK', attempts: 1 };
      }
      throw err;
    }
  }

  /**
   * Send admin notification after order transaction commit.
   * Never throws or rolls back order/payment state on SMTP failure.
   */
  public static async notifyNewOrder(
    order: Order,
    options: { payuTransactionId?: string } = {}
  ): Promise<AdminOrderNotificationResult> {
    if (!this.isOrderEligible(order)) {
      return { sent: false, skipped: true, reason: 'ORDER_NOT_ELIGIBLE' };
    }

    const recipient = this.getRecipientEmail();
    if (!recipient) {
      console.warn(`[OrderNotification] Skipped admin email for ${order.order_reference}: ADMIN_ORDER_NOTIFICATION_EMAIL is not configured.`);
      return { sent: false, skipped: true, reason: 'ADMIN_RECIPIENT_NOT_CONFIGURED' };
    }

    const orderId = Number(order.id);
    const orderRef = String(order.order_reference);
    let mode: 'CLAIMED' | 'SKIP' | 'UNAVAILABLE' | 'MEMORY_FALLBACK' = 'SKIP';
    let claimedAttempts = 1;

    try {
      const claim = await this.claimNotificationSlot(orderId, orderRef, recipient);
      mode = claim.mode;
      claimedAttempts = claim.attempts;

      if (mode === 'SKIP') {
        return { sent: false, skipped: true, reason: 'ALREADY_SENT_OR_IN_PROGRESS' };
      }
      if (mode === 'UNAVAILABLE') {
        console.warn(`[OrderNotification] Disabled in production for ${orderRef}: durable outbox table admin_order_notifications is unavailable.`);
        return { sent: false, skipped: true, reason: 'DURABLE_OUTBOX_UNAVAILABLE' };
      }

      if (!EmailService.isConfigured()) {
        if (mode === 'CLAIMED') {
          const delaySec = this.computeRetryDelaySeconds(claimedAttempts);
          await pool.query(
            delaySec !== null
              ? `UPDATE admin_order_notifications
                 SET status = 'FAILED',
                     last_error = 'SMTP_NOT_CONFIGURED',
                     next_retry_at = DATE_ADD(CURRENT_TIMESTAMP, INTERVAL ? SECOND),
                     updated_at = CURRENT_TIMESTAMP
                 WHERE order_id = ? AND notification_type = ?`
              : `UPDATE admin_order_notifications
                 SET status = 'FAILED',
                     last_error = 'SMTP_NOT_CONFIGURED',
                     next_retry_at = NULL,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE order_id = ? AND notification_type = ?`,
            delaySec !== null ? [delaySec, orderId, NOTIFICATION_TYPE] : [orderId, NOTIFICATION_TYPE]
          );
        } else {
          inMemorySentKeys.delete(`${orderId}:${NOTIFICATION_TYPE}`);
        }
        console.warn(`[OrderNotification] Skipped admin email for ${orderRef}: SMTP not configured.`);
        return { sent: false, skipped: true, reason: 'SMTP_NOT_CONFIGURED' };
      }

      const emailPayload = this.buildNewOrderEmailContent(order, { ...options, recipientEmail: recipient });
      const sendResult = await EmailService.sendEmail(emailPayload);

      if (mode === 'CLAIMED') {
        await pool.query(
          `UPDATE admin_order_notifications
           SET status = 'SENT',
               message_id = ?,
               last_error = NULL,
               next_retry_at = NULL,
               sent_at = CURRENT_TIMESTAMP,
               updated_at = CURRENT_TIMESTAMP
           WHERE order_id = ? AND notification_type = ?`,
          [sendResult.messageId, orderId, NOTIFICATION_TYPE]
        );
      }

      console.log(`[OrderNotification] Admin email sent for ${orderRef} (${sendResult.messageId}).`);
      return { sent: true, messageId: sendResult.messageId };
    } catch (err: unknown) {
      const safeErr = (err instanceof Error ? err.message : 'SMTP delivery failed').slice(0, 450);
      const ambiguous = isAmbiguousDeliveryError(err);

      if (mode === 'CLAIMED') {
        try {
          if (ambiguous) {
            await pool.query(
              `UPDATE admin_order_notifications
               SET status = 'AMBIGUOUS',
                   last_error = ?,
                   next_retry_at = NULL,
                   updated_at = CURRENT_TIMESTAMP
               WHERE order_id = ? AND notification_type = ?`,
              [safeErr, orderId, NOTIFICATION_TYPE]
            );
          } else {
            const delaySec = this.computeRetryDelaySeconds(claimedAttempts);
            await pool.query(
              delaySec !== null
                ? `UPDATE admin_order_notifications
                   SET status = 'FAILED',
                       last_error = ?,
                       next_retry_at = DATE_ADD(CURRENT_TIMESTAMP, INTERVAL ? SECOND),
                       updated_at = CURRENT_TIMESTAMP
                   WHERE order_id = ? AND notification_type = ?`
                : `UPDATE admin_order_notifications
                   SET status = 'FAILED',
                       last_error = ?,
                       next_retry_at = NULL,
                       updated_at = CURRENT_TIMESTAMP
                   WHERE order_id = ? AND notification_type = ?`,
              delaySec !== null ? [safeErr, delaySec, orderId, NOTIFICATION_TYPE] : [safeErr, orderId, NOTIFICATION_TYPE]
            );
          }
        } catch {
          // Do not throw from notification handler
        }
      } else if (!ambiguous) {
        inMemorySentKeys.delete(`${orderId}:${NOTIFICATION_TYPE}`);
      }

      console.error(`[OrderNotification] Delivery failed for ${orderRef}: ${safeErr}`);
      return { sent: false, reason: ambiguous ? 'AMBIGUOUS_DELIVERY' : 'DELIVERY_FAILED' };
    }
  }
}
