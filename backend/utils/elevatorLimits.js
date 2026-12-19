'use strict';
/*
 * Elevator limit per subscription plan (since 2026-12-11: start 100, standard 250, premium 600, enterprise unlimited; earlier starter 50, pro 200, corporate unlimited).
 *   effective limit = company_subscriptions.elevator_limit_override ?? subscription_plans.elevator_limit; NULL = unlimited.
 * Only live units count (elevators and escalators; they are hard-deleted, so every row of the company is live). Grandfathering: a company that is
 * already over its limit keeps its elevators, it simply cannot add more (remaining = 0). Nothing is ever deleted or locked here.
 * Every path that creates elevators (POST /api/locations/:id/elevators, import apply) must call assertCanAddElevators() INSIDE
 * its transaction. It locks the company row (FOR UPDATE; the import already used the same lock), so parallel adds are serialised.
 * Until migration 20261202_plan_elevator_limit.sql is applied the columns are missing: the helper then treats the limit as unlimited.
 */
const db = require('../db');
const { ensureCompanySubscription } = require('./subscriptions');
const { isBetaMode, BETA_MIN_ELEVATOR_LIMIT } = require('./features');

const toLimit = (v) => (v === null || v === undefined ? null : Number(v));

class ElevatorLimitError extends Error {
  constructor({ limit, used, requested, plan_name: planName }) {
    super(`Elevator limit reached (${used}/${limit}${planName ? ` on plan ${planName}` : ''}). Upgrade your plan to add more elevators.`);
    this.name = 'ElevatorLimitError';
    this.status = 409; // 402 is reserved for subscription_locked; same family as role_limit_reached
    this.code = 'elevator_limit_reached';
    this.details = { limit, used, requested, remaining: Math.max(0, limit - used) };
  }

  toBody() {
    return { error: this.message, code: this.code, ...this.details };
  }
}

// { limit: number|null, override: boolean, plan_name } read through `conn` (pool by default).
const readLimit = async (companyId, conn = db) => {
  try {
    const [[row]] = await conn.query(
      `SELECT cs.elevator_limit_override AS override_limit, sp.elevator_limit AS plan_limit, sp.name AS plan_name
       FROM company_subscriptions cs
       INNER JOIN subscription_plans sp ON sp.id = cs.plan_id
       WHERE cs.company_id = ? LIMIT 1`,
      [companyId]
    );
    if (!row) return { limit: null, override: false, plan_name: null };
    const hasOverride = row.override_limit !== null && row.override_limit !== undefined;
    let limit = toLimit(hasOverride ? row.override_limit : row.plan_limit);
    // BETA_MODE: at least the Premium limit (an override wins; unlimited stays unlimited)
    if (isBetaMode() && !hasOverride && limit !== null) limit = Math.max(limit, BETA_MIN_ELEVATOR_LIMIT);
    return { limit, plan_limit: toLimit(row.plan_limit), override: hasOverride, plan_name: row.plan_name };
  } catch (err) {
    if (err.code === 'ER_BAD_FIELD_ERROR') return { limit: null, override: false, plan_name: null }; // migration not applied yet
    throw err;
  }
};

// DEFAULT (pending Mario's pricing decision, docs/decisions.md 2026-12-06): escalators are rows of `elevators` too and COUNT TOWARD the same
// unit limit as elevators. To count only elevators, add ` AND unit_type = 'elevator'` here (and guard it with hasUnitTypeColumn()): this
// is the ONLY place (getElevatorUsage and assertCanAddElevators both go through it).
const countElevators = async (companyId, conn = db) => {
  const [[row]] = await conn.query('SELECT COUNT(*) AS cnt FROM elevators WHERE company_id = ?', [companyId]);
  return Number(row?.cnt || 0);
};

// -> { used, limit (effective), plan_limit (plan only), remaining, unlimited, override, plan_name }; remaining is null when unlimited
const getElevatorUsage = async (companyId, conn = db) => {
  if (conn === db) await ensureCompanySubscription(companyId);
  const { limit, plan_limit: planLimit, override, plan_name: planName } = await readLimit(companyId, conn);
  const used = await countElevators(companyId, conn);
  const unlimited = limit === null;
  return { used, limit, plan_limit: planLimit ?? null, remaining: unlimited ? null : Math.max(0, limit - used), unlimited, override, plan_name: planName };
};

/**
 * Call inside a transaction on `conn` (from db.getConnection()). Locks the company row, then checks `count` more elevators fit.
 * Throws ElevatorLimitError (409 `elevator_limit_reached`, details {limit, used, requested, remaining}). Returns the usage on success.
 */
const assertCanAddElevators = async (conn, companyId, count = 1) => {
  const requested = Math.max(0, Number(count) || 0);
  await conn.query('SELECT id FROM companies WHERE id = ? FOR UPDATE', [companyId]);
  const usage = await getElevatorUsage(companyId, conn);
  if (requested > 0 && !usage.unlimited && usage.used + requested > usage.limit) {
    throw new ElevatorLimitError({ limit: usage.limit, used: usage.used, requested, plan_name: usage.plan_name });
  }
  return usage;
};

/**
 * Import preview helper: marks rows whose elevator does not fit with an error message `elevator_limit_exceeded`
 * (row status is not changed; apply is rejected as a whole). Returns the summary block for the response.
 * Rows are taken in file order; only rows that would be imported (status ok, or warning) use capacity.
 */
const annotateImportReport = (report, usage) => {
  const count = (includeWarnings) => report.filter((e) => e._elevator
    && (e.status === 'ok' || (includeWarnings && e.status === 'warning'))).length;
  let seen = 0;
  let rowsOver = 0;
  for (const e of report) {
    if (!e._elevator || (e.status !== 'ok' && e.status !== 'warning')) continue;
    seen += 1;
    if (!usage.unlimited && seen > usage.remaining) {
      rowsOver += 1;
      e.messages.push({ code: 'elevator_limit_exceeded', level: 'error', params: { limit: usage.limit } });
    }
  }
  const over = (n) => (usage.unlimited ? 0 : Math.max(0, n - usage.remaining));
  return {
    limit: usage.limit,
    used: usage.used,
    remaining: usage.remaining,
    unlimited: usage.unlimited,
    rows_over_limit: rowsOver,
    over_by: over(count(false)),
    over_by_with_warnings: over(count(true)),
  };
};

module.exports = { ElevatorLimitError, getElevatorUsage, assertCanAddElevators, annotateImportReport, readLimit, countElevators };
