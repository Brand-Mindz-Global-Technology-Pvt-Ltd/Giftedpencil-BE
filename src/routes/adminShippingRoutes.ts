import { Router } from 'express';
import { AdminShippingController } from '../controllers/adminShippingController';
import { adminAuthMiddleware, requireAdminRole } from '../middleware/adminAuthMiddleware';

const router = Router();
router.use(adminAuthMiddleware);
router.use(requireAdminRole('superadmin', 'admin', 'manager'));
router.post('/create', AdminShippingController.save);
export default router;
