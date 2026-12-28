import { RowDataPacket } from 'mysql2/promise';
import pool from '../config/db';
import {
  ProductStockItem,
  RecentOrder,
  OrderStatusSummaryItem,
  TopProductItem,
  DailyDeliveryItem,
  MonthlyVolumeItem,
  MonthlyRevenueItem,
  RevenueResponseData
} from '../types/dashboard';

export class DashboardRepository {
  private static readonly SUCCESSFUL_ORDER_SQL =
    "LOWER(COALESCE(payment_status, '')) IN ('paid', 'captured') AND LOWER(COALESCE(order_status, '')) <> 'cancelled'";

  private static readonly SUCCESSFUL_ORDER_SQL_O =
    "LOWER(COALESCE(o.payment_status, '')) IN ('paid', 'captured') AND LOWER(COALESCE(o.order_status, '')) <> 'cancelled'";

  private static getLocalDateKey(d: Date): string {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  private static getMonthKey(y: number, mZeroIndexed: number): string {
    return `${y}-${String(mZeroIndexed + 1).padStart(2, '0')}`;
  }

  private static readonly SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  private static readonly SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  /**
   * Get basic product counts and stock breakdown
   */
  public static async getProductStockStats(): Promise<{
    total: number;
    lowStockCount: number;
    highStockCount: number;
    lowStockTop5: ProductStockItem[];
    highStockTop5: ProductStockItem[];
  }> {
    const [counts] = await pool.query<RowDataPacket[]>(`
      SELECT 
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN stock_quantity <= 10 THEN 1 ELSE 0 END), 0) AS lowStockCount,
        COALESCE(SUM(CASE WHEN stock_quantity > 10 THEN 1 ELSE 0 END), 0) AS highStockCount
      FROM products
      WHERE is_active = 1
    `);

    const total = Number(counts[0]?.total || 0);
    const lowStockCount = Number(counts[0]?.lowStockCount || 0);
    const highStockCount = Number(counts[0]?.highStockCount || 0);

    const [lowRows] = await pool.query<RowDataPacket[]>(`
      SELECT id, name, stock_quantity, CAST(price AS DECIMAL(10,2)) AS price, image
      FROM products
      WHERE is_active = 1
      ORDER BY stock_quantity ASC, id ASC
      LIMIT 5
    `);

    const [highRows] = await pool.query<RowDataPacket[]>(`
      SELECT id, name, stock_quantity, CAST(price AS DECIMAL(10,2)) AS price, image
      FROM products
      WHERE is_active = 1
      ORDER BY stock_quantity DESC, id ASC
      LIMIT 5
    `);

    return {
      total,
      lowStockCount,
      highStockCount,
      lowStockTop5: lowRows.map((r) => ({
        id: Number(r.id),
        name: String(r.name),
        stock: Number(r.stock_quantity),
        stock_quantity: Number(r.stock_quantity),
        price: Number(r.price),
        image: r.image ? String(r.image) : null
      })),
      highStockTop5: highRows.map((r) => ({
        id: Number(r.id),
        name: String(r.name),
        stock: Number(r.stock_quantity),
        stock_quantity: Number(r.stock_quantity),
        price: Number(r.price),
        image: r.image ? String(r.image) : null
      }))
    };
  }

  /**
   * Get customer count breakdown
   */
  public static async getCustomerStats(): Promise<{
    total: number;
    newToday: number;
    thisMonth: number;
    lastMonth: number;
  }> {
    const [rows] = await pool.query<RowDataPacket[]>(`
      SELECT 
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN DATE(created_at) = CURDATE() THEN 1 ELSE 0 END), 0) AS newToday,
        COALESCE(SUM(CASE WHEN YEAR(created_at) = YEAR(CURDATE()) AND MONTH(created_at) = MONTH(CURDATE()) THEN 1 ELSE 0 END), 0) AS thisMonth,
        COALESCE(SUM(CASE WHEN YEAR(created_at) = YEAR(CURDATE() - INTERVAL 1 MONTH) AND MONTH(created_at) = MONTH(CURDATE() - INTERVAL 1 MONTH) THEN 1 ELSE 0 END), 0) AS lastMonth
      FROM users
    `);

    return {
      total: Number(rows[0]?.total || 0),
      newToday: Number(rows[0]?.newToday || 0),
      thisMonth: Number(rows[0]?.thisMonth || 0),
      lastMonth: Number(rows[0]?.lastMonth || 0)
    };
  }

  /**
   * Get order counts breakdown (successful, non-cancelled online & offline orders only)
   */
  public static async getOrderStats(): Promise<{
    total: number;
    today: number;
    thisMonth: number;
    lastMonth: number;
  }> {
    const [rows] = await pool.query<RowDataPacket[]>(`
      SELECT 
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN DATE(created_at) = CURDATE() THEN 1 ELSE 0 END), 0) AS today,
        COALESCE(SUM(CASE WHEN YEAR(created_at) = YEAR(CURDATE()) AND MONTH(created_at) = MONTH(CURDATE()) THEN 1 ELSE 0 END), 0) AS thisMonth,
        COALESCE(SUM(CASE WHEN YEAR(created_at) = YEAR(CURDATE() - INTERVAL 1 MONTH) AND MONTH(created_at) = MONTH(CURDATE() - INTERVAL 1 MONTH) THEN 1 ELSE 0 END), 0) AS lastMonth
      FROM orders
      WHERE ${this.SUCCESSFUL_ORDER_SQL}
    `);

    return {
      total: Number(rows[0]?.total || 0),
      today: Number(rows[0]?.today || 0),
      thisMonth: Number(rows[0]?.thisMonth || 0),
      lastMonth: Number(rows[0]?.lastMonth || 0)
    };
  }

  /**
   * Get sales calculation
   * Sales criteria: Successful, non-cancelled orders (payment_status IN ('Paid', 'Captured') AND order_status <> 'Cancelled')
   */
  public static async getSalesStats(): Promise<{
    total: number;
    grossSales: number;
    today: number;
    thisMonth: number;
    lastMonth: number;
  }> {
    const [rows] = await pool.query<RowDataPacket[]>(`
      SELECT 
        COALESCE(SUM(CASE WHEN ${this.SUCCESSFUL_ORDER_SQL} THEN total_price ELSE 0 END), 0) AS totalSales,
        COALESCE(SUM(CASE WHEN LOWER(COALESCE(order_status, '')) <> 'cancelled' AND LOWER(COALESCE(payment_status, '')) <> 'failed' THEN total_price ELSE 0 END), 0) AS grossSales,
        COALESCE(SUM(CASE WHEN (${this.SUCCESSFUL_ORDER_SQL}) AND DATE(created_at) = CURDATE() THEN total_price ELSE 0 END), 0) AS today,
        COALESCE(SUM(CASE WHEN (${this.SUCCESSFUL_ORDER_SQL}) AND YEAR(created_at) = YEAR(CURDATE()) AND MONTH(created_at) = MONTH(CURDATE()) THEN total_price ELSE 0 END), 0) AS thisMonth,
        COALESCE(SUM(CASE WHEN (${this.SUCCESSFUL_ORDER_SQL}) AND YEAR(created_at) = YEAR(CURDATE() - INTERVAL 1 MONTH) AND MONTH(created_at) = MONTH(CURDATE() - INTERVAL 1 MONTH) THEN total_price ELSE 0 END), 0) AS lastMonth
      FROM orders
    `);

    return {
      total: Number(rows[0]?.totalSales || 0),
      grossSales: Number(rows[0]?.grossSales || 0),
      today: Number(rows[0]?.today || 0),
      thisMonth: Number(rows[0]?.thisMonth || 0),
      lastMonth: Number(rows[0]?.lastMonth || 0)
    };
  }

  /**
   * Get order status summary
   */
  public static async getOrderStatusSummary(): Promise<OrderStatusSummaryItem[]> {
    const [rows] = await pool.query<RowDataPacket[]>(`
      SELECT 
        order_status AS status,
        COUNT(*) AS count,
        COALESCE(SUM(total_price), 0) AS totalAmount
      FROM orders
      GROUP BY order_status
      ORDER BY count DESC
    `);

    return rows.map((r) => ({
      status: String(r.status || 'Unknown'),
      count: Number(r.count || 0),
      totalAmount: Number(r.totalAmount || 0)
    }));
  }

  /**
   * Get recent orders
   */
  public static async getRecentOrders(limit = 10): Promise<RecentOrder[]> {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 10));
    const [rows] = await pool.query<RowDataPacket[]>(`
      SELECT 
        id,
        order_reference,
        customer_name,
        email,
        phone,
        total_price,
        order_status,
        payment_status,
        payment_method,
        courier_name,
        tracking_number,
        created_at
      FROM orders
      ORDER BY id DESC
      LIMIT ?
    `, [safeLimit]);

    return rows.map((r) => ({
      id: Number(r.id),
      order_reference: String(r.order_reference),
      customer_name: String(r.customer_name || 'Customer'),
      email: String(r.email || ''),
      phone: String(r.phone || ''),
      total_price: Number(r.total_price || 0),
      order_status: String(r.order_status || 'Pending'),
      payment_status: String(r.payment_status || 'Pending'),
      payment_method: String(r.payment_method || 'Online'),
      courier_name: r.courier_name ? String(r.courier_name) : null,
      tracking_number: r.tracking_number ? String(r.tracking_number) : null,
      created_at: new Date(r.created_at).toISOString()
    }));
  }

  /**
   * Get top selling products aggregated from order_items joined with successful, non-cancelled orders
   */
  public static async getTopProducts(limit = 5): Promise<TopProductItem[]> {
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 5));
    const [rows] = await pool.query<RowDataPacket[]>(`
      SELECT 
        oi.product_id,
        COALESCE(p.name, oi.product_name) AS name,
        COALESCE(c.name, 'Stationery') AS category,
        COALESCE(SUM(oi.quantity), 0) AS totalSold,
        COALESCE(SUM(oi.total_price), 0) AS totalSales
      FROM order_items oi
      INNER JOIN orders o ON oi.order_id = o.id
      LEFT JOIN products p ON oi.product_id = p.id
      LEFT JOIN categories c ON p.category_id = c.id
      WHERE ${this.SUCCESSFUL_ORDER_SQL_O}
      GROUP BY oi.product_id, name, category
      ORDER BY totalSold DESC, totalSales DESC
      LIMIT ?
    `, [safeLimit]);

    const totalSoldAll = rows.reduce((acc, curr) => acc + Number(curr.totalSold || 0), 0);

    return rows.map((r) => {
      const sold = Number(r.totalSold || 0);
      const percentage = totalSoldAll > 0 ? Math.round((sold / totalSoldAll) * 100) : 0;
      return {
        productId: Number(r.product_id),
        name: String(r.name),
        category: String(r.category),
        totalSold: sold,
        totalSales: Number(r.totalSales || 0),
        percentage
      };
    });
  }

  /**
   * Get daily successful orders for current week vs last week (Mon-Sun)
   */
  public static async getWeeklyDeliveries(): Promise<DailyDeliveryItem[]> {
    const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

    const [rows] = await pool.query<RowDataPacket[]>(`
      SELECT 
        DAYOFWEEK(created_at) AS day_num,
        COALESCE(SUM(CASE WHEN YEARWEEK(created_at, 1) = YEARWEEK(CURDATE(), 1) THEN 1 ELSE 0 END), 0) AS this_week,
        COALESCE(SUM(CASE WHEN YEARWEEK(created_at, 1) = YEARWEEK(CURDATE() - INTERVAL 1 WEEK, 1) THEN 1 ELSE 0 END), 0) AS last_week
      FROM orders
      WHERE YEARWEEK(created_at, 1) >= YEARWEEK(CURDATE() - INTERVAL 1 WEEK, 1)
        AND ${this.SUCCESSFUL_ORDER_SQL}
      GROUP BY day_num
    `);

    const lookup: Record<string, { today: number; lastWeek: number }> = {};
    rows.forEach((r) => {
      const dNum = Number(r.day_num);
      const dayName = dNum === 1 ? 'Sun' : days[dNum - 2];
      lookup[dayName] = {
        today: Number(r.this_week || 0),
        lastWeek: Number(r.last_week || 0)
      };
    });

    return days.map((day) => ({
      name: day,
      today: lookup[day]?.today || 0,
      lastWeek: lookup[day]?.lastWeek || 0
    }));
  }

  /**
   * Get monthly successful orders across complete 6 calendar months (zero-filled)
   */
  public static async getMonthlyVolume(): Promise<MonthlyVolumeItem[]> {
    const [rows] = await pool.query<RowDataPacket[]>(`
      SELECT 
        YEAR(created_at) AS order_year,
        MONTH(created_at) AS order_month,
        COUNT(*) AS total_orders,
        COALESCE(SUM(CASE WHEN LOWER(COALESCE(order_status, '')) = 'delivered' THEN 1 ELSE 0 END), 0) AS delivered_orders
      FROM orders
      WHERE created_at >= DATE_FORMAT(CURDATE() - INTERVAL 5 MONTH, '%Y-%m-01')
        AND ${this.SUCCESSFUL_ORDER_SQL}
      GROUP BY order_year, order_month
      ORDER BY order_year ASC, order_month ASC
    `);

    const byMonth = new Map<string, { totalOrders: number; deliveredOrders: number }>();
    rows.forEach((r) => {
      const key = `${Number(r.order_year)}-${String(Number(r.order_month)).padStart(2, '0')}`;
      byMonth.set(key, {
        totalOrders: Number(r.total_orders || 0),
        deliveredOrders: Number(r.delivered_orders || 0)
      });
    });

    const now = new Date();
    const result: MonthlyVolumeItem[] = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = this.getMonthKey(d.getFullYear(), d.getMonth());
      const entry = byMonth.get(key);
      result.push({
        name: this.SHORT_MONTHS[d.getMonth()],
        totalOrders: entry?.totalOrders || 0,
        deliveredOrders: entry?.deliveredOrders || 0
      });
    }
    return result;
  }

  /**
   * Get revenue breakdown (Prepaid/Non-COD vs COD) for complete 7-day, 6-month, and 5-year buckets
   */
  public static async getRevenueBreakdown(): Promise<RevenueResponseData> {
    const [monthlyRows] = await pool.query<RowDataPacket[]>(`
      SELECT 
        YEAR(created_at) AS order_year,
        MONTH(created_at) AS order_month,
        COALESCE(SUM(CASE WHEN UPPER(COALESCE(payment_method, '')) <> 'COD' THEN total_price ELSE 0 END), 0) AS online_revenue,
        COALESCE(SUM(CASE WHEN UPPER(COALESCE(payment_method, '')) = 'COD' THEN total_price ELSE 0 END), 0) AS cod_revenue
      FROM orders
      WHERE created_at >= DATE_FORMAT(CURDATE() - INTERVAL 5 MONTH, '%Y-%m-01')
        AND ${this.SUCCESSFUL_ORDER_SQL}
      GROUP BY order_year, order_month
      ORDER BY order_year ASC, order_month ASC
    `);

    const byMonth = new Map<string, { onlineRevenue: number; codRevenue: number }>();
    monthlyRows.forEach((r) => {
      const key = `${Number(r.order_year)}-${String(Number(r.order_month)).padStart(2, '0')}`;
      byMonth.set(key, {
        onlineRevenue: Number(r.online_revenue || 0),
        codRevenue: Number(r.cod_revenue || 0)
      });
    });

    const now = new Date();
    const chartData: MonthlyRevenueItem[] = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = this.getMonthKey(d.getFullYear(), d.getMonth());
      const entry = byMonth.get(key);
      chartData.push({
        name: this.SHORT_MONTHS[d.getMonth()],
        onlineRevenue: entry?.onlineRevenue || 0,
        codRevenue: entry?.codRevenue || 0
      });
    }

    // Weekly chart data (last 7 calendar days, zero-filled)
    const [weeklyRows] = await pool.query<RowDataPacket[]>(`
      SELECT 
        DATE_FORMAT(DATE(created_at), '%Y-%m-%d') AS day_key,
        COALESCE(SUM(CASE WHEN UPPER(COALESCE(payment_method, '')) <> 'COD' THEN total_price ELSE 0 END), 0) AS online_revenue,
        COALESCE(SUM(CASE WHEN UPPER(COALESCE(payment_method, '')) = 'COD' THEN total_price ELSE 0 END), 0) AS cod_revenue
      FROM orders
      WHERE created_at >= CURDATE() - INTERVAL 6 DAY
        AND ${this.SUCCESSFUL_ORDER_SQL}
      GROUP BY day_key
      ORDER BY day_key ASC
    `);

    const byDay = new Map<string, { onlineRevenue: number; codRevenue: number }>();
    weeklyRows.forEach((r) => {
      byDay.set(String(r.day_key), {
        onlineRevenue: Number(r.online_revenue || 0),
        codRevenue: Number(r.cod_revenue || 0)
      });
    });

    const weeklyChartData: MonthlyRevenueItem[] = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const key = this.getLocalDateKey(d);
      const entry = byDay.get(key);
      weeklyChartData.push({
        name: this.SHORT_DAYS[d.getDay()],
        onlineRevenue: entry?.onlineRevenue || 0,
        codRevenue: entry?.codRevenue || 0
      });
    }

    // Yearly chart data (complete 5 calendar years, zero-filled)
    const [yearlyRows] = await pool.query<RowDataPacket[]>(`
      SELECT 
        YEAR(created_at) AS order_year,
        COALESCE(SUM(CASE WHEN UPPER(COALESCE(payment_method, '')) <> 'COD' THEN total_price ELSE 0 END), 0) AS online_revenue,
        COALESCE(SUM(CASE WHEN UPPER(COALESCE(payment_method, '')) = 'COD' THEN total_price ELSE 0 END), 0) AS cod_revenue
      FROM orders
      WHERE created_at >= MAKEDATE(YEAR(CURDATE()) - 4, 1)
        AND ${this.SUCCESSFUL_ORDER_SQL}
      GROUP BY order_year
      ORDER BY order_year ASC
    `);

    const byYear = new Map<number, { onlineRevenue: number; codRevenue: number }>();
    yearlyRows.forEach((r) => {
      byYear.set(Number(r.order_year), {
        onlineRevenue: Number(r.online_revenue || 0),
        codRevenue: Number(r.cod_revenue || 0)
      });
    });

    const yearlyChartData: MonthlyRevenueItem[] = [];
    for (let i = 4; i >= 0; i--) {
      const yr = now.getFullYear() - i;
      const entry = byYear.get(yr);
      yearlyChartData.push({
        name: String(yr),
        onlineRevenue: entry?.onlineRevenue || 0,
        codRevenue: entry?.codRevenue || 0
      });
    }

    // Summary calculations (last week vs last month, successful non-cancelled orders only)
    const [summaryRows] = await pool.query<RowDataPacket[]>(`
      SELECT 
        COALESCE(SUM(CASE WHEN YEARWEEK(created_at, 1) = YEARWEEK(CURDATE() - INTERVAL 1 WEEK, 1) AND UPPER(COALESCE(payment_method, '')) <> 'COD' THEN total_price ELSE 0 END), 0) AS last_week_online,
        COALESCE(SUM(CASE WHEN YEARWEEK(created_at, 1) = YEARWEEK(CURDATE() - INTERVAL 1 WEEK, 1) AND UPPER(COALESCE(payment_method, '')) = 'COD' THEN total_price ELSE 0 END), 0) AS last_week_cod,
        COALESCE(SUM(CASE WHEN YEAR(created_at) = YEAR(CURDATE() - INTERVAL 1 MONTH) AND MONTH(created_at) = MONTH(CURDATE() - INTERVAL 1 MONTH) AND UPPER(COALESCE(payment_method, '')) <> 'COD' THEN total_price ELSE 0 END), 0) AS last_month_online,
        COALESCE(SUM(CASE WHEN YEAR(created_at) = YEAR(CURDATE() - INTERVAL 1 MONTH) AND MONTH(created_at) = MONTH(CURDATE() - INTERVAL 1 MONTH) AND UPPER(COALESCE(payment_method, '')) = 'COD' THEN total_price ELSE 0 END), 0) AS last_month_cod
      FROM orders
      WHERE ${this.SUCCESSFUL_ORDER_SQL}
    `);

    const s = summaryRows[0] || {};
    const lastWeekOnline = Number(s.last_week_online || 0);
    const lastWeekCod = Number(s.last_week_cod || 0);
    const lastMonthOnline = Number(s.last_month_online || 0);
    const lastMonthCod = Number(s.last_month_cod || 0);

    return {
      chartData,
      weeklyChartData,
      yearlyChartData,
      summary: {
        lastWeek: {
          onlineRevenue: lastWeekOnline,
          codRevenue: lastWeekCod,
          total: lastWeekOnline + lastWeekCod
        },
        lastMonth: {
          onlineRevenue: lastMonthOnline,
          codRevenue: lastMonthCod,
          total: lastMonthOnline + lastMonthCod
        }
      }
    };
  }
}
