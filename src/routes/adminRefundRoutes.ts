import { Router } from 'express';
import { RefundController } from '../controllers/refundController';
import { adminAuthMiddleware, requireAdminRole } from '../middleware/adminAuthMiddleware';

const router = Router();
router.use(adminAuthMiddleware);
router.use(requireAdminRole('superadmin', 'admin', 'manager', 'support'));
router.get('/', RefundController.listAdmin);
router.post('/initiate', requireAdminRole('superadmin', 'admin', 'manager'), RefundController.initiate);
export default router;
