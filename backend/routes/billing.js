const express = require('express');
const router = express.Router();
const db = require('../db');
const { logAudit } = require('../utils/auditLog');
const {
  ensureCompanySubscription,
  getSeatSummary,
  getAccessState,
} = require('../utils/subscriptions');
const { getElevatorUsage } = require('../utils/elevatorLimits');
const { getFeatureMap, FEATURE_MIN_PLAN, featuresOfPlan, isSelfServePlan } = require('../utils/planFeatures');
const stripeBilling = require('../utils/stripe-billing');
const { isBetaMode } = require('../utils/features');
const { isStripeConfigured, getStripeConfig } = stripeBilling;
// Called through the module object (not destructured) so tests can swap in a mocked Stripe client (no network, no secrets).
const getStripeClient = () => stripeBilling.getStripeClient();
const { buildCheckoutTrialParams, hasLiveStripeSubscription } = require('../utils/billingTrial');
const { requireVerifiedEmail } = require('../utils/emailVerification');

const buildUsage = (summary) => ({
  ...summary.usage,
  admin_limit: summary.admin_limit,
  technician_limit: summary.technician_limit,
  pending_invites: summary.pending_invites,
  pending_admin_invites: summary.pending_admin_invites,
  pending_technician_invites: summary.pending_technician_invites,
  admins_remaining: summary.admins_remaining,
  technicians_remaining: summary.technicians_remaining,
  can_add_admin: summary.can_add_admin,
  can_add_technician: summary.can_add_technician,
});

const isAdminForCompany = async (userId, companyId, globalRole) => {
  if (globalRole === 'superadmin') {
    return true;
  }

  const [[membership]] = await db.query(
    'SELECT role FROM user_companies WHERE user_id = ? AND company_id = ? LIMIT 1',
    [userId, companyId]
  );

  return membership?.role === 'admin';
};

// BETA_MODE: everything is free, nobody can start a paid plan (the Stripe code below stays untouched for the end of the beta).
const rejectInBeta = (req, res, next) => {
  if (!isBetaMode()) return next();
  return res.status(409).json({ error: 'Beta: everything is free', code: 'beta_free' });
};

router.get('/current', async (req, res) => {
  const userId = req.session?.user_id;
  const companyId = req.companyId;

  if (!userId) {
    return res.status(401).json({ error: 'Not authenticated', code: 'not_authenticated' });
  }

  if (!companyId) {
    return res.status(400).json({ error: 'Missing company context', code: 'missing_company_context' });
  }

  try {
    const summary = await getSeatSummary(companyId);
    const elevators = await getElevatorUsage(companyId);

    return res.json({
      company_id: companyId,
      beta: isBetaMode(), // free beta: UI shows "Beta" instead of trial/subscribe messages
      subscription: summary.subscription,
      usage: {
        ...buildUsage(summary),
        elevators_used: elevators.used,
        elevator_limit: elevators.limit,
        elevators_remaining: elevators.remaining,
        elevator_unlimited: elevators.unlimited,
        can_add_elevator: elevators.unlimited || elevators.remaining > 0,
      },
      access: getAccessState(summary.subscription),
      // plan feature flags of this company (all true during the trial); feature_min_plan = cheapest plan that has it
      features: getFeatureMap(summary.subscription),
      feature_min_plan: FEATURE_MIN_PLAN,
    });
  } catch (err) {
    console.error('Greška pri dohvaćanju pretplate:', err);
    return res.status(500).json({ error: 'Database error' });
  }
});

router.get('/plans', async (req, res) => {
  try {
    const baseCols = 'id, code, name, billing_interval, price_cents, seats_included, admin_limit, technician_limit, trial_days, stripe_price_id';
    const planSql = (cols) => `SELECT ${cols} FROM subscription_plans WHERE is_active = 1 ORDER BY price_cents ASC, id ASC`;
    let rows;
    try {
      [rows] = await db.query(planSql(`${baseCols}, elevator_limit`));
    } catch (err) {
      if (err.code !== 'ER_BAD_FIELD_ERROR') throw err; // migration 20261202_plan_elevator_limit.sql not applied yet
      [rows] = await db.query(planSql(baseCols));
      rows = rows.map((r) => ({ ...r, elevator_limit: null }));
    }

    // The Stripe price id itself is not sent; the UI only needs to know whether online checkout works for the plan.
    // Yearly price ids (column stripe_price_id_yearly, migration 20261211) live in a separate query: the column may not exist yet.
    let yearlyIds = new Map();
    try {
      const [yr] = await db.query('SELECT id, stripe_price_id_yearly FROM subscription_plans WHERE is_active = 1');
      yearlyIds = new Map(yr.map((r) => [r.id, r.stripe_price_id_yearly]));
    } catch (err) {
      if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
    }
    const stripeReady = isStripeConfigured();
    return res.json(rows.map(({ stripe_price_id: stripePriceId, ...plan }) => {
      const selfServe = isSelfServePlan(plan.code);
      return {
        ...plan,
        self_serve: selfServe, // false (enterprise) = "Contact us", price_cents is informational ("from")
        yearly_price_cents: selfServe && plan.price_cents !== null ? Number(plan.price_cents) * 10 : null, // yearly = 10 monthly instalments
        features: featuresOfPlan(plan.code),
        checkout_available: !isBetaMode() && selfServe && Boolean(stripePriceId) && stripeReady,
        checkout_yearly_available: !isBetaMode() && selfServe && Boolean(yearlyIds.get(plan.id)) && stripeReady,
      };
    }));
  } catch (err) {
    console.error('Greška pri dohvaćanju planova:', err);
    return res.status(500).json({ error: 'Database error' });
  }
});

router.post('/checkout-session', rejectInBeta, requireVerifiedEmail, async (req, res) => {
  const userId = req.session?.user_id;
  const companyId = req.companyId;
  const planCode = String(req.body?.plan_code || '').trim();
  const successPath = String(req.body?.success_path || '/dashboard/settings#billing').trim();
  const cancelPath = String(req.body?.cancel_path || '/dashboard/settings#billing').trim();
  const interval = req.body?.interval === 'year' ? 'year' : 'month'; // yearly = 10 monthly instalments (own Stripe price)

  if (!userId) {
    return res.status(401).json({ error: 'Not authenticated', code: 'not_authenticated' });
  }
  if (!companyId) {
    return res.status(400).json({ error: 'Missing company context', code: 'missing_company_context' });
  }
  if (!planCode) {
    return res.status(400).json({ error: 'Missing plan_code', code: 'missing_required_fields' });
  }

  try {
    const canManage = await isAdminForCompany(userId, companyId, req.session?.global_role);
    if (!canManage) {
      return res.status(403).json({ error: 'Forbidden', code: 'forbidden' });
    }

    if (!isStripeConfigured()) {
      return res.status(503).json({ error: 'Stripe billing is not configured', code: 'billing_unavailable' });
    }

    await ensureCompanySubscription(companyId);

    const [[plan]] = await db.query(
      `SELECT id, code, name, trial_days, stripe_price_id
       FROM subscription_plans
       WHERE code = ? AND is_active = 1
       LIMIT 1`,
      [planCode]
    );

    if (!plan) {
      return res.status(404).json({ error: 'Plan not found', code: 'plan_not_found' });
    }

    if (!isSelfServePlan(plan.code)) {
      return res.status(409).json({ error: 'This plan is by agreement; contact us', code: 'plan_contact_required' });
    }

    if (interval === 'year') {
      try {
        const [[yr]] = await db.query('SELECT stripe_price_id_yearly FROM subscription_plans WHERE id = ? LIMIT 1', [plan.id]);
        plan.stripe_price_id = yr?.stripe_price_id_yearly || null;
      } catch (err) {
        if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
        plan.stripe_price_id = null;
      }
    }

    if (!plan.stripe_price_id) {
      return res.status(400).json({ error: 'Selected plan is not configured for Stripe checkout', code: 'billing_plan_not_available' });
    }

    const [[companyRow]] = await db.query('SELECT name FROM companies WHERE id = ? LIMIT 1', [companyId]);
    const [[currentSubscription]] = await db.query(
      `SELECT status, trial_ends_at, stripe_customer_id, stripe_subscription_id
       FROM company_subscriptions
       WHERE company_id = ?
       LIMIT 1`,
      [companyId]
    );

    if (hasLiveStripeSubscription(currentSubscription)) {
      return res.status(409).json({
        error: 'This company already has a subscription; change it in the billing portal',
        code: 'already_subscribed',
      });
    }

    const [[userRow]] = await db.query('SELECT email FROM users WHERE id = ? LIMIT 1', [userId]);
    const userEmail = String(userRow?.email || '').trim() || undefined;

    const stripe = getStripeClient();
    let stripeCustomerId = currentSubscription?.stripe_customer_id || null;

    if (!stripeCustomerId) {
      const customer = await stripe.customers.create({
        email: userEmail,
        name: companyRow?.name || `Liftelo Company #${companyId}`,
        metadata: {
          company_id: String(companyId),
        },
      });
      stripeCustomerId = customer.id;

      await db.query(
        `UPDATE company_subscriptions
         SET stripe_customer_id = ?,
             updated_at = NOW()
         WHERE company_id = ?
         LIMIT 1`,
        [stripeCustomerId, companyId]
      );
    }

    const { appUrl } = getStripeConfig();
    const normalizePath = (value) => (value.startsWith('/') ? value : '/dashboard/settings#billing');
    const checkoutSession = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: stripeCustomerId,
      line_items: [{ price: plan.stripe_price_id, quantity: 1 }],
      // No fresh trial: running trial -> first charge at its end; expired -> charge now (utils/billingTrial.js)
      ...buildCheckoutTrialParams(currentSubscription),
      success_url: `${appUrl}${normalizePath(successPath)}`,
      cancel_url: `${appUrl}${normalizePath(cancelPath)}`,
      metadata: {
        company_id: String(companyId),
        plan_code: plan.code,
        interval,
      },
      client_reference_id: String(companyId),
      allow_promotion_codes: true,
    });

    await logAudit({
      userId,
      companyId,
      action: 'subscription_checkout_session_created',
      metadata: {
        plan_code: plan.code,
        stripe_checkout_session_id: checkoutSession.id,
        interval,
      },
    });

    return res.json({
      url: checkoutSession.url,
      id: checkoutSession.id,
    });
  } catch (err) {
    console.error('Greška pri kreiranju Stripe checkout sesije:', err);
    return res.status(500).json({ error: 'Database error' });
  }
});

router.post('/portal-session', async (req, res) => {
  const userId = req.session?.user_id;
  const companyId = req.companyId;
  const returnPath = String(req.body?.return_path || '/dashboard/settings#billing').trim();

  if (!userId) {
    return res.status(401).json({ error: 'Not authenticated', code: 'not_authenticated' });
  }
  if (!companyId) {
    return res.status(400).json({ error: 'Missing company context', code: 'missing_company_context' });
  }

  try {
    const canManage = await isAdminForCompany(userId, companyId, req.session?.global_role);
    if (!canManage) {
      return res.status(403).json({ error: 'Forbidden', code: 'forbidden' });
    }

    if (!isStripeConfigured()) {
      return res.status(503).json({ error: 'Stripe billing is not configured', code: 'billing_unavailable' });
    }

    await ensureCompanySubscription(companyId);

    const [[subscriptionRow]] = await db.query(
      `SELECT stripe_customer_id
       FROM company_subscriptions
       WHERE company_id = ?
       LIMIT 1`,
      [companyId]
    );

    if (!subscriptionRow?.stripe_customer_id) {
      return res.status(400).json({ error: 'Stripe customer does not exist for this company yet', code: 'billing_no_customer' });
    }

    const stripe = getStripeClient();
    const { appUrl } = getStripeConfig();
    const portalSession = await stripe.billingPortal.sessions.create({
      customer: subscriptionRow.stripe_customer_id,
      return_url: `${appUrl}${returnPath.startsWith('/') ? returnPath : '/dashboard/settings#billing'}`,
    });

    return res.json({
      url: portalSession.url,
    });
  } catch (err) {
    console.error('Greška pri kreiranju Stripe portal sesije:', err);
    return res.status(500).json({ error: 'Database error' });
  }
});

router.post('/activate-plan', rejectInBeta, requireVerifiedEmail, async (req, res) => {
  const userId = req.session?.user_id;
  const companyId = req.companyId;
  const planCode = String(req.body?.plan_code || '').trim();

  if (!userId) {
    return res.status(401).json({ error: 'Not authenticated', code: 'not_authenticated' });
  }
  if (!companyId) {
    return res.status(400).json({ error: 'Missing company context', code: 'missing_company_context' });
  }
  if (!planCode) {
    return res.status(400).json({ error: 'Missing plan_code', code: 'missing_required_fields' });
  }

  try {
    const canManage = await isAdminForCompany(userId, companyId, req.session?.global_role);
    if (!canManage) {
      return res.status(403).json({ error: 'Forbidden', code: 'forbidden' });
    }

    const [[plan]] = await db.query(
      `SELECT id, code, trial_days, price_cents, stripe_price_id
       FROM subscription_plans
       WHERE code = ? AND is_active = 1
       LIMIT 1`,
      [planCode]
    );

    if (!plan) {
      return res.status(404).json({ error: 'Plan not found', code: 'plan_not_found' });
    }

    if (!isSelfServePlan(plan.code) && req.session?.global_role !== 'superadmin') {
      return res.status(409).json({ error: 'This plan is by agreement; contact us', code: 'plan_contact_required' });
    }

    if (plan.stripe_price_id && isStripeConfigured()) {
      return res.status(409).json({
        error: 'Plan requires Stripe checkout session',
        code: 'stripe_checkout_required',
      });
    }

    // Free activation only for free plans (price_cents = 0) or by a superadmin; a paid plan without a Stripe price
    // (or with Stripe not configured) must never be activated for free by a company admin.
    const isSuperadmin = req.session?.global_role === 'superadmin';
    const isFreePlan = plan.price_cents !== null && plan.price_cents !== undefined && Number(plan.price_cents) === 0;
    if (!isFreePlan && !isSuperadmin) {
      return res.status(409).json({
        error: 'This plan has to be paid for; online payment is not available for it yet',
        code: 'payment_required',
      });
    }

    await ensureCompanySubscription(companyId);

    await db.query(
      `UPDATE company_subscriptions
       SET plan_id = ?,
           status = 'active',
           cancel_at_period_end = 0,
           current_period_start = NOW(),
           current_period_end = DATE_ADD(NOW(), INTERVAL 1 MONTH),
           trial_ends_at = CASE
             WHEN ? IN ('start', 'starter') THEN DATE_ADD(NOW(), INTERVAL ? DAY)
             ELSE trial_ends_at
           END,
           updated_at = NOW()
       WHERE company_id = ?
       LIMIT 1`,
      [plan.id, plan.code, Number(plan.trial_days || 14), companyId]
    );

    await logAudit({
      userId,
      companyId,
      action: 'subscription_activate_plan',
      metadata: { plan_code: plan.code, ...(isSuperadmin ? { by_superadmin: true } : {}) },
    });

    const summary = await getSeatSummary(companyId);
    return res.json({
      company_id: companyId,
      subscription: summary.subscription,
      usage: buildUsage(summary),
      access: getAccessState(summary.subscription),
    });
  } catch (err) {
    console.error('Greška pri aktivaciji plana:', err);
    return res.status(500).json({ error: 'Database error' });
  }
});

router.post('/cancel', async (req, res) => {
  const userId = req.session?.user_id;
  const companyId = req.companyId;

  if (!userId) {
    return res.status(401).json({ error: 'Not authenticated', code: 'not_authenticated' });
  }
  if (!companyId) {
    return res.status(400).json({ error: 'Missing company context', code: 'missing_company_context' });
  }

  try {
    const canManage = await isAdminForCompany(userId, companyId, req.session?.global_role);
    if (!canManage) {
      return res.status(403).json({ error: 'Forbidden', code: 'forbidden' });
    }

    await ensureCompanySubscription(companyId);

    if (isStripeConfigured()) {
      const [[subscriptionRow]] = await db.query(
        `SELECT stripe_subscription_id
         FROM company_subscriptions
         WHERE company_id = ?
         LIMIT 1`,
        [companyId]
      );

      if (subscriptionRow?.stripe_subscription_id) {
        const stripe = getStripeClient();
        await stripe.subscriptions.update(subscriptionRow.stripe_subscription_id, {
          cancel_at_period_end: true,
        });
      }
    }

    await db.query(
      `UPDATE company_subscriptions
       SET cancel_at_period_end = 1,
           updated_at = NOW()
       WHERE company_id = ?
       LIMIT 1`,
      [companyId]
    );

    await logAudit({
      userId,
      companyId,
      action: 'subscription_cancel_at_period_end',
      metadata: {},
    });

    const summary = await getSeatSummary(companyId);
    return res.json({
      company_id: companyId,
      subscription: summary.subscription,
      usage: buildUsage(summary),
      access: getAccessState(summary.subscription),
    });
  } catch (err) {
    console.error('Greška pri otkazivanju pretplate:', err);
    return res.status(500).json({ error: 'Database error' });
  }
});

router.post('/resume', async (req, res) => {
  const userId = req.session?.user_id;
  const companyId = req.companyId;

  if (!userId) {
    return res.status(401).json({ error: 'Not authenticated', code: 'not_authenticated' });
  }
  if (!companyId) {
    return res.status(400).json({ error: 'Missing company context', code: 'missing_company_context' });
  }

  try {
    const canManage = await isAdminForCompany(userId, companyId, req.session?.global_role);
    if (!canManage) {
      return res.status(403).json({ error: 'Forbidden', code: 'forbidden' });
    }

    await ensureCompanySubscription(companyId);

    if (isStripeConfigured()) {
      const [[subscriptionRow]] = await db.query(
        `SELECT stripe_subscription_id
         FROM company_subscriptions
         WHERE company_id = ?
         LIMIT 1`,
        [companyId]
      );

      if (subscriptionRow?.stripe_subscription_id) {
        const stripe = getStripeClient();
        await stripe.subscriptions.update(subscriptionRow.stripe_subscription_id, {
          cancel_at_period_end: false,
        });
      }
    }

    await db.query(
      `UPDATE company_subscriptions
       SET cancel_at_period_end = 0,
           updated_at = NOW()
       WHERE company_id = ?
       LIMIT 1`,
      [companyId]
    );

    await logAudit({
      userId,
      companyId,
      action: 'subscription_resume',
      metadata: {},
    });

    const summary = await getSeatSummary(companyId);
    return res.json({
      company_id: companyId,
      subscription: summary.subscription,
      usage: buildUsage(summary),
      access: getAccessState(summary.subscription),
    });
  } catch (err) {
    console.error('Greška pri nastavku pretplate:', err);
    return res.status(500).json({ error: 'Database error' });
  }
});

module.exports = router;
