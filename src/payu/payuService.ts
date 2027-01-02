import crypto from 'crypto';
import pool from '../config/db';
import { ResultSetHeader, RowDataPacket } from 'mysql2';
import { CartIdentity } from '../repositories/cartRepository';
import { OrderRepository } from '../repositories/orderRepository';
import { PaymentRepository } from '../repositories/paymentRepository';
import { OrderService } from '../services/orderService';
import { OrderNotificationService } from '../services/orderNotificationService';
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

export interface PayuWebhookResult {
  verified: boolean;
  processed: boolean;
  httpStatus: number;
  code?: string;
  status?: 'PAID' | 'FAILED' | 'CANCELLED' | 'PENDING' | 'REFUNDED';
}

function logPayuWebhookEvent(
  level: 'info' | 'warn' | 'error',
  event: string,
  details: Record<string, string | number | boolean | null | undefined>
): void {
  const safeDetails: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(details)) {
    if (v !== undefined && v !== null) {
      safeDetails[k] = v;
    }
  }
  const line = `[PayU Webhook] ${JSON.stringify({ event, ...safeDetails })}`;
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

function amountsMatch(actual: unknown, expected: number): boolean {
  const num = Number(actual);
  if (!Number.isFinite(num) || !Number.isFinite(expected)) {
    return false;
  }
  return Math.round(num * 100) === Math.round(expected * 100);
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
    const expectedCurrency = String(latestPayment.currency || 'INR').trim().toUpperCase() || 'INR';
    const outcome = await PayuPaymentLinksClient.fetchTransactionDetails(
      invoiceNumber,
      Number(latestPayment.amount),
      expectedCurrency,
      { paymentCreatedAt: latestPayment.created_at }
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
    const currentStatus = String(paymentRow.payment_status || 'PENDING').trim().toUpperCase();
    const amount = Number(paymentRow.amount || 0);

    // Never downgrade an already successful payment or re-finalize a refunded payment
    if (currentStatus === 'SUCCESS') {
      return {
        status: 'PAID',
        order_reference: orderReference,
        order_status: 'Processing',
        payment_status: 'Paid',
        amount,
        transaction_id: paymentRow.gateway_payment_id ? String(paymentRow.gateway_payment_id) : undefined,
        message: 'Payment already verified.'
      };
    }

    if (currentStatus === 'REFUNDED' || outcome.status === 'REFUNDED') {
      return {
        status: 'FAILED',
        order_reference: orderReference,
        order_status: 'Cancelled',
        payment_status: 'REFUNDED',
        amount,
        transaction_id: outcome.status === 'REFUNDED' ? outcome.transactionId : undefined,
        message: 'Refunded payment cannot be finalized as a paid order.'
      };
    }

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
      let shouldNotifyAdmin = false;
      if (snapshot?.orderData) {
        if (
          snapshot.orderData.order_reference !== orderReference ||
          !amountsMatch(snapshot.orderData.total_price, amount) ||
          (paymentRow.user_id &&
            snapshot.orderData.user_id &&
            Number(paymentRow.user_id) !== Number(snapshot.orderData.user_id))
        ) {
          throw createServiceError(
            'Checkout snapshot validation failed for payment finalization.',
            400,
            'PAYU_SNAPSHOT_MISMATCH'
          );
        }

        try {
          const res = await OrderRepository.finalizePaidPayuOrderFromPayment({
            paymentRowId: Number(paymentRow.id),
            orderReference,
            gatewayPaymentId: outcome.transactionId,
            snapshot
          });
          finalizedOrder = res.order;
          shouldNotifyAdmin = !res.alreadyFinalized;
        } catch (err: any) {
          // Preserve payment evidence without marking a successful gateway payment as FAILED
          if (paymentRow.id && outcome.transactionId) {
            try {
              await pool.query(
                `UPDATE payments
                 SET gateway_payment_id = COALESCE(gateway_payment_id, ?),
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = ? AND payment_status = 'PENDING'`,
                [outcome.transactionId, paymentRow.id]
              );
            } catch {
              // Ignore secondary evidence-update error so original finalization error surfaces
            }
          }
          if (err?.code === 'PAYU_POST_PAYMENT_STOCK_SHORTAGE') {
            throw err;
          }
          throw createServiceError(
            'Payment verified, but order finalization encountered a temporary error.',
            503,
            'PAYU_FINALIZE_RETRYABLE_ERROR'
          );
        }
      } else {
        // Legacy fallback only if an existing pre-migration Pending order row exists
        const priorPayStatus = String(paymentRow.payment_status || '').trim().toUpperCase();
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
        shouldNotifyAdmin = priorPayStatus !== 'SUCCESS';
      }

      if (!finalizedOrder) {
        throw createServiceError('Unable to finalize order after payment verification.', 503, 'PAYU_FINALIZE_FAILED');
      }

      if (shouldNotifyAdmin) {
        // Dispatch asynchronously post-commit so SMTP latency/failure never delays or fails PayU verify/webhook
        void OrderNotificationService.notifyNewOrder(finalizedOrder, {
          payuTransactionId: outcome.transactionId
        }).catch(() => {});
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
    const safeGatewayPaymentId =
      outcome.transactionId && outcome.transactionId !== 'UNKNOWN' ? outcome.transactionId : null;
    const [failUpdate] = await pool.query<ResultSetHeader>(
      `UPDATE payments
       SET payment_status = 'FAILED',
           gateway_payment_id = COALESCE(?, gateway_payment_id),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND payment_status = 'PENDING'`,
      [safeGatewayPaymentId, paymentRow.id]
    );

    if (failUpdate && failUpdate.affectedRows === 0 && paymentRow.id) {
      const [latestRows] = await pool.query<RowDataPacket[]>(
        'SELECT payment_status, gateway_payment_id FROM payments WHERE id = ? LIMIT 1',
        [paymentRow.id]
      );
      if (latestRows.length > 0 && String(latestRows[0].payment_status || '').toUpperCase() === 'SUCCESS') {
        return {
          status: 'PAID',
          order_reference: orderReference,
          order_status: 'Processing',
          payment_status: 'Paid',
          amount,
          transaction_id: latestRows[0].gateway_payment_id
            ? String(latestRows[0].gateway_payment_id)
            : undefined,
          message: 'Payment already verified.'
        };
      }
    }

    return {
      status: outcome.status === 'CANCELLED' ? 'CANCELLED' : 'FAILED',
      order_reference: orderReference,
      order_status: 'Cancelled',
      payment_status: 'FAILED',
      amount,
      transaction_id: safeGatewayPaymentId || undefined,
      message: outcome.message
    };
  }

  /**
   * Verifies PayU webhook SHA-512 signature, then confirms final status server-side.
   */
  public static async handleWebhook(body: Record<string, unknown>): Promise<PayuWebhookResult> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      logPayuWebhookEvent('warn', 'webhook_malformed_payload', { reason: 'non_object_body' });
      return {
        verified: false,
        processed: false,
        httpStatus: 400,
        code: 'PAYU_WEBHOOK_MALFORMED'
      };
    }

    const rawStatus = typeof body.status === 'string' ? body.status.trim().toLowerCase() : '';
    const rawHash = typeof body.hash === 'string' ? body.hash.trim() : '';
    const txnid = typeof body.txnid === 'string' ? body.txnid.trim() : '';
    const invoiceNumber =
      typeof body.invoiceNumber === 'string' && body.invoiceNumber.trim()
        ? body.invoiceNumber.trim()
        : '';

    logPayuWebhookEvent('info', 'webhook_received', {
      hasHash: Boolean(rawHash),
      hasStatus: Boolean(rawStatus),
      hasTxnid: Boolean(txnid),
      hasInvoiceNumber: Boolean(invoiceNumber)
    });

    if (!rawHash || !rawStatus) {
      logPayuWebhookEvent('warn', 'webhook_malformed_payload', { reason: 'missing_hash_or_status' });
      return {
        verified: false,
        processed: false,
        httpStatus: 400,
        code: 'PAYU_WEBHOOK_MALFORMED'
      };
    }

    const config = getPayuWebhookConfig();
    const signatureValid = verifyPayuWebhookHash(
      body as PayuWebhookHashFields,
      rawHash,
      config.clientSecret,
      config.merchantKey
    );

    if (!signatureValid) {
      logPayuWebhookEvent('warn', 'signature_validation_failed', {
        merchantKeyConfigured: Boolean(config.merchantKey)
      });
      return {
        verified: false,
        processed: false,
        httpStatus: 400,
        code: 'PAYU_WEBHOOK_INVALID_SIGNATURE'
      };
    }

    const expectedMerchantId = (process.env.PAYU_MERCHANT_ID || '').trim();
    const payloadMerchantId = typeof body.merchantId === 'string' ? body.merchantId.trim() : '';
    if (expectedMerchantId && payloadMerchantId && payloadMerchantId !== expectedMerchantId) {
      logPayuWebhookEvent('warn', 'merchant_mismatch', { reason: 'merchant_id_mismatch' });
      return {
        verified: false,
        processed: false,
        httpStatus: 400,
        code: 'PAYU_WEBHOOK_MERCHANT_MISMATCH'
      };
    }

    logPayuWebhookEvent('info', 'signature_validated', { valid: true });

    const lookupCandidates = Array.from(new Set([invoiceNumber, txnid].filter(Boolean)));
    if (lookupCandidates.length === 0) {
      logPayuWebhookEvent('warn', 'transaction_lookup_failed', { reason: 'missing_identifier' });
      return {
        verified: true,
        processed: false,
        httpStatus: 404,
        code: 'PAYU_WEBHOOK_MISSING_IDENTIFIER'
      };
    }

    let paymentRow: RowDataPacket | Record<string, any> | null = null;
    let lookupBy: string | undefined;

    const findPayuRow = async (candidate: string): Promise<RowDataPacket | Record<string, any> | null> => {
      const byRef = await PaymentRepository.findPayuPaymentByReference(candidate);
      if (byRef && String(byRef.gateway_name || '').toUpperCase() === 'PAYU') {
        return byRef;
      }
      const byTxn = await PaymentRepository.findByTransactionId(candidate);
      if (byTxn?.raw && String(byTxn.raw.gateway_name || '').toUpperCase() === 'PAYU') {
        return byTxn.raw;
      }
      return null;
    };

    const txnidRow = txnid ? await findPayuRow(txnid) : null;
    const invoiceRow = invoiceNumber && invoiceNumber !== txnid ? await findPayuRow(invoiceNumber) : null;

    if (txnidRow && invoiceRow && Number(txnidRow.id || 0) !== Number(invoiceRow.id || 0)) {
      logPayuWebhookEvent('warn', 'transaction_lookup_conflict', {
        reason: 'conflicting_txnid_and_invoiceNumber'
      });
      return {
        verified: true,
        processed: false,
        httpStatus: 400,
        code: 'PAYU_WEBHOOK_CONFLICTING_IDENTIFIERS'
      };
    }

    if (txnidRow) {
      if (invoiceNumber) {
        const localInvoice = String(txnidRow.gateway_order_id || txnidRow.transaction_id || '').trim();
        if (localInvoice && invoiceNumber !== localInvoice) {
          logPayuWebhookEvent('warn', 'transaction_lookup_conflict', {
            reason: 'unsigned_invoiceNumber_mismatch'
          });
          return {
            verified: true,
            processed: false,
            httpStatus: 400,
            code: 'PAYU_WEBHOOK_CONFLICTING_IDENTIFIERS'
          };
        }
      }
      paymentRow = txnidRow;
      lookupBy = 'txnid';
    } else if (invoiceRow) {
      paymentRow = invoiceRow;
      lookupBy = 'invoiceNumber';
    }

    if (!paymentRow) {
      logPayuWebhookEvent('warn', 'transaction_lookup_failed', { reason: 'payment_not_found' });
      return {
        verified: true,
        processed: false,
        httpStatus: 404,
        code: 'PAYU_WEBHOOK_PAYMENT_NOT_FOUND'
      };
    }

    const orderReference = String(paymentRow.order_reference || '').trim();
    const currentPaymentStatus = String(paymentRow.payment_status || 'PENDING').trim().toUpperCase();

    logPayuWebhookEvent('info', 'transaction_lookup_matched', {
      lookupBy,
      paymentId: Number(paymentRow.id || 0),
      orderReference,
      currentPaymentStatus
    });

    const expectedCurrency = String(paymentRow.currency || 'INR').trim().toUpperCase() || 'INR';
    const payloadCurrency = typeof body.currency === 'string' ? body.currency.trim().toUpperCase() : '';
    if (payloadCurrency && payloadCurrency !== expectedCurrency) {
      logPayuWebhookEvent('warn', 'currency_mismatch', {
        orderReference,
        expectedCurrency,
        payloadCurrency
      });
      return {
        verified: true,
        processed: false,
        httpStatus: 400,
        code: 'PAYU_WEBHOOK_CURRENCY_MISMATCH'
      };
    }

    if (body.amount !== undefined && body.amount !== null && String(body.amount).trim() !== '') {
      if (!amountsMatch(body.amount, Number(paymentRow.amount))) {
        logPayuWebhookEvent('warn', 'amount_mismatch', { orderReference });
        return {
          verified: true,
          processed: false,
          httpStatus: 400,
          code: 'PAYU_WEBHOOK_AMOUNT_MISMATCH'
        };
      }
    }

    if (paymentRow.order_id && currentPaymentStatus === 'SUCCESS') {
      logPayuWebhookEvent('info', 'duplicate_webhook_handled', {
        orderReference,
        status: 'PAID'
      });
      return { verified: true, processed: true, httpStatus: 200, status: 'PAID' };
    }

    if (currentPaymentStatus === 'REFUNDED') {
      logPayuWebhookEvent('info', 'refunded_payment_ignored', { orderReference });
      return { verified: true, processed: true, httpStatus: 200, status: 'REFUNDED' };
    }

    const resolvedInvoiceNumber = String(
      paymentRow.gateway_order_id || paymentRow.transaction_id || ''
    ).trim();
    if (!resolvedInvoiceNumber) {
      logPayuWebhookEvent('warn', 'transaction_lookup_failed', {
        reason: 'missing_local_invoice_number',
        orderReference
      });
      return {
        verified: true,
        processed: false,
        httpStatus: 404,
        code: 'PAYU_WEBHOOK_MISSING_LOCAL_INVOICE'
      };
    }

    const outcome = await PayuPaymentLinksClient.fetchTransactionDetails(
      resolvedInvoiceNumber,
      Number(paymentRow.amount),
      expectedCurrency,
      { paymentCreatedAt: paymentRow.created_at }
    );

    logPayuWebhookEvent('info', 'payu_verification_result', {
      orderReference,
      outcomeStatus: outcome.status
    });

    if (outcome.status === 'PENDING') {
      const isWebhookTerminal = rawStatus !== 'pending' && rawStatus !== 'in_progress' && rawStatus !== 'initiated';
      if (isWebhookTerminal) {
        logPayuWebhookEvent('warn', 'authoritative_status_pending_retryable', {
          orderReference,
          webhookStatus: rawStatus
        });
        return {
          verified: true,
          processed: false,
          httpStatus: 503,
          code: 'PAYU_WEBHOOK_PENDING_VERIFICATION',
          status: 'PENDING'
        };
      }
      return { verified: true, processed: true, httpStatus: 200, status: 'PENDING' };
    }

    const result = await this.applyVerifiedOutcome(paymentRow, outcome);
    logPayuWebhookEvent('info', 'order_finalization_result', {
      orderReference,
      resultStatus: result.status
    });

    return {
      verified: true,
      processed: true,
      httpStatus: 200,
      status: outcome.status === 'REFUNDED' ? 'REFUNDED' : result.status
    };
  }
}
