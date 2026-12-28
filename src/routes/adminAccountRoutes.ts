import { Router } from 'express';
import { AdminAccountController } from '../controllers/adminAccountController';
import { adminAuthMiddleware, requireAdminRole } from '../middleware/adminAuthMiddleware';

const router = Router();

router.use(adminAuthMiddleware);
router.use(requireAdminRole('superadmin', 'admin', 'manager', 'support'));

router.get('/sales', AdminAccountController.getSalesReport);

export default router;
