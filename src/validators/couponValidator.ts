export interface CouponValidationError {
  field: string;
  message: string;
}

export interface NormalizedCouponPayload {
  code: string;
  discount_type: 'percentage' | 'fixed' | 'shipping';
  shipping_discount_method: 'fixed' | 'percentage' | 'free_shipping' | null;
  discount_value: number;
  min_order_amount: number;
  max_discount_amount: number | null;
  starts_at: string | null;
  expires_at: string;
  usage_limit: number | null;
  per_user_limit: number | null;
  is_active: boolean;
}

const CODE_REGEX = /^[A-Z0-9_-]{3,32}$/;

function toPositiveNumber(val: unknown): number | null {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : NaN;
}

function toMysqlDateTime(val: unknown): string | null {
  if (val === undefined || val === null || String(val).trim() === '') return null;
  const d = new Date(String(val).trim());
  if (isNaN(d.getTime())) return 'INVALID';
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

export class CouponValidator {
  public static normalizeCode(raw: unknown): string {
    return String(raw ?? '').trim().toUpperCase();
  }

  public static validateAdminPayload(
    input: Record<string, unknown>,
    isUpdate = false
  ): { isValid: boolean; errors: CouponValidationError[]; data?: Partial<NormalizedCouponPayload> } {
    const errors: CouponValidationError[] = [];
    const data: Partial<NormalizedCouponPayload> = {};

    // 1. Code
    if (!isUpdate || input.code !== undefined) {
      const code = this.normalizeCode(input.code);
      if (!code) {
        errors.push({ field: 'code', message: 'Coupon code is required.' });
      } else if (!CODE_REGEX.test(code)) {
        errors.push({
          field: 'code',
          message: 'Coupon code must be 3–32 characters (letters, numbers, hyphens, or underscores).'
        });
      } else {
        data.code = code;
      }
    }

    // 2. Discount Type
    const rawType = input.discount_type !== undefined ? String(input.discount_type).trim().toLowerCase() : undefined;
    if (!isUpdate || rawType !== undefined) {
      if (rawType !== 'percentage' && rawType !== 'fixed' && rawType !== 'shipping') {
        errors.push({ field: 'discount_type', message: 'Discount type must be percentage, fixed, or shipping.' });
      } else {
        data.discount_type = rawType;
      }
    }

    // 3. Discount Value
    if (!isUpdate || input.discount_value !== undefined) {
      const effectiveType = data.discount_type || rawType;
      const shippingMethod = input.shipping_discount_method !== undefined ? String(input.shipping_discount_method).trim().toLowerCase() : undefined;
      if (effectiveType === 'shipping' && !['fixed', 'percentage', 'free_shipping'].includes(shippingMethod || '')) {
        errors.push({ field: 'shipping_discount_method', message: 'Shipping discount method must be fixed, percentage, or free_shipping.' });
      }
      if (effectiveType === 'shipping' && shippingMethod) data.shipping_discount_method = shippingMethod as 'fixed' | 'percentage' | 'free_shipping';
      else if (effectiveType !== 'shipping') data.shipping_discount_method = null;
      const dv = effectiveType === 'shipping' && shippingMethod === 'free_shipping'
        ? (input.discount_value === '' || input.discount_value === undefined || input.discount_value === null ? 0 : Number(input.discount_value))
        : toPositiveNumber(input.discount_value);
      if (dv === null || isNaN(dv) || (effectiveType === 'shipping' && shippingMethod === 'free_shipping' ? dv !== 0 : dv <= 0)) {
        errors.push({ field: 'discount_value', message: effectiveType === 'shipping' && shippingMethod === 'free_shipping' ? 'Free Shipping does not accept a discount value.' : 'Discount value must be greater than zero.' });
      } else if (((data.discount_type === 'percentage' || rawType === 'percentage') || (effectiveType === 'shipping' && shippingMethod === 'percentage')) && dv > 100) {
        errors.push({ field: 'discount_value', message: 'Percentage discount cannot exceed 100%.' });
      } else {
        data.discount_value = parseFloat(dv.toFixed(2));
      }
    }

    // 4. Minimum Order Value (optional, default 0)
    if (input.min_order_amount !== undefined) {
      const minOrder = input.min_order_amount === '' || input.min_order_amount === null ? 0 : Number(input.min_order_amount);
      if (!Number.isFinite(minOrder) || minOrder < 0) {
        errors.push({ field: 'min_order_amount', message: 'Minimum order value cannot be negative.' });
      } else {
        data.min_order_amount = parseFloat(minOrder.toFixed(2));
      }
    } else if (!isUpdate) {
      data.min_order_amount = 0;
    }

    // 5. Maximum Discount Amount (optional)
    if (input.max_discount_amount !== undefined) {
      const maxDisc = toPositiveNumber(input.max_discount_amount);
      if (maxDisc !== null) {
        if (isNaN(maxDisc) || maxDisc <= 0) {
          errors.push({ field: 'max_discount_amount', message: 'Maximum discount amount must be greater than zero.' });
        } else {
          data.max_discount_amount = parseFloat(maxDisc.toFixed(2));
        }
      } else {
        data.max_discount_amount = null;
      }
    } else if (!isUpdate) {
      data.max_discount_amount = null;
    }

    // 6. Start Date & 7. Expiry Date
    const startFormatted = input.starts_at !== undefined ? toMysqlDateTime(input.starts_at) : undefined;
    if (startFormatted === 'INVALID') {
      errors.push({ field: 'starts_at', message: 'Start date is invalid.' });
    } else if (startFormatted !== undefined) {
      data.starts_at = startFormatted;
    } else if (!isUpdate) {
      data.starts_at = null;
    }

    const expiryFormatted = input.expires_at !== undefined ? toMysqlDateTime(input.expires_at) : undefined;
    if (!isUpdate && (expiryFormatted === undefined || expiryFormatted === null)) {
      errors.push({ field: 'expires_at', message: 'Expiry date is required.' });
    } else if (expiryFormatted === 'INVALID' || (isUpdate && input.expires_at !== undefined && expiryFormatted === null)) {
      errors.push({ field: 'expires_at', message: 'Expiry date must be a valid date.' });
    } else if (expiryFormatted !== undefined && expiryFormatted !== null) {
      data.expires_at = expiryFormatted;
    }

    if (
      data.starts_at &&
      data.expires_at &&
      new Date(data.expires_at.replace(' ', 'T') + 'Z') <= new Date(data.starts_at.replace(' ', 'T') + 'Z')
    ) {
      errors.push({ field: 'expires_at', message: 'Expiry date must be later than start date.' });
    }

    // 8. Usage Limit (optional, null = unlimited)
    if (input.usage_limit !== undefined) {
      if (input.usage_limit === null || input.usage_limit === '') {
        data.usage_limit = null;
      } else {
        const ul = Number(input.usage_limit);
        if (!Number.isInteger(ul) || ul <= 0) {
          errors.push({ field: 'usage_limit', message: 'Usage limit must be a positive integer.' });
        } else {
          data.usage_limit = ul;
        }
      }
    } else if (!isUpdate) {
      data.usage_limit = null;
    }

    // 9. Per User Limit (optional, null = unlimited)
    if (input.per_user_limit !== undefined) {
      if (input.per_user_limit === null || input.per_user_limit === '') {
        data.per_user_limit = null;
      } else {
        const pul = Number(input.per_user_limit);
        if (!Number.isInteger(pul) || pul <= 0) {
          errors.push({ field: 'per_user_limit', message: 'Per-user usage limit must be a positive integer.' });
        } else {
          data.per_user_limit = pul;
        }
      }
    } else if (!isUpdate) {
      data.per_user_limit = null;
    }

    // 10. Status
    if (input.is_active !== undefined) {
      data.is_active =
        input.is_active === true ||
        input.is_active === 'true' ||
        input.is_active === 1 ||
        input.is_active === '1';
    } else if (!isUpdate) {
      data.is_active = true;
    }

    return { isValid: errors.length === 0, errors, data };
  }
}
