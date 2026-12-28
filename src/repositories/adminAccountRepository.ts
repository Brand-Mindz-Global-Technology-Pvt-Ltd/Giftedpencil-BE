import pool from '../config/db';
import { RowDataPacket } from 'mysql2';

export type AccountSalesTypeFilter = 'all' | 'online' | 'offline';

export interface AccountSalesQueryParams {
  type?: string;
  startDate?: string;
  endDate?: string;
  search?: string;
  page?: number;
  limit?: number;
  exportAll?: boolean;
}

export interface AccountSalesRow {
  id: number;
  order_reference: string;
  customer_name: string;
  products: string;
  product_list: Array<{ name: string; quantity: number; unit_price: number; total_price: number }>;
  quantity: number;
  amount: number;
  created_at: string;
  type: 'Online' | 'Offline';
  payment_method: string;
  payment_status: string;
  order_status: string;
}

export interface AccountSalesSummary {
  totalOrders: number;
  totalSales: number;
  onlineOrders: number;
  onlineSales: number;
  offlineOrders: number;
  offlineSales: number;
}

export interface AccountSalesResult {
  rows: AccountSalesRow[];
  summary: AccountSalesSummary;
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export class AdminAccountRepository {
  /**
   * Consolidated sales query across Online Orders and Offline Sales.
   * Includes ONLY successful (`paid` / `captured`) and non-cancelled orders.
   */
  public static async getSalesReport(params: AccountSalesQueryParams = {}): Promise<AccountSalesResult> {
    const conditions: string[] = [
      "LOWER(COALESCE(o.payment_status, '')) IN ('paid', 'captured')",
      "LOWER(COALESCE(o.order_status, '')) <> 'cancelled'"
    ];
    const values: any[] = [];

    const rawType = String(params.type || 'all').trim().toLowerCase();
    if (rawType === 'online') {
      conditions.push("UPPER(COALESCE(o.order_reference, '')) NOT LIKE 'TGP-OFF-%'");
    } else if (rawType === 'offline') {
      conditions.push("UPPER(COALESCE(o.order_reference, '')) LIKE 'TGP-OFF-%'");
    }

    if (params.startDate && DATE_RE.test(params.startDate.trim())) {
      conditions.push('DATE(o.created_at) >= ?');
      values.push(params.startDate.trim());
    }

    if (params.endDate && DATE_RE.test(params.endDate.trim())) {
      conditions.push('DATE(o.created_at) <= ?');
      values.push(params.endDate.trim());
    }

    if (params.search && params.search.trim()) {
      const q = `%${params.search.trim().toLowerCase()}%`;
      conditions.push(
        "(LOWER(o.order_reference) LIKE ? OR LOWER(COALESCE(o.customer_name, '')) LIKE ? OR LOWER(COALESCE(o.email, '')) LIKE ? OR LOWER(COALESCE(o.phone, '')) LIKE ? OR CAST(o.id AS CHAR) LIKE ?)"
      );
      values.push(q, q, q, q, q);
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;

    const [summaryRows] = await pool.query<RowDataPacket[]>(
      `
      SELECT
        COUNT(*) AS totalOrders,
        COALESCE(SUM(o.total_price), 0) AS totalSales,
        COALESCE(SUM(CASE WHEN UPPER(COALESCE(o.order_reference, '')) NOT LIKE 'TGP-OFF-%' THEN 1 ELSE 0 END), 0) AS onlineOrders,
        COALESCE(SUM(CASE WHEN UPPER(COALESCE(o.order_reference, '')) NOT LIKE 'TGP-OFF-%' THEN o.total_price ELSE 0 END), 0) AS onlineSales,
        COALESCE(SUM(CASE WHEN UPPER(COALESCE(o.order_reference, '')) LIKE 'TGP-OFF-%' THEN 1 ELSE 0 END), 0) AS offlineOrders,
        COALESCE(SUM(CASE WHEN UPPER(COALESCE(o.order_reference, '')) LIKE 'TGP-OFF-%' THEN o.total_price ELSE 0 END), 0) AS offlineSales
      FROM orders o
      ${whereClause}
      `,
      values
    );

    const summary: AccountSalesSummary = {
      totalOrders: Number(summaryRows[0]?.totalOrders || 0),
      totalSales: Number(Number(summaryRows[0]?.totalSales || 0).toFixed(2)),
      onlineOrders: Number(summaryRows[0]?.onlineOrders || 0),
      onlineSales: Number(Number(summaryRows[0]?.onlineSales || 0).toFixed(2)),
      offlineOrders: Number(summaryRows[0]?.offlineOrders || 0),
      offlineSales: Number(Number(summaryRows[0]?.offlineSales || 0).toFixed(2))
    };

    const total = summary.totalOrders;
    const exportAll = Boolean(params.exportAll);
    const page = exportAll ? 1 : Math.max(1, Number(params.page) || 1);
    const limit = exportAll ? Math.max(1, total) : Math.max(1, Math.min(100, Number(params.limit) || 20));
    const offset = (page - 1) * limit;
    const totalPages = exportAll ? 1 : Math.ceil(total / limit) || 1;

    const sql = exportAll
      ? `SELECT o.* FROM orders o ${whereClause} ORDER BY o.created_at DESC, o.id DESC`
      : `SELECT o.* FROM orders o ${whereClause} ORDER BY o.created_at DESC, o.id DESC LIMIT ? OFFSET ?`;

    const [orderRows] = await pool.query<RowDataPacket[]>(
      sql,
      exportAll ? values : [...values, limit, offset]
    );

    if (orderRows.length === 0) {
      return {
        rows: [],
        summary,
        total,
        page,
        limit,
        totalPages
      };
    }

    const orderIds = orderRows.map((r) => Number(r.id));
    const [itemRows] = await pool.query<RowDataPacket[]>(
      'SELECT order_id, product_name, quantity, unit_price, total_price FROM order_items WHERE order_id IN (?) ORDER BY id ASC',
      [orderIds]
    );

    const itemsByOrderId = new Map<number, Array<{ name: string; quantity: number; unit_price: number; total_price: number }>>();
    for (const it of itemRows) {
      const oId = Number(it.order_id);
      const list = itemsByOrderId.get(oId) || [];
      list.push({
        name: String(it.product_name || 'Product'),
        quantity: Number(it.quantity || 1),
        unit_price: Number(it.unit_price || 0),
        total_price: Number(it.total_price || 0)
      });
      itemsByOrderId.set(oId, list);
    }

    const rows: AccountSalesRow[] = orderRows.map((row) => {
      const id = Number(row.id);
      const ref = String(row.order_reference || `ORD-${id}`);
      const isOffline = ref.toUpperCase().startsWith('TGP-OFF-');
      const items = itemsByOrderId.get(id) || [];

      const productList =
        items.length > 0
          ? items
          : [
              {
                name: 'Order Item',
                quantity: Number(row.quantity || 1),
                unit_price: Number(row.subtotal || row.total_price || 0),
                total_price: Number(row.total_price || 0)
              }
            ];

      const totalQty = productList.reduce((sum, it) => sum + Number(it.quantity || 0), 0);
      const productsLabel = productList
        .map((it) => (productList.length > 1 ? `${it.name} (x${it.quantity})` : it.name))
        .join(', ');

      return {
        id,
        order_reference: ref,
        customer_name: String(row.customer_name || 'Customer'),
        products: productsLabel,
        product_list: productList,
        quantity: totalQty,
        amount: Number(Number(row.total_price || 0).toFixed(2)),
        created_at:
          row.created_at instanceof Date
            ? row.created_at.toISOString()
            : String(row.created_at || ''),
        type: isOffline ? 'Offline' : 'Online',
        payment_method: String(row.payment_method || '-'),
        payment_status: String(row.payment_status || '-'),
        order_status: String(row.order_status || '-')
      };
    });

    return {
      rows,
      summary,
      total,
      page,
      limit,
      totalPages
    };
  }
}
