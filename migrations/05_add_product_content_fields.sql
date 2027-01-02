-- ==============================================================================
-- Migration: 05_add_product_content_fields.sql
-- Purpose:   Add optional short_description and whats_inside columns to products
--            preserving all existing description, features, and product records.
-- ==============================================================================

ALTER TABLE `products`
  ADD COLUMN `short_description` TEXT NULL AFTER `subtitle`,
  ADD COLUMN `whats_inside` JSON NULL AFTER `features`;
