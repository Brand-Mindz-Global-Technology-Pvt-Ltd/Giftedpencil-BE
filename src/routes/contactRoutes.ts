import { Router } from 'express';
import { ContactController } from '../controllers/contactController';
import { adminAuthMiddleware, requireAdminRole } from '../middleware/adminAuthMiddleware';

const router = Router();

router.post('/', ContactController.submit);
router.get(
  '/',
  adminAuthMiddleware,
  requireAdminRole('superadmin', 'admin', 'manager', 'support'),
  ContactController.getSubmissions
);

export default router;
