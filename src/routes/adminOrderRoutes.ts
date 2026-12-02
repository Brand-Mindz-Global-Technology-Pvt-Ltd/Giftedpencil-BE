import { Router } from 'express';
import { AdminOrderController } from '../controllers/adminOrderController';
import { adminAuthMiddleware, requireAdminRole } from '../middleware/adminAuthMiddleware';

const router = Router();

// Apply admin authentication & base role guard to all Admin order routes
router.use(adminAuthMiddleware);
router.use(requireAdminRole('superadmin', 'admin', 'manager', 'support'));

// 1. List orders with pagination, search, status filter, and sorting
router.get('/', AdminOrderController.listOrders);

// 2. Export orders to CSV (placed before /:orderId to prevent parameter match)
router.get('/export', AdminOrderController.exportOrders);

// 3. Cancel order
router.post('/:orderId/cancel', requireAdminRole('superadmin', 'admin', 'manager'), AdminOrderController.cancelOrder);

// 4. Update order status (Pending, Confirmed, Processing, Shipped, Delivered, Cancelled)
router.patch('/:orderId/status', requireAdminRole('superadmin', 'admin', 'manager'), AdminOrderController.updateOrderStatus);

// 5. Retrieve single order details by numeric ID or order reference string
router.get('/:orderId', AdminOrderController.getOrderById);

export default router;
