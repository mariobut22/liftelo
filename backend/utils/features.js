// Feature flags.
// MULTI_COMPANY_ENABLED=true re-enables several companies ("sub-companies") per user account:
// the company switcher, creating additional companies and switching between them.
// Default (unset / anything else) = disabled. Existing data is never touched.
const isMultiCompanyEnabled = () => String(process.env.MULTI_COMPANY_ENABLED || '').toLowerCase() === 'true';

// BETA_MODE (since 2026-12-19): Liftelo is a free beta, nobody is charged or locked out for billing reasons (docs/infrastructure.md "BETA nacin rada").
// DEFAULT = ON when the variable is unset; only 'false' or '0' turns it off. Read on every call (like LEGAL_ACCEPTANCE_ENABLED), so tests can flip it.
const isBetaMode = () => {
  const value = String(process.env.BETA_MODE ?? '').trim().toLowerCase();
  return !(value === 'false' || value === '0');
};

// In beta every company gets at least the Premium elevator limit (a plan limit below it is raised; unlimited stays unlimited; a superadmin override wins).
const BETA_MIN_ELEVATOR_LIMIT = 600;

module.exports = { isMultiCompanyEnabled, isBetaMode, BETA_MIN_ELEVATOR_LIMIT };
