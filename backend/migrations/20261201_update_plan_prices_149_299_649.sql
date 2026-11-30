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
