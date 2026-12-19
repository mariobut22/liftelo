#!/usr/bin/env node
/*
 * Location assignments test (table location_assignments, /api/location-assignments, PUT /api/locations/:id/assignee, assignee info in the
 * locations list, "my RMS" in GET /api/rms/deadlines, the once-per-month in-app reminder for the assigned technician), against a THROWAWAY
 * MySQL/MariaDB. Same setup/refusal rules as rms-deadlines-test.js (database "tt" / "*_test" on localhost, all migrations applied, incl.
 * 20261209_location_assignments.sql; the test renames the table at the end to prove the app works without the migration).
 *
 *   TENANT_TEST_DB_HOST=127.0.0.1 TENANT_TEST_DB_PORT=3702 TENANT_TEST_DB_USER=root TENANT_TEST_DB_NAME=tt \
 *   node backend/scripts/location-assignments-test.js
 *
 * The server runs with NODE_ENV=test, where GET /api/rms/deadlines honours ?today=YYYY-MM-DD (deterministic dates).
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
const PORT = Number(process.env.TENANT_TEST_PORT || 3573);
Object.assign(process.env, {
  DB_HOST: cfg.host, DB_PORT: cfg.port, DB_USER: cfg.user, DB_PASSWORD: cfg.password, DB_NAME: cfg.name,
  SESSION_SECRET: 'location-assignments-test-secret', PORT: String(PORT), NODE_ENV: 'test', EMAIL_WORKER_ENABLED: 'false',
  MULTI_COMPANY_ENABLED: 'false'
});

const BACKEND = path.join(__dirname, '..');
const bcrypt = require(path.join(BACKEND, 'node_modules', 'bcrypt'));
const db = require(path.join(BACKEND, 'db'));

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) { passed++; console.log(`  ok    ${name}`); } else { failed++; console.log(`  FAIL  ${name} ${detail}`); }
};

const BASE = `http://127.0.0.1:${PORT}`;
async function api(method, url, { cookie, body } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  let res;
  try {
    res = await fetch(BASE + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(30000) });
  } catch {
    return { status: 0, body: 'no response (timeout)' };
  }
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed };
}
async function login(email, password) {
  const res = await fetch(`${BASE}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password })
  });
  if (res.status !== 200) throw new Error(`login ${email} -> ${res.status}`);
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')];
  return raw.map((c) => c.split(';')[0]).join('; ');
}


async function main() {
  const tag = Date.now().toString(36);
  const pw = 'Test-pass-123';
  const hash = await bcrypt.hash(pw, 4);
  const q = async (sql, params = []) => (await db.query(sql, params))[0];
  const count = async (sql, params) => Number((await q(sql, params))[0].c);
  const assignmentsUtil = require(path.join(BACKEND, 'utils', 'locationAssignments'));

  const mkCompany = async (name) => (await q(
    "INSERT INTO companies (name, created_at, default_language) VALUES (?, '2020-01-01 00:00:00', 'hr')", [`${name} ${tag}`])).insertId;
  const A = await mkCompany('Asg A');
  const B = await mkCompany('Asg B');
  const mkUser = async (label, companyId, role, language = null) => {
    const email = `${label}-${tag}@asg.test`;
    const r = await q(
      `INSERT INTO users (username, password, password_hash, role, full_name, company_id, email, is_active, is_verified, global_role, language)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 'user', ?)`,
      [`${label}-${tag}`, hash, hash, role === 'viewer' ? 'technician' : role, label, companyId, email, language]
    );
    await q('INSERT INTO user_companies (user_id, company_id, role) VALUES (?, ?, ?)', [r.insertId, companyId, role]);
    return { id: r.insertId, email, name: label };
  };
  const adminA = await mkUser('adminA', A, 'admin', 'en');
  const tech1 = await mkUser('tech1A', A, 'technician', 'hr');
  const tech2 = await mkUser('tech2A', A, 'technician', 'en');
  const tech3 = await mkUser('tech3A', A, 'technician');
  const viewerA = await mkUser('viewerA', A, 'viewer');
  const inactiveA = await mkUser('inactiveA', A, 'technician');
  await q('UPDATE users SET is_active = 0 WHERE id = ?', [inactiveA.id]);
  const adminB = await mkUser('adminB', B, 'admin', 'en');
  const techB = await mkUser('techB', B, 'technician', 'en');

  const mkLocation = async (companyId, name) => (await q(
    'INSERT INTO locations (name, address, company_id, rms_frequency) VALUES (?, ?, ?, 1)', [`${name}-${tag}`, `${name} street 1`, companyId])).insertId;
  const L = [];
  for (let i = 1; i <= 6; i++) L.push(await mkLocation(A, `L${i}`));
  const [L1, L2, L3, L4, L5, L6] = L;
  const LB1 = await mkLocation(B, 'LB1');
  for (const companyId of [A, B]) {
    await q(`INSERT INTO company_subscriptions (company_id, plan_id, status, trial_ends_at, current_period_end)
             SELECT ?, id, 'active', NULL, DATE_ADD(NOW(), INTERVAL 30 DAY) FROM subscription_plans WHERE code = 'corporate' LIMIT 1`, [companyId]).catch(() => {});
  }

  require(path.join(BACKEND, 'index.js'));
  await new Promise((r) => setTimeout(r, 1500));
  const cAdmin = await login(adminA.email, pw);
  const cT1 = await login(tech1.email, pw);
  const cT2 = await login(tech2.email, pw);
  const cViewer = await login(viewerA.email, pw);
  const cAdminB = await login(adminB.email, pw);
  const cTechB = await login(techB.email, pw);

  const put = (cookie, locationId, user_id) => api('PUT', `/api/locations/${locationId}/assignee`, { cookie, body: { user_id } });
  const bulk = (cookie, user_id, location_ids) => api('POST', '/api/location-assignments/bulk', { cookie, body: { user_id, location_ids } });
  const list = (cookie, qs = '') => api('GET', `/api/location-assignments${qs}`, { cookie });
  const locs = (cookie, qs = '') => api('GET', `/api/locations${qs}`, { cookie });
  const activeRows = (locationId) => count('SELECT COUNT(*) c FROM location_assignments WHERE company_id IN (?, ?) AND location_id = ? AND ended_at IS NULL', [A, B, locationId]);
  const allRows = (locationId) => count('SELECT COUNT(*) c FROM location_assignments WHERE location_id = ?', [locationId]);
  const idsOf = (rows) => (rows || []).map((x) => x.id).sort((a, b) => a - b);
  const sorted = (arr) => arr.slice().sort((a, b) => a - b);
  const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

  console.log('\n[access]');
  check('anonymous GET -> 401', (await list(null)).status === 401);
  let r = await put(cT1, L1, tech1.id);
  check('technician PUT assignee -> 403 assignments_admin_only', r.status === 403 && r.body.code === 'assignments_admin_only', JSON.stringify(r.body));
  r = await put(cViewer, L1, tech1.id);
  check('viewer PUT assignee -> 403', r.status === 403, JSON.stringify(r.body));
  r = await bulk(cT1, tech1.id, [L1]);
  check('technician bulk -> 403', r.status === 403 && r.body.code === 'assignments_admin_only', JSON.stringify(r.body));
  r = await bulk(cViewer, tech1.id, [L1]);
  check('viewer bulk -> 403', r.status === 403, JSON.stringify(r.body));
  check('nothing was written by forbidden calls', await count('SELECT COUNT(*) c FROM location_assignments WHERE company_id = ?', [A]) === 0);
  r = await list(cAdmin);
  check('admin GET -> 200 with assignable users (admin + active technicians, no viewer/inactive/other company)',
    r.status === 200 && same(r.body.assignees.map((x) => x.id), [adminA.id, tech1.id, tech2.id, tech3.id]), JSON.stringify(r.body.assignees));
  check('admin GET: total_locations 6, unassigned 6, counts all zero', r.body.total_locations === 6 && r.body.unassigned_count === 6 && r.body.counts.every((c) => c.location_count === 0));

  console.log('\n[assign / idempotent / reassign / unassign]');
  r = await put(cAdmin, L1, tech1.id);
  check('assign L1 -> tech1: 200 changed', r.status === 200 && r.body.changed === true && r.body.user_id === tech1.id, JSON.stringify(r.body));
  check('one active row', await activeRows(L1) === 1);
  r = await put(cAdmin, L1, tech1.id);
  check('same assignee again -> changed false, still one row in total', r.status === 200 && r.body.changed === false && await allRows(L1) === 1);
  let lr = await locs(cAdmin);
  let row1 = lr.body.find((x) => x.id === L1);
  check('admin list shows assignee {id,name} for L1', row1 && row1.assignee && row1.assignee.id === tech1.id && row1.assignee.name === 'tech1A' && row1.assigned_to_me === false, JSON.stringify(row1));
  check('other locations have assignee null', lr.body.filter((x) => x.id !== L1 && x.assignee === null).length === 5);
  lr = await locs(cT1);
  check('tech1 sees assigned_to_me for L1', lr.body.find((x) => x.id === L1).assigned_to_me === true);
  lr = await locs(cT2);
  row1 = lr.body.find((x) => x.id === L1);
  check('tech2 sees the assignee name but assigned_to_me false', row1.assignee.id === tech1.id && row1.assigned_to_me === false);
  lr = await locs(cViewer);
  check('viewer gets no assignee info', lr.body.every((x) => x.assignee === null && x.assigned_to_me === false));
  check('?mine=1 for tech1 -> only L1', same(idsOf((await locs(cT1, '?mine=1')).body), [L1]));
  check('?mine=1 for tech2 -> none', (await locs(cT2, '?mine=1')).body.length === 0);
  check('?unassigned=1 -> the other five', same(idsOf((await locs(cAdmin, '?unassigned=1')).body), [L2, L3, L4, L5, L6]));
  check('with-last-activity?mine=1 for tech1 -> only L1', same(idsOf((await api('GET', '/api/locations/with-last-activity?mine=1', { cookie: cT1 })).body), [L1]));
  check('with-last-activity carries assignee', (await api('GET', '/api/locations/with-last-activity', { cookie: cAdmin })).body.find((x) => x.id === L1).assignee.id === tech1.id);
  r = await api('GET', `/api/locations/${L1}`, { cookie: cT1 });
  check('GET /api/locations/:id carries assignee + assigned_to_me', r.status === 200 && r.body.assignee.id === tech1.id && r.body.assigned_to_me === true);
  r = await list(cT1);
  check('technician GET -> only own assignments', r.status === 200 && same(r.body.my_location_ids, [L1]) && r.body.assignments.length === 1 && r.body.assignments[0].user_id === tech1.id, JSON.stringify(r.body));
  r = await list(cT2);
  check('other technician sees none of them', r.status === 200 && r.body.assignments.length === 0 && r.body.my_location_ids.length === 0);
  r = await list(cViewer);
  check('viewer GET -> nothing extra', r.status === 200 && r.body.assignments.length === 0);

  r = await put(cAdmin, L1, tech2.id);
  check('reassign L1 -> tech2', r.status === 200 && r.body.changed === true);
  const hist = await q('SELECT user_id, assigned_by, ended_at, ended_by FROM location_assignments WHERE location_id = ? ORDER BY id', [L1]);
  check('history: 2 rows, first ended by the admin, second active', hist.length === 2 && hist[0].ended_at && hist[0].ended_by === adminA.id && hist[0].user_id === tech1.id && !hist[1].ended_at && hist[1].user_id === tech2.id && hist[1].assigned_by === adminA.id, JSON.stringify(hist));
  check('exactly one active row after reassign', await activeRows(L1) === 1);
  r = await put(cAdmin, L1, null);
  check('unassign -> 200 changed, no active row, history kept (2 rows)', r.status === 200 && r.body.changed === true && await activeRows(L1) === 0 && await allRows(L1) === 2);
  r = await put(cAdmin, L1, null);
  check('unassign again -> changed false, nothing inserted', r.body.changed === false && await allRows(L1) === 2);
  let dup = null;
  await q('INSERT INTO location_assignments (company_id, location_id, user_id) VALUES (?, ?, ?)', [A, L6, tech1.id]);
  try { await q('INSERT INTO location_assignments (company_id, location_id, user_id) VALUES (?, ?, ?)', [A, L6, tech2.id]); } catch (e) { dup = e; }
  check('DB refuses a second ACTIVE row for the same location (unique key)', dup && dup.errno === 1062, dup && dup.message);
  await q('UPDATE location_assignments SET ended_at = NOW() WHERE location_id = ?', [L6]);
  r = await put(cAdmin, L1, adminA.id);
  check('an admin can be the responsible person', r.status === 200 && r.body.changed === true);
  await put(cAdmin, L1, null);
  check('audit rows written (assign, reassign, unassign) with company_id and ids',
    await count("SELECT COUNT(*) c FROM audit_logs WHERE company_id = ? AND action IN ('location_assignment.assign','location_assignment.reassign','location_assignment.unassign')", [A]) === 5);
  check('audit metadata has location and users', await count("SELECT COUNT(*) c FROM audit_logs WHERE company_id = ? AND action = 'location_assignment.reassign' AND JSON_EXTRACT(metadata, '$.from_user_id') = ? AND JSON_EXTRACT(metadata, '$.to_user_id') = ?", [A, tech1.id, tech2.id]) === 1);

  console.log('\n[validation + tenant isolation of single assignment]');
  for (const [label, uid] of [['viewer', viewerA.id], ['user of another company', techB.id], ['deactivated user', inactiveA.id], ['nonexistent user', 99999999]]) {
    r = await put(cAdmin, L2, uid);
    check(`assignee ${label} -> 400 assignee_invalid`, r.status === 400 && r.body.code === 'assignee_invalid', JSON.stringify(r.body));
  }
  r = await api('PUT', `/api/locations/${L2}/assignee`, { cookie: cAdmin, body: {} });
  check('missing user_id -> 400 invalid_request', r.status === 400 && r.body.code === 'invalid_request');
  r = await api('PUT', `/api/locations/${L2}/assignee`, { cookie: cAdmin, body: { user_id: 'abc' } });
  check('user_id "abc" -> 400', r.status === 400);
  r = await put(cAdmin, LB1, tech1.id);
  check('location of another company -> 404 location_not_found', r.status === 404 && r.body.code === 'location_not_found');
  r = await put(cAdmin, 99999999, tech1.id);
  check('nonexistent location -> 404', r.status === 404);
  r = await put(cAdminB, L2, techB.id);
  check('admin B cannot assign a location of company A (404)', r.status === 404);
  r = await put(cAdminB, LB1, tech1.id);
  check('admin B cannot assign a user of company A (400)', r.status === 400 && r.body.code === 'assignee_invalid');
  check('no assignment rows exist for L2 and LB1', await allRows(L2) === 0 && await allRows(LB1) === 0);

  console.log('\n[bulk]');
  r = await bulk(cAdmin, tech1.id, [L2, L3, L4]);
  check('bulk tech1 <- L2,L3,L4: changed 3', r.status === 200 && r.body.requested === 3 && r.body.changed === 3, JSON.stringify(r.body));
  r = await bulk(cAdmin, tech1.id, [L2, L2]);
  check('duplicate ids are deduplicated, already assigned -> changed 0', r.status === 200 && r.body.requested === 1 && r.body.changed === 0, JSON.stringify(r.body));
  r = await bulk(cAdmin, tech1.id, [L5, LB1]);
  check('bulk with a foreign location -> 404 and NOTHING changed (atomic)', r.status === 404 && await allRows(L5) === 0, JSON.stringify(r.body));
  r = await bulk(cAdmin, viewerA.id, [L5]);
  check('bulk with an invalid assignee -> 400, nothing changed', r.status === 400 && r.body.code === 'assignee_invalid' && await allRows(L5) === 0);
  r = await bulk(cAdmin, tech1.id, Array.from({ length: 501 }, (_, i) => i + 1));
  check('501 locations -> 400 too_many_locations', r.status === 400 && r.body.code === 'too_many_locations');
  check('empty list / non-array / non-integer -> 400', (await bulk(cAdmin, tech1.id, [])).status === 400 && (await bulk(cAdmin, tech1.id, 'x')).status === 400 && (await bulk(cAdmin, tech1.id, [1.5])).status === 400);
  r = await api('POST', '/api/location-assignments/bulk', { cookie: cAdmin, body: { location_ids: [L5] } });
  check('missing user_id -> 400', r.status === 400);
  r = await bulk(cAdmin, tech2.id, [L3, L4]);
  check('bulk reassign L3,L4 -> tech2', r.status === 200 && r.body.changed === 2);
  r = await bulk(cAdmin, adminA.id, [L1]);
  r = await list(cAdmin);
  const countOf = (uid) => r.body.counts.find((c) => c.user_id === uid).location_count;
  check('counts: tech1 1 (L2), tech2 2 (L3,L4), admin 1 (L1), unassigned 2 (L5,L6)',
    countOf(tech1.id) === 1 && countOf(tech2.id) === 2 && countOf(adminA.id) === 1 && r.body.unassigned_count === 2 && r.body.inactive_assignee_count === 0, JSON.stringify(r.body.counts) + r.body.unassigned_count);
  r = await bulk(cAdmin, null, [L1]);
  check('bulk unassign (user_id null)', r.status === 200 && r.body.changed === 1 && await activeRows(L1) === 0);
  check('bulk audit rows with company_id', await count("SELECT COUNT(*) c FROM audit_logs WHERE company_id = ? AND action = 'location_assignment.bulk'", [A]) >= 5);
  r = await list(cAdminB);
  check('admin B sees only company B (no assignments of A, 1 location, only B people)',
    r.status === 200 && r.body.assignments.length === 0 && r.body.total_locations === 1 && r.body.unassigned_count === 1 && same(r.body.assignees.map((x) => x.id), [adminB.id, techB.id]), JSON.stringify(r.body));
  r = await bulk(cAdminB, techB.id, [L2]);
  check('admin B bulk on a location of A -> 404, A untouched', r.status === 404 && await activeRows(L2) === 1);
  check('B location list has no assignee from A', (await locs(cAdminB)).body.every((x) => x.assignee === null));

  console.log('\n[assignee that becomes inactive counts as unassigned]');
  await bulk(cAdmin, tech3.id, [L5]);
  await q('UPDATE users SET is_active = 0, disabled_at = NOW() WHERE id = ?', [tech3.id]);
  r = await list(cAdmin);
  check('admin sees the warning count and the location id', r.body.inactive_assignee_count === 1 && same(r.body.inactive_assignee_location_ids, [L5]) && r.body.assignments.find((a) => a.location_id === L5).assignee_active === false, JSON.stringify(r.body));
  check('unassigned_count includes it (L1, L5, L6 = 3) and tech3 is no longer assignable', r.body.unassigned_count === 3 && !r.body.assignees.some((a) => a.id === tech3.id));
  check('location list shows L5 as unassigned', (await locs(cAdmin)).body.find((x) => x.id === L5).assignee === null);
  check('tech3 is not offered as assignee', (await put(cAdmin, L6, tech3.id)).body.code === 'assignee_invalid');
  r = await put(cAdmin, L5, null);
  check('admin can clear the stale assignment (history row ended)', r.body.changed === true && await activeRows(L5) === 0);
  await q('INSERT INTO location_assignments (company_id, location_id, user_id) VALUES (?, ?, ?)', [A, L6, tech3.id]); // stale on L6 for the deadline test

  console.log('\n[deadlines: my RMS + per-row assignee]');
  await bulk(cAdmin, tech1.id, [L1, L2]);
  await bulk(cAdmin, tech2.id, [L3, L4]);
  const visit = (companyId, locationId, userId, date) => q('INSERT INTO rms_visits (location_id, user_id, visit_date, company_id) VALUES (?, ?, ?, ?)', [locationId, userId, date, companyId]);
  await visit(A, L1, tech1.id, '2026-11-05 10:00:00'); // done in Nov
  await visit(A, L2, tech1.id, '2026-10-12 10:00:00'); // Oct only: missing, not overdue
  await visit(A, L3, tech2.id, '2026-09-12 10:00:00'); // Sep only: missing + overdue
  // L4 never serviced, L5 unassigned never, L6 stale assignee never
  const get = (cookie, today) => api('GET', `/api/rms/deadlines?today=${today}`, { cookie });
  const notifs = (userId, link) => count("SELECT COUNT(*) c FROM notifications WHERE user_id = ? AND type = 'rms_deadline_assigned'" + (link ? ' AND link = ?' : ''), link ? [userId, link] : [userId]);
  const outbox0 = await count('SELECT COUNT(*) c FROM email_outbox');
  r = await get(cT1, '2026-11-10');
  const d1 = r.body;
  check('company-wide numbers unchanged: 5 missing (L2..L6), 2 overdue? (L3 only)', d1.missing_count === 5 && same(d1.overdue_locations.map((x) => x.id), [L3]), JSON.stringify({ m: d1.missing_count, o: d1.overdue_locations }));
  check('assignments_available true; tech1 mine: 2 assigned, 2 expected, 1 done, 1 missing (L2), 0 overdue',
    d1.assignments_available === true && d1.mine.assigned_count === 2 && d1.mine.expected === 2 && d1.mine.done === 1 && d1.mine.missing_count === 1 && d1.mine.overdue_count === 0 && d1.mine.missing_locations[0].id === L2, JSON.stringify(d1.mine));
  const rowL3 = d1.missing_locations.find((x) => x.id === L3);
  const rowL5 = d1.missing_locations.find((x) => x.id === L5);
  const rowL6 = d1.missing_locations.find((x) => x.id === L6);
  check('rows carry the assignee; L3 is tech2 (not me), L5 unassigned, stale/inactive L6 unassigned',
    rowL3.assignee.id === tech2.id && rowL3.assigned_to_me === false && rowL5.assignee === null && rowL6.assignee === null && d1.missing_locations.find((x) => x.id === L2).assigned_to_me === true);
  r = await get(cT2, '2026-11-10');
  check('tech2 mine: 2 missing (L3, L4), 1 overdue (L3)', r.body.mine.missing_count === 2 && r.body.mine.overdue_count === 1 && r.body.mine.overdue_locations[0].id === L3 && r.body.mine.overdue_locations[0].assigned_to_me === true, JSON.stringify(r.body.mine));
  r = await get(cAdmin, '2026-11-10');
  check('admin: complete list, own part empty', r.body.missing_count === 5 && r.body.mine.assigned_count === 0 && r.body.mine.missing_count === 0 && r.body.missing_locations.find((x) => x.id === L2).assignee.id === tech1.id);
  r = await get(cViewer, '2026-11-10');
  check('viewer: same totals, no assignee info, no mine', r.body.missing_count === 5 && r.body.mine === null && r.body.assignments_available === false && r.body.missing_locations.every((x) => x.assignee === undefined));
  r = await get(cAdminB, '2026-11-10');
  check('company B deadlines carry no assignee of company A', r.body.missing_locations.every((x) => x.assignee === null) && r.body.mine.assigned_count === 0);

  console.log('\n[notification for the assigned person]');
  const link11 = '/dashboard/rms-overview?deadline=2026-11&mine=1';
  check('11-10 (20 days left): tech2 has an OVERDUE location -> already notified; tech1 (only missing) not yet',
    await notifs(tech2.id, link11) === 1 && await notifs(tech1.id) === 0, `t2=${await notifs(tech2.id)} t1=${await notifs(tech1.id)}`);
  check('nobody else (admin, viewer, inactive tech3, unassigned) got one', await notifs(adminA.id) === 0 && await notifs(viewerA.id) === 0 && await notifs(tech3.id) === 0);
  await get(cT1, '2026-11-26'); // 4 days left
  check('11-26 (4 days left): tech1 gets ONE', await notifs(tech1.id, link11) === 1);
  await Promise.all([1, 2, 3, 4, 5, 6].map((i) => get(i % 2 ? cT1 : cT2, '2026-11-27')));
  await get(cAdmin, '2026-11-28');
  check('repeated + 6 concurrent calls -> still one each', await notifs(tech1.id, link11) === 1 && await notifs(tech2.id, link11) === 1);
  const n1 = (await q("SELECT title, message, link, is_read FROM notifications WHERE user_id = ? AND type = 'rms_deadline_assigned'", [tech1.id]))[0];
  const n2 = (await q("SELECT title, message FROM notifications WHERE user_id = ? AND type = 'rms_deadline_assigned'", [tech2.id]))[0];
  check('tech1 (hr) gets Croatian text with the count (1 location, 4 days)', n1.title === 'Vaš RMS je na redu' && /1/.test(n1.message) && /4/.test(n1.message) && n1.link === link11, JSON.stringify(n1));
  check('tech2 (en) gets English text; his count is 2 (L3 overdue/missing + L4 missing) at 11-26', n2.title === 'Your RMS is due' && /locations still need RMS: [12]\b/.test(n2.message), JSON.stringify(n2));
  await q('UPDATE notifications SET is_read = 1 WHERE user_id = ?', [tech1.id]);
  await get(cT1, '2026-11-29');
  check('reading a reminder does not bring it back', await notifs(tech1.id) === 1);
  await get(cT1, '2026-12-28');
  check('next month -> a new one', await notifs(tech1.id, '/dashboard/rms-overview?deadline=2026-12&mine=1') === 1 && await notifs(tech1.id) === 2);
  check('no e-mail queued by any of it', await count('SELECT COUNT(*) c FROM email_outbox') === outbox0);
  check('no assigned-type notification for admin A in 2026-12 (admin reminder is a separate type)', await notifs(adminA.id) === 0);
  await visit(B, LB1, adminB.id, '2026-08-10 09:00:00');
  await bulk(cAdminB, techB.id, [LB1]);
  r = await get(cTechB, '2026-08-28');
  check('company B: everything of mine is done -> mine has 0 missing and NO notification', r.body.mine.assigned_count === 1 && r.body.mine.missing_count === 0 && await notifs(techB.id) === 0, JSON.stringify(r.body.mine));
  r = await get(cTechB, '2026-09-28');
  check('company B next month, missing near month end -> notified once', await notifs(techB.id, '/dashboard/rms-overview?deadline=2026-09&mine=1') === 1);

  console.log('\n[assignment notifications]');
  let r2;
  const N = [];
  for (let i = 1; i <= 4; i++) N.push(await mkLocation(A, `N${i}`));
  const NB = await mkLocation(B, 'NB');
  const locAN = (userId, link) => count("SELECT COUNT(*) c FROM notifications WHERE user_id = ? AND type = 'location_assigned'" + (link ? ' AND link = ?' : ''), link ? [userId, link] : [userId]);
  const lastAN = async (userId) => (await q("SELECT title, message, link FROM notifications WHERE user_id = ? AND type = 'location_assigned' ORDER BY id DESC LIMIT 1", [userId]))[0];
  const base = {};
  for (const u of [adminA, tech1, tech2, tech3, techB]) base[u.id] = await locAN(u.id);
  const dl = async (u) => (await locAN(u.id)) - base[u.id];
  const outboxN = await count('SELECT COUNT(*) c FROM email_outbox');
  r = await bulk(cAdmin, tech2.id, [N[0], N[1], N[2]]);
  check('bulk of 3 -> ONE notification for the technician', r.status === 200 && r.body.changed === 3 && await dl(tech2) === 1, JSON.stringify(r.body));
  let n = await lastAN(tech2.id);
  check('bulk notification: link ?mine=1, count and actor in the text (en)', n && n.link === '/dashboard/locations?mine=1' && /adminA/.test(n.message) && /3/.test(n.message), JSON.stringify(n));
  r = await bulk(cAdmin, tech2.id, [N[0], N[1], N[2]]);
  check('same bulk again (nothing changed) -> no second notification', r.status === 200 && r.body.changed === 0 && await dl(tech2) === 1);
  r = await put(cAdmin, N[3], tech1.id);
  n = await lastAN(tech1.id);
  check('single assign -> one notification naming the location, link to it (hr)', r.status === 200 && await dl(tech1) === 1 && n.link === `/dashboard/locations/${N[3]}` && n.message.includes(`N4-${tag}`) && /dodijelio/.test(n.message), JSON.stringify(n));
  r = await put(cAdmin, N[3], tech1.id);
  check('same single assign again -> no duplicate', await dl(tech1) === 1);
  r = await bulk(cAdmin, tech2.id, [N[3]]);
  n = await lastAN(tech2.id);
  check('bulk of 1 changed location (reassign tech1 -> tech2) -> notification names the location', r.status === 200 && r.body.changed === 1 && await dl(tech2) === 2 && n.link === `/dashboard/locations/${N[3]}`, JSON.stringify(n));
  check('reassigned-away technician gets nothing extra', await dl(tech1) === 1);
  r = await bulk(cAdmin, tech3.id, [N[0]]);
  check('disabled technician cannot be assigned (400) and gets no notification', r.status === 400 && await dl(tech3) === 0);
  r = await bulk(cAdmin, adminA.id, [N[1], N[2]]);
  check('self-assign (bulk) -> no notification for the admin', r.status === 200 && await dl(adminA) === 0);
  r = await put(cAdmin, N[3], adminA.id);
  check('self-assign (single) -> no notification', r.status === 200 && await dl(adminA) === 0);
  const before = await count("SELECT COUNT(*) c FROM notifications WHERE type = 'location_assigned'");
  r = await bulk(cAdmin, null, [N[0], N[1], N[2], N[3]]);
  r2 = await put(cAdmin, N[0], null);
  check('unassign (bulk and single) -> no notification', r.status === 200 && r2.status === 200 && await count("SELECT COUNT(*) c FROM notifications WHERE type = 'location_assigned'") === before);
  const t2 = await locAN(tech2.id);
  await q('RENAME TABLE notifications TO notifications_off');
  try {
    r = await bulk(cAdmin, tech2.id, [N[0], N[1]]);
    r2 = await put(cAdmin, N[2], tech2.id);
  } finally { await q('RENAME TABLE notifications_off TO notifications'); }
  check('notification insert fails -> bulk and single assignment still succeed and are saved',
    r.status === 200 && r.body.changed === 2 && r2.status === 200 && r2.body.changed === true && await activeRows(N[0]) === 1 && await activeRows(N[2]) === 1, JSON.stringify([r.body, r2.body]));
  check('no notification was written by the failed attempts', await locAN(tech2.id) === t2);
  r = await bulk(cAdmin, techB.id, [N[3]]);
  check('company A admin cannot notify a company B technician (400, nothing created)', r.status === 400 && await dl(techB) === 0);
  r = await bulk(cAdminB, tech1.id, [NB]);
  check('company B admin cannot assign/notify an A technician (400)', r.status === 400 && await dl(tech1) === 1);
  r = await bulk(cAdminB, techB.id, [NB]);
  check('company B assignment notifies only the B technician', r.status === 200 && await dl(techB) === 1 && (await lastAN(techB.id)).link === `/dashboard/locations/${NB}`);
  check('no e-mail queued by assignment notifications', await count('SELECT COUNT(*) c FROM email_outbox') === outboxN);

  await q('DELETE FROM locations WHERE id IN (?, ?, ?, ?, ?)', [...N, NB]); // keep the later counts (6 locations) intact

  console.log('\n[works without the migration]');
  await q('RENAME TABLE location_assignments TO location_assignments_off');
  assignmentsUtil.resetLocationAssignmentsCache();
  r = await list(cAdmin);
  check('GET -> 503 assignments_unavailable', r.status === 503 && r.body.code === 'assignments_unavailable');
  r = await put(cAdmin, L2, tech1.id);
  check('PUT -> 503', r.status === 503 && r.body.code === 'assignments_unavailable');
  r = await bulk(cAdmin, tech1.id, [L2]);
  check('bulk -> 503', r.status === 503 && r.body.code === 'assignments_unavailable');
  lr = await locs(cT1);
  check('locations list still works, assignee null everywhere', lr.status === 200 && lr.body.length === 6 && lr.body.every((x) => x.assignee === null && x.assigned_to_me === false));
  check('?mine=1 -> nothing, ?unassigned=1 -> everything', (await locs(cT1, '?mine=1')).body.length === 0 && (await locs(cAdmin, '?unassigned=1')).body.length === 6);
  r = await get(cT1, '2026-11-27');
  check('deadlines still 200, assignments_available false, mine null, totals intact', r.status === 200 && r.body.assignments_available === false && r.body.mine === null && r.body.missing_count === 5, JSON.stringify(r.body).slice(0, 200));
  check('no notification created without the table', await notifs(tech1.id) === 2);
  await q('RENAME TABLE location_assignments_off TO location_assignments');
  assignmentsUtil.resetLocationAssignmentsCache();
  check('after the table is back everything works again', (await list(cAdmin)).status === 200);

  console.log('\n[never touches RMS data]');
  check('rms_visits of company A unchanged (3 setup rows)', await count('SELECT COUNT(*) c FROM rms_visits WHERE company_id = ?', [A]) === 3);

  console.log(`\n${passed} passed, ${failed} failed`);
}

main()
  .catch((err) => { console.error(err); failed++; })
  .finally(async () => {
    try { await db.end?.(); } catch { /* ignore */ }
    process.exit(failed ? 1 : 0);
  });
