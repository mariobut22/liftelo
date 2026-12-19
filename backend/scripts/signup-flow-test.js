#!/usr/bin/env node
/*
 * Public signup flow test (register -> trial -> pay), against a THROWAWAY MySQL/MariaDB. No network, no secrets: Stripe is a mock.
 * Same setup/refusal rules as rms-overview-test.js (database "tt" / "*_test" on localhost, FRESH database, ALL migrations applied
 * incl. 20261129_email_verification.sql):
 *
 *   TENANT_TEST_DB_HOST=127.0.0.1 TENANT_TEST_DB_PORT=3571 TENANT_TEST_DB_USER=root TENANT_TEST_DB_NAME=tt \
 *   node backend/scripts/signup-flow-test.js
 *
 * Proves: signup creates company + admin + 14-day trial + session (verification OFF = behaviour as before); input validation
 * (e-mail format/length/disposable, password, field lengths); honeypot is silent (nothing created, logged without PII); per-IP,
 * attempts and global burst rate limits; blocked attempts are audited with IP hash + e-mail domain only; verification ON: hashed
 * single-use token, expiry, parallel use, resend invalidates + rate limit, company-wide actions (invite, create user, checkout)
 * are 403 email_not_verified until verified while normal work continues, banner flag on /api/login/check; migration is re-runnable;
 * checkout trial rules with a mocked Stripe client (running trial -> trial_end = existing end, <48 h -> clamped, expired/active/
 * canceled -> no trial, live subscription -> 409, no price id / no Stripe key -> friendly codes, plans never expose price ids);
 * tenant isolation (a company can only verify/resend/checkout for itself; superadmin stats are superadmin only).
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
const PORT = Number(process.env.TENANT_TEST_PORT || 3572);
Object.assign(process.env, {
  DB_HOST: cfg.host, DB_PORT: cfg.port, DB_USER: cfg.user, DB_PASSWORD: cfg.password, DB_NAME: cfg.name,
  SESSION_SECRET: 'signup-flow-test-secret', PORT: String(PORT), NODE_ENV: 'test', EMAIL_WORKER_ENABLED: 'false',
  MULTI_COMPANY_ENABLED: 'false', LEGAL_ACCEPTANCE_ENABLED: 'false', APP_URL: 'https://staging.example.test',
  SIGNUP_MAX_PER_IP_PER_HOUR: '5', SIGNUP_MAX_PER_10_MIN_GLOBAL: '8', SIGNUP_MAX_ATTEMPTS_PER_IP_PER_HOUR: '30'
});
delete process.env.REQUIRE_EMAIL_VERIFICATION;
delete process.env.STRIPE_SECRET_KEY;

const BACKEND = path.join(__dirname, '..');
const bcrypt = require(path.join(BACKEND, 'node_modules', 'bcrypt'));
const db = require(path.join(BACKEND, 'db'));
const { buildCheckoutTrialParams, hasLiveStripeSubscription, MIN_TRIAL_END_MS } = require(path.join(BACKEND, 'utils', 'billingTrial'));
const stripeBilling = require(path.join(BACKEND, 'utils', 'stripe-billing'));

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) { passed++; console.log(`  ok    ${name}`); } else { failed++; console.log(`  FAIL  ${name} ${detail}`); }
};

const BASE = `http://127.0.0.1:${PORT}`;
let ipCounter = 10;
const nextIp = () => `203.0.113.${ipCounter++}`; // X-Forwarded-For (trust proxy 1) = a different client IP per call

async function api(method, url, { cookie, json, ip } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (ip) headers['x-forwarded-for'] = ip;
  let body;
  if (json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
  let res;
  try {
    res = await fetch(BASE + url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(30000) });
  } catch {
    return { status: 0, body: 'no response (timeout)', cookie: '' };
  }
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  return { status: res.status, body: parsed, cookie: raw.map((c) => c.split(';')[0]).join('; ') };
}
async function login(email, password) {
  const r = await api('POST', '/api/login', { json: { email, password } });
  if (r.status !== 200) throw new Error(`login ${email} -> ${r.status}`);
  return r.cookie;
}

async function main() {
  const tag = Date.now().toString(36);
  const pw = 'Signup-pass-123';
  const hash = await bcrypt.hash(pw, 4);
  const q = async (sql, params = []) => (await db.query(sql, params))[0];
  const email = (name) => `${name}-${tag}@signup.test`;

  // start gets a (fake) Stripe price id for the checkout tests; the others stay without one
  await q("UPDATE subscription_plans SET stripe_price_id = ? WHERE code = 'start'", [`price_test_${tag}`]);
  await q("UPDATE subscription_plans SET stripe_price_id = NULL WHERE code <> 'start'");

  const signupRouter = require(path.join(BACKEND, 'routes', 'signup'));
  const verifyRouter = require(path.join(BACKEND, 'routes', 'email-verification'));
  require(path.join(BACKEND, 'index.js'));
  await new Promise((r) => setTimeout(r, 1500));
  const resetAll = () => { signupRouter._resetLimits(); verifyRouter._resetLimits(); };

  const body = (name, extra = {}) => ({ company_name: `Co ${name} ${tag}`, full_name: `Name ${name}`, email: email(name), password: pw, language: 'en', ...extra });
  const subOf = async (companyId) => (await q('SELECT * FROM company_subscriptions WHERE company_id = ?', [companyId]))[0];
  const tokenFromOutbox = async (to) => {
    const rows = await q("SELECT html FROM email_outbox WHERE to_email = ? AND type = 'verify_email' ORDER BY id DESC LIMIT 1", [to]);
    const m = rows[0] && /verify-email\?token=([a-f0-9]{64})/.exec(rows[0].html);
    return m ? m[1] : null;
  };

  // ------------------------------------------------------------------ 1. unit: trial rules
  console.log('# 1. checkout trial rules (pure)');
  const now = Date.now();
  const inDays = (d) => new Date(now + d * 86400000);
  const p10 = buildCheckoutTrialParams({ status: 'trial', trial_ends_at: inDays(10) }, now);
  check('running trial -> trial_end = existing trial end (seconds)', p10.subscription_data?.trial_end === Math.ceil(inDays(10).getTime() / 1000));
  check('never sends trial_period_days', !JSON.stringify(p10).includes('trial_period_days'));
  const p1 = buildCheckoutTrialParams({ status: 'trial', trial_ends_at: new Date(now + 10 * 3600000) }, now);
  check('< 48 h left -> trial_end clamped to now + 48 h (Stripe minimum), never earlier than the trial end',
    p1.subscription_data.trial_end * 1000 >= now + 48 * 3600000 && p1.subscription_data.trial_end * 1000 <= now + MIN_TRIAL_END_MS + 1000);
  check('expired trial -> no trial', Object.keys(buildCheckoutTrialParams({ status: 'trial', trial_ends_at: new Date(now - 1000) }, now)).length === 0);
  check('trial without date -> no trial', Object.keys(buildCheckoutTrialParams({ status: 'trial', trial_ends_at: null }, now)).length === 0);
  check('active / canceled / suspended / past_due -> no trial', ['active', 'canceled', 'suspended', 'past_due'].every(
    (status) => Object.keys(buildCheckoutTrialParams({ status, trial_ends_at: inDays(5) }, now)).length === 0));
  check('no subscription row -> no trial', Object.keys(buildCheckoutTrialParams(null, now)).length === 0);
  check('live subscription detection', hasLiveStripeSubscription({ status: 'active', stripe_subscription_id: 'sub_1' })
    && hasLiveStripeSubscription({ status: 'trial', stripe_subscription_id: 'sub_1' })
    && !hasLiveStripeSubscription({ status: 'canceled', stripe_subscription_id: 'sub_1' })
    && !hasLiveStripeSubscription({ status: 'active', stripe_subscription_id: null }));

  // ------------------------------------------------------------------ 2. signup, verification OFF
  console.log('# 2. signup with verification OFF (as before)');
  resetAll();
  const ipA = nextIp();
  const a = await api('POST', '/api/signup', { json: body('a'), ip: ipA });
  check('valid signup -> 201 + session user', a.status === 201 && a.body.success === true && a.body.user?.role === 'admin', JSON.stringify(a.body));
  check('response says verification not required', a.body.email_verification_required === false);
  const userA = (await q('SELECT * FROM users WHERE email = ?', [email('a')]))[0];
  const coA = userA.company_id;
  const subA = await subOf(coA);
  check('company + admin membership created', !!coA && (await q('SELECT role FROM user_companies WHERE user_id = ? AND company_id = ?', [userA.id, coA]))[0]?.role === 'admin');
  const days = (new Date(subA.trial_ends_at).getTime() - Date.now()) / 86400000;
  check('start trial of ~14 days', subA.status === 'trial' && days > 13.5 && days < 14.5, String(days));
  check('email_verified_at untouched (NULL) while the switch is off', userA.email_verified_at === null);
  check('no verification token and no e-mail queued while off', (await q('SELECT id FROM email_verifications WHERE user_id = ?', [userA.id])).length === 0
    && (await q("SELECT id FROM email_outbox WHERE to_email = ? AND type = 'verify_email'", [email('a')])).length === 0);
  const checkA = await api('GET', '/api/login/check', { cookie: a.cookie });
  check('/api/login/check has no email_unverified flag', checkA.status === 200 && checkA.body.user.email_unverified === undefined);
  const invOff = await api('POST', `/api/companies/${coA}/invite`, { cookie: a.cookie, json: { email: email('inv0'), role: 'technician' } });
  check('invite is NOT blocked by verification while off', invOff.status !== 403 || invOff.body.code !== 'email_not_verified', JSON.stringify(invOff.body));
  const dup = await api('POST', '/api/signup', { json: body('a'), ip: nextIp() });
  check('duplicate e-mail -> 409 email_exists', dup.status === 409 && dup.body.code === 'email_exists');
  const upper = await api('POST', '/api/signup', { json: body('a', { email: email('a').toUpperCase() }), ip: nextIp() });
  check('e-mail is normalised (upper-case duplicate -> 409)', upper.status === 409);

  // ------------------------------------------------------------------ 3. validation
  console.log('# 3. validation');
  const v = async (extra, ip = nextIp()) => api('POST', '/api/signup', { json: body('v' + Math.random().toString(36).slice(2, 7), extra), ip });
  const vv = async (patch) => {
    const b = body('v' + Math.random().toString(36).slice(2, 8));
    return api('POST', '/api/signup', { json: { ...b, ...patch }, ip: nextIp() });
  };
  void v;
  check('missing fields -> 400 missing_required_fields', (await vv({ company_name: '' })).body.code === 'missing_required_fields');
  for (const bad of ['plainaddress', 'a@b', 'a b@c.com', 'x@@y.com', '.a@b.com', 'a..b@c.com', 'a@b..com', 'a@-b.com', 'a@b.c1', `${'x'.repeat(65)}@b.com`, `a@${'d'.repeat(250)}.com`]) {
    const r = await vv({ email: bad });
    check(`invalid e-mail rejected: ${bad.slice(0, 30)}`, r.status === 400 && r.body.code === 'invalid_email', JSON.stringify(r.body));
  }
  for (const bad of ['x@mailinator.com', 'x@yopmail.com', 'x@example.com']) {
    const r = await vv({ email: bad });
    check(`disposable / reserved domain rejected: ${bad}`, r.status === 400 && r.body.code === 'email_not_allowed', JSON.stringify(r.body));
  }
  check('password too short -> 400 password_too_short', (await vv({ password: '1234567' })).body.code === 'password_too_short');
  check('8-char password is accepted', (await vv({ password: '12345678' })).status === 201);
  check('company name > 120 -> 400 invalid_request', (await vv({ company_name: 'x'.repeat(121) })).body.code === 'invalid_request');
  check('full name > 120 -> 400 invalid_request', (await vv({ full_name: 'x'.repeat(121) })).body.code === 'invalid_request');
  check('control characters in a name -> 400 invalid_request', (await vv({ full_name: 'Bad\u0000Name' })).body.code === 'invalid_request');
  check('password > 200 -> 400 invalid_request', (await vv({ password: 'p'.repeat(201) })).body.code === 'invalid_request');
  check('a normal 119-char company name is fine', (await vv({ company_name: 'c'.repeat(119) })).status === 201);

  // ------------------------------------------------------------------ 4. honeypot
  console.log('# 4. honeypot');
  resetAll();
  const hpMail = email('honey');
  const beforeUsers = (await q('SELECT COUNT(*) AS n FROM users'))[0].n;
  const beforeCos = (await q('SELECT COUNT(*) AS n FROM companies'))[0].n;
  const t0 = Date.now();
  const hp = await api('POST', '/api/signup', { json: { ...body('honey'), hp_website: 'http://spam.example' }, ip: '198.51.100.7' });
  check('honeypot -> looks like success (201, no session user)', hp.status === 201 && hp.body.success === true && hp.body.user === null);
  check('honeypot answer is delayed (constant-ish timing)', Date.now() - t0 >= 240);
  check('honeypot creates nothing', (await q('SELECT COUNT(*) AS n FROM users'))[0].n === beforeUsers
    && (await q('SELECT COUNT(*) AS n FROM companies'))[0].n === beforeCos
    && (await q('SELECT id FROM users WHERE email = ?', [hpMail])).length === 0);
  check('honeypot sets no session', !/connect\.sid|liftelo/i.test(hp.cookie) || (await api('GET', '/api/login/check', { cookie: hp.cookie })).status === 401);
  const blockedRows = await q("SELECT metadata FROM audit_logs WHERE action = 'signup_blocked' ORDER BY id DESC LIMIT 1");
  const meta = JSON.parse(blockedRows[0]?.metadata || '{}');
  check('blocked attempt audited: reason + 12-char IP hash + e-mail domain', meta.reason === 'honeypot' && /^[a-f0-9]{12}$/.test(meta.ip_hash) && meta.email_domain === 'signup.test', JSON.stringify(meta));
  check('audit holds no raw IP and no e-mail address', !JSON.stringify(blockedRows).includes('198.51.100.7') && !JSON.stringify(blockedRows).includes(hpMail));

  // ------------------------------------------------------------------ 5. rate limits
  console.log('# 5. rate limits');
  resetAll();
  const ipR = '198.51.100.20';
  const results = [];
  for (let i = 0; i < 6; i++) results.push((await api('POST', '/api/signup', { json: body(`rl${i}`), ip: ipR })).status);
  check('5 signups per IP per hour are fine, the 6th -> 429', results.slice(0, 5).every((s) => s === 201) && results[5] === 429, results.join(','));
  const rl = await api('POST', '/api/signup', { json: body('rl9'), ip: ipR });
  check('429 carries code too_many_attempts', rl.body.code === 'too_many_attempts');
  check('limited request created nothing', (await q('SELECT id FROM users WHERE email = ?', [email('rl9')])).length === 0);
  check('another IP is not affected', (await api('POST', '/api/signup', { json: body('rlother'), ip: nextIp() })).status === 201);
  const rlAudit = await q("SELECT metadata FROM audit_logs WHERE action = 'signup_blocked' AND metadata LIKE '%rate_limited%' ORDER BY id DESC LIMIT 1");
  check('rate-limit block is audited without the raw IP', rlAudit.length === 1 && !rlAudit[0].metadata.includes(ipR));

  resetAll();
  const statuses = [];
  for (let i = 0; i < 9; i++) statuses.push((await api('POST', '/api/signup', { json: body(`gb${i}`), ip: nextIp() })).status);
  check('global burst limit (8 / 10 min, any IP): 9th -> 429', statuses.slice(0, 8).every((s) => s === 201) && statuses[8] === 429, statuses.join(','));

  resetAll();
  const ipV = '198.51.100.30';
  let last = 0;
  for (let i = 0; i < 31; i++) last = (await api('POST', '/api/signup', { json: { company_name: '' }, ip: ipV })).status;
  check('30 attempts / IP / hour (even invalid ones); the 31st -> 429', last === 429, String(last));

  // ------------------------------------------------------------------ 6. verification ON
  console.log('# 6. e-mail verification ON');
  resetAll();
  process.env.REQUIRE_EMAIL_VERIFICATION = 'true';
  const b = await api('POST', '/api/signup', { json: body('b'), ip: nextIp() });
  check('signup works and says verification is required', b.status === 201 && b.body.email_verification_required === true, JSON.stringify(b.body));
  const userB = (await q('SELECT * FROM users WHERE email = ?', [email('b')]))[0];
  const coB = userB.company_id;
  check('user is NOT verified yet; company + trial exist', userB.email_verified_at === null && (await subOf(coB))?.status === 'trial');
  const tokB = await tokenFromOutbox(email('b'));
  check('verification e-mail queued in the outbox with a 64-hex token link', !!tokB);
  const ob = (await q("SELECT html, subject, company_id FROM email_outbox WHERE to_email = ? AND type = 'verify_email'", [email('b')]))[0];
  check('mail is in the signup language (en) and belongs to the new company', /Confirm/.test(ob.subject) && ob.company_id === coB);
  const verRow = (await q('SELECT * FROM email_verifications WHERE user_id = ?', [userB.id]))[0];
  check('only the sha256 hash is stored (never the raw token)', verRow.token_hash.length === 64 && verRow.token_hash !== tokB
    && (await q('SELECT id FROM email_verifications WHERE token_hash = ?', [tokB])).length === 0);
  const hoursLeft = (new Date(verRow.expires_at).getTime() - Date.now()) / 3600000;
  check('token expires in ~24 h', hoursLeft > 23 && hoursLeft < 25, String(hoursLeft));
  check('/api/login/check flags email_unverified (banner)', (await api('GET', '/api/login/check', { cookie: b.cookie })).body.user.email_unverified === true);
  check('/api/email-verification/status says required + not verified', JSON.stringify((await api('GET', '/api/email-verification/status', { cookie: b.cookie })).body) === '{"required":true,"verified":false}');

  const blocked = [
    ['invite', await api('POST', `/api/companies/${coB}/invite`, { cookie: b.cookie, json: { email: email('inv1'), role: 'technician' } })],
    ['create user', await api('POST', '/api/users', { cookie: b.cookie, json: { username: `u${tag}`, full_name: 'X Y', role: 'technician' } })],
    ['checkout', await api('POST', '/api/billing/checkout-session', { cookie: b.cookie, json: { plan_code: 'start' } })],
    ['activate plan', await api('POST', '/api/billing/activate-plan', { cookie: b.cookie, json: { plan_code: 'start' } })]
  ];
  for (const [name, r] of blocked) check(`${name} -> 403 email_not_verified while unverified`, r.status === 403 && r.body.code === 'email_not_verified', `${r.status} ${JSON.stringify(r.body)}`);
  check('reading + normal work are NOT blocked (locations list, create location)', (await api('GET', '/api/locations', { cookie: b.cookie })).status === 200);
  const loc = await api('POST', '/api/locations', { cookie: b.cookie, json: { name: `Loc ${tag}`, address: 'Street 1' } });
  check('creating a location still works for an unverified account', loc.status >= 200 && loc.status < 300, `${loc.status} ${JSON.stringify(loc.body)}`);
  check('billing/current stays readable', (await api('GET', '/api/billing/current', { cookie: b.cookie })).status === 200);

  // resend
  const bad = await api('POST', '/api/email-verification/verify', { json: { token: 'f'.repeat(64) } });
  check('unknown token -> 400 invalid_or_expired_token', bad.status === 400 && bad.body.code === 'invalid_or_expired_token');
  check('garbage token -> 400', (await api('POST', '/api/email-verification/verify', { json: { token: 'x' } })).status === 400
    && (await api('POST', '/api/email-verification/verify', { json: {} })).status === 400);
  check('resend requires a session', (await api('POST', '/api/email-verification/resend')).status === 401);
  const rs1 = await api('POST', '/api/email-verification/resend', { cookie: b.cookie });
  const tokB2 = await tokenFromOutbox(email('b'));
  check('resend -> 200 and a NEW link is queued', rs1.status === 200 && rs1.body.already_verified === false && tokB2 && tokB2 !== tokB);
  const old = await api('POST', '/api/email-verification/verify', { json: { token: tokB } });
  check('the older link stops working after a resend', old.status === 400);
  await api('POST', '/api/email-verification/resend', { cookie: b.cookie });
  await api('POST', '/api/email-verification/resend', { cookie: b.cookie });
  const rs4 = await api('POST', '/api/email-verification/resend', { cookie: b.cookie });
  check('resend is rate limited (3 per hour per user) -> 429 too_many_attempts', rs4.status === 429 && rs4.body.code === 'too_many_attempts', `${rs4.status}`);

  // expiry
  const tokExp = await tokenFromOutbox(email('b'));
  await q('UPDATE email_verifications SET expires_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE user_id = ? AND used_at IS NULL', [userB.id]);
  check('expired token -> 400 and user stays unverified', (await api('POST', '/api/email-verification/verify', { json: { token: tokExp } })).status === 400
    && (await q('SELECT email_verified_at FROM users WHERE id = ?', [userB.id]))[0].email_verified_at === null);

  // fresh token, parallel use, single use
  resetAll();
  const rs5 = await api('POST', '/api/email-verification/resend', { cookie: b.cookie });
  const tokOk = await tokenFromOutbox(email('b'));
  check('after expiry a resend gives a working token', rs5.status === 200 && !!tokOk && tokOk !== tokExp);
  const par = await Promise.all([1, 2, 3, 4].map(() => api('POST', '/api/email-verification/verify', { json: { token: tokOk } })));
  check('parallel use of one token: exactly ONE success', par.filter((r) => r.status === 200).length === 1 && par.filter((r) => r.status === 400).length === 3, par.map((r) => r.status).join(','));
  check('user is verified now', (await q('SELECT email_verified_at FROM users WHERE id = ?', [userB.id]))[0].email_verified_at !== null);
  check('the token cannot be used a second time', (await api('POST', '/api/email-verification/verify', { json: { token: tokOk } })).status === 400);
  check('banner flag is gone after verification', (await api('GET', '/api/login/check', { cookie: b.cookie })).body.user.email_unverified === undefined);
  const invOn = await api('POST', `/api/companies/${coB}/invite`, { cookie: b.cookie, json: { email: email('inv2'), role: 'technician' } });
  check('invite is allowed after verification (no email_not_verified)', invOn.body?.code !== 'email_not_verified', JSON.stringify(invOn.body));
  check('resend on a verified account is a harmless no-op', (await api('POST', '/api/email-verification/resend', { cookie: b.cookie })).body.already_verified === true);
  check('audit row email_verified exists', (await q("SELECT id FROM audit_logs WHERE action = 'email_verified' AND user_id = ?", [userB.id])).length === 1);

  // tenant isolation of verification
  const c = await api('POST', '/api/signup', { json: body('c'), ip: nextIp() });
  const userC = (await q('SELECT * FROM users WHERE email = ?', [email('c')]))[0];
  const tokC = await tokenFromOutbox(email('c'));
  const nBefore = (await q('SELECT COUNT(*) AS n FROM email_verifications WHERE user_id = ?', [userB.id]))[0].n;
  const rsC = await api('POST', '/api/email-verification/resend', { cookie: c.cookie });
  const tokC2 = await tokenFromOutbox(email('c'));
  check('resend creates tokens only for the caller', rsC.status === 200 && (await q('SELECT COUNT(*) AS n FROM email_verifications WHERE user_id = ?', [userB.id]))[0].n === nBefore
    && (await q("SELECT id FROM email_outbox WHERE type = 'verify_email' AND to_email = ? AND company_id = ?", [email('c'), userC.company_id])).length >= 2);
  check('C verifies only C (B stays as is, A untouched)', (await api('POST', '/api/email-verification/verify', { json: { token: tokC2 } })).status === 200
    && (await q('SELECT email_verified_at FROM users WHERE id = ?', [userC.id]))[0].email_verified_at !== null
    && (await q('SELECT email_verified_at FROM users WHERE id = ?', [userA.id]))[0].email_verified_at === null);
  void tokC;
  check('new company sees none of the other companies data', (await api('GET', '/api/locations', { cookie: c.cookie })).body.length === 0
    || (await api('GET', '/api/locations', { cookie: c.cookie })).body?.locations?.length === 0);

  // switch OFF again: unverified account A is not blocked
  process.env.REQUIRE_EMAIL_VERIFICATION = 'false';
  const offAgain = await api('POST', `/api/companies/${coA}/invite`, { cookie: a.cookie, json: { email: email('inv3'), role: 'technician' } });
  check('switch OFF again: unverified accounts are not blocked', offAgain.body?.code !== 'email_not_verified');
  check('switch OFF: no banner flag, status says not required', (await api('GET', '/api/login/check', { cookie: a.cookie })).body.user.email_unverified === undefined
    && JSON.stringify((await api('GET', '/api/email-verification/status', { cookie: a.cookie })).body) === '{"required":false,"verified":true}');

  // ------------------------------------------------------------------ 7. migration re-runnable
  console.log('# 7. migration');
  const sql = fs.readFileSync(path.join(BACKEND, 'migrations', '20261129_email_verification.sql'), 'utf8');
  const verifiedBefore = (await q('SELECT COUNT(*) AS n FROM users WHERE email_verified_at IS NULL'))[0].n;
  const conn = await require(path.join(BACKEND, 'node_modules', 'mysql2', 'promise')).createConnection({
    host: cfg.host, port: Number(cfg.port), user: cfg.user, password: cfg.password, database: cfg.name, multipleStatements: true
  });
  let rerun = true;
  try { await conn.query(sql); await conn.query(sql); } catch (err) { rerun = false; console.log(err.message); }
  await conn.end();
  check('migration runs twice without error', rerun);
  check('re-running does NOT mark unverified users as verified', (await q('SELECT COUNT(*) AS n FROM users WHERE email_verified_at IS NULL'))[0].n === verifiedBefore);

  // ------------------------------------------------------------------ 8. checkout with a mocked Stripe client
  console.log('# 8. checkout (mocked Stripe)');
  process.env.STRIPE_SECRET_KEY = 'sk_test_mock_only';
  const calls = { customers: [], sessions: [] };
  const mock = {
    customers: { create: async (p) => { calls.customers.push(p); return { id: `cus_mock_${calls.customers.length}` }; } },
    checkout: { sessions: { create: async (p) => { calls.sessions.push(p); return { id: `cs_mock_${calls.sessions.length}`, url: `https://checkout.mock/${calls.sessions.length}` }; } } },
    billingPortal: { sessions: { create: async () => ({ url: 'https://portal.mock/' }) } },
    subscriptions: { update: async () => ({}) }
  };
  stripeBilling.getStripeClient = () => mock;

  // company D: admin + technician, trial running (default 14 days)
  const dReg = await api('POST', '/api/signup', { json: body('d'), ip: nextIp() });
  const userD = (await q('SELECT * FROM users WHERE email = ?', [email('d')]))[0];
  const coD = userD.company_id;
  const techEmail = email('techd');
  const techRes = await q(
    `INSERT INTO users (username, password, password_hash, role, full_name, company_id, email, is_active, is_verified, global_role)
     VALUES (?, ?, ?, 'technician', 'Tech D', ?, ?, 1, 1, 'user')`, [`techd-${tag}`, hash, hash, coD, techEmail]);
  await q("INSERT INTO user_companies (user_id, company_id, role) VALUES (?, ?, 'technician')", [techRes.insertId, coD]);
  const techCookie = await login(techEmail, pw);
  const dEnds = new Date((await subOf(coD)).trial_ends_at).getTime();

  const plans = await api('GET', '/api/billing/plans', { cookie: dReg.cookie });
  const starter = plans.body.find((p) => p.code === 'start');
  const dbPrices = (await q("SELECT price_cents FROM subscription_plans WHERE is_active = 1 ORDER BY price_cents ASC, id ASC")).map((r) => r.price_cents);
  check('plans: only the 4 active plans start / standard / premium / enterprise, prices from the DB ascending, enterprise not self-serve',
    JSON.stringify(plans.body.map((p) => p.code)) === JSON.stringify(['start', 'standard', 'premium', 'enterprise'])
    && JSON.stringify(plans.body.map((p) => p.price_cents)) === JSON.stringify(dbPrices) && plans.body.find((p) => p.code === 'enterprise').self_serve === false,
    plans.body.map((p) => p.price_cents).join(','));
  check('plans: checkout_available true only for a plan WITH a price id, price ids are never exposed',
    starter.checkout_available === true && plans.body.filter((p) => p.code !== 'start').every((p) => p.checkout_available === false)
    && !JSON.stringify(plans.body).includes('price_test_') && !plans.body.some((p) => 'stripe_price_id' in p));
  delete process.env.STRIPE_SECRET_KEY;
  check('plans: no Stripe key -> checkout_available false everywhere (friendly state in the UI)', (await api('GET', '/api/billing/plans', { cookie: dReg.cookie })).body.every((p) => p.checkout_available === false));
  const noKey = await api('POST', '/api/billing/checkout-session', { cookie: dReg.cookie, json: { plan_code: 'start' } });
  check('checkout without Stripe key -> 503 billing_unavailable (friendly, no crash)', noKey.status === 503 && noKey.body.code === 'billing_unavailable');
  process.env.STRIPE_SECRET_KEY = 'sk_test_mock_only';

  check('technician cannot start a checkout (403)', (await api('POST', '/api/billing/checkout-session', { cookie: techCookie, json: { plan_code: 'start' } })).status === 403);
  check('plan without price id -> 400 billing_plan_not_available', (await api('POST', '/api/billing/checkout-session', { cookie: dReg.cookie, json: { plan_code: 'standard' } })).body.code === 'billing_plan_not_available');
  check('unknown plan -> 404 plan_not_found', (await api('POST', '/api/billing/checkout-session', { cookie: dReg.cookie, json: { plan_code: 'nope' } })).body.code === 'plan_not_found');

  const ck1 = await api('POST', '/api/billing/checkout-session', { cookie: dReg.cookie, json: { plan_code: 'start' } });
  const s1 = calls.sessions[0];
  check('running trial: 200 + url', ck1.status === 200 && ck1.body.url === 'https://checkout.mock/1', JSON.stringify(ck1.body));
  check('running trial: trial_end = existing trial end, NO trial_period_days (no fresh trial)',
    s1.subscription_data?.trial_end === Math.ceil(dEnds / 1000) && !('trial_period_days' in (s1.subscription_data || {})));
  check('session is tied to the caller company (metadata, client_reference_id, customer metadata)',
    s1.metadata.company_id === String(coD) && s1.client_reference_id === String(coD) && calls.customers[0].metadata.company_id === String(coD));
  check('uses the plan price id, success/cancel urls on APP_URL', s1.line_items[0].price === `price_test_${tag}` && s1.success_url.startsWith('https://staging.example.test/'));
  check('customer id is stored for the company only', (await subOf(coD)).stripe_customer_id === 'cus_mock_1' && (await subOf(coA)).stripe_customer_id === null);

  await q("UPDATE company_subscriptions SET trial_ends_at = DATE_ADD(NOW(), INTERVAL 10 HOUR) WHERE company_id = ?", [coD]);
  await api('POST', '/api/billing/checkout-session', { cookie: dReg.cookie, json: { plan_code: 'start' } });
  const s2 = calls.sessions[1];
  check('< 48 h left: trial_end moved to now + 48 h (Stripe minimum), second checkout reuses the customer',
    s2.subscription_data.trial_end * 1000 >= Date.now() + 47.9 * 3600000 && calls.customers.length === 1 && s2.customer === 'cus_mock_1');

  await q("UPDATE company_subscriptions SET trial_ends_at = DATE_SUB(NOW(), INTERVAL 1 DAY) WHERE company_id = ?", [coD]);
  const lockedState = await api('GET', '/api/billing/current', { cookie: dReg.cookie });
  check('expired trial: account is locked (read-only) but billing stays reachable', lockedState.body.access.locked === true && lockedState.body.access.reason === 'trial_expired');
  check('expired trial: writes are 402 subscription_locked', (await api('POST', '/api/locations', { cookie: dReg.cookie, json: { name: 'x', address: 'y' } })).status === 402);
  check('expired trial: data export still allowed', (await api('GET', '/api/company/export/check', { cookie: dReg.cookie })).status === 200);
  await api('POST', '/api/billing/checkout-session', { cookie: dReg.cookie, json: { plan_code: 'start' } });
  const s3 = calls.sessions[2];
  check('expired trial: NO trial at all (charged immediately)', s3 && !('subscription_data' in s3) && !JSON.stringify(s3).includes('trial'), JSON.stringify(s3));

  await q("UPDATE company_subscriptions SET status = 'canceled' WHERE company_id = ?", [coD]);
  await api('POST', '/api/billing/checkout-session', { cookie: dReg.cookie, json: { plan_code: 'start' } });
  check('canceled company re-subscribing: no trial', calls.sessions[3] && !('subscription_data' in calls.sessions[3]));

  await q("UPDATE company_subscriptions SET status = 'active', stripe_subscription_id = 'sub_mock_1' WHERE company_id = ?", [coD]);
  const sessionsBefore = calls.sessions.length;
  const dup2 = await api('POST', '/api/billing/checkout-session', { cookie: dReg.cookie, json: { plan_code: 'start' } });
  check('live Stripe subscription -> 409 already_subscribed, no second session', dup2.status === 409 && dup2.body.code === 'already_subscribed' && calls.sessions.length === sessionsBefore);

  // isolation: company A is on trial; its checkout must not be influenced by D
  const aCk = await api('POST', '/api/billing/checkout-session', { cookie: a.cookie, json: { plan_code: 'start' } });
  const sA = calls.sessions[calls.sessions.length - 1];
  check('another company: own trial end and own customer (no cross-tenant data)', aCk.status === 200
    && sA.subscription_data.trial_end === Math.ceil(new Date(subA.trial_ends_at).getTime() / 1000) && sA.metadata.company_id === String(coA));
  check('anonymous checkout -> 401', (await api('POST', '/api/billing/checkout-session', { json: { plan_code: 'start' } })).status === 401);
  check('webhook-less paths untouched: activate-plan without payment is still 409 payment_required',
    (await api('POST', '/api/billing/activate-plan', { cookie: a.cookie, json: { plan_code: 'standard' } })).status === 409);

  // ------------------------------------------------------------------ 9. superadmin visibility
  console.log('# 9. superadmin signup counts');
  const saEmail = email('sa');
  const sa = await q(`INSERT INTO users (username, password, password_hash, role, full_name, company_id, email, is_active, is_verified, global_role)
                      VALUES (?, ?, ?, 'admin', 'Super', NULL, ?, 1, 1, 'superadmin')`, [`sa-${tag}`, hash, hash, saEmail]);
  void sa;
  const saCookie = await login(saEmail, pw);
  const stats = await api('GET', '/api/superadmin/stats', { cookie: saCookie });
  const expectedSignups = (await q("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'signup' AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)"))[0].n;
  check('superadmin stats include signups last 7 / 30 days + blocked', stats.status === 200 && stats.body.signups?.last_7_days === Number(expectedSignups)
    && stats.body.signups.last_30_days >= stats.body.signups.last_7_days && stats.body.signups.blocked_last_7_days >= 1, JSON.stringify(stats.body.signups));
  check('company admin cannot read superadmin stats (403)', (await api('GET', '/api/superadmin/stats', { cookie: a.cookie })).status === 403);
  check('anonymous cannot read superadmin stats', [401, 403].includes((await api('GET', '/api/superadmin/stats')).status));
  check('new signups are visible in the superadmin company list', (await api('GET', '/api/superadmin/companies', { cookie: saCookie })).body.some((co) => co.id === coA && co.subscription_status === 'trial'));

  console.log(`\n${passed} passed, ${failed} failed`);
  try { await db.end(); } catch { /* ignore */ }
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error('crashed:', err); process.exit(1); });
