#!/usr/bin/env node
/*
 * BETA_MODE test (free beta: nobody is charged or locked out), against a THROWAWAY MySQL/MariaDB. Runs the REAL backend (index.js).
 * Same setup/refusal rules as signup-flow-test.js (database "tt" / "*_test" on localhost, FRESH database with ALL migrations):
 *
 *   TENANT_TEST_DB_HOST=127.0.0.1 TENANT_TEST_DB_PORT=<port> TENANT_TEST_DB_USER=root TENANT_TEST_DB_NAME=tt \
 *   TENANT_TEST_PORT=3792 node backend/scripts/beta-mode-test.js
 *
 * Proves (BETA_MODE is read per request, so the test flips it at runtime): 1) default (variable unset) = beta ON, only false/0 turns it off;
 * 2) beta: a company with an expired trial / past_due / canceled is NOT locked and can write; 3) a Start company has every plan feature;
 * 4) elevator limit of a Start company is 600 (override still wins, unlimited stays unlimited); 5) checkout-session and activate-plan
 * answer 409 beta_free and change nothing; 6) a superadmin suspension still locks (402); 7) new signup is not locked after its trial
 * "expires"; 8) superadmin revenue shows no MRR in beta; 9) BETA_MODE=false restores the old behaviour (lock after expired trial,
 * gating by plan, limit 100, MRR counted, checkout is not beta_free).
 */
'use strict';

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
const PORT = Number(process.env.TENANT_TEST_PORT || 3792);
const BACKEND = path.join(__dirname, '..');
const vapid = require(path.join(BACKEND, 'node_modules', 'web-push')).generateVAPIDKeys();
delete process.env.BETA_MODE; // start from "variable not set"
Object.assign(process.env, {
  DB_HOST: cfg.host, DB_PORT: cfg.port, DB_USER: cfg.user, DB_PASSWORD: cfg.password, DB_NAME: cfg.name,
  SESSION_SECRET: 'beta-test-secret', PORT: String(PORT), NODE_ENV: 'test', EMAIL_WORKER_ENABLED: 'false', MULTI_COMPANY_ENABLED: 'false',
  VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: 'mailto:test@example.test',
  STRIPE_SECRET_KEY: 'sk_test_mock_only', APP_URL: 'https://staging.example.test'
});

const bcrypt = require(path.join(BACKEND, 'node_modules', 'bcrypt'));
const db = require(path.join(BACKEND, 'db'));
const { isBetaMode } = require(path.join(BACKEND, 'utils', 'features'));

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

async function main() {
  const tag = Date.now().toString(36);
  const pw = 'Test-pass-123';
  const hash = await bcrypt.hash(pw, 4);
  const q = async (sql, params = []) => (await db.query(sql, params))[0];
  const mk = async (label, planCode, { status = 'active', trialDays = null, role = 'admin', global = 'user' } = {}) => {
    const company = (await q('INSERT INTO companies (name, default_language) VALUES (?, ?)', [`${label} ${tag}`, 'hr'])).insertId;
    const email = `${label}-${tag}@beta.test`;
    const u = await q(
      `INSERT INTO users (username, password, password_hash, role, full_name, company_id, email, is_active, is_verified, global_role)
       VALUES (?, ?, ?, 'admin', ?, ?, ?, 1, 1, ?)`, [`${label}-${tag}`, hash, hash, label, company, email, global]);
    await q('INSERT INTO user_companies (user_id, company_id, role) VALUES (?, ?, ?)', [u.insertId, company, role]);
    await q(
      `INSERT INTO company_subscriptions (company_id, plan_id, status, trial_started_at, trial_ends_at, current_period_start, current_period_end)
       SELECT ?, id, ?, NOW(), ${trialDays === null ? 'NULL' : 'DATE_ADD(NOW(), INTERVAL ? DAY)'}, NOW(), DATE_ADD(NOW(), INTERVAL 30 DAY) FROM subscription_plans WHERE code = ?`,
      trialDays === null ? [company, status, planCode] : [company, status, trialDays, planCode]);
    return { company, email, user: u.insertId };
  };
  const setSub = (company, status, trialDays) => q(
    `UPDATE company_subscriptions SET status = ?, trial_ends_at = ${trialDays === null ? 'NULL' : 'DATE_ADD(NOW(), INTERVAL ? DAY)'} WHERE company_id = ?`,
    trialDays === null ? [status, company] : [status, trialDays, company]);
  const writeLocked = async (cookie) => (await request('POST', '/api/locations', { cookie, json: { name: `L ${Math.random()}`, address: 'Ulica 1' } })).status === 402;

  // ============================================================== 1) the switch
  console.log('# 1. isBetaMode(): default ON, only false / 0 turns it off');
  const verdict = (v) => { if (v === undefined) delete process.env.BETA_MODE; else process.env.BETA_MODE = v; return isBetaMode(); };
  check('unset -> beta ON', verdict(undefined) === true);
  check('"" -> beta ON', verdict('') === true);
  check('"true" / "1" / "yes" -> beta ON', verdict('true') === true && verdict('1') === true && verdict('yes') === true);
  check('"false" -> OFF', verdict('false') === false);
  check('"0" and " FALSE " -> OFF', verdict('0') === false && verdict(' FALSE ') === false);
  verdict(undefined);

  require(path.join(BACKEND, 'index.js'));
  await new Promise((r) => setTimeout(r, 1500));

  const expired = await mk('exp', 'start', { status: 'trial', trialDays: 9 });
  await q('UPDATE company_subscriptions SET trial_ends_at = DATE_SUB(NOW(), INTERVAL 3 DAY) WHERE company_id = ?', [expired.company]);
  const pastDue = await mk('pd', 'start', { status: 'past_due' });
  const canceled = await mk('cn', 'start', { status: 'canceled' });
  const startCo = await mk('st', 'start', { status: 'active' });
  const entCo = await mk('en', 'enterprise', { status: 'active' });
  const ovCo = await mk('ov', 'start', { status: 'active' });
  await q('UPDATE company_subscriptions SET elevator_limit_override = 7 WHERE company_id = ?', [ovCo.company]);
  const sa = await mk('sa', 'start', { status: 'active', global: 'superadmin' });
  const cookie = {};
  for (const [k, v] of Object.entries({ expired, pastDue, canceled, startCo, entCo, ovCo, sa })) cookie[k] = await login(v.email, pw);

  // ============================================================== 2) not locked
  console.log('\n# 2. beta: nobody is locked for billing reasons');
  let r = await request('GET', '/api/billing/current', { cookie: cookie.expired });
  check('expired trial: access.locked = false, beta flag set', r.status === 200 && r.body.access.locked === false && r.body.beta === true, JSON.stringify(r.body.access));
  check('expired trial: can write (not 402)', !(await writeLocked(cookie.expired)));
  const expiredLoc = (await request('POST', '/api/locations', { cookie: cookie.expired, json: { name: `ExpLoc ${tag}`, address: 'Ulica 2' } })).body?.id;
  check('beta: expired-trial company created a location', expiredLoc > 0, String(expiredLoc));
  check('past_due: can write', !(await writeLocked(cookie.pastDue)));
  check('canceled: can write', !(await writeLocked(cookie.canceled)));
  r = await request('GET', '/api/legal/config');
  check('public config exposes beta = true', r.status === 200 && r.body.beta === true, JSON.stringify(r.body));

  // ============================================================== 3) features
  console.log('\n# 3. beta: every feature for every plan (Start company)');
  const loc = (await request('POST', '/api/locations', { cookie: cookie.startCo, json: { name: `Loc ${tag}`, address: 'Ulica 1' } })).body?.id;
  await request('POST', `/api/locations/${loc}/elevators`, { cookie: cookie.startCo, json: { label: 'D1' } });
  const elev = (await q('SELECT id FROM elevators WHERE location_id = ? AND company_id = ? LIMIT 1', [loc, startCo.company]))[0]?.id;
  const today = new Date().toISOString().slice(0, 10);
  const probe = async (ck) => ({
    logbook: await request('GET', `/api/elevators/${elev}/logbook`, { cookie: ck }),
    records: await request('GET', '/api/elevator-records', { cookie: ck }),
    warranties: await request('GET', '/api/warranties', { cookie: ck }),
    recurrences: await request('GET', '/api/work-order-recurrences', { cookie: ck }),
    calendar: await request('GET', `/api/calendar?from=${today}&to=${today}`, { cookie: ck }),
    pushConfig: await request('GET', '/api/push/config', { cookie: ck }),
    share: await request('GET', `/api/locations/${loc}/share-link`, { cookie: ck })
  });
  const featLocked = (res) => res.status === 403 && res.body?.code === 'feature_not_in_plan';
  let p = await probe(cookie.startCo);
  check('Start in beta: logbook, records, warranties, recurrences, calendar, share link not locked', !Object.values(p).some(featLocked), JSON.stringify(Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v.status]))));
  check('Start in beta: push not plan_locked', p.pushConfig.body.plan_locked !== true);
  r = await request('GET', '/api/billing/current', { cookie: cookie.startCo });
  check('billing/current features all true', Object.values(r.body.features).every((v) => v === true), JSON.stringify(r.body.features));

  // ============================================================== 4) elevator limit
  console.log('\n# 4. beta: elevator limit at least Premium (600)');
  check('Start company: limit 600 (plan limit 100)', r.body.usage.elevator_limit === 600, JSON.stringify(r.body.usage));
  const rEnt = await request('GET', '/api/billing/current', { cookie: cookie.entCo });
  check('Enterprise stays unlimited', rEnt.body.usage.elevator_limit === null && rEnt.body.usage.elevator_unlimited === true);
  const rOv = await request('GET', '/api/billing/current', { cookie: cookie.ovCo });
  check('superadmin override (7) still wins', rOv.body.usage.elevator_limit === 7, JSON.stringify(rOv.body.usage));
  const vals = Array.from({ length: 150 }, (_, i) => `(${loc}, ${startCo.company}, 'BULK${i}')`).join(',');
  await q(`INSERT INTO elevators (location_id, company_id, label) VALUES ${vals}`);
  r = await request('POST', `/api/locations/${loc}/elevators`, { cookie: cookie.startCo, json: { label: 'OVER-OLD-LIMIT' } });
  check('Start company with 151 elevators can still add (old limit 100)', r.status === 201 || r.status === 200, JSON.stringify(r.body));
  await q(`INSERT INTO elevators (location_id, company_id, label) VALUES ${Array.from({ length: 449 }, (_, i) => `(${loc}, ${startCo.company}, 'FILL${i}')`).join(',')}`);
  r = await request('POST', `/api/locations/${loc}/elevators`, { cookie: cookie.startCo, json: { label: 'OVER-600' } });
  check('at 601 elevators: 409 elevator_limit_reached with limit 600', r.status === 409 && r.body.code === 'elevator_limit_reached' && r.body.limit === 600, JSON.stringify(r.body));
  await q('DELETE FROM elevators WHERE company_id = ? AND (label LIKE ? OR label LIKE ?)', [startCo.company, 'BULK%', 'FILL%']);

  // ============================================================== 5) checkout
  console.log('\n# 5. beta: nothing can be bought');
  const subBefore = (await q('SELECT plan_id, status FROM company_subscriptions WHERE company_id = ?', [startCo.company]))[0];
  r = await request('POST', '/api/billing/checkout-session', { cookie: cookie.startCo, json: { plan_code: 'standard' } });
  check('checkout-session -> 409 beta_free', r.status === 409 && r.body.code === 'beta_free', JSON.stringify(r.body));
  r = await request('POST', '/api/billing/activate-plan', { cookie: cookie.startCo, json: { plan_code: 'premium' } });
  check('activate-plan -> 409 beta_free', r.status === 409 && r.body.code === 'beta_free', JSON.stringify(r.body));
  const subAfter = (await q('SELECT plan_id, status FROM company_subscriptions WHERE company_id = ?', [startCo.company]))[0];
  check('subscription unchanged', subBefore.plan_id === subAfter.plan_id && subBefore.status === subAfter.status);
  r = await request('GET', '/api/billing/plans', { cookie: cookie.startCo });
  check('plans: prices still listed, online checkout not offered', r.status === 200 && r.body.length >= 4 && r.body.every((pl) => pl.checkout_available === false && pl.checkout_yearly_available === false) && r.body.find((pl) => pl.code === 'standard').price_cents === 8900);

  // ============================================================== 6) suspend
  console.log('\n# 6. beta: a superadmin suspension still locks');
  const victim = await mk('vi', 'start', { status: 'active' });
  const cv = await login(victim.email, pw);
  check('before suspend: can write', !(await writeLocked(cv)));
  r = await request('POST', `/api/superadmin/companies/${victim.company}/suspend`, { cookie: cookie.sa, json: { reason: 'Beta test suspension', password: pw } });
  check('superadmin suspend OK (200)', r.status === 200, JSON.stringify(r.body));
  check('after suspend: write -> 402 subscription_locked', await writeLocked(cv));
  r = await request('GET', '/api/billing/current', { cookie: cv });
  check('billing/current: access.locked = true (subscription_inactive)', r.body.access.locked === true && r.body.access.reason === 'subscription_inactive', JSON.stringify(r.body.access));

  // ============================================================== 7) signup
  console.log('\n# 7. beta: new signup is never locked by trial expiry');
  r = await request('POST', '/api/signup', { json: { email: `signup-${tag}@beta.test`, password: 'Longenough1!', full_name: 'Sign Up', company_name: `Signup ${tag}`, accept_terms: true } });
  check('signup works (201)', r.status === 201, JSON.stringify(r.body));
  const su = (await q('SELECT company_id FROM users WHERE email = ?', [`signup-${tag}@beta.test`]))[0];
  await q('UPDATE company_subscriptions SET trial_ends_at = DATE_SUB(NOW(), INTERVAL 1 DAY) WHERE company_id = ?', [su.company_id]);
  const cSu = await login(`signup-${tag}@beta.test`, 'Longenough1!');
  r = await request('GET', '/api/billing/current', { cookie: cSu });
  check('signup company, trial "expired": not locked, all features, limit 600', r.body.access.locked === false && r.body.features.share_link === true && r.body.usage.elevator_limit === 600, JSON.stringify(r.body.access));

  // ============================================================== 8) superadmin revenue
  console.log('\n# 8. beta: superadmin shows no revenue');
  r = await request('GET', '/api/superadmin/revenue', { cookie: cookie.sa });
  check('revenue: beta flag, MRR / ARR / paying = 0, no upcoming trials', r.status === 200 && r.body.beta === true && r.body.summary.mrr_cents === 0 && r.body.summary.arr_cents === 0
    && r.body.summary.paying_companies === 0 && r.body.upcoming_trials.length === 0 && r.body.by_plan.every((b) => b.mrr_cents === 0), JSON.stringify(r.body.summary));
  r = await request('GET', '/api/superadmin/companies', { cookie: cookie.sa });
  const row = (r.body.companies || r.body).find?.((c) => c.id === expired.company);
  check('company list: expired-trial company is not shown as locked / trial_expired', row && row.access.locked === false && row.access.reason === null, JSON.stringify(row?.access));

  // ============================================================== 9) BETA_MODE=false
  console.log('\n# 9. BETA_MODE=false: old behaviour');
  process.env.BETA_MODE = 'false';
  r = await request('GET', '/api/billing/current', { cookie: cookie.expired });
  check('expired trial: locked (trial_expired), beta flag false', r.body.access.locked === true && r.body.access.reason === 'trial_expired' && r.body.beta === false, JSON.stringify(r.body.access));
  check('expired trial: write -> 402', await writeLocked(cookie.expired));
  check('past_due: write -> 402', await writeLocked(cookie.pastDue));
  check('canceled: write -> 402', await writeLocked(cookie.canceled));
  p = await probe(cookie.startCo);
  check('Start: warranties / logbook / recurrences / calendar / share link locked again', featLocked(p.warranties) && featLocked(p.logbook) && featLocked(p.recurrences) && featLocked(p.calendar) && featLocked(p.share), JSON.stringify(Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v.status]))));
  r = await request('GET', '/api/billing/current', { cookie: cookie.startCo });
  check('Start: limit back to 100', r.body.usage.elevator_limit === 100, JSON.stringify(r.body.usage));
  r = await request('POST', '/api/billing/checkout-session', { cookie: cookie.startCo, json: { plan_code: 'standard' } });
  check('checkout-session is no longer beta_free', r.body?.code !== 'beta_free', JSON.stringify(r.body));
  r = await request('POST', '/api/billing/activate-plan', { cookie: cookie.startCo, json: { plan_code: 'premium' } });
  check('activate-plan is no longer beta_free', r.body?.code !== 'beta_free', JSON.stringify(r.body));
  r = await request('GET', '/api/superadmin/revenue', { cookie: cookie.sa });
  check('revenue counts MRR again (beta false)', r.body.beta === false && r.body.summary.mrr_cents > 0, JSON.stringify(r.body.summary));
  r = await request('GET', '/api/legal/config');
  check('public config beta = false', r.body.beta === false);

  // ============================================================== 10) after the beta: locked = VIEW ONLY + export
  console.log('\n# 10. BETA_MODE=false: a locked company is view-only (read + export + existing PDFs), no writes, no notifications');
  const { createNotification } = require(path.join(BACKEND, 'utils', 'createNotification'));
  const push = require(path.join(BACKEND, 'utils', 'push'));
  const sent = [];
  push.setSender(async (sub) => { sent.push(sub.endpoint); });
  const addSub = (c, tagName) => q('INSERT INTO push_subscriptions (company_id, user_id, endpoint, endpoint_hash, p256dh, auth) VALUES (?, ?, ?, ?, ?, ?)',
    [c.company, c.user, `https://push.example.test/${tagName}-${tag}`, push.endpointHash(`https://push.example.test/${tagName}-${tag}`), 'p', 'a']);
  await q("UPDATE company_subscriptions SET plan_id = (SELECT id FROM subscription_plans WHERE code = 'premium') WHERE company_id = ?", [startCo.company]); // push is a Standard+ feature once beta is off
  await addSub(expired, 'locked'); await addSub(startCo, 'open');
  const notes = async (u) => Number((await q('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ?', [u]))[0].c);
  const nLocked = await notes(expired.user); const nOpen = await notes(startCo.user);
  await createNotification({ userId: expired.user, type: 'test', title: 'locked company' });
  await createNotification({ userId: startCo.user, type: 'test', title: 'open company' });
  await new Promise((r2) => setTimeout(r2, 300));
  check('locked company: no in-app notification and no push', (await notes(expired.user)) === nLocked && !sent.some((e) => e.includes('locked-')), `sent=${JSON.stringify(sent)}`);
  check('unlocked company (control): notification + push still work', (await notes(startCo.user)) === nOpen + 1 && sent.some((e) => e.includes('open-')));
  // reads and downloads keep working
  r = await request('GET', '/api/locations', { cookie: cookie.expired });
  check('locked: GET /api/locations works', r.status === 200 && Array.isArray(r.body.locations || r.body));
  r = await request('GET', '/api/company/export', { cookie: cookie.expired });
  check('locked: company data export works (not 402)', r.status === 200 || r.status === 202, `status ${r.status}`);
  // everything that writes or calls outside services is refused with the clear code
  const refused = async (method, url, json) => { const x = await request(method, url, { cookie: cookie.expired, json: json || {} }); return x.status === 402 && x.body.code === 'subscription_locked'; };
  check('locked: POST location (also geocoding) -> 402 subscription_locked', await refused('POST', '/api/locations', { name: 'X', address: 'Y 1' }));
  check('locked: PUT location -> 402', await refused('PUT', `/api/locations/${expiredLoc}`, { name: 'X2', address: 'Y 2' }));
  check('locked: add elevator -> 402', await refused('POST', `/api/locations/${expiredLoc}/elevators`, { label: 'Z' }));
  check('locked: create RMS -> 402', await refused('POST', '/api/rms-visits', {}));
  check('locked: create intervention -> 402', await refused('POST', '/api/interventions', {}));
  check('locked: import apply -> 402', await refused('POST', '/api/import/locations/apply', {}));
  check('locked: create finding / work order -> 402', (await refused('POST', '/api/findings', {})) && (await refused('POST', '/api/work-orders', {})));
  check('locked: invite user -> 402', await refused('POST', `/api/companies/${expired.company}/invite`, { email: 'x@y.test', role: 'technician' }));
  check('locked: push subscribe -> 402', await refused('POST', '/api/push/subscribe', {}));
  check('locked: share link create -> 402', await refused('POST', `/api/locations/${expiredLoc}/share-link`, {}));
  // technician of a locked company cannot create RMS either (existing rule), checked above for admin only

  console.log(`\n${passed} passed, ${failed} failed`);
  await db.end?.();
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error('crashed:', err); process.exit(1); });
