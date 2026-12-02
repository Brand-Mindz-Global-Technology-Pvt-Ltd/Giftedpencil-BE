export type ReviewStatus = 'pending' | 'approved' | 'rejected';

export interface CreateReviewInput {
  orderId: number;
  productId: number;
  rating: number;
  reviewText: string;
}

export interface ProductReviewRecord {
  id: number;
  userId: number;
  productId: number;
  orderId: number;
  rating: number;
  reviewText: string;
  status: ReviewStatus;
  isVerifiedPurchase: boolean;
  adminNote: string | null;
  reviewedByAdminId: number | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicProductReview {
  id: number;
  productId: number;
  customerName: string;
  rating: number;
  reviewText: string;
  isVerifiedPurchase: boolean;
  createdAt: string;
  reviewedAt: string | null;
}

export interface PublicProductReviewsResult {
  productId: number;
  summary: {
    averageRating: number;
    approvedCount: number;
  };
  reviews: PublicProductReview[];
}

export interface CustomerReviewSummaryItem {
  id: number;
  productId: number;
  orderId: number;
  orderReference: string;
  productName: string;
  rating: number;
  reviewText: string;
  status: ReviewStatus;
  isVerifiedPurchase: boolean;
  createdAt: string;
  reviewedAt: string | null;
}

export interface OrderItemReviewEligibility {
  productId: number;
  productName: string;
  canReview: boolean;
  reason: string | null;
  existingReview: CustomerReviewSummaryItem | null;
}

export interface OrderReviewEligibilityResult {
  orderId: number;
  orderReference: string;
  orderStatus: string;
  isDelivered: boolean;
  items: OrderItemReviewEligibility[];
}

export interface AdminReviewModel {
  id: number;
  userId: number;
  customerIdentifier: string;
  customerName: string;
  productId: number;
  productName: string;
  productSlug: string;
  orderId: number;
  orderReference: string;
  rating: number;
  reviewText: string;
  status: ReviewStatus;
  isVerifiedPurchase: boolean;
  adminNote: string | null;
  reviewedByAdminId: number | null;
  reviewedByAdminName: string | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminReviewSummaryCounts {
  pendingCount: number;
  approvedCount: number;
  rejectedCount: number;
  totalCount: number;
}

export interface AdminReviewQueryParams {
  page?: number;
  limit?: number;
  status?: 'all' | ReviewStatus;
  search?: string;
  sortBy?: 'newest' | 'oldest' | 'rating_high' | 'rating_low';
}
