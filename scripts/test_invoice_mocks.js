const assert = require('node:assert/strict');
const { InvoiceService, getOfflineReference } = require('../dist/services/invoiceService');
const { OrderRepository } = require('../dist/repositories/orderRepository');
const db = require('../dist/config/db').default;
async function run() {
  const originalFind = OrderRepository.findByReference; const originalGetInvoice = InvoiceService.getInvoice; const originalGetConnection = db.getConnection;
  let stored = null; let inserted = 0; let stockUpdates = 0;
  OrderRepository.findByReference = async (reference) => stored && stored.order_reference === reference ? stored : null;
  InvoiceService.getInvoice = async (reference) => { const resolved = typeof reference === 'number' && stored ? stored.order_reference : reference; return { order_reference: resolved, total_price: 100, invoice_number: `TGP-OFF-INV-${resolved}` }; };
  db.getConnection = async () => ({ beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {}, query: async (sql, params) => {
    if (sql.startsWith('SELECT id, name')) return [[{ id: 7, name: 'Fixture Product', image: null, price: 100, stock_quantity: 3, is_active: 1 }], []];
    if (sql.startsWith('INSERT INTO orders')) { inserted += 1; stored = { order_reference: params[0] }; return [{ insertId: 77 }, []]; }
    if (sql.startsWith('INSERT INTO order_items')) return [{}, []];
    if (sql.startsWith('UPDATE products')) { stockUpdates += 1; return [{ affectedRows: 1 }, []]; }
    throw new Error(`Unexpected mock query: ${sql}`);
  } });
  try {
    const input = { items: [{ product_id: 7, quantity: 1 }], billing: { name: 'Walk-in', phone: '9999999999', address: 'Fixture address' }, payment_method: 'Cash', idempotency_key: 'fixture-idempotency-key' };
    const first = await InvoiceService.createOfflineSale(input); const second = await InvoiceService.createOfflineSale(input);
    assert.equal(first.order_reference, second.order_reference); assert.equal(inserted, 1); assert.equal(stockUpdates, 1); assert.equal(getOfflineReference(input.idempotency_key), getOfflineReference(input.idempotency_key));
    console.log('Offline idempotency/stock mock checks passed. No database connection or writes were used.');
  } finally { OrderRepository.findByReference = originalFind; InvoiceService.getInvoice = originalGetInvoice; db.getConnection = originalGetConnection; }
}
run().catch((error) => { console.error(error); process.exitCode = 1; });