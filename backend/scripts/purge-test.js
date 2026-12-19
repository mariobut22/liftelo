#!/usr/bin/env node
/*
 * Purge test: "Izbrisi KOMPLETNO" for a company (POST /api/superadmin/companies/:id/purge), for a user account without any membership
 * (POST /api/superadmin/users/purge) and the manual script scripts/purge-company.js, against a THROWAWAY MySQL/MariaDB.
 * Same setup/refusal rules as signup-flow-test.js (database "tt" / "*_test" on localhost, FRESH database, ALL migrations applied):
 *
 *   TENANT_TEST_DB_HOST=127.0.0.1 TENANT_TEST_DB_PORT=3811 TENANT_TEST_DB_USER=root TENANT_TEST_DB_NAME=tt \
 *   node backend/scripts/purge-test.js
 *
 * Proves: the company purge removes ALL data (every table with a company_id column is empty for it, files included), users that belong only
 * to it vanish with identities / sessions / tokens / notifications / invitations / consents, the SAME e-mail can register again through
 * /api/signup, a user in two companies stays (detached), the other company is untouched; refusals (wrong password / phrase / reason,
 * non-superadmin, live Stripe subscription); the account purge works only without memberships and refuses superadmins and members; the
 * audit rows stay without personal data; the manual script still works (dry-run, refusals, execute).
 */
'use strict';

process.env.BETA_MODE = process.env.BETA_MODE || 'false'; // these tests assert the regular billing rules (trial expiry, locking, plan gating); beta-mode-test.js covers BETA_MODE=true

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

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
const PORT = Number(process.env.TENANT_TEST_PORT || 3574);
Object.assign(process.env, {
  DB_HOST: cfg.host, DB_PORT: cfg.port, DB_USER: cfg.user, DB_PASSWORD: cfg.password, DB_NAME: cfg.name,
  SESSION_SECRET: 'purge-test-secret', PORT: String(PORT), NODE_ENV: 'test', EMAIL_WORKER_ENABLED: 'false',
  MULTI_COMPANY_ENABLED: 'false', LEGAL_ACCEPTANCE_ENABLED: 'false', APP_URL: 'https://staging.example.test',
  SIGNUP_MAX_PER_IP_PER_HOUR: '50', SIGNUP_MAX_PER_10_MIN_GLOBAL: '80', SIGNUP_MAX_ATTEMPTS_PER_IP_PER_HOUR: '300'
});
delete process.env.REQUIRE_EMAIL_VERIFICATION;
delete process.env.STRIPE_SECRET_KEY;

const BACKEND = path.join(__dirname, '..');
const bcrypt = require(path.join(BACKEND, 'node_modules', 'bcrypt'));
const db = require(path.join(BACKEND, 'db'));
const purgeLib = require(path.join(BACKEND, 'utils', 'purgeCompany'));

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) { passed++; console.log(`  ok    ${name}`); } else { failed++; console.log(`  FAIL  ${name} ${detail}`); }
};

const BASE = `http://127.0.0.1:${PORT}`;
let ipCounter = 10;
const nextIp = () => `203.0.113.${ipCounter++}`;
async function api(method, url, { cookie, json } = {}) {
  const headers = { 'x-forwarded-for': nextIp() };
  if (cookie) headers.cookie = cookie;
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

const PHRASE = 'IZBRISI KOMPLETNO';

async function main() {
  const tag = Date.now().toString(36);
  const pw = 'Purge-pass-123';
  const hash = await bcrypt.hash(pw, 4);
  const q = async (sql, params = []) => (await db.query(sql, params))[0];
  const email = (name) => `${name}-${tag}@purge.test`;

  const [plan] = await q("SELECT id FROM subscription_plans WHERE code = 'starter' LIMIT 1");
  const mkUser = async (name, { role = 'admin', global = 'user', companyId = null } = {}) => (await q(
    `INSERT INTO users (username, password, password_hash, role, full_name, company_id, email, is_active, is_verified, global_role, email_verified_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, NOW())`,
    [email(name), hash, hash, role, `Name ${name}`, companyId, email(name), global]
  )).insertId;
  const mkCompany = async (name, { status = 'active', stripeSub = null } = {}) => {
    const id = (await q('INSERT INTO companies (name) VALUES (?)', [`Co ${name} ${tag}`])).insertId;
    await q('INSERT INTO company_subscriptions (company_id, plan_id, status, stripe_subscription_id) VALUES (?, ?, ?, ?)', [id, plan.id, status, stripeSub]);
    return id;
  };
  const member = (userId, companyId, role = 'admin') => q('INSERT INTO user_companies (user_id, company_id, role) VALUES (?, ?, ?)', [userId, companyId, role]);

  // ---------------------------------------------------------------- fixtures
  const saId = await mkUser('sa', { global: 'superadmin' });
  const coA = await mkCompany('A');
  const coB = await mkCompany('B');
  const coS = await mkCompany('S', { status: 'active', stripeSub: `sub_${tag}` });
  const adminA = await mkUser('admin-a', { companyId: coA });
  const techA = await mkUser('tech-a', { role: 'technician', companyId: coA });
  const shared = await mkUser('shared', { companyId: coA });
  const adminB = await mkUser('admin-b', { companyId: coB });
  const adminS = await mkUser('admin-s', { companyId: coS });
  await member(adminA, coA); await member(techA, coA, 'technician'); await member(shared, coA); await member(shared, coB);
  await member(adminB, coB); await member(adminS, coS);
  await q("INSERT INTO user_identities (user_id, provider, provider_sub, email_at_link_time) VALUES (?, 'google', ?, ?)", [adminA, `g-${tag}-a`, email('admin-a')]);
  await q("INSERT INTO user_identities (user_id, provider, provider_sub, email_at_link_time) VALUES (?, 'google', ?, ?)", [shared, `g-${tag}-sh`, email('shared')]);
  await q("INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 1 DAY))", [adminA, `r${tag}`]).catch(() => {});
  await q("INSERT INTO email_verifications (user_id, token_hash, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 1 DAY))", [adminA, `v${tag}`.padEnd(64, '0')]);
  await q("INSERT INTO notifications (user_id, type, title, message) VALUES (?, 'x', 't', 'm'), (?, 'x', 't', 'm')", [adminA, shared]);
  await q("INSERT INTO invitations (email, company_id, role, token, expires_at) VALUES (?, ?, 'viewer', ?, DATE_ADD(NOW(), INTERVAL 1 DAY))", [email('techA-invite'), coB, `tok-${tag}`]);
  await q("INSERT INTO invitations (email, company_id, role, token, expires_at) VALUES (?, ?, 'viewer', ?, DATE_ADD(NOW(), INTERVAL 1 DAY))", [email('tech-a'), coB, `tok2-${tag}`]);

  // generic filler: ONE row in every table that has a company_id column (parents first), so "all tables empty afterwards" is meaningful
  const ids = {};
  const parent = { location_id: 'locations', elevator_id: 'elevators', intervention_id: 'interventions', finding_id: 'findings', work_order_id: 'work_orders',
    project_id: 'projects', project_section_id: 'project_sections', task_id: 'project_tasks', recurrence_id: 'work_order_recurrences', visit_id: 'rms_visits',
    rms_visit_id: 'rms_visits', plan_id: 'subscription_plans' };
  const tables = (await q("SELECT DISTINCT TABLE_NAME AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'company_id'")).map((r) => r.n);
  const order = [...purgeLib.COMPANY_TABLES.map((x) => x.name)].reverse();
  const fillTables = ['locations', 'elevators', ...order.filter((n) => !['locations', 'elevators'].includes(n))];
  async function fill(table, companyId, userId) {
    const cols = await q(
      `SELECT COLUMN_NAME AS c, CHARACTER_MAXIMUM_LENGTH AS len, DATA_TYPE AS t, COLUMN_TYPE AS ct, IS_NULLABLE AS nul, COLUMN_DEFAULT AS d, EXTRA AS e FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [table]);
    const names = []; const vals = [];
    for (const col of cols) {
      if (/auto_increment|GENERATED/i.test(col.e)) continue;
      let v;
      if (col.c === 'company_id') v = companyId;
      else if (parent[col.c] && ids[`${companyId}:${parent[col.c]}`]) v = ids[`${companyId}:${parent[col.c]}`];
      else if (/user|_by$/.test(col.c) && /int/.test(col.t)) v = userId;
      else if (col.d !== null && col.nul === 'YES') continue;
      else if (col.nul === 'YES') continue;
      else if (col.d !== null) continue;
      else if (/int|decimal|float|double/.test(col.t)) v = 1;
      else if (col.t === 'enum') v = /'([^']*)'/.exec(col.ct)[1];
      else if (/date|time/.test(col.t)) v = new Date();
      else if (col.t === 'json') v = '{}';
      else v = `${col.c}-${tag}-${companyId}`.slice(0, Math.min(40, col.len || 40));
      names.push(`\`${col.c}\``); vals.push(v);
    }
    const res = await q(`INSERT INTO \`${table}\` (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`, vals);
    ids[`${companyId}:${table}`] = res.insertId;
  }
  const uncovered = new Set();
  async function fillCompany(companyId, userId) {
    for (const table of fillTables) {
      if (!tables.includes(table)) {
        // joined tables without a company_id column
        if (!['project_users', 'project_task_users', 'project_sections', 'project_tasks'].includes(table)) continue;
      }
      try {
        if (tables.includes(table)) {
          const [{ c }] = await q(`SELECT COUNT(*) AS c FROM \`${table}\` WHERE company_id = ?`, [companyId]);
          if (Number(c) > 0) continue;
        }
        await fill(table, companyId, userId);
      } catch (err) { uncovered.add(`${table}: ${err.code || err.message}`); }
    }
  }
  // project tree first (no company_id on sections/tasks)
  await fillCompany(coA, adminA);
  await fillCompany(coB, adminB);
  const withData = async (companyId) => {
    const out = {};
    for (const t of tables) {
      if (['users', 'user_companies', 'companies', 'audit_logs'].includes(t)) continue; // audit_logs: logins/refusals add rows during the test
      out[t] = Number((await q(`SELECT COUNT(*) AS c FROM \`${t}\` WHERE company_id = ?`, [companyId]))[0].c);
    }
    return out;
  };
  const beforeA = await withData(coA);
  const beforeB = await withData(coB);
  const filledA = Object.entries(beforeA).filter(([, n]) => n > 0).length;
  console.log(`  info  filled ${filledA} of ${Object.keys(beforeA).length} company tables for company A; not filled: ${[...uncovered].join('; ') || 'none'}`);
  check('fixture covers (nearly) all company tables', filledA >= Object.keys(beforeA).length - 3, [...uncovered].join('; '));
  // files of A and B on disk (real upload folder names, "<companyId>-" prefix = ownership)
  const upl = path.join(BACKEND, 'uploads', 'signatures');
  fs.mkdirSync(upl, { recursive: true });
  const fileA = path.join(upl, `${coA}-purgetest-${tag}.png`);
  const fileB = path.join(upl, `${coB}-purgetest-${tag}.png`);
  fs.writeFileSync(fileA, 'x'); fs.writeFileSync(fileB, 'x');

  const require_ = (p) => require(path.join(BACKEND, p));
  const signupRouter = require_('routes/signup');
  require(path.join(BACKEND, 'index.js'));
  await new Promise((r) => setTimeout(r, 1500));
  signupRouter._resetLimits();

  const saCookie = await login(email('sa'), pw);
  const adminACookie = await login(email('admin-a'), pw);
  const techACookie = await login(email('tech-a'), pw);
  check('admin A session works before the purge', (await api('GET', '/api/login/check', { cookie: adminACookie })).status === 200);

  // ---------------------------------------------------------------- company: preview + refusals
  console.log('# company purge: preview and refusals');
  const pv = await api('GET', `/api/superadmin/companies/${coA}/purge-preview`, { cookie: saCookie });
  check('preview 200 with counts, users deleted/kept, phrase', pv.status === 200 && pv.body.confirm_phrase === PHRASE && pv.body.users_deleted === 2 && pv.body.users_kept === 1
    && pv.body.rows_total > 5 && pv.body.can_purge === true && pv.body.files >= 1, JSON.stringify(pv.body).slice(0, 300));
  check('preview exposes no e-mail addresses', !JSON.stringify(pv.body).includes('@'));
  check('preview for the live-Stripe company says can_purge=false', (await api('GET', `/api/superadmin/companies/${coS}/purge-preview`, { cookie: saCookie })).body.blockers?.subscription_active === true);
  check('preview unknown company 404', (await api('GET', '/api/superadmin/companies/99999999/purge-preview', { cookie: saCookie })).status === 404);
  const good = { reason: 'test purge of company A', password: pw, confirm: PHRASE };
  const post = (id, json, cookie = saCookie) => api('POST', `/api/superadmin/companies/${id}/purge`, { cookie, json });
  check('anonymous -> 401/403', [401, 403].includes((await api('POST', `/api/superadmin/companies/${coA}/purge`, { json: good })).status));
  check('company admin -> 403', (await post(coA, good, adminACookie)).status === 403);
  check('company admin preview -> 403', (await api('GET', `/api/superadmin/companies/${coA}/purge-preview`, { cookie: adminACookie })).status === 403);
  check('wrong password -> 403 invalid_password', (await post(coA, { ...good, password: 'nope-nope-1' })).body.code === 'invalid_password');
  check('wrong phrase -> 400 confirmation_mismatch', (await post(coA, { ...good, confirm: 'izbrisi' })).body.code === 'confirmation_mismatch');
  check('company NAME is not accepted as phrase', (await post(coA, { ...good, confirm: `Co A ${tag}` })).body.code === 'confirmation_mismatch');
  check('short reason -> 400 reason_required', (await post(coA, { ...good, reason: 'x' })).body.code === 'reason_required');
  check('missing password -> 400 password_required', (await post(coA, { ...good, password: '' })).body.code === 'password_required');
  check('unknown company -> 404', (await post(99999999, good)).status === 404);
  const stripeTry = await post(coS, good);
  check('live Stripe subscription -> 409 subscription_active', stripeTry.status === 409 && stripeTry.body.code === 'subscription_active', JSON.stringify(stripeTry.body));
  check('nothing was deleted by the refusals', JSON.stringify(await withData(coA)) === JSON.stringify(beforeA)
    && (await q('SELECT id FROM companies WHERE id IN (?, ?)', [coA, coS])).length === 2);
  const saCompany = await mkCompany('SA-member');
  void saCompany;

  // ---------------------------------------------------------------- company: purge A
  console.log('# company purge: success');
  const r = await post(coA, good);
  check('purge A -> 200', r.status === 200 && r.body.success === true && r.body.users_deleted === 2 && r.body.users_kept === 1 && r.body.files_removed >= 1, JSON.stringify(r.body));
  const afterA = await withData(coA);
  check('EVERY table with a company_id column is empty for A', Object.values(afterA).every((n) => n === 0), JSON.stringify(Object.entries(afterA).filter(([, n]) => n > 0)));
  check('audit_logs of A are gone as well', (await q('SELECT 1 FROM audit_logs WHERE company_id = ?', [coA])).length === 0);
  check('company row + subscription gone', (await q('SELECT id FROM companies WHERE id = ?', [coA])).length === 0);
  check('no membership rows left for A', (await q('SELECT 1 FROM user_companies WHERE company_id = ?', [coA])).length === 0);
  check('exclusive users deleted (admin + technician)', (await q('SELECT id FROM users WHERE id IN (?, ?)', [adminA, techA])).length === 0);
  check('their Google identity, tokens, notifications are gone', (await q('SELECT 1 FROM user_identities WHERE user_id = ? OR provider_sub = ?', [adminA, `g-${tag}-a`])).length === 0
    && (await q('SELECT 1 FROM email_verifications WHERE user_id = ?', [adminA])).length === 0
    && (await q('SELECT 1 FROM password_resets WHERE user_id = ?', [adminA])).length === 0
    && (await q('SELECT 1 FROM notifications WHERE user_id = ?', [adminA])).length === 0);
  check('invitations to their e-mail (even in another company) are gone', (await q('SELECT 1 FROM invitations WHERE LOWER(email) = ?', [email('tech-a')])).length === 0
    && (await q('SELECT 1 FROM invitations WHERE LOWER(email) = ?', [email('techA-invite')])).length === 1);
  check('their sessions are gone (old cookies -> 401)', (await api('GET', '/api/login/check', { cookie: adminACookie })).status === 401
    && (await api('GET', '/api/login/check', { cookie: techACookie })).status === 401);
  check('files of A deleted, files of B kept', !fs.existsSync(fileA) && fs.existsSync(fileB));
  const sharedRow = (await q('SELECT id, company_id FROM users WHERE id = ?', [shared]))[0];
  check('user in two companies stays: account, Google identity, notifications, membership of B',
    !!sharedRow && sharedRow.company_id === null
    && (await q('SELECT company_id FROM user_companies WHERE user_id = ?', [shared])).map((x) => x.company_id).join() === String(coB)
    && (await q('SELECT 1 FROM user_identities WHERE user_id = ?', [shared])).length === 1
    && (await q('SELECT 1 FROM notifications WHERE user_id = ?', [shared])).length === 1);
  const nowB = await withData(coB);
  check('company B untouched (rows in every table - only the invitation addressed to a deleted user is gone - company, admin, subscription)',
    JSON.stringify({ ...nowB, invitations: nowB.invitations + 1 }) === JSON.stringify(beforeB)
    && (await q('SELECT 1 FROM users WHERE id = ?', [adminB])).length === 1 && (await q('SELECT 1 FROM company_subscriptions WHERE company_id = ?', [coB])).length === 1,
    JSON.stringify(Object.entries(nowB).filter(([k, n]) => n !== beforeB[k])));
  const audit = (await q("SELECT * FROM audit_logs WHERE action = 'superadmin_purge_company' ORDER BY id DESC LIMIT 1"))[0];
  const meta = audit ? (typeof audit.metadata === 'string' ? JSON.parse(audit.metadata) : audit.metadata) : null;
  check('audit row stays: company_id NULL, who/why/counts, no e-mail addresses', !!audit && audit.company_id === null && audit.user_id === saId && meta.purged_company_id === coA
    && meta.reason === good.reason && meta.rows_total > 0 && meta.users_deleted === 2 && !JSON.stringify(audit).includes('@'), JSON.stringify(audit));
  check('company-scoped audit rows of A are gone', (await q('SELECT 1 FROM audit_logs WHERE company_id = ?', [coA])).length === 0);
  const again = await post(coA, good);
  check('second purge of the same company -> 404', again.status === 404);

  // ---------------------------------------------------------------- the SAME e-mail registers again
  console.log('# same e-mail can register again');
  signupRouter._resetLimits();
  const reg = await api('POST', '/api/signup', { json: { company_name: `Again ${tag}`, full_name: 'Again', email: email('admin-a'), password: pw, language: 'en' } });
  check('signup with the purged e-mail -> 201', reg.status === 201 && reg.body.success === true, JSON.stringify(reg.body));
  const reUser = (await q('SELECT id FROM users WHERE email = ?', [email('admin-a')]))[0];
  check('new account is brand new (no old identity)', !!reUser && reUser.id !== adminA && (await q('SELECT 1 FROM user_identities WHERE user_id = ?', [reUser.id])).length === 0);

  // ---------------------------------------------------------------- Stripe canceled -> allowed
  console.log('# canceled Stripe subscription allows the purge');
  await q("UPDATE company_subscriptions SET status = 'canceled' WHERE company_id = ?", [coS]);
  const stripeOk = await post(coS, good);
  check('canceled subscription -> purge allowed (no Stripe call)', stripeOk.status === 200, JSON.stringify(stripeOk.body));
  check('company S gone with its admin', (await q('SELECT 1 FROM companies WHERE id = ?', [coS])).length === 0 && (await q('SELECT 1 FROM users WHERE id = ?', [adminS])).length === 0);

  // ---------------------------------------------------------------- user account purge
  console.log('# user account purge');
  const orphan = await mkUser('orphan'); // registered (e.g. Google) but never finished onboarding: no membership
  await q("INSERT INTO user_identities (user_id, provider, provider_sub, email_at_link_time) VALUES (?, 'google', ?, ?)", [orphan, `g-${tag}-o`, email('orphan')]);
  await q("INSERT INTO notifications (user_id, type, title, message) VALUES (?, 'x', 't', 'm')", [orphan]);
  await q("INSERT INTO legal_acceptances (user_id, company_id, document, version, method) VALUES (?, NULL, 'terms', '1', 'signup')", [orphan]).catch(() => {});
  await q("INSERT INTO invitations (email, company_id, role, token, expires_at) VALUES (?, ?, 'viewer', ?, DATE_ADD(NOW(), INTERVAL 1 DAY))", [email('orphan'), coB, `tok3-${tag}`]);
  const orphanCookie = await login(email('orphan'), pw).catch(() => null);
  const upv = (e) => api('GET', `/api/superadmin/users/purge-preview?email=${encodeURIComponent(e)}`, { cookie: saCookie });
  const upost = (json, cookie = saCookie) => api('POST', '/api/superadmin/users/purge', { cookie, json });
  const ugood = { email: email('orphan').toUpperCase(), reason: 'test purge of account', password: pw, confirm: PHRASE };
  const opv = await upv(email('orphan'));
  check('preview of orphan: can_purge, counts, no memberships', opv.status === 200 && opv.body.found && opv.body.can_purge === true && opv.body.memberships === 0 && opv.body.rows_total >= 3, JSON.stringify(opv.body));
  check('preview of unknown e-mail: found=false', (await upv(email('nobody'))).body.found === false);
  check('preview of superadmin: can_purge=false', (await upv(email('sa'))).body.can_purge === false && (await upv(email('sa'))).body.is_superadmin === true);
  check('preview of a member: can_purge=false', (await upv(email('admin-b'))).body.can_purge === false && (await upv(email('admin-b'))).body.blocked_by === 'user_has_membership');
  check('preview invalid e-mail -> 400', (await upv('not-an-email')).status === 400);
  check('preview as company admin -> 403', (await api('GET', `/api/superadmin/users/purge-preview?email=${encodeURIComponent(email('orphan'))}`, { cookie: await login(email('admin-b'), pw) })).status === 403);
  check('superadmin cannot be deleted (403 cannot_target_superadmin)', (await upost({ ...ugood, email: email('sa') })).body.code === 'cannot_target_superadmin'
    && (await q('SELECT 1 FROM users WHERE id = ?', [saId])).length === 1);
  const memberTry = await upost({ ...ugood, email: email('admin-b') });
  check('user with a membership -> 409 user_has_membership', memberTry.status === 409 && memberTry.body.code === 'user_has_membership'
    && (await q('SELECT 1 FROM users WHERE id = ?', [adminB])).length === 1);
  check('shared user (membership of B) -> 409', (await upost({ ...ugood, email: email('shared') })).body.code === 'user_has_membership');
  check('unknown e-mail -> 404 user_not_found', (await upost({ ...ugood, email: email('nobody') })).status === 404);
  check('wrong password -> 403', (await upost({ ...ugood, password: 'nope-nope-1' })).body.code === 'invalid_password');
  check('wrong phrase -> 400', (await upost({ ...ugood, confirm: 'IZBRISI' })).body.code === 'confirmation_mismatch');
  check('short reason -> 400', (await upost({ ...ugood, reason: '' })).body.code === 'reason_required');
  check('invalid e-mail -> 400', (await upost({ ...ugood, email: 'nope' })).status === 400);
  check('company admin cannot use it (403)', (await upost(ugood, await login(email('admin-b'), pw))).status === 403);
  check('orphan still exists after all refusals', (await q('SELECT 1 FROM users WHERE id = ?', [orphan])).length === 1);
  const done = await upost(ugood);
  check('purge of the orphan (e-mail in any case) -> 200', done.status === 200 && done.body.success === true, JSON.stringify(done.body));
  check('orphan account, identity, notifications, consents, invitations gone',
    (await q('SELECT 1 FROM users WHERE id = ?', [orphan])).length === 0
    && (await q('SELECT 1 FROM user_identities WHERE user_id = ? OR provider_sub = ?', [orphan, `g-${tag}-o`])).length === 0
    && (await q('SELECT 1 FROM notifications WHERE user_id = ?', [orphan])).length === 0
    && (await q('SELECT 1 FROM legal_acceptances WHERE user_id = ?', [orphan])).length === 0
    && (await q('SELECT 1 FROM invitations WHERE LOWER(email) = ?', [email('orphan')])).length === 0);
  check('orphan session is gone', orphanCookie ? (await api('GET', '/api/login/check', { cookie: orphanCookie })).status === 401 : true);
  const uaudit = (await q("SELECT * FROM audit_logs WHERE action = 'superadmin_purge_user' ORDER BY id DESC LIMIT 1"))[0];
  check('user purge audit row: company_id NULL, who/why, no e-mail', !!uaudit && uaudit.company_id === null && uaudit.user_id === saId && !JSON.stringify(uaudit).includes('@'), JSON.stringify(uaudit));
  signupRouter._resetLimits();
  const reg2 = await api('POST', '/api/signup', { json: { company_name: `Orphan again ${tag}`, full_name: 'Again', email: email('orphan'), password: pw, language: 'en' } });
  check('the orphan e-mail can register again', reg2.status === 201, JSON.stringify(reg2.body));
  // a removed ex-member with project data of a company: refused with a clear code (foreign key), nothing deleted
  const ex = await mkUser('ex');
  await q("INSERT INTO projects (company_id, name, created_by) VALUES (?, 'p', ?)", [coB, ex]).catch(async () => {
    await fill('projects', coB, ex);
    await q('UPDATE projects SET created_by = ? WHERE id = ?', [ex, ids[`${coB}:projects`]]);
  });
  const exTry = await upost({ ...ugood, email: email('ex') });
  check('ex-member who created company projects -> 409 user_has_company_data, nothing deleted', exTry.status === 409 && exTry.body.code === 'user_has_company_data'
    && (await q('SELECT 1 FROM users WHERE id = ?', [ex])).length === 1, JSON.stringify(exTry.body));

  // ---------------------------------------------------------------- shared library invariants
  console.log('# shared table list');
  const known = new Set([...purgeLib.COMPANY_TABLES.map((x) => x.name), ...purgeLib.SPECIAL]);
  check('every table with a company_id column is known to the purge list', tables.every((t) => known.has(t)), tables.filter((t) => !known.has(t)).join());
  const unknownNow = await purgeLib.findUnknownTenantTables(db, coB);
  check('findUnknownTenantTables is empty for the live company B', unknownNow.length === 0);
  await q('CREATE TABLE zz_unknown_tenant (id INT AUTO_INCREMENT PRIMARY KEY, company_id INT NOT NULL)');
  await q('INSERT INTO zz_unknown_tenant (company_id) VALUES (?)', [coB]);
  const blocked = await post(coB, { ...good, reason: 'unknown table guard' });
  check('an unknown tenant table with rows blocks the purge (409 unknown_tables)', blocked.status === 409 && blocked.body.code === 'unknown_tables'
    && (await q('SELECT 1 FROM companies WHERE id = ?', [coB])).length === 1, JSON.stringify(blocked.body));
  await q('DROP TABLE zz_unknown_tenant');

  // ---------------------------------------------------------------- the manual script
  console.log('# scripts/purge-company.js');
  const script = path.join(BACKEND, 'scripts', 'purge-company.js');
  const run = (args, extraEnv = {}) => spawnSync('node', [script, ...args], { encoding: 'utf8', env: { ...process.env, ...extraEnv }, timeout: 60000 });
  const coR = await mkCompany('R', { status: 'canceled' });
  const userR = await mkUser('r-user', { companyId: coR });
  await member(userR, coR);
  await q("INSERT INTO user_identities (user_id, provider, provider_sub, email_at_link_time) VALUES (?, 'google', ?, ?)", [userR, `g-${tag}-r`, email('r-user')]);
  await fillCompany(coR, userR);
  const noClosure = run(['--company-id', String(coR), '--execute', '--confirm', `DELETE COMPANY ${coR}`]);
  check('script refuses without a closure request', noClosure.status !== 0 && /no closure was requested/.test(noClosure.stderr), noClosure.stderr);
  await q("UPDATE companies SET closure_requested_at = NOW(), closure_purge_after = DATE_ADD(NOW(), INTERVAL 5 DAY) WHERE id = ?", [coR]);
  const early = run(['--company-id', String(coR), '--execute', '--confirm', `DELETE COMPANY ${coR}`]);
  check('script refuses before the purge date', early.status !== 0 && /purge date has not passed/.test(early.stderr), early.stderr);
  await q("UPDATE companies SET closure_purge_after = DATE_SUB(NOW(), INTERVAL 1 DAY) WHERE id = ?", [coR]);
  const dry = run(['--company-id', String(coR)]);
  check('script dry-run prints counts and deletes nothing', dry.status === 0 && /Rows that would be deleted/.test(dry.stdout) && /Dry-run only/.test(dry.stdout)
    && (await q('SELECT 1 FROM companies WHERE id = ?', [coR])).length === 1, dry.stdout + dry.stderr);
  check('script dry-run lists the new tables (location_assignments, company_signup_profile, location_share_links)',
    ['location_assignments', 'company_signup_profile', 'location_share_links'].every((n) => dry.stdout.includes(n)));
  const wrong = run(['--company-id', String(coR), '--execute', '--confirm', 'DELETE COMPANY 0']);
  check('script refuses a wrong confirmation', wrong.status !== 0 && /confirmation text did not match/.test(wrong.stderr));
  const exec = run(['--company-id', String(coR), '--execute', '--confirm', `DELETE COMPANY ${coR}`]);
  check('script --execute deletes the company, its user and all rows', exec.status === 0 && /Database rows deleted/.test(exec.stdout)
    && (await q('SELECT 1 FROM companies WHERE id = ?', [coR])).length === 0 && (await q('SELECT 1 FROM users WHERE id = ?', [userR])).length === 0
    && (await q('SELECT 1 FROM user_identities WHERE provider_sub = ?', [`g-${tag}-r`])).length === 0
    && Object.values(await withData(coR)).every((n) => n === 0), exec.stdout + exec.stderr);
  const sAudit = (await q("SELECT metadata, company_id FROM audit_logs WHERE action = 'company_purged' ORDER BY id DESC LIMIT 1"))[0];
  check('script keeps its audit row (company_purged, company_id NULL)', !!sAudit && sAudit.company_id === null);
  const prod = run(['--company-id', '1'], { NODE_ENV: 'production' });
  check('script refuses NODE_ENV=production without --i-am-sure-production', prod.status === 2);

  // cleanup of the test files
  for (const f of [fileA, fileB]) { try { fs.unlinkSync(f); } catch { /* already gone */ } }

  console.log(`\n${passed} passed, ${failed} failed`);
  try { await db.end(); } catch { /* ignore */ }
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error('crashed:', err); process.exit(1); });
