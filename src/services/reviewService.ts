import { ReviewRepository } from '../repositories/reviewRepository';
import {
  AdminReviewModel,
  AdminReviewQueryParams,
  AdminReviewSummaryCounts,
  CustomerReviewSummaryItem,
  OrderReviewEligibilityResult,
  PublicProductReviewsResult
} from '../types/review';
import { ReviewValidator } from '../validators/reviewValidator';

function parseNumericUserId(rawUserId: string | number | undefined): number {
  const numId = typeof rawUserId === 'number'
    ? rawUserId
    : Number(String(rawUserId || '').replace(/\D/g, ''));
  if (!Number.isInteger(numId) || numId <= 0) {
    const err: any = new Error('Authentication required. Please log in again.');
    err.statusCode = 401;
    throw err;
  }
  return numId;
}

export class ReviewService {
  /**
   * Customer submits a product review from an eligible delivered order.
   * Always saved as 'pending' and emits an admin review notification log.
   */
  public static async createCustomerReview(
    rawUserId: string | number | undefined,
    input: any
  ): Promise<CustomerReviewSummaryItem> {
    const userId = parseNumericUserId(rawUserId);

    const validation = ReviewValidator.validateCreateReview(input);
    if (!validation.isValid) {
      const err: any = new Error(validation.errors[0]?.message || 'Review validation failed.');
      err.statusCode = 400;
      err.errors = validation.errors;
      throw err;
    }

    const created = await ReviewRepository.createPendingReview({
      userId,
      orderId: Number(input.orderId),
      productId: Number(input.productId),
      rating: Number(input.rating),
      reviewText: String(input.reviewText).trim()
    });

    // Safe admin notification log (no PII, passwords, or tokens)
    console.log(
      `[Admin Review Notification] Pending review #${created.id} submitted for Product #${created.productId} (Order #${created.orderReference}).`
    );

    return {
      id: created.id,
      productId: created.productId,
      orderId: created.orderId,
      orderReference: created.orderReference,
      productName: created.productName,
      rating: created.rating,
      reviewText: created.reviewText,
      status: created.status,
      isVerifiedPurchase: created.isVerifiedPurchase,
      createdAt: created.createdAt,
      reviewedAt: created.reviewedAt
    };
  }

  public static async getPublicProductReviews(
    productIdOrSlug: string | number
  ): Promise<PublicProductReviewsResult | null> {
    return ReviewRepository.getPublicProductReviews(productIdOrSlug);
  }

  public static async getCustomerReviews(
    rawUserId: string | number | undefined
  ): Promise<CustomerReviewSummaryItem[]> {
    const userId = parseNumericUserId(rawUserId);
    return ReviewRepository.getCustomerReviews(userId);
  }

  public static async getOrderEligibility(
    rawUserId: string | number | undefined,
    orderId: number
  ): Promise<OrderReviewEligibilityResult | null> {
    const userId = parseNumericUserId(rawUserId);
    return ReviewRepository.getOrderReviewEligibility(userId, orderId);
  }

  public static async getAdminSummaryCounts(): Promise<AdminReviewSummaryCounts> {
    return ReviewRepository.getAdminSummaryCounts();
  }

  public static async listAdminReviews(params: AdminReviewQueryParams): Promise<{
    reviews: AdminReviewModel[];
    summary: AdminReviewSummaryCounts;
    pagination: { page: number; limit: number; total: number; totalPages: number };
  }> {
    return ReviewRepository.listAdminReviews(params);
  }

  public static async getAdminReviewById(reviewId: number): Promise<AdminReviewModel | null> {
    return ReviewRepository.getAdminReviewById(reviewId);
  }

  public static async moderateReview(data: {
    reviewId: number;
    targetStatus: 'approved' | 'rejected';
    adminId: number;
    adminNote?: unknown;
  }): Promise<AdminReviewModel> {
    const noteValidation = ReviewValidator.validateAdminModerationNote(data.adminNote);
    if (!noteValidation.isValid) {
      const err: any = new Error(noteValidation.errors[0]?.message || 'Invalid admin moderation note.');
      err.statusCode = 400;
      err.errors = noteValidation.errors;
      throw err;
    }

    return ReviewRepository.moderatePendingReview({
      reviewId: data.reviewId,
      targetStatus: data.targetStatus,
      adminId: data.adminId,
      adminNote: typeof data.adminNote === 'string' ? data.adminNote : null
    });
  }
}
