import { RowDataPacket, ResultSetHeader } from 'mysql2';
import pool from '../config/db';
import { ProductRepository } from './productRepository';
import {
  AdminReviewModel,
  AdminReviewQueryParams,
  AdminReviewSummaryCounts,
  CustomerReviewSummaryItem,
  OrderReviewEligibilityResult,
  PublicProductReview,
  PublicProductReviewsResult,
  ReviewStatus
} from '../types/review';

function toIsoStringOrNull(val: any): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  const parsed = new Date(val);
  return isNaN(parsed.getTime()) ? String(val) : parsed.toISOString();
}

function toIsoString(val: any): string {
  return toIsoStringOrNull(val) || new Date().toISOString();
}

function isMissingTableError(error: any): boolean {
  return Boolean(error && (error.code === 'ER_NO_SUCH_TABLE' || error.errno === 1146));
}

function createMigrationPendingError(): Error {
  const err: any = new Error('Product reviews table is not initialized yet. Run backend/reviews_migration.sql first.');
  err.statusCode = 503;
  err.code = 'REVIEWS_TABLE_NOT_INITIALIZED';
  return err;
}

export class ReviewRepository {
  private static mapCustomerReviewRow(row: any): CustomerReviewSummaryItem {
    return {
      id: Number(row.id),
      productId: Number(row.product_id),
      orderId: Number(row.order_id),
      orderReference: String(row.order_reference || row.order_id),
      productName: String(row.product_name || ''),
      rating: Number(row.rating),
      reviewText: String(row.review_text || ''),
      status: String(row.status) as ReviewStatus,
      isVerifiedPurchase: Boolean(row.is_verified_purchase),
      createdAt: toIsoString(row.created_at),
      reviewedAt: toIsoStringOrNull(row.reviewed_at)
    };
  }

  private static mapAdminReviewRow(row: any): AdminReviewModel {
    return {
      id: Number(row.id),
      userId: Number(row.user_id),
      customerIdentifier: `USR-${row.user_id}`,
      customerName: String(row.customer_name || 'Customer'),
      productId: Number(row.product_id),
      productName: String(row.product_name || 'Product'),
      productSlug: String(row.product_slug || ''),
      orderId: Number(row.order_id),
      orderReference: String(row.order_reference || row.order_id),
      rating: Number(row.rating),
      reviewText: String(row.review_text || ''),
      status: String(row.status) as ReviewStatus,
      isVerifiedPurchase: Boolean(row.is_verified_purchase),
      adminNote: row.admin_note ? String(row.admin_note) : null,
      reviewedByAdminId: row.reviewed_by_admin_id != null ? Number(row.reviewed_by_admin_id) : null,
      reviewedByAdminName: row.reviewed_by_admin_name ? String(row.reviewed_by_admin_name) : null,
      reviewedAt: toIsoStringOrNull(row.reviewed_at),
      createdAt: toIsoString(row.created_at),
      updatedAt: toIsoString(row.updated_at)
    };
  }

  /**
   * Create a pending verified-purchase review inside a single row-locked transaction:
   * - Verifies active user exists
   * - Verifies product exists
   * - Locks order owned by user and verifies order_status === 'delivered'
   * - Verifies product belongs to that order via order_items
   * - Enforces 1 review per customer per product under FOR UPDATE lock + unique index
   */
  public static async createPendingReview(data: {
    userId: number;
    orderId: number;
    productId: number;
    rating: number;
    reviewText: string;
  }): Promise<AdminReviewModel> {
    const connection = await pool.getConnection();
    let insertedReviewId = 0;

    try {
      await connection.beginTransaction();

      const [userRows] = await connection.query<RowDataPacket[]>(
        `SELECT id, name, account_status FROM users WHERE id = ? LIMIT 1`,
        [data.userId]
      );
      if (userRows.length === 0 || (userRows[0].account_status && userRows[0].account_status !== 'active')) {
        const err: any = new Error('Authenticated customer account not found or inactive.');
        err.statusCode = 401;
        err.code = 'UNAUTHORIZED_CUSTOMER';
        throw err;
      }

      const [productRows] = await connection.query<RowDataPacket[]>(
        `SELECT id, name FROM products WHERE id = ? LIMIT 1`,
        [data.productId]
      );
      if (productRows.length === 0) {
        const err: any = new Error('Selected product was not found.');
        err.statusCode = 404;
        err.code = 'PRODUCT_NOT_FOUND';
        throw err;
      }

      const [orderRows] = await connection.query<RowDataPacket[]>(
        `SELECT id, user_id, order_reference, order_status
         FROM orders
         WHERE id = ? AND user_id = ?
         LIMIT 1
         FOR UPDATE`,
        [data.orderId, data.userId]
      );
      if (orderRows.length === 0) {
        const err: any = new Error('Order not found for the authenticated customer.');
        err.statusCode = 404;
        err.code = 'ORDER_NOT_FOUND';
        throw err;
      }

      const orderStatus = String(orderRows[0].order_status || '').trim().toLowerCase();
      if (orderStatus !== 'delivered') {
        const err: any = new Error('Reviews can only be submitted after your order has been delivered.');
        err.statusCode = 403;
        err.code = 'ORDER_NOT_DELIVERED';
        throw err;
      }

      const [orderItemRows] = await connection.query<RowDataPacket[]>(
        `SELECT id FROM order_items WHERE order_id = ? AND product_id = ? LIMIT 1`,
        [data.orderId, data.productId]
      );
      if (orderItemRows.length === 0) {
        const err: any = new Error('The selected product does not belong to this delivered order.');
        err.statusCode = 400;
        err.code = 'PRODUCT_NOT_IN_ORDER';
        throw err;
      }

      const [existingReviewRows] = await connection.query<RowDataPacket[]>(
        `SELECT id, status FROM product_reviews
         WHERE user_id = ? AND product_id = ?
         LIMIT 1
         FOR UPDATE`,
        [data.userId, data.productId]
      );
      if (existingReviewRows.length > 0) {
        const err: any = new Error('You have already submitted a review for this product.');
        err.statusCode = 409;
        err.code = 'DUPLICATE_REVIEW';
        throw err;
      }

      const [insertResult] = await connection.query<ResultSetHeader>(
        `INSERT INTO product_reviews (
          user_id,
          product_id,
          order_id,
          rating,
          review_text,
          status,
          is_verified_purchase
        ) VALUES (?, ?, ?, ?, ?, 'pending', 1)`,
        [data.userId, data.productId, data.orderId, data.rating, data.reviewText.trim()]
      );

      insertedReviewId = insertResult.insertId;
      await connection.commit();
    } catch (error: any) {
      await connection.rollback();
      if (isMissingTableError(error)) {
        throw createMigrationPendingError();
      }
      if (error && (error.code === 'ER_DUP_ENTRY' || error.errno === 1062)) {
        const dupErr: any = new Error('You have already submitted a review for this product.');
        dupErr.statusCode = 409;
        dupErr.code = 'DUPLICATE_REVIEW';
        throw dupErr;
      }
      if (error && (error.code === 'ER_LOCK_DEADLOCK' || error.errno === 1213)) {
        const [dupRows] = await pool.query<RowDataPacket[]>(
          `SELECT id FROM product_reviews WHERE user_id = ? AND product_id = ? LIMIT 1`,
          [data.userId, data.productId]
        );
        if (dupRows.length > 0) {
          const dupErr: any = new Error('You have already submitted a review for this product.');
          dupErr.statusCode = 409;
          dupErr.code = 'DUPLICATE_REVIEW';
          throw dupErr;
        }
      }
      throw error;
    } finally {
      connection.release();
    }

    const created = await this.getAdminReviewById(insertedReviewId);
    if (!created) {
      throw new Error('Failed to retrieve newly created review record.');
    }
    return created;
  }

  /**
   * Public approved-only product reviews & aggregate summary by numeric product ID or slug.
   * Pending and rejected reviews are strictly excluded.
   */
  public static async getPublicProductReviews(productIdOrSlug: string | number): Promise<PublicProductReviewsResult | null> {
    const product = await ProductRepository.findProductByIdOrSlug(productIdOrSlug);
    if (!product) {
      return null;
    }

    const productId = Number(product.id);

    try {
      const [statsRows] = await pool.query<RowDataPacket[]>(
        `SELECT
          COALESCE(ROUND(AVG(rating), 1), 0) AS average_rating,
          COUNT(*) AS approved_count
         FROM product_reviews
         WHERE product_id = ? AND status = 'approved'`,
        [productId]
      );

      const [reviewRows] = await pool.query<RowDataPacket[]>(
        `SELECT
          r.id,
          r.product_id,
          u.name AS customer_name,
          r.rating,
          r.review_text,
          r.is_verified_purchase,
          r.created_at,
          r.reviewed_at
         FROM product_reviews r
         INNER JOIN users u ON r.user_id = u.id
         WHERE r.product_id = ? AND r.status = 'approved'
         ORDER BY COALESCE(r.reviewed_at, r.created_at) DESC, r.id DESC`,
        [productId]
      );

      const stats = statsRows[0] || {};
      const reviews: PublicProductReview[] = reviewRows.map((row) => ({
        id: Number(row.id),
        productId: Number(row.product_id),
        customerName: String(row.customer_name || 'Verified Customer'),
        rating: Number(row.rating),
        reviewText: String(row.review_text || ''),
        isVerifiedPurchase: Boolean(row.is_verified_purchase),
        createdAt: toIsoString(row.created_at),
        reviewedAt: toIsoStringOrNull(row.reviewed_at)
      }));

      return {
        productId,
        summary: {
          averageRating: Number(stats.average_rating || 0),
          approvedCount: Number(stats.approved_count || 0)
        },
        reviews
      };
    } catch (error: any) {
      if (isMissingTableError(error)) {
        return {
          productId,
          summary: {
            averageRating: 0,
            approvedCount: 0
          },
          reviews: []
        };
      }
      throw error;
    }
  }

  /**
   * Fetch all reviews submitted by the authenticated customer.
   */
  public static async getCustomerReviews(userId: number): Promise<CustomerReviewSummaryItem[]> {
    try {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT
          r.id,
          r.product_id,
          r.order_id,
          o.order_reference,
          p.name AS product_name,
          r.rating,
          r.review_text,
          r.status,
          r.is_verified_purchase,
          r.created_at,
          r.reviewed_at
         FROM product_reviews r
         INNER JOIN orders o ON r.order_id = o.id
         INNER JOIN products p ON r.product_id = p.id
         WHERE r.user_id = ?
         ORDER BY r.created_at DESC, r.id DESC`,
        [userId]
      );
      return rows.map((r) => this.mapCustomerReviewRow(r));
    } catch (error: any) {
      if (isMissingTableError(error)) {
        return [];
      }
      throw error;
    }
  }

  /**
   * Compute per-item review eligibility for an order owned by `userId`.
   */
  public static async getOrderReviewEligibility(
    userId: number,
    orderId: number
  ): Promise<OrderReviewEligibilityResult | null> {
    const [orderRows] = await pool.query<RowDataPacket[]>(
      `SELECT id, order_reference, order_status
       FROM orders
       WHERE id = ? AND user_id = ?
       LIMIT 1`,
      [orderId, userId]
    );
    if (orderRows.length === 0) {
      return null;
    }

    const order = orderRows[0];
    const orderStatus = String(order.order_status || 'Pending');
    const isDelivered = orderStatus.trim().toLowerCase() === 'delivered';

    const [itemRows] = await pool.query<RowDataPacket[]>(
      `SELECT DISTINCT oi.product_id, oi.product_name
       FROM order_items oi
       WHERE oi.order_id = ?
       ORDER BY oi.id ASC`,
      [orderId]
    );

    const existingReviews = await this.getCustomerReviews(userId);
    const reviewsByProductId = new Map<number, CustomerReviewSummaryItem>();
    for (const review of existingReviews) {
      reviewsByProductId.set(review.productId, review);
    }

    return {
      orderId: Number(order.id),
      orderReference: String(order.order_reference || order.id),
      orderStatus,
      isDelivered,
      items: itemRows.map((item) => {
        const productId = Number(item.product_id);
        const existingReview = reviewsByProductId.get(productId) || null;
        let canReview = true;
        let reason: string | null = null;

        if (existingReview) {
          canReview = false;
          reason = 'You have already reviewed this product.';
        } else if (!isDelivered) {
          canReview = false;
          reason = 'Order must be delivered before you can write a review.';
        }

        return {
          productId,
          productName: String(item.product_name || 'Product'),
          canReview,
          reason,
          existingReview
        };
      })
    };
  }

  /**
   * Admin summary counts for pending/approved/rejected reviews.
   */
  public static async getAdminSummaryCounts(): Promise<AdminReviewSummaryCounts> {
    try {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT
          COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count,
          COALESCE(SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END), 0) AS approved_count,
          COALESCE(SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END), 0) AS rejected_count,
          COUNT(*) AS total_count
         FROM product_reviews`
      );
      const row = rows[0] || {};
      return {
        pendingCount: Number(row.pending_count || 0),
        approvedCount: Number(row.approved_count || 0),
        rejectedCount: Number(row.rejected_count || 0),
        totalCount: Number(row.total_count || 0)
      };
    } catch (error: any) {
      if (isMissingTableError(error)) {
        return {
          pendingCount: 0,
          approvedCount: 0,
          rejectedCount: 0,
          totalCount: 0
        };
      }
      throw error;
    }
  }

  /**
   * Paginated admin review listing with status filtering, search, and sorting.
   */
  public static async listAdminReviews(params: AdminReviewQueryParams): Promise<{
    reviews: AdminReviewModel[];
    summary: AdminReviewSummaryCounts;
    pagination: { page: number; limit: number; total: number; totalPages: number };
  }> {
    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(params.limit) || 10));
    const offset = (page - 1) * limit;

    const summary = await this.getAdminSummaryCounts();

    const whereConditions: string[] = [];
    const queryParams: any[] = [];

    if (params.status && params.status !== 'all') {
      whereConditions.push('r.status = ?');
      queryParams.push(params.status);
    }

    if (params.search && params.search.trim()) {
      const term = `%${params.search.trim()}%`;
      whereConditions.push(
        '(u.name LIKE ? OR p.name LIKE ? OR o.order_reference LIKE ? OR r.review_text LIKE ?)'
      );
      queryParams.push(term, term, term, term);
    }

    const whereSql = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '';

    let orderBySql = 'r.created_at DESC, r.id DESC';
    if (params.sortBy === 'oldest') {
      orderBySql = 'r.created_at ASC, r.id ASC';
    } else if (params.sortBy === 'rating_high') {
      orderBySql = 'r.rating DESC, r.created_at DESC';
    } else if (params.sortBy === 'rating_low') {
      orderBySql = 'r.rating ASC, r.created_at DESC';
    }

    try {
      const [countRows] = await pool.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS total
         FROM product_reviews r
         INNER JOIN users u ON r.user_id = u.id
         INNER JOIN products p ON r.product_id = p.id
         INNER JOIN orders o ON r.order_id = o.id
         ${whereSql}`,
        queryParams
      );
      const total = Number(countRows[0]?.total || 0);

      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT
          r.id,
          r.user_id,
          u.name AS customer_name,
          r.product_id,
          p.name AS product_name,
          p.slug AS product_slug,
          r.order_id,
          o.order_reference,
          r.rating,
          r.review_text,
          r.status,
          r.is_verified_purchase,
          r.admin_note,
          r.reviewed_by_admin_id,
          a.full_name AS reviewed_by_admin_name,
          r.reviewed_at,
          r.created_at,
          r.updated_at
         FROM product_reviews r
         INNER JOIN users u ON r.user_id = u.id
         INNER JOIN products p ON r.product_id = p.id
         INNER JOIN orders o ON r.order_id = o.id
         LEFT JOIN admin_users a ON r.reviewed_by_admin_id = a.id
         ${whereSql}
         ORDER BY ${orderBySql}
         LIMIT ? OFFSET ?`,
        [...queryParams, limit, offset]
      );

      return {
        reviews: rows.map((row) => this.mapAdminReviewRow(row)),
        summary,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.max(1, Math.ceil(total / limit))
        }
      };
    } catch (error: any) {
      if (isMissingTableError(error)) {
        return {
          reviews: [],
          summary,
          pagination: { page, limit, total: 0, totalPages: 1 }
        };
      }
      throw error;
    }
  }

  /**
   * Fetch complete review record for admin view.
   */
  public static async getAdminReviewById(reviewId: number): Promise<AdminReviewModel | null> {
    try {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT
          r.id,
          r.user_id,
          u.name AS customer_name,
          r.product_id,
          p.name AS product_name,
          p.slug AS product_slug,
          r.order_id,
          o.order_reference,
          r.rating,
          r.review_text,
          r.status,
          r.is_verified_purchase,
          r.admin_note,
          r.reviewed_by_admin_id,
          a.full_name AS reviewed_by_admin_name,
          r.reviewed_at,
          r.created_at,
          r.updated_at
         FROM product_reviews r
         INNER JOIN users u ON r.user_id = u.id
         INNER JOIN products p ON r.product_id = p.id
         INNER JOIN orders o ON r.order_id = o.id
         LEFT JOIN admin_users a ON r.reviewed_by_admin_id = a.id
         WHERE r.id = ?
         LIMIT 1`,
        [reviewId]
      );
      if (rows.length === 0) return null;
      return this.mapAdminReviewRow(rows[0]);
    } catch (error: any) {
      if (isMissingTableError(error)) {
        throw createMigrationPendingError();
      }
      throw error;
    }
  }

  /**
   * Atomically approve or reject a pending review under row lock.
   * Rejects duplicate/repeated moderation attempts once status is no longer 'pending'.
   */
  public static async moderatePendingReview(data: {
    reviewId: number;
    targetStatus: 'approved' | 'rejected';
    adminId: number;
    adminNote?: string | null;
  }): Promise<AdminReviewModel> {
    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();

      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT id, status FROM product_reviews WHERE id = ? LIMIT 1 FOR UPDATE`,
        [data.reviewId]
      );

      if (rows.length === 0) {
        const err: any = new Error('Review not found.');
        err.statusCode = 404;
        err.code = 'REVIEW_NOT_FOUND';
        throw err;
      }

      const currentStatus = String(rows[0].status || '').toLowerCase();
      if (currentStatus !== 'pending') {
        const err: any = new Error(
          `Only pending reviews can be moderated. This review is already ${currentStatus}.`
        );
        err.statusCode = 409;
        err.code = 'REVIEW_ALREADY_MODERATED';
        throw err;
      }

      const cleanNote = data.adminNote && data.adminNote.trim() ? data.adminNote.trim() : null;

      await connection.query<ResultSetHeader>(
        `UPDATE product_reviews
         SET status = ?,
             reviewed_by_admin_id = ?,
             reviewed_at = ?,
             admin_note = COALESCE(?, admin_note)
         WHERE id = ? AND status = 'pending'`,
        [data.targetStatus, data.adminId, new Date(), cleanNote, data.reviewId]
      );

      await connection.commit();
    } catch (error: any) {
      await connection.rollback();
      if (isMissingTableError(error)) {
        throw createMigrationPendingError();
      }
      throw error;
    } finally {
      connection.release();
    }

    const updated = await this.getAdminReviewById(data.reviewId);
    if (!updated) {
      throw new Error('Failed to load updated review record.');
    }
    return updated;
  }
}
