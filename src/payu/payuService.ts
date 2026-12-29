import crypto from 'crypto';
import pool from '../config/db';
import { RowDataPacket } from 'mysql2';
import { CartIdentity } from '../repositories/cartRepository';
import { OrderRepository } from '../repositories/orderRepository';
import { PaymentRepository } from '../repositories/paymentRepository';
import { OrderService } from '../services/orderService';
import { CouponService } from '../services/couponService';
import { OrderItem } from '../types';
import { getPayuPaymentLinksConfig, getPayuWebhookConfig, PayuPaymentLinksConfig } from './payuConfig';
import { verifyPayuWebhookHash, PayuWebhookHashFields } from './payuHash';
import { ONLINE_SHIPPING_FEE } from '../config/shipping';
import {
  formatPayuInvoiceNumber,
  PayuLinkTransactionOutcome,
  PayuPaymentLinkRequest,
  PayuPaymentLinksClient
} from './payuPaymentLinksClient';

const MAX_INVOICE_LENGTH = 25;

type PreparedCheckoutSnapshot = Awaited<ReturnType<typeof OrderService.prepareCheckoutOrder>>;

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

function buildDescription(items: OrderItem[]): string {
  if (!items || items.length === 0) return 'The Gifted Pencil Order';
  const first = sanitizeText(items[0].product_name || 'The Gifted Pencil', 80);
  if (items.length === 1) return first || 'The Gifted Pencil Order';
  return `${first} + ${items.length - 1} more`.slice(0, 100);
}

function parseRawResponse(raw: unknown): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof raw === 'object' ? (raw as Record<string, any>) : {};
}

function buildPaymentLinkPayload(
  config: PayuPaymentLinksConfig,
  snapshot: PreparedCheckoutSnapshot,
  customerEmail: string,
  invoiceNumber: string
): PayuPaymentLinkRequest {
  const od = snapshot.orderData;
  const amount = Number(Number(od.total_price).toFixed(2));
  if (!Number.isFinite(amount) || amount <= 0) {
    throw createServiceError('Order amount must be greater than zero.', 400, 'PAYU_INVALID_AMOUNT');
  }

  const customerName = sanitizeText(od.customer_name || '', 120);
  if (customerName.length < 2) {
    throw createServiceError('Valid customer name is required for PayU payment.', 400, 'PAYU_INVALID_NAME');
  }

  const cleanPhone = String(od.phone || '').replace(/[\s-]/g, '').slice(-10);
  if (!/^[6-9]\d{9}$/.test(cleanPhone)) {
    throw createServiceError('Valid 10-digit Indian mobile number is required.', 400, 'PAYU_INVALID_PHONE');
  }

  const cleanEmail = String(customerEmail || od.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw createServiceError('Valid email address is required for PayU payment.', 400, 'PAYU_INVALID_EMAIL');
  }

  const resultUrl = new URL('/payment-result', config.frontendBaseUrl);
  resultUrl.searchParams.set('order_reference', od.order_reference);

  return {
    subAmount: amount,
    description: buildDescription(snapshot.items),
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
  status: 'PAID' | 'FAILED' | 'CANCELLED' | 'PENDING';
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
   * Validates checkout data without inserting into `orders`,
   * creates a PENDING `payments` row containing the validated checkout snapshot,
   * requests a PayU Payment Link, and returns the hosted PayU paymentUrl.
   * On retry (`order_reference` provided), creates a fresh payment attempt from the preserved snapshot.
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

    let snapshot: PreparedCheckoutSnapshot;
    const requestedOrderRef = typeof input?.order_reference === 'string' ? input.order_reference.trim() : '';

    if (requestedOrderRef) {
      const existingOrder = await OrderRepository.findByReference(requestedOrderRef);
      if (existingOrder) {
        if (OrderRepository.parseNumericId(existingOrder.user_id || 0) !== numUserId) {
          throw createServiceError('Order not found.', 404, 'PAYU_ORDER_NOT_FOUND');
        }
        const payStatus = String(existingOrder.payment_status || '').trim().toLowerCase();
        if (payStatus === 'paid' || payStatus === 'captured') {
          throw createServiceError('This order has already been paid.', 409, 'PAYU_ORDER_ALREADY_PAID');
        }
      }

      const [payRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM payments
         WHERE order_reference = ? AND gateway_name = 'PAYU'
         ORDER BY id DESC LIMIT 1`,
        [requestedOrderRef]
      );

      if (payRows.length === 0 || Number(payRows[0].user_id || 0) !== numUserId) {
        throw createServiceError('Payment attempt not found for retry.', 404, 'PAYU_ORDER_NOT_FOUND');
      }

      const rawParsed = parseRawResponse(payRows[0].raw_response);
      if (rawParsed.checkout_snapshot?.orderData) {
        snapshot = rawParsed.checkout_snapshot as PreparedCheckoutSnapshot;
      } else if (existingOrder) {
        snapshot = {
          orderData: {
            order_reference: existingOrder.order_reference,
            user_id: numUserId,
            customer_name: existingOrder.customer_name,
            phone: existingOrder.phone,
            email: existingOrder.email || userEmail,
            address: existingOrder.address,
            city: existingOrder.delivery_address?.city || '',
            state: existingOrder.delivery_address?.state || '',
            pincode: existingOrder.delivery_address?.pincode || '',
            delivery_address_snapshot: existingOrder.delivery_address || {
              customer_name: existingOrder.customer_name,
              phone: existingOrder.phone,
              email: existingOrder.email || userEmail,
              house_details: existingOrder.address,
              street_area: '',
              city: '',
              state: '',
              pincode: '',
              addressLine: existingOrder.address
            },
            subtotal: Number(existingOrder.subtotal || existingOrder.total_price),
            shipping_fee: Number(existingOrder.shipping_fee || ONLINE_SHIPPING_FEE),
            shipping_discount_amount: 0,
            discount_amount: Number(existingOrder.discount_amount || 0),
            coupon_id: existingOrder.coupon_id || null,
            coupon_code: existingOrder.coupon_code || null,
            total_price: Number(existingOrder.total_price),
            order_status: 'Pending',
            payment_status: 'Pending',
            payment_method: 'PAYU'
          },
          items: existingOrder.items || []
        };
      } else {
        throw createServiceError('Checkout snapshot missing for retry. Please start from cart.', 409, 'PAYU_RETRY_UNAVAILABLE');
      }

      // Revalidate coupon on retry before issuing a new PayU link
      if (snapshot.orderData.coupon_code) {
        const revalidated = await CouponService.validateCouponForSubtotal({
          couponCode: snapshot.orderData.coupon_code,
          subtotal: Number(snapshot.orderData.subtotal || 0),
          userId: numUserId
        });
        if (Math.abs(revalidated.final_payable_amount - Number(snapshot.orderData.total_price)) > 0.01) {
          throw createServiceError(
            'The discount on this order is no longer valid for the original amount. Please place a new order.',
            409,
            'PAYU_COUPON_MISMATCH'
          );
        }
      }
    } else {
      snapshot = await OrderService.prepareCheckoutOrder(
        { ...input, payment_method: 'PAYU', email: input?.email || userEmail },
        userId,
        cartIdentity
      );
    }

    const invoiceNumber = generateAlphanumericInvoiceNumber();
    const linkRequest = buildPaymentLinkPayload(config, snapshot, userEmail, invoiceNumber);
    const initialRawResponse = {
      checkout_snapshot: snapshot,
      payment_link_invoice_number: linkRequest.invoiceNumber,
      payu_environment: config.environment
    };

    await PaymentRepository.createPayment({
      transaction_id: linkRequest.invoiceNumber,
      order_id: null,
      order_reference: snapshot.orderData.order_reference,
      user_id: numUserId,
      gateway_name: 'PAYU',
      gateway_order_id: linkRequest.invoiceNumber,
      payment_method: 'PAYU',
      amount: linkRequest.subAmount,
      currency: 'INR',
      payment_status: 'PENDING',
      is_simulation: false,
      raw_response: initialRawResponse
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
            ...initialRawResponse,
            payment_link_invoice_number: createdLink.invoiceNumber,
            payment_link_url: createdLink.paymentLink
          }),
          linkRequest.invoiceNumber
        ]
      );

      return {
        order_reference: snapshot.orderData.order_reference,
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

    // Fast idempotent return if the paid order already exists
    const existingOrder = await OrderRepository.findByReference(cleanRef);
    if (existingOrder) {
      if (OrderRepository.parseNumericId(existingOrder.user_id || 0) !== numUserId) {
        throw createServiceError('Order not found.', 404, 'PAYU_ORDER_NOT_FOUND');
      }
      const currentPayStatus = String(existingOrder.payment_status || '').trim().toLowerCase();
      if (currentPayStatus === 'paid' || currentPayStatus === 'captured') {
        return {
          status: 'PAID',
          order_reference: existingOrder.order_reference,
          order_status: existingOrder.order_status,
          payment_status: existingOrder.payment_status,
          amount: Number(existingOrder.total_price),
          transaction_id: existingOrder.payment_id,
          message: 'Payment already verified.'
        };
      }
    }

    const [payRows] = await pool.query<RowDataPacket[]>(
      `SELECT * FROM payments
       WHERE order_reference = ? AND gateway_name = 'PAYU'
       ORDER BY id DESC LIMIT 1`,
      [cleanRef]
    );

    if (payRows.length === 0 || Number(payRows[0].user_id || 0) !== numUserId) {
      throw createServiceError('No PayU payment attempt found for this order.', 404, 'PAYU_PAYMENT_NOT_FOUND');
    }

    const latestPayment = payRows[0];
    const invoiceNumber = String(latestPayment.gateway_order_id || latestPayment.transaction_id || '').trim();
    const outcome = await PayuPaymentLinksClient.fetchTransactionDetails(
      invoiceNumber,
      Number(latestPayment.amount)
    );

    return this.applyVerifiedOutcome(latestPayment, outcome);
  }

  /**
   * Idempotent state transition based on authoritative PayU outcome.
   * Inserts into `orders` and `order_items` ONLY when `outcome.status === 'SUCCESS'`.
   */
  public static async applyVerifiedOutcome(
    paymentRow: RowDataPacket | Record<string, any>,
    outcome: PayuLinkTransactionOutcome
  ): Promise<PayuVerifyResult> {
    const orderReference = String(paymentRow.order_reference || '').trim();
    const paymentTxnId = String(paymentRow.transaction_id || '').trim();
    const amount = Number(paymentRow.amount || 0);

    if (outcome.status === 'PENDING') {
      return {
        status: 'PENDING',
        order_reference: orderReference,
        order_status: 'Pending',
        payment_status: String(paymentRow.payment_status || 'PENDING'),
        amount,
        message: outcome.message
      };
    }

    if (outcome.status === 'SUCCESS') {
      const rawParsed = parseRawResponse(paymentRow.raw_response);
      const snapshot = rawParsed.checkout_snapshot as PreparedCheckoutSnapshot | undefined;

      let finalizedOrder;
      if (snapshot?.orderData) {
        const res = await OrderRepository.finalizePaidPayuOrderFromPayment({
          paymentRowId: Number(paymentRow.id),
          orderReference,
          gatewayPaymentId: outcome.transactionId,
          snapshot
        });
        finalizedOrder = res.order;
      } else {
        // Legacy fallback only if an existing pre-migration Pending order row exists
        finalizedOrder = await OrderRepository.updatePaymentStatus(
          orderReference,
          'Paid',
          outcome.transactionId,
          'Processing'
        );
        await pool.query(
          `UPDATE payments
           SET order_id = COALESCE(?, order_id),
               payment_status = 'SUCCESS',
               gateway_payment_id = COALESCE(?, gateway_payment_id),
               verified_at = CURRENT_TIMESTAMP,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND payment_status <> 'SUCCESS'`,
          [finalizedOrder?.id ? Number(finalizedOrder.id) : null, outcome.transactionId, paymentRow.id]
        );
      }

      if (!finalizedOrder) {
        throw createServiceError('Unable to finalize order after payment verification.', 500, 'PAYU_FINALIZE_FAILED');
      }

      return {
        status: 'PAID',
        order_reference: finalizedOrder.order_reference,
        order_status: finalizedOrder.order_status,
        payment_status: finalizedOrder.payment_status,
        amount: Number(finalizedOrder.total_price),
        transaction_id: outcome.transactionId,
        message: 'Payment verified and order confirmed.'
      };
    }

    // Terminal failure: mark ONLY `payments` as FAILED; never insert into `orders`
    await pool.query(
      `UPDATE payments
       SET payment_status = 'FAILED',
           gateway_payment_id = COALESCE(?, gateway_payment_id),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND payment_status = 'PENDING'`,
      [outcome.transactionId, paymentRow.id]
    );

    return {
      status: outcome.status === 'CANCELLED' ? 'CANCELLED' : 'FAILED',
      order_reference: orderReference,
      order_status: 'Cancelled',
      payment_status: 'FAILED',
      amount,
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
    status?: 'PAID' | 'FAILED' | 'CANCELLED' | 'PENDING';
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

    if (payment.raw.order_id && String(payment.raw.payment_status || '').toUpperCase() === 'SUCCESS') {
      return { verified: true, processed: true, status: 'PAID' };
    }

    const invoiceNumber = String(payment.raw.gateway_order_id || txnid).trim();
    const outcome = await PayuPaymentLinksClient.fetchTransactionDetails(
      invoiceNumber,
      Number(payment.raw.amount)
    );
    const result = await this.applyVerifiedOutcome(payment.raw, outcome);
    return { verified: true, processed: true, status: result.status };
  }
}
