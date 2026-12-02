import { Request, Response } from 'express';
import { ReviewService } from '../services/reviewService';

export class ReviewController {
  /**
   * POST /api/reviews/create
   * Authenticated customer submits a verified-purchase product review (saved as 'pending').
   */
  public static createReview = async (req: Request, res: Response): Promise<void> => {
    try {
      const review = await ReviewService.createCustomerReview(req.user?.id, req.body);

      res.status(201).json({
        status: 'success',
        message: 'Thank you! Your review has been submitted and is pending admin approval.',
        data: { review },
        review
      });
    } catch (error: any) {
      if (error?.errors) {
        res.status(error.statusCode || 400).json({
          status: 'error',
          message: error.message || 'Review validation failed',
          errors: error.errors
        });
        return;
      }

      res.status(error?.statusCode || 400).json({
        status: 'error',
        message: error?.message || 'Failed to submit review',
        ...(error?.code ? { code: error.code } : {})
      });
    }
  };

  /**
   * GET /api/reviews/product/:productIdOrSlug
   * Public approved-only product reviews + average rating & count.
   */
  public static getPublicProductReviews = async (req: Request, res: Response): Promise<void> => {
    try {
      const productIdOrSlug = String(req.params.productIdOrSlug || '').trim();
      if (!productIdOrSlug) {
        res.status(400).json({
          status: 'error',
          message: 'Product ID or slug is required.'
        });
        return;
      }

      const result = await ReviewService.getPublicProductReviews(productIdOrSlug);
      if (!result) {
        res.status(404).json({
          status: 'error',
          message: 'Product not found.'
        });
        return;
      }

      res.status(200).json({
        status: 'success',
        data: result
      });
    } catch (error: any) {
      res.status(error?.statusCode || 500).json({
        status: 'error',
        message: error?.message || 'Failed to load product reviews'
      });
    }
  };

  /**
   * GET /api/reviews/my-reviews
   * Authenticated customer's own reviews across all statuses (pending/approved/rejected).
   */
  public static getMyReviews = async (req: Request, res: Response): Promise<void> => {
    try {
      const reviews = await ReviewService.getCustomerReviews(req.user?.id);
      res.status(200).json({
        status: 'success',
        data: { reviews },
        reviews
      });
    } catch (error: any) {
      res.status(error?.statusCode || 500).json({
        status: 'error',
        message: error?.message || 'Failed to retrieve your reviews'
      });
    }
  };

  /**
   * GET /api/reviews/eligibility/:orderId
   * Authenticated customer's per-product review eligibility for a specific order.
   */
  public static getOrderEligibility = async (req: Request, res: Response): Promise<void> => {
    try {
      const orderId = Number(req.params.orderId);
      if (!Number.isInteger(orderId) || orderId <= 0) {
        res.status(400).json({
          status: 'error',
          message: 'Valid numeric order ID is required.'
        });
        return;
      }

      const eligibility = await ReviewService.getOrderEligibility(req.user?.id, orderId);
      if (!eligibility) {
        res.status(404).json({
          status: 'error',
          message: 'Order not found for your account.'
        });
        return;
      }

      res.status(200).json({
        status: 'success',
        data: eligibility
      });
    } catch (error: any) {
      res.status(error?.statusCode || 500).json({
        status: 'error',
        message: error?.message || 'Failed to verify review eligibility'
      });
    }
  };
}
