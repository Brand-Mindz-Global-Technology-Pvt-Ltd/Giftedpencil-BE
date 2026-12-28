import { Router } from 'express';
import { InvoiceController } from '../controllers/invoiceController';
import { adminAuthMiddleware, requireAdminRole } from '../middleware/adminAuthMiddleware';

const router = Router();
router.use(adminAuthMiddleware);
router.use(requireAdminRole('superadmin', 'admin', 'manager', 'support'));
router.get('/', InvoiceController.list);
router.post('/offline-sales', requireAdminRole('superadmin', 'admin', 'manager'), InvoiceController.createOfflineSale);
router.get('/:orderId', InvoiceController.get);
export default router;
