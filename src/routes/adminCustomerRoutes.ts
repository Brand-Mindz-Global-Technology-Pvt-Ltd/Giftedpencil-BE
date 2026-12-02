import { Router } from 'express';
import { AdminCustomerController } from '../controllers/adminCustomerController';
import { adminAuthMiddleware, requireAdminRole } from '../middleware/adminAuthMiddleware';

const router = Router();

// Protect all admin customer endpoints with admin JWT authentication & base role guard
router.use(adminAuthMiddleware);
router.use(requireAdminRole('superadmin', 'admin', 'manager', 'support'));

// 1. List customers (with pagination, search, status filtering, and sorting)
router.get('/', AdminCustomerController.listCustomers);
router.get('/get-all', AdminCustomerController.listCustomers);

// 2. Export customers to CSV (must come before /:customerId)
router.get('/export', AdminCustomerController.exportCustomers);

// 3. Customer order history
router.get('/:customerId/orders', AdminCustomerController.getCustomerOrders);

// 4. Update customer status
router.patch('/:customerId/status', requireAdminRole('superadmin', 'admin'), AdminCustomerController.updateCustomerStatus);

// 5. Get customer details by ID or UUID
router.get('/:customerId', AdminCustomerController.getCustomerById);

export default router;
