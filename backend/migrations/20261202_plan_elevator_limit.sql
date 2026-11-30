-- Decision 2026-12-01 (Mario): elevator limit per plan. Starter up to 50 elevators, Pro up to 200, Corporate unlimited (NULL).
-- Prices and the admin/technician limits are unchanged; locations, RMS, interventions stay unlimited.
--  * subscription_plans.elevator_limit             INT NULL  (NULL = unlimited)
--  * company_subscriptions.elevator_limit_override INT NULL  (NULL = use the plan limit; set by superadmin only)
-- Existing companies are GRANDFATHERED by the application: a company that already has more elevators than its plan allows
-- keeps them (nothing is deleted or locked) but cannot add more until it is under the limit or upgrades.
-- Safe to re-run (MySQL 8.4 has no ADD COLUMN IF NOT EXISTS). Run AFTER 20261201_update_plan_prices_149_299_649.sql.
SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'subscription_plans' AND COLUMN_NAME = 'elevator_limit'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE subscription_plans ADD COLUMN elevator_limit INT NULL',
  'SELECT ''subscription_plans.elevator_limit already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'company_subscriptions' AND COLUMN_NAME = 'elevator_limit_override'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE company_subscriptions ADD COLUMN elevator_limit_override INT NULL',
  'SELECT ''company_subscriptions.elevator_limit_override already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

UPDATE subscription_plans SET elevator_limit = 50 WHERE code = 'starter';
UPDATE subscription_plans SET elevator_limit = 200 WHERE code = 'pro';
UPDATE subscription_plans SET elevator_limit = NULL WHERE code = 'corporate';

SELECT code, name, price_cents, admin_limit, technician_limit, elevator_limit
FROM subscription_plans ORDER BY price_cents;
