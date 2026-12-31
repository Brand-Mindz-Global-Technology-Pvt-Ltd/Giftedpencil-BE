process.env.ENV_FILE = '.env.example';

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'https';
import { test } from 'node:test';
import pool from '../config/db';
import { OrderRepository } from '../repositories/orderRepository';
import { PaymentRepository } from '../repositories/paymentRepository';
import { OrderService } from '../services/orderService';
import { getPayuPaymentLinksConfig } from './payuConfig';
import { PayuController } from './payuController';
import { computePayuWebhookHash, verifyPayuWebhookHash } from './payuHash';
import {
  classifyPayuTransactions,
  formatPayuInvoiceNumber,
  PayuPaymentLinksClient,
  resetPayuTokenCacheForTests
} from './payuPaymentLinksClient';
import { PayuService } from './payuService';

function withMockSandboxEnv<T>(fn: () => Promise<T> | T): Promise<T> | T {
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

test('Live PayU execution is disabled by default unless PAYU_LIVE_ENABLED=true', async () => {
  await withMockSandboxEnv(() => {
    process.env.PAYU_ENV = 'live';
    process.env.FRONTEND_URL = 'https://thegiftedpencil.com';
    assert.throws(() => getPayuPaymentLinksConfig(), {
      code: 'PAYU_LIVE_DISABLED',
      statusCode: 503
    });
  });
});

test('Payment link creation success and definite failure handle order/payment state safely', async () => {
  await withMockSandboxEnv(async () => {
    const origPrepare = OrderService.prepareCheckoutOrder;
    const origCreatePayment = PaymentRepository.createPayment;
    const origPoolQuery = pool.query;
    const origUpdatePaymentStatus = OrderRepository.updatePaymentStatus;
    const origHttpsRequest = https.request;

    const dbUpdates: string[] = [];
    const statusUpdates: Array<{ ref: string; payStatus: string; orderStatus?: string }> = [];

    OrderService.prepareCheckoutOrder = async () => ({
      orderData: {
        order_reference: 'TGP-1001',
        user_id: 7,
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
        subtotal: 500,
        shipping_fee: 0,
        shipping_discount_amount: 0,
        discount_amount: 0,
        coupon_id: null,
        coupon_code: null,
        total_price: 500,
        order_status: 'Pending',
        payment_status: 'Pending',
        payment_method: 'PAYU'
      },
      items: [{ product_id: 1, product_name: 'Journal', price: 500, quantity: 1, total_price: 500 }]
    });

    PaymentRepository.createPayment = async (p) => ({
      order_id: String(p.order_id),
      transaction_id: p.transaction_id,
      amount: p.amount,
      currency: 'INR',
      payment_method: 'PAYU',
      payment_status: 'PENDING_SIMULATION',
      is_simulation: false,
      simulation_note: '',
      created_at: new Date().toISOString()
    });

    (pool as any).query = async (sql: string) => {
      dbUpdates.push(sql);
      return [{ affectedRows: 1 }, []];
    };

    OrderRepository.updatePaymentStatus = async (ref, payStatus, _payId, orderStatus) => {
      statusUpdates.push({ ref: String(ref), payStatus, orderStatus });
      return null;
    };

    let apiStatusCode = 200;
    (https as unknown as { request: typeof https.request }).request = ((options: any, cb: any) => {
      const reqEmitter = new EventEmitter() as any;
      let reqBody = '';
      reqEmitter.write = (c: string) => {
        reqBody += c;
      };
      reqEmitter.setTimeout = () => {};
      reqEmitter.destroy = () => {};
      reqEmitter.end = () => {
        const path = String(options.path || '');
        const resEmitter = new EventEmitter() as any;
        resEmitter.destroy = () => {};
        if (path === '/oauth/token') {
          resEmitter.statusCode = 200;
          cb(resEmitter);
          process.nextTick(() => {
            resEmitter.emit(
              'data',
              Buffer.from(
                JSON.stringify({
                  access_token: 'mock-tok',
                  token_type: 'Bearer',
                  expires_in: 3600,
                  scope: 'create_payment_links update_payment_links read_payment_links'
                }),
                'utf8'
              )
            );
            resEmitter.emit('end');
          });
        } else {
          resEmitter.statusCode = apiStatusCode;
          cb(resEmitter);
          const parsed = JSON.parse(reqBody);
          const payload =
            apiStatusCode === 200
              ? {
                  status: 0,
                  result: {
                    invoiceNumber: parsed.invoiceNumber,
                    paymentLink: `https://uat.payu.in/link/${parsed.invoiceNumber}`,
                    totalAmount: 500,
                    active: true,
                    isPartialPaymentAllowed: false
                  }
                }
              : { status: -1, errorCode: 40301, message: 'Forbidden' };
          process.nextTick(() => {
            resEmitter.emit('data', Buffer.from(JSON.stringify(payload), 'utf8'));
            resEmitter.emit('end');
          });
        }
      };
      return reqEmitter;
    }) as typeof https.request;

    try {
      const ok = await PayuService.initiatePayment({ address_id: 'ADDR-1' }, '7', 'asha@example.com');
      assert.equal(ok.order_reference, 'TGP-1001');
      assert.ok(ok.paymentUrl.startsWith('https://uat.payu.in/link/'));
      assert.ok(/^[A-Za-z0-9]+$/.test(ok.txnid));
      assert.equal(statusUpdates.length, 0);

      apiStatusCode = 403;
      await assert.rejects(
        PayuService.initiatePayment({ address_id: 'ADDR-1' }, '7', 'asha@example.com'),
        { code: 'PAYU_API_HTTP_ERROR', statusCode: 403 }
      );
      assert.equal(statusUpdates.length, 0);
      assert.ok(dbUpdates.some((s) => s.includes("payment_status = 'FAILED'")));
    } finally {
      OrderService.prepareCheckoutOrder = origPrepare;
      PaymentRepository.createPayment = origCreatePayment;
      (pool as any).query = origPoolQuery;
      OrderRepository.updatePaymentStatus = origUpdatePaymentStatus;
      https.request = origHttpsRequest;
    }
  });
});

test('Invalid webhook signature is rejected and cannot mutate payment or stock', async () => {
  await withMockSandboxEnv(async () => {
    const fields = {
      status: 'success',
      email: 'asha@example.com',
      firstname: 'Asha',
      productinfo: 'Journal',
      amount: '500.00',
      txnid: 'TGP12345',
      key: 'mock-merchant-key'
    };
    const validHash = computePayuWebhookHash(fields, 'mock-client-secret', 'mock-merchant-key');
    assert.equal(verifyPayuWebhookHash(fields, validHash, 'mock-client-secret', 'mock-merchant-key'), true);
    assert.equal(
      verifyPayuWebhookHash({ ...fields, amount: '1.00' }, validHash, 'mock-client-secret', 'mock-merchant-key'),
      false
    );

    const result = await PayuService.handleWebhook({ ...fields, hash: '0'.repeat(128) });
    assert.deepEqual(result, {
      verified: false,
      processed: false,
      httpStatus: 400,
      code: 'PAYU_WEBHOOK_INVALID_SIGNATURE'
    });
  });
});

test('Verified success, terminal failure, duplicate webhook, pending status, and anti-spoof verification', async () => {
  await withMockSandboxEnv(async () => {
    const origFindByRef = OrderRepository.findByReference;
    const origUpdatePaymentStatus = OrderRepository.updatePaymentStatus;
    const origFindByTxn = PaymentRepository.findByTransactionId;
    const origPoolQuery = pool.query;
    const origFetchTxns = PayuPaymentLinksClient.fetchTransactionDetails;

    let currentOrderPayStatus = 'Pending';
    let currentOrderStatus = 'Pending';
    let stockDeductionCount = 0;
    let fetchOutcome: 'SUCCESS' | 'FAILED' | 'PENDING' = 'PENDING';

    OrderRepository.findByReference = async (ref) => ({
      id: '101',
      order_reference: ref,
      user_id: '7',
      customer_name: 'Asha',
      phone: '9876543210',
      email: 'asha@example.com',
      address: '12 Main Rd',
      delivery_address: {
        customer_name: 'Asha',
        phone: '9876543210',
        house_details: '12 Main Rd',
        street_area: 'Main',
        city: 'Chennai',
        state: 'TN',
        pincode: '600001',
        addressLine: '12 Main Rd, Chennai'
      },
      subtotal: 500,
      shipping_fee: 0,
      discount_amount: 0,
      total_price: 500,
      total_quantity: 1,
      order_status: currentOrderStatus,
      payment_status: currentOrderPayStatus,
      payment_method: 'PAYU',
      items: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    OrderRepository.updatePaymentStatus = async (ref, payStatus, _payId, orderStatus) => {
      if (payStatus === 'Paid' && currentOrderPayStatus !== 'Paid') {
        stockDeductionCount++;
      }
      currentOrderPayStatus = payStatus;
      if (orderStatus) currentOrderStatus = orderStatus;
      return {
        id: '101',
        order_reference: String(ref),
        user_id: '7',
        customer_name: 'Asha',
        phone: '9876543210',
        address: '12 Main Rd',
        delivery_address: {
          customer_name: 'Asha',
          phone: '9876543210',
          house_details: '12 Main Rd',
          street_area: 'Main',
          city: 'Chennai',
          state: 'TN',
          pincode: '600001',
          addressLine: '12 Main Rd, Chennai'
        },
        subtotal: 500,
        shipping_fee: 0,
        discount_amount: 0,
        total_price: 500,
        total_quantity: 1,
        order_status: currentOrderStatus,
        payment_status: currentOrderPayStatus,
        payment_method: 'PAYU',
        items: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
    };

    PaymentRepository.findByTransactionId = async (txnid) => ({
      raw: {
        transaction_id: txnid,
        gateway_name: 'PAYU',
        gateway_order_id: txnid,
        order_reference: 'TGP-1001',
        amount: 500
      },
      order: {
        order_id: '101',
        transaction_id: txnid,
        amount: 500,
        currency: 'INR',
        payment_method: 'PAYU',
        payment_status: 'PENDING_SIMULATION',
        is_simulation: false,
        simulation_note: '',
        created_at: new Date().toISOString()
      }
    });

    (pool as any).query = async () => [[{ transaction_id: 'TGP12345', gateway_order_id: 'TGP12345', user_id: 7 }], []];

    PayuPaymentLinksClient.fetchTransactionDetails = async () => {
      if (fetchOutcome === 'SUCCESS') {
        return { status: 'SUCCESS', transactionId: 'MIHPAY-1', message: 'Paid' };
      }
      if (fetchOutcome === 'FAILED') {
        return { status: 'FAILED', transactionId: 'MIHPAY-FAIL', message: 'Bank declined' };
      }
      return { status: 'PENDING', message: 'Awaiting confirmation' };
    };

    try {
      // 1. Pending/unknown status keeps order Pending (never marks Paid or Failed on missing redirect)
      fetchOutcome = 'PENDING';
      const pendingRes = await PayuService.verifyAndReconcileOrder('TGP-1001', '7');
      assert.equal(pendingRes.status, 'PENDING');
      assert.equal(currentOrderPayStatus, 'Pending');
      assert.equal(stockDeductionCount, 0);

      // 2. Client-spoofed body fields cannot mark order Paid when PayU reports FAILED
      fetchOutcome = 'FAILED';
      let controllerStatus = 0;
      let controllerBody: any = null;
      await PayuController.verify(
        {
          user: { id: '7' },
          body: { order_reference: 'TGP-1001', status: 'success', payment_status: 'Paid', amount: 1 }
        } as any,
        {
          status: (c: number) => {
            controllerStatus = c;
            return {
              json: (b: unknown) => {
                controllerBody = b;
              }
            };
          }
        } as any
      );
      assert.equal(controllerStatus, 200);
      assert.equal(controllerBody.data.status, 'FAILED');
      assert.equal(controllerBody.data.payment_status, 'FAILED');
      assert.equal(currentOrderPayStatus, 'Pending');
      assert.equal(currentOrderStatus, 'Pending');
      assert.equal(stockDeductionCount, 0);

      // 3. Verified success marks Paid and deducts stock exactly once
      currentOrderPayStatus = 'Pending';
      currentOrderStatus = 'Pending';
      fetchOutcome = 'SUCCESS';
      const paidRes = await PayuService.verifyAndReconcileOrder('TGP-1001', '7');
      assert.equal(paidRes.status, 'PAID');
      assert.equal(currentOrderPayStatus, 'Paid');
      assert.equal(currentOrderStatus, 'Processing');
      assert.equal(stockDeductionCount, 1);

      // 4. Duplicate webhook delivery does NOT deduct stock a second time
      const webhookFields = {
        status: 'success',
        email: 'asha@example.com',
        firstname: 'Asha',
        productinfo: 'Journal',
        amount: '500.00',
        txnid: 'TGP12345',
        key: 'mock-merchant-key'
      };
      const hash = computePayuWebhookHash(webhookFields, 'mock-client-secret', 'mock-merchant-key');
      const dup1 = await PayuService.handleWebhook({ ...webhookFields, hash });
      const dup2 = await PayuService.handleWebhook({ ...webhookFields, hash });
      assert.equal(dup1.status, 'PAID');
      assert.equal(dup2.status, 'PAID');
      assert.equal(stockDeductionCount, 1);

      // 5. Invoice formatter and transaction classifier checks
      assert.ok(/^[A-Za-z0-9]{1,25}$/.test(formatPayuInvoiceNumber('TGP-1001_TEST')));
      assert.equal(classifyPayuTransactions({ status: 0, result: [] }, 500).status, 'PENDING');
    } finally {
      OrderRepository.findByReference = origFindByRef;
      OrderRepository.updatePaymentStatus = origUpdatePaymentStatus;
      PaymentRepository.findByTransactionId = origFindByTxn;
      (pool as any).query = origPoolQuery;
      PayuPaymentLinksClient.fetchTransactionDetails = origFetchTxns;
    }
  });
});
