import crypto from 'crypto';
import pool from '../config/db';
import { RowDataPacket } from 'mysql2';
import { CartIdentity } from '../repositories/cartRepository';
import { OrderRepository } from '../repositories/orderRepository';
import { PaymentRepository } from '../repositories/paymentRepository';
import { OrderService } from '../services/orderService';
import { CouponService } from '../services/couponService';
import { Order } from '../types';
import { getPayuPaymentLinksConfig, getPayuWebhookConfig, PayuPaymentLinksConfig } from './payuConfig';
import { verifyPayuWebhookHash, PayuWebhookHashFields } from './payuHash';
import {
  formatPayuInvoiceNumber,
  PayuLinkTransactionOutcome,
  PayuPaymentLinkRequest,
  PayuPaymentLinksClient
} from './payuPaymentLinksClient';

const MAX_INVOICE_LENGTH = 25;

function createServiceError(message: string, statusCode: number, code: string): Error & {
  statusCode: number;
  code: string;
} {
  const err = new Error(message) as Error & { statusCode: number; code: string };
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function generateAlphanumericInvoiceNumber(): string {
  const timePart = Date.now().toString(36).toUpperCase();
  const randomPart = crypto.randomBytes(6).toString('hex').toUpperCase();
  return `TGP${timePart}${randomPart}`.slice(0, MAX_INVOICE_LENGTH);
}

function sanitizeText(raw: string, maxLen: number): string {
  return String(raw || '')
    .replace(/\|/g, ' ')
    .replace(/[\x00-\x1F\x7F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function buildDescription(order: Order): string {
  const items = order.items || [];
  if (items.length === 0) return 'The Gifted Pencil Order';
  const first = sanitizeText(items[0].product_name || 'The Gifted Pencil', 80);
  if (items.length === 1) return first || 'The Gifted Pencil Order';
  return `${first} + ${items.length - 1} more`.slice(0, 100);
}

function buildPaymentLinkPayload(
  config: PayuPaymentLinksConfig,
  order: Order,
  customerEmail: string,
  invoiceNumber: string
): PayuPaymentLinkRequest {
  const amount = Number(Number(order.total_price).toFixed(2));
  if (!Number.isFinite(amount) || amount <= 0) {
    throw createServiceError('Order amount must be greater than zero.', 400, 'PAYU_INVALID_AMOUNT');
  }

  const customerName = sanitizeText(order.customer_name || '', 120);
  if (customerName.length < 2) {
    throw createServiceError('Valid customer name is required for PayU payment.', 400, 'PAYU_INVALID_NAME');
  }

  const cleanPhone = String(order.phone || '').replace(/[\s-]/g, '').slice(-10);
  if (!/^[6-9]\d{9}$/.test(cleanPhone)) {
    throw createServiceError('Valid 10-digit Indian mobile number is required.', 400, 'PAYU_INVALID_PHONE');
  }

  const cleanEmail = String(customerEmail || order.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw createServiceError('Valid email address is required for PayU payment.', 400, 'PAYU_INVALID_EMAIL');
  }

  const resultUrl = new URL('/payment-result', config.frontendBaseUrl);
  resultUrl.searchParams.set('order_reference', order.order_reference);

  return {
    subAmount: amount,
    description: buildDescription(order),
    source: 'API',
    invoiceNumber: formatPayuInvoiceNumber(invoiceNumber),
    currency: 'INR',
    tax: 0,
    shippingCharge: 0,
    discount: 0,
    adjustment: 0,
    maxPaymentsAllowed: 1,
    isAmountFilledByCustomer: false,
    isPartialPaymentAllowed: false,
    viaEmail: false,
    viaSms: false,
    viaWhatsapp: false,
    successURL: resultUrl.toString(),
    failureURL: resultUrl.toString(),
    customer: {
      name: customerName,
      email: cleanEmail,
      phone: cleanPhone
    }
  };
}

function isDefiniteLinkRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: string; statusCode?: number };
  if (
    err.code === 'PAYU_NOT_CONFIGURED' ||
    err.code === 'PAYU_LIVE_DISABLED' ||
    err.code === 'PAYU_LINK_CREATE_REJECTED' ||
    String(err.code || '').startsWith('PAYU_OAUTH_')
  ) {
    return true;
  }
  return (
    err.code === 'PAYU_API_HTTP_ERROR' &&
    typeof err.statusCode === 'number' &&
    err.statusCode >= 400 &&
    err.statusCode < 500
  );
}

export interface PayuVerifyResult {
  status: 'PAID' | 'FAILED' | 'PENDING';
  order_reference: string;
  order_status: string;
  payment_status: string;
  amount: number;
  transaction_id?: string;
  message: string;
}

export class PayuService {
  /**
   * Step 4-5 of customer flow:
   * Creates or reuses an eligible Pending order for the authenticated customer,
   * requests a PayU Payment Link, and returns the hosted PayU paymentUrl.
   */
  public static async initiatePayment(
    input: any,
    userId: string,
    userEmail: string,
    cartIdentity?: CartIdentity,
    originHeader?: string
  ): Promise<{
    order_reference: string;
    txnid: string;
    amount: number;
    currency: 'INR';
    paymentUrl: string;
  }> {
    const config = getPayuPaymentLinksConfig(originHeader);
    const numUserId = OrderRepository.parseNumericId(userId);
    if (!numUserId) {
      throw createServiceError('Authentication is required to initiate payment.', 401, 'PAYU_AUTH_REQUIRED');
    }

    let order: Order;
    const requestedOrderRef = typeof input?.order_reference === 'string' ? input.order_reference.trim() : '';

    if (requestedOrderRef) {
      const existing = await OrderRepository.findByReference(requestedOrderRef);
      if (!existing || OrderRepository.parseNumericId(existing.user_id || 0) !== numUserId) {
        throw createServiceError('Order not found.', 404, 'PAYU_ORDER_NOT_FOUND');
      }
      const payStatus = String(existing.payment_status || '').trim().toLowerCase();
      if (payStatus === 'paid' || payStatus === 'captured') {
        throw createServiceError('This order has already been paid.', 409, 'PAYU_ORDER_ALREADY_PAID');
      }
      // On payment retry, revalidate any applied coupon before issuing a new PayU link
      if (existing.coupon_code) {
        const revalidated = await CouponService.validateCouponForSubtotal({
          couponCode: existing.coupon_code,
          subtotal: Number(existing.subtotal || 0),
          userId: numUserId
        });
        if (Math.abs(revalidated.final_payable_amount - Number(existing.total_price)) > 0.01) {
          throw createServiceError(
            'The discount on this order is no longer valid for the original amount. Please place a new order.',
            409,
            'PAYU_COUPON_MISMATCH'
          );
        }
      }
      order = existing;
    } else {
      const created = await OrderService.checkoutOrder(
        { ...input, payment_method: 'PAYU', email: input?.email || userEmail },
        userId,
        cartIdentity
      );
      order = created.order;
    }

    const invoiceNumber = generateAlphanumericInvoiceNumber();
    const linkRequest = buildPaymentLinkPayload(config, order, userEmail, invoiceNumber);

    await PaymentRepository.createPayment({
      transaction_id: linkRequest.invoiceNumber,
      order_id: Number(order.id),
      order_reference: order.order_reference,
      user_id: numUserId,
      gateway_name: 'PAYU',
      gateway_order_id: linkRequest.invoiceNumber,
      payment_method: 'PAYU',
      amount: linkRequest.subAmount,
      currency: 'INR',
      payment_status: 'PENDING',
      is_simulation: false,
      raw_response: {
        payment_link_invoice_number: linkRequest.invoiceNumber,
        payu_environment: config.environment
      }
    });

    try {
      const createdLink = await PayuPaymentLinksClient.createPaymentLink(linkRequest);
      await pool.query(
        `UPDATE payments
         SET raw_response = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE transaction_id = ? AND gateway_name = 'PAYU'`,
        [
          JSON.stringify({
            payment_link_invoice_number: createdLink.invoiceNumber,
            payment_link_url: createdLink.paymentLink,
            payu_environment: config.environment
          }),
          linkRequest.invoiceNumber
        ]
      );

      return {
        order_reference: order.order_reference,
        txnid: createdLink.invoiceNumber,
        amount: createdLink.totalAmount,
        currency: 'INR',
        paymentUrl: createdLink.paymentLink
      };
    } catch (error) {
      if (isDefiniteLinkRejection(error)) {
        await pool.query(
          `UPDATE payments
           SET payment_status = 'FAILED',
               updated_at = CURRENT_TIMESTAMP
           WHERE transaction_id = ? AND gateway_name = 'PAYU' AND payment_status = 'PENDING'`,
          [linkRequest.invoiceNumber]
        );
        await OrderRepository.updatePaymentStatus(order.order_reference, 'Failed', undefined, 'Cancelled');
      }
      throw error;
    }
  }

  /**
   * Step 8 of customer flow:
   * Server-side PayU verification for the authenticated order owner.
   * Never trusts browser redirect params; queries PayU transaction API directly.
   */
  public static async verifyAndReconcileOrder(
    orderReference: string,
    userId: string
  ): Promise<PayuVerifyResult> {
    const cleanRef = String(orderReference || '').trim();
    if (!cleanRef) {
      throw createServiceError('order_reference is required.', 400, 'PAYU_INVALID_ORDER_REF');
    }

    const numUserId = OrderRepository.parseNumericId(userId);
    if (!numUserId) {
      throw createServiceError('Authentication is required.', 401, 'PAYU_AUTH_REQUIRED');
    }

    const order = await OrderRepository.findByReference(cleanRef);
    if (!order || OrderRepository.parseNumericId(order.user_id || 0) !== numUserId) {
      throw createServiceError('Order not found.', 404, 'PAYU_ORDER_NOT_FOUND');
    }

    const currentPayStatus = String(order.payment_status || '').trim().toLowerCase();
    if (currentPayStatus === 'paid' || currentPayStatus === 'captured') {
      return {
        status: 'PAID',
        order_reference: order.order_reference,
        order_status: order.order_status,
        payment_status: order.payment_status,
        amount: Number(order.total_price),
        transaction_id: order.payment_id,
        message: 'Payment already verified.'
      };
    }

    const [payRows] = await pool.query<RowDataPacket[]>(
      `SELECT * FROM payments
       WHERE order_reference = ? AND gateway_name = 'PAYU'
       ORDER BY id DESC LIMIT 1`,
      [cleanRef]
    );

    if (payRows.length === 0) {
      throw createServiceError('No PayU payment attempt found for this order.', 404, 'PAYU_PAYMENT_NOT_FOUND');
    }

    const latestPayment = payRows[0];
    const invoiceNumber = String(latestPayment.gateway_order_id || latestPayment.transaction_id || '').trim();
    const outcome = await PayuPaymentLinksClient.fetchTransactionDetails(
      invoiceNumber,
      Number(order.total_price)
    );

    return this.applyVerifiedOutcome(order, String(latestPayment.transaction_id), outcome);
  }

  /**
   * Idempotent state transition based on authoritative PayU outcome.
   */
  public static async applyVerifiedOutcome(
    order: Order,
    paymentTxnId: string,
    outcome: PayuLinkTransactionOutcome
  ): Promise<PayuVerifyResult> {
    if (outcome.status === 'PENDING') {
      return {
        status: 'PENDING',
        order_reference: order.order_reference,
        order_status: order.order_status,
        payment_status: order.payment_status,
        amount: Number(order.total_price),
        message: outcome.message
      };
    }

    if (outcome.status === 'SUCCESS') {
      const updatedOrder = await OrderRepository.updatePaymentStatus(
        order.order_reference,
        'Paid',
        outcome.transactionId,
        'Processing'
      );

      await pool.query(
        `UPDATE payments
         SET payment_status = 'SUCCESS',
             gateway_payment_id = COALESCE(?, gateway_payment_id),
             verified_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE transaction_id = ? AND gateway_name = 'PAYU' AND payment_status <> 'SUCCESS'`,
        [outcome.transactionId, paymentTxnId]
      );

      return {
        status: 'PAID',
        order_reference: order.order_reference,
        order_status: updatedOrder?.order_status || 'Processing',
        payment_status: updatedOrder?.payment_status || 'Paid',
        amount: Number(order.total_price),
        transaction_id: outcome.transactionId,
        message: 'Payment verified and order confirmed.'
      };
    }

    // Terminal failure: mark order Failed/Cancelled without deducting stock or clearing cart
    const failedOrder = await OrderRepository.updatePaymentStatus(
      order.order_reference,
      'Failed',
      outcome.transactionId,
      'Cancelled'
    );

    await pool.query(
      `UPDATE payments
       SET payment_status = 'FAILED',
           gateway_payment_id = COALESCE(?, gateway_payment_id),
           updated_at = CURRENT_TIMESTAMP
       WHERE transaction_id = ? AND gateway_name = 'PAYU' AND payment_status = 'PENDING'`,
      [outcome.transactionId, paymentTxnId]
    );

    return {
      status: 'FAILED',
      order_reference: order.order_reference,
      order_status: failedOrder?.order_status || 'Cancelled',
      payment_status: failedOrder?.payment_status || 'Failed',
      amount: Number(order.total_price),
      transaction_id: outcome.transactionId,
      message: outcome.message
    };
  }

  /**
   * Verifies PayU webhook SHA-512 signature, then confirms final status server-side.
   */
  public static async handleWebhook(body: Record<string, unknown>): Promise<{
    verified: boolean;
    processed: boolean;
    status?: 'PAID' | 'FAILED' | 'PENDING';
  }> {
    const config = getPayuWebhookConfig();
    const signatureValid = verifyPayuWebhookHash(
      body as PayuWebhookHashFields,
      body.hash,
      config.clientSecret,
      config.merchantKey
    );

    if (!signatureValid) {
      return { verified: false, processed: false };
    }

    const txnid = typeof body.txnid === 'string' ? body.txnid.trim() : '';
    if (!txnid) {
      return { verified: true, processed: false };
    }

    const payment = await PaymentRepository.findByTransactionId(txnid);
    if (!payment || String(payment.raw?.gateway_name || '').toUpperCase() !== 'PAYU') {
      return { verified: true, processed: false };
    }

    const orderRef = String(payment.raw.order_reference || '').trim();
    const order = await OrderRepository.findByReference(orderRef);
    if (!order) {
      return { verified: true, processed: false };
    }

    if (String(order.payment_status || '').trim().toLowerCase() === 'paid') {
      return { verified: true, processed: true, status: 'PAID' };
    }

    const invoiceNumber = String(payment.raw.gateway_order_id || txnid).trim();
    const outcome = await PayuPaymentLinksClient.fetchTransactionDetails(
      invoiceNumber,
      Number(order.total_price)
    );
    const result = await this.applyVerifiedOutcome(order, txnid, outcome);
    return { verified: true, processed: true, status: result.status };
  }
}
