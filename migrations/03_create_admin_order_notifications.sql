-- ==============================================================================
-- Migration: 03_create_admin_order_notifications.sql
-- Purpose:   Durable outbox & idempotency log for admin order notifications
--            Prevents duplicate emails across concurrent verify + webhook calls
--            and background worker retries, and records ambiguous/failed outcomes.
-- ==============================================================================

CREATE TABLE IF NOT EXISTS `admin_order_notifications` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `order_id` INT NOT NULL,
  `order_reference` VARCHAR(64) NOT NULL,
  `notification_type` VARCHAR(50) NOT NULL DEFAULT 'ADMIN_NEW_ORDER',
  `recipient_email` VARCHAR(255) NOT NULL,
  `status` ENUM('PENDING', 'PROCESSING', 'SENT', 'FAILED', 'AMBIGUOUS') NOT NULL DEFAULT 'PENDING',
  `attempts` INT UNSIGNED NOT NULL DEFAULT 0,
  `message_id` VARCHAR(255) DEFAULT NULL,
  `last_error` VARCHAR(500) DEFAULT NULL,
  `next_retry_at` TIMESTAMP NULL DEFAULT NULL,
  `sent_at` TIMESTAMP NULL DEFAULT NULL,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_order_notification` (`order_id`, `notification_type`),
  KEY `idx_admin_notif_status` (`status`),
  KEY `idx_admin_notif_ref` (`order_reference`),
  KEY `idx_admin_notif_worker` (`status`, `next_retry_at`, `updated_at`),
  CONSTRAINT `fk_admin_notif_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
