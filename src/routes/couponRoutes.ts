import { Router } from 'express';
import { CouponController } from '../controllers/couponController';

const router = Router();

// POST /api/coupons/validate - Validate coupon and compute authoritative totals
router.post('/validate', CouponController.validate);

export default router;
