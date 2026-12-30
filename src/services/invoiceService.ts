import pool from '../config/db';
import crypto from 'crypto';
import { RowDataPacket, ResultSetHeader } from 'mysql2';
import { OrderItem } from '../types';
import { OrderRepository } from '../repositories/orderRepository';


export type InvoiceSource = 'online' | 'offline';

export const DEFAULT_HSN_CODE = '4820';
export const DEFAULT_GST_RATE = 18;

const toPaise = (amount: unknown): number => {
  const num = Number(amount);
  return Number.isFinite(num) ? Math.round(num * 100) : 0;
};

const fromPaise = (paise: number): number => Number((paise / 100).toFixed(2));

const STATE_ALIASES: Record<string, string> = {
  tn: 'tamil nadu',
  tamilnadu: 'tamil nadu',
  ka: 'karnataka',
  mh: 'maharashtra',
  dl: 'delhi',
  kl: 'kerala',
  ap: 'andhra pradesh',
  ts: 'telangana',
  tg: 'telangana',
  gj: 'gujarat',
  rj: 'rajasthan',
  up: 'uttar pradesh',
  wb: 'west bengal',
  py: 'puducherry',
  pondicherry: 'puducherry',
};

const normalizeState = (value: unknown): string => {
  const cleaned = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\(\d+\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return STATE_ALIASES[cleaned] || cleaned;
};

const ONES = [
  '', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine',
  'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen',
  'Seventeen', 'Eighteen', 'Nineteen'
];
const TENS_WORDS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function twoDigitWords(n: number): string {
  if (n < 20) return ONES[n];
  const t = Math.floor(n / 10);
  const o = n % 10;
  return o ? `${TENS_WORDS[t]} ${ONES[o]}` : TENS_WORDS[t];
}

function integerToIndianWords(num: number): string {
  if (num === 0) return 'Zero';
  const parts: string[] = [];
  const crore = Math.floor(num / 10000000);
  const lakh = Math.floor((num % 10000000) / 100000);
  const thousand = Math.floor((num % 100000) / 1000);
  const hundred = Math.floor((num % 1000) / 100);
  const rest = num % 100;

  if (crore) parts.push(`${integerToIndianWords(crore)} Crore`);
  if (lakh) parts.push(`${twoDigitWords(lakh)} Lakh`);
  if (thousand) parts.push(`${twoDigitWords(thousand)} Thousand`);
  if (hundred) parts.push(`${ONES[hundred]} Hundred`);
  if (rest) parts.push(twoDigitWords(rest));
  return parts.join(' ');
}

export function numberToIndianCurrencyWords(amount: number): string {
  const paiseTotal = Math.max(0, toPaise(amount));
  const rupees = Math.floor(paiseTotal / 100);
  const paise = paiseTotal % 100;
  const rupeePart = `${integerToIndianWords(rupees)} Rupee${rupees === 1 ? '' : 's'}`;
  if (paise > 0) {
    return `${rupeePart} and ${twoDigitWords(paise)} Paise Only`;
  }
  return `${rupeePart} Only`;
}

export function calculateGstBreakdown(params: {
  items: Array<OrderItem & { hsn_code?: string; gst_rate?: number }>;
  subtotal: number;
  discountAmount: number;
  shippingFee: number;
  totalPrice: number;
  businessState?: string;
  customerState?: string;
  hsnCode?: string;
  gstRate?: number;
}) {
  const hsnCode = params.hsnCode || DEFAULT_HSN_CODE;
  const gstRate = Number.isFinite(params.gstRate) ? Number(params.gstRate) : DEFAULT_GST_RATE;
  const bizState = normalizeState(params.businessState);
  const custState = normalizeState(params.customerState);
  const hasBizState = Boolean(bizState);
  const hasCustState = Boolean(custState);
  const isIntraState = hasBizState && hasCustState && bizState === custState;
  const isInterState = hasBizState && hasCustState && bizState !== custState;
  const supplyType: 'intra_state' | 'inter_state' | 'unconfigured' = isIntraState
    ? 'intra_state'
    : isInterState
      ? 'inter_state'
      : 'unconfigured';
  const stateWarning = !hasBizState && !hasCustState
    ? 'Registered business state and customer delivery state are missing; CGST/SGST vs IGST classification requires both states.'
    : !hasBizState
      ? 'Registered business state is missing in Admin Company Settings; CGST/SGST vs IGST classification cannot be determined.'
      : !hasCustState
        ? 'Customer delivery state is missing on this order; CGST/SGST vs IGST classification cannot be determined.'
        : null;

  const sourceItems =
    params.items && params.items.length > 0
      ? params.items
      : [
          {
            product_id: 0,
            product_name: 'Order Items',
            price: params.subtotal,
            quantity: 1,
            total_price: params.subtotal,
          },
        ];

  const grossList = sourceItems.map((item) => {
    const qty = Number(item.quantity) || 1;
    const lineTotal = item.total_price != null ? Number(item.total_price) : Number(item.price || 0) * qty;
    return toPaise(lineTotal);
  });

  const grossSubtotalPaise = grossList.reduce((sum, v) => sum + v, 0);
  const discountPaise = Math.min(grossSubtotalPaise, Math.max(0, toPaise(params.discountAmount)));

  // Proportional discount allocation across items with exact paisa reconciliation
  let remainingDiscount = discountPaise;
  const itemBreakdowns = sourceItems.map((item, idx) => {
    const grossPaise = grossList[idx];
    let itemDiscountPaise = 0;
    if (discountPaise > 0 && grossSubtotalPaise > 0) {
      if (idx === sourceItems.length - 1) {
        itemDiscountPaise = remainingDiscount;
      } else {
        itemDiscountPaise = Math.round((grossPaise / grossSubtotalPaise) * discountPaise);
        itemDiscountPaise = Math.min(itemDiscountPaise, remainingDiscount);
        remainingDiscount -= itemDiscountPaise;
      }
    }

    const netInclusivePaise = Math.max(0, grossPaise - itemDiscountPaise);
    const itemRate = Number.isFinite(item.gst_rate) ? Number(item.gst_rate) : gstRate;
    const taxablePaise = Math.round(netInclusivePaise / (1 + itemRate / 100));
    const gstPaise = netInclusivePaise - taxablePaise;

    const cgstPaise = isIntraState ? Math.floor(gstPaise / 2) : 0;
    const sgstPaise = isIntraState ? gstPaise - cgstPaise : 0;
    const igstPaise = isInterState ? gstPaise : 0;

    return {
      ...item,
      hsn_code: item.hsn_code || hsnCode,
      gst_rate: itemRate,
      discount_allocated: fromPaise(itemDiscountPaise),
      taxable_value: fromPaise(taxablePaise),
      cgst_rate: isIntraState ? itemRate / 2 : 0,
      sgst_rate: isIntraState ? itemRate / 2 : 0,
      igst_rate: isInterState ? itemRate : 0,
      cgst_amount: fromPaise(cgstPaise),
      sgst_amount: fromPaise(sgstPaise),
      igst_amount: fromPaise(igstPaise),
      gst_amount: fromPaise(gstPaise),
      net_total: fromPaise(netInclusivePaise),
    };
  });

  const taxableTotalPaise = itemBreakdowns.reduce((s, it) => s + toPaise(it.taxable_value), 0);
  const cgstTotalPaise = itemBreakdowns.reduce((s, it) => s + toPaise(it.cgst_amount), 0);
  const sgstTotalPaise = itemBreakdowns.reduce((s, it) => s + toPaise(it.sgst_amount), 0);
  const igstTotalPaise = itemBreakdowns.reduce((s, it) => s + toPaise(it.igst_amount), 0);
  const gstTotalPaise = itemBreakdowns.reduce((s, it) => s + toPaise(it.gst_amount), 0);
  const shippingPaise = Math.max(0, toPaise(params.shippingFee));
  const computedGrandPaise = taxableTotalPaise + gstTotalPaise + shippingPaise;
  const orderTotalPaise = toPaise(params.totalPrice);

  return {
    items: itemBreakdowns,
    gst_summary: {
      hsn_code: hsnCode,
      gst_rate: gstRate,
      gst_inclusive: true,
      supply_type: supplyType,
      state_warning: stateWarning,
      business_state: params.businessState || '',
      place_of_supply: params.customerState || '',
      gross_subtotal: fromPaise(grossSubtotalPaise),
      discount_amount: fromPaise(discountPaise),
      taxable_subtotal: fromPaise(taxableTotalPaise),
      cgst_rate: isIntraState ? gstRate / 2 : 0,
      sgst_rate: isIntraState ? gstRate / 2 : 0,
      igst_rate: isInterState ? gstRate : 0,
      cgst_amount: fromPaise(cgstTotalPaise),
      sgst_amount: fromPaise(sgstTotalPaise),
      igst_amount: fromPaise(igstTotalPaise),
      total_gst: fromPaise(gstTotalPaise),
      shipping_fee: fromPaise(shippingPaise),
      grand_total: fromPaise(orderTotalPaise > 0 ? orderTotalPaise : computedGrandPaise),
      reconciled: orderTotalPaise === 0 || computedGrandPaise === orderTotalPaise,
    },
  };
}

export interface OfflineSaleItemInput { product_id: number; quantity: number; }
export interface OfflineSaleInput {
  items: OfflineSaleItemInput[];
  customer?: { user_id?: number | null; name?: string; phone?: string; email?: string };
  billing: { name: string; phone: string; email?: string; address: string; city?: string; state?: string; pincode?: string };
  discount_amount?: number;
  payment_method: 'Cash' | 'UPI' | 'Card';
  payment_status?: 'Paid' | 'Pending';
  idempotency_key?: string;
}

function cleanText(value: unknown): string { return String(value ?? '').trim(); }
export function getOfflineReference(idempotencyKey: string): string {
  const digest = crypto.createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 24).toUpperCase();
  return `TGP-OFF-${digest}`;
}
export function getInvoiceSource(orderReference: string): InvoiceSource {
  return String(orderReference || '').toUpperCase().startsWith('TGP-OFF-') ? 'offline' : 'online';
}
export function getInvoiceNumber(orderReference: string): string {
  const reference = cleanText(orderReference).replace(/[^a-zA-Z0-9_-]/g, '');
  if (getInvoiceSource(reference) === 'offline') {
    const suffix = reference.replace(/^TGP-OFF-/i, '') || 'ORDER';
    return `TGP-OFF-INV-${suffix}`;
  }
  return `TGP-INV-${reference || 'ORDER'}`;
}
function toSnapshot(billing: OfflineSaleInput['billing']): Record<string, string> {
  return {
    customer_name: cleanText(billing.name), phone: cleanText(billing.phone), email: cleanText(billing.email),
    house_details: cleanText(billing.address), street_area: '', city: cleanText(billing.city), state: cleanText(billing.state),
    pincode: cleanText(billing.pincode), addressLine: [billing.address, billing.city, billing.state, billing.pincode].filter(Boolean).join(', ')
  };
}

export class InvoiceService {
  public static async getInvoice(orderIdOrReference: string | number) {
    const order = await OrderRepository.findByIdOrReference(orderIdOrReference);
    if (!order) return null;
    const source = getInvoiceSource(order.order_reference);
    if (source === 'online' && !['paid', 'captured'].includes(String(order.payment_status || '').toLowerCase())) {
      const error: any = new Error('Invoice is available only after verified online payment.');
      error.statusCode = 409;
      throw error;
    }
    if (String(order.order_status || '').toLowerCase() === 'cancelled') {
      const error: any = new Error('Cancelled orders cannot receive invoices.');
      error.statusCode = 409;
      throw error;
    }
    const business = {
      companyName: 'The Gifted Pencil',
      address: 'OMR, Chennai – 600100',
      phone: '+91 97891 58073',
      email: 'thegiftedpencilteam@gmail.com',
      gstin: '33ABAFT8068Q1ZH',
      state: 'Tamil Nadu',
      logo: null,
      bankDetails: {
        bankName: 'HDFC Bank',
        accountNumber: '50200125302449',
        ifsc: 'HDFC0010364',
      },
    } as const
    const customerState =
      order.delivery_address?.state ||
      (order as any).delivery_address_snapshot?.state ||
      '';
    const gst = calculateGstBreakdown({
      items: order.items || [],
      subtotal: Number(order.subtotal ?? order.total_price ?? 0),
      discountAmount: Number(order.discount_amount || 0),
      shippingFee: Number(order.shipping_fee || 0),
      totalPrice: Number(order.total_price || 0),
      businessState: business?.state || '',
      customerState,
    });

    return {
      ...order,
      items: gst.items,
      gst_summary: gst.gst_summary,
      tax_amount: gst.gst_summary.total_gst,
      amount_in_words: numberToIndianCurrencyWords(gst.gst_summary.grand_total),
      invoice_number: getInvoiceNumber(order.order_reference),
      invoice_date: order.created_at,
      invoice_source: source,
      sku_mode: 'product_id',
      business
    };
  }

  public static async listInvoices(params: { page?: number; limit?: number; search?: string; source?: string } = {}) {
    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(params.limit) || 10));
    const offset = (page - 1) * limit;
    const conditions: string[] = [];
    const values: any[] = [];
    if (params.source === 'online') {
      conditions.push("UPPER(o.order_reference) NOT LIKE 'TGP-OFF-%'");
      conditions.push("LOWER(COALESCE(o.payment_status, '')) IN ('paid', 'captured') AND LOWER(COALESCE(o.order_status, '')) <> 'cancelled'");
    }
    if (params.source === 'offline') conditions.push("UPPER(o.order_reference) LIKE 'TGP-OFF-%'");
    if (!params.source) conditions.push("(UPPER(o.order_reference) LIKE 'TGP-OFF-%' OR (LOWER(COALESCE(o.payment_status, '')) IN ('paid', 'captured') AND LOWER(COALESCE(o.order_status, '')) <> 'cancelled'))");
    if (params.search?.trim()) {
      const rawSearch = params.search.trim().toLowerCase();
      const q = `%${rawSearch}%`;
      const invoiceSuffix = rawSearch.startsWith('tgp-off-inv-')
        ? rawSearch.slice('tgp-off-inv-'.length)
        : rawSearch.startsWith('tgp-inv-') ? rawSearch.slice('tgp-inv-'.length) : '';
      conditions.push("(LOWER(o.order_reference) LIKE ? OR LOWER(o.customer_name) LIKE ? OR LOWER(COALESCE(o.email,'')) LIKE ? OR LOWER(COALESCE(o.phone,'')) LIKE ? OR CAST(o.id AS CHAR) LIKE ?)");
      values.push(invoiceSuffix ? `%${invoiceSuffix}%` : q, q, q, q, q);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const [countRows] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM orders o ${where}`, values);
    const [rows] = await pool.query<RowDataPacket[]>(`SELECT o.* FROM orders o ${where} ORDER BY o.id DESC LIMIT ? OFFSET ?`, [...values, limit, offset]);
    const orders = rows.map((row) => ({
      id: row.id, order_reference: row.order_reference, invoice_number: getInvoiceNumber(row.order_reference), invoice_source: getInvoiceSource(row.order_reference),
      customer_name: row.customer_name, email: row.email, phone: row.phone, total_price: Number(row.total_price || 0),
      order_status: row.order_status, payment_status: row.payment_status, payment_method: row.payment_method, created_at: row.created_at
    }));
    const total = Number(countRows[0]?.total || 0);
    return { orders, total, totalPages: Math.ceil(total / limit) || 1, page, limit };
  }

  public static async createOfflineSale(input: OfflineSaleInput) {
    if (!Array.isArray(input.items) || input.items.length === 0) throw Object.assign(new Error('At least one product is required.'), { statusCode: 400 });
    const idempotencyKey = cleanText(input.idempotency_key);
    if (!idempotencyKey || idempotencyKey.length > 200) throw Object.assign(new Error('A stable Idempotency-Key is required for offline sale creation.'), { statusCode: 400 });
    const reference = getOfflineReference(idempotencyKey);
    const prior = await OrderRepository.findByReference(reference);
    if (prior) {
      if (getInvoiceSource(prior.order_reference) !== 'offline') throw Object.assign(new Error('The idempotency key conflicts with an existing order.'), { statusCode: 409 });
      return this.getInvoice(prior.order_reference);
    }
    const name = cleanText(input.billing?.name), phone = cleanText(input.billing?.phone), address = cleanText(input.billing?.address);
    if (!name || !phone || !address) throw Object.assign(new Error('Customer name, phone, and billing address are required.'), { statusCode: 400 });
    if (!['Cash', 'UPI', 'Card'].includes(input.payment_method)) throw Object.assign(new Error('Payment method must be Cash, UPI, or Card.'), { statusCode: 400 });

    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const merged = new Map<number, number>();
      for (const raw of input.items) {
        const productId = Number(raw.product_id), quantity = Number(raw.quantity);
        if (!Number.isInteger(productId) || productId <= 0 || !Number.isInteger(quantity) || quantity <= 0) throw Object.assign(new Error('Invalid product or quantity.'), { statusCode: 400 });
        merged.set(productId, (merged.get(productId) || 0) + quantity);
      }
      if (input.customer?.user_id != null) {
        const [customerRows] = await connection.query<RowDataPacket[]>('SELECT id FROM users WHERE id = ? LIMIT 1', [Number(input.customer.user_id)]);
        if (customerRows.length === 0) throw Object.assign(new Error('Selected customer was not found.'), { statusCode: 400 });
      }
      const items: OrderItem[] = []; let subtotal = 0;
      for (const [productId, quantity] of merged) {
        const [rows] = await connection.query<RowDataPacket[]>('SELECT id, name, image, price, stock_quantity, is_active FROM products WHERE id = ? FOR UPDATE', [productId]);
        const product = rows[0];
        if (!product || !product.is_active) throw Object.assign(new Error(`Product ${productId} is not available.`), { statusCode: 400 });
        if (Number(product.stock_quantity) < quantity) throw Object.assign(new Error(`Insufficient stock for "${product.name}". Available: ${product.stock_quantity}.`), { statusCode: 400 });
        const unitPrice = Number(product.price), lineTotal = Number((unitPrice * quantity).toFixed(2));
        subtotal += lineTotal;
        items.push({ product_id: productId, product_name: String(product.name), price: unitPrice, quantity, total_price: lineTotal, image: product.image || undefined });
      }
      subtotal = Number(subtotal.toFixed(2));
      const requestedDiscount = Number(input.discount_amount || 0);
      if (!Number.isFinite(requestedDiscount) || requestedDiscount < 0 || requestedDiscount > subtotal) throw Object.assign(new Error('Discount must be between zero and the subtotal.'), { statusCode: 400 });
      const total = Number((subtotal - requestedDiscount).toFixed(2));
      const paymentStatus = input.payment_status === 'Pending' ? 'Pending' : 'Paid';
      const snapshot = toSnapshot(input.billing);
      const [orderResult] = await connection.query<ResultSetHeader>(
        `INSERT INTO orders (order_reference, user_id, customer_name, phone, email, address, city, state, pincode, delivery_address_snapshot, subtotal, shipping_fee, discount_amount, total_price, order_status, payment_status, payment_method, product_id, quantity) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [reference, input.customer?.user_id || null, name, phone, cleanText(input.billing.email) || null, address, cleanText(input.billing.city) || null, cleanText(input.billing.state) || null, cleanText(input.billing.pincode) || null, JSON.stringify(snapshot), subtotal, 0, requestedDiscount, total, paymentStatus === 'Paid' ? 'Processing' : 'Pending', paymentStatus, input.payment_method, items.length === 1 ? items[0].product_id : null, items.length === 1 ? items[0].quantity : null]
      );
      const orderId = orderResult.insertId;
      for (const item of items) {
        await connection.query('INSERT INTO order_items (order_id, product_id, product_name, product_slug, product_image, unit_price, quantity, total_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [orderId, item.product_id, item.product_name, null, item.image || null, item.price, item.quantity, item.total_price]);
        const [updated] = await connection.query<ResultSetHeader>('UPDATE products SET stock_quantity = stock_quantity - ? WHERE id = ? AND stock_quantity >= ?', [item.quantity, item.product_id, item.quantity]);
        if (updated.affectedRows !== 1) throw Object.assign(new Error(`Stock deduction failed for product ${item.product_id}.`), { statusCode: 409 });
      }
      await connection.commit();
      return this.getInvoice(orderId);
    } catch (error: any) {
      await connection.rollback();
      if (error?.code === 'ER_DUP_ENTRY') {
        const existing = await OrderRepository.findByReference(reference);
        if (existing && getInvoiceSource(existing.order_reference) === 'offline') return this.getInvoice(existing.order_reference);
      }
      throw error;
    } finally { connection.release(); }
  }
}
