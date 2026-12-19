#!/usr/bin/env node
/*
 * Company user management (admin) test: /api/company-users/*, password reset tokens, sessions, last_seen throttle.
 * Same setup/refusal rules as rms-overview-test.js (database "tt" / "*_test" on localhost, FRESH database, ALL migrations
 * applied incl. 20261128_users_last_seen.sql):
 *
 *   TENANT_TEST_DB_HOST=127.0.0.1 TENANT_TEST_DB_PORT=3481 TENANT_TEST_DB_USER=root TENANT_TEST_DB_NAME=tt \
 *   node backend/scripts/users-admin-test.js
 *
 * Proves: only the admin of a company can use it (technician/viewer/anonymous cannot); tenant isolation both ways (list, detail,
 * edit, disable, remove, reset, sign-out, stats); role changes respect the plan limits; the LAST active admin cannot be demoted /
 * disabled / removed; nobody changes their own role; disable ends sessions + blocks login, enable re-checks seats; remove keeps
 * history (membership row only) and the optional anonymise keeps records; reset token = hashed, single use, expires, only one
 * live link, parallel use -> exactly one wins, ends all sessions; e-mail vs link delivery; rate limit; no token in audit;
 * last_seen is written at most once per ~60 s per user; month statistics are company scoped.
 */
'use strict';

process.env.BETA_MODE = process.env.BETA_MODE || 'false'; // these tests assert the regular billing rules (trial expiry, locking, plan gating); beta-mode-test.js covers BETA_MODE=true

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
const PORT = Number(process.env.TENANT_TEST_PORT || 3482);
Object.assign(process.env, {
  DB_HOST: cfg.host, DB_PORT: cfg.port, DB_USER: cfg.user, DB_PASSWORD: cfg.password, DB_NAME: cfg.name,
  SESSION_SECRET: 'users-admin-test-secret', PORT: String(PORT), NODE_ENV: 'test', EMAIL_WORKER_ENABLED: 'false',
  MULTI_COMPANY_ENABLED: 'false'
});
delete process.env.SMTP_HOST;

const BACKEND = path.join(__dirname, '..');
const bcrypt = require(path.join(BACKEND, 'node_modules', 'bcrypt'));
const db = require(path.join(BACKEND, 'db'));

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) { passed++; console.log(`  ok    ${name}`); } else { failed++; console.log(`  FAIL  ${name} ${detail}`); }
};

const BASE = `http://127.0.0.1:${PORT}`;
async function api(method, url, { cookie, json } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  let body;
  if (json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
  let res;
  try {
    res = await fetch(BASE + url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(30000) });
  } catch {
    return { status: 0, body: 'no response (timeout)' };
  }
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed };
}
async function loginRaw(email, password) {
  const res = await fetch(`${BASE}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password })
  });
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')];
  return { status: res.status, cookie: raw.filter(Boolean).map((c) => c.split(';')[0]).join('; ') };
}
async function login(email, password) {
  const r = await loginRaw(email, password);
  if (r.status !== 200) throw new Error(`login ${email} -> ${r.status}`);
  return r.cookie;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const tag = Date.now().toString(36);
  const pw = 'Test-pass-123';
  const hash = await bcrypt.hash(pw, 4);
  const q = async (sql, params = []) => (await db.query(sql, params))[0];
  const count = async (sql, params) => Number((await q(sql, params))[0].c);

  const mkCompany = async (name) => (await q('INSERT INTO companies (name) VALUES (?)', [`${name} ${tag}`])).insertId;
  const A = await mkCompany('UsrAdm A');
  const B = await mkCompany('UsrAdm B');
  const mkUser = async (label, companyId, role, { global = 'user' } = {}) => {
    const email = `${label}-${tag}@usradm.test`;
    const r = await q(
      `INSERT INTO users (username, password, password_hash, role, full_name, company_id, email, is_active, is_verified, global_role)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?)`,
      [`${label}-${tag}`, hash, hash, role === 'viewer' ? 'technician' : role, `Name ${label}`, companyId, email, global]
    );
    if (companyId) await q('INSERT INTO user_companies (user_id, company_id, role) VALUES (?, ?, ?)', [r.insertId, companyId, role]);
    return { id: r.insertId, email, username: `${label}-${tag}`, label };
  };
  const adminA = await mkUser('adminA', A, 'admin');
  const adminA2 = await mkUser('adminA2', A, 'admin');
  const techA = await mkUser('techA', A, 'technician');
  const techA2 = await mkUser('techA2', A, 'technician');
  const viewerA = await mkUser('viewerA', A, 'viewer');
  const adminB = await mkUser('adminB', B, 'admin');
  const techB = await mkUser('techB', B, 'technician');
  const multi = await mkUser('multi', A, 'technician');
  await q('INSERT INTO user_companies (user_id, company_id, role) VALUES (?, ?, ?)', [multi.id, B, 'viewer']);
  const sa = await mkUser('superadmin', A, 'technician', { global: 'superadmin' }); // superadmin acting inside company A
  for (const companyId of [A, B]) {
    await q(`INSERT INTO company_subscriptions (company_id, plan_id, status, trial_ends_at, current_period_end)
             SELECT ?, id, 'active', NULL, DATE_ADD(NOW(), INTERVAL 30 DAY) FROM subscription_plans WHERE code = 'corporate' LIMIT 1`, [companyId]).catch(() => {});
  }
  const auditCount = (action, companyId = A) => count('SELECT COUNT(*) c FROM audit_logs WHERE action = ? AND company_id = ?', [action, companyId]);

  // count every last_seen write issued by the app (statement level)
  let lastSeenWrites = 0;
  const origQuery = db.query.bind(db);
  db.query = (sql, ...rest) => {
    if (typeof sql === 'string' && sql.includes('SET last_seen_at = NOW()')) lastSeenWrites += 1;
    return origQuery(sql, ...rest);
  };

  require(path.join(BACKEND, 'index.js'));
  await sleep(1500);
  const userSessions = require(path.join(BACKEND, 'utils', 'userSessions.js'));
  const companyUsersRouter = require(path.join(BACKEND, 'routes', 'company-users.js'));
  const cAdminA = await login(adminA.email, pw);
  const cAdminA2 = await login(adminA2.email, pw);
  const cTechA = await login(techA.email, pw);
  const cViewerA = await login(viewerA.email, pw);
  const cAdminB = await login(adminB.email, pw);
  const cSa = await login(sa.email, pw);
  const U = '/api/company-users';

  console.log('\n[only the admin of the company]');
  check('anonymous GET -> 401', (await api('GET', U)).status === 401);
  const tl = await api('GET', U, { cookie: cTechA });
  check('technician GET -> 403', tl.status === 403 && tl.body?.code === 'forbidden', JSON.stringify(tl));
  const vl = await api('GET', U, { cookie: cViewerA });
  check('viewer GET -> 403', vl.status === 403, JSON.stringify(vl));
  check('technician PATCH / POST disable / reset-link -> 403', (await api('PATCH', `${U}/${techA2.id}`, { cookie: cTechA, json: { role: 'viewer' } })).status === 403
    && (await api('POST', `${U}/${techA2.id}/disable`, { cookie: cTechA })).status === 403
    && (await api('POST', `${U}/${techA2.id}/reset-link`, { cookie: cTechA })).status === 403);
  const vw = await api('POST', `${U}/${techA2.id}/disable`, { cookie: cViewerA });
  check('viewer write -> 403 (read-only)', vw.status === 403, JSON.stringify(vw));
  check('nothing changed by the blocked attempts', await count('SELECT COUNT(*) c FROM users WHERE id = ? AND is_active = 1', [techA2.id]) === 1);

  console.log('\n[list: company scoped, no secrets, statuses]');
  await q(`INSERT INTO invitations (email, company_id, role, token, expires_at, status, invited_by)
           VALUES (?, ?, 'technician', ?, DATE_ADD(NOW(), INTERVAL 2 DAY), 'pending', ?)`, [`invited-${tag}@usradm.test`, A, `tok-secret-${tag}`, adminA.id]);
  await q(`INSERT INTO invitations (email, company_id, role, token, expires_at, status, invited_by)
           VALUES (?, ?, 'technician', ?, DATE_ADD(NOW(), INTERVAL 2 DAY), 'pending', ?)`, [`invitedB-${tag}@usradm.test`, B, `tok-secretB-${tag}`, adminB.id]);
  const la = await api('GET', U, { cookie: cAdminA });
  const idsA = (la.body?.members || []).map((m) => m.id).sort((a, b) => a - b);
  const expectA = [adminA, adminA2, techA, techA2, viewerA, multi, sa].map((u) => u.id).sort((a, b) => a - b);
  check('admin A sees exactly the members of company A', la.status === 200 && JSON.stringify(idsA) === JSON.stringify(expectA), JSON.stringify(idsA));
  check('no member of company B in the list', !idsA.includes(adminB.id) && !idsA.includes(techB.id));
  const text = JSON.stringify(la.body);
  check('no password / token fields in the response', !/password_hash|"password"|invite_token|tok-secret|sha256:/i.test(text));
  check('pending invitations of A only, without token', la.body.invitations.length === 1 && la.body.invitations[0].email === `invited-${tag}@usradm.test` && !('token' in la.body.invitations[0]));
  const row = (list, id) => list.find((m) => m.id === id);
  check('statuses: all active, role + flags present', la.body.members.every((m) => m.status === 'active') && row(la.body.members, adminA.id)?.is_self === true && row(la.body.members, sa.id)?.is_superadmin === true && row(la.body.members, multi.id)?.other_companies === 1);
  check('last login derived from the login audit (admin A just logged in)', typeof row(la.body.members, adminA.id)?.last_login_seconds_ago === 'number' && row(la.body.members, adminA.id).last_login_seconds_ago < 120);
  check('can-flags: not for self / superadmin / multi-company', row(la.body.members, adminA.id).can.disable === false && row(la.body.members, sa.id).can.reset_password === false && row(la.body.members, multi.id).can.disable === false && row(la.body.members, techA.id).can.disable === true);
  const lb = await api('GET', U, { cookie: cAdminB });
  check('admin B sees only company B (+ the multi-company member) and its own invitation', (lb.body.members || []).map((m) => m.id).sort().join() === [adminB.id, techB.id, multi.id].sort().join() && lb.body.invitations.length === 1);

  console.log('\n[last_seen: throttled, derived "online"]');
  // 40 authenticated requests by techA in a row -> at most one last_seen write for that user
  lastSeenWrites = 0;
  userSessions._resetLastSeenThrottle();
  await q('UPDATE users SET last_seen_at = NULL WHERE id = ?', [techA.id]);
  for (let i = 0; i < 40; i += 1) await api('GET', '/api/login/check', { cookie: cTechA });
  await sleep(300);
  check('40 requests by one user -> at most 1 last_seen write', lastSeenWrites <= 1 && lastSeenWrites >= 1, `writes: ${lastSeenWrites}`);
  const seen1 = (await q('SELECT last_seen_at FROM users WHERE id = ?', [techA.id]))[0].last_seen_at;
  check('last_seen_at set', seen1 !== null);
  await sleep(1200);
  for (let i = 0; i < 20; i += 1) await api('GET', '/api/login/check', { cookie: cTechA });
  await sleep(300);
  const seen2 = (await q('SELECT last_seen_at FROM users WHERE id = ?', [techA.id]))[0].last_seen_at;
  check('later requests inside the interval do not move it', +new Date(seen1) === +new Date(seen2) && lastSeenWrites === 1, `writes: ${lastSeenWrites}`);
  // the UPDATE itself is conditional (a second process cannot write more often either)
  userSessions._resetLastSeenThrottle();
  await q('UPDATE users SET last_seen_at = DATE_SUB(NOW(), INTERVAL 5 SECOND) WHERE id = ?', [techA.id]);
  const before5 = (await q('SELECT last_seen_at FROM users WHERE id = ?', [techA.id]))[0].last_seen_at;
  userSessions.touchLastSeen(techA.id);
  await sleep(300);
  const after5 = (await q('SELECT last_seen_at FROM users WHERE id = ?', [techA.id]))[0].last_seen_at;
  check('row younger than 60 s: conditional UPDATE leaves it alone', +new Date(before5) === +new Date(after5));
  userSessions._resetLastSeenThrottle();
  await q('UPDATE users SET last_seen_at = DATE_SUB(NOW(), INTERVAL 120 SECOND) WHERE id = ?', [techA.id]);
  userSessions.touchLastSeen(techA.id);
  await sleep(300);
  check('row older than 60 s: updated', (await count('SELECT COUNT(*) c FROM users WHERE id = ? AND last_seen_at > DATE_SUB(NOW(), INTERVAL 10 SECOND)', [techA.id])) === 1);
  let l2 = await api('GET', U, { cookie: cAdminA });
  check('techA is "online" (activity just now)', row(l2.body.members, techA.id)?.online === true && row(l2.body.members, techA.id).last_seen_seconds_ago < 30);
  await q('UPDATE users SET last_seen_at = DATE_SUB(NOW(), INTERVAL 10 MINUTE) WHERE id = ?', [techA.id]);
  l2 = await api('GET', U, { cookie: cAdminA });
  check('10 minutes ago -> not online, seconds_ago ~600', row(l2.body.members, techA.id)?.online === false && Math.abs(row(l2.body.members, techA.id).last_seen_seconds_ago - 600) < 15);
  check('never seen -> null, not online', row(l2.body.members, techA2.id)?.last_seen_at === null && row(l2.body.members, techA2.id)?.online === false);
  userSessions._resetLastSeenThrottle();

  console.log('\n[detail + month statistics (company scoped)]');
  const locA = (await q('INSERT INTO locations (name, address, company_id) VALUES (?, ?, ?)', [`UsrLocA-${tag}`, 'x 1', A])).insertId;
  const locB = (await q('INSERT INTO locations (name, address, company_id) VALUES (?, ?, ?)', [`UsrLocB-${tag}`, 'x 1', B])).insertId;
  const rmsIns = (company, loc, user, createdExpr) => q(
    `INSERT INTO rms_visits (location_id, user_id, visit_date, company_id, created_at) VALUES (?, ?, NOW(), ?, ${createdExpr})`, [loc, user, company]);
  await rmsIns(A, locA, techA.id, 'NOW()');
  await rmsIns(A, locA, techA.id, 'NOW()');
  await rmsIns(A, locA, techA.id, 'DATE_SUB(DATE_FORMAT(NOW(), \'%Y-%m-01\'), INTERVAL 2 DAY)'); // last month
  await rmsIns(B, locB, techA.id, 'NOW()'); // same user id, OTHER company: must not count
  const intIns = (company, loc, tech, createdExpr, createdBy = null) => q(
    `INSERT INTO interventions (date, technician, company_id, location_id, created_by_user_id, created_at) VALUES (NOW(), ?, ?, ?, ?, ${createdExpr})`, [tech, company, loc, createdBy]);
  await intIns(A, locA, techA.username, 'NOW()');
  await intIns(A, locA, 'someone else', 'NOW()', techA.id);
  await intIns(A, locA, techA.username, 'DATE_SUB(DATE_FORMAT(NOW(), \'%Y-%m-01\'), INTERVAL 3 DAY)');
  await intIns(B, locB, techA.username, 'NOW()');
  const woIns = (company, loc, closedBy, closedExpr) => q(
    `INSERT INTO work_orders (company_id, location_id, status, closed_at, closed_by_user_id) VALUES (?, ?, 'completed', ${closedExpr}, ?)`, [company, loc, closedBy]);
  await woIns(A, locA, adminA.id, 'NOW()'); // closed by admin ...
  const woAssigned = (await q('SELECT MAX(id) m FROM work_orders'))[0].m;
  await q('INSERT INTO work_order_users (work_order_id, company_id, user_id) VALUES (?, ?, ?)', [woAssigned, A, techA.id]); // ... assigned to techA
  await woIns(A, locA, techA.id, 'NOW()'); // closed by techA
  await woIns(A, locA, techA.id, 'DATE_SUB(NOW(), INTERVAL 60 DAY)'); // old
  await woIns(B, locB, techA.id, 'NOW()'); // other company
  const ms = await api('GET', `${U}/${techA.id}/month-stats`, { cookie: cAdminA });
  check('month stats: rms 2, interventions 2, work orders 2 (other company / old month excluded)', ms.status === 200 && ms.body.rms === 2 && ms.body.interventions === 2 && ms.body.work_orders_completed === 2, JSON.stringify(ms.body));
  const dt = await api('GET', `${U}/${techA.id}`, { cookie: cAdminA });
  check('detail: member + month_stats + latest lists', dt.status === 200 && dt.body.member?.id === techA.id && dt.body.month_stats?.rms === 2 && dt.body.latest_rms.length === 3 && dt.body.latest_interventions.length === 3 && dt.body.latest_rms.every((r) => r.location_name === `UsrLocA-${tag}`), JSON.stringify(dt.body).slice(0, 300));
  check('detail never contains company B rows', !JSON.stringify(dt.body).includes(`UsrLocB-${tag}`));
  check('admin B cannot read stats/detail of a company A user (404)', (await api('GET', `${U}/${techA.id}/month-stats`, { cookie: cAdminB })).status === 404 && (await api('GET', `${U}/${techA.id}`, { cookie: cAdminB })).status === 404);
  check('admin A cannot read a company B user (404)', (await api('GET', `${U}/${techB.id}`, { cookie: cAdminA })).status === 404 && (await api('GET', `${U}/${techB.id}/month-stats`, { cookie: cAdminA })).status === 404);
  check('bad id -> 400', (await api('GET', `${U}/abc`, { cookie: cAdminA })).status === 400);

  console.log('\n[edit: name and role]');
  let r = await api('PATCH', `${U}/${techA2.id}`, { cookie: cAdminA, json: { full_name: '  New Name  ' } });
  check('name change ok (trimmed) + audit', r.status === 200 && (await q('SELECT full_name FROM users WHERE id = ?', [techA2.id]))[0].full_name === 'New Name' && await auditCount('company_user_updated') >= 1, JSON.stringify(r));
  check('audit metadata holds ids/fields only (no name)', !JSON.stringify(await q("SELECT metadata FROM audit_logs WHERE action = 'company_user_updated' ORDER BY id DESC LIMIT 1")).includes('New Name'));
  r = await api('PATCH', `${U}/${techA2.id}`, { cookie: cAdminA, json: { role: 'viewer' } });
  check('technician -> viewer ok', r.status === 200 && (await q('SELECT role FROM user_companies WHERE user_id = ? AND company_id = ?', [techA2.id, A]))[0].role === 'viewer', JSON.stringify(r));
  check('role change is audited', await auditCount('company_user_role_changed') === 1);
  check('invalid role -> 400 invalid_role', (await api('PATCH', `${U}/${techA2.id}`, { cookie: cAdminA, json: { role: 'owner' } })).body?.code === 'invalid_role');
  check('superadmin role value is not accepted', (await api('PATCH', `${U}/${techA2.id}`, { cookie: cAdminA, json: { role: 'superadmin' } })).status === 400);
  check('empty name / empty body -> 400', (await api('PATCH', `${U}/${techA2.id}`, { cookie: cAdminA, json: { full_name: '   ' } })).status === 400 && (await api('PATCH', `${U}/${techA2.id}`, { cookie: cAdminA, json: {} })).status === 400);
  r = await api('PATCH', `${U}/${adminA.id}`, { cookie: cAdminA, json: { role: 'viewer' } });
  check('cannot change your OWN role -> 400 cannot_change_own_role', r.status === 400 && r.body?.code === 'cannot_change_own_role');
  check('own name can be changed', (await api('PATCH', `${U}/${adminA.id}`, { cookie: cAdminA, json: { full_name: 'Admin A' } })).status === 200);
  // plan limits: technician limit = current active technicians -> promoting the viewer to technician is blocked
  await q(`UPDATE company_subscriptions SET technician_limit_override = ? WHERE company_id = ?`, [await count("SELECT COUNT(*) c FROM user_companies uc JOIN users u ON u.id = uc.user_id WHERE uc.company_id = ? AND uc.role = 'technician' AND u.is_active = 1", [A]), A]);
  r = await api('PATCH', `${U}/${techA2.id}`, { cookie: cAdminA, json: { role: 'technician' } });
  check('role limit respected -> 409 role_limit_reached', r.status === 409 && r.body?.code === 'role_limit_reached' && r.body.role === 'technician', JSON.stringify(r));
  await q('UPDATE company_subscriptions SET technician_limit_override = NULL WHERE company_id = ?', [A]);
  r = await api('PATCH', `${U}/${techA2.id}`, { cookie: cAdminA, json: { role: 'technician' } });
  check('after the limit is lifted the same change works', r.status === 200);
  check('no-op role change is fine', (await api('PATCH', `${U}/${techA2.id}`, { cookie: cAdminA, json: { role: 'technician' } })).status === 200);
  // cross tenant
  check('admin B cannot edit a company A user (404)', (await api('PATCH', `${U}/${techA.id}`, { cookie: cAdminB, json: { role: 'viewer' } })).status === 404);
  check('admin A cannot edit a company B user (404)', (await api('PATCH', `${U}/${techB.id}`, { cookie: cAdminA, json: { full_name: 'Hacked' } })).status === 404);
  check('foreign users unchanged', (await q('SELECT role FROM user_companies WHERE user_id = ? AND company_id = ?', [techB.id, B]))[0].role === 'technician' && (await q('SELECT full_name FROM users WHERE id = ?', [techB.id]))[0].full_name === 'Name techB');
  // superadmin / multi-company targets
  check('superadmin account cannot be edited -> 403 user_not_manageable', (await api('PATCH', `${U}/${sa.id}`, { cookie: cAdminA, json: { role: 'viewer' } })).body?.code === 'user_not_manageable');
  check('multi-company member: name locked (403), disable/remove/reset locked', (await api('PATCH', `${U}/${multi.id}`, { cookie: cAdminA, json: { full_name: 'X' } })).body?.code === 'user_not_manageable'
    && (await api('POST', `${U}/${multi.id}/disable`, { cookie: cAdminA })).status === 403
    && (await api('POST', `${U}/${multi.id}/remove`, { cookie: cAdminA, json: {} })).status === 403
    && (await api('POST', `${U}/${multi.id}/reset-link`, { cookie: cAdminA })).status === 403
    && (await api('POST', `${U}/${multi.id}/sign-out`, { cookie: cAdminA })).status === 403);
  check('...and their account is untouched', await count('SELECT COUNT(*) c FROM users WHERE id = ? AND is_active = 1', [multi.id]) === 1 && await count('SELECT COUNT(*) c FROM user_companies WHERE user_id = ?', [multi.id]) === 2);
  check('superadmin cannot be disabled/removed/reset by a company admin', (await api('POST', `${U}/${sa.id}/disable`, { cookie: cAdminA })).status === 403
    && (await api('POST', `${U}/${sa.id}/remove`, { cookie: cAdminA, json: { anonymize: true } })).status === 403
    && (await api('POST', `${U}/${sa.id}/reset-link`, { cookie: cAdminA })).status === 403);

  console.log('\n[last admin protection]');
  // demote adminA2 -> adminA is the only active admin
  check('demote the second admin (allowed, adminA remains)', (await api('PATCH', `${U}/${adminA2.id}`, { cookie: cAdminA, json: { role: 'technician' } })).status === 200);
  r = await api('PATCH', `${U}/${adminA.id}`, { cookie: cSa, json: { role: 'technician' } });
  check('last admin cannot be demoted -> 409 last_admin_protected', r.status === 409 && r.body?.code === 'last_admin_protected', JSON.stringify(r));
  r = await api('POST', `${U}/${adminA.id}/disable`, { cookie: cSa });
  check('last admin cannot be disabled -> 409 last_admin_protected', r.status === 409 && r.body?.code === 'last_admin_protected', JSON.stringify(r));
  r = await api('POST', `${U}/${adminA.id}/remove`, { cookie: cSa, json: {} });
  check('last admin cannot be removed -> 409 last_admin_protected', r.status === 409 && r.body?.code === 'last_admin_protected', JSON.stringify(r));
  r = await api('POST', `${U}/${adminA.id}/remove`, { cookie: cSa, json: { anonymize: true } });
  check('last admin cannot be erased either -> 409', r.status === 409, JSON.stringify(r));
  check('adminA untouched (admin, active, membership present)', await count("SELECT COUNT(*) c FROM user_companies uc JOIN users u ON u.id = uc.user_id WHERE uc.user_id = ? AND uc.company_id = ? AND uc.role = 'admin' AND u.is_active = 1", [adminA.id, A]) === 1);
  check('self: cannot disable / remove yourself', (await api('POST', `${U}/${adminA.id}/disable`, { cookie: cAdminA })).body?.code === 'cannot_disable_self' && (await api('POST', `${U}/${adminA.id}/remove`, { cookie: cAdminA, json: {} })).body?.code === 'cannot_remove_self');
  check('list marks adminA as last admin', row((await api('GET', U, { cookie: cAdminA })).body.members, adminA.id).is_last_admin === true);
  check('restore the second admin', (await api('PATCH', `${U}/${adminA2.id}`, { cookie: cAdminA, json: { role: 'admin' } })).status === 200);
  check('with two admins one may be demoted again by the other', (await api('PATCH', `${U}/${adminA2.id}`, { cookie: cAdminA, json: { role: 'technician' } })).status === 200 && (await api('PATCH', `${U}/${adminA2.id}`, { cookie: cAdminA, json: { role: 'admin' } })).status === 200);

  console.log('\n[disable / enable / sign out]');
  const cTechA2 = await login(techA2.email, pw);
  const cTechA2b = await login(techA2.email, pw);
  check('techA2 has 2 working sessions', (await api('GET', '/api/login/check', { cookie: cTechA2 })).status === 200 && (await api('GET', '/api/login/check', { cookie: cTechA2b })).status === 200);
  r = await api('POST', `${U}/${techA2.id}/sign-out`, { cookie: cAdminA });
  check('sign out all devices -> 200', r.status === 200, JSON.stringify(r));
  check('both old cookies are dead', (await api('GET', '/api/home/summary', { cookie: cTechA2 })).status === 401 && (await api('GET', '/api/home/summary', { cookie: cTechA2b })).status === 401);
  check('account still usable (sign-out is not disable)', (await loginRaw(techA2.email, pw)).status === 200);
  const cTechA2c = (await loginRaw(techA2.email, pw)).cookie;
  r = await api('POST', `${U}/${techA2.id}/disable`, { cookie: cAdminA });
  check('disable -> success, is_active 0', r.status === 200 && await count('SELECT COUNT(*) c FROM users WHERE id = ? AND is_active = 0 AND disabled_at IS NOT NULL', [techA2.id]) === 1, JSON.stringify(r));
  check('disabled user: old cookie dead, login refused', (await api('GET', '/api/home/summary', { cookie: cTechA2c })).status === 401 && (await loginRaw(techA2.email, pw)).status === 401);
  check('disable twice -> 409 invalid_user_state', (await api('POST', `${U}/${techA2.id}/disable`, { cookie: cAdminA })).body?.code === 'invalid_user_state');
  const ld = await api('GET', U, { cookie: cAdminA });
  check('list shows disabled + can.enable', row(ld.body.members, techA2.id)?.status === 'disabled' && row(ld.body.members, techA2.id).can.enable === true && row(ld.body.members, techA2.id).can.reset_password === false);
  check('disabled user: reset link refused (409)', (await api('POST', `${U}/${techA2.id}/reset-link`, { cookie: cAdminA })).body?.code === 'invalid_user_state');
  await q(`UPDATE company_subscriptions SET technician_limit_override = ? WHERE company_id = ?`, [await count("SELECT COUNT(*) c FROM user_companies uc JOIN users u ON u.id = uc.user_id WHERE uc.company_id = ? AND uc.role = 'technician' AND u.is_active = 1", [A]), A]);
  r = await api('POST', `${U}/${techA2.id}/enable`, { cookie: cAdminA });
  check('enable respects seat limits -> 409 role_limit_reached', r.status === 409 && r.body?.code === 'role_limit_reached', JSON.stringify(r));
  await q('UPDATE company_subscriptions SET technician_limit_override = NULL WHERE company_id = ?', [A]);
  r = await api('POST', `${U}/${techA2.id}/enable`, { cookie: cAdminA });
  check('enable ok -> can log in again', r.status === 200 && (await loginRaw(techA2.email, pw)).status === 200);
  check('enable an active user -> 409', (await api('POST', `${U}/${techA2.id}/enable`, { cookie: cAdminA })).body?.code === 'invalid_user_state');
  check('audit: disabled / enabled / signed out', await auditCount('company_user_disabled') === 1 && await auditCount('company_user_enabled') === 1 && await auditCount('company_user_signed_out') === 1);
  check('cross tenant: B cannot disable/enable/sign-out A users (404)', (await api('POST', `${U}/${techA.id}/disable`, { cookie: cAdminB })).status === 404 && (await api('POST', `${U}/${techA.id}/enable`, { cookie: cAdminB })).status === 404 && (await api('POST', `${U}/${techA.id}/sign-out`, { cookie: cAdminB })).status === 404);
  check('cross tenant: A cannot disable B users (404), B user still active', (await api('POST', `${U}/${techB.id}/disable`, { cookie: cAdminA })).status === 404 && await count('SELECT COUNT(*) c FROM users WHERE id = ? AND is_active = 1', [techB.id]) === 1);
  check('sign out yourself refused', (await api('POST', `${U}/${adminA.id}/sign-out`, { cookie: cAdminA })).body?.code === 'cannot_target_self');

  console.log('\n[remove: history stays]');
  const rem = await mkUser('removeMe', A, 'technician');
  const cRem = await login(rem.email, pw);
  const remRms = (await rmsIns(A, locA, rem.id, 'NOW()')).insertId;
  await intIns(A, locA, rem.username, 'NOW()');
  const rmsBefore = await count('SELECT COUNT(*) c FROM rms_visits WHERE company_id = ?', [A]);
  const intBefore = await count('SELECT COUNT(*) c FROM interventions WHERE company_id = ?', [A]);
  check('cross tenant: B cannot remove an A user (404)', (await api('POST', `${U}/${rem.id}/remove`, { cookie: cAdminB, json: {} })).status === 404 && await count('SELECT COUNT(*) c FROM user_companies WHERE user_id = ? AND company_id = ?', [rem.id, A]) === 1);
  r = await api('POST', `${U}/${rem.id}/remove`, { cookie: cAdminA, json: {} });
  check('remove -> membership gone', r.status === 200 && r.body.anonymized === false && await count('SELECT COUNT(*) c FROM user_companies WHERE user_id = ?', [rem.id]) === 0, JSON.stringify(r));
  check('old cookie dead', (await api('GET', '/api/home/summary', { cookie: cRem })).status === 401);
  check('user row + RMS + intervention records intact (nothing hard-deleted)', await count('SELECT COUNT(*) c FROM users WHERE id = ?', [rem.id]) === 1 && await count('SELECT COUNT(*) c FROM rms_visits WHERE id = ? AND user_id = ?', [remRms, rem.id]) === 1
    && await count('SELECT COUNT(*) c FROM rms_visits WHERE company_id = ?', [A]) === rmsBefore && await count('SELECT COUNT(*) c FROM interventions WHERE company_id = ?', [A]) === intBefore);
  check('removed user is gone from the list and detail is 404', !(await api('GET', U, { cookie: cAdminA })).body.members.some((m) => m.id === rem.id) && (await api('GET', `${U}/${rem.id}`, { cookie: cAdminA })).status === 404);
  check('audit company_user_removed', await auditCount('company_user_removed') === 1);
  check('removing a user twice -> 404', (await api('POST', `${U}/${rem.id}/remove`, { cookie: cAdminA, json: {} })).status === 404);
  // remove + anonymise (existing GDPR mechanism)
  const gdpr = await mkUser('gdprMe', A, 'technician');
  const cGdpr = await login(gdpr.email, pw);
  const gdprRms = (await rmsIns(A, locA, gdpr.id, 'NOW()')).insertId;
  const gdprInt = (await intIns(A, locA, gdpr.username, 'NOW()')).insertId;
  r = await api('POST', `${U}/${gdpr.id}/remove`, { cookie: cAdminA, json: { anonymize: true } });
  check('remove + anonymise -> 200 anonymized', r.status === 200 && r.body.anonymized === true, JSON.stringify(r));
  const gRow = (await q('SELECT email, is_active FROM users WHERE id = ?', [gdpr.id]))[0];
  check('account anonymised + disabled, row kept', /^removed-user-\d+@anonymized\.invalid$/.test(gRow.email) && gRow.is_active === 0);
  check('RMS record still references the user id; intervention name replaced', await count('SELECT COUNT(*) c FROM rms_visits WHERE id = ? AND user_id = ?', [gdprRms, gdpr.id]) === 1
    && (await q('SELECT technician FROM interventions WHERE id = ?', [gdprInt]))[0].technician.startsWith('Former user'));
  check('cookie dead', (await api('GET', '/api/home/summary', { cookie: cGdpr })).status === 401);
  const lg = await api('GET', U, { cookie: cAdminA });
  check('erased user listed as erased, no e-mail/name, no actions', row(lg.body.members, gdpr.id)?.erased === true && row(lg.body.members, gdpr.id).email === null && Object.values(row(lg.body.members, gdpr.id).can).every((v) => v === false));
  check('erased user cannot be enabled or edited', (await api('POST', `${U}/${gdpr.id}/enable`, { cookie: cAdminA })).body?.code === 'user_erased' && (await api('PATCH', `${U}/${gdpr.id}`, { cookie: cAdminA, json: { role: 'viewer' } })).body?.code === 'user_erased');
  const gdprB = await mkUser('gdprB', B, 'technician');
  check('cross tenant: A cannot anonymise a B user (404)', (await api('POST', `${U}/${gdprB.id}/remove`, { cookie: cAdminA, json: { anonymize: true } })).status === 404 && (await q('SELECT email FROM users WHERE id = ?', [gdprB.id]))[0].email === gdprB.email);

  console.log('\n[password reset link: token hygiene]');
  companyUsersRouter._resetRateLimits();
  r = await api('POST', `${U}/${techA.id}/reset-link`, { cookie: cAdminA });
  check('reset-link (no SMTP) -> link returned to the admin, email_sent false', r.status === 200 && r.body.email_sent === false && r.body.email_configured === false && /\/reset-password\?token=[0-9a-f]{64}$/.test(r.body.reset_url || ''), JSON.stringify(r));
  const token1 = (r.body.reset_url || '').split('token=')[1];
  const rows1 = await q('SELECT token, used, expires_at > NOW() AS live, TIMESTAMPDIFF(MINUTE, NOW(), expires_at) AS mins FROM password_resets WHERE user_id = ? ORDER BY id DESC', [techA.id]);
  check('token stored HASHED (never the raw token), unused, expires in <= 60 min', rows1.length === 1 && rows1[0].token !== token1 && rows1[0].token.startsWith('sha256:') && !rows1[0].token.includes(token1) && rows1[0].used === 0 && Number(rows1[0].mins) <= 60 && Number(rows1[0].mins) >= 58, JSON.stringify(rows1));
  const auditRow = (await q("SELECT metadata FROM audit_logs WHERE action = 'company_user_reset_link' AND company_id = ? ORDER BY id DESC LIMIT 1", [A]))[0];
  check('audit entry exists and has NO token / link', !!auditRow && !JSON.stringify(auditRow.metadata).includes(token1) && !/token|reset-password/i.test(JSON.stringify(auditRow.metadata)) && JSON.parse(typeof auditRow.metadata === 'string' ? auditRow.metadata : JSON.stringify(auditRow.metadata)).target_user_id === techA.id);
  const r2 = await api('POST', `${U}/${techA.id}/reset-link`, { cookie: cAdminA });
  const token2 = (r2.body.reset_url || '').split('token=')[1];
  check('a new link invalidates the previous one (one live link)', (await api('POST', '/api/auth/reset-password', { json: { token: token1, new_password: 'Another-pass-1' } })).body?.code === 'invalid_or_expired_token');
  const cTechBefore = await login(techA.email, pw);
  check('techA session works before the reset', (await api('GET', '/api/login/check', { cookie: cTechBefore })).status === 200);
  const [u1, u2] = await Promise.all([
    api('POST', '/api/auth/reset-password', { json: { token: token2, new_password: 'Brand-new-pass-1' } }),
    api('POST', '/api/auth/reset-password', { json: { token: token2, new_password: 'Brand-new-pass-2' } })
  ]);
  check('two parallel uses of one token -> exactly one succeeds', [u1.status, u2.status].filter((s) => s === 200).length === 1 && [u1.status, u2.status].filter((s) => s === 400).length === 1, JSON.stringify([u1, u2]));
  const winner = u1.status === 200 ? 'Brand-new-pass-1' : 'Brand-new-pass-2';
  check('new password works, old one does not', (await loginRaw(techA.email, winner)).status === 200 && (await loginRaw(techA.email, pw)).status === 401);
  check('reset signed the user out everywhere (old cookie dead)', (await api('GET', '/api/home/summary', { cookie: cTechBefore })).status === 401);
  check('token cannot be used a second time', (await api('POST', '/api/auth/reset-password', { json: { token: token2, new_password: 'Third-pass-123' } })).body?.code === 'invalid_or_expired_token');
  check('too short password -> 400, token not consumed', await (async () => {
    companyUsersRouter._resetRateLimits();
    const rr = await api('POST', `${U}/${techA.id}/reset-link`, { cookie: cAdminA });
    const tk = rr.body.reset_url.split('token=')[1];
    const short = await api('POST', '/api/auth/reset-password', { json: { token: tk, new_password: 'short' } });
    const ok = await api('POST', '/api/auth/reset-password', { json: { token: tk, new_password: 'Valid-pass-123' } });
    return short.body?.code === 'password_too_short' && ok.status === 200;
  })());
  // expiry
  companyUsersRouter._resetRateLimits();
  const r3 = await api('POST', `${U}/${techA.id}/reset-link`, { cookie: cAdminA });
  const token3 = r3.body.reset_url.split('token=')[1];
  await q("UPDATE password_resets SET expires_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE user_id = ? AND used = 0", [techA.id]);
  check('expired token -> 400 invalid_or_expired_token, password unchanged', (await api('POST', '/api/auth/reset-password', { json: { token: token3, new_password: 'Late-pass-123' } })).body?.code === 'invalid_or_expired_token' && (await loginRaw(techA.email, 'Valid-pass-123')).status === 200);
  check('garbage / empty / hash-as-token rejected', (await api('POST', '/api/auth/reset-password', { json: { token: 'x', new_password: 'Valid-pass-123' } })).status === 400
    && (await api('POST', '/api/auth/reset-password', { json: { new_password: 'Valid-pass-123' } })).status === 400
    && (await api('POST', '/api/auth/reset-password', { json: { token: (await q('SELECT token FROM password_resets WHERE user_id = ? ORDER BY id DESC LIMIT 1', [techA.id]))[0].token, new_password: 'Valid-pass-123' } })).status === 400);
  // a token of a user who got disabled meanwhile is dead
  companyUsersRouter._resetRateLimits();
  const r4 = await api('POST', `${U}/${techA2.id}/reset-link`, { cookie: cAdminA });
  const token4 = r4.body.reset_url.split('token=')[1];
  await api('POST', `${U}/${techA2.id}/disable`, { cookie: cAdminA });
  check('token of a user disabled afterwards is rejected', (await api('POST', '/api/auth/reset-password', { json: { token: token4, new_password: 'Valid-pass-123' } })).body?.code === 'invalid_or_expired_token');
  await api('POST', `${U}/${techA2.id}/enable`, { cookie: cAdminA });
  // tenant isolation + rules
  companyUsersRouter._resetRateLimits();
  check('cross tenant: B cannot create a reset link for an A user (404)', (await api('POST', `${U}/${techA.id}/reset-link`, { cookie: cAdminB })).status === 404);
  check('cross tenant: A cannot create a reset link for a B user (404)', (await api('POST', `${U}/${techB.id}/reset-link`, { cookie: cAdminA })).status === 404);
  check('no reset rows were created for B user / by blocked calls', await count('SELECT COUNT(*) c FROM password_resets WHERE user_id = ?', [techB.id]) === 0);
  check('reset for yourself refused', (await api('POST', `${U}/${adminA.id}/reset-link`, { cookie: cAdminA })).body?.code === 'cannot_target_self');
  check('viewer / technician cannot create links', (await api('POST', `${U}/${techA.id}/reset-link`, { cookie: cViewerA })).status === 403 && (await api('POST', `${U}/${techA2.id}/reset-link`, { cookie: await login(techA.email, 'Valid-pass-123') })).status === 403);
  // rate limit: 3 per target per 15 min
  companyUsersRouter._resetRateLimits();
  const st = [];
  for (let i = 0; i < 4; i += 1) st.push((await api('POST', `${U}/${viewerA.id}/reset-link`, { cookie: cAdminA })).status);
  check('rate limit per target: 3 ok, 4th -> 429 too_many_attempts', JSON.stringify(st) === JSON.stringify([200, 200, 200, 429]), JSON.stringify(st));
  companyUsersRouter._resetRateLimits();
  // e-mail delivery when SMTP is configured
  process.env.SMTP_HOST = 'smtp.usradm.invalid';
  process.env.EMAIL_WORKER_ENABLED = 'true';
  const outboxBefore = await count("SELECT COUNT(*) c FROM email_outbox WHERE company_id = ? AND type = 'password_reset'", [A]);
  const rm = await api('POST', `${U}/${techA2.id}/reset-link`, { cookie: cAdminA });
  check('SMTP configured -> e-mailed, link NOT returned', rm.status === 200 && rm.body.email_sent === true && rm.body.email_configured === true && !('reset_url' in rm.body), JSON.stringify(rm));
  const ob = await q("SELECT to_email, html FROM email_outbox WHERE company_id = ? AND type = 'password_reset' ORDER BY id DESC LIMIT 1", [A]);
  check('outbox row for the target (company A), link in the mail', await count("SELECT COUNT(*) c FROM email_outbox WHERE company_id = ? AND type = 'password_reset'", [A]) === outboxBefore + 1 && ob[0].to_email === techA2.email && /reset-password\?token=[0-9a-f]{64}/.test(ob[0].html));
  check('audit says delivery=email', JSON.stringify((await q("SELECT metadata FROM audit_logs WHERE action = 'company_user_reset_link' ORDER BY id DESC LIMIT 1"))[0].metadata).includes('email'));
  delete process.env.SMTP_HOST;
  process.env.EMAIL_WORKER_ENABLED = 'false';
  // legacy admin-set password now ends sessions too
  const cT2 = await login(techA2.email, pw);
  const lp = await api('PUT', `/api/users/${techA2.id}/password`, { cookie: cAdminA, json: { newPassword: 'Legacy-pass-123' } });
  check('legacy admin-set password still works and ends sessions', lp.status === 200 && (await api('GET', '/api/home/summary', { cookie: cT2 })).status === 401 && (await loginRaw(techA2.email, 'Legacy-pass-123')).status === 200, JSON.stringify(lp));
  check('legacy: admin B cannot set password of an A user', [403, 404].includes((await api('PUT', `/api/users/${techA2.id}/password`, { cookie: cAdminB, json: { newPassword: 'Evil-pass-1234' } })).status));
  // forgot-password creates a hashed row too
  await api('POST', '/api/auth/forgot-password', { json: { email: techB.email } });
  const fp = await q('SELECT token FROM password_resets WHERE user_id = ?', [techB.id]);
  check('public forgot-password stores a hashed token as well', fp.length === 1 && fp[0].token.startsWith('sha256:'));

  console.log(`\n${passed} passed, ${failed} failed`);
}

main()
  .catch((err) => { console.error(err); failed++; })
  .finally(async () => {
    try { await db.end?.(); } catch { /* ignore */ }
    process.exit(failed ? 1 : 0);
  });
