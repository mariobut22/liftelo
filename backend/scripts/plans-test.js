#!/usr/bin/env node
/*
 * New price list (start / standard / premium / enterprise) against a THROWAWAY MySQL/MariaDB. Runs the REAL backend (index.js).
 * Same setup/refusal rules as location-type-test.js (database "tt" / "*_test" on localhost, FRESH database with ALL migrations
 * EXCEPT 20261211_new_pricing_plans.sql - this test applies it itself, twice, in the middle):
 *
 *   TENANT_TEST_DB_HOST=127.0.0.1 TENANT_TEST_DB_PORT=<port> TENANT_TEST_DB_USER=root TENANT_TEST_DB_NAME=tt \
 *   TENANT_TEST_PORT=3791 node backend/scripts/plans-test.js
 *
 * Proves: 1) BEFORE the migration the legacy codes still work (starter = Start features, pro = Standard, corporate = Enterprise);
 * 2) the migration: 4 new plans (prices 3900/8900/17900/29900, limits 100/250/600/NULL, users unlimited), old plans inactive but kept,
 * existing subscriptions moved (starter->start, pro->standard, corporate->enterprise) with status / trial / overrides untouched,
 * stripe_price_id never touched, re-run changes nothing; 3) feature gating by plan in the API (403 feature_not_in_plan + feature):
 * logbook, warranties, recurring orders + calendar, push, share link (also the PUBLIC page goes dark, revoke keeps working), search
 * leaves out locked data; 4) trial = ALL features but the elevator limit of the plan; 5) data is kept on a downgrade and comes back
 * on an upgrade; 6) elevator limit per plan (100 / 250 / 600 / unlimited) and rejection above it; 7) admin / technician limits NULL;
 * 8) Enterprise: no self-serve checkout / activation; yearly price = 10 monthly instalments (own Stripe price, mocked Stripe);
 * 9) signup -> trial on `start` with all features.
 */
'use strict';

process.env.BETA_MODE = process.env.BETA_MODE || 'false'; // these tests assert the regular billing rules (trial expiry, locking, plan gating); beta-mode-test.js covers BETA_MODE=true

const fs = require('fs');
const os = require('os');
const path = require('path');

const cfg = {
  host: process.env.TENANT_TEST_DB_HOST || '127.0.0.1',
  port: process.env.TENANT_TEST_DB_PORT || '3306',
  user: process.env.TENANT_TEST_DB_USER || 'root',
  password: process.env.TENANT_TEST_DB_PASSWORD || '',
  name: process.env.TENANT_TEST_DB_NAME || ''
};
if (!['127.0.0.1', 'localhost'].includes(cfg.host) || !/^(tt|.*_test|.*_tmp|tenant.*)$/i.test(cfg.name) || process.env.NODE_ENV === 'production') {
  console.error('Refusing to run: needs TENANT_TEST_DB_NAME like "tt" / "*_test" on localhost (never a real database).');
  process.exit(2);
}

process.chdir(os.tmpdir());
const PORT = Number(process.env.TENANT_TEST_PORT || 3791);
const BACKEND = path.join(__dirname, '..');
const webpush = require(path.join(BACKEND, 'node_modules', 'web-push'));
const vapid = webpush.generateVAPIDKeys();
Object.assign(process.env, {
  DB_HOST: cfg.host, DB_PORT: cfg.port, DB_USER: cfg.user, DB_PASSWORD: cfg.password, DB_NAME: cfg.name,
  SESSION_SECRET: 'plans-test-secret', PORT: String(PORT), NODE_ENV: 'test', EMAIL_WORKER_ENABLED: 'false', MULTI_COMPANY_ENABLED: 'false',
  VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: 'mailto:test@example.test',
  STRIPE_SECRET_KEY: 'sk_test_mock_only', APP_URL: 'https://staging.example.test'
});

const bcrypt = require(path.join(BACKEND, 'node_modules', 'bcrypt'));
const mysql = require(path.join(BACKEND, 'node_modules', 'mysql2', 'promise'));
const db = require(path.join(BACKEND, 'db'));

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) { passed++; console.log(`  ok    ${name}`); } else { failed++; console.log(`  FAIL  ${name} ${detail}`); }
};
const BASE = `http://127.0.0.1:${PORT}`;

async function request(method, url, { cookie, json } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  let body;
  if (json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
  const res = await fetch(BASE + url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(60000) });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed };
}
async function login(email, password) {
  const res = await fetch(`${BASE}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  if (res.status !== 200) throw new Error(`login ${email} -> ${res.status}`);
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')];
  return raw.map((c) => c.split(';')[0]).join('; ');
}

async function applyMigrationFile(file = '20261211_new_pricing_plans.sql') {
  const sql = fs.readFileSync(path.join(BACKEND, 'migrations', file), 'utf8');
  const conn = await mysql.createConnection({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, database: cfg.name, multipleStatements: true });
  try { await conn.query(sql); } finally { await conn.end(); }
}

async function main() {
  const tag = Date.now().toString(36);
  const pw = 'Test-pass-123';
  const hash = await bcrypt.hash(pw, 4);
  const q = async (sql, params = []) => (await db.query(sql, params))[0];
  if ((await q("SELECT COUNT(*) AS c FROM subscription_plans WHERE code = 'start'"))[0].c !== 0) {
    console.error('The database must NOT have the 20261211 plans yet (fresh database without that migration).'); process.exit(2);
  }
  // wipe fixture data of the dump (companies/users stay: only subscriptions/locations matter here)
  const mk = async (label, planCode, { status = 'active', trialDays = null } = {}) => {
    const company = (await q('INSERT INTO companies (name, default_language) VALUES (?, ?)', [`${label} ${tag}`, 'hr'])).insertId;
    const email = `${label}-${tag}@pl.test`;
    const u = await q(
      `INSERT INTO users (username, password, password_hash, role, full_name, company_id, email, is_active, is_verified, global_role)
       VALUES (?, ?, ?, 'admin', ?, ?, ?, 1, 1, 'user')`, [`${label}-${tag}`, hash, hash, label, company, email]);
    await q("INSERT INTO user_companies (user_id, company_id, role) VALUES (?, ?, 'admin')", [u.insertId, company]);
    await q(
      `INSERT INTO company_subscriptions (company_id, plan_id, status, trial_started_at, trial_ends_at, current_period_start, current_period_end)
       SELECT ?, id, ?, NOW(), ${trialDays ? 'DATE_ADD(NOW(), INTERVAL ? DAY)' : 'NULL'}, NOW(), DATE_ADD(NOW(), INTERVAL 30 DAY) FROM subscription_plans WHERE code = ?`,
      trialDays ? [company, status, trialDays, planCode] : [company, status, planCode]);
    return { company, email, user: u.insertId };
  };
  const planOf = async (company) => (await q('SELECT sp.code FROM company_subscriptions cs INNER JOIN subscription_plans sp ON sp.id = cs.plan_id WHERE cs.company_id = ?', [company]))[0].code;
  const setPlan = (company, code, status = 'active') => q(
    "UPDATE company_subscriptions SET plan_id = (SELECT id FROM subscription_plans WHERE code = ?), status = ?, trial_ends_at = IF(? = 'trial', DATE_ADD(NOW(), INTERVAL 10 DAY), NULL) WHERE company_id = ?",
    [code, status, status, company]);

  // ============================================================== 1) BEFORE the migration (legacy codes)
  console.log('# 1. before the migration: legacy codes map to the new feature sets');
  const S = await mk('s', 'starter');
  const P = await mk('p', 'pro');
  const C = await mk('c', 'corporate');
  const T = await mk('t', 'starter', { status: 'trial', trialDays: 9 });
  const O = await mk('o', 'starter'); // keeps a manual limit override through the migration
  await q('UPDATE company_subscriptions SET elevator_limit_override = 7, admin_limit_override = 3 WHERE company_id = ?', [O.company]);
  await q("UPDATE subscription_plans SET stripe_price_id = ? WHERE code = 'starter'", [`price_legacy_${tag}`]);
  const trialEndsBefore = (await q('SELECT trial_ends_at FROM company_subscriptions WHERE company_id = ?', [T.company]))[0].trial_ends_at;

  require(path.join(BACKEND, 'index.js'));
  await new Promise((r) => setTimeout(r, 1500));
  const cookies = {};
  for (const [k, v] of Object.entries({ S, P, C, T, O })) cookies[k] = await login(v.email, pw);
  let r = await request('GET', '/api/warranties', { cookie: cookies.S });
  check('legacy starter: warranties locked (403 feature_not_in_plan)', r.status === 403 && r.body.code === 'feature_not_in_plan' && r.body.feature === 'warranties', JSON.stringify(r.body));
  r = await request('GET', '/api/warranties', { cookie: cookies.P });
  check('legacy pro: warranties open (200)', r.status === 200);
  r = await request('GET', '/api/warranties', { cookie: cookies.C });
  check('legacy corporate: warranties open (200)', r.status === 200);

  // ============================================================== 2) the migration (twice)
  console.log('\n# 2. migration 20261211_new_pricing_plans.sql + re-run');
  await applyMigrationFile();
  const plans = Object.fromEntries((await q('SELECT code, name, price_cents, admin_limit, technician_limit, elevator_limit, trial_days, is_active, stripe_price_id FROM subscription_plans')).map((p) => [p.code, p]));
  check('4 new plans: prices 3900 / 8900 / 17900 / 29900', plans.start?.price_cents === 3900 && plans.standard?.price_cents === 8900 && plans.premium?.price_cents === 17900 && plans.enterprise?.price_cents === 29900);
  check('limits: elevators 100 / 250 / 600 / unlimited, admins + technicians unlimited (NULL), trial 14 days, all active',
    plans.start.elevator_limit === 100 && plans.standard.elevator_limit === 250 && plans.premium.elevator_limit === 600 && plans.enterprise.elevator_limit === null
    && ['start', 'standard', 'premium', 'enterprise'].every((c) => plans[c].admin_limit === null && plans[c].technician_limit === null && plans[c].trial_days === 14 && plans[c].is_active === 1));
  check('old plans starter / pro / corporate are inactive but still exist', ['starter', 'pro', 'corporate'].every((c) => plans[c] && plans[c].is_active === 0));
  check('stripe_price_id of the old plan untouched, new plans have none', plans.starter.stripe_price_id === `price_legacy_${tag}` && plans.start.stripe_price_id === null);
  check('existing subscriptions moved: starter->start, pro->standard, corporate->enterprise',
    (await planOf(S.company)) === 'start' && (await planOf(P.company)) === 'standard' && (await planOf(C.company)) === 'enterprise' && (await planOf(T.company)) === 'start');
  const tAfter = (await q('SELECT status, trial_ends_at FROM company_subscriptions WHERE company_id = ?', [T.company]))[0];
  check('status + trial end untouched by the move', tAfter.status === 'trial' && String(tAfter.trial_ends_at) === String(trialEndsBefore));
  const oAfter = (await q('SELECT elevator_limit_override, admin_limit_override FROM company_subscriptions WHERE company_id = ?', [O.company]))[0];
  check('manual limit overrides stay', oAfter.elevator_limit_override === 7 && oAfter.admin_limit_override === 3);
  await q("UPDATE subscription_plans SET stripe_price_id = ?, stripe_price_id_yearly = ? WHERE code = 'standard'", [`price_m_${tag}`, `price_y_${tag}`]);
  const snapshot = async () => JSON.stringify([await q('SELECT company_id, plan_id, status FROM company_subscriptions ORDER BY company_id'), await q('SELECT code, price_cents, is_active, elevator_limit, stripe_price_id, stripe_price_id_yearly FROM subscription_plans ORDER BY code')]);
  const before = await snapshot();
  await applyMigrationFile();
  check('re-run changes nothing (subscriptions, plans, Stripe price ids kept)', (await snapshot()) === before);
  check('yearly Stripe column exists', (await q("SELECT COUNT(*) AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'subscription_plans' AND COLUMN_NAME = 'stripe_price_id_yearly'"))[0].c === 1);
  const bundle = fs.readFileSync(path.join(BACKEND, '..', 'docs', 'production-migrations-2026-12i.sql'), 'utf8');
  const migration = fs.readFileSync(path.join(BACKEND, 'migrations', '20261211_new_pricing_plans.sql'), 'utf8');
  check('production bundle 2026-12i contains the whole migration', bundle.includes(migration.trim()));
  const wf = fs.readFileSync(path.join(BACKEND, '..', '.github', 'workflows', 'production-migrate.yml'), 'utf8');
  check('workflow has the release_2026_12i option mapped to the bundle', wf.includes('- release_2026_12i') && wf.includes("inputs.sql == 'release_2026_12i' && 'docs/production-migrations-2026-12i.sql'"));

  // ============================================================== 3) feature gating per plan
  console.log('\n# 3. feature gating (start / standard / premium / enterprise / trial)');
  const A = await mk('a', 'start'); // plan under test, switched below
  const cA = await login(A.email, pw);
  const loc = (await request('POST', '/api/locations', { cookie: cA, json: { name: `Loc ${tag}`, address: 'Ulica 1' } })).body?.id;
  await request('POST', `/api/locations/${loc}/elevators`, { cookie: cA, json: { label: 'D1' } });
  const elev = (await q('SELECT id FROM elevators WHERE location_id = ? AND company_id = ? LIMIT 1', [loc, A.company]))[0]?.id;
  check('fixture: location + elevator created', loc > 0 && elev > 0, JSON.stringify({ loc, elev }));
  const today = new Date().toISOString().slice(0, 10);
  const range = `from=${today}&to=${today}`;
  const probe = async () => ({
    logbook: (await request('GET', `/api/elevators/${elev}/logbook`, { cookie: cA })),
    records: (await request('GET', '/api/elevator-records', { cookie: cA })),
    warranties: (await request('GET', '/api/warranties', { cookie: cA })),
    recurrences: (await request('GET', '/api/work-order-recurrences', { cookie: cA })),
    calendar: (await request('GET', `/api/calendar?${range}`, { cookie: cA })),
    pushConfig: (await request('GET', '/api/push/config', { cookie: cA })),
    pushSubscribe: (await request('POST', '/api/push/subscribe', { cookie: cA, json: {} })),
    share: (await request('GET', `/api/locations/${loc}/share-link`, { cookie: cA }))
  });
  const locked = (res, feature) => res.status === 403 && res.body?.code === 'feature_not_in_plan' && res.body?.feature === feature;
  const open = (res) => res.status !== 403 && res.status < 500;

  await setPlan(A.company, 'start');
  let p = await probe();
  check('START: logbook, records, warranties, recurring, calendar, push, share link are ALL locked with feature_not_in_plan',
    locked(p.logbook, 'logbook') && locked(p.records, 'logbook') && locked(p.warranties, 'warranties') && locked(p.recurrences, 'recurring_orders') && locked(p.calendar, 'recurring_orders')
    && locked(p.pushSubscribe, 'push') && locked(p.share, 'share_link'), JSON.stringify(Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v.status]))));
  check('START: answer names the cheapest plan (standard / premium for share link)', p.warranties.body.required_plan === 'standard' && p.share.body.required_plan === 'premium');
  check('START: push config says plan_locked, not enabled', p.pushConfig.status === 200 && p.pushConfig.body.plan_locked === true && p.pushConfig.body.enabled === false, JSON.stringify(p.pushConfig.body));
  r = await request('GET', '/api/billing/current', { cookie: cA });
  check('START: billing/current exposes the feature map (core stays open)', r.status === 200 && r.body.features.warranties === false && r.body.features.share_link === false && r.body.feature_min_plan.share_link === 'premium', JSON.stringify(r.body.features));
  check('START: core keeps working (locations list, RMS list, work orders, search, findings)',
    (await request('GET', '/api/locations', { cookie: cA })).status === 200 && (await request('GET', '/api/work-orders', { cookie: cA })).status === 200
    && (await request('GET', '/api/search?q=Loc', { cookie: cA })).status === 200 && (await request('GET', '/api/findings', { cookie: cA })).status === 200
    && (await request('GET', '/api/rms-overview', { cookie: cA })).status !== 403);

  await setPlan(A.company, 'standard');
  p = await probe();
  check('STANDARD: logbook, warranties, recurring, calendar, push open; share link still locked (premium)',
    open(p.logbook) && open(p.records) && open(p.warranties) && open(p.recurrences) && open(p.calendar) && open(p.pushSubscribe) && p.pushConfig.body.plan_locked === false && locked(p.share, 'share_link'),
    JSON.stringify(Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v.status]))));

  // data kept on a downgrade, back on an upgrade
  r = await request('POST', '/api/warranties', { cookie: cA, json: { location_id: loc, elevator_id: elev, title: `Jamstvo ${tag}`, installed_on: today, duration_months: 24 } });
  const warrantyId = r.body?.id;
  check('STANDARD: a warranty can be created', r.status === 201 && warrantyId > 0, JSON.stringify(r.body));
  r = await request('GET', `/api/search?q=${encodeURIComponent(`Jamstvo ${tag}`)}`, { cookie: cA });
  check('STANDARD: search finds the warranty', r.status === 200 && r.body.warranties.length === 1);
  await setPlan(A.company, 'start');
  r = await request('GET', `/api/search?q=${encodeURIComponent(`Jamstvo ${tag}`)}`, { cookie: cA });
  check('DOWNGRADE to start: search leaves warranties out (no error)', r.status === 200 && r.body.warranties.length === 0);
  check('DOWNGRADE: the warranty row is still in the database (nothing deleted)', (await q('SELECT COUNT(*) AS c FROM warranties WHERE id = ? AND company_id = ?', [warrantyId, A.company]))[0].c === 1);
  r = await request('POST', '/api/warranties', { cookie: cA, json: { location_id: loc, elevator_id: elev, title: 'x', installed_on: today, duration_months: 12 } });
  check('DOWNGRADE: writing is refused too (403)', locked(r, 'warranties'));
  await setPlan(A.company, 'standard');
  r = await request('GET', '/api/warranties', { cookie: cA });
  check('UPGRADE back to standard: the warranty is there again', r.status === 200 && r.body.items.some((w) => w.id === warrantyId));

  // recurring generation is skipped without the feature
  const { ensureRecurringWorkOrders } = require(path.join(BACKEND, 'utils', 'workOrderRecurrence'));
  await setPlan(A.company, 'start');
  check('START: lazy recurring generation does nothing', (await ensureRecurringWorkOrders(A.company)) === 0);

  await setPlan(A.company, 'premium');
  r = await request('POST', `/api/locations/${loc}/share-link`, { cookie: cA, json: {} });
  const token = r.body?.token;
  check('PREMIUM: share link can be created', r.status === 201 && /^[A-Za-z0-9_-]{43}$/.test(token || ''), JSON.stringify(r.body));
  r = await request('GET', `/api/public/share/${token}`);
  check('PREMIUM: the public share page answers 200', r.status === 200);
  await setPlan(A.company, 'start');
  r = await request('GET', `/api/public/share/${token}`);
  check('DOWNGRADE to start: the public share page goes dark (same 404 as an unknown token)', r.status === 404 && r.body?.code === 'share_not_found');
  r = await request('DELETE', `/api/locations/${loc}/share-link`, { cookie: cA });
  check('DOWNGRADE: revoking the link still works', r.status === 200, JSON.stringify(r.body));
  await setPlan(A.company, 'enterprise');
  p = await probe();
  check('ENTERPRISE: everything open incl. share link', Object.entries(p).every(([k, v]) => k === 'pushConfig' || open(v)) && p.pushConfig.body.plan_locked === false);

  // trial = all features
  await setPlan(A.company, 'start', 'trial');
  p = await probe();
  check('TRIAL on start: ALL features open', Object.entries(p).every(([k, v]) => k === 'pushConfig' || open(v)) && p.pushConfig.body.plan_locked === false,
    JSON.stringify(Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v.status]))));
  r = await request('GET', '/api/billing/current', { cookie: cA });
  check('TRIAL: billing/current features all true', r.status === 200 && Object.values(r.body.features).every((v) => v === true));

  // tenant isolation: another company on start cannot see A's data and stays locked
  const B = await mk('b', 'start');
  const cB = await login(B.email, pw);
  r = await request('GET', '/api/warranties', { cookie: cB });
  check('another company on start stays locked while A is on a trial (the gate is per company)', locked(r, 'warranties'));

  // ============================================================== 4) elevator limit per plan
  console.log('\n# 4. elevator limit per plan');
  const limitCase = async (label, code, status, fill, expectOk) => {
    const X = await mk(label, code, { status, trialDays: status === 'trial' ? 5 : null });
    const cX = await login(X.email, pw);
    const l = (await request('POST', '/api/locations', { cookie: cX, json: { name: `L ${label}`, address: 'a' } })).body.id;
    const vals = Array.from({ length: fill }, (_, i) => `(${l}, ${X.company}, 'E${i + 1}')`).join(',');
    await q(`INSERT INTO elevators (location_id, company_id, label) VALUES ${vals}`);
    const res = await request('POST', `/api/locations/${l}/elevators`, { cookie: cX, json: { label: 'NEW' } });
    return { res, X, cX, l };
  };
  let x = await limitCase('lim1', 'start', 'active', 99, true);
  check('START 99/100: the 100th elevator is added (201)', x.res.status === 201, JSON.stringify(x.res.body));
  r = await request('POST', `/api/locations/${x.l}/elevators`, { cookie: x.cX, json: { label: 'OVER' } });
  check('START 100/100: the 101st is refused 409 elevator_limit_reached {limit: 100}', r.status === 409 && r.body.code === 'elevator_limit_reached' && r.body.limit === 100, JSON.stringify(r.body));
  x = await limitCase('lim2', 'standard', 'active', 250, false);
  check('STANDARD 250/250: refused (limit 250)', x.res.status === 409 && x.res.body.limit === 250, JSON.stringify(x.res.body));
  x = await limitCase('lim3', 'premium', 'active', 600, false);
  check('PREMIUM 600/600: refused (limit 600)', x.res.status === 409 && x.res.body.limit === 600, JSON.stringify(x.res.body));
  x = await limitCase('lim4', 'enterprise', 'active', 601, false);
  check('ENTERPRISE 601: still added (unlimited)', x.res.status === 201, JSON.stringify(x.res.body));
  r = await request('GET', '/api/billing/current', { cookie: x.cX });
  check('ENTERPRISE billing/current: elevator_unlimited', r.body.usage.elevator_unlimited === true && r.body.usage.elevator_limit === null);
  x = await limitCase('lim5', 'start', 'trial', 100, false);
  check('TRIAL on start: has all features but keeps the START elevator limit (101st refused)', x.res.status === 409 && x.res.body.limit === 100, JSON.stringify(x.res.body));
  x = await limitCase('lim6', 'start', 'active', 7, false);
  await q('UPDATE company_subscriptions SET elevator_limit_override = 8 WHERE company_id = ?', [x.X.company]);
  r = await request('POST', `/api/locations/${x.l}/elevators`, { cookie: x.cX, json: { label: 'OVER' } });
  check('company override beats the plan limit (7 + 1 added -> 8/8, next refused)', x.res.status === 201 && r.status === 409 && r.body.limit === 8, JSON.stringify(r.body));

  // ============================================================== 5) admin / technician limits are NULL
  console.log('\n# 5. users unlimited');
  const { checkRoleCapacity, getSeatSummary } = require(path.join(BACKEND, 'utils', 'subscriptions'));
  for (let i = 0; i < 4; i += 1) {
    const uu = await q(`INSERT INTO users (username, password, password_hash, role, full_name, company_id, email, is_active, is_verified, global_role) VALUES (?, ?, ?, 'technician', 'T', ?, ?, 1, 1, 'user')`, [`tx${i}-${tag}`, hash, hash, B.company, `tx${i}-${tag}@pl.test`]);
    await q("INSERT INTO user_companies (user_id, company_id, role) VALUES (?, ?, 'technician')", [uu.insertId, B.company]);
  }
  const cap = await checkRoleCapacity(B.company, 'technician');
  const seats = await getSeatSummary(B.company);
  check('start: 4 technicians + 1 admin, capacity still allowed (limit null)', cap.allowed === true && cap.limit === null && seats.admin_limit === null && seats.technician_limit === null && seats.can_add_admin && seats.can_add_technician);
  r = await request('GET', '/api/billing/current', { cookie: cB });
  check('billing/current: admin_limit / technician_limit null, remaining null', r.body.usage.admin_limit === null && r.body.usage.technician_limit === null && r.body.usage.admins_remaining === null);
  r = await request('POST', '/api/users', { cookie: cB, json: { email: `new-${tag}@pl.test`, full_name: 'N N', password: 'Longenough1!', role: 'technician' } });
  check('create technician number 6 works (no role limit)', r.status !== 409, JSON.stringify(r.body));

  // ============================================================== 6) plans list, Enterprise, yearly
  console.log('\n# 6. plans list, Enterprise by agreement, yearly payment');
  const stripeBilling = require(path.join(BACKEND, 'utils', 'stripe-billing'));
  const sessions = [];
  stripeBilling.getStripeClient = () => ({
    customers: { create: async () => ({ id: `cus_mock_${tag}` }) },
    checkout: { sessions: { create: async (params) => { sessions.push(params); return { id: `cs_mock_${sessions.length}`, url: `https://checkout.mock/${sessions.length}` }; } } }
  });
  r = await request('GET', '/api/billing/plans', { cookie: cB });
  const list = Array.isArray(r.body) ? r.body : [];
  const byCode = Object.fromEntries(list.map((pl) => [pl.code, pl]));
  check('plans list: exactly the 4 new plans, ascending, with features', JSON.stringify(list.map((pl) => pl.code)) === '["start","standard","premium","enterprise"]'
    && byCode.start.features.length === 0 && byCode.standard.features.includes('warranties') && !byCode.standard.features.includes('share_link') && byCode.premium.features.includes('share_link'));
  check('plans list: enterprise is NOT self-serve (price 29900 only informational), the others are', byCode.enterprise.self_serve === false && byCode.enterprise.price_cents === 29900 && byCode.enterprise.checkout_available === false && byCode.start.self_serve === true);
  check('plans list: yearly price = 10 monthly instalments, no price ids exposed', byCode.start.yearly_price_cents === 39000 && byCode.standard.yearly_price_cents === 89000 && byCode.premium.yearly_price_cents === 179000 && !JSON.stringify(list).includes('price_m_') && !JSON.stringify(list).includes('price_y_'));
  check('plans list: standard has monthly + yearly checkout, start has none yet', byCode.standard.checkout_available === true && byCode.standard.checkout_yearly_available === true && byCode.start.checkout_available === false);
  await setPlan(B.company, 'start', 'trial');
  r = await request('POST', '/api/billing/checkout-session', { cookie: cB, json: { plan_code: 'enterprise' } });
  check('checkout for enterprise -> 409 plan_contact_required', r.status === 409 && r.body.code === 'plan_contact_required', JSON.stringify(r.body));
  r = await request('POST', '/api/billing/activate-plan', { cookie: cB, json: { plan_code: 'enterprise' } });
  check('activate-plan enterprise by a company admin -> 409 plan_contact_required', r.status === 409 && r.body.code === 'plan_contact_required', JSON.stringify(r.body));
  r = await request('POST', '/api/billing/checkout-session', { cookie: cB, json: { plan_code: 'standard' } });
  check('monthly checkout uses stripe_price_id', r.status === 200 && sessions.at(-1).line_items[0].price === `price_m_${tag}` && sessions.at(-1).metadata.interval === 'month', JSON.stringify(r.body));
  r = await request('POST', '/api/billing/checkout-session', { cookie: cB, json: { plan_code: 'standard', interval: 'year' } });
  check('yearly checkout uses stripe_price_id_yearly', r.status === 200 && sessions.at(-1).line_items[0].price === `price_y_${tag}` && sessions.at(-1).metadata.interval === 'year', JSON.stringify(r.body));
  r = await request('POST', '/api/billing/checkout-session', { cookie: cB, json: { plan_code: 'start', interval: 'year' } });
  check('yearly checkout without a yearly price id -> 400 billing_plan_not_available', r.status === 400 && r.body.code === 'billing_plan_not_available', JSON.stringify(r.body));
  check('webhook mapping: the yearly price id maps to the same plan', (await stripeBilling.getPlanByStripePriceId(`price_y_${tag}`))?.code === 'standard' && (await stripeBilling.getPlanByStripePriceId(`price_m_${tag}`))?.code === 'standard');

  // ============================================================== 7) signup + superadmin
  console.log('\n# 7. signup and superadmin');
  r = await request('POST', '/api/signup', { json: { email: `signup-${tag}@pl.test`, password: 'Longenough1!', full_name: 'Sign Up', company_name: `Signup ${tag}`, accept_terms: true } });
  check('signup works (201)', r.status === 201, JSON.stringify(r.body));
  const su = (await q('SELECT company_id FROM users WHERE email = ?', [`signup-${tag}@pl.test`]))[0];
  const sub = (await q('SELECT cs.status, sp.code, DATEDIFF(cs.trial_ends_at, NOW()) AS days FROM company_subscriptions cs INNER JOIN subscription_plans sp ON sp.id = cs.plan_id WHERE cs.company_id = ?', [su?.company_id]))[0];
  check('new company: trial on `start`, ~14 days', sub?.code === 'start' && sub.status === 'trial' && sub.days >= 13 && sub.days <= 14, JSON.stringify(sub));
  const cSu = await login(`signup-${tag}@pl.test`, 'Longenough1!');
  r = await request('GET', '/api/warranties', { cookie: cSu });
  check('new company in trial: all features (warranties open)', open(r));

  const { getCompanyDetail } = require(path.join(BACKEND, 'utils', 'superadminActions'));
  const sup = (await q("SELECT id FROM users WHERE global_role = 'superadmin' LIMIT 1"))[0];
  const detail = await getCompanyDetail(A.company, sup?.id || 0);
  const pl = Object.fromEntries((detail.plans || []).map((x) => [x.code, x]));
  check('superadmin detail lists the 4 new plans with limits and features',
    Object.keys(pl).join(',') === 'start,standard,premium,enterprise' && pl.start.elevator_limit === 100 && pl.enterprise.elevator_limit === null && pl.premium.features.includes('share_link') && pl.start.features.length === 0 && pl.start.admin_limit === null);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
