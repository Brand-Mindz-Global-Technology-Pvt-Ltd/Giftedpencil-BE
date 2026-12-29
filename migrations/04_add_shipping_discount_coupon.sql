-- Shipping-discount coupon support. Review and execute manually; never executed by the application.
ALTER TABLE coupons
  MODIFY COLUMN discount_type ENUM('percentage', 'fixed', 'shipping') NOT NULL,
  ADD COLUMN shipping_discount_method ENUM('fixed', 'percentage', 'free_shipping') NULL AFTER discount_type;
