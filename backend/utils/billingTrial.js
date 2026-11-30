// Trial rules for Stripe Checkout (money-related; PROPOSED default, recorded in docs/decisions.md "Mario to confirm").
// A checkout must never hand out a fresh trial to a company that already has / had one:
//   - trial still running  -> the card is collected now and the FIRST CHARGE happens when the existing trial ends
//                            (Stripe `subscription_data.trial_end` = existing `trial_ends_at`)
//   - trial expired / any other state (active without Stripe, canceled, suspended ...) -> NO trial, charged immediately
// Stripe requires a Checkout `trial_end` at least 48 hours in the future, so when less than 48 h are left the trial end is moved to
// now + 48 h (+10 min margin): the customer gets at most ~2 extra days, never an early charge.
const MIN_TRIAL_END_MS = 48 * 60 * 60 * 1000 + 10 * 60 * 1000;

// subscription: row of company_subscriptions ({ status, trial_ends_at }). -> { subscription_data? } to spread into the session params.
const buildCheckoutTrialParams = (subscription, nowMs = Date.now()) => {
  if (!subscription || subscription.status !== 'trial' || !subscription.trial_ends_at) return {};
  const endsMs = new Date(subscription.trial_ends_at).getTime();
  if (!Number.isFinite(endsMs) || endsMs <= nowMs) return {};
  const trialEndMs = Math.max(endsMs, nowMs + MIN_TRIAL_END_MS);
  return { subscription_data: { trial_end: Math.ceil(trialEndMs / 1000) } };
};

// A company that already has a live Stripe subscription must change/cancel it in the customer portal, not start a second one.
const hasLiveStripeSubscription = (subscription) =>
  Boolean(subscription?.stripe_subscription_id) && ['trial', 'active', 'past_due'].includes(subscription.status);

module.exports = { MIN_TRIAL_END_MS, buildCheckoutTrialParams, hasLiveStripeSubscription };
