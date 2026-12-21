import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { CouponService } from '../services/couponService';
import { resolveCartIdentity } from './cartController';
import { getJwtSecret } from '../config/security';
import { JwtUserPayload } from '../types/auth';
import { isTokenBlocked } from '../utils/tokenBlocklist';

function extractOptionalUserId(req: Request): number | null {
  if (req.user?.id) {
    const n = Number(String(req.user.id).replace(/\D/g, ''));
    return !isNaN(n) && n > 0 ? n : null;
  }
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split(' ')[1]?.trim();
    if (token && !isTokenBlocked(token)) {
      try {
        const decoded = jwt.verify(token, getJwtSecret()) as JwtUserPayload;
        if (decoded?.userId) {
          const n = Number(String(decoded.userId).replace(/\D/g, ''));
          return !isNaN(n) && n > 0 ? n : null;
        }
      } catch {
        // guest fallback
      }
    }
  }
  return null;
}

function sendSafeError(res: Response, error: any, fallbackMessage: string): void {
  const statusCode =
    typeof error?.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 600
      ? error.statusCode
      : 500;
  const message =
    statusCode < 500 || error?.code === 'COUPON_SCHEMA_UNAVAILABLE'
      ? error?.message || fallbackMessage
      : fallbackMessage;

  res.status(statusCode).json({
    success: false,
    status: 'error',
    valid: false,
    message,
    ...(Array.isArray(error?.errors) ? { errors: error.errors } : {})
  });
}

export class CouponController {
  /**
   * POST /api/coupons/validate
   * Public/Customer coupon validation using server-side cart/product pricing.
   */
  public static validate = async (req: Request, res: Response): Promise<void> => {
    try {
      const couponCode =
        typeof req.body?.coupon_code === 'string'
          ? req.body.coupon_code
          : typeof req.body?.code === 'string'
            ? req.body.code
            : '';

      const userId = extractOptionalUserId(req);
      const cartIdentity = resolveCartIdentity(req, res);

      const result = await CouponService.validateForCart({
        couponCode,
        items: req.body?.items,
        userId,
        cartIdentity
      });

      res.status(200).json({
        success: true,
        status: 'success',
        valid: true,
        message: result.message,
        data: result
      });
    } catch (error: any) {
      sendSafeError(res, error, 'Unable to validate coupon right now.');
    }
  };

  // ==================== ADMIN ENDPOINTS ====================

  public static listAdmin = async (req: Request, res: Response): Promise<void> => {
    try {
      const { search, is_active, status, page, limit } = req.query;

      let activeFilter: boolean | undefined;
      const rawStatus = is_active !== undefined ? is_active : status;
      if (rawStatus !== undefined && rawStatus !== '' && rawStatus !== 'all') {
        if (rawStatus === 'true' || rawStatus === '1' || rawStatus === 'active') {
          activeFilter = true;
        } else if (rawStatus === 'false' || rawStatus === '0' || rawStatus === 'inactive') {
          activeFilter = false;
        }
      }

      const result = await CouponService.listCoupons({
        search: typeof search === 'string' ? search : undefined,
        is_active: activeFilter,
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined
      });

      res.status(200).json({
        success: true,
        status: 'success',
        data: result.coupons,
        pagination: {
          total: result.total,
          page: result.page,
          limit: result.limit,
          totalPages: result.totalPages
        }
      });
    } catch (error: any) {
      sendSafeError(res, error, 'Failed to fetch coupons.');
    }
  };

  public static getAdminById = async (req: Request, res: Response): Promise<void> => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({
          success: false,
          status: 'error',
          message: 'Invalid coupon ID.'
        });
        return;
      }

      const coupon = await CouponService.getCouponById(id);
      res.status(200).json({
        success: true,
        status: 'success',
        data: coupon
      });
    } catch (error: any) {
      sendSafeError(res, error, 'Failed to fetch coupon.');
    }
  };

  public static createAdmin = async (req: Request, res: Response): Promise<void> => {
    try {
      const created = await CouponService.createCoupon(req.body || {});
      res.status(201).json({
        success: true,
        status: 'success',
        message: 'Coupon created successfully.',
        data: created
      });
    } catch (error: any) {
      sendSafeError(res, error, 'Failed to create coupon.');
    }
  };

  public static updateAdmin = async (req: Request, res: Response): Promise<void> => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({
          success: false,
          status: 'error',
          message: 'Invalid coupon ID.'
        });
        return;
      }

      const updated = await CouponService.updateCoupon(id, req.body || {});
      res.status(200).json({
        success: true,
        status: 'success',
        message: 'Coupon updated successfully.',
        data: updated
      });
    } catch (error: any) {
      sendSafeError(res, error, 'Failed to update coupon.');
    }
  };

  public static updateStatusAdmin = async (req: Request, res: Response): Promise<void> => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({
          success: false,
          status: 'error',
          message: 'Invalid coupon ID.'
        });
        return;
      }

      const rawActive = req.body?.is_active;
      if (rawActive === undefined) {
        res.status(400).json({
          success: false,
          status: 'error',
          message: 'is_active boolean is required.'
        });
        return;
      }

      const isActive =
        rawActive === true || rawActive === 'true' || rawActive === 1 || rawActive === '1';

      const updated = await CouponService.updateCouponStatus(id, isActive);
      res.status(200).json({
        success: true,
        status: 'success',
        message: `Coupon ${isActive ? 'activated' : 'deactivated'} successfully.`,
        data: updated
      });
    } catch (error: any) {
      sendSafeError(res, error, 'Failed to update coupon status.');
    }
  };
}
