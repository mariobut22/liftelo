'use strict';
/*
 * Features per subscription plan (pricing decision 2026-12-09, implemented 2026-12-11; docs/business/pricing.md).
 * The flags live in CODE (by plan code), not in the database: a new feature or a re-split between plans is a code change, no migration.
 *
 *   start      core only (RMS, interventions, work orders, findings, signatures, PDF, offline/PWA, import, RMS deadlines/overview, search, assignments)
 *   standard   + logbook (service logbook: elevator_records + logbook page/PDF), warranties, recurring_orders (recurring work orders + calendar), push
 *   premium    + share_link (public page for the building manager)
 *   enterprise = premium (extra items are agreed per customer, no code)
 *
 * Rules:
 *   - status 'trial' = ALL features (the company tries everything, but keeps the elevator limit of its plan);
 *   - locked feature = API 403 { code: 'feature_not_in_plan', feature, required_plan }; data is NEVER deleted on a downgrade;
 *   - data export (companyExport) and revoking a share link stay available;
 *   - legacy codes (starter/pro/corporate, inactive after migration 20261211_new_pricing_plans.sql) map to start/standard/enterprise,
 *     so the app also works in the window between deploy and migration; an unknown plan code gets ALL features (never lock by accident).
 */
const { ensureCompanySubscription } = require('./subscriptions');
const { isBetaMode } = require('./features');

const FEATURES = ['logbook', 'warranties', 'recurring_orders', 'push', 'share_link'];

// Cheapest plan that includes the feature (shown to the user as "Available from <plan>").
const FEATURE_MIN_PLAN = {
  logbook: 'standard',
  warranties: 'standard',
  recurring_orders: 'standard',
  push: 'standard',
  share_link: 'premium'
};

const PLAN_RANK = { start: 1, standard: 2, premium: 3, enterprise: 4 };
const LEGACY_PLAN = { starter: 'start', pro: 'standard', corporate: 'enterprise' };

const canonicalPlanCode = (code) => {
  const c = String(code || '').toLowerCase();
  return LEGACY_PLAN[c] || c;
};

const planIncludes = (planCode, feature) => {
  const code = canonicalPlanCode(planCode);
  const need = PLAN_RANK[FEATURE_MIN_PLAN[feature]];
  if (!need) return false; // unknown feature name: closed
  const rank = PLAN_RANK[code];
  if (!rank) return true; // unknown plan code: do not lock by accident
  return rank >= need;
};

// -> { logbook: bool, ... } for a normalized subscription (utils/subscriptions.js)
const getFeatureMap = (subscription) => {
  const out = {};
  const trial = subscription?.status === 'trial';
  const beta = isBetaMode(); // BETA_MODE: every feature for every company (as Premium)
  for (const f of FEATURES) out[f] = beta || !subscription || trial || planIncludes(subscription?.plan?.code, f);
  return out;
};

const hasFeature = (subscription, feature) => getFeatureMap(subscription)[feature] === true;

const companyHasFeature = async (companyId, feature) => {
  const subscription = await ensureCompanySubscription(companyId);
  return hasFeature(subscription, feature);
};

// Enterprise is by agreement (price "from 299 EUR"): never bought online (checkout / activate-plan answer 409 plan_contact_required).
const isSelfServePlan = (planCode) => canonicalPlanCode(planCode) !== 'enterprise';

// feature keys included in a plan (for plan cards in the UI / superadmin)
const featuresOfPlan = (planCode) => FEATURES.filter((f) => planIncludes(planCode, f));

const notInPlanBody = (feature, subscription) => ({
  error: `Feature "${feature}" is not included in the current plan`,
  code: 'feature_not_in_plan',
  feature,
  required_plan: FEATURE_MIN_PLAN[feature] || null,
  plan: subscription?.plan?.code || null
});

// Express middleware; mount AFTER requireCompanyContext. Superadmin sessions are checked like everyone (they see the company's view).
const requireFeature = (feature, { except } = {}) => async (req, res, next) => {
  if (!req.companyId) return next(); // requireCompanyContext answers 401 itself
  if (typeof except === 'function' && except(req)) return next();
  try {
    const subscription = await ensureCompanySubscription(req.companyId);
    if (hasFeature(subscription, feature)) return next();
    return res.status(403).json(notInPlanBody(feature, subscription));
  } catch (err) {
    console.error('Plan feature check failed:', err);
    return res.status(500).json({ error: 'Database error' });
  }
};

module.exports = {
  FEATURES, FEATURE_MIN_PLAN, PLAN_RANK, canonicalPlanCode, planIncludes, getFeatureMap, hasFeature, companyHasFeature, requireFeature, notInPlanBody,
  isSelfServePlan, featuresOfPlan
};
