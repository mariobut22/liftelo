-- ==============================================================================================
-- Liftelo: produkcijske migracije za izdanje 2026-12 (develop -> main), redom. Generirano iz backend/migrations/.
-- Nadograđuje paket 2026-11 (docs/production-migrations-2026-11.sql, primijenjen na produkciju 2026-11-11 / 2026-11-18).
-- Pokreće se preko workflowa "Production migrate" (sql = release_2026_12): prvo verificirani backup baze i uploada.
-- Sve su aditivne i sigurne za ponovno pokretanje. Redoslijed je bitan: cijene (20261201) prije limita dizala (20261202).
-- NE sadrži 20261119_backfill_rms_overview.sql (zasebna opcija workflowa backfill_rms_overview).
-- Nakon izdanja očekivano: cijene 14900,29900,64900; limiti dizala 50,200,neograničeno.
-- ==============================================================================================

-- ---------------------------------------------------------------------------------------------
-- >>> 20261120_work_order_recurrences.sql
-- ---------------------------------------------------------------------------------------------
-- Recurring work orders.
--   work_order_recurrences      = the template (location, optional elevator, text, frequency, start/end date, optional assignee,
--                                 is_active = paused flag). Deleting a template never deletes generated work orders.
--   work_order_recurrence_runs  = one row per GENERATED occurrence. UNIQUE (recurrence_id, due_date) is the idempotency key:
--                                 the same occurrence can never be created twice, even with concurrent requests.
--                                 Rows are INSERT-only and survive deletion of the template (no foreign keys on purpose).
-- Generation is lazy (utils/workOrderRecurrence.js, called from Home / work order list / calendar requests); no scheduler.
-- Safe to re-run (CREATE TABLE IF NOT EXISTS, keys inside the definition). MySQL 8.4.
-- Apply to staging with the staging-migrate workflow AFTER the deploy of the commit finished; production is run by Mario
-- after a backup. Without the migration the rest of the app keeps working (recurrence endpoints answer 503).
-- Linking a fault to a work order needs NO migration (it uses finding_events.work_order_id from 20261113_findings.sql).

CREATE TABLE IF NOT EXISTS work_order_recurrences (
  id INT NOT NULL AUTO_INCREMENT,
  company_id INT NOT NULL,
  location_id INT NOT NULL,
  elevator_id INT NULL,
  description VARCHAR(500) NOT NULL,
  general_comment TEXT NULL,
  frequency VARCHAR(20) NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NULL,
  assigned_user_id INT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_by_user_id INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_wo_recurrences_company (company_id, is_active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS work_order_recurrence_runs (
  id INT NOT NULL AUTO_INCREMENT,
  company_id INT NOT NULL,
  recurrence_id INT NOT NULL,
  due_date DATE NOT NULL,
  work_order_id INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_wo_recurrence_runs (recurrence_id, due_date),
  KEY idx_wo_recurrence_runs_company (company_id, due_date),
  KEY idx_wo_recurrence_runs_order (work_order_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SELECT TABLE_NAME, COUNT(*) AS columns_count FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('work_order_recurrences', 'work_order_recurrence_runs') GROUP BY TABLE_NAME;

-- ---------------------------------------------------------------------------------------------
-- >>> 20261122_company_branding.sql
-- ---------------------------------------------------------------------------------------------
-- Company branding on PDFs: accent colour (hex "#RRGGBB", validated by the API). The logo uses the existing companies.logo_path
-- (migration 20260208_add_company_logo_path.sql; file in uploads/company-logos/<companyId>-...png|jpg). Presentation only: the
-- colour/logo are NOT part of any document content hash. Safe to re-run (information_schema + PREPARE). MySQL 8.4.
-- Staging: staging-migrate AFTER the deploy of the commit finished; production: Mario runs it after a backup.
-- Without it the Branding card cannot save a colour (PUT /api/company/branding -> 409) and PDFs keep the default look.
SET @c := (SELECT COUNT(1) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'companies' AND COLUMN_NAME = 'logo_path');
SET @ddl := IF(@c = 0, 'ALTER TABLE companies ADD COLUMN logo_path VARCHAR(255) NULL', 'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @c := (SELECT COUNT(1) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'companies' AND COLUMN_NAME = 'brand_accent_color');
SET @ddl := IF(@c = 0, 'ALTER TABLE companies ADD COLUMN brand_accent_color VARCHAR(7) NULL', 'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SELECT COLUMN_NAME, COLUMN_TYPE FROM INFORMATION_SCHEMA.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'companies' AND COLUMN_NAME IN ('logo_path', 'brand_accent_color');

-- ---------------------------------------------------------------------------------------------
-- >>> 20261122_location_share_links.sql
-- ---------------------------------------------------------------------------------------------
-- Read-only "building manager" page per location, reachable through a secret link (no login).
-- Only a SHA-256 hash of the token is stored (the token itself is shown once to the admin and never kept).
-- Rows are INSERT-only; a link is switched off by setting revoked_at (never deleted, never edited otherwise).
-- location_id deliberately has no foreign key (locations can be deleted; the public lookup joins locations and then returns 404).
-- Safe to re-run (CREATE TABLE IF NOT EXISTS, indexes are part of the definition). MySQL 8.4.
-- Apply to staging with the staging-migrate workflow AFTER the deploy of the commit finished; production is run by Mario after a backup.
-- Without this table the rest of the app keeps working (the share endpoints answer 503 share_unavailable / the public page 404).

CREATE TABLE IF NOT EXISTS location_share_links (
  id INT NOT NULL AUTO_INCREMENT,
  company_id INT NOT NULL,
  location_id INT NOT NULL,
  token_hash CHAR(64) NOT NULL,
  created_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at DATETIME NULL,
  revoked_at DATETIME NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_share_links_token_hash (token_hash),
  KEY idx_share_links_company_location (company_id, location_id, revoked_at),
  CONSTRAINT fk_share_links_company FOREIGN KEY (company_id) REFERENCES companies (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SELECT TABLE_NAME, COUNT(*) AS columns_count FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'location_share_links' GROUP BY TABLE_NAME;

-- ---------------------------------------------------------------------------------------------
-- >>> 20261122_push_subscriptions.sql
-- ---------------------------------------------------------------------------------------------
-- Web Push subscriptions (one row per browser/device of a user). A subscription belongs to exactly one user; subscribing again from
-- the same device (same endpoint) re-assigns the row to the current user/company (shared phone, logout/login). Rows are removed on
-- unsubscribe and automatically when the push service answers 404/410 (expired). endpoint_hash = sha256(endpoint) is the unique key
-- (endpoints can be long). Safe to re-run (CREATE TABLE IF NOT EXISTS). MySQL 8.4.
-- Staging: staging-migrate AFTER the deploy of the commit finished; production: Mario runs it after a backup.
-- Without it push is simply unavailable (the endpoints answer 409 push_not_available; notifications are unaffected).
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id BIGINT NOT NULL AUTO_INCREMENT,
  company_id INT NOT NULL,
  user_id INT NOT NULL,
  endpoint TEXT NOT NULL,
  endpoint_hash CHAR(64) NOT NULL,
  p256dh VARCHAR(255) NOT NULL,
  auth VARCHAR(255) NOT NULL,
  user_agent VARCHAR(255) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at TIMESTAMP NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_push_subscriptions_endpoint (endpoint_hash),
  KEY idx_push_subscriptions_user (user_id),
  KEY idx_push_subscriptions_company (company_id),
  CONSTRAINT fk_push_subscriptions_company FOREIGN KEY (company_id) REFERENCES companies (id),
  CONSTRAINT fk_push_subscriptions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SELECT TABLE_NAME, TABLE_ROWS FROM INFORMATION_SCHEMA.TABLES
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'push_subscriptions';

-- ---------------------------------------------------------------------------------------------
-- >>> 20261128_users_admin_columns.sql
-- ---------------------------------------------------------------------------------------------
-- Company user management (admin): two small columns on users. Safe to re-run (MySQL 8.4 has no ADD COLUMN IF NOT EXISTS).
--  * last_seen_at  - last authenticated API activity, written at most once per ~60 s per user (backend/utils/userSessions.js);
--                    used by the admin user list ("Online" / "Last seen").
--  * session_epoch - bumped to sign a user out of ALL devices (disable, remove, "sign out everywhere", password reset). Every
--                    session remembers the epoch it was created under; a mismatch = session dead on its next request.
--                    (Sessions live in memory, not in the `sessions` table, so deleting rows there cannot end them.)
SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'last_seen_at'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE users ADD COLUMN last_seen_at DATETIME NULL',
  'SELECT ''users.last_seen_at already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'session_epoch'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE users ADD COLUMN session_epoch INT NOT NULL DEFAULT 0',
  'SELECT ''users.session_epoch already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SELECT COUNT(*) AS new_users_columns FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME IN ('last_seen_at', 'session_epoch');

-- ---------------------------------------------------------------------------------------------
-- >>> 20261128_users_invite_columns.sql
-- ---------------------------------------------------------------------------------------------
-- Re-runnable replacement for the invite columns of 20260214_add_user_invites.sql (that file is not re-runnable and fails where
-- is_active already exists). Staging lacked users.invite_token, which broke the user list and invitations. Safe on any DB.
SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'invite_token'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE users ADD COLUMN invite_token VARCHAR(255) NULL',
  'SELECT ''users.invite_token already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'invite_expires'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE users ADD COLUMN invite_expires DATETIME NULL',
  'SELECT ''users.invite_expires already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SELECT COUNT(*) AS invite_columns FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME IN ('invite_token', 'invite_expires');

-- ---------------------------------------------------------------------------------------------
-- >>> 20261129_email_verification.sql
-- ---------------------------------------------------------------------------------------------
-- Optional e-mail verification for self-service signups (switch REQUIRE_EMAIL_VERIFICATION, default OFF).
-- Re-runnable (information_schema + PREPARE). Adds users.email_verified_at and the single-use token table email_verifications
-- (only a sha256 hash of the token is stored). Existing users are marked verified ONCE, when the column is created, so nobody
-- who signed up before this feature gets locked out when the switch is turned on; re-running never marks anyone again.
SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'email_verified_at'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE users ADD COLUMN email_verified_at DATETIME NULL',
  'SELECT ''users.email_verified_at already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @sql := IF(@col_exists = 0,
  'UPDATE users SET email_verified_at = NOW() WHERE email_verified_at IS NULL',
  'SELECT ''existing users already backfilled'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

CREATE TABLE IF NOT EXISTS email_verifications (
  id INT NOT NULL AUTO_INCREMENT,
  user_id INT NOT NULL,
  token_hash CHAR(64) NOT NULL,
  expires_at DATETIME NOT NULL,
  used_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_email_verifications_token (token_hash),
  KEY idx_email_verifications_user (user_id, used_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SELECT
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'email_verified_at') AS users_email_verified_at,
  (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'email_verifications') AS email_verifications_table;

-- ---------------------------------------------------------------------------------------------
-- >>> 20261201_update_plan_prices_149_299_649.sql
-- ---------------------------------------------------------------------------------------------
-- Decision 2026-12-01 (Mario, variant A): new monthly prices in EUR, EXCLUDING VAT (HR VAT 25% is added at checkout).
-- Starter 149, Pro 299, Corporate 649. Limits and trial days are unchanged. Safe to re-run.
-- File name sorts AFTER 20261106_update_plan_prices_trial14.sql on purpose (re-running the older file alone would reset to 79/179/399).
-- Existing company trials (trial_ends_at) are NOT changed; stripe_price_id is NOT touched: the Stripe Price objects must be created
-- with the same amounts (tax exclusive) before payments are enabled.

UPDATE subscription_plans SET price_cents = 14900 WHERE code = 'starter';
UPDATE subscription_plans SET price_cents = 29900 WHERE code = 'pro';
UPDATE subscription_plans SET price_cents = 64900 WHERE code = 'corporate';

SELECT id, code, name, price_cents, admin_limit, technician_limit, trial_days, stripe_price_id, is_active
FROM subscription_plans ORDER BY price_cents;

-- ---------------------------------------------------------------------------------------------
-- >>> 20261202_plan_elevator_limit.sql
-- ---------------------------------------------------------------------------------------------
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

-- ===== PROVJERA NAKON MIGRACIJA =====
SELECT code, price_cents, admin_limit, technician_limit, elevator_limit, trial_days FROM subscription_plans ORDER BY price_cents;
