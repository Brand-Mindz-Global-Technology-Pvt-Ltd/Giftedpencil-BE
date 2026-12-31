process.env.ENV_FILE = '.env.example';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import pool from '../config/db';
import { OrderRepository } from '../repositories/orderRepository';
import { PaymentRepository } from '../repositories/paymentRepository';
import { PayuController } from './payuController';
import { computePayuWebhookHash } from './payuHash';
import {
  classifyPayuTransactions,
  PayuPaymentLinksClient,
  resetPayuTokenCacheForTests
} from './payuPaymentLinksClient';
import { PayuService } from './payuService';

function withIsolatedPayuEnv<T>(fn: () => Promise<T> | T): Promise<T> | T {
  const prev = {
    PAYU_ENV: process.env.PAYU_ENV,
    PAYU_LIVE_ENABLED: process.env.PAYU_LIVE_ENABLED,
    PAYU_CLIENT_ID: process.env.PAYU_CLIENT_ID,
    PAYU_CLIENT_SECRET: process.env.PAYU_CLIENT_SECRET,
    PAYU_MERCHANT_ID: process.env.PAYU_MERCHANT_ID,
    PAYU_MERCHANT_KEY: process.env.PAYU_MERCHANT_KEY,
    FRONTEND_URL: process.env.FRONTEND_URL
  };
  process.env.PAYU_ENV = 'sandbox';
  delete process.env.PAYU_LIVE_ENABLED;
  process.env.PAYU_CLIENT_ID = 'mock-client-id';
  process.env.PAYU_CLIENT_SECRET = 'mock-client-secret';
  process.env.PAYU_MERCHANT_ID = '13861014';
  process.env.PAYU_MERCHANT_KEY = 'mock-merchant-key';
  process.env.FRONTEND_URL = 'http://localhost:5173';

  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetPayuTokenCacheForTests();
  };

  try {
    const out = fn();
    if (out && typeof (out as Promise<T>).then === 'function') {
      return (out as Promise<T>).finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function makeMockRes() {
  let statusCode = 0;
  let body: any = null;
  const res = {
    status(code: number) {
      statusCode = code;
      return {
        json(payload: unknown) {
          body = payload;
        }
      };
    }
  } as any;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => body
  };
}

function makeSnapshot(orderReference = 'TGP-ORD-100', userId = 7, totalPrice = 100) {
  return {
    orderData: {
      order_reference: orderReference,
      user_id: userId,
      customer_name: 'Asha',
      phone: '9876543210',
      email: 'asha@example.com',
      address: '12 Main Rd',
      city: 'Chennai',
      state: 'TN',
      pincode: '600001',
      delivery_address_snapshot: {
        customer_name: 'Asha',
        phone: '9876543210',
        house_details: '12 Main Rd',
        street_area: 'Main',
        city: 'Chennai',
        state: 'TN',
        pincode: '600001',
        addressLine: '12 Main Rd, Chennai'
      },
      subtotal: totalPrice,
      shipping_fee: 0,
      discount_amount: 0,
      total_price: totalPrice,
      payment_method: 'PAYU'
    },
    items: [
      {
        product_id: 1,
        product_name: 'Gifted Pencil',
        price: totalPrice,
        quantity: 1,
        total_price: totalPrice
      }
    ]
  };
}

function signWebhook(overrides: Record<string, unknown> = {}) {
  const fields: Record<string, unknown> = {
    status: 'success',
    email: 'asha@example.com',
    firstname: 'Asha',
    productinfo: 'Gifted Pencil',
    amount: '100.00',
    txnid: 'TGPINV100',
    key: 'mock-merchant-key',
    ...overrides
  };
  const hash = computePayuWebhookHash(fields, 'mock-client-secret', 'mock-merchant-key');
  return { ...fields, hash };
}

test('PayU webhook: invalid signature, malformed payload, merchant mismatch, unknown txn, amount/currency mismatch', async () => {
  await withIsolatedPayuEnv(async () => {
    const origFindRef = PaymentRepository.findPayuPaymentByReference;
    const origFindTxn = PaymentRepository.findByTransactionId;

    const paymentRow = {
      id: 10,
      transaction_id: 'TGPINV100',
      gateway_order_id: 'TGPINV100',
      gateway_name: 'PAYU',
      order_reference: 'TGP-ORD-100',
      user_id: 7,
      amount: 100,
      currency: 'INR',
      payment_status: 'PENDING',
      order_id: null,
      raw_response: JSON.stringify({ checkout_snapshot: makeSnapshot() })
    };

    PaymentRepository.findPayuPaymentByReference = async (ref) =>
      ref === 'TGPINV100' ? (paymentRow as any) : null;
    PaymentRepository.findByTransactionId = async () => null;

    try {
      // 1. Malformed payload
      {
        const m = makeMockRes();
        await PayuController.webhook({ body: null } as any, m.res);
        assert.equal(m.getStatus(), 400);
        assert.equal(m.getBody().code, 'PAYU_WEBHOOK_MALFORMED');
      }

      // 2. Invalid signature
      {
        const m = makeMockRes();
        await PayuController.webhook(
          { body: { ...signWebhook(), hash: 'a'.repeat(128) } } as any,
          m.res
        );
        assert.equal(m.getStatus(), 400);
        assert.equal(m.getBody().code, 'PAYU_WEBHOOK_INVALID_SIGNATURE');
      }

      // 3. Incorrect merchant key
      {
        const m = makeMockRes();
        await PayuController.webhook(
          { body: signWebhook({ key: 'wrong-merchant-key' }) } as any,
          m.res
        );
        assert.equal(m.getStatus(), 400);
        assert.equal(m.getBody().code, 'PAYU_WEBHOOK_INVALID_SIGNATURE');
      }

      // 4. Incorrect merchantId
      {
        const m = makeMockRes();
        await PayuController.webhook(
          { body: signWebhook({ merchantId: '99999999' }) } as any,
          m.res
        );
        assert.equal(m.getStatus(), 400);
        assert.equal(m.getBody().code, 'PAYU_WEBHOOK_MERCHANT_MISMATCH');
      }

      // 5. Unknown transaction identifier
      {
        const m = makeMockRes();
        await PayuController.webhook(
          { body: signWebhook({ txnid: 'UNKNOWN_TXN' }) } as any,
          m.res
        );
        assert.equal(m.getStatus(), 404);
        assert.equal(m.getBody().code, 'PAYU_WEBHOOK_PAYMENT_NOT_FOUND');
      }

      // 6. Incorrect amount in webhook (including 1-paisa minor-unit difference)
      {
        const m = makeMockRes();
        await PayuController.webhook(
          { body: signWebhook({ amount: '100.01' }) } as any,
          m.res
        );
        assert.equal(m.getStatus(), 400);
        assert.equal(m.getBody().code, 'PAYU_WEBHOOK_AMOUNT_MISMATCH');
      }

      // 7. Currency mismatch in webhook
      {
        const m = makeMockRes();
        await PayuController.webhook(
          { body: signWebhook({ currency: 'USD' }) } as any,
          m.res
        );
        assert.equal(m.getStatus(), 400);
        assert.equal(m.getBody().code, 'PAYU_WEBHOOK_CURRENCY_MISMATCH');
      }

      // 7b. Conflicting txnid and invoiceNumber (unsigned invoiceNumber cannot redirect signed txnid)
      {
        const otherRow = {
          ...paymentRow,
          id: 99,
          transaction_id: 'TGPINV999',
          gateway_order_id: 'TGPINV999',
          order_reference: 'TGP-ORD-999'
        };
        PaymentRepository.findPayuPaymentByReference = async (ref) =>
          ref === 'TGPINV100' ? (paymentRow as any) : ref === 'TGPINV999' ? (otherRow as any) : null;

        const m = makeMockRes();
        await PayuController.webhook(
          { body: signWebhook({ txnid: 'TGPINV100', invoiceNumber: 'TGPINV999' }) } as any,
          m.res
        );
        assert.equal(m.getStatus(), 400);
        assert.equal(m.getBody().code, 'PAYU_WEBHOOK_CONFLICTING_IDENTIFIERS');
      }

      // 8. Amount (including 1-paisa difference) & currency mismatch in PayU /txns classification
      assert.throws(
        () =>
          classifyPayuTransactions(
            {
              status: 0,
              result: [{ status: 'success', transactionId: '32608804967', amount: 100.01 }]
            },
            100,
            'INR'
          ),
        { code: 'PAYU_TXN_AMOUNT_MISMATCH' }
      );
      assert.throws(
        () =>
          classifyPayuTransactions(
            {
              status: 0,
              result: [{ status: 'success', transactionId: '32608804967', amount: 100, currency: 'USD' }]
            },
            100,
            'INR'
          ),
        { code: 'PAYU_TXN_CURRENCY_MISMATCH' }
      );
    } finally {
      PaymentRepository.findPayuPaymentByReference = origFindRef;
      PaymentRepository.findByTransactionId = origFindTxn;
    }
  });
});

test('PayU webhook: success (customer closes browser), invoiceNumber mapping, duplicate, simultaneous verify, and delayed failure', async () => {
  await withIsolatedPayuEnv(async () => {
    const origFindRef = PaymentRepository.findPayuPaymentByReference;
    const origFindTxn = PaymentRepository.findByTransactionId;
    const origFindOrderByRef = OrderRepository.findByReference;
    const origFinalize = OrderRepository.finalizePaidPayuOrderFromPayment;
    const origFetchTxns = PayuPaymentLinksClient.fetchTransactionDetails;
    const origPoolQuery = pool.query;

    let paymentRow: any = {
      id: 21,
      transaction_id: 'TGPINV100',
      gateway_order_id: 'TGPINV100',
      gateway_name: 'PAYU',
      order_reference: 'TGP-ORD-100',
      user_id: 7,
      amount: 100,
      currency: 'INR',
      payment_status: 'PENDING',
      gateway_payment_id: null,
      order_id: null,
      raw_response: JSON.stringify({ checkout_snapshot: makeSnapshot() })
    };

    let createdOrderCount = 0;
    let stockDeductionCount = 0;

    PaymentRepository.findPayuPaymentByReference = async (ref) =>
      ref === 'TGPINV100' ? paymentRow : null;
    PaymentRepository.findByTransactionId = async () => null;
    OrderRepository.findByReference = async () =>
      paymentRow.order_id
        ? ({
            id: String(paymentRow.order_id),
            order_reference: 'TGP-ORD-100',
            user_id: '7',
            order_status: 'Processing',
            payment_status: 'Paid',
            total_price: 100,
            payment_id: '32608804967'
          } as any)
        : null;

    OrderRepository.finalizePaidPayuOrderFromPayment = async ({ gatewayPaymentId }) => {
      if (!paymentRow.order_id) {
        createdOrderCount++;
        stockDeductionCount++;
        paymentRow = {
          ...paymentRow,
          order_id: 501,
          payment_status: 'SUCCESS',
          gateway_payment_id: gatewayPaymentId
        };
      }
      return {
        alreadyFinalized: createdOrderCount > 1,
        order: {
          id: '501',
          order_reference: 'TGP-ORD-100',
          order_status: 'Processing',
          payment_status: 'Paid',
          total_price: 100
        } as any
      };
    };

    PayuPaymentLinksClient.fetchTransactionDetails = async () => ({
      status: 'SUCCESS',
      transactionId: '32608804967',
      mode: 'UPI',
      message: 'Payment verified successfully with PayU.'
    });

    (pool as any).query = async () => [[paymentRow], []];

    try {
      // 1. Webhook arrives with PayU-generated txnid + merchant invoiceNumber (customer closed browser)
      const m1 = makeMockRes();
      await PayuController.webhook(
        { body: signWebhook({ txnid: 'PAYU_TXN_999', invoiceNumber: 'TGPINV100' }) } as any,
        m1.res
      );
      assert.equal(m1.getStatus(), 200);
      assert.equal(m1.getBody().processed, true);
      assert.equal(createdOrderCount, 1);
      assert.equal(stockDeductionCount, 1);
      assert.equal(paymentRow.gateway_payment_id, '32608804967');

      // 2. Duplicate webhook delivery
      const m2 = makeMockRes();
      await PayuController.webhook(
        { body: signWebhook({ txnid: 'PAYU_TXN_999', invoiceNumber: 'TGPINV100' }) } as any,
        m2.res
      );
      assert.equal(m2.getStatus(), 200);
      assert.equal(createdOrderCount, 1);
      assert.equal(stockDeductionCount, 1);

      // 3. Simultaneous browser verify returns already-finalized PAID order
      const verifyRes = await PayuService.verifyAndReconcileOrder('TGP-ORD-100', '7');
      assert.equal(verifyRes.status, 'PAID');
      assert.equal(createdOrderCount, 1);

      // 4. Delayed failed event after previous SUCCESS does NOT downgrade payment
      PayuPaymentLinksClient.fetchTransactionDetails = async () => ({
        status: 'FAILED',
        transactionId: '32608804967',
        message: 'Delayed failure'
      });
      const m3 = makeMockRes();
      await PayuController.webhook(
        { body: signWebhook({ status: 'failure', invoiceNumber: 'TGPINV100' }) } as any,
        m3.res
      );
      assert.equal(m3.getStatus(), 200);
      assert.equal(paymentRow.payment_status, 'SUCCESS');
      // 8. Concurrent SUCCESS race during FAILED outcome never downgrades or returns FAILED
      paymentRow = {
        ...paymentRow,
        id: 34,
        order_id: null,
        payment_status: 'PENDING',
        gateway_payment_id: null
      };
      (pool as any).query = async (sql: string) => {
        if (sql.includes("payment_status = 'FAILED'")) {
          // Simulate concurrent commit that already transitioned row to SUCCESS
          paymentRow.payment_status = 'SUCCESS';
          paymentRow.gateway_payment_id = '32608805999';
          return [{ affectedRows: 0 }, []];
        }
        if (sql.includes('SELECT payment_status, gateway_payment_id FROM payments')) {
          return [[{ payment_status: 'SUCCESS', gateway_payment_id: '32608805999' }], []];
        }
        return [[paymentRow], []];
      };
      const raceRes = await PayuService.applyVerifiedOutcome(paymentRow, {
        status: 'FAILED',
        transactionId: 'UNKNOWN',
        message: 'Declined'
      });
      assert.equal(raceRes.status, 'PAID');
      assert.equal(raceRes.transaction_id, '32608805999');
    } finally {
      PaymentRepository.findPayuPaymentByReference = origFindRef;
      PaymentRepository.findByTransactionId = origFindTxn;
      OrderRepository.findByReference = origFindOrderByRef;
      OrderRepository.finalizePaidPayuOrderFromPayment = origFinalize;
      PayuPaymentLinksClient.fetchTransactionDetails = origFetchTxns;
      (pool as any).query = origPoolQuery;
    }
  });
});

test('PayU webhook: failed, customer-cancelled, pending, temporary API/DB failures, safe retry, stock shortage, and recovery', async () => {
  await withIsolatedPayuEnv(async () => {
    const origFindRef = PaymentRepository.findPayuPaymentByReference;
    const origFindTxn = PaymentRepository.findByTransactionId;
    const origFindOrderByRef = OrderRepository.findByReference;
    const origFinalize = OrderRepository.finalizePaidPayuOrderFromPayment;
    const origFetchTxns = PayuPaymentLinksClient.fetchTransactionDetails;
    const origPoolQuery = pool.query;

    let paymentRow: any = {
      id: 31,
      transaction_id: 'TGPINV599',
      gateway_order_id: 'TGPINV599',
      gateway_name: 'PAYU',
      order_reference: 'TGP-ORD-599',
      user_id: 9,
      amount: 599,
      currency: 'INR',
      payment_status: 'PENDING',
      gateway_payment_id: null,
      order_id: null,
      raw_response: JSON.stringify({ checkout_snapshot: makeSnapshot('TGP-ORD-599', 9, 599) })
    };

    const sqlLog: string[] = [];

    PaymentRepository.findPayuPaymentByReference = async (ref) =>
      ref === 'TGPINV599' ? paymentRow : null;
    PaymentRepository.findByTransactionId = async () => null;
    OrderRepository.findByReference = async () => null;

    (pool as any).query = async (sql: string, params?: any[]) => {
      sqlLog.push(sql);
      if (sql.includes('SELECT * FROM payments')) {
        return [[paymentRow], []];
      }
      if (sql.includes("payment_status = 'FAILED'")) {
        paymentRow.payment_status = 'FAILED';
        paymentRow.gateway_payment_id = params?.[0] || paymentRow.gateway_payment_id;
      } else if (sql.includes('SET gateway_payment_id = COALESCE')) {
        paymentRow.gateway_payment_id = paymentRow.gateway_payment_id || params?.[0] || null;
      }
      return [{ affectedRows: 1 }, []];
    };

    try {
      // 1. Pending webhook with pending PayU API -> 200
      PayuPaymentLinksClient.fetchTransactionDetails = async () => ({
        status: 'PENDING',
        message: 'Awaiting confirmation'
      });
      {
        const m = makeMockRes();
        await PayuController.webhook(
          { body: signWebhook({ status: 'pending', txnid: 'TGPINV599', amount: '599.00' }) } as any,
          m.res
        );
        assert.equal(m.getStatus(), 200);
        assert.equal(paymentRow.payment_status, 'PENDING');
      }

      // 2. Terminal webhook status while PayU API still says PENDING -> 503 retryable
      {
        const m = makeMockRes();
        await PayuController.webhook(
          { body: signWebhook({ status: 'success', txnid: 'TGPINV599', amount: '599.00' }) } as any,
          m.res
        );
        assert.equal(m.getStatus(), 503);
      }

      // 3. Temporary PayU API failure -> 503 retryable
      PayuPaymentLinksClient.fetchTransactionDetails = async () => {
        const err: any = new Error('PayU API request timed out.');
        err.code = 'PAYU_API_TIMEOUT';
        err.statusCode = 504;
        throw err;
      };
      {
        const m = makeMockRes();
        await PayuController.webhook(
          { body: signWebhook({ status: 'success', txnid: 'TGPINV599', amount: '599.00' }) } as any,
          m.res
        );
        assert.equal(m.getStatus(), 504);
        assert.equal(paymentRow.payment_status, 'PENDING');
      }

      // 4. Database finalization failure after PayU SUCCESS -> 503 retryable, payment evidence preserved (not FAILED)
      PayuPaymentLinksClient.fetchTransactionDetails = async () => ({
        status: 'SUCCESS',
        transactionId: '32608804999',
        message: 'Paid'
      });
      OrderRepository.finalizePaidPayuOrderFromPayment = async () => {
        throw new Error('ER_LOCK_WAIT_TIMEOUT');
      };
      {
        const m = makeMockRes();
        await PayuController.webhook(
          { body: signWebhook({ status: 'success', txnid: 'TGPINV599', amount: '599.00' }) } as any,
          m.res
        );
        assert.equal(m.getStatus(), 503);
        assert.equal(paymentRow.payment_status, 'PENDING');
        assert.equal(paymentRow.gateway_payment_id, '32608804999');
      }

      // 5. Insufficient stock after successful payment -> 409, payment preserved as PENDING
      OrderRepository.finalizePaidPayuOrderFromPayment = async () => {
        const err: any = new Error('Out of stock');
        err.code = 'PAYU_POST_PAYMENT_STOCK_SHORTAGE';
        err.statusCode = 409;
        throw err;
      };
      {
        const m = makeMockRes();
        await PayuController.webhook(
          { body: signWebhook({ status: 'success', txnid: 'TGPINV599', amount: '599.00' }) } as any,
          m.res
        );
        assert.equal(m.getStatus(), 409);
        assert.equal(paymentRow.payment_status, 'PENDING');
      }

      // 6. Safe retry / pending payment recovery via verifyAndReconcileOrder -> succeeds
      OrderRepository.finalizePaidPayuOrderFromPayment = async ({ gatewayPaymentId }) => {
        paymentRow.order_id = 700;
        paymentRow.payment_status = 'SUCCESS';
        paymentRow.gateway_payment_id = gatewayPaymentId;
        return {
          alreadyFinalized: false,
          order: {
            id: '700',
            order_reference: 'TGP-ORD-599',
            order_status: 'Processing',
            payment_status: 'Paid',
            total_price: 599
          } as any
        };
      };
      const recovered = await PayuService.verifyAndReconcileOrder('TGP-ORD-599', '9');
      assert.equal(recovered.status, 'PAID');
      assert.equal(paymentRow.payment_status, 'SUCCESS');

      // 7. Customer-cancelled and failed payment webhooks on fresh pending payment
      paymentRow = {
        ...paymentRow,
        id: 32,
        order_id: null,
        payment_status: 'PENDING',
        gateway_payment_id: null
      };
      PayuPaymentLinksClient.fetchTransactionDetails = async () => ({
        status: 'CANCELLED',
        transactionId: '32608805000',
        message: 'Cancelled'
      });
      {
        const m = makeMockRes();
        await PayuController.webhook(
          { body: signWebhook({ status: 'failure', txnid: 'TGPINV599', amount: '599.00' }) } as any,
          m.res
        );
        assert.equal(m.getStatus(), 200);
        assert.equal(paymentRow.payment_status, 'FAILED');
      }

      paymentRow = { ...paymentRow, id: 33, payment_status: 'PENDING', gateway_payment_id: null };
      PayuPaymentLinksClient.fetchTransactionDetails = async () => ({
        status: 'FAILED',
        transactionId: '32608805001',
        message: 'Declined'
      });
      {
        const m = makeMockRes();
        await PayuController.webhook(
          { body: signWebhook({ status: 'failure', txnid: 'TGPINV599', amount: '599.00' }) } as any,
          m.res
        );
        assert.equal(m.getStatus(), 200);
        assert.equal(paymentRow.payment_status, 'FAILED');
      }
      // 8. Concurrent SUCCESS race during FAILED outcome never downgrades or returns FAILED
      paymentRow = {
        ...paymentRow,
        id: 34,
        order_id: null,
        payment_status: 'PENDING',
        gateway_payment_id: null
      };
      (pool as any).query = async (sql: string) => {
        if (sql.includes("payment_status = 'FAILED'")) {
          // Simulate concurrent commit that already transitioned row to SUCCESS
          paymentRow.payment_status = 'SUCCESS';
          paymentRow.gateway_payment_id = '32608805999';
          return [{ affectedRows: 0 }, []];
        }
        if (sql.includes('SELECT payment_status, gateway_payment_id FROM payments')) {
          return [[{ payment_status: 'SUCCESS', gateway_payment_id: '32608805999' }], []];
        }
        return [[paymentRow], []];
      };
      const raceRes = await PayuService.applyVerifiedOutcome(paymentRow, {
        status: 'FAILED',
        transactionId: 'UNKNOWN',
        message: 'Declined'
      });
      assert.equal(raceRes.status, 'PAID');
      assert.equal(raceRes.transaction_id, '32608805999');
    } finally {
      PaymentRepository.findPayuPaymentByReference = origFindRef;
      PaymentRepository.findByTransactionId = origFindTxn;
      OrderRepository.findByReference = origFindOrderByRef;
      OrderRepository.finalizePaidPayuOrderFromPayment = origFinalize;
      PayuPaymentLinksClient.fetchTransactionDetails = origFetchTxns;
      (pool as any).query = origPoolQuery;
    }
  });
});
