import { Router } from 'express';
import { AdminReviewController } from '../controllers/adminReviewController';
import { adminAuthMiddleware, requireAdminRole } from '../middleware/adminAuthMiddleware';

const router = Router();

// Protect all admin review routes with existing admin JWT authentication & valid admin role
router.use(adminAuthMiddleware);
router.use(requireAdminRole('superadmin', 'admin', 'manager', 'support'));

router.get('/summary', AdminReviewController.getSummary);
router.get('/', AdminReviewController.listReviews);
router.get('/:id', AdminReviewController.getReviewById);
router.post('/:id/approve', requireAdminRole('superadmin', 'admin', 'manager'), AdminReviewController.approveReview);
router.post('/:id/reject', requireAdminRole('superadmin', 'admin', 'manager'), AdminReviewController.rejectReview);

export default router;
