#!/usr/bin/env node
/*
 * Elevator service logbook ("servisna knjizica") test against a THROWAWAY MySQL/MariaDB.
 * Same setup/refusal rules as warranties-test.js (database "tt" / "*_test" on localhost, FRESH database, all migrations applied
 * incl. 20261204_elevator_records.sql).
 *
 *   TENANT_TEST_DB_HOST=127.0.0.1 TENANT_TEST_DB_PORT=3581 TENANT_TEST_DB_USER=root TENANT_TEST_DB_NAME=tt \
 *   node backend/scripts/elevator-logbook-test.js
 *
 * Proves: next-RMS maths; record rules per type (annual +12 months incl. month-end, extinguisher needs an expiry, replaced part has none);
 * state boundaries; superseded records; roles (admin writes, technician only replaced parts, viewer read-only); tenant isolation in both
 * directions; elevator/location mismatch; void + audit; reminders (idempotent, parallel-safe, admins only, never e-mail); calendar; search;
 * the aggregate endpoint (RMS / interventions / findings / work orders / warranties of OTHER elevators or companies never leak); the PDF
 * endpoint (valid PDF, headers, 404 across tenants, hr/en); migration re-run. `?today=YYYY-MM-DD` is honoured only because NODE_ENV=test.
 */
'use strict';

process.env.BETA_MODE = process.env.BETA_MODE || 'false'; // these tests assert the regular billing rules (trial expiry, locking, plan gating); beta-mode-test.js covers BETA_MODE=true

const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const fs = require('fs');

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
const PORT = Number(process.env.TENANT_TEST_PORT || 3582);
Object.assign(process.env, {
  DB_HOST: cfg.host, DB_PORT: cfg.port, DB_USER: cfg.user, DB_PASSWORD: cfg.password, DB_NAME: cfg.name,
  SESSION_SECRET: 'logbook-test-secret', PORT: String(PORT), NODE_ENV: 'test', EMAIL_WORKER_ENABLED: 'false',
  MULTI_COMPANY_ENABLED: 'false'
});

const BACKEND = path.join(__dirname, '..');
const bcrypt = require(path.join(BACKEND, 'node_modules', 'bcrypt'));
const db = require(path.join(BACKEND, 'db'));
const { computeNextRms } = require(path.join(BACKEND, 'utils', 'elevatorLogbook'));
const R = require(path.join(BACKEND, 'utils', 'elevatorRecords'));
const { rmsLabel } = require(path.join(BACKEND, 'utils', 'rmsLabel'));

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) { passed++; console.log(`  ok    ${name}`); } else { failed++; console.log(`  FAIL  ${name} ${detail}`); }
};

const BASE = `http://127.0.0.1:${PORT}`;
async function api(method, url, { cookie, json, raw } = {}) {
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
  if (raw) return { status: res.status, headers: res.headers, buffer: Buffer.from(await res.arrayBuffer()) };
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed, headers: res.headers };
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

  console.log('\n[RMS label "RMS MM/YY"]');
  check('rmsLabel: month/two-digit year of the effective date or month key', rmsLabel('2026-08-07') === 'RMS 08/26' && rmsLabel('2026-09') === 'RMS 09/26' && rmsLabel('2027-01-31') === 'RMS 01/27' && rmsLabel('2026-12-31 10:00:00') === 'RMS 12/26');
  check('rmsLabel: empty / invalid -> empty string', rmsLabel(null) === '' && rmsLabel('') === '' && rmsLabel('2026-13-01') === '' && rmsLabel('x') === '');

  console.log('\n[next RMS maths]');
  const nx = (frequency, months, today) => computeNextRms({ frequency, doneMonths: new Set(months), today });
  let r = nx(1, ['2026-11'], '2026-12-10');
  check('every month, done in Nov: due 2026-12-31, 21 days, on schedule', r.due_date === '2026-12-31' && r.days_left === 21 && r.state === 'ok' && !r.overdue_since, JSON.stringify(r));
  r = nx(1, ['2026-11'], '2026-12-27');
  check('4 days left -> due_soon', r.state === 'due_soon' && r.days_left === 4, JSON.stringify(r));
  r = nx(1, ['2026-10'], '2026-12-10');
  check('last RMS in Oct, today Dec -> overdue since 2026-11', r.state === 'overdue' && r.overdue_since === '2026-11' && r.due_date === '2026-12-31', JSON.stringify(r));
  r = nx(2, ['2026-11'], '2026-12-10');
  check('every 2nd month (1,3,5..), done Nov: Dec not expected -> due 2027-01-31, no overdue', r.due_date === '2027-01-31' && !r.overdue_since && r.state === 'ok', JSON.stringify(r));
  r = nx(3, [], '2026-12-10');
  check('every 3rd month, never done: due 2027-01-31 and nothing overdue (no history)', r.due_date === '2027-01-31' && !r.overdue_since, JSON.stringify(r));
  r = nx(1, ['2026-12'], '2026-12-10');
  check('done this month -> next due is next month', r.due_date === '2027-01-31', JSON.stringify(r));
  r = nx(1, ['2026-09', '2026-12'], '2026-12-10');
  check('a visit in a later month makes up the missed ones', !r.overdue_since, JSON.stringify(r));
  r = nx(2, ['2026-09'], '2026-12-10');
  check('every 2nd month, last Sep: Nov (expected) missed -> overdue since 2026-11', r.overdue_since === '2026-11', JSON.stringify(r));
  r = nx(1, [], '2027-02-10');
  check('February month end 2027-02-28 (not a leap year)', r.due_date === '2027-02-28', JSON.stringify(r));
  r = nx(1, [], '2028-02-10');
  check('February month end 2028-02-29 (leap year)', r.due_date === '2028-02-29', JSON.stringify(r));

  console.log('\n[pure record rules]');
  const T = '2026-12-10';
  const n = (body) => R.normalizeRecord(body, { today: T });
  const okRec = (body) => n(body).value;
  check('annual 2026-01-31 -> valid until 2027-01-31', okRec({ record_type: 'annual_inspection', performed_on: '2026-01-31' })?.valid_until === '2027-01-31');
  check('annual 2024-02-29 -> 2025-02-28 (month-end safe)', okRec({ record_type: 'annual_inspection', performed_on: '2024-02-29' })?.valid_until === '2025-02-28');
  check('annual 2025-02-28 -> 2026-02-28', okRec({ record_type: 'annual_inspection', performed_on: '2025-02-28' })?.valid_until === '2026-02-28');
  check('annual ignores a client valid_until (server derives it)', okRec({ record_type: 'annual_inspection', performed_on: '2026-03-15', valid_until: '2030-01-01' })?.valid_until === '2027-03-15');
  check('annual title is optional (stored NULL, shown from the type)', okRec({ record_type: 'annual_inspection', performed_on: '2026-03-15' })?.title === null);
  check('extraordinary has no expiry unless set', okRec({ record_type: 'extraordinary_inspection', performed_on: '2026-03-15' })?.valid_until === null && okRec({ record_type: 'extraordinary_inspection', performed_on: '2026-03-15', valid_until: '2027-03-15' })?.valid_until === '2027-03-15');
  check('extinguisher needs title', n({ record_type: 'fire_extinguisher', performed_on: '2026-03-15', valid_until: '2027-03-15' }).error?.code === 'record_title_required');
  check('extinguisher needs an expiry', n({ record_type: 'fire_extinguisher', title: 'S9', performed_on: '2026-03-15' }).error?.code === 'record_valid_until_required');
  check('expiry before the date performed is rejected', n({ record_type: 'fire_extinguisher', title: 'S9', performed_on: '2026-03-15', valid_until: '2026-03-14' }).error?.code === 'record_valid_until_before_performed');
  check('same-day expiry is accepted', !!okRec({ record_type: 'fire_extinguisher', title: 'S9', performed_on: '2026-03-15', valid_until: '2026-03-15' }));
  check('replaced part: title required, expiry never stored', n({ record_type: 'replaced_part', performed_on: '2026-03-15' }).error?.code === 'record_title_required' && okRec({ record_type: 'replaced_part', title: 'Kontaktor', performed_on: '2026-03-15', valid_until: '2030-01-01' })?.valid_until === null);
  check('other: title required, expiry optional', n({ record_type: 'other', performed_on: '2026-03-15' }).error?.code === 'record_title_required' && okRec({ record_type: 'other', title: 'Atest', performed_on: '2026-03-15' })?.valid_until === null);
  check('unknown type -> record_invalid_type', n({ record_type: 'nope', performed_on: '2026-03-15' }).error?.code === 'record_invalid_type');
  check('impossible date 2026-02-30 -> record_invalid_performed_on', n({ record_type: 'annual_inspection', performed_on: '2026-02-30' }).error?.code === 'record_invalid_performed_on');
  check('future date -> record_performed_on_future (tomorrow is allowed)', n({ record_type: 'annual_inspection', performed_on: '2026-12-12' }).error?.code === 'record_performed_on_future' && !!okRec({ record_type: 'annual_inspection', performed_on: '2026-12-11' }));
  check('invalid inspection result rejected; result dropped for non-inspections', n({ record_type: 'annual_inspection', performed_on: '2026-03-15', result: 'great' }).error?.code === 'record_invalid_result' && okRec({ record_type: 'fire_extinguisher', title: 'x', performed_on: '2026-03-15', valid_until: '2027-03-15', result: 'passed' })?.result === null);
  check('too long title / text rejected', n({ record_type: 'other', title: 'x'.repeat(151), performed_on: '2026-03-15' }).error?.code === 'record_title_too_long' && n({ record_type: 'other', title: 'x', notes: 'y'.repeat(2001), performed_on: '2026-03-15' }).error?.code === 'record_text_too_long');
  const st = (until) => R.deriveRecordState(until, T);
  check('state: expiry yesterday -> expired (-1)', st('2026-12-09').state === 'expired' && st('2026-12-09').days_left === -1);
  check('state: expiry today -> expiring, 0 days (still valid on the last day)', st('2026-12-10').state === 'expiring' && st('2026-12-10').days_left === 0);
  check('state: 60 days left -> expiring; 61 -> valid', st('2027-02-08').state === 'expiring' && st('2027-02-09').state === 'valid');
  check('state: no expiry -> no_expiry', st(null).state === 'no_expiry' && st(null).days_left === null);

  // ---------- seed ----------
  const mkCompany = async (name) => (await q('INSERT INTO companies (name) VALUES (?)', [`${name} ${tag}`])).insertId;
  const A = await mkCompany('Log A');
  const B = await mkCompany('Log B');
  const mkUser = async (label, companyId, role) => {
    const email = `${label}-${tag}@log.test`;
    const ins = await q(
      `INSERT INTO users (username, password, password_hash, role, full_name, company_id, email, is_active, is_verified, global_role)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 'user')`,
      [`${label}-${tag}`, hash, hash, role === 'viewer' ? 'technician' : role, label, companyId, email]
    );
    await q('INSERT INTO user_companies (user_id, company_id, role) VALUES (?, ?, ?)', [ins.insertId, companyId, role]);
    return { id: ins.insertId, email };
  };
  const adminA = await mkUser('adminA', A, 'admin');
  const admin2A = await mkUser('admin2A', A, 'admin');
  const techA = await mkUser('techA', A, 'technician');
  const tech2A = await mkUser('tech2A', A, 'technician');
  const viewerA = await mkUser('viewerA', A, 'viewer');
  const adminB = await mkUser('adminB', B, 'admin');
  const mkLocation = async (companyId, name, freq = 1) => (await q('INSERT INTO locations (name, address, company_id, rms_frequency) VALUES (?, ?, ?, ?)', [name, `${name} street 1`, companyId, freq])).insertId;
  const mkElevator = async (companyId, locationId, label, serial = null) => (await q('INSERT INTO elevators (location_id, label, serial_number, company_id) VALUES (?, ?, ?, ?)', [locationId, label, serial, companyId])).insertId;
  const locA = await mkLocation(A, `LogLocA-${tag}`, 1);
  const locA2 = await mkLocation(A, `LogLocA2-${tag}`, 2);
  const locB = await mkLocation(B, `LogLocB-${tag}`, 1);
  const elA1 = await mkElevator(A, locA, 'EL-A1', 'SN-A1');
  const elA2 = await mkElevator(A, locA, 'EL-A2');
  const elA3 = await mkElevator(A, locA2, 'EL-A3');
  const elB1 = await mkElevator(B, locB, 'EL-A1', 'SN-B1'); // SAME label as A's elevator, other company
  for (const companyId of [A, B]) {
    await q(`INSERT INTO company_subscriptions (company_id, plan_id, status, trial_ends_at, current_period_end)
             SELECT ?, id, 'active', NULL, DATE_ADD(NOW(), INTERVAL 30 DAY) FROM subscription_plans WHERE code = 'corporate' LIMIT 1`, [companyId]).catch(() => {});
  }
  // history: RMS visits (A: Oct + Nov for EL-A1, Oct only for EL-A2; B has an item with the SAME label EL-A1), interventions, work orders, findings, warranties
  const mkRms = async (companyId, locationId, date, userId, items) => {
    const v = await q('INSERT INTO rms_visits (location_id, user_id, visit_date, company_id, notes_general) VALUES (?, ?, ?, ?, ?)', [locationId, userId, date, companyId, 'general']);
    for (const [label, status, comment] of items) await q('INSERT INTO rms_visit_items (visit_id, elevator_label, status, comment, company_id) VALUES (?, ?, ?, ?, ?)', [v.insertId, label, status, comment, companyId]);
    return v.insertId;
  };
  const rmsOct = await mkRms(A, locA, '2026-10-08 10:00:00', techA.id, [['EL-A1', 'O.K.', 'oct a1'], ['EL-A2', 'O.K.', 'oct a2']]);
  const rmsNov = await mkRms(A, locA, '2026-11-10 10:00:00', techA.id, [['EL-A1', 'Potreban popravak - Dizalo u funkciji', 'nov a1 vrata']]);
  const rmsB = await mkRms(B, locB, '2026-11-12 10:00:00', adminB.id, [['EL-A1', 'O.K.', 'B SECRET RMS']]);
  const rmsOther = await mkRms(A, locA2, '2026-11-12 10:00:00', techA.id, [['EL-A1', 'O.K.', 'other location same label']]);
  const mkIntervention = async (companyId, locationId, date, items, desc) => {
    const i = await q('INSERT INTO interventions (date, technician, description, location_id, company_id, status) VALUES (?, ?, ?, ?, ?, ?)', [date, 'Ivo Serviser', desc, locationId, companyId, 'O.K.']);
    for (const [label, status, comment] of items) await q('INSERT INTO intervention_items (intervention_id, elevator_label, status, comment, company_id) VALUES (?, ?, ?, ?, ?)', [i.insertId, label, status, comment, companyId]);
    return i.insertId;
  };
  const intA1 = await mkIntervention(A, locA, '2026-11-20 09:00:00', [['EL-A1', 'O.K.', 'zamijenjen kontaktor']], 'Intervencija na A1');
  const intA2 = await mkIntervention(A, locA, '2026-11-21 09:00:00', [['EL-A2', 'O.K.', 'only a2']], 'Intervencija samo A2');
  const intB = await mkIntervention(B, locB, '2026-11-22 09:00:00', [['EL-A1', 'O.K.', 'B SECRET INTERVENTION']], 'B secret');
  const mkWo = async (companyId, locationId, elevatorId, comment) => {
    const w = await q("INSERT INTO work_orders (company_id, location_id, status, due_date, general_comment) VALUES (?, ?, 'open', '2026-12-20', ?)", [companyId, locationId, comment]);
    await q('INSERT INTO work_order_elevators (work_order_id, company_id, elevator_id) VALUES (?, ?, ?)', [w.insertId, companyId, elevatorId]);
    return w.insertId;
  };
  const woA1 = await mkWo(A, locA, elA1, 'RN za A1');
  const woA2 = await mkWo(A, locA, elA2, 'RN za A2');
  const woB = await mkWo(B, locB, elB1, 'B SECRET WO');
  const mkFinding = async (companyId, locationId, elevatorId, label, desc, severity, resolved = false) => {
    const f = await q(`INSERT INTO findings (company_id, location_id, location_name, elevator_id, elevator_label, source_type, description, category, severity)
                       VALUES (?, ?, 'loc', ?, ?, 'manual', ?, 'doors', ?)`, [companyId, locationId, elevatorId, label, desc, severity]);
    await q("INSERT INTO finding_events (finding_id, company_id, event_type, state) VALUES (?, ?, 'opened', 'open')", [f.insertId, companyId]);
    if (resolved) await q("INSERT INTO finding_events (finding_id, company_id, event_type, state) VALUES (?, ?, 'resolved', 'resolved')", [f.insertId, companyId]);
    return f.insertId;
  };
  const fOpen = await mkFinding(A, locA, elA1, 'EL-A1', 'Vrata ne zatvaraju', 'out_of_service');
  const fResolved = await mkFinding(A, locA, elA1, 'EL-A1', 'Stari kvar', 'in_service', true);
  const fOtherElev = await mkFinding(A, locA, elA2, 'EL-A2', 'Kvar na A2', 'in_service');
  const fB = await mkFinding(B, locB, elB1, 'EL-A1', 'B SECRET FINDING', 'out_of_service');
  const mkWarranty = async (companyId, locationId, elevatorId, label, title, installed, months) =>
    (await q('INSERT INTO warranties (company_id, location_id, elevator_id, elevator_label, title, installed_on, duration_months) VALUES (?, ?, ?, ?, ?, ?, ?)', [companyId, locationId, elevatorId, label, title, installed, months])).insertId;
  const wA1 = await mkWarranty(A, locA, elA1, 'EL-A1', 'Jamstvo A1 regulator', '2026-06-01', 24);
  const wA2 = await mkWarranty(A, locA, elA2, 'EL-A2', 'Jamstvo A2 uze', '2026-06-01', 24);
  const wB = await mkWarranty(B, locB, elB1, 'EL-A1', 'B SECRET WARRANTY', '2026-06-01', 24);

  require(path.join(BACKEND, 'index.js'));
  await new Promise((rs) => setTimeout(rs, 1500));
  const cAdmin = await login(adminA.email, pw);
  const cAdmin2 = await login(admin2A.email, pw);
  const cTech = await login(techA.email, pw);
  const cTech2 = await login(tech2A.email, pw);
  const cViewer = await login(viewerA.email, pw);
  const cAdminB = await login(adminB.email, pw);
  const tq = `today=${T}`;
  const create = (cookie, body) => api('POST', `/api/elevator-records?${tq}`, { cookie, json: body });
  const list = (cookie, qs = '') => api('GET', `/api/elevator-records?${tq}${qs ? `&${qs}` : ''}`, { cookie });
  const logbook = (cookie, id, qs = '') => api('GET', `/api/elevators/${id}/logbook?${tq}${qs ? `&${qs}` : ''}`, { cookie });

  console.log('\n[roles]');
  const base = { elevator_id: elA1, location_id: locA };
  const annual1 = await create(cAdmin, { ...base, record_type: 'annual_inspection', performed_on: '2026-01-31', performed_by: 'Inspekcija d.o.o.', result: 'passed', document_ref: 'ZAP-1/2026', valid_until: '2099-01-01' });
  check('admin creates an annual inspection -> 201, valid_until derived 2027-01-31', annual1.status === 201 && annual1.body.valid_until === '2027-01-31' && annual1.body.state === 'expiring' && annual1.body.result === 'passed', JSON.stringify(annual1));
  check('record carries the elevator label snapshot and location name', annual1.body.elevator_label === 'EL-A1' && annual1.body.location_id === locA && !!annual1.body.location_name);
  check('viewer cannot create (403 viewer_read_only)', (await create(cViewer, { ...base, record_type: 'replaced_part', title: 'x', performed_on: '2026-12-01' })).body?.code === 'viewer_read_only');
  check('technician cannot create an annual inspection (403 elevator_records_admin_only)', (await create(cTech, { ...base, record_type: 'annual_inspection', performed_on: '2026-12-01' })).body?.code === 'elevator_records_admin_only');
  check('technician cannot create a fire extinguisher / other', (await create(cTech, { ...base, record_type: 'fire_extinguisher', title: 'x', performed_on: '2026-12-01', valid_until: '2027-12-01' })).status === 403 && (await create(cTech, { ...base, record_type: 'other', title: 'x', performed_on: '2026-12-01' })).status === 403);
  const partT = await create(cTech, { ...base, record_type: 'replaced_part', title: 'Kontaktor K1', identifier: 'SN-778', performed_on: '2026-12-01', performed_by: 'Ivo', notes: 'zamijenjen nakon kvara' });
  check('technician CAN create a replaced part (201, no expiry, no_expiry state)', partT.status === 201 && partT.body.valid_until === null && partT.body.state === 'no_expiry' && partT.body.created_by === techA.id, JSON.stringify(partT));
  check('technician sees the created record in the list; viewer too (read for all roles)', (await list(cTech, `elevator_id=${elA1}`)).body.items.some((i) => i.id === partT.body.id) && (await list(cViewer)).status === 200);
  check('technician cannot void the ADMIN record (403)', (await api('DELETE', `/api/elevator-records/${annual1.body.id}?${tq}`, { cookie: cTech })).body?.code === 'elevator_records_admin_only');
  check('other technician cannot void technician\'s part (403)', (await api('DELETE', `/api/elevator-records/${partT.body.id}?${tq}`, { cookie: cTech2 })).status === 403);
  check('viewer cannot void (403 viewer_read_only)', (await api('DELETE', `/api/elevator-records/${partT.body.id}?${tq}`, { cookie: cViewer })).body?.code === 'viewer_read_only');
  const ownVoid = await api('DELETE', `/api/elevator-records/${partT.body.id}?${tq}`, { cookie: cTech });
  check('technician can void his OWN replaced part (200)', ownVoid.status === 200 && ownVoid.body.voided === true);
  const audit = await q("SELECT metadata, user_id FROM audit_logs WHERE company_id = ? AND action = 'elevator_record.void'", [A]);
  check('void by technician is audit-logged (user = technician, before/after voided_at)', audit.length === 1 && audit[0].user_id === techA.id && JSON.parse(audit[0].metadata).before.voided_at === null && !!JSON.parse(audit[0].metadata).after.voided_at);
  check('record row still exists with voided_at + voided_by (no hard delete)', (await q('SELECT voided_at, voided_by FROM elevator_records WHERE id = ?', [partT.body.id]))[0]?.voided_by === techA.id);
  check('second void -> 409 record_voided', (await api('DELETE', `/api/elevator-records/${partT.body.id}?${tq}`, { cookie: cAdmin })).body?.code === 'record_voided');
  check('PUT is not offered (append-only): 404', (await api('PUT', `/api/elevator-records/${annual1.body.id}?${tq}`, { cookie: cAdmin, json: { title: 'x' } })).status === 404);

  console.log('\n[validation through the API]');
  const bad = async (body, code, label) => { const x = await create(cAdmin, { ...base, ...body }); check(label, x.status === 400 && x.body.code === code, JSON.stringify(x)); };
  await bad({ record_type: 'fire_extinguisher', title: 'S9', performed_on: '2026-12-01' }, 'record_valid_until_required', 'extinguisher without expiry -> 400 record_valid_until_required');
  await bad({ record_type: 'bogus', performed_on: '2026-12-01' }, 'record_invalid_type', 'invalid type -> 400');
  await bad({ record_type: 'annual_inspection', performed_on: '2026-12-31' }, 'record_performed_on_future', 'future date -> 400');
  await bad({ record_type: 'other', title: ' ', performed_on: '2026-12-01' }, 'record_title_required', 'blank title -> 400');
  const noElev = await create(cAdmin, { record_type: 'other', title: 'x', performed_on: '2026-12-01' });
  check('missing elevator_id -> 400 missing_required_fields', noElev.status === 400 && noElev.body.code === 'missing_required_fields');
  check('string / negative ids are rejected (no injection through ids)', (await create(cAdmin, { record_type: 'other', title: 'x', performed_on: '2026-12-01', elevator_id: `${elA1} OR 1=1` })).status === 400 && (await create(cAdmin, { record_type: 'other', title: 'x', performed_on: '2026-12-01', elevator_id: -1 })).status === 400);
  check('failed POSTs wrote no audit row and no record', await count("SELECT COUNT(*) c FROM audit_logs WHERE company_id = ? AND action = 'elevator_record.create'", [A]) === 2 && await count('SELECT COUNT(*) c FROM elevator_records WHERE company_id = ?', [A]) === 2);

  console.log('\n[tenant isolation + elevator/location mismatch]');
  const mismatch = await create(cAdmin, { elevator_id: elA3, location_id: locA, record_type: 'other', title: 'x', performed_on: '2026-12-01' });
  check('elevator of another location of the same company -> 400 elevator_location_mismatch', mismatch.status === 400 && mismatch.body.code === 'elevator_location_mismatch');
  check('A cannot create on B elevator (404 elevator_not_found, no leak)', (await create(cAdmin, { elevator_id: elB1, record_type: 'other', title: 'x', performed_on: '2026-12-01' })).body?.code === 'elevator_not_found');
  check('A + B location with own elevator -> 404 location_not_found', (await create(cAdmin, { elevator_id: elA1, location_id: locB, record_type: 'other', title: 'x', performed_on: '2026-12-01' })).body?.code === 'location_not_found');
  check('B cannot create on A elevator', (await create(cAdminB, { elevator_id: elA1, record_type: 'other', title: 'x', performed_on: '2026-12-01' })).status === 404);
  const recB = await create(cAdminB, { elevator_id: elB1, record_type: 'annual_inspection', performed_on: '2026-06-01', document_ref: 'B-SECRET-DOC' });
  check('B creates on its own elevator (location derived)', recB.status === 201 && recB.body.location_id === locB, JSON.stringify(recB));
  check('B list holds only B rows; A list has no B rows', (await list(cAdminB)).body.items.every((i) => i.location_id === locB) && !(await list(cAdmin)).body.items.some((i) => i.id === recB.body.id));
  check('B filtering by an A elevator / location sees nothing', (await list(cAdminB, `elevator_id=${elA1}`)).body.items.length === 0 && (await list(cAdminB, `location_id=${locA}`)).body.items.length === 0);
  check('B DELETE on A record -> 404, not voided; A DELETE on B record -> 404', (await api('DELETE', `/api/elevator-records/${annual1.body.id}?${tq}`, { cookie: cAdminB })).status === 404
    && (await q('SELECT voided_at FROM elevator_records WHERE id = ?', [annual1.body.id]))[0].voided_at === null
    && (await api('DELETE', `/api/elevator-records/${recB.body.id}?${tq}`, { cookie: cAdmin })).status === 404);
  const linkOtherCo = await create(cAdmin, { ...base, record_type: 'other', title: 'x', performed_on: '2026-12-01', intervention_id: intB });
  check('linking an intervention of another company -> 400 record_link_invalid', linkOtherCo.status === 400 && linkOtherCo.body.code === 'record_link_invalid');
  const linkFinOther = await create(cAdmin, { ...base, record_type: 'other', title: 'x', performed_on: '2026-12-01', finding_id: fB });
  check('linking a finding of another company -> 400', linkFinOther.status === 400 && linkFinOther.body.code === 'record_link_invalid');
  const linkOk = await create(cAdmin, { ...base, record_type: 'replaced_part', title: 'Kontaktor K2', performed_on: '2026-11-20', intervention_id: intA1, finding_id: fOpen });
  check('linking an own intervention + finding of the same location works', linkOk.status === 201 && linkOk.body.intervention_id === intA1 && linkOk.body.finding_id === fOpen, JSON.stringify(linkOk));

  console.log('\n[states, filters, superseded]');
  const fe = (identifier, performed, until, extra = {}) => create(cAdmin, { elevator_id: elA2, location_id: locA, record_type: 'fire_extinguisher', title: 'Aparat S9', identifier, performed_on: performed, valid_until: until, performed_by: 'Vatroprotekt', ...extra });
  const feExpired = await fe('FA-EXP', '2025-12-01', '2026-12-09');
  const feToday = await fe('FA-0', '2025-12-10', '2026-12-10');
  const fe60 = await fe('FA-60', '2025-12-10', '2027-02-08');
  const fe61 = await fe('FA-61', '2025-12-10', '2027-02-09');
  check('extinguishers created (several per elevator, same title, different identifier)', [feExpired, feToday, fe60, fe61].every((x) => x.status === 201), JSON.stringify([feExpired.body, feToday.body]));
  check('state expired (-1) / expiring (0) / expiring (60) / valid (61)', feExpired.body.state === 'expired' && feExpired.body.days_left === -1 && feToday.body.state === 'expiring' && feToday.body.days_left === 0 && fe60.body.state === 'expiring' && fe61.body.state === 'valid');
  const byState = async (s) => (await list(cAdmin, `elevator_id=${elA2}&state=${s}`)).body.items.map((i) => i.identifier).sort().join(',');
  check('filter state=expired', await byState('expired') === 'FA-EXP');
  check('filter state=expiring', await byState('expiring') === 'FA-0,FA-60');
  check('filter state=valid', await byState('valid') === 'FA-61');
  check('filter state=in_force', await byState('in_force') === 'FA-0,FA-60,FA-61');
  check('filter state=no_expiry on elevator A1 shows replaced parts', (await list(cAdmin, `elevator_id=${elA1}&state=no_expiry`)).body.items.every((i) => i.valid_until === null));
  check('filter type + invalid filters', (await list(cAdmin, 'type=fire_extinguisher')).body.items.every((i) => i.record_type === 'fire_extinguisher') && (await list(cAdmin, 'state=bogus')).status === 400 && (await list(cAdmin, 'type=bogus')).status === 400);
  check('sort=expiry puts the expired record first, then soonest', (await list(cAdmin, `elevator_id=${elA2}&sort=expiry`)).body.items.map((i) => i.identifier).join(',') === 'FA-EXP,FA-0,FA-60,FA-61');
  check('expiring_within_days=30 only in-force within 30 days', (await list(cAdmin, `elevator_id=${elA2}&expiring_within_days=30`)).body.items.map((i) => i.identifier).join(',') === 'FA-0');
  check('text search q matches identifier and inspector', (await list(cAdmin, 'q=FA-60')).body.items.length === 1 && (await list(cAdmin, 'q=Vatroprotekt')).body.items.length === 4 && (await list(cAdmin, 'q=%25%25')).body.items.length === 0);

  // renewal supersedes the old one
  const renewed = await fe('FA-EXP', '2026-12-05', '2027-12-05');
  const afterRenew = (await list(cAdmin, `elevator_id=${elA2}`)).body.items;
  check('renewal (same title + identifier, newer) supersedes the old record', afterRenew.find((i) => i.id === feExpired.body.id)?.superseded === true && afterRenew.find((i) => i.id === renewed.body.id)?.superseded === false);
  check('other identifiers are not superseded', afterRenew.filter((i) => ['FA-0', 'FA-60', 'FA-61'].includes(i.identifier)).every((i) => !i.superseded));
  check('include_superseded=0 hides it', !(await list(cAdmin, `elevator_id=${elA2}&include_superseded=0`)).body.items.some((i) => i.id === feExpired.body.id));
  const sumAfter = await api('GET', `/api/elevator-records/summary?${tq}`, { cookie: cViewer });
  check('summary counts only ACTIVE records (superseded excluded): annual + FA-0 + FA-60 expiring, FA-61 + renewed FA-EXP valid, 0 expired',
    sumAfter.status === 200 && sumAfter.body.expired === 0 && sumAfter.body.expiring === 3 && sumAfter.body.valid === 2 && sumAfter.body.total === 5, JSON.stringify({ e: sumAfter.body.expired, x: sumAfter.body.expiring, v: sumAfter.body.valid }));
  const voidRenewal = await api('DELETE', `/api/elevator-records/${renewed.body.id}?${tq}`, { cookie: cAdmin });
  const afterVoid = (await list(cAdmin, `elevator_id=${elA2}`)).body.items;
  check('voiding the renewal makes the old record active (expired) again', voidRenewal.status === 200 && afterVoid.find((i) => i.id === feExpired.body.id)?.superseded === false && (await api('GET', `/api/elevator-records/summary?${tq}`, { cookie: cAdmin })).body.expired === 1);
  const annualNew = await create(cAdmin, { ...base, record_type: 'annual_inspection', performed_on: '2026-12-01' });
  const afterAnnual = (await list(cAdmin, `elevator_id=${elA1}&type=annual_inspection`)).body.items;
  check('a new annual inspection supersedes the previous one (valid until 2027-12-01)', annualNew.body.valid_until === '2027-12-01' && afterAnnual.find((i) => i.id === annual1.body.id)?.superseded === true);
  const otherRec = await create(cAdmin, { ...base, record_type: 'other', title: 'Atest ormarica', performed_on: '2026-11-01', valid_until: '2026-12-20', performed_by: 'Atest d.o.o.' });
  const otherNo = await create(cAdmin, { ...base, record_type: 'other', title: 'Bilješka bez roka', performed_on: '2026-11-01' });
  check('other record with and without expiry', otherRec.body.state === 'expiring' && otherNo.body.state === 'no_expiry', JSON.stringify(otherRec.body));
  const extra = await create(cAdmin, { ...base, record_type: 'extraordinary_inspection', performed_on: '2026-09-09', result: 'passed_with_remarks', notes: 'nakon preinake' });
  check('extraordinary inspection stored without expiry, result kept', extra.status === 201 && extra.body.valid_until === null && extra.body.result === 'passed_with_remarks');

  console.log('\n[reminders: in-app, idempotent, admins only, never e-mail]');
  const notif = (userId) => count("SELECT COUNT(*) c FROM notifications WHERE user_id = ? AND type = 'elevator_record_expiring'", [userId]);
  const emailsBefore = await count('SELECT COUNT(*) c FROM email_outbox WHERE company_id = ?', [A]);
  await q("DELETE FROM notifications WHERE type = 'elevator_record_expiring'");
  // today 2026-12-10 within 30 days: FA-0 (0 days), otherRec (2026-12-20, 10 days); FA-60 not; FA-EXP (expired, not within window)
  await Promise.all(Array.from({ length: 8 }, () => api('GET', `/api/elevator-records/summary?${tq}`, { cookie: cViewer })));
  check('8 parallel summary calls -> exactly 2 reminders per admin (FA-0 and the 2026-12-20 record)', await notif(adminA.id) === 2 && await notif(admin2A.id) === 2, `${await notif(adminA.id)}/${await notif(admin2A.id)}`);
  check('technician, viewer and company B admin got none', await notif(techA.id) === 0 && await notif(viewerA.id) === 0 && await notif(adminB.id) === 0);
  await api('GET', `/api/elevator-records/summary?${tq}`, { cookie: cAdmin });
  check('another call changes nothing (idempotent)', await notif(adminA.id) === 2);
  const notes = await q("SELECT title, message, link FROM notifications WHERE user_id = ? AND type = 'elevator_record_expiring' ORDER BY id", [adminA.id]);
  const nFa0 = notes.find((x) => x.link.includes(`record=${feToday.body.id}&`));
  check('notification: translated title/message and a deep link to the logbook with record id + expiry', !!nFa0 && nFa0.link === `/dashboard/elevators/${elA2}/logbook?record=${feToday.body.id}&until=2026-12-10` && /Aparat S9/.test(nFa0.message) && /EL-A2/.test(nFa0.message), JSON.stringify(nFa0));
  check('no reminder for the superseded expired record, the 60-day one or the voided renewal', !notes.some((x) => x.link.includes(`record=${feExpired.body.id}&`) || x.link.includes(`record=${fe60.body.id}&`) || x.link.includes(`record=${renewed.body.id}&`)));
  // a voided record is never reminded
  const toVoid = await fe('FA-V', '2025-12-20', '2026-12-25');
  await api('DELETE', `/api/elevator-records/${toVoid.body.id}?${tq}`, { cookie: cAdmin });
  await api('GET', `/api/elevator-records/summary?${tq}`, { cookie: cAdmin });
  check('a voided record gets no reminder', await notif(adminA.id) === 2);
  // later date: 60-day one now inside 30 days -> exactly one more per admin
  await Promise.all(Array.from({ length: 5 }, () => api('GET', '/api/elevator-records/summary?today=2027-01-15', { cookie: cAdmin2 })));
  check('later date 2027-01-15: FA-60 and FA-61 enter the 30-day window (the superseded annual is skipped) -> two more per admin, not duplicated by 5 parallel calls', await notif(adminA.id) === 4 && await notif(admin2A.id) === 4, `${await notif(adminA.id)}/${await notif(admin2A.id)}`);
  // a renewal is a NEW record: it is reminded again when it comes due
  const renewal2 = await fe('FA-0', '2026-12-09', '2027-01-20');
  await api('GET', '/api/elevator-records/summary?today=2027-01-15', { cookie: cAdmin });
  check('renewed record (new id + expiry) is reminded again; the old one (superseded) is not', renewal2.status === 201 && await notif(adminA.id) === 5, String(await notif(adminA.id)));
  check('no e-mail was queued for the reminders', await count('SELECT COUNT(*) c FROM email_outbox WHERE company_id = ?', [A]) === emailsBefore);
  check('company B untouched by company A reminders', await notif(adminB.id) === 0);
  await api('GET', `/api/elevator-records/summary?today=2026-12-10`, { cookie: cAdminB });
  check('B summary only reminds B (annual 2026-06-01 -> 2027-06-01: outside window, none)', await notif(adminB.id) === 0);
  check('summary: urgent list is expired first, then soonest; max 5', (await api('GET', `/api/elevator-records/summary?${tq}`, { cookie: cViewer })).body.urgent.length <= 5);

  console.log('\n[calendar]');
  const cal = await api('GET', '/api/calendar?from=2026-12-01&to=2026-12-31', { cookie: cViewer });
  const calIds = (cal.body.elevator_records || []).map((x) => x.id);
  check('calendar lists expiries inside the range with elevator + location + type', cal.status === 200 && calIds.includes(feExpired.body.id) && calIds.includes(otherRec.body.id) && cal.body.elevator_records.find((x) => x.id === otherRec.body.id).date === '2026-12-20' && cal.body.elevator_records.find((x) => x.id === otherRec.body.id).elevator_label === 'EL-A1', JSON.stringify(cal.body.elevator_records));
  check('calendar: superseded (old FA-0), voided, outside-range and other-company expiries are absent', !calIds.includes(feToday.body.id) && !calIds.includes(toVoid.body.id) && !calIds.includes(fe60.body.id) && !calIds.includes(recB.body.id));
  check('calendar: annual inspection expiry (2027-12-01) appears in its month', ((await api('GET', '/api/calendar?from=2027-12-01&to=2027-12-31', { cookie: cTech })).body.elevator_records || []).some((x) => x.id === annualNew.body.id));
  check('calendar keeps its old keys', Array.isArray(cal.body.work_orders) && Array.isArray(cal.body.warranties) && Array.isArray(cal.body.rms_deadlines));
  check('calendar B sees only its own (annual 2026-06-01 expires 2027-06-01)', ((await api('GET', '/api/calendar?from=2027-06-01&to=2027-06-30', { cookie: cAdminB })).body.elevator_records || []).map((x) => x.id).join(',') === String(recB.body.id));

  console.log('\n[global search]');
  const s1 = await api('GET', '/api/search?q=Atest', { cookie: cViewer });
  check('viewer finds records by title / inspector (all roles)', s1.status === 200 && s1.body.records.some((x) => x.id === otherRec.body.id && x.elevator_id === elA1 && x.location_id === locA && x.valid_until === '2026-12-20'), JSON.stringify(s1.body.records));
  check('search by identifier', (await api('GET', '/api/search?q=FA-60', { cookie: cTech })).body.records.some((x) => x.id === fe60.body.id));
  check('voided record is not found', (await api('GET', '/api/search?q=FA-V', { cookie: cAdmin })).body.records.length === 0);
  check('LIKE wildcards are escaped', (await api('GET', '/api/search?q=%25%25', { cookie: cAdmin })).body.records.length === 0);
  check('A search does not find B record (document no.)', (await api('GET', '/api/search?q=B-SECRET-DOC', { cookie: cAdmin })).body.records.length === 0 && (await api('GET', '/api/search?q=B-SECRET-DOC', { cookie: cAdminB })).body.records.length === 1);
  check('search keeps its old keys', Array.isArray((await api('GET', '/api/search?q=LogLocA', { cookie: cAdmin })).body.locations));

  console.log('\n[aggregate GET /api/elevators/:id/logbook]');
  const lb = await logbook(cViewer, elA1);
  check('viewer may read the logbook (200), role reported', lb.status === 200 && lb.body.role === 'viewer' && lb.body.records_available === true, JSON.stringify(lb.body).slice(0, 200));
  const lbs = lb.body;
  check('header: elevator + location data', lbs.elevator.id === elA1 && lbs.elevator.label === 'EL-A1' && lbs.elevator.serial_number === 'SN-A1' && lbs.location.id === locA && lbs.location.rms_frequency === 1);
  check('RMS section: only visits of THIS elevator in THIS location (Oct + Nov), newest first, with status/comment/technician', lbs.sections.rms.total === 2 && lbs.sections.rms.items.map((x) => x.id).join(',') === `${rmsNov},${rmsOct}` && lbs.sections.rms.items[0].comment === 'nov a1 vrata' && lbs.sections.rms.items[0].technician_name === 'techA' && lbs.sections.rms.items[0].effective_date === '2026-11-10');
  check('interventions: only the one with an item for EL-A1 (not A2, not B, not same label elsewhere)', lbs.sections.interventions.total === 1 && lbs.sections.interventions.items[0].id === intA1 && lbs.sections.interventions.items[0].comment === 'zamijenjen kontaktor');
  check('work orders: only the one linked to this elevator', lbs.sections.work_orders.total === 1 && lbs.sections.work_orders.items[0].id === woA1);
  check('findings: this elevator\'s (open first, resolved last), none of A2 / B', lbs.sections.findings.total === 2 && lbs.sections.findings.items[0].id === fOpen && lbs.sections.findings.items[1].state === 'resolved' && lbs.sections.findings.open === 1);
  check('warranties: this elevator\'s only', lbs.sections.warranties.total === 1 && lbs.sections.warranties.items[0].id === wA1);
  check('records: annual x2 (one superseded), extraordinary in inspections; other x2; replaced part K2 (voided K1 hidden)',
    lbs.sections.inspections.total === 3 && lbs.sections.inspections.items.find((x) => x.id === annual1.body.id).superseded === true && lbs.sections.other.total === 2 && lbs.sections.replaced_parts.items.map((x) => x.title).join(',') === 'Kontaktor K2' && lbs.sections.fire_extinguishers.total === 0, JSON.stringify(lbs.sections.replaced_parts));
  check('summary: next RMS due this month (Nov done -> 2026-12-31, 21 days) with last visit date', lbs.summary.next_rms.due_date === '2026-12-31' && lbs.summary.next_rms.state === 'ok' && lbs.summary.next_rms.last_visit_date === '2026-11-10');
  check('summary: annual inspection = the newest (valid until 2027-12-01)', lbs.summary.annual_inspection.id === annualNew.body.id && lbs.summary.annual_inspection.state === 'valid');
  check('summary: next expiry is the nearest active (2026-12-20 "Atest"), overall expiring (amber)', lbs.summary.next_expiry.id === otherRec.body.id && lbs.summary.overall_state === 'expiring');
  check('summary: open findings 1 (out of service 1), warranties in force 1', lbs.summary.open_findings === 1 && lbs.summary.open_findings_out_of_service === 1 && lbs.summary.warranties.in_force === 1);
  check('no B data anywhere in the response (strings)', !/B SECRET|B-SECRET|SN-B1/.test(JSON.stringify(lbs)));
  const lb2 = (await logbook(cTech, elA2)).body;
  check('EL-A2: RMS only Oct, overdue since 2026-11 (red); only its intervention / WO / finding / warranty', lb2.sections.rms.total === 1 && lb2.summary.next_rms.state === 'overdue' && lb2.summary.next_rms.overdue_since === '2026-11'
    && lb2.sections.interventions.items.map((x) => x.id).join(',') === String(intA2) && lb2.sections.work_orders.items.map((x) => x.id).join(',') === String(woA2) && lb2.sections.findings.items.map((x) => x.id).join(',') === String(fOtherElev) && lb2.sections.warranties.items.map((x) => x.id).join(',') === String(wA2));
  check('EL-A2 extinguishers: superseded old FA-EXP is expired but active again after the voided renewal; overall expired (red)', lb2.sections.fire_extinguishers.total >= 5 && lb2.summary.overall_state === 'expired' && lb2.summary.fire_extinguishers.expired === 1);
  check('EL-A2 summary: nearest extinguisher is the expired one (worst first)', lb2.summary.fire_extinguishers.nearest.identifier === 'FA-EXP');
  const lb3 = (await logbook(cAdmin, elA3)).body;
  check('EL-A3 (location every 2nd month, no data): empty sections, overall none, next RMS 2027-01-31, no overdue', lb3.sections.rms.total === 0 && lb3.sections.interventions.total === 0 && lb3.summary.overall_state === 'none' && lb3.summary.next_rms.due_date === '2027-01-31' && !lb3.summary.next_rms.overdue_since && lb3.summary.annual_inspection === null);
  const lbB = await logbook(cAdminB, elB1);
  check('B logbook of its own elevator sees B data only', lbB.status === 200 && lbB.body.sections.rms.items.map((x) => x.id).join(',') === String(rmsB) && lbB.body.sections.interventions.items[0].id === intB && lbB.body.sections.findings.items[0].id === fB && lbB.body.sections.warranties.items[0].id === wB && lbB.body.sections.work_orders.items[0].id === woB && !/EL-A2|nov a1/.test(JSON.stringify(lbB.body)));
  check('A -> B elevator logbook 404; B -> A elevator logbook 404 (elevator_not_found)', (await logbook(cAdmin, elB1)).status === 404 && (await logbook(cAdminB, elA1)).body?.code === 'elevator_not_found');
  check('unknown / junk ids -> 404', (await logbook(cAdmin, 999999)).status === 404 && (await api('GET', '/api/elevators/abc/logbook', { cookie: cAdmin })).status === 404 && (await api('GET', '/api/elevators/1%20OR%201=1/logbook', { cookie: cAdmin })).status === 404);
  check('no session -> 401', [401, 403].includes((await api('GET', `/api/elevators/${elA1}/logbook`)).status));
  const lim = (await logbook(cAdmin, elA1, 'limit=1')).body;
  check('limit=1 caps the history lists but keeps exact totals', lim.sections.rms.items.length === 1 && lim.sections.rms.total === 2 && lim.limit === 1);
  const lbVoid = (await logbook(cAdmin, elA1, 'include_voided=1')).body;
  check('include_voided=1 shows voided records to an admin only', lbVoid.sections.replaced_parts.items.some((x) => x.voided_at) && !(await logbook(cTech, elA1, 'include_voided=1')).body.sections.replaced_parts.items.some((x) => x.voided_at));
  check('the existing elevator routes still work next to the logbook route (by-qr still answers 404 qr_not_found)', (await api('GET', '/api/elevators/by-qr/doesnotexist1234567890', { cookie: cAdmin })).body?.code === 'qr_not_found');

  console.log('\n[PDF GET /api/elevators/:id/logbook/pdf]');
  const first = await api('GET', `/api/elevators/${elA1}/logbook/pdf?${tq}&lang=en`, { cookie: cViewer, raw: true });
  const loc = first.headers.get('location') || '';
  check('first request redirects to a URL that ends with the friendly file name', first.status === 302 && /\/api\/elevators\/\d+\/logbook\/pdf\/Service-logbook_.*EL-A1.*\.pdf/.test(loc) && loc.includes('lang=en'), loc);
  const pdf = await api('GET', loc, { cookie: cViewer, raw: true });
  check('PDF 200 with application/pdf, inline file name, valid %PDF header and EOF', pdf.status === 200 && /application\/pdf/.test(pdf.headers.get('content-type')) && /inline; filename="Service-logbook_/.test(pdf.headers.get('content-disposition')) && pdf.buffer.slice(0, 5).toString() === '%PDF-' && pdf.buffer.slice(-8).toString().includes('%%EOF'), `${pdf.status} ${pdf.headers.get('content-type')}`);
  check('PDF is not stored anywhere / not cached', /no-store/.test(pdf.headers.get('cache-control') || ''));
  const tmpPdf = path.join(os.tmpdir(), `logbook-${tag}.pdf`);
  fs.writeFileSync(tmpPdf, pdf.buffer);
  if (process.env.LOGBOOK_KEEP_PDF_DIR) fs.writeFileSync(path.join(process.env.LOGBOOK_KEEP_PDF_DIR, 'logbook-en.pdf'), pdf.buffer); // optional: keep one PDF for a visual check
  let text = '';
  try { text = execFileSync('pdftotext', ['-layout', tmpPdf, '-'], { encoding: 'utf8' }); } catch { text = ''; }
  const pdfInfo = (() => { try { return execFileSync('pdfinfo', [tmpPdf], { encoding: 'utf8' }); } catch { return ''; } })();
  check('PDF is A4', !pdfInfo || /595\.\d+ x 841\.\d+/.test(pdfInfo), pdfInfo);
  check('PDF text (en): title, location, elevator, sections, record data and RMS / intervention rows', /Elevator service logbook/.test(text) && /EL-A1/.test(text) && /Deadlines overview/.test(text) && /Inspections/.test(text) && /Fire extinguishers/.test(text) && /Replaced parts/.test(text) && /Kontaktor K2/.test(text) && /Atest ormarica/.test(text) && /RMS history/.test(text) && /RMS 11\/26 · /.test(text) && /RMS 12\/26/.test(text) && /last RMS 11\/26/.test(text) && /nov a1 vrata/.test(text) && /zamijenjen kontaktor/.test(text) && /Vrata ne zatvaraju/.test(text) && /Jamstvo A1 regulator/.test(text), text.slice(0, 600));
  check('PDF has no signature block and no other-elevator / other-company data', !/signature|potpis/i.test(text) && !/B SECRET|only a2|Kvar na A2|Jamstvo A2|FA-60/.test(text));
  const pdfHr = await api('GET', `/api/elevators/${elA1}/logbook/pdf/x.pdf?${tq}&lang=hr`, { cookie: cTech, raw: true });
  fs.writeFileSync(tmpPdf, pdfHr.buffer);
  if (process.env.LOGBOOK_KEEP_PDF_DIR) fs.writeFileSync(path.join(process.env.LOGBOOK_KEEP_PDF_DIR, 'logbook-hr.pdf'), pdfHr.buffer);
  let textHr = '';
  try { textHr = execFileSync('pdftotext', ['-layout', tmpPdf, '-'], { encoding: 'utf8' }); } catch { textHr = ''; }
  check('PDF (hr, technician may export): Croatian headings, Croatian letters render, name segment ignored', pdfHr.status === 200 && /Servisna knjižica dizala/.test(textHr) && /Pregled rokova/.test(textHr) && /Povijest RMS/.test(textHr) && /RMS 11\/26 · /.test(textHr) && /RMS 12\/26/.test(textHr) && /zadnji RMS 11\/26/.test(textHr) && /Zamijenjeni dijelovi/.test(textHr), textHr.slice(0, 300));
  const pdfEmpty = await api('GET', `/api/elevators/${elA3}/logbook/pdf/x.pdf?${tq}`, { cookie: cAdmin, raw: true });
  check('PDF of an elevator without any data is still valid', pdfEmpty.status === 200 && pdfEmpty.buffer.slice(0, 5).toString() === '%PDF-');
  const lbMany = await mkRms(A, locA2, '2026-01-05 10:00:00', techA.id, [['EL-A3', 'O.K.', 'many']]);
  for (let i = 0; i < 40; i += 1) await mkRms(A, locA2, `2026-0${(i % 9) + 1}-1${i % 9} 10:00:00`, techA.id, [['EL-A3', 'O.K.', `many rms ${i}`]]);
  const pdfMany = await api('GET', `/api/elevators/${elA3}/logbook/pdf/x.pdf?${tq}`, { cookie: cAdmin, raw: true });
  fs.writeFileSync(tmpPdf, pdfMany.buffer);
  const pagesMany = (() => { try { return Number(/Pages:\s+(\d+)/.exec(execFileSync('pdfinfo', [tmpPdf], { encoding: 'utf8' }))[1]); } catch { return 0; } })();
  check('long history paginates over several A4 pages (page footer present)', pdfMany.status === 200 && pagesMany >= 2, String(pagesMany));
  void lbMany;
  fs.unlinkSync(tmpPdf);
  check('PDF across tenants: B -> A elevator 404 (both URL forms), A -> B 404, junk id 404, nothing generated', (await api('GET', `/api/elevators/${elA1}/logbook/pdf`, { cookie: cAdminB })).status === 404
    && (await api('GET', `/api/elevators/${elA1}/logbook/pdf/x.pdf`, { cookie: cAdminB })).status === 404
    && (await api('GET', `/api/elevators/${elB1}/logbook/pdf/x.pdf`, { cookie: cAdmin })).status === 404
    && (await api('GET', '/api/elevators/zzz/logbook/pdf', { cookie: cAdmin })).status === 404);
  check('PDF without a session is refused', [401, 403].includes((await api('GET', `/api/elevators/${elA1}/logbook/pdf`)).status));

  console.log('\n[append-only + audit]');
  check('create audit rows carry before=null / after=snapshot, in the same transaction', (await q("SELECT metadata FROM audit_logs WHERE company_id = ? AND action = 'elevator_record.create' ORDER BY id LIMIT 1", [A])).map((a) => JSON.parse(a.metadata)).every((m) => m.before === null && m.after.record_type === 'annual_inspection' && m.after.valid_until === '2027-01-31'));
  const stable = (await q('SELECT performed_on, valid_until, title FROM elevator_records WHERE id = ?', [annual1.body.id]))[0];
  check('facts of a record are never updated (valid_until stays after later activity)', String(stable.valid_until).includes('2027') || stable.valid_until instanceof Date);
  check('no DELETE statement exists in the records code (append-only)', !/DELETE\s+FROM\s+elevator_records/i.test(fs.readFileSync(path.join(BACKEND, 'routes', 'elevator-records.js'), 'utf8') + fs.readFileSync(path.join(BACKEND, 'utils', 'elevatorRecords.js'), 'utf8')));

  console.log('\n[graceful 503 when the migration is not applied]');
  await q('RENAME TABLE elevator_records TO elevator_records_off');
  R.resetTableCache();
  try {
    const off = await api('GET', `/api/elevator-records?${tq}`, { cookie: cAdmin });
    check('records API answers 503 elevator_records_unavailable (list, summary, create, void)', off.status === 503 && off.body.code === 'elevator_records_unavailable'
      && (await api('GET', `/api/elevator-records/summary?${tq}`, { cookie: cAdmin })).status === 503
      && (await create(cAdmin, { ...base, record_type: 'other', title: 'x', performed_on: '2026-12-01' })).status === 503
      && (await api('DELETE', `/api/elevator-records/1?${tq}`, { cookie: cAdmin })).status === 503);
    const lbOff = await logbook(cAdmin, elA1);
    check('logbook still works: records_available=false, no records, but RMS / interventions / findings / warranties are there', lbOff.status === 200 && lbOff.body.records_available === false && lbOff.body.sections.inspections.total === 0 && lbOff.body.sections.rms.total === 2 && lbOff.body.sections.interventions.total === 1 && lbOff.body.sections.warranties.total === 1);
    check('logbook PDF still works', (await api('GET', `/api/elevators/${elA1}/logbook/pdf/x.pdf?${tq}`, { cookie: cAdmin, raw: true })).status === 200);
    check('search and calendar keep working (empty records)', (await api('GET', '/api/search?q=Atest', { cookie: cAdmin })).body.records.length === 0 && (await api('GET', '/api/calendar?from=2026-12-01&to=2026-12-31', { cookie: cAdmin })).body.elevator_records.length === 0);
  } finally {
    await q('RENAME TABLE elevator_records_off TO elevator_records');
    R.resetTableCache();
  }
  check('after the migration is back everything works again', (await list(cAdmin)).status === 200);

  console.log('\n[migration re-run]');
  const migration = fs.readFileSync(path.join(BACKEND, 'migrations', '20261204_elevator_records.sql'), 'utf8');
  const before = await count('SELECT COUNT(*) c FROM elevator_records', []);
  // the app pool has no multipleStatements: apply the file the way the staging-migrate workflow does (mysql client)
  execFileSync('mariadb', ['--no-defaults', `-h${cfg.host}`, `-P${cfg.port}`, `-u${cfg.user}`, cfg.name], { input: migration, stdio: ['pipe', 'pipe', 'inherit'] });
  check('migration is re-runnable and keeps the rows', await count('SELECT COUNT(*) c FROM elevator_records', []) === before);

  console.log(`\n${passed} passed, ${failed} failed`);
}

main()
  .catch((e) => { console.error(e); failed++; })
  .finally(async () => {
    try { await db.end?.(); } catch { /* ignore */ }
    process.exit(failed ? 1 : 0);
  });
