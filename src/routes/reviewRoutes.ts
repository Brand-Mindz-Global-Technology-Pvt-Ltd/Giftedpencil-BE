import { Router } from 'express';
import { ReviewController } from '../controllers/reviewController';
import { authMiddleware } from '../middleware/authMiddleware';
import { authRateLimiter } from '../middleware/rateLimitMiddleware';

const router = Router();

// Public approved-only product reviews & aggregate summary
router.get('/product/:productIdOrSlug', ReviewController.getPublicProductReviews);

// Customer authenticated review status & eligibility
router.get('/my-reviews', authMiddleware, ReviewController.getMyReviews);
router.get('/eligibility/:orderId', authMiddleware, ReviewController.getOrderEligibility);

// Customer verified-purchase review submission (starts as 'pending')
router.post('/create', authMiddleware, authRateLimiter, ReviewController.createReview);

export default router;
