import { Request, Response } from 'express';
import { ReviewService } from '../services/reviewService';
import { AdminReviewQueryParams, ReviewStatus } from '../types/review';

function parsePositiveIntId(raw: unknown): number | null {
  const num = Number(raw);
  return Number.isInteger(num) && num > 0 ? num : null;
}

export class AdminReviewController {
  /**
   * GET /api/admin/reviews/summary
   * Returns pending/approved/rejected review counts for existing Admin Dashboard badge/notification.
   */
  public static getSummary = async (_req: Request, res: Response): Promise<void> => {
    try {
      const summary = await ReviewService.getAdminSummaryCounts();
      res.status(200).json({
        status: 'success',
        data: summary
      });
    } catch (error: any) {
      res.status(error?.statusCode || 500).json({
        status: 'error',
        message: error?.message || 'Failed to load review summary'
      });
    }
  };

  /**
   * GET /api/admin/reviews
   * Paginated list with status filter (all/pending/approved/rejected), search, and sorting.
   */
  public static listReviews = async (req: Request, res: Response): Promise<void> => {
    try {
      const rawStatus = typeof req.query.status === 'string' ? req.query.status.toLowerCase() : 'all';
      const validStatuses = ['all', 'pending', 'approved', 'rejected'];
      const status = (validStatuses.includes(rawStatus) ? rawStatus : 'all') as 'all' | ReviewStatus;

      const rawSort = typeof req.query.sortBy === 'string' ? req.query.sortBy.toLowerCase() : 'newest';
      const validSorts = ['newest', 'oldest', 'rating_high', 'rating_low'];
      const sortBy = (validSorts.includes(rawSort) ? rawSort : 'newest') as AdminReviewQueryParams['sortBy'];

      const result = await ReviewService.listAdminReviews({
        page: req.query.page ? Number(req.query.page) : 1,
        limit: req.query.limit ? Number(req.query.limit) : 10,
        status,
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        sortBy
      });

      res.status(200).json({
        status: 'success',
        data: result.reviews,
        reviews: result.reviews,
        summary: result.summary,
        pagination: result.pagination
      });
    } catch (error: any) {
      res.status(error?.statusCode || 500).json({
        status: 'error',
        message: error?.message || 'Failed to retrieve reviews'
      });
    }
  };

  /**
   * GET /api/admin/reviews/:id
   * View complete review details.
   */
  public static getReviewById = async (req: Request, res: Response): Promise<void> => {
    try {
      const reviewId = parsePositiveIntId(req.params.id);
      if (!reviewId) {
        res.status(400).json({
          status: 'error',
          message: 'Valid numeric review ID is required.'
        });
        return;
      }

      const review = await ReviewService.getAdminReviewById(reviewId);
      if (!review) {
        res.status(404).json({
          status: 'error',
          message: 'Review not found.'
        });
        return;
      }

      res.status(200).json({
        status: 'success',
        data: review,
        review
      });
    } catch (error: any) {
      res.status(error?.statusCode || 500).json({
        status: 'error',
        message: error?.message || 'Failed to fetch review details'
      });
    }
  };

  private static handleModerate = async (
    req: Request,
    res: Response,
    targetStatus: 'approved' | 'rejected'
  ): Promise<void> => {
    try {
      const reviewId = parsePositiveIntId(req.params.id);
      if (!reviewId) {
        res.status(400).json({
          status: 'error',
          message: 'Valid numeric review ID is required.'
        });
        return;
      }

      const adminId =
        typeof req.admin?.id === 'number'
          ? req.admin.id
          : Number(String(req.admin?.id || '').replace(/\D/g, ''));
      if (!Number.isInteger(adminId) || adminId <= 0) {
        res.status(401).json({
          status: 'error',
          message: 'Admin authentication required.'
        });
        return;
      }

      const updated = await ReviewService.moderateReview({
        reviewId,
        targetStatus,
        adminId,
        adminNote: req.body?.adminNote
      });

      res.status(200).json({
        status: 'success',
        message:
          targetStatus === 'approved'
            ? 'Review approved and published on product page.'
            : 'Review rejected and hidden from public view.',
        data: updated,
        review: updated
      });
    } catch (error: any) {
      if (error?.errors) {
        res.status(error.statusCode || 400).json({
          status: 'error',
          message: error.message || 'Validation failed',
          errors: error.errors
        });
        return;
      }

      res.status(error?.statusCode || 500).json({
        status: 'error',
        message: error?.message || 'Failed to update review status',
        ...(error?.code ? { code: error.code } : {})
      });
    }
  };

  /**
   * POST /api/admin/reviews/:id/approve
   */
  public static approveReview = async (req: Request, res: Response): Promise<void> => {
    await AdminReviewController.handleModerate(req, res, 'approved');
  };

  /**
   * POST /api/admin/reviews/:id/reject
   */
  public static rejectReview = async (req: Request, res: Response): Promise<void> => {
    await AdminReviewController.handleModerate(req, res, 'rejected');
  };
}
