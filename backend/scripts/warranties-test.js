#!/usr/bin/env node
/*
 * Warranties ("jamstva") test against a THROWAWAY MySQL/MariaDB.
 * Same setup/refusal rules as rms-overview-test.js (database "tt" / "*_test" on localhost, FRESH database, all migrations applied
 * incl. 20261203_warranties.sql).
 *
 *   TENANT_TEST_DB_HOST=127.0.0.1 TENANT_TEST_DB_PORT=3571 TENANT_TEST_DB_USER=root TENANT_TEST_DB_NAME=tt \
 *   node backend/scripts/warranties-test.js
 *
 * Proves: pure date maths (month-end edge cases, state boundaries) and SQL/JS agreement; CRUD; role rules (admin writes, technician
 * and viewer read-only); tenant isolation in both directions; elevator/location mismatch; validation codes; derived states and
 * filters; void hides (and is audit-logged with before/after); in-app reminders idempotent (also under parallel calls, never e-mail);
 * summary; global search; calendar.  The API honours ?today=YYYY-MM-DD only because NODE_ENV=test.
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
const PORT = Number(process.env.TENANT_TEST_PORT || 3572);
Object.assign(process.env, {
  DB_HOST: cfg.host, DB_PORT: cfg.port, DB_USER: cfg.user, DB_PASSWORD: cfg.password, DB_NAME: cfg.name,
  SESSION_SECRET: 'warranties-test-secret', PORT: String(PORT), NODE_ENV: 'test', EMAIL_WORKER_ENABLED: 'false',
  MULTI_COMPANY_ENABLED: 'false'
});

const BACKEND = path.join(__dirname, '..');
const bcrypt = require(path.join(BACKEND, 'node_modules', 'bcrypt'));
const db = require(path.join(BACKEND, 'db'));
const W = require(path.join(BACKEND, 'utils', 'warranties'));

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

  console.log('\n[pure date maths]');
  const monthCases = [
    ['2026-01-31', 1, '2026-02-28'], ['2024-01-31', 1, '2024-02-29'], ['2026-08-31', 6, '2027-02-28'], ['2026-03-31', 12, '2027-03-31'],
    ['2020-02-29', 12, '2021-02-28'], ['2020-02-29', 48, '2024-02-29'], ['2026-12-15', 1, '2027-01-15'], ['2026-11-30', 3, '2027-02-28'],
    ['2026-05-31', 1, '2026-06-30'], ['2026-01-01', 240, '2046-01-01']
  ];
  for (const [from, months, expected] of monthCases) check(`${from} + ${months} month(s) = ${expected}`, W.addMonthsYmd(from, months) === expected, W.addMonthsYmd(from, months));
  const T = '2026-12-10';
  const st = (end) => W.deriveState(end, T);
  check('end = today -> expiring_soon, 0 days left (still valid on the end day)', st('2026-12-10').state === 'expiring_soon' && st('2026-12-10').days_left === 0);
  check('end = yesterday -> expired (-1)', st('2026-12-09').state === 'expired' && st('2026-12-09').days_left === -1);
  check('60 days left -> expiring_soon', st('2027-02-08').state === 'expiring_soon' && st('2027-02-08').days_left === 60);
  check('61 days left -> active', st('2027-02-09').state === 'active' && st('2027-02-09').days_left === 61);
  check('year boundary: 2026-12-31 vs today 2027-01-01 expired', W.deriveState('2026-12-31', '2027-01-01').state === 'expired');
  check('parseYmd rejects 2026-02-30 and junk', W.parseYmd('2026-02-30') === null && W.parseYmd('x') === null && W.parseYmd('2026-02-28') !== null);

  const mkCompany = async (name) => (await q('INSERT INTO companies (name) VALUES (?)', [`${name} ${tag}`])).insertId;
  const A = await mkCompany('War A');
  const B = await mkCompany('War B');
  const mkUser = async (label, companyId, role) => {
    const email = `${label}-${tag}@war.test`;
    const r = await q(
      `INSERT INTO users (username, password, password_hash, role, full_name, company_id, email, is_active, is_verified, global_role)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 'user')`,
      [`${label}-${tag}`, hash, hash, role === 'viewer' ? 'technician' : role, label, companyId, email]
    );
    await q('INSERT INTO user_companies (user_id, company_id, role) VALUES (?, ?, ?)', [r.insertId, companyId, role]);
    return { id: r.insertId, email };
  };
  const adminA = await mkUser('adminA', A, 'admin');
  const admin2A = await mkUser('admin2A', A, 'admin');
  const techA = await mkUser('techA', A, 'technician');
  const viewerA = await mkUser('viewerA', A, 'viewer');
  const adminB = await mkUser('adminB', B, 'admin');
  const mkLocation = async (companyId, name) => (await q('INSERT INTO locations (name, address, company_id) VALUES (?, ?, ?)', [name, `${name} street 1`, companyId])).insertId;
  const mkElevator = async (companyId, locationId, label) => (await q('INSERT INTO elevators (location_id, label, company_id) VALUES (?, ?, ?)', [locationId, label, companyId])).insertId;
  const locA = await mkLocation(A, `WarLocA-${tag}`);
  const locA2 = await mkLocation(A, `WarLocA2-${tag}`);
  const locB = await mkLocation(B, `WarLocB-${tag}`);
  const elA1 = await mkElevator(A, locA, 'EL-A1');
  const elA2 = await mkElevator(A, locA, 'EL-A2');
  const elA3 = await mkElevator(A, locA2, 'EL-A3');
  const elB1 = await mkElevator(B, locB, 'EL-B1');
  for (const companyId of [A, B]) {
    await q(`INSERT INTO company_subscriptions (company_id, plan_id, status, trial_ends_at, current_period_end)
             SELECT ?, id, 'active', NULL, DATE_ADD(NOW(), INTERVAL 30 DAY) FROM subscription_plans WHERE code = 'corporate' LIMIT 1`, [companyId]).catch(() => {});
  }

  require(path.join(BACKEND, 'index.js'));
  await new Promise((r) => setTimeout(r, 1500));
  const cAdmin = await login(adminA.email, pw);
  const cAdmin2 = await login(admin2A.email, pw);
  const cTech = await login(techA.email, pw);
  const cViewer = await login(viewerA.email, pw);
  const cAdminB = await login(adminB.email, pw);
  const tq = `today=${T}`;
  const list = (cookie, qs = '') => api('GET', `/api/warranties?${tq}${qs ? `&${qs}` : ''}`, { cookie });
  const create = (cookie, body) => api('POST', `/api/warranties?${tq}`, { cookie, json: body });

  console.log('\n[create + derived fields]');
  const base = { location_id: locA, elevator_id: elA1, title: 'Frekvencijski regulator Yaskawa', installed_on: '2026-11-15', duration_months: 24, supplier: 'Yaskawa', document_ref: 'R-2026/114', notes: 'Racun u mapi' };
  const c1 = await create(cAdmin, base);
  check('admin POST -> 201', c1.status === 201 && c1.body?.id > 0, JSON.stringify(c1));
  check('end date 2028-11-15, state active, elevator label + location name', c1.body?.end_date === '2028-11-15' && c1.body?.state === 'active' && c1.body?.elevator_label === 'EL-A1' && c1.body?.location_name === `WarLocA-${tag}`, JSON.stringify(c1.body));
  check('days_left = days between 2026-12-10 and 2028-11-15 (706)', c1.body?.days_left === 706, String(c1.body?.days_left));
  check('optional fields stored', c1.body?.supplier === 'Yaskawa' && c1.body?.document_ref === 'R-2026/114' && c1.body?.notes === 'Racun u mapi');
  const minimal = await create(cAdmin, { location_id: locA, elevator_id: elA2, title: 'Uzad', installed_on: '2026-01-31', duration_months: 1 });
  check('month-end: 2026-01-31 + 1 month -> 2026-02-28, expired', minimal.body?.end_date === '2026-02-28' && minimal.body?.state === 'expired', JSON.stringify(minimal.body));
  check('optional fields null when absent', minimal.body?.supplier === null && minimal.body?.document_ref === null && minimal.body?.notes === null);
  const sqlParity = [];
  for (const [from, months, expected] of monthCases.slice(0, 9)) {
    const r = await create(cAdmin, { location_id: locA, elevator_id: elA2, title: `parity ${from}+${months}`, installed_on: from, duration_months: months });
    sqlParity.push(r.body?.end_date === expected);
    if (r.body?.id) await api('DELETE', `/api/warranties/${r.body.id}?${tq}`, { cookie: cAdmin });
  }
  check('SQL end date equals the JS month-end maths for all edge cases', sqlParity.every(Boolean), JSON.stringify(sqlParity));
  const future = await create(cAdmin, { location_id: locA, elevator_id: elA2, title: 'Planirano', installed_on: '2027-03-01', duration_months: 12 });
  check('future installation date allowed and flagged starts_in_future', future.status === 201 && future.body?.starts_in_future === true && future.body?.state === 'active', JSON.stringify(future.body));
  const exp60 = await create(cAdmin, { location_id: locA2, elevator_id: elA3, title: 'Vrata kabine', installed_on: '2025-02-08', duration_months: 24 });
  check('ends in 60 days -> expiring_soon', exp60.body?.end_date === '2027-02-08' && exp60.body?.state === 'expiring_soon' && exp60.body?.days_left === 60, JSON.stringify(exp60.body));
  const exp20 = await create(cAdmin, { location_id: locA, elevator_id: elA1, title: 'Kocnica', installed_on: '2025-12-30', duration_months: 12 });
  check('ends in 20 days -> expiring_soon', exp20.body?.end_date === '2026-12-30' && exp20.body?.state === 'expiring_soon' && exp20.body?.days_left === 20, JSON.stringify(exp20.body));
  const endToday = await create(cAdmin, { location_id: locA, elevator_id: elA2, title: 'Zavrsava danas', installed_on: '2025-12-10', duration_months: 12 });
  check('ends today -> still in force', endToday.body?.end_date === '2026-12-10' && endToday.body?.state === 'expiring_soon' && endToday.body?.days_left === 0, JSON.stringify(endToday.body));
  const endedYesterday = await create(cAdmin, { location_id: locA, elevator_id: elA2, title: 'Zavrsilo jucer', installed_on: '2025-12-09', duration_months: 12 });
  check('ended yesterday -> expired', endedYesterday.body?.state === 'expired' && endedYesterday.body?.days_left === -1, JSON.stringify(endedYesterday.body));

  console.log('\n[validation]');
  const bad = async (name, patch, code, status = 400) => {
    const r = await create(cAdmin, { ...base, ...patch });
    check(`${name} -> ${status} ${code}`, r.status === status && r.body?.code === code, JSON.stringify(r));
  };
  await bad('empty title', { title: '   ' }, 'warranty_title_required');
  await bad('title 151 chars', { title: 'x'.repeat(151) }, 'warranty_title_too_long');
  await bad('notes too long', { notes: 'x'.repeat(2001) }, 'warranty_text_too_long');
  await bad('supplier too long', { supplier: 'x'.repeat(151) }, 'warranty_text_too_long');
  await bad('invalid date 2026-02-30', { installed_on: '2026-02-30' }, 'warranty_invalid_installed_on');
  await bad('missing date', { installed_on: undefined }, 'warranty_invalid_installed_on');
  await bad('date before 1990', { installed_on: '1980-01-01' }, 'warranty_invalid_installed_on');
  await bad('date 3 years ahead', { installed_on: '2029-12-10' }, 'warranty_installed_on_too_far');
  await bad('duration 0', { duration_months: 0 }, 'warranty_invalid_duration');
  await bad('duration 241', { duration_months: 241 }, 'warranty_invalid_duration');
  await bad('duration 1.5', { duration_months: 1.5 }, 'warranty_invalid_duration');
  await bad('duration text', { duration_months: 'abc' }, 'warranty_invalid_duration');
  await bad('missing elevator_id', { elevator_id: undefined }, 'missing_required_fields');
  await bad('elevator of another location of the same company', { elevator_id: elA3 }, 'elevator_location_mismatch');
  await bad('unknown elevator', { elevator_id: 99999999 }, 'elevator_not_found', 404);
  await bad('unknown location', { location_id: 99999999 }, 'location_not_found', 404);
  const edge240 = await create(cAdmin, { ...base, title: 'Max', duration_months: 240 });
  check('duration 240 accepted; title of exactly 150 chars accepted', edge240.status === 201 && (await create(cAdmin, { ...base, title: 'y'.repeat(150) })).status === 201);

  console.log('\n[roles]');
  const r1 = await create(cTech, base);
  check('technician POST -> 403 warranties_admin_only', r1.status === 403 && r1.body?.code === 'warranties_admin_only', JSON.stringify(r1));
  const r2 = await create(cViewer, base);
  check('viewer POST -> 403 viewer_read_only', r2.status === 403 && r2.body?.code === 'viewer_read_only', JSON.stringify(r2));
  const id1 = c1.body.id;
  check('technician PUT -> 403', (await api('PUT', `/api/warranties/${id1}?${tq}`, { cookie: cTech, json: { title: 'x' } })).status === 403);
  check('viewer PUT -> 403', (await api('PUT', `/api/warranties/${id1}?${tq}`, { cookie: cViewer, json: { title: 'x' } })).status === 403);
  check('technician DELETE -> 403', (await api('DELETE', `/api/warranties/${id1}?${tq}`, { cookie: cTech })).status === 403);
  check('viewer DELETE -> 403', (await api('DELETE', `/api/warranties/${id1}?${tq}`, { cookie: cViewer })).status === 403);
  for (const [name, cookie] of [['technician', cTech], ['viewer', cViewer], ['admin', cAdmin]]) {
    const r = await list(cookie);
    check(`${name} can read the list`, r.status === 200 && r.body?.items?.length >= 6, JSON.stringify(r).slice(0, 200));
    const s = await api('GET', `/api/warranties/summary?${tq}`, { cookie });
    check(`${name} can read the summary`, s.status === 200 && typeof s.body?.expiring === 'number');
  }
  check('no session -> 401', (await api('GET', '/api/warranties')).status === 401);
  check('row of the technician/viewer attempts was never created', await count('SELECT COUNT(*) c FROM warranties WHERE company_id = ? AND created_by IN (?, ?)', [A, techA.id, viewerA.id]) === 0);

  console.log('\n[filters + order]');
  const all = await list(cAdmin);
  const titles = all.body.items.map((i) => i.title);
  check('in force first, soonest end first; expired after (latest end first)', (() => {
    const inForce = all.body.items.filter((i) => i.state !== 'expired');
    const expired = all.body.items.filter((i) => i.state === 'expired');
    const idx = (i) => all.body.items.indexOf(i);
    const sortedForce = inForce.every((x, n) => n === 0 || inForce[n - 1].end_date <= x.end_date);
    const sortedExp = expired.every((x, n) => n === 0 || expired[n - 1].end_date >= x.end_date);
    return sortedForce && sortedExp && (!expired.length || !inForce.length || idx(expired[0]) > idx(inForce[inForce.length - 1]));
  })(), titles.join(' | '));
  const stateOf = async (s) => (await list(cAdmin, `state=${s}`)).body.items;
  const sActive = await stateOf('active');
  const sExpiring = await stateOf('expiring');
  const sExpired = await stateOf('expired');
  const sForce = await stateOf('in_force');
  check('state=active only active', sActive.length > 0 && sActive.every((i) => i.state === 'active'));
  check('state=expiring only expiring_soon (incl. the 60-day and 0-day edges)', sExpiring.length === 3 && sExpiring.every((i) => i.state === 'expiring_soon'), String(sExpiring.length));
  check('state=expired only expired', sExpired.length === 2 && sExpired.every((i) => i.state === 'expired'), String(sExpired.length));
  check('state=in_force = active + expiring', sForce.length === sActive.length + sExpiring.length);
  check('state=all = in force + expired', all.body.items.length === sForce.length + sExpired.length);
  const within30 = (await list(cAdmin, 'expiring_within_days=30')).body.items;
  check('expiring_within_days=30 -> only the 2 ending within 30 days (0 and 20 days)', within30.length === 2 && within30.every((i) => i.days_left <= 30 && i.days_left >= 0), JSON.stringify(within30.map((i) => i.days_left)));
  check('expiring_within_days=90 -> 3', (await list(cAdmin, 'expiring_within_days=90')).body.items.length === 3);
  check('elevator filter', (await list(cAdmin, `elevator_id=${elA3}`)).body.items.every((i) => i.elevator_id === elA3) && (await list(cAdmin, `elevator_id=${elA3}`)).body.items.length === 1);
  check('location filter', (await list(cAdmin, `location_id=${locA2}`)).body.items.length === 1);
  check('invalid state -> 400', (await list(cAdmin, 'state=bogus')).status === 400);
  check('invalid location_id -> 400', (await list(cAdmin, 'location_id=abc')).status === 400);
  check('invalid expiring_within_days -> 400', (await list(cAdmin, 'expiring_within_days=0')).status === 400);
  check('active warranty of an elevator (notice query): in_force + elevator', (await list(cTech, `elevator_id=${elA1}&state=in_force`)).body.items.some((i) => i.title === 'Frekvencijski regulator Yaskawa'));

  console.log('\n[edit + audit]');
  const put = await api('PUT', `/api/warranties/${id1}?${tq}`, { cookie: cAdmin, json: { title: 'Frekvencijski regulator Yaskawa V1000', duration_months: 36 } });
  check('PUT -> 200, end date recomputed (2029-11-15), other fields kept', put.status === 200 && put.body?.end_date === '2029-11-15' && put.body?.title.endsWith('V1000') && put.body?.supplier === 'Yaskawa', JSON.stringify(put));
  const put2 = await api('PUT', `/api/warranties/${id1}?${tq}`, { cookie: cAdmin, json: { elevator_id: elA2 } });
  check('PUT to another elevator of the same location', put2.status === 200 && put2.body?.elevator_id === elA2 && put2.body?.elevator_label === 'EL-A2', JSON.stringify(put2));
  const put3 = await api('PUT', `/api/warranties/${id1}?${tq}`, { cookie: cAdmin, json: { elevator_id: elA3 } });
  check('PUT elevator of another location -> 400 elevator_location_mismatch', put3.status === 400 && put3.body?.code === 'elevator_location_mismatch', JSON.stringify(put3));
  const put4 = await api('PUT', `/api/warranties/${id1}?${tq}`, { cookie: cAdmin, json: { duration_months: 999 } });
  check('PUT invalid duration -> 400', put4.status === 400 && put4.body?.code === 'warranty_invalid_duration');
  const put5 = await api('PUT', `/api/warranties/${id1}?${tq}`, { cookie: cAdmin, json: { notes: '' } });
  check('PUT notes "" clears the note', put5.status === 200 && put5.body?.notes === null);
  check('PUT unknown id -> 404', (await api('PUT', `/api/warranties/99999999?${tq}`, { cookie: cAdmin, json: { title: 'x' } })).body?.code === 'warranty_not_found');
  const audit = await q("SELECT action, metadata FROM audit_logs WHERE company_id = ? AND action LIKE 'warranty.%' ORDER BY id ASC", [A]);
  const updates = audit.filter((a) => a.action === 'warranty.update' && JSON.parse(a.metadata).warranty_id === id1);
  const firstUpdate = JSON.parse(updates[0].metadata);
  check('create is audit-logged (before null, after full)', audit.some((a) => a.action === 'warranty.create' && JSON.parse(a.metadata).warranty_id === id1 && JSON.parse(a.metadata).before === null && JSON.parse(a.metadata).after.title === base.title));
  check('update audit has before + after', updates.length === 3 && firstUpdate.before.duration_months === 24 && firstUpdate.after.duration_months === 36 && firstUpdate.before.title === base.title);
  check('a failed PUT writes no audit row', updates.length === 3);

  console.log('\n[void]');
  const delRes = await api('DELETE', `/api/warranties/${exp20.body.id}?${tq}`, { cookie: cAdmin });
  check('DELETE -> 200 voided', delRes.status === 200 && delRes.body?.voided === true, JSON.stringify(delRes));
  const row = (await q('SELECT voided_at, voided_by FROM warranties WHERE id = ?', [exp20.body.id]))[0];
  check('row still exists with voided_at + voided_by (no hard delete)', row && row.voided_at && row.voided_by === adminA.id);
  check('voided is hidden from the list by default', !(await list(cAdmin)).body.items.some((i) => i.id === exp20.body.id));
  check('include_voided=1 shows it for an admin', (await list(cAdmin, 'include_voided=1')).body.items.some((i) => i.id === exp20.body.id && i.voided_at));
  check('include_voided=1 is ignored for a technician', !(await list(cTech, 'include_voided=1')).body.items.some((i) => i.id === exp20.body.id));
  check('PUT on a voided warranty -> 409 warranty_voided', (await api('PUT', `/api/warranties/${exp20.body.id}?${tq}`, { cookie: cAdmin, json: { title: 'x' } })).status === 409);
  check('second DELETE -> 409 warranty_voided', (await api('DELETE', `/api/warranties/${exp20.body.id}?${tq}`, { cookie: cAdmin })).body?.code === 'warranty_voided');
  const voidAudit = (await q("SELECT metadata FROM audit_logs WHERE company_id = ? AND action = 'warranty.void'", [A])).map((a) => JSON.parse(a.metadata));
  check('void audit-logged once with before.voided_at null / after.voided_at set', voidAudit.filter((m) => m.warranty_id === exp20.body.id).length === 1 && voidAudit.find((m) => m.warranty_id === exp20.body.id).before.voided_at === null && !!voidAudit.find((m) => m.warranty_id === exp20.body.id).after.voided_at);
  const sumAfter = await api('GET', `/api/warranties/summary?${tq}`, { cookie: cAdmin });
  check('voided not counted in the summary', sumAfter.body.expiring === 2, JSON.stringify(sumAfter.body));

  console.log('\n[tenant isolation, both directions]');
  const b1 = await create(cAdminB, { location_id: locB, elevator_id: elB1, title: 'Tvrtka B jamstvo', installed_on: '2026-06-01', duration_months: 24 });
  check('company B admin can create on its own elevator', b1.status === 201, JSON.stringify(b1));
  check('B cannot create on A elevator (404, no leak)', (await create(cAdminB, { location_id: locA, elevator_id: elA1, title: 'x', installed_on: '2026-06-01', duration_months: 12 })).status === 404);
  check('B cannot attach B location with A elevator -> 404', (await create(cAdminB, { location_id: locB, elevator_id: elA1, title: 'x', installed_on: '2026-06-01', duration_months: 12 })).body?.code === 'elevator_not_found');
  check('A cannot create on B elevator', (await create(cAdmin, { location_id: locB, elevator_id: elB1, title: 'x', installed_on: '2026-06-01', duration_months: 12 })).status === 404);
  check('A cannot create on B location with own elevator', (await create(cAdmin, { location_id: locB, elevator_id: elA1, title: 'x', installed_on: '2026-06-01', duration_months: 12 })).body?.code === 'location_not_found');
  const bList = (await list(cAdminB)).body.items;
  check('B list contains only B rows', bList.length === 1 && bList[0].id === b1.body.id);
  check('A list contains no B rows', !(await list(cAdmin)).body.items.some((i) => i.id === b1.body.id));
  check('B filtering by an A location sees nothing', (await list(cAdminB, `location_id=${locA}`)).body.items.length === 0);
  check('B PUT on A warranty -> 404, unchanged', (await api('PUT', `/api/warranties/${id1}?${tq}`, { cookie: cAdminB, json: { title: 'hacked' } })).status === 404 && (await q('SELECT title FROM warranties WHERE id = ?', [id1]))[0].title.endsWith('V1000'));
  check('B DELETE on A warranty -> 404, not voided', (await api('DELETE', `/api/warranties/${id1}?${tq}`, { cookie: cAdminB })).status === 404 && (await q('SELECT voided_at FROM warranties WHERE id = ?', [id1]))[0].voided_at === null);
  check('A PUT/DELETE on B warranty -> 404', (await api('PUT', `/api/warranties/${b1.body.id}?${tq}`, { cookie: cAdmin, json: { title: 'x' } })).status === 404 && (await api('DELETE', `/api/warranties/${b1.body.id}?${tq}`, { cookie: cAdmin })).status === 404);
  const sB = await api('GET', `/api/warranties/summary?${tq}`, { cookie: cAdminB });
  check('B summary counts only B (1 active... ends 2028)', sB.body.active === 1 && sB.body.expiring === 0 && sB.body.expired === 0 && sB.body.soonest.length === 1 && sB.body.soonest[0].id === b1.body.id, JSON.stringify(sB.body));
  const sBSearch = await api('GET', '/api/search?q=jamstvo', { cookie: cAdminB });
  check('B search finds only its own warranty', sBSearch.body?.warranties?.length === 1 && sBSearch.body.warranties[0].id === b1.body.id, JSON.stringify(sBSearch.body?.warranties));
  const aSearchB = await api('GET', '/api/search?q=Tvrtka%20B', { cookie: cAdmin });
  check('A search does not find B warranty', aSearchB.body?.warranties?.length === 0);

  console.log('\n[summary]');
  const sum = await api('GET', `/api/warranties/summary?${tq}`, { cookie: cViewer });
  check('summary counts (viewer may read)', sum.status === 200 && sum.body.expiring === 2 && sum.body.expired === 2 && sum.body.in_force === sum.body.active + sum.body.expiring, JSON.stringify({ a: sum.body.active, e: sum.body.expiring, x: sum.body.expired }));
  check('soonest = 5 in-force items sorted by end date, none expired', sum.body.soonest.length === 5 && sum.body.soonest.every((i) => i.state !== 'expired') && sum.body.soonest.every((x, n, arr) => n === 0 || arr[n - 1].end_date <= x.end_date), JSON.stringify(sum.body.soonest.map((i) => i.end_date)));

  console.log('\n[reminders: in-app, idempotent, admins only, never e-mail]');
  const emailsBefore = await count('SELECT COUNT(*) c FROM email_outbox WHERE company_id = ?', [A]);
  const notif = (userId) => count("SELECT COUNT(*) c FROM notifications WHERE user_id = ? AND type = 'warranty_expiring'", [userId]);
  // today 2026-12-10: exp20 is voided; endToday (0 days left) is the only one within 30 days; exp60 (60 days) is not
  const earlier = await notif(adminA.id);
  check('earlier summary calls (role checks) already sent reminders, incl. for the warranty voided later (legit at that time)', earlier === 2, String(earlier));
  await q("DELETE FROM notifications WHERE type = 'warranty_expiring' AND user_id IN (?, ?)", [adminA.id, admin2A.id]);
  check('clean slate for the reminder checks', await notif(adminA.id) === 0);
  await Promise.all(Array.from({ length: 8 }, () => api('GET', `/api/warranties/summary?${tq}`, { cookie: cViewer })));
  check('8 parallel summary calls -> exactly ONE reminder per admin (0 days-left warranty)', await notif(adminA.id) === 1 && await notif(admin2A.id) === 1, `${await notif(adminA.id)}/${await notif(admin2A.id)}`);
  check('technician, viewer and company B admin got none', await notif(techA.id) === 0 && await notif(viewerA.id) === 0 && await notif(adminB.id) === 0);
  await api('GET', `/api/warranties/summary?${tq}`, { cookie: cAdmin });
  check('another call changes nothing (idempotent)', await notif(adminA.id) === 1);
  const n1 = (await q("SELECT title, message, link FROM notifications WHERE user_id = ? AND type = 'warranty_expiring'", [adminA.id]))[0];
  check('notification has a translated title/message and a deep link to the location warranty tab', /Zavrsava danas/.test(n1.message) && n1.link === `/dashboard/locations/${locA}?warranty=${endToday.body.id}&until=2026-12-10#warranties`, JSON.stringify(n1));
  // a later "today" brings the 60-day one into the 30-day window -> exactly one more per admin
  const later = '2027-01-15';
  await Promise.all(Array.from({ length: 5 }, () => api('GET', `/api/warranties/summary?today=${later}`, { cookie: cAdmin2 })));
  check('later date: new warranty within 30 days -> one more reminder per admin (not duplicated by 5 parallel calls)', await notif(adminA.id) === 2 && await notif(admin2A.id) === 2, `${await notif(adminA.id)}/${await notif(admin2A.id)}`);
  const stillExpiring = (await q("SELECT COUNT(*) c FROM notifications WHERE user_id = ? AND type = 'warranty_expiring' AND link LIKE ?", [adminA.id, `%warranty=${endToday.body.id}&%`]))[0].c;
  check('already-ended warranty gets no second reminder', Number(stillExpiring) === 1);
  const ext = await api('PUT', `/api/warranties/${exp60.body.id}?${tq}`, { cookie: cAdmin, json: { duration_months: 25 } });
  await api('GET', `/api/warranties/summary?today=2027-03-01`, { cookie: cAdmin });
  check('extended warranty (new end date) is reminded again for its new end date', ext.status === 200 && await notif(adminA.id) === 3, String(await notif(adminA.id)));
  check('no e-mail was queued for the reminders', await count('SELECT COUNT(*) c FROM email_outbox WHERE company_id = ?', [A]) === emailsBefore);
  check('company B was not touched by company A reminders', await count("SELECT COUNT(*) c FROM notifications WHERE user_id = ? AND type = 'warranty_expiring'", [adminB.id]) === 0);

  console.log('\n[global search]');
  for (const [term, expectTitle] of [['Yaskawa', 'Frekvencijski regulator Yaskawa V1000'], ['Vrata', 'Vrata kabine'], ['R-2026', null]]) {
    const s = await api('GET', `/api/search?q=${encodeURIComponent(term)}`, { cookie: cTech });
    check(`technician search "${term}" finds warranties`, s.status === 200 && s.body.warranties.length >= 1 && (!expectTitle || s.body.warranties.some((w) => w.title === expectTitle)), JSON.stringify(s.body.warranties));
  }
  const sv = await api('GET', '/api/search?q=Frekvencijski', { cookie: cViewer });
  check('viewer finds warranty by title (all roles)', sv.body.warranties.length >= 1 && sv.body.warranties[0].location_id === locA && 'end_date' in sv.body.warranties[0]);
  const sVoid = await api('GET', '/api/search?q=Kocnica', { cookie: cAdmin });
  check('voided warranty is not found', sVoid.body.warranties.length === 0);
  const sPct = await api('GET', '/api/search?q=%25%25', { cookie: cAdmin });
  check('LIKE wildcards are escaped (%% matches nothing)', sPct.body.warranties.length === 0);
  check('search result for other keys still has the old shape', Array.isArray((await api('GET', '/api/search?q=WarLocA', { cookie: cAdmin })).body.locations));

  console.log('\n[calendar]');
  const cal = await api('GET', '/api/calendar?from=2027-03-01&to=2027-03-31', { cookie: cViewer });
  check('calendar lists warranties ending in range (end date, title, location, elevator)', cal.status === 200 && cal.body.warranties.some((w) => w.id === exp60.body.id && w.date === '2027-03-08' && w.title === 'Vrata kabine' && w.location_id === locA2 && w.elevator_label === 'EL-A3'), JSON.stringify(cal.body.warranties));
  const calAll = await api('GET', '/api/calendar?from=2026-12-01&to=2027-03-10', { cookie: cTech });
  const calIds = calAll.body.warranties.map((w) => w.id);
  check('calendar range filter: items inside the range only', calAll.body.warranties.every((w) => w.date >= '2026-12-01' && w.date <= '2027-03-10') && calIds.includes(endToday.body.id));
  check('calendar: voided hidden, other company hidden', !calIds.includes(exp20.body.id) && !calIds.includes(b1.body.id));
  check('calendar items carry location id for the deep link', calAll.body.warranties.every((w) => Number.isInteger(w.location_id)));
  const calB = await api('GET', '/api/calendar?from=2028-05-20&to=2028-06-10', { cookie: cAdminB });
  check('calendar B sees its own warranty (ends 2028-06-01) and nothing of A', calB.body.warranties.length === 1 && calB.body.warranties[0].id === b1.body.id);
  check('calendar keeps its old keys', Array.isArray(cal.body.work_orders) && Array.isArray(cal.body.rms_deadlines) && Array.isArray(cal.body.recurrences));

  console.log('\n[migration re-run]');
  const fs = require('fs');
  const migration = fs.readFileSync(path.join(BACKEND, 'migrations', '20261203_warranties.sql'), 'utf8');
  const before = await count('SELECT COUNT(*) c FROM warranties', []);
  await db.query(migration);
  check('migration is re-runnable and keeps the rows', await count('SELECT COUNT(*) c FROM warranties', []) === before);

  console.log(`\n${passed} passed, ${failed} failed`);
}

main()
  .catch((err) => { console.error(err); failed++; })
  .finally(async () => {
    try { await db.end?.(); } catch { /* ignore */ }
    process.exit(failed ? 1 : 0);
  });
