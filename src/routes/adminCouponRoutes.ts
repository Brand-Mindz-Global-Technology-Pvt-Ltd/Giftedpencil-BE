import { Router } from 'express';
import { CouponController } from '../controllers/couponController';
import { adminAuthMiddleware, requireAdminRole } from '../middleware/adminAuthMiddleware';

const router = Router();

// Protect all admin coupon endpoints with admin JWT & role authorization
router.use(adminAuthMiddleware);
router.use(requireAdminRole('superadmin', 'admin', 'manager', 'support'));

// GET /api/admin/coupons - List coupons with search & status filter
router.get('/', CouponController.listAdmin);

// POST /api/admin/coupons/create - Create coupon
router.post('/create', requireAdminRole('superadmin', 'admin', 'manager'), CouponController.createAdmin);

// POST /api/admin/coupons - Alias for create
router.post('/', requireAdminRole('superadmin', 'admin', 'manager'), CouponController.createAdmin);

// GET /api/admin/coupons/:id - Get coupon details
router.get('/:id', CouponController.getAdminById);

// PUT /api/admin/coupons/:id - Update coupon
router.put('/:id', requireAdminRole('superadmin', 'admin', 'manager'), CouponController.updateAdmin);

// PATCH /api/admin/coupons/:id/status - Activate / Deactivate coupon
router.patch('/:id/status', requireAdminRole('superadmin', 'admin', 'manager'), CouponController.updateStatusAdmin);

export default router;
