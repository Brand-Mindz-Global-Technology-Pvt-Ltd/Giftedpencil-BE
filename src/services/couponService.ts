import { CouponRepository, CouponRecord, ListCouponsParams } from '../repositories/couponRepository';
import { CouponValidator, NormalizedCouponPayload } from '../validators/couponValidator';
import { CartService } from './cartService';
import { CartIdentity } from '../repositories/cartRepository';
import { ProductRepository } from '../repositories/productRepository';
import { ONLINE_SHIPPING_FEE } from '../config/shipping';

export interface CouponCalculationResult {
  valid: boolean;
  coupon_id: number;
  coupon_code: string;
  discount_type: 'percentage' | 'fixed' | 'shipping';
  shipping_discount_method: 'fixed' | 'percentage' | 'free_shipping' | null;
  discount_value: number;
  discount_amount: number;
  product_discount_amount: number;
  shipping_discount_amount: number;
  subtotal: number;
  updated_subtotal: number;
  shipping_fee: number;
  free_shipping_threshold: number;
  final_payable_amount: number;
  message: string;
}

export class CouponService {
  /**
   * Single authoritative discount + shipping + final total calculation.
   * Used identically by /api/coupons/validate, OrderService.checkoutOrder, and PayU retries.
   */
  public static calculateDiscountAndTotals(
    subtotal: number,
    coupon: Pick<CouponRecord, 'id' | 'code' | 'discount_type' | 'shipping_discount_method' | 'discount_value' | 'max_discount_amount'>
  ): CouponCalculationResult {
    const cleanSubtotal = Math.max(0, parseFloat(Number(subtotal || 0).toFixed(2)));

    let productDiscount = 0;
    let shippingDiscount = 0;
    const shippingFee = cleanSubtotal > 0 ? ONLINE_SHIPPING_FEE : 0.0;
    if (coupon.discount_type === 'percentage') {
      productDiscount = cleanSubtotal * Number(coupon.discount_value) / 100;
      if (coupon.max_discount_amount !== null && coupon.max_discount_amount > 0) productDiscount = Math.min(productDiscount, Number(coupon.max_discount_amount));
    } else if (coupon.discount_type === 'fixed') productDiscount = Number(coupon.discount_value);
    else if (coupon.shipping_discount_method === 'free_shipping') shippingDiscount = shippingFee;
    else if (coupon.shipping_discount_method === 'percentage') shippingDiscount = shippingFee * Number(coupon.discount_value) / 100;
    else shippingDiscount = Number(coupon.discount_value);
    if (coupon.max_discount_amount !== null && coupon.max_discount_amount > 0) shippingDiscount = Math.min(shippingDiscount, Number(coupon.max_discount_amount));

    const discountAmount = Math.max(0, Math.min(cleanSubtotal, parseFloat(productDiscount.toFixed(2))));
    shippingDiscount = Math.max(0, Math.min(shippingFee, parseFloat(shippingDiscount.toFixed(2))));
    const updatedSubtotal = Math.max(0, parseFloat((cleanSubtotal - discountAmount).toFixed(2)));
    const finalPayableAmount = Math.max(0, parseFloat((updatedSubtotal + shippingFee - shippingDiscount).toFixed(2)));

    return {
      valid: true,
      coupon_id: coupon.id,
      coupon_code: coupon.code,
      discount_type: coupon.discount_type,
      shipping_discount_method: coupon.shipping_discount_method,
      discount_value: coupon.discount_value,
      discount_amount: discountAmount,
      product_discount_amount: discountAmount,
      shipping_discount_amount: shippingDiscount,
      subtotal: cleanSubtotal,
      updated_subtotal: updatedSubtotal,
      shipping_fee: shippingFee,
      free_shipping_threshold: 0,
      final_payable_amount: finalPayableAmount,
      message: `Coupon ${coupon.code} applied! You saved \u20B9${(discountAmount + shippingDiscount).toFixed(2)}.`
    };
  }

  /**
   * Authoritatively compute cart subtotal from MySQL products or active cart
   */
  private static async resolveServerSubtotal(
    itemsInput: unknown,
    cartIdentity?: CartIdentity
  ): Promise<number> {
    if (Array.isArray(itemsInput) && itemsInput.length > 0) {
      let subtotal = 0;
      for (let i = 0; i < itemsInput.length; i++) {
        const item = itemsInput[i] as Record<string, unknown>;
        const pId = Number(item.product_id !== undefined ? item.product_id : item.productId);
        const qty = Number(item.quantity);

        if (!Number.isInteger(pId) || pId <= 0 || !Number.isInteger(qty) || qty <= 0) {
          const err: any = new Error(`Invalid cart item at position ${i + 1}.`);
          err.statusCode = 400;
          throw err;
        }

        const product = await ProductRepository.findProductByIdOrSlug(pId);
        if (!product || !product.is_active) {
          const err: any = new Error(`Product with ID ${pId} is unavailable.`);
          err.statusCode = 404;
          throw err;
        }

        subtotal += parseFloat((product.price * qty).toFixed(2));
      }
      return parseFloat(subtotal.toFixed(2));
    }

    const cartSummary = await CartService.getCartSummaryAsync(cartIdentity);
    if (!cartSummary.items || cartSummary.items.length === 0) {
      const err: any = new Error('Your cart is empty. Add items before applying a coupon.');
      err.statusCode = 400;
      throw err;
    }

    return parseFloat(Number(cartSummary.subtotal || 0).toFixed(2));
  }

  /**
   * Validate a coupon against all business rules and return calculated totals
   */
  public static async validateCouponForSubtotal(params: {
    couponCode: string;
    subtotal: number;
    userId?: number | null;
  }): Promise<CouponCalculationResult> {
    const normalizedCode = CouponValidator.normalizeCode(params.couponCode);
    if (!normalizedCode) {
      const err: any = new Error('Please enter a coupon code.');
      err.statusCode = 400;
      throw err;
    }

    const coupon = await CouponRepository.findByCode(normalizedCode);
    if (!coupon) {
      const err: any = new Error('Invalid coupon code.');
      err.statusCode = 404;
      throw err;
    }

    if (!coupon.is_active) {
      const err: any = new Error('This coupon is currently inactive.');
      err.statusCode = 400;
      throw err;
    }

    const now = Date.now();
    if (coupon.starts_at && now < new Date(coupon.starts_at).getTime()) {
      const err: any = new Error('This coupon is not active yet.');
      err.statusCode = 400;
      throw err;
    }

    if (now >= new Date(coupon.expires_at).getTime()) {
      const err: any = new Error('This coupon has expired.');
      err.statusCode = 400;
      throw err;
    }

    if (params.subtotal < coupon.min_order_amount) {
      const err: any = new Error(
        `Minimum order amount of \u20B9${coupon.min_order_amount.toFixed(2)} is required to use this coupon.`
      );
      err.statusCode = 400;
      throw err;
    }

    if (coupon.usage_limit !== null && coupon.used_count >= coupon.usage_limit) {
      const err: any = new Error('This coupon has reached its maximum usage limit.');
      err.statusCode = 400;
      throw err;
    }

    if (coupon.per_user_limit !== null) {
      if (!params.userId || params.userId <= 0) {
        const err: any = new Error('Please log in to apply this coupon.');
        err.statusCode = 401;
        throw err;
      }

      const userUsed = await CouponRepository.countUserUsage(coupon.id, params.userId);
      if (userUsed >= coupon.per_user_limit) {
        const err: any = new Error('You have already reached the usage limit for this coupon.');
        err.statusCode = 400;
        throw err;
      }
    }

    return this.calculateDiscountAndTotals(params.subtotal, coupon);
  }

  /**
   * Public validation entry point for POST /api/coupons/validate
   */
  public static async validateForCart(params: {
    couponCode: string;
    items?: unknown;
    userId?: number | null;
    cartIdentity?: CartIdentity;
  }): Promise<CouponCalculationResult> {
    const subtotal = await this.resolveServerSubtotal(params.items, params.cartIdentity);
    return this.validateCouponForSubtotal({
      couponCode: params.couponCode,
      subtotal,
      userId: params.userId
    });
  }

  // ==================== ADMIN METHODS ====================

  public static async listCoupons(params: ListCouponsParams) {
    return CouponRepository.listCoupons(params);
  }

  public static async getCouponById(id: number): Promise<CouponRecord> {
    const coupon = await CouponRepository.findById(id);
    if (!coupon) {
      const err: any = new Error('Coupon not found.');
      err.statusCode = 404;
      throw err;
    }
    return coupon;
  }

  public static async createCoupon(input: Record<string, unknown>): Promise<CouponRecord> {
    const validation = CouponValidator.validateAdminPayload(input, false);
    if (!validation.isValid || !validation.data) {
      const err: any = new Error(validation.errors[0]?.message || 'Invalid coupon data.');
      err.statusCode = 400;
      err.errors = validation.errors;
      throw err;
    }

    const existing = await CouponRepository.findByCode(validation.data.code!);
    if (existing) {
      const err: any = new Error('A coupon with this code already exists.');
      err.statusCode = 409;
      throw err;
    }

    return CouponRepository.createCoupon(validation.data as NormalizedCouponPayload);
  }

  public static async updateCoupon(id: number, input: Record<string, unknown>): Promise<CouponRecord> {
    const existing = await CouponRepository.findById(id);
    if (!existing) {
      const err: any = new Error('Coupon not found.');
      err.statusCode = 404;
      throw err;
    }

    const mergedInput: Record<string, unknown> = {
      code: input.code !== undefined ? input.code : existing.code,
      discount_type: input.discount_type !== undefined ? input.discount_type : existing.discount_type,
      shipping_discount_method: input.shipping_discount_method !== undefined ? input.shipping_discount_method : existing.shipping_discount_method,
      discount_value: input.discount_value !== undefined ? input.discount_value : existing.discount_value,
      min_order_amount: input.min_order_amount !== undefined ? input.min_order_amount : existing.min_order_amount,
      max_discount_amount:
        input.max_discount_amount !== undefined ? input.max_discount_amount : existing.max_discount_amount,
      starts_at: input.starts_at !== undefined ? input.starts_at : existing.starts_at,
      expires_at: input.expires_at !== undefined ? input.expires_at : existing.expires_at,
      usage_limit: input.usage_limit !== undefined ? input.usage_limit : existing.usage_limit,
      per_user_limit: input.per_user_limit !== undefined ? input.per_user_limit : existing.per_user_limit,
      is_active: input.is_active !== undefined ? input.is_active : existing.is_active
    };

    const validation = CouponValidator.validateAdminPayload(mergedInput, true);
    if (!validation.isValid || !validation.data) {
      const err: any = new Error(validation.errors[0]?.message || 'Invalid coupon data.');
      err.statusCode = 400;
      err.errors = validation.errors;
      throw err;
    }

    if (validation.data.code && validation.data.code !== existing.code) {
      const duplicate = await CouponRepository.findByCode(validation.data.code);
      if (duplicate && duplicate.id !== id) {
        const err: any = new Error('A coupon with this code already exists.');
        err.statusCode = 409;
        throw err;
      }
    }

    const updated = await CouponRepository.updateCoupon(id, validation.data);
    if (!updated) {
      const err: any = new Error('Coupon not found.');
      err.statusCode = 404;
      throw err;
    }
    return updated;
  }

  public static async updateCouponStatus(id: number, isActive: boolean): Promise<CouponRecord> {
    const updated = await CouponRepository.updateStatus(id, isActive);
    if (!updated) {
      const err: any = new Error('Coupon not found.');
      err.statusCode = 404;
      throw err;
    }
    return updated;
  }
}
