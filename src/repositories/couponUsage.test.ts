process.env.ENV_FILE = '.env.example';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import pool from '../config/db';
import { CouponRepository } from './couponRepository';
import { OrderRepository } from './orderRepository';

test('CouponRepository.recordUsageInTransaction inserts into discount_amount column', async () => {
  const executedSql: Array<{ sql: string; params: any[] }> = [];
  const mockConnection = {
    query: async (sql: string, params: any[] = []) => {
      executedSql.push({ sql, params });
      if (sql.includes('SELECT id FROM coupon_usage WHERE order_id')) {
        return [[], []];
      }
      if (sql.includes('SELECT id, usage_limit, per_user_limit, used_count FROM coupons')) {
        return [[{ id: 2, usage_limit: null, per_user_limit: 1, used_count: 0 }], []];
      }
      if (sql.includes('SELECT COUNT(*) AS cnt FROM coupon_usage')) {
        return [[{ cnt: 0 }], []];
      }
      return [{ affectedRows: 1 }, []];
    }
  } as any;

  await CouponRepository.recordUsageInTransaction(mockConnection, {
    couponId: 2,
    userId: 8992,
    orderId: 165,
    discountApplied: 60
  });

  const insertCall = executedSql.find((c) => c.sql.includes('INSERT INTO coupon_usage'));
  assert.ok(insertCall, 'Expected INSERT INTO coupon_usage query');
  assert.ok(insertCall.sql.includes('discount_amount'), 'Expected discount_amount column');
  assert.ok(!insertCall.sql.includes('discount_applied'), 'Must not reference discount_applied column');
  assert.deepEqual(insertCall.params, [2, 8992, 165, 60]);
});

test('OrderRepository.finalizePaidPayuOrderFromPayment handles shipping-only coupon and rolls back on coupon failure', async () => {
  const origGetConnection = pool.getConnection;
  const origFindByIdOrRef = OrderRepository.findByIdOrReference;

  let committed = false;
  let rolledBack = false;
  const executedSql: Array<{ sql: string; params: any[] }> = [];
  let shouldFailCouponInsert = false;

  const mockConnection = {
    beginTransaction: async () => {
      committed = false;
      rolledBack = false;
    },
    commit: async () => {
      committed = true;
    },
    rollback: async () => {
      rolledBack = true;
    },
    release: () => {},
    query: async (sql: string, params: any[] = []) => {
      executedSql.push({ sql, params });
      if (sql.includes('FROM payments WHERE id = ? FOR UPDATE')) {
        return [[{ id: 75, transaction_id: 'TGP_INV', order_id: null, order_reference: 'TGP-681639-3715', user_id: 8992, amount: 100, payment_status: 'PENDING' }], []];
      }
      if (sql.includes('FROM orders WHERE order_reference = ? LIMIT 1 FOR UPDATE')) {
        return [[], []];
      }
      if (sql.includes('FROM products WHERE id = ? FOR UPDATE')) {
        return [[{ id: 63, name: 'Gifted Pencil', stock_quantity: 100 }], []];
      }
      if (sql.includes('UPDATE products SET stock_quantity')) {
        return [{ affectedRows: 1 }, []];
      }
      if (sql.includes('INSERT INTO orders')) {
        return [{ insertId: 165, affectedRows: 1 }, []];
      }
      if (sql.includes('SELECT id FROM coupon_usage WHERE order_id')) {
        return [[], []];
      }
      if (sql.includes('SELECT id, usage_limit, per_user_limit, used_count FROM coupons')) {
        return [[{ id: 2, usage_limit: null, per_user_limit: 1, used_count: 0 }], []];
      }
      if (sql.includes('SELECT COUNT(*) AS cnt FROM coupon_usage')) {
        return [[{ cnt: 0 }], []];
      }
      if (sql.includes('INSERT INTO coupon_usage')) {
        if (shouldFailCouponInsert) {
          const err: any = new Error('Simulated coupon usage insert failure');
          err.code = 'ER_BAD_FIELD_ERROR';
          throw err;
        }
        return [{ affectedRows: 1 }, []];
      }
      return [{ affectedRows: 1 }, []];
    }
  };

  (pool as any).getConnection = async () => mockConnection;
  OrderRepository.findByIdOrReference = async () =>
    ({
      id: '165',
      order_reference: 'TGP-681639-3715',
      user_id: '8992',
      subtotal: 100,
      shipping_fee: 0,
      discount_amount: 0,
      total_price: 100,
      order_status: 'Processing',
      payment_status: 'Paid'
    }) as any;

  const snapshot = {
    orderData: {
      order_reference: 'TGP-681639-3715',
      user_id: 8992,
      customer_name: 'Customer',
      phone: '9876543210',
      address: 'Address',
      delivery_address_snapshot: {
        customer_name: 'Customer',
        phone: '9876543210',
        house_details: 'House',
        street_area: 'Street',
        city: 'Chennai',
        state: 'TN',
        pincode: '600001',
        addressLine: 'Address'
      },
      subtotal: 100,
      shipping_fee: 0,
      discount_amount: 0,
      shipping_discount_amount: 60,
      coupon_id: 2,
      coupon_code: 'SHIPPING_01',
      total_price: 100,
      payment_method: 'PAYU'
    },
    items: [
      {
        product_id: 63,
        product_name: 'Gifted Pencil',
        price: 100,
        quantity: 1,
        total_price: 100
      }
    ]
  };

  try {
    // 1. Shipping-only coupon finalizes order with total_price=100, discount_amount=0 on orders, and discount_amount=60 on coupon_usage
    const res = await OrderRepository.finalizePaidPayuOrderFromPayment({
      paymentRowId: 75,
      orderReference: 'TGP-681639-3715',
      gatewayPaymentId: '32608804967',
      snapshot
    });
    assert.equal(committed, true);
    assert.equal(rolledBack, false);
    assert.equal(res.order.total_price, 100);

    const orderInsert = executedSql.find((c) => c.sql.includes('INSERT INTO orders'));
    assert.ok(orderInsert);
    assert.equal(orderInsert.params[11], 0); // shipping_fee
    assert.equal(orderInsert.params[12], 0); // orders.discount_amount
    assert.equal(orderInsert.params[15], 100); // orders.total_price

    const couponInsert = executedSql.find((c) => c.sql.includes('INSERT INTO coupon_usage'));
    assert.ok(couponInsert);
    assert.ok(couponInsert.sql.includes('discount_amount'));
    assert.deepEqual(couponInsert.params, [2, 8992, 165, 60]);

    // 2. Rollback on coupon usage failure
    shouldFailCouponInsert = true;
    await assert.rejects(
      OrderRepository.finalizePaidPayuOrderFromPayment({
        paymentRowId: 75,
        orderReference: 'TGP-681639-3715',
        gatewayPaymentId: '32608804967',
        snapshot
      })
    );
    assert.equal(rolledBack, true);
    assert.equal(committed, false);
  } finally {
    (pool as any).getConnection = origGetConnection;
    OrderRepository.findByIdOrReference = origFindByIdOrRef;
  }
});
