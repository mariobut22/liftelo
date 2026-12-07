#!/usr/bin/env node
/*
 * Elevator rename guard test against a THROWAWAY MySQL/MariaDB (same setup/refusal rules as elevator-logbook-test.js: database "tt" /
 * "*_test" on localhost, FRESH database, all migrations applied).
 *
 *   TENANT_TEST_DB_HOST=127.0.0.1 TENANT_TEST_DB_PORT=3661 TENANT_TEST_DB_USER=root TENANT_TEST_DB_NAME=tt \
 *   node backend/scripts/elevator-rename-guard-test.js
 *
 * RMS / intervention items and findings link to an elevator by (location + label), so PUT /api/elevators/:id must refuse a real rename
 * (409 elevator_label_locked, nothing written) once such history exists. Proves: rename without history OK; RMS item history -> 409 and
 * NOTHING changed (not even the other fields); intervention history -> 409; findings only -> 409; same label (also with surrounding
 * spaces) + other fields OK; label omitted OK; cross-tenant 404; another company's history with the same label does not block; another
 * location's history with the same label does not block; duplicate label in the location -> 409 elevator_label_exists; empty label 400;
 * roles; id-linked data (warranty, elevator record, work order) does not block; GET /api/locations/:id/elevators has_history; history untouched.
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
const PORT = Number(process.env.TENANT_TEST_PORT || 3662);
Object.assign(process.env, {
  DB_HOST: cfg.host, DB_PORT: cfg.port, DB_USER: cfg.user, DB_PASSWORD: cfg.password, DB_NAME: cfg.name,
  SESSION_SECRET: 'rename-guard-test-secret', PORT: String(PORT), NODE_ENV: 'test', EMAIL_WORKER_ENABLED: 'false',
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

  const mkCompany = async (name) => (await q('INSERT INTO companies (name) VALUES (?)', [`${name} ${tag}`])).insertId;
  const A = await mkCompany('Ren A');
  const B = await mkCompany('Ren B');
  const mkUser = async (label, companyId, role) => {
    const email = `${label}-${tag}@ren.test`;
    const ins = await q(
      `INSERT INTO users (username, password, password_hash, role, full_name, company_id, email, is_active, is_verified, global_role)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 'user')`,
      [`${label}-${tag}`, hash, hash, role === 'viewer' ? 'technician' : role, label, companyId, email]
    );
    await q('INSERT INTO user_companies (user_id, company_id, role) VALUES (?, ?, ?)', [ins.insertId, companyId, role]);
    return { id: ins.insertId, email };
  };
  const adminA = await mkUser('adminA', A, 'admin');
  const techA = await mkUser('techA', A, 'technician');
  const viewerA = await mkUser('viewerA', A, 'viewer');
  const adminB = await mkUser('adminB', B, 'admin');
  const mkLocation = async (companyId, name) => (await q('INSERT INTO locations (name, address, company_id, rms_frequency) VALUES (?, ?, ?, 1)', [name, `${name} street 1`, companyId])).insertId;
  const mkElevator = async (companyId, locationId, label, serial = 'SN-0') => (await q('INSERT INTO elevators (location_id, label, serial_number, company_id) VALUES (?, ?, ?, ?)', [locationId, label, serial, companyId])).insertId;
  for (const companyId of [A, B]) {
    await q(`INSERT INTO company_subscriptions (company_id, plan_id, status, trial_ends_at, current_period_end)
             SELECT ?, id, 'active', NULL, DATE_ADD(NOW(), INTERVAL 30 DAY) FROM subscription_plans WHERE code = 'corporate' LIMIT 1`, [companyId]).catch(() => {});
  }
  const locA = await mkLocation(A, `RenLocA-${tag}`);
  const locA2 = await mkLocation(A, `RenLocA2-${tag}`);
  const locB = await mkLocation(B, `RenLocB-${tag}`);

  const mkRms = async (companyId, locationId, date, label) => {
    const v = await q('INSERT INTO rms_visits (location_id, user_id, visit_date, company_id, notes_general) VALUES (?, ?, ?, ?, ?)', [locationId, adminA.id, date, companyId, 'general']);
    await q('INSERT INTO rms_visit_items (visit_id, elevator_label, status, comment, company_id) VALUES (?, ?, ?, ?, ?)', [v.insertId, label, 'O.K.', 'c', companyId]);
    return v.insertId;
  };
  const mkIntervention = async (companyId, locationId, label) => {
    const i = await q('INSERT INTO interventions (date, technician, description, location_id, company_id, status) VALUES (?, ?, ?, ?, ?, ?)', ['2026-11-20 09:00:00', 'Ivo', 'desc', locationId, companyId, 'O.K.']);
    await q('INSERT INTO intervention_items (intervention_id, elevator_label, status, comment, company_id) VALUES (?, ?, ?, ?, ?)', [i.insertId, label, 'O.K.', 'c', companyId]);
    return i.insertId;
  };
  const mkFinding = async (companyId, locationId, elevatorId, label) => (await q(
    `INSERT INTO findings (company_id, location_id, location_name, elevator_id, elevator_label, source_type, description, category, severity)
     VALUES (?, ?, 'loc', ?, ?, 'manual', 'fault', 'doors', 'recommendation')`, [companyId, locationId, elevatorId, label])).insertId;

  // elevators in A / locA
  const elFree = await mkElevator(A, locA, 'FREE-1', 'SN-FREE');
  const elRms = await mkElevator(A, locA, 'RMS-1', 'SN-RMS');
  const elInt = await mkElevator(A, locA, 'INT-1', 'SN-INT');
  const elFind = await mkElevator(A, locA, 'FIND-1', 'SN-FIND');
  const elOther = await mkElevator(A, locA, 'OTHER-1', 'SN-OTHER'); // history only in ANOTHER location of A / in company B under the same label
  const elIdOnly = await mkElevator(A, locA, 'ID-1', 'SN-ID'); // warranty + record + work order (all elevator_id based)
  const elTaken = await mkElevator(A, locA, 'TAKEN-1');
  const elB = await mkElevator(B, locB, 'RMS-1', 'SN-B'); // same label as A's RMS-1
  await mkRms(A, locA, '2026-11-10 10:00:00', 'RMS-1');
  await mkIntervention(A, locA, 'INT-1');
  await mkFinding(A, locA, elFind, 'FIND-1');
  await mkRms(A, locA2, '2026-11-11 10:00:00', 'OTHER-1'); // other location, same label
  await mkRms(B, locB, '2026-11-12 10:00:00', 'OTHER-1'); // other company, same label
  await mkRms(B, locB, '2026-11-12 10:00:00', 'FREE-1');
  await mkRms(B, locB, '2026-11-13 10:00:00', 'RMS-1'); // B's own history of its RMS-1
  const wId = (await q('INSERT INTO warranties (company_id, location_id, elevator_id, elevator_label, title, installed_on, duration_months) VALUES (?, ?, ?, ?, ?, ?, ?)', [A, locA, elIdOnly, 'ID-1', 'W', '2026-06-01', 24])).insertId;
  await q("INSERT INTO elevator_records (company_id, location_id, elevator_id, elevator_label, record_type, title, performed_on) VALUES (?, ?, ?, 'ID-1', 'replaced_part', 'Part', '2026-11-01')", [A, locA, elIdOnly]);
  const wo = await q("INSERT INTO work_orders (company_id, location_id, status, due_date, general_comment) VALUES (?, ?, 'open', '2026-12-20', 'WO')", [A, locA]);
  await q('INSERT INTO work_order_elevators (work_order_id, company_id, elevator_id) VALUES (?, ?, ?)', [wo.insertId, A, elIdOnly]);
  void wId;

  const snapshot = async () => ({
    rms: await q('SELECT i.id, i.elevator_label FROM rms_visit_items i ORDER BY i.id'),
    int: await q('SELECT id, elevator_label FROM intervention_items ORDER BY id'),
    fnd: await q('SELECT id, elevator_label FROM findings ORDER BY id')
  });
  const history0 = JSON.stringify(await snapshot());
  const row = async (id) => (await q('SELECT label, serial_number, control_group_type, comment FROM elevators WHERE id = ?', [id]))[0];

  require(path.join(BACKEND, 'index.js'));
  await new Promise((rs) => setTimeout(rs, 1500));
  const cAdmin = await login(adminA.email, pw);
  const cTech = await login(techA.email, pw);
  const cViewer = await login(viewerA.email, pw);
  const cAdminB = await login(adminB.email, pw);
  const put = (cookie, id, body) => api('PUT', `/api/elevators/${id}`, { cookie, json: body });

  console.log('\n[rename without history]');
  let r = await put(cAdmin, elFree, { label: 'Dizalo 1', serial_number: 'SN-FREE-2', control_group_type: 'ctl' });
  check('no history (B has an RMS item with the same label, irrelevant): rename + other fields -> 200', r.status === 200, JSON.stringify(r.body));
  let e = await row(elFree);
  check('the new label and the other fields are stored', e.label === 'Dizalo 1' && e.serial_number === 'SN-FREE-2' && e.control_group_type === 'ctl');
  r = await put(cAdmin, elFree, { label: '  Dizalo 1 renamed  ' });
  check('rename again: the label is trimmed when stored', r.status === 200 && (await row(elFree)).label === 'Dizalo 1 renamed');

  console.log('\n[rename with history is refused and nothing changes]');
  r = await put(cAdmin, elRms, { label: 'Dizalo RMS', serial_number: 'CHANGED', comment: 'changed' });
  check('RMS item history -> 409 elevator_label_locked', r.status === 409 && r.body?.code === 'elevator_label_locked' && /label/i.test(r.body?.error || ''), JSON.stringify(r.body));
  e = await row(elRms);
  check('nothing changed: label AND other fields untouched', e.label === 'RMS-1' && e.serial_number === 'SN-RMS' && e.comment === null);
  r = await put(cAdmin, elInt, { label: 'Dizalo INT', serial_number: 'CHANGED' });
  check('intervention history -> 409 elevator_label_locked, nothing changed', r.status === 409 && r.body?.code === 'elevator_label_locked' && (await row(elInt)).label === 'INT-1' && (await row(elInt)).serial_number === 'SN-INT');
  r = await put(cAdmin, elFind, { label: 'Dizalo FIND', serial_number: 'CHANGED' });
  check('findings only -> 409 elevator_label_locked, nothing changed', r.status === 409 && r.body?.code === 'elevator_label_locked' && (await row(elFind)).label === 'FIND-1' && (await row(elFind)).serial_number === 'SN-FIND');
  r = await put(cAdmin, elRms, { label: 'rms-1 ', serial_number: 'X' });
  check('a case-only change is a rename too (still locked)', r.status === 409 && r.body?.code === 'elevator_label_locked');
  r = await put(cAdmin, elRms, { label: '   ' });
  check('blank label -> 400 label_required', r.status === 400 && r.body?.code === 'label_required');

  console.log('\n[same label / omitted label: other fields stay saveable]');
  r = await put(cAdmin, elRms, { label: 'RMS-1', serial_number: 'SN-RMS-2', comment: 'new comment' });
  e = await row(elRms);
  check('same label + other fields -> 200 and saved', r.status === 200 && e.label === 'RMS-1' && e.serial_number === 'SN-RMS-2' && e.comment === 'new comment', JSON.stringify(r.body));
  r = await put(cAdmin, elRms, { label: '  RMS-1  ', serial_number: 'SN-RMS-3' });
  e = await row(elRms);
  check('same label with surrounding spaces is not a rename -> 200, stored label unchanged', r.status === 200 && e.label === 'RMS-1' && e.serial_number === 'SN-RMS-3');
  r = await put(cAdmin, elRms, { serial_number: 'SN-RMS-4', comment: null });
  e = await row(elRms);
  check('label omitted -> 200, label kept, other fields saved', r.status === 200 && e.label === 'RMS-1' && e.serial_number === 'SN-RMS-4' && e.comment === null);

  console.log('\n[other tenants / locations / data kinds do not block]');
  r = await put(cAdmin, elOther, { label: 'Dizalo OTHER' });
  check('same-label history in ANOTHER location of the company or in ANOTHER company does not block', r.status === 200 && (await row(elOther)).label === 'Dizalo OTHER', JSON.stringify(r.body));
  r = await put(cAdmin, elIdOnly, { label: 'Dizalo ID' });
  check('only elevator_id based data (warranty, record, work order) -> rename allowed', r.status === 200 && (await row(elIdOnly)).label === 'Dizalo ID');
  r = await put(cAdminB, elB, { label: 'B-NEW' });
  check('company B: own RMS history of its RMS-1 locks it (not A\'s or others)', r.status === 409 && r.body?.code === 'elevator_label_locked' && (await row(elB)).label === 'RMS-1');

  console.log('\n[tenant isolation]');
  r = await put(cAdminB, elFree, { label: 'HACK' });
  check('B admin cannot rename A\'s elevator -> 404 elevator_not_found', r.status === 404 && r.body?.code === 'elevator_not_found' && (await row(elFree)).label === 'Dizalo 1 renamed');
  r = await put(cAdmin, elB, { label: 'HACK' });
  check('A admin cannot touch B\'s elevator -> 404, unchanged', r.status === 404 && (await row(elB)).label === 'RMS-1');

  console.log('\n[duplicate label in the same location]');
  r = await put(cAdmin, elFree, { label: 'TAKEN-1' });
  check('rename to a label that already exists in the location -> 409 elevator_label_exists, unchanged', r.status === 409 && r.body?.code === 'elevator_label_exists' && (await row(elFree)).label === 'Dizalo 1 renamed');
  r = await put(cAdmin, elFree, { label: 'RMS-1' });
  check('a label used by a history elevator is a duplicate too', r.status === 409 && r.body?.code === 'elevator_label_exists');
  const otherLocElevator = await mkElevator(A, locA2, 'ONLY-A2');
  r = await put(cAdmin, otherLocElevator, { label: 'TAKEN-1' });
  check('the same label in a DIFFERENT location is fine', r.status === 200);

  console.log('\n[roles]');
  check('technician -> 403 forbidden', (await put(cTech, elFree, { label: 'T' })).status === 403);
  check('viewer -> 403', (await put(cViewer, elFree, { label: 'V' })).status === 403);
  check('unknown elevator id -> 404', (await put(cAdmin, 99999999, { label: 'X' })).status === 404);

  console.log('\n[has_history on the location elevator list]');
  const list = await api('GET', `/api/locations/${locA}/elevators`, { cookie: cAdmin });
  const by = Object.fromEntries((list.body || []).map((x) => [x.id, x.has_history]));
  check('RMS / intervention / finding elevators have has_history=true', by[elRms] === true && by[elInt] === true && by[elFind] === true, JSON.stringify(by));
  check('elevators without label-linked history have has_history=false', by[elFree] === false && by[elOther] === false && by[elIdOnly] === false && by[elTaken] === false);
  const listB = await api('GET', `/api/locations/${locB}/elevators`, { cookie: cAdminB });
  check('company B list: its own RMS-1 true', (listB.body || []).find((x) => x.id === elB)?.has_history === true);
  check('A cannot read B\'s location list (empty)', (await api('GET', `/api/locations/${locB}/elevators`, { cookie: cAdmin })).body.length === 0);

  console.log('\n[history is untouched]');
  check('RMS items, intervention items and findings are exactly as seeded', JSON.stringify(await snapshot()) === history0);

  console.log(`\n${passed} passed, ${failed} failed`);
}

main()
  .catch((e) => { console.error(e); failed++; })
  .finally(async () => {
    try { await db.end?.(); } catch { /* ignore */ }
    process.exit(failed ? 1 : 0);
  });
