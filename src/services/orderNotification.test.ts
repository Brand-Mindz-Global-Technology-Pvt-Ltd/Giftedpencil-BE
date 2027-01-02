import assert from 'node:assert/strict';
import pool from '../config/db';
import { OrderRepository } from '../repositories/orderRepository';
import { EmailService } from './emailService';
import {
  MAX_DELIVERY_ATTEMPTS,
  OrderNotificationService,
  RETRY_BACKOFF_SECONDS
} from './orderNotificationService';
import { OrderNotificationWorker } from './orderNotificationWorker';
import { Order } from '../types';

async function runNotificationTests() {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalRecipient = process.env.ADMIN_ORDER_NOTIFICATION_EMAIL;
  const originalFrontendUrl = process.env.FRONTEND_URL;
  const originalIsConfigured = EmailService.isConfigured;
  const originalSendEmail = EmailService.sendEmail;
  const originalQuery = pool.query;
  const originalGetConnection = pool.getConnection;
  const originalFindByIdOrRef = OrderRepository.findByIdOrReference;

  const notificationsTable: Array<any> = [];
  const ordersStore = new Map<number, Order>();
  let nextNotifId = 1;
  const sentEmails: Array<any> = [];
  let smtpConfigured = true;
  let smtpBehavior: 'OK' | 'FAIL' | 'AMBIGUOUS' | 'SLOW_OK' = 'OK';
  let simulateMissingTable = false;

  const nowMs = () => Date.now();

  const handleNotificationSql = async (sql: string, params: any[] = []) => {
    const s = String(sql).trim();
    if (simulateMissingTable && s.includes('admin_order_notifications')) {
      const err: any = new Error('Table does not exist');
      err.code = 'ER_NO_SUCH_TABLE';
      throw err;
    }

    if (s.startsWith('INSERT IGNORE INTO admin_order_notifications')) {
      const orderId = Number(params[0]);
      const type = params[2];
      const dup = notificationsTable.find((r) => r.order_id === orderId && r.notification_type === type);
      if (dup) {
        return [{ insertId: 0, affectedRows: 0 }];
      }
      const row = {
        id: nextNotifId++,
        order_id: orderId,
        order_reference: params[1],
        notification_type: type,
        recipient_email: params[3],
        status: 'PENDING',
        attempts: 0,
        message_id: null,
        last_error: null,
        next_retry_at: new Date(),
        sent_at: null,
        created_at: new Date(),
        updated_at: new Date()
      };
      notificationsTable.push(row);
      return [{ insertId: row.id, affectedRows: 1 }];
    }

    if (s.startsWith('INSERT INTO admin_order_notifications')) {
      const orderId = Number(params[0]);
      const type = params[2];
      const dup = notificationsTable.find((r) => r.order_id === orderId && r.notification_type === type);
      if (dup) {
        const err: any = new Error('Duplicate entry');
        err.code = 'ER_DUP_ENTRY';
        throw err;
      }
      const row = {
        id: nextNotifId++,
        order_id: orderId,
        order_reference: params[1],
        notification_type: type,
        recipient_email: params[3],
        status: 'PROCESSING',
        attempts: 1,
        message_id: null,
        last_error: null,
        next_retry_at: null,
        sent_at: null,
        created_at: new Date(),
        updated_at: new Date()
      };
      notificationsTable.push(row);
      return [{ insertId: row.id, affectedRows: 1 }];
    }

    if (s.startsWith('SELECT id, order_id, order_reference, status, attempts') && s.includes('FROM admin_order_notifications')) {
      const type = params[0];
      const maxAttempts = Number(params[1]);
      const limit = Number(params[2]);
      const due = notificationsTable
        .filter((r) => {
          if (r.notification_type !== type) return false;
          if (r.status === 'PENDING') return true;
          if (r.status === 'FAILED' && r.attempts < maxAttempts) {
            return !r.next_retry_at || new Date(r.next_retry_at).getTime() <= nowMs();
          }
          return false;
        })
        .slice(0, limit);
      return [due];
    }

    if (s.startsWith('SELECT attempts FROM admin_order_notifications')) {
      const row = notificationsTable.find((r) => r.order_id === Number(params[0]) && r.notification_type === params[1]);
      return [row ? [{ attempts: row.attempts }] : []];
    }

    if (s.startsWith('SELECT status') && s.includes('FROM admin_order_notifications')) {
      const row = notificationsTable.find((r) => r.order_id === Number(params[0]) && r.notification_type === params[1]);
      return [row ? [row] : []];
    }

    if (s.startsWith('UPDATE admin_order_notifications')) {
      if (s.includes("SET status = 'AMBIGUOUS'") && s.includes("WHERE status = 'PROCESSING'")) {
        const staleMinutes = Number(params[0]);
        let count = 0;
        for (const r of notificationsTable) {
          if (r.status === 'PROCESSING' && nowMs() - new Date(r.updated_at).getTime() >= staleMinutes * 60 * 1000) {
            r.status = 'AMBIGUOUS';
            r.last_error = r.last_error || 'STALE_PROCESSING_TIMEOUT: Worker or process stopped before SMTP outcome was recorded';
            r.next_retry_at = null;
            r.updated_at = new Date();
            count += 1;
          }
        }
        return [{ affectedRows: count }];
      }

      if (s.includes("SET status = 'AMBIGUOUS'")) {
        const row = notificationsTable.find((r) => r.order_id === Number(params[1]) && r.notification_type === params[2]);
        if (row) {
          row.status = 'AMBIGUOUS';
          row.last_error = params[0];
          row.next_retry_at = null;
          row.updated_at = new Date();
        }
        return [{ affectedRows: row ? 1 : 0 }];
      }

      if (s.includes("SET status = 'PROCESSING'")) {
        const orderId = Number(params[0]);
        const type = params[1];
        const maxAttempts = Number(params[2]);
        const row = notificationsTable.find((r) => {
          if (r.order_id !== orderId || r.notification_type !== type) return false;
          if (r.status === 'PENDING') return true;
          if (r.status === 'FAILED' && r.attempts < maxAttempts) {
            return !r.next_retry_at || new Date(r.next_retry_at).getTime() <= nowMs();
          }
          return false;
        });
        if (!row) return [{ affectedRows: 0 }];
        row.status = 'PROCESSING';
        row.attempts += 1;
        row.next_retry_at = null;
        row.updated_at = new Date();
        return [{ affectedRows: 1 }];
      }

      if (s.includes("SET status = 'SENT'")) {
        const row = notificationsTable.find((r) => r.order_id === Number(params[1]) && r.notification_type === params[2]);
        if (row) {
          row.status = 'SENT';
          row.message_id = params[0];
          row.last_error = null;
          row.next_retry_at = null;
          row.sent_at = new Date();
          row.updated_at = new Date();
        }
        return [{ affectedRows: row ? 1 : 0 }];
      }

      if (s.includes("SET status = 'FAILED'")) {
        if (s.includes("last_error = 'SMTP_NOT_CONFIGURED'")) {
          if (s.includes('DATE_ADD')) {
            const delaySec = Number(params[0]);
            const row = notificationsTable.find((r) => r.order_id === Number(params[1]) && r.notification_type === params[2]);
            if (row) {
              row.status = 'FAILED';
              row.last_error = 'SMTP_NOT_CONFIGURED';
              row.next_retry_at = new Date(nowMs() + delaySec * 1000);
              row.updated_at = new Date();
            }
          } else {
            const row = notificationsTable.find((r) => r.order_id === Number(params[0]) && r.notification_type === params[1]);
            if (row) {
              row.status = 'FAILED';
              row.last_error = 'SMTP_NOT_CONFIGURED';
              row.next_retry_at = null;
              row.updated_at = new Date();
            }
          }
          return [{ affectedRows: 1 }];
        }

        if (s.includes('DATE_ADD')) {
          const errMsg = params[0];
          const delaySec = Number(params[1]);
          const row = notificationsTable.find((r) => r.order_id === Number(params[2]) && r.notification_type === params[3]);
          if (row) {
            row.status = 'FAILED';
            row.last_error = errMsg;
            row.next_retry_at = new Date(nowMs() + delaySec * 1000);
            row.updated_at = new Date();
          }
          return [{ affectedRows: 1 }];
        }

        const errMsg = params[0];
        const row = notificationsTable.find((r) => r.order_id === Number(params[1]) && r.notification_type === params[2]);
        if (row) {
          row.status = 'FAILED';
          row.last_error = errMsg;
          row.next_retry_at = null;
          row.updated_at = new Date();
        }
        return [{ affectedRows: 1 }];
      }
    }

    return [[]];
  };

  try {
    process.env.NODE_ENV = 'test';
    process.env.ADMIN_ORDER_NOTIFICATION_EMAIL = 'thegiftedpenciladmin@gmail.com';
    process.env.FRONTEND_URL = 'https://thegiftedpencil.com';

    EmailService.isConfigured = () => smtpConfigured;
    EmailService.sendEmail = async (payload: any) => {
      if (smtpBehavior === 'FAIL') {
        throw new Error('Simulated SMTP connection refused');
      }
      if (smtpBehavior === 'AMBIGUOUS') {
        throw new Error('Ambiguous SMTP DATA timeout after sending body');
      }
      if (smtpBehavior === 'SLOW_OK') {
        await new Promise((r) => setTimeout(r, 80));
      }
      sentEmails.push(payload);
      return { success: true as const, messageId: `<msg-${sentEmails.length}@thegiftedpencil.com>` };
    };

    (pool as any).query = async (sql: string, params: any[] = []) => handleNotificationSql(sql, params);
    OrderRepository.findByIdOrReference = async (idOrRef: string | number) => {
      return ordersStore.get(Number(idOrRef)) || null;
    };

    const baseOrder: Order = {
      id: '101',
      order_reference: 'TGP-101',
      customer_name: 'Aarav <script>alert(1)</script>',
      email: 'aarav@example.com',
      phone: '9876543210',
      address: '12 Anna Salai',
      delivery_address: {
        customer_name: 'Aarav <script>alert(1)</script>',
        email: 'aarav@example.com',
        phone: '9876543210',
        house_details: '12 Anna Salai',
        street_area: 'Mount Road',
        addressLine: '12 Anna Salai, Chennai, Tamil Nadu - 600002',
        city: 'Chennai',
        state: 'Tamil Nadu',
        pincode: '600002'
      },
      items: [{ product_id: 1, product_name: 'Gift Journal', quantity: 2, price: 250, total_price: 500 }],
      subtotal: 500,
      shipping_fee: 0,
      discount_amount: 50,
      coupon_code: 'SAVE50',
      total_price: 450,
      total_quantity: 2,
      payment_method: 'PAYU',
      payment_status: 'Paid',
      order_status: 'Processing',
      payment_id: 'PAYU-TXN-999',
      created_at: '2026-12-31T10:00:00.000Z',
      updated_at: '2026-12-31T10:00:00.000Z'
    };

    // 1. Successful PayU order sends 1 escaped email
    const r1 = await OrderNotificationService.notifyNewOrder(baseOrder, { payuTransactionId: 'PAYU-TXN-999' });
    assert.equal(r1.sent, true);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, 'thegiftedpenciladmin@gmail.com');
    assert.equal(sentEmails[0].subject, 'New Order Received – TGP-101');
    assert.ok(sentEmails[0].html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(!sentEmails[0].html.includes('<script>alert(1)</script>'));
    assert.ok(sentEmails[0].html.includes('https://thegiftedpencil.com/admin/orders'));

    // 2. Concurrent / duplicate calls send 0 extra emails
    const [d1, d2] = await Promise.all([
      OrderNotificationService.notifyNewOrder(baseOrder, { payuTransactionId: 'PAYU-TXN-999' }),
      OrderNotificationService.notifyNewOrder(baseOrder, { payuTransactionId: 'PAYU-TXN-999' })
    ]);
    assert.equal(d1.skipped, true);
    assert.equal(d2.skipped, true);
    assert.equal(sentEmails.length, 1);

    // 3. Successful COD order sends 1 notification
    const rCod = await OrderNotificationService.notifyNewOrder({
      ...baseOrder,
      id: '102',
      order_reference: 'TGP-102',
      payment_method: 'COD',
      payment_status: 'Pending',
      order_status: 'Pending',
      payment_id: undefined
    });
    assert.equal(rCod.sent, true);
    assert.equal(sentEmails.length, 2);

    // 4. Ineligible states send 0 emails
    assert.equal((await OrderNotificationService.notifyNewOrder({ ...baseOrder, id: '103', payment_status: 'Failed' })).skipped, true);
    assert.equal((await OrderNotificationService.notifyNewOrder({ ...baseOrder, id: '104', payment_status: 'Pending' })).skipped, true);
    assert.equal((await OrderNotificationService.notifyNewOrder({ ...baseOrder, id: '105', order_status: 'Cancelled' })).skipped, true);
    assert.equal((await OrderNotificationService.notifyNewOrder({ ...baseOrder, id: '106', order_reference: 'TGP-OFF-123' })).skipped, true);
    assert.equal(sentEmails.length, 2);

    // 5. Production disables delivery if ADMIN_ORDER_NOTIFICATION_EMAIL is missing or outbox table missing
    process.env.NODE_ENV = 'production';
    delete process.env.ADMIN_ORDER_NOTIFICATION_EMAIL;
    const rProdNoRecip = await OrderNotificationService.notifyNewOrder({ ...baseOrder, id: '107', order_reference: 'TGP-107' });
    assert.equal(rProdNoRecip.reason, 'ADMIN_RECIPIENT_NOT_CONFIGURED');

    process.env.ADMIN_ORDER_NOTIFICATION_EMAIL = 'thegiftedpenciladmin@gmail.com';
    simulateMissingTable = true;
    const rProdNoTable = await OrderNotificationService.notifyNewOrder({ ...baseOrder, id: '108', order_reference: 'TGP-108' });
    assert.equal(rProdNoTable.reason, 'DURABLE_OUTBOX_UNAVAILABLE');
    simulateMissingTable = false;
    process.env.NODE_ENV = 'test';

    // 6. Stale PROCESSING row (>5 min old) is marked AMBIGUOUS and NEVER automatically resent
    notificationsTable.push({
      id: 99,
      order_id: 109,
      order_reference: 'TGP-109',
      notification_type: 'ADMIN_NEW_ORDER',
      recipient_email: 'thegiftedpenciladmin@gmail.com',
      status: 'PROCESSING',
      attempts: 1,
      last_error: null,
      next_retry_at: null,
      updated_at: new Date(Date.now() - 10 * 60 * 1000)
    });
    const staleMarked = await OrderNotificationService.markStaleProcessingAsAmbiguous();
    assert.equal(staleMarked, 1);
    const staleRow = notificationsTable.find((r) => r.order_id === 109);
    assert.equal(staleRow.status, 'AMBIGUOUS');
    const rStale = await OrderNotificationService.notifyNewOrder({ ...baseOrder, id: '109', order_reference: 'TGP-109' });
    assert.equal(rStale.skipped, true);
    assert.equal(sentEmails.length, 2);

    // 7. Ambiguous SMTP error is marked AMBIGUOUS and not blindly resent
    smtpBehavior = 'AMBIGUOUS';
    const rAmb = await OrderNotificationService.notifyNewOrder({ ...baseOrder, id: '110', order_reference: 'TGP-110' });
    assert.equal(rAmb.reason, 'AMBIGUOUS_DELIVERY');
    smtpBehavior = 'OK';
    const rAmbRetry = await OrderNotificationService.notifyNewOrder({ ...baseOrder, id: '110', order_reference: 'TGP-110' });
    assert.equal(rAmbRetry.skipped, true);
    assert.equal(sentEmails.length, 2);

    // 8. Missing SMTP config handled safely
    smtpConfigured = false;
    const rNoSmtp = await OrderNotificationService.notifyNewOrder({ ...baseOrder, id: '111', order_reference: 'TGP-111' });
    assert.equal(rNoSmtp.reason, 'SMTP_NOT_CONFIGURED');
    smtpConfigured = true;

    // 9. Durable outbox enqueue inside transaction (closes post-commit crash gap) + SAVEPOINT safety on missing table
    const mockConnQueries: string[] = [];
    const mockConnection = {
      query: async (sql: string, params: any[] = []) => {
        mockConnQueries.push(String(sql).trim());
        return handleNotificationSql(sql, params);
      }
    } as any;

    const order112: Order = { ...baseOrder, id: '112', order_reference: 'TGP-112' };
    ordersStore.set(112, order112);
    const enqRes = await OrderNotificationService.enqueueInTransaction(mockConnection, {
      id: 112,
      order_reference: 'TGP-112',
      payment_method: 'PAYU',
      payment_status: 'Paid',
      order_status: 'Processing'
    });
    assert.equal(enqRes, 'ENQUEUED');
    assert.ok(mockConnQueries.some((q) => q.includes('SAVEPOINT admin_notif_outbox')));
    const queuedRow = notificationsTable.find((r) => r.order_id === 112);
    assert.equal(queuedRow.status, 'PENDING');
    assert.equal(queuedRow.attempts, 0);

    // Worker automatically delivers PENDING row left after simulated post-commit crash (no webhook/verify needed)
    await OrderNotificationWorker.runCycle();
    assert.equal(queuedRow.status, 'SENT');
    assert.equal(queuedRow.attempts, 1);
    assert.equal(sentEmails.length, 3);

    // SAVEPOINT rollback when table is missing does not throw or abort order transaction
    simulateMissingTable = true;
    const enqMissing = await OrderNotificationService.enqueueInTransaction(mockConnection, {
      id: 113,
      order_reference: 'TGP-113',
      payment_method: 'PAYU',
      payment_status: 'Paid',
      order_status: 'Processing'
    });
    assert.equal(enqMissing, 'UNAVAILABLE');
    assert.ok(mockConnQueries.some((q) => q.includes('ROLLBACK TO SAVEPOINT admin_notif_outbox')));
    simulateMissingTable = false;

    // 10. Bounded retry with exponential backoff on confirmed transient SMTP failures
    const order114: Order = { ...baseOrder, id: '114', order_reference: 'TGP-114' };
    ordersStore.set(114, order114);
    await OrderNotificationService.enqueueInTransaction(mockConnection, {
      id: 114,
      order_reference: 'TGP-114',
      payment_method: 'PAYU',
      payment_status: 'Paid',
      order_status: 'Processing'
    });
    const retryRow = notificationsTable.find((r) => r.order_id === 114);

    smtpBehavior = 'FAIL';
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt++) {
      // Make row due now for deterministic test execution
      retryRow.next_retry_at = new Date(Date.now() - 1000);
      await OrderNotificationWorker.runCycle();
      assert.equal(retryRow.status, 'FAILED');
      assert.equal(retryRow.attempts, attempt);
      if (attempt < MAX_DELIVERY_ATTEMPTS) {
        assert.ok(retryRow.next_retry_at instanceof Date, `Attempt ${attempt} should schedule next_retry_at`);
        const expectedDelay = RETRY_BACKOFF_SECONDS[Math.min(attempt - 1, RETRY_BACKOFF_SECONDS.length - 1)];
        const actualDelaySec = Math.round((retryRow.next_retry_at.getTime() - Date.now()) / 1000);
        assert.ok(
          actualDelaySec >= expectedDelay - 5 && actualDelaySec <= expectedDelay + 5,
          `Expected ~${expectedDelay}s backoff, got ${actualDelaySec}s`
        );
      } else {
        assert.equal(retryRow.next_retry_at, null, 'Exhausted retries must clear next_retry_at');
      }
    }
    smtpBehavior = 'OK';
    // Even if SMTP recovers now, exhausted attempts must NOT retry again
    await OrderNotificationWorker.runCycle();
    assert.equal(retryRow.attempts, MAX_DELIVERY_ATTEMPTS);
    assert.equal(sentEmails.length, 3);

    // 11. Atomic claiming prevents duplicate delivery when worker & notifyNewOrder race on a PENDING row
    const order115: Order = { ...baseOrder, id: '115', order_reference: 'TGP-115' };
    ordersStore.set(115, order115);
    await OrderNotificationService.enqueueInTransaction(mockConnection, {
      id: 115,
      order_reference: 'TGP-115',
      payment_method: 'PAYU',
      payment_status: 'Paid',
      order_status: 'Processing'
    });
    smtpBehavior = 'SLOW_OK';
    await Promise.all([
      OrderNotificationWorker.runCycle(),
      OrderNotificationService.notifyNewOrder(order115),
      OrderNotificationService.notifyNewOrder(order115)
    ]);
    smtpBehavior = 'OK';
    assert.equal(sentEmails.length, 4);
    assert.equal(notificationsTable.find((r) => r.order_id === 115).status, 'SENT');

    // 12. OrderRepository.createOrderWithItems (COD) enqueues durable PENDING notification inside transaction before commit
    const codQueries: string[] = [];
    (pool as any).getConnection = async () => ({
      beginTransaction: async () => {},
      commit: async () => {
        codQueries.push('COMMIT');
      },
      rollback: async () => {},
      release: () => {},
      query: async (sql: string, params: any[] = []) => {
        const s = String(sql).trim();
        codQueries.push(s);
        if (s.includes('FROM products WHERE id = ? FOR UPDATE')) {
          return [[{ id: 1, name: 'Gift Journal', stock_quantity: 10 }]];
        }
        if (s.includes('INSERT INTO orders')) return [{ insertId: 116, affectedRows: 1 }];
        if (s.includes('admin_order_notifications')) return handleNotificationSql(sql, params);
        return [{ affectedRows: 1 }];
      }
    });
    (pool as any).query = async (sql: string, params: any[] = []) => {
      const s = String(sql).trim();
      if (s.startsWith('SELECT * FROM orders')) {
        return [[{ id: 116, order_reference: 'TGP-116', payment_method: 'COD', payment_status: 'Pending', order_status: 'Pending', subtotal: 250, shipping_fee: 0, discount_amount: 0, total_price: 250 }]];
      }
      if (s.startsWith('SELECT * FROM order_items')) return [[]];
      return handleNotificationSql(sql, params);
    };
    await OrderRepository.createOrderWithItems(
      {
        order_reference: 'TGP-116',
        customer_name: 'Riya',
        phone: '9876543210',
        email: 'riya@example.com',
        address: '10 MG Road',
        delivery_address_snapshot: baseOrder.delivery_address!,
        subtotal: 250,
        shipping_fee: 0,
        total_price: 250,
        order_status: 'Pending',
        payment_status: 'Pending',
        payment_method: 'COD'
      },
      [{ product_id: 1, product_name: 'Gift Journal', price: 250, quantity: 1, total_price: 250 }]
    );
    const outboxIdx = codQueries.findIndex((q) => q.includes('INSERT IGNORE INTO admin_order_notifications'));
    const commitIdx = codQueries.indexOf('COMMIT');
    assert.ok(outboxIdx !== -1 && commitIdx !== -1 && outboxIdx < commitIdx, 'Outbox INSERT must occur before COMMIT');
    assert.equal(notificationsTable.find((r) => r.order_id === 116)?.status, 'PENDING');

    // 13. Safe worker start/stop lifecycle
    OrderNotificationWorker.start({ pollIntervalMs: 60_000, initialDelayMs: -1 });
    assert.equal(OrderNotificationWorker.isRunning(), true);
    OrderNotificationWorker.start({ pollIntervalMs: 60_000, initialDelayMs: -1 }); // idempotent
    assert.equal(OrderNotificationWorker.isRunning(), true);
    await OrderNotificationWorker.stop();
    assert.equal(OrderNotificationWorker.isRunning(), false);

    console.log('ALL PERMANENT ORDER NOTIFICATION TESTS PASSED!');
  } finally {
    await OrderNotificationWorker.stop();
    process.env.NODE_ENV = originalNodeEnv;
    process.env.ADMIN_ORDER_NOTIFICATION_EMAIL = originalRecipient;
    process.env.FRONTEND_URL = originalFrontendUrl;
    EmailService.isConfigured = originalIsConfigured;
    EmailService.sendEmail = originalSendEmail;
    (pool as any).query = originalQuery;
    (pool as any).getConnection = originalGetConnection;
    OrderRepository.findByIdOrReference = originalFindByIdOrRef;
  }
}

runNotificationTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
