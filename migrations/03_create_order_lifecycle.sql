-- TGP order lifecycle migration
-- Review this file against the target schema before execution.
-- This migration is intentionally not executed by the application.

SET @db_name = DATABASE();

-- Add only columns that are not already present on orders.
SET @sql = IF(
  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = @db_name AND table_name = 'orders' AND column_name = 'tracking_url'),
  'SELECT 1',
  'ALTER TABLE orders ADD COLUMN tracking_url VARCHAR(2048) NULL'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF(
  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = @db_name AND table_name = 'orders' AND column_name = 'estimated_delivery_date'),
  'SELECT 1',
  'ALTER TABLE orders ADD COLUMN estimated_delivery_date DATE NULL'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF(
  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = @db_name AND table_name = 'orders' AND column_name = 'cancellation_reason'),
  'SELECT 1',
  'ALTER TABLE orders ADD COLUMN cancellation_reason VARCHAR(500) NULL'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF(
  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = @db_name AND table_name = 'orders' AND column_name = 'cancelled_at'),
  'SELECT 1',
  'ALTER TABLE orders ADD COLUMN cancelled_at DATETIME NULL'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

CREATE TABLE IF NOT EXISTS returns (
  id INT NOT NULL AUTO_INCREMENT,
  order_id INT NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  reason_code VARCHAR(80) NOT NULL,
  reason_text VARCHAR(1000) NULL,
  evidence_image_path VARCHAR(1024) NULL,
  status ENUM('Requested','Approved','Rejected','Received','Completed','Cancelled') NOT NULL DEFAULT 'Requested',
  rejection_reason VARCHAR(1000) NULL,
  admin_id INT NULL,
  requested_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at DATETIME NULL,
  received_at DATETIME NULL,
  completed_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_returns_order (order_id),
  KEY idx_returns_user (user_id),
  KEY idx_returns_status (status),
  CONSTRAINT fk_returns_order FOREIGN KEY (order_id) REFERENCES orders(id),
  CONSTRAINT fk_returns_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS refunds (
  id INT NOT NULL AUTO_INCREMENT,
  order_id INT NOT NULL,
  return_id INT NULL,
  payment_id INT UNSIGNED NULL,
  amount DECIMAL(10,2) NOT NULL,
  currency VARCHAR(10) NOT NULL DEFAULT 'INR',
  source_type ENUM('cancellation','return') NOT NULL,
  status ENUM('Initiated','Processing','Completed','Failed') NOT NULL DEFAULT 'Initiated',
  gateway_name VARCHAR(50) NULL,
  gateway_transaction_id VARCHAR(255) NULL,
  gateway_request_id VARCHAR(255) NULL,
  idempotency_key VARCHAR(255) NOT NULL,
  failure_reason VARCHAR(1000) NULL,
  initiated_by INT NULL,
  initiated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_refunds_idempotency (idempotency_key),
  KEY idx_refunds_source (order_id, source_type),
  KEY idx_refunds_order (order_id),
  KEY idx_refunds_return (return_id),
  KEY idx_refunds_status (status),
  CONSTRAINT fk_refunds_order FOREIGN KEY (order_id) REFERENCES orders(id),
  CONSTRAINT fk_refunds_return FOREIGN KEY (return_id) REFERENCES returns(id),
  CONSTRAINT fk_refunds_payment FOREIGN KEY (payment_id) REFERENCES payments(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS order_status_history (
  id INT NOT NULL AUTO_INCREMENT,
  order_id INT NOT NULL,
  from_status VARCHAR(30) NULL,
  to_status VARCHAR(30) NOT NULL,
  changed_by_type ENUM('customer','admin','system') NOT NULL,
  changed_by_id INT NULL,
  reason VARCHAR(1000) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_order_status_history_order (order_id),
  CONSTRAINT fk_order_status_history_order FOREIGN KEY (order_id) REFERENCES orders(id)
) ENGINE=InnoDB;
