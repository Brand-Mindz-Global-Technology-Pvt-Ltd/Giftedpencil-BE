-- ==============================================================================
-- THE GIFTED PENCIL - COUPON MANAGEMENT MIGRATION
-- Target: MariaDB 12.3+ (InnoDB, utf8mb4_0900_ai_ci)
-- Safety: Non-destructive to existing orders/customers/payments data.
--         Does NOT drop or modify any existing columns.
--         DO NOT EXECUTE WITHOUT REVIEWING PRE-MIGRATION CHECKS & TAKING A BACKUP.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. PRE-MIGRATION CHECKS (Read-Only Inspection)
--    Verify target database, table engines, and referenced PK column types:
--    - orders.id is expected to be INT (signed)
--    - users.id is expected to be INT UNSIGNED
-- ------------------------------------------------------------------------------
SELECT 'u761928665_giftedp_store' AS target_database, DATABASE() AS current_database, VERSION() AS mariadb_version;

SELECT
  TABLE_NAME,
  COLUMN_NAME,
  COLUMN_TYPE,
  IS_NULLABLE,
  COLUMN_KEY
FROM INFORMATION_SCHEMA.COLUMNS
WHERE TABLE_SCHEMA = 'u761928665_giftedp_store'
  AND (
    (TABLE_NAME = 'orders' AND COLUMN_NAME IN ('id', 'user_id', 'discount_amount', 'coupon_id', 'coupon_code'))
    OR (TABLE_NAME = 'users' AND COLUMN_NAME = 'id')
  )
ORDER BY TABLE_NAME, ORDINAL_POSITION;

SELECT
  TABLE_NAME,
  ENGINE,
  TABLE_COLLATION
FROM INFORMATION_SCHEMA.TABLES
WHERE TABLE_SCHEMA = 'u761928665_giftedp_store'
  AND TABLE_NAME IN ('orders', 'users', 'coupons', 'coupon_usage');

SELECT COUNT(*) AS existing_orders_count FROM `u761928665_giftedp_store`.`orders`;

-- ------------------------------------------------------------------------------
-- 2. CREATE `coupons` TABLE
--    Note: `starts_at` and `expires_at` store UTC DATETIME values.
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `u761928665_giftedp_store`.`coupons` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `code` VARCHAR(32) NOT NULL,
  `discount_type` ENUM('percentage', 'fixed') NOT NULL,
  `discount_value` DECIMAL(10, 2) NOT NULL,
  `min_order_amount` DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `max_discount_amount` DECIMAL(10, 2) NULL DEFAULT NULL,
  `starts_at` DATETIME NULL DEFAULT NULL,
  `expires_at` DATETIME NOT NULL,
  `usage_limit` INT NULL DEFAULT NULL,
  `per_user_limit` INT NULL DEFAULT NULL,
  `used_count` INT NOT NULL DEFAULT 0,
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_coupons_code` (`code`),
  KEY `idx_coupons_active_expiry` (`is_active`, `expires_at`),
  KEY `idx_coupons_created_at` (`created_at`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ------------------------------------------------------------------------------
-- 3. CREATE `coupon_usage` TABLE
--    - `order_id` is signed INT to match `orders.id` (`int NOT NULL AUTO_INCREMENT`).
--    - `user_id` is INT UNSIGNED NULL to match `users.id` (`int unsigned NOT NULL AUTO_INCREMENT`).
--    - `UNIQUE KEY uq_coupon_usage_order (order_id)` prevents duplicate recording
--      across PayU verify/webhook retries.
--    - `ON DELETE RESTRICT` on `coupon_id` prevents deleting coupons with usage history.
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `u761928665_giftedp_store`.`coupon_usage` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `coupon_id` INT UNSIGNED NOT NULL,
  `user_id` INT UNSIGNED NULL DEFAULT NULL,
  `order_id` INT NOT NULL,
  `discount_applied` DECIMAL(10, 2) NOT NULL,
  `used_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_coupon_usage_order` (`order_id`),
  KEY `idx_coupon_usage_coupon_user` (`coupon_id`, `user_id`),
  CONSTRAINT `fk_coupon_usage_coupon`
    FOREIGN KEY (`coupon_id`) REFERENCES `u761928665_giftedp_store`.`coupons` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `fk_coupon_usage_user`
    FOREIGN KEY (`user_id`) REFERENCES `u761928665_giftedp_store`.`users` (`id`)
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `fk_coupon_usage_order`
    FOREIGN KEY (`order_id`) REFERENCES `u761928665_giftedp_store`.`orders` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ------------------------------------------------------------------------------
-- 4. ALTER `orders` TABLE
--    - Adds nullable `coupon_id` and `coupon_code` without modifying existing columns.
--    - All existing order/customer/payment rows remain untouched with NULL values.
--    - `ON DELETE RESTRICT` prevents deleting a coupon referenced by an order.
-- ------------------------------------------------------------------------------
ALTER TABLE `u761928665_giftedp_store`.`orders`
  ADD COLUMN `coupon_id` INT UNSIGNED NULL DEFAULT NULL AFTER `discount_amount`,
  ADD COLUMN `coupon_code` VARCHAR(32) NULL DEFAULT NULL AFTER `coupon_id`,
  ADD KEY `idx_orders_coupon` (`coupon_id`),
  ADD CONSTRAINT `fk_orders_coupon`
    FOREIGN KEY (`coupon_id`) REFERENCES `u761928665_giftedp_store`.`coupons` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE;

-- ------------------------------------------------------------------------------
-- 5. POST-MIGRATION VERIFICATION (Read-Only)
-- ------------------------------------------------------------------------------
SHOW CREATE TABLE `u761928665_giftedp_store`.`coupons`;
SHOW CREATE TABLE `u761928665_giftedp_store`.`coupon_usage`;
SHOW CREATE TABLE `u761928665_giftedp_store`.`orders`;

-- ==============================================================================
-- 6. ROLLBACK SQL (MANUAL EXECUTION ONLY — DO NOT RUN UNLESS REVERTING)
--    WARNING: Dropping `coupon_usage` and `coupons` permanently removes coupon
--    configuration and redemption history. Take a backup before rolling back.
-- ==============================================================================
/*
ALTER TABLE `u761928665_giftedp_store`.`orders`
  DROP FOREIGN KEY `fk_orders_coupon`,
  DROP INDEX `idx_orders_coupon`,
  DROP COLUMN `coupon_code`,
  DROP COLUMN `coupon_id`;

DROP TABLE IF EXISTS `u761928665_giftedp_store`.`coupon_usage`;
DROP TABLE IF EXISTS `u761928665_giftedp_store`.`coupons`;
*/
