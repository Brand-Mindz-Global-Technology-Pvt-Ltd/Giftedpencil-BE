import { Router } from 'express';
import { ReturnController } from '../controllers/returnController';
import { adminAuthMiddleware, requireAdminRole } from '../middleware/adminAuthMiddleware';

const router = Router();
router.use(adminAuthMiddleware);
router.use(requireAdminRole('superadmin', 'admin', 'manager', 'support'));
router.get('/', ReturnController.listAdmin);
router.patch('/:id', requireAdminRole('superadmin', 'admin', 'manager'), ReturnController.updateAdmin);
export default router;
