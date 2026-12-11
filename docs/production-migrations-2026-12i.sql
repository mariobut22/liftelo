-- ==============================================================================================
-- Liftelo: produkcijske migracije za izdanje 2026-12i (NOVI CJENIK: Start 39 / Standard 89 / Premium 179 / Enterprise od 299 EUR), develop -> main.
-- Nadograduje pakete 2026-12 ... 2026-12h (pokreni ih PRIJE ovog, redom; treba stupce admin_limit / technician_limit / elevator_limit, a ako ih nema, ovaj ih paket sam doda). Sadrži SAMO 20261211_new_pricing_plans.sql.
-- Ubacuje 4 nova plana (start, standard, premium, enterprise), premješta postojeće pretplate (starter -> start, pro -> standard, corporate -> enterprise),
-- stare planove starter/pro/corporate samo označi neaktivnima (redovi se NE brišu) i dodaje stupac subscription_plans.stripe_price_id_yearly (godišnja Stripe cijena, prazno dok Mario ne upiše).
-- Ne dira stripe_price_id, nikakve podatke firmi ni override-e limita. Sigurno za ponovno pokretanje (drugi put ne mijenja ništa osim što ponovno postavi definiciju planova).
-- Pokreće se workflowom "Production migrate" (sql = release_2026_12i; backup je automatski) ili ručno nakon backupa baze.
-- VAŽNO: migraciju pokreni PRIJE merge-a develop -> main, a PR mergeaj odmah nakon nje. Stara verzija koda (main) nakon migracije radi, ali bez zaključavanja funkcija po paketu,
-- a nove firme (signup) bi dobile neaktivni plan 'starter' do deploya nove verzije. Nova verzija koda radi i prije migracije (stari kodovi planova se mapiraju).
-- ==============================================================================================

-- ---------------------------------------------------------------------------------------------
-- >>> 20261211_new_pricing_plans.sql
-- ---------------------------------------------------------------------------------------------
-- Decision 2026-12-09 (Mario), implemented 2026-12-11: NEW PRICE LIST (EUR / month, EXCLUDING VAT; docs/business/pricing.md "KONACNI cjenik").
--   start      39 EUR   up to 100 elevators
--   standard   89 EUR   up to 250 elevators
--   premium   179 EUR   up to 600 elevators
--   enterprise 299 EUR  unlimited (BY AGREEMENT: price is informational "from 299", no self-serve checkout)
-- Unlimited admins / technicians / viewers in every plan (admin_limit = technician_limit = NULL), 14 days trial, yearly = 10 monthly instalments.
-- Features per plan are NOT in the database: they are decided in code by plan code (backend/utils/planFeatures.js).
--
-- What this does (safe to re-run):
--  0. makes sure the columns it needs exist (subscription_plans.admin_limit / technician_limit / elevator_limit from the older migrations,
--     and adds subscription_plans.stripe_price_id_yearly = Stripe price of the YEARLY payment, NULL until Mario creates it);
--  1. inserts the 4 new plans if missing, then (re)sets name / price / limits / trial / active. stripe_price_id and stripe_price_id_yearly are NEVER touched;
--  2. moves EXISTING subscriptions: starter -> start, pro -> standard, corporate -> enterprise (company_subscriptions.plan_id; status, trial_ends_at,
--     period and the company overrides admin_limit_override / technician_limit_override / elevator_limit_override stay as they are);
--  3. marks the OLD plans starter / pro / corporate is_active = 0 (rows are NOT deleted: audit/billing history keeps pointing at them).
-- Existing data is never deleted; a company moved to a lower feature set keeps its data, the feature is only locked (code, not data).
-- Collision protection: plan codes are UNIQUE, the inserts are guarded by NOT EXISTS, subscriptions are moved only while they still point at an OLD plan,
-- and a company never ends without a subscription (nothing is deleted). Run AFTER 20261202_plan_elevator_limit.sql (production: bundle 2026-12 or later).

-- 0a. admin_limit
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'subscription_plans' AND COLUMN_NAME = 'admin_limit');
SET @sql := IF(@c = 0, 'ALTER TABLE subscription_plans ADD COLUMN admin_limit INT NULL', 'SELECT ''subscription_plans.admin_limit already exists'' AS info');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 0b. technician_limit
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'subscription_plans' AND COLUMN_NAME = 'technician_limit');
SET @sql := IF(@c = 0, 'ALTER TABLE subscription_plans ADD COLUMN technician_limit INT NULL', 'SELECT ''subscription_plans.technician_limit already exists'' AS info');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 0c. elevator_limit
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'subscription_plans' AND COLUMN_NAME = 'elevator_limit');
SET @sql := IF(@c = 0, 'ALTER TABLE subscription_plans ADD COLUMN elevator_limit INT NULL', 'SELECT ''subscription_plans.elevator_limit already exists'' AS info');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 0d. stripe_price_id (exists since the foundation/Stripe migration; guarded anyway)
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'subscription_plans' AND COLUMN_NAME = 'stripe_price_id');
SET @sql := IF(@c = 0, 'ALTER TABLE subscription_plans ADD COLUMN stripe_price_id VARCHAR(255) NULL', 'SELECT ''subscription_plans.stripe_price_id already exists'' AS info');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 0e. stripe_price_id_yearly (new)
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'subscription_plans' AND COLUMN_NAME = 'stripe_price_id_yearly');
SET @sql := IF(@c = 0, 'ALTER TABLE subscription_plans ADD COLUMN stripe_price_id_yearly VARCHAR(255) NULL', 'SELECT ''subscription_plans.stripe_price_id_yearly already exists'' AS info');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 1. the 4 new plans (insert only when the code is missing)
INSERT INTO subscription_plans (code, name, billing_interval, price_cents, seats_included, trial_days, is_active)
SELECT 'start', 'Start', 'monthly', 3900, 1, 14, 1 FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM subscription_plans WHERE code = 'start');
INSERT INTO subscription_plans (code, name, billing_interval, price_cents, seats_included, trial_days, is_active)
SELECT 'standard', 'Standard', 'monthly', 8900, 1, 14, 1 FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM subscription_plans WHERE code = 'standard');
INSERT INTO subscription_plans (code, name, billing_interval, price_cents, seats_included, trial_days, is_active)
SELECT 'premium', 'Premium', 'monthly', 17900, 1, 14, 1 FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM subscription_plans WHERE code = 'premium');
INSERT INTO subscription_plans (code, name, billing_interval, price_cents, seats_included, trial_days, is_active)
SELECT 'enterprise', 'Enterprise', 'monthly', 29900, 1, 14, 1 FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM subscription_plans WHERE code = 'enterprise');

-- (re)set the definition; stripe_price_id / stripe_price_id_yearly stay untouched
UPDATE subscription_plans SET name = 'Start',      billing_interval = 'monthly', price_cents = 3900,  trial_days = 14, is_active = 1, admin_limit = NULL, technician_limit = NULL, elevator_limit = 100  WHERE code = 'start';
UPDATE subscription_plans SET name = 'Standard',   billing_interval = 'monthly', price_cents = 8900,  trial_days = 14, is_active = 1, admin_limit = NULL, technician_limit = NULL, elevator_limit = 250  WHERE code = 'standard';
UPDATE subscription_plans SET name = 'Premium',    billing_interval = 'monthly', price_cents = 17900, trial_days = 14, is_active = 1, admin_limit = NULL, technician_limit = NULL, elevator_limit = 600  WHERE code = 'premium';
UPDATE subscription_plans SET name = 'Enterprise', billing_interval = 'monthly', price_cents = 29900, trial_days = 14, is_active = 1, admin_limit = NULL, technician_limit = NULL, elevator_limit = NULL WHERE code = 'enterprise';

-- 2. move existing subscriptions (only those still on an old plan; re-running moves nothing)
UPDATE company_subscriptions cs
INNER JOIN subscription_plans oldp ON oldp.id = cs.plan_id AND oldp.code = 'starter'
INNER JOIN subscription_plans newp ON newp.code = 'start'
SET cs.plan_id = newp.id;
UPDATE company_subscriptions cs
INNER JOIN subscription_plans oldp ON oldp.id = cs.plan_id AND oldp.code = 'pro'
INNER JOIN subscription_plans newp ON newp.code = 'standard'
SET cs.plan_id = newp.id;
UPDATE company_subscriptions cs
INNER JOIN subscription_plans oldp ON oldp.id = cs.plan_id AND oldp.code = 'corporate'
INNER JOIN subscription_plans newp ON newp.code = 'enterprise'
SET cs.plan_id = newp.id;

-- 3. old plans are retired (kept as rows)
UPDATE subscription_plans SET is_active = 0 WHERE code IN ('starter', 'pro', 'corporate');

SELECT code, name, price_cents, admin_limit, technician_limit, elevator_limit, trial_days, is_active
FROM subscription_plans ORDER BY is_active DESC, price_cents;
SELECT sp.code AS plan_code, cs.status, COUNT(*) AS companies
FROM company_subscriptions cs INNER JOIN subscription_plans sp ON sp.id = cs.plan_id
GROUP BY sp.code, cs.status ORDER BY sp.code, cs.status;
