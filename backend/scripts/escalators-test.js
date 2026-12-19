#!/usr/bin/env node
/*
 * Escalators test against a THROWAWAY MySQL/MariaDB (same setup/refusal rules as elevator-id-history-test.js: database "tt" / "*_test" on
 * localhost, FRESH database with liftelo.sql + all migrations EXCEPT 20261206_unit_type.sql, which this test applies itself).
 *
 *   TENANT_TEST_DB_HOST=127.0.0.1 TENANT_TEST_DB_PORT=3701 TENANT_TEST_DB_USER=root TENANT_TEST_DB_NAME=tt \
 *   node backend/scripts/escalators-test.js
 *
 * Escalators are rows of `elevators` with unit_type = 'escalator'. Proves:
 *  1. migration: every existing row stays an elevator, column + index exist, re-run is idempotent
 *  2. create / list / filter / update: default elevator, escalator stored, elevator-only fields ignored for escalators, invalid type 400,
 *     type not changeable, label uniqueness across both types, all list endpoints carry unit_type
 *  3. tenant isolation in both directions (lists, QR, logbook, update, delete, create in a foreign location)
 *  4. limit: escalators count toward the same unit limit as elevators (409 elevator_limit_reached, billing usage)
 *  5. an escalator works in every workflow like an elevator: RMS, intervention, findings, warranty, logbook records, logbook (+ PDF en/hr),
 *     QR labels + scan, search, calendar, work order (+ PDF), RMS / intervention PDFs, public share page, import (Type column)
 *  6. without the migration: reads treat everything as an elevator, creating an escalator -> 503 unit_type_unavailable, elevators keep working,
 *     import with an escalator row -> 503; re-applying the migration restores escalators
 */
'use strict';

process.env.BETA_MODE = process.env.BETA_MODE || 'false'; // these tests assert the regular billing rules (trial expiry, locking, plan gating); beta-mode-test.js covers BETA_MODE=true

const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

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
const PORT = Number(process.env.TENANT_TEST_PORT || 3682);
Object.assign(process.env, {
  DB_HOST: cfg.host, DB_PORT: cfg.port, DB_USER: cfg.user, DB_PASSWORD: cfg.password, DB_NAME: cfg.name,
  SESSION_SECRET: 'escalators-test-secret', PORT: String(PORT), NODE_ENV: 'test', EMAIL_WORKER_ENABLED: 'false',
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
async function api(method, url, { cookie, json, form, raw = false } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  let body;
  if (json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
  if (form) body = form;
  let res;
  try {
    res = await fetch(BASE + url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(60000) });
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
const MIGRATION = fs.readFileSync(path.join(BACKEND, 'migrations', '20261206_unit_type.sql'), 'utf8');
const mariadb = (sql) => execFileSync('mariadb', ['--no-defaults', `-h${cfg.host}`, `-P${cfg.port}`, `-u${cfg.user}`, cfg.name], { input: sql, stdio: ['pipe', 'pipe', 'inherit'] }).toString();
const applyMigration = () => mariadb(MIGRATION);

// PDF: the endpoints answer 200 with the file or 302 to a friendly URL; follow one redirect, return the text via pdftotext
async function pdfText(cookie, url) {
  let res = await api('GET', url, { cookie, raw: true });
  if (res.status === 302) res = await api('GET', res.headers.get('location'), { cookie, raw: true });
  if (res.status !== 200 || res.buffer.slice(0, 5).toString() !== '%PDF-') return { ok: false, status: res.status, text: '' };
  const tmp = path.join(os.tmpdir(), `esc-${crypto.randomBytes(4).toString('hex')}.pdf`);
  fs.writeFileSync(tmp, res.buffer);
  let text = '';
  try { text = execFileSync('pdftotext', ['-layout', tmp, '-'], { encoding: 'utf8' }); } catch { text = ''; }
  fs.unlinkSync(tmp);
  return { ok: true, status: 200, text };
}

async function main() {
  const tag = Date.now().toString(36);
  const pw = 'Test-pass-123';
  const hash = await bcrypt.hash(pw, 4);
  const q = async (sql, params = []) => (await db.query(sql, params))[0];
  const one = async (sql, params = []) => (await q(sql, params))[0];
  const count = async (sql, params = []) => Number((await one(sql, params)).c);

  const mkCompany = async (name) => (await q('INSERT INTO companies (name) VALUES (?)', [`${name} ${tag}`])).insertId;
  const A = await mkCompany('Esc A');
  const B = await mkCompany('Esc B');
  const mkUser = async (label, companyId, role) => {
    const email = `${label}-${tag}@esc.test`;
    const ins = await q(
      `INSERT INTO users (username, password, password_hash, role, full_name, company_id, email, is_active, is_verified, global_role)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 'user')`,
      [`${label}-${tag}`, hash, hash, role === 'viewer' ? 'technician' : role, label, companyId, email]
    );
    await q('INSERT INTO user_companies (user_id, company_id, role) VALUES (?, ?, ?)', [ins.insertId, companyId, role]);
    return { id: ins.insertId, email, full_name: label };
  };
  const adminA = await mkUser('adminA', A, 'admin');
  const techA = await mkUser('techA', A, 'technician');
  const viewerA = await mkUser('viewerA', A, 'viewer');
  const adminB = await mkUser('adminB', B, 'admin');
  for (const companyId of [A, B]) {
    await q(`INSERT INTO company_subscriptions (company_id, plan_id, status, trial_ends_at, current_period_end)
             SELECT ?, id, 'active', NULL, DATE_ADD(NOW(), INTERVAL 30 DAY) FROM subscription_plans WHERE code = 'corporate' LIMIT 1`, [companyId]).catch(() => {});
  }
  const mkLocation = async (companyId, name, freq = 1) => (await q('INSERT INTO locations (name, address, company_id, rms_frequency) VALUES (?, ?, ?, ?)', [name, `${name} street 1`, companyId, freq])).insertId;
  const locNameA = `EscLocA-${tag}`;
  const locA = await mkLocation(A, locNameA);
  const locB = await mkLocation(B, `EscLocB-${tag}`);
  const mkElevator = async (companyId, locationId, label) => (await q('INSERT INTO elevators (location_id, label, company_id) VALUES (?, ?, ?)', [locationId, label, companyId])).insertId;

  // ============================================================ 1. migration
  console.log('\n[1. migration]');
  await q('ALTER TABLE elevators DROP INDEX idx_elevators_company_unit_type').catch(() => {});
  await q('ALTER TABLE elevators DROP COLUMN unit_type').catch(() => {});
  check('legacy state: elevators has no unit_type column', await count("SELECT COUNT(*) c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'elevators' AND COLUMN_NAME = 'unit_type'") === 0);
  // production has interventions.elevator_id (legacy single-elevator column used by the location profile); the scratch dump lacks it
  await q('ALTER TABLE interventions ADD COLUMN elevator_id INT NULL').catch(() => {});
  const legacyEl = await mkElevator(A, locA, 'Legacy-1');
  const legacyElB = await mkElevator(B, locB, 'Legacy-B1');
  const out1 = applyMigration();
  check('column + index exist after the migration', await count("SELECT COUNT(*) c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'elevators' AND COLUMN_NAME = 'unit_type' AND COLUMN_DEFAULT LIKE '%elevator%'") === 1
    && await count("SELECT COUNT(*) c FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND INDEX_NAME = 'idx_elevators_company_unit_type'") === 2);
  check('every existing row is an elevator', await count("SELECT COUNT(*) c FROM elevators WHERE unit_type <> 'elevator'") === 0 && (await one('SELECT unit_type FROM elevators WHERE id = ?', [legacyEl])).unit_type === 'elevator');
  check('verification SELECT lists the counts per type', /unit_type\s+units/.test(out1) && /elevator\s+\d+/.test(out1), out1.slice(-200));
  const out2 = applyMigration();
  check('re-run is idempotent (no error, "already exists" info)', /already exists/.test(out2) && await count("SELECT COUNT(*) c FROM elevators WHERE unit_type <> 'elevator'") === 0);
  // the scratch database from liftelo.sql lacks the unique key production has: add it so label uniqueness is checked at the DB level too
  const hadUnique = await count("SELECT COUNT(*) c FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'elevators' AND INDEX_NAME = 'uniq_elevators_location_label'") > 0;
  if (!hadUnique) await q('ALTER TABLE elevators ADD UNIQUE KEY uniq_elevators_location_label (location_id, label)');

  // ============================================================ app running
  const { resetUnitTypeCache } = require(path.join(BACKEND, 'utils', 'unitType'));
  const { resetElevatorLinkCache } = require(path.join(BACKEND, 'utils', 'elevatorLink'));
  require(path.join(BACKEND, 'index.js'));
  await new Promise((rs) => setTimeout(rs, 1500));
  const cAdmin = await login(adminA.email, pw);
  const cTech = await login(techA.email, pw);
  const cViewer = await login(viewerA.email, pw);
  const cAdminB = await login(adminB.email, pw);
  const TODAY = '2026-12-07';
  const tq = `today=${TODAY}`;
  const addUnit = (cookie, locationId, body) => api('POST', `/api/locations/${locationId}/elevators`, { cookie, json: body });
  const listUnits = (cookie, locationId, qs = '') => api('GET', `/api/locations/${locationId}/elevators${qs}`, { cookie });
  const putUnit = (cookie, id, body) => api('PUT', `/api/elevators/${id}`, { cookie, json: body });
  const idByLabel = async (companyId, locationId, label) => (await one('SELECT id FROM elevators WHERE company_id = ? AND location_id = ? AND label = ?', [companyId, locationId, label]))?.id;

  // ============================================================ 2. create / list / update
  console.log('\n[2. create, list, filter, update]');
  let r = await addUnit(cAdmin, locA, { label: 'Lift-1', serial_number: 'SN-L1', control_group_type: 'MLC', cabin_door_type: 'auto', lock_type: 'ELBAK', machine_room_key: 'K1' });
  check('no unit_type -> an elevator (201), elevator fields stored', r.status === 201 && r.body.unit_type === 'elevator');
  const elLift = await idByLabel(A, locA, 'Lift-1');
  const rowLift = await one('SELECT * FROM elevators WHERE id = ?', [elLift]);
  check('stored as elevator with its control / door / lock / key fields', rowLift.unit_type === 'elevator' && rowLift.control_group_type === 'MLC' && rowLift.cabin_door_type === 'auto' && rowLift.lock_type === 'ELBAK' && rowLift.machine_room_key === 'K1');
  r = await addUnit(cAdmin, locA, { label: 'Esk-1', serial_number: 'SN-E1', comment: 'main hall', unit_type: 'escalator', control_group_type: 'MLC', cabin_door_type: 'auto', lock_type: 'ELBAK', machine_room_key: 'K9' });
  check('unit_type escalator -> 201', r.status === 201 && r.body.unit_type === 'escalator', JSON.stringify(r.body));
  const elEsc = await idByLabel(A, locA, 'Esk-1');
  const rowEsc = await one('SELECT * FROM elevators WHERE id = ?', [elEsc]);
  check('escalator: type + serial + comment stored, elevator-only fields ignored (NULL)', rowEsc.unit_type === 'escalator' && rowEsc.serial_number === 'SN-E1' && rowEsc.comment === 'main hall'
    && rowEsc.control_group_type === null && rowEsc.cabin_door_type === null && rowEsc.lock_type === null && rowEsc.machine_room_key === null, JSON.stringify(rowEsc));
  r = await addUnit(cAdmin, locA, { label: 'X-1', unit_type: 'lift' });
  check('invalid unit_type -> 400 invalid_unit_type, nothing created', r.status === 400 && r.body?.code === 'invalid_unit_type' && !(await idByLabel(A, locA, 'X-1')), JSON.stringify(r.body));
  r = await addUnit(cAdmin, locA, { label: 'X-2', unit_type: 'ESCALATOR' });
  check('type is case-sensitive: "ESCALATOR" -> 400', r.status === 400 && r.body?.code === 'invalid_unit_type');
  r = await addUnit(cAdmin, locA, { label: 'X-3', unit_type: '' });
  check('empty unit_type -> default elevator', r.status === 201 && r.body.unit_type === 'elevator');
  r = await addUnit(cViewer, locA, { label: 'V-1', unit_type: 'escalator' });
  check('viewer cannot create (403 viewer_read_only)', r.status === 403 && r.body?.code === 'viewer_read_only');
  r = await addUnit(cAdmin, locA, { label: '', unit_type: 'escalator' });
  check('escalator without a label -> 400 label_required', r.status === 400 && r.body?.code === 'label_required');

  r = await addUnit(cAdmin, locA, { label: 'Lift-1', unit_type: 'escalator' });
  check('escalator with the label of an elevator in the same location -> 409 elevator_label_exists', r.status === 409 && r.body?.code === 'elevator_label_exists', JSON.stringify(r.body));
  r = await addUnit(cAdmin, locA, { label: 'Esk-1' });
  check('elevator with the label of an escalator -> 409 elevator_label_exists', r.status === 409 && r.body?.code === 'elevator_label_exists');
  const locA2 = await mkLocation(A, `EscLocA2-${tag}`);
  r = await addUnit(cAdmin, locA2, { label: 'Esk-1', unit_type: 'escalator' });
  check('the same label in ANOTHER location is fine', r.status === 201);

  let list = await listUnits(cAdmin, locA);
  const byLabel = (rows, label) => rows.find((x) => x.label === label);
  check('GET /locations/:id/elevators carries unit_type for both kinds', list.status === 200 && byLabel(list.body, 'Lift-1')?.unit_type === 'elevator' && byLabel(list.body, 'Esk-1')?.unit_type === 'escalator');
  list = await listUnits(cAdmin, locA, '?unit_type=escalator');
  check('?unit_type=escalator filter', list.status === 200 && list.body.length === 1 && list.body[0].label === 'Esk-1');
  list = await listUnits(cAdmin, locA, '?unit_type=elevator');
  check('?unit_type=elevator filter', list.status === 200 && list.body.every((x) => x.unit_type === 'elevator') && list.body.some((x) => x.label === 'Lift-1') && !list.body.some((x) => x.label === 'Esk-1'));
  check('?unit_type=bogus -> 400 invalid_unit_type', (await listUnits(cAdmin, locA, '?unit_type=bogus')).body?.code === 'invalid_unit_type');
  const all = await api('GET', '/api/elevators', { cookie: cAdmin });
  check('GET /api/elevators lists both kinds with unit_type, ?unit_type filter works', all.status === 200 && byLabel(all.body, 'Esk-1')?.unit_type === 'escalator'
    && (await api('GET', '/api/elevators?unit_type=escalator', { cookie: cAdmin })).body.every((x) => x.unit_type === 'escalator'));
  const byLoc = await api('GET', `/api/elevators/by-location/${locA}?unit_type=escalator`, { cookie: cAdmin });
  check('GET /api/elevators/by-location/:id supports the filter', byLoc.status === 200 && byLoc.body.length === 1 && byLoc.body[0].id === elEsc);
  const cache = await api('GET', '/api/locations/all-elevators', { cookie: cAdmin });
  check('offline read cache list (/all-elevators) carries unit_type', cache.status === 200 && byLabel(cache.body, 'Esk-1')?.unit_type === 'escalator' && byLabel(cache.body, 'Lift-1')?.unit_type === 'elevator');
  const profile = await api('GET', `/api/locations/${locA}/profile`, { cookie: cAdmin });
  check('location profile lists units with unit_type', profile.status === 200 && byLabel(profile.body.elevators, 'Esk-1')?.unit_type === 'escalator');

  r = await putUnit(cAdmin, elEsc, { label: 'Esk-1', serial_number: 'SN-E1b', comment: 'new', control_group_type: 'ZZZ', cabin_door_type: 'ZZZ', lock_type: 'ZZZ', machine_room_key: 'ZZZ' });
  const afterPut = await one('SELECT * FROM elevators WHERE id = ?', [elEsc]);
  check('PUT escalator: serial + comment updated, elevator-only fields stay NULL', r.status === 200 && afterPut.serial_number === 'SN-E1b' && afterPut.comment === 'new'
    && afterPut.control_group_type === null && afterPut.cabin_door_type === null && afterPut.lock_type === null && afterPut.machine_room_key === null && afterPut.unit_type === 'escalator', JSON.stringify(r.body));
  r = await putUnit(cAdmin, elEsc, { unit_type: 'elevator' });
  check('changing the type of an escalator -> 400 unit_type_immutable, still an escalator', r.status === 400 && r.body?.code === 'unit_type_immutable' && (await one('SELECT unit_type FROM elevators WHERE id = ?', [elEsc])).unit_type === 'escalator', JSON.stringify(r.body));
  r = await putUnit(cAdmin, elLift, { unit_type: 'escalator' });
  check('changing the type of an elevator -> 400 unit_type_immutable', r.status === 400 && r.body?.code === 'unit_type_immutable' && (await one('SELECT unit_type FROM elevators WHERE id = ?', [elLift])).unit_type === 'elevator');
  r = await putUnit(cAdmin, elEsc, { unit_type: 'nonsense' });
  check('PUT with an invalid type -> 400 invalid_unit_type', r.status === 400 && r.body?.code === 'invalid_unit_type');
  r = await putUnit(cAdmin, elEsc, { unit_type: 'escalator', serial_number: 'SN-E1c' });
  check('PUT with the SAME type is fine', r.status === 200 && (await one('SELECT serial_number s FROM elevators WHERE id = ?', [elEsc])).s === 'SN-E1c');
  r = await putUnit(cAdmin, elLift, { label: 'Lift-1', serial_number: 'SN-L1b', control_group_type: 'MLC2' });
  check('PUT elevator keeps its elevator-only fields', r.status === 200 && (await one('SELECT control_group_type c FROM elevators WHERE id = ?', [elLift])).c === 'MLC2');
  r = await putUnit(cAdmin, elEsc, { label: 'Lift-1' });
  check('renaming an escalator to an elevator label of the location -> 409 elevator_label_exists', r.status === 409 && r.body?.code === 'elevator_label_exists');
  r = await putUnit(cAdmin, elEsc, { label: 'Esk-1 renamed', serial_number: 'SN-E1c' });
  check('renaming an escalator is fine (history is linked by id)', r.status === 200 && (await one('SELECT label FROM elevators WHERE id = ?', [elEsc])).label === 'Esk-1 renamed');
  await putUnit(cAdmin, elEsc, { label: 'Esk-1', serial_number: 'SN-E1c' });
  check('technician cannot edit (403)', (await putUnit(cTech, elEsc, { label: 'T' })).status === 403);

  // ============================================================ 3. tenant isolation
  console.log('\n[3. tenant isolation]');
  const elEscB = (await addUnit(cAdminB, locB, { label: 'Esk-B1', unit_type: 'escalator' })).status === 201 ? await idByLabel(B, locB, 'Esk-B1') : null;
  check('company B creates its own escalator', !!elEscB);
  check('A cannot create a unit in B\'s location (404 location_not_found)', (await addUnit(cAdmin, locB, { label: 'Hack', unit_type: 'escalator' })).status === 404 && !(await idByLabel(B, locB, 'Hack')));
  const listB = await listUnits(cAdminB, locB);
  check('B sees only its own units', listB.body.length === 2 && listB.body.every((x) => x.company_id === B));
  check('A\'s list of B\'s location is empty', (await listUnits(cAdmin, locB)).body.length === 0);
  check('A\'s global list never contains B\'s escalator', !(await api('GET', '/api/elevators?unit_type=escalator', { cookie: cAdmin })).body.some((x) => x.id === elEscB));
  check('B\'s global list never contains A\'s escalator', !(await api('GET', '/api/elevators?unit_type=escalator', { cookie: cAdminB })).body.some((x) => x.id === elEsc));
  check('B cannot update / delete A\'s escalator (404)', (await putUnit(cAdminB, elEsc, { label: 'HACK' })).status === 404 && (await api('DELETE', `/api/elevators/${elEsc}`, { cookie: cAdminB })).status === 404
    && (await one('SELECT label FROM elevators WHERE id = ?', [elEsc])).label === 'Esk-1');
  check('B cannot open A\'s escalator logbook / QR labels (404)', (await api('GET', `/api/elevators/${elEsc}/logbook?${tq}`, { cookie: cAdminB })).status === 404
    && (await api('POST', '/api/elevators/qr-labels', { cookie: cAdminB, json: { elevator_id: elEsc } })).status === 404);
  await api('POST', '/api/elevators/qr-labels', { cookie: cAdminB, json: { elevator_id: elEscB } });
  const tokB = (await one('SELECT qr_token FROM elevators WHERE id = ?', [elEscB])).qr_token;
  check('A cannot resolve B\'s escalator QR token (404 qr_not_found)', (await api('GET', `/api/elevators/by-qr/${tokB}`, { cookie: cAdmin })).body?.code === 'qr_not_found');
  check('search: A never finds B\'s escalator', !(await api('GET', '/api/search?q=Esk-B1', { cookie: cAdmin })).body.elevators.length
    && (await api('GET', '/api/search?q=Esk-B1', { cookie: cAdminB })).body.elevators.length === 1);

  // ============================================================ 4. limit
  console.log('\n[4. limit: escalators count toward the unit limit]');
  const usedA = await count('SELECT COUNT(*) c FROM elevators WHERE company_id = ?', [A]);
  const escalatorsA = await count("SELECT COUNT(*) c FROM elevators WHERE company_id = ? AND unit_type = 'escalator'", [A]);
  await q('UPDATE company_subscriptions SET elevator_limit_override = ? WHERE company_id = ?', [usedA + 1, A]);
  let billing = await api('GET', '/api/billing/current', { cookie: cAdmin });
  check('usage counts elevators AND escalators', billing.body?.usage?.elevators_used === usedA && escalatorsA >= 2 && billing.body.usage.elevator_limit === usedA + 1 && billing.body.usage.can_add_elevator === true, JSON.stringify(billing.body?.usage));
  r = await addUnit(cAdmin, locA, { label: 'Esk-L1', unit_type: 'escalator' });
  check('an escalator fills the last free slot (201)', r.status === 201);
  r = await addUnit(cAdmin, locA, { label: 'Lift-L2' });
  check('now an elevator is refused: 409 elevator_limit_reached (limit counts both kinds)', r.status === 409 && r.body?.code === 'elevator_limit_reached' && r.body.used === usedA + 1 && r.body.limit === usedA + 1, JSON.stringify(r.body));
  r = await addUnit(cAdmin, locA, { label: 'Esk-L2', unit_type: 'escalator' });
  check('and an escalator is refused too (409 elevator_limit_reached)', r.status === 409 && r.body?.code === 'elevator_limit_reached');
  check('nothing was created over the limit', await count('SELECT COUNT(*) c FROM elevators WHERE company_id = ?', [A]) === usedA + 1);
  await api('DELETE', `/api/elevators/${await idByLabel(A, locA, 'Esk-L1')}`, { cookie: cAdmin });
  r = await addUnit(cAdmin, locA, { label: 'Lift-L2' });
  check('deleting an escalator frees a slot', r.status === 201);
  await api('DELETE', `/api/elevators/${await idByLabel(A, locA, 'Lift-L2')}`, { cookie: cAdmin });
  await q('UPDATE company_subscriptions SET elevator_limit_override = NULL WHERE company_id = ?', [A]);

  // ============================================================ 5. an escalator in every workflow
  console.log('\n[5. escalator workflows]');
  // RMS
  r = await api('POST', '/api/rms-visits', { cookie: cAdmin, json: {
    location_id: locA, visit_date: `${TODAY} 10:00:00`, rms_month: '2026-12-01',
    items: [{ elevator_id: elEsc, elevator_label: 'Esk-1', status: 'Potreban popravak - Dizalo u funkciji', comment: 'step comb worn' }, { elevator_id: elLift, elevator_label: 'Lift-1', status: 'O.K.' }],
    findings: [{ elevator_label: 'Esk-1', elevator_id: elEsc, description: 'Comb plate damaged', category: 'other', needs_part: true, part_note: 'comb plate' }]
  } });
  check('RMS with an escalator item (by id) + a fault -> 201', r.status === 201, JSON.stringify(r.body));
  const rmsId = r.body.id;
  const rmsItem = await one('SELECT * FROM rms_visit_items WHERE visit_id = ? AND elevator_label = ?', [rmsId, 'Esk-1']);
  check('RMS item stores the escalator id', rmsItem?.elevator_id === elEsc);
  r = await api('POST', '/api/rms-visits', { cookie: cTech, json: { location_id: locA, visit_date: '2026-11-05 10:00:00', rms_month: '2026-11-01', items: [{ elevator_label: 'Esk-1', status: 'O.K.' }] } });
  check('RMS by label only (offline queue) resolves the escalator id', r.status === 201 && (await one('SELECT elevator_id e FROM rms_visit_items WHERE visit_id = ? AND elevator_label = ?', [r.body.id, 'Esk-1'])).e === elEsc);
  // intervention
  const form = new FormData();
  form.append('technician', techA.full_name); form.append('location', locNameA); form.append('date', TODAY); form.append('notes', 'n'); form.append('status', 'O.K.');
  form.append('elevator_items', JSON.stringify([{ elevator_id: elEsc, elevator_label: 'Esk-1', status: 'O.K.', comment: 'lubricated' }]));
  r = await api('POST', '/api/interventions', { cookie: cTech, form });
  check('intervention with an escalator item -> 200', r.status === 200, JSON.stringify(r.body));
  const intId = r.body.id;
  check('intervention item stores the escalator id', (await one('SELECT elevator_id e FROM intervention_items WHERE intervention_id = ?', [intId])).e === elEsc);
  // findings
  const findings = await api('GET', `/api/findings?location_id=${locA}&state=open`, { cookie: cAdmin });
  const fItems = findings.body.items || [];
  const fEsc = fItems.find((f) => f.elevator_id === elEsc);
  check('fault of the escalator: listed with elevator_unit_type escalator', !!fEsc && fEsc.elevator_unit_type === 'escalator', JSON.stringify(fItems).slice(0, 300));
  const manual = await api('POST', '/api/findings', { cookie: cAdmin, json: { location_id: locA, elevator_id: elEsc, elevator_label: 'Esk-1', description: 'Handrail loose', category: 'other', severity: 'in_service' } });
  check('manual fault on an escalator -> 201', manual.status === 201, JSON.stringify(manual.body));
  const detail = await api('GET', `/api/findings/${fEsc.id}`, { cookie: cAdmin });
  check('fault detail carries elevator_unit_type', detail.status === 200 && detail.body.elevator_unit_type === 'escalator');
  const lift = (await api('GET', `/api/findings?location_id=${locA}&state=all`, { cookie: cAdmin })).body.items.filter((f) => f.elevator_id === elLift);
  check('a fault of an elevator says elevator', lift.every((f) => f.elevator_unit_type === 'elevator'));
  // warranty
  r = await api('POST', `/api/warranties?${tq}`, { cookie: cAdmin, json: { location_id: locA, elevator_id: elEsc, title: 'Step chain', installed_on: '2026-11-15', duration_months: 24, supplier: 'Schindler' } });
  check('warranty on an escalator -> 201 with unit_type', r.status === 201 && r.body.elevator_label === 'Esk-1', JSON.stringify(r.body));
  const warList = await api('GET', `/api/warranties?${tq}&elevator_id=${elEsc}`, { cookie: cAdmin });
  check('warranty list: unit_type escalator', warList.body.items.length === 1 && warList.body.items[0].unit_type === 'escalator');
  const warSum = await api('GET', `/api/warranties/summary?${tq}`, { cookie: cAdmin });
  check('warranty summary rows carry unit_type', warSum.status === 200 && warSum.body.soonest.some((w) => w.unit_type === 'escalator'));
  // logbook records
  r = await api('POST', `/api/elevator-records?${tq}`, { cookie: cAdmin, json: { elevator_id: elEsc, location_id: locA, record_type: 'annual_inspection', performed_on: '2026-10-01', performed_by: 'Inspekcija', result: 'passed' } });
  check('annual inspection of an escalator -> 201, valid_until derived (+12 months)', r.status === 201 && r.body.valid_until === '2027-10-01', JSON.stringify(r.body));
  r = await api('POST', `/api/elevator-records?${tq}`, { cookie: cTech, json: { elevator_id: elEsc, location_id: locA, record_type: 'replaced_part', title: 'Comb plate', performed_on: '2026-12-01' } });
  check('technician records a replaced part on an escalator -> 201', r.status === 201);
  const recList = await api('GET', `/api/elevator-records?${tq}&elevator_id=${elEsc}`, { cookie: cAdmin });
  check('record list rows carry unit_type escalator', recList.body.items.length === 2 && recList.body.items.every((x) => x.unit_type === 'escalator'));
  const recSum = await api('GET', `/api/elevator-records/summary?${tq}`, { cookie: cAdmin });
  check('record summary rows carry unit_type', recSum.status === 200 && (recSum.body.urgent || []).every((x) => x.unit_type === 'escalator' || x.unit_type === 'elevator'));
  // logbook
  const lb = await api('GET', `/api/elevators/${elEsc}/logbook?${tq}&limit=50`, { cookie: cViewer });
  check('logbook of an escalator: unit_type, RMS, interventions, faults, warranty, records', lb.status === 200 && lb.body.elevator.unit_type === 'escalator' && lb.body.sections.rms.total === 2
    && lb.body.sections.interventions.total === 1 && lb.body.sections.findings.total >= 2 && lb.body.sections.warranties.total === 1 && lb.body.sections.inspections.total === 1 && lb.body.sections.replaced_parts.total === 1, JSON.stringify(lb.body.sections && Object.fromEntries(Object.entries(lb.body.sections).map(([k, v]) => [k, v.total]))));
  check('logbook: next RMS + deadlines computed like for an elevator', lb.body.summary.next_rms && lb.body.summary.annual_inspection?.state);
  const lbLift = await api('GET', `/api/elevators/${elLift}/logbook?${tq}`, { cookie: cAdmin });
  check('logbook of an elevator says elevator and does not contain the escalator\'s history', lbLift.body.elevator.unit_type === 'elevator' && lbLift.body.sections.rms.total === 1 && lbLift.body.sections.interventions.total === 0);
  // logbook PDF
  const pdfEn = await pdfText(cViewer, `/api/elevators/${elEsc}/logbook/pdf?${tq}&lang=en`);
  check('logbook PDF (en): escalator title, label, unit id, no elevator-only rows', pdfEn.ok && /Escalator service logbook/.test(pdfEn.text) && /Unit ID/.test(pdfEn.text) && /Esk-1/.test(pdfEn.text) && !/Control group|Cabin door|Lock type/i.test(pdfEn.text) && !/Elevator service logbook/.test(pdfEn.text), pdfEn.text.slice(0, 400));
  const pdfHr = await pdfText(cViewer, `/api/elevators/${elEsc}/logbook/pdf?${tq}&lang=hr`);
  check('logbook PDF (hr): "SERVISNA KNJIŽICA ESKALATORA", "ID uređaja"', pdfHr.ok && /Servisna knji.{1,3}ica eskalatora/.test(pdfHr.text) && /ID ure.{1,3}aja/.test(pdfHr.text) && !/Servisna knji.{1,3}ica dizala/.test(pdfHr.text), pdfHr.text.slice(0, 300));
  const pdfLift = await pdfText(cViewer, `/api/elevators/${elLift}/logbook/pdf?${tq}&lang=en`);
  check('logbook PDF of an elevator is unchanged (Elevator service logbook, Elevator ID, control group)', pdfLift.ok && /Elevator service logbook/.test(pdfLift.text) && /Elevator ID/.test(pdfLift.text) && /Control group/.test(pdfLift.text));
  // QR
  r = await api('POST', '/api/elevators/qr-labels', { cookie: cAdmin, json: { elevator_id: elEsc } });
  check('QR labels: row carries unit_type escalator + a token', r.status === 200 && r.body.length === 1 && r.body[0].unit_type === 'escalator' && !!r.body[0].qr_token, JSON.stringify(r.body));
  const tok = r.body[0].qr_token;
  const qr = await api('GET', `/api/elevators/by-qr/${tok}`, { cookie: cTech });
  check('QR scan: escalator with unit_type, history (RMS + intervention) and its open faults', qr.status === 200 && qr.body.elevator.unit_type === 'escalator' && qr.body.history.length >= 3 && qr.body.open_findings.length >= 2 && qr.body.open_findings.every((f) => f.elevator_label === 'Esk-1'), JSON.stringify(qr.body).slice(0, 300));
  const qrAll = await api('POST', '/api/elevators/qr-labels', { cookie: cAdmin, json: { location_id: locA } });
  check('QR labels of a location list both kinds', qrAll.status === 200 && qrAll.body.some((x) => x.unit_type === 'escalator') && qrAll.body.some((x) => x.unit_type === 'elevator'));
  // search
  const search = await api('GET', '/api/search?q=Esk-1', { cookie: cViewer });
  check('search finds the escalator (unit_type), its warranty and records (unit_type)', search.status === 200 && search.body.elevators.some((x) => x.id === elEsc && x.unit_type === 'escalator'), JSON.stringify(search.body.elevators));
  const searchW = await api('GET', '/api/search?q=Step chain', { cookie: cViewer });
  check('search: warranty hit carries unit_type', searchW.body.warranties.some((x) => x.unit_type === 'escalator'));
  const searchR = await api('GET', '/api/search?q=Comb plate', { cookie: cViewer });
  check('search: record hit carries unit_type', searchR.body.records.some((x) => x.unit_type === 'escalator'));
  const searchSn = await api('GET', '/api/search?q=SN-E1c', { cookie: cViewer });
  check('search by the escalator serial number', searchSn.body.elevators.some((x) => x.id === elEsc));
  // calendar
  const calW = await api('GET', '/api/calendar?from=2028-10-01&to=2028-12-31', { cookie: cViewer });
  const calR = await api('GET', '/api/calendar?from=2027-09-01&to=2027-11-30', { cookie: cViewer });
  check('calendar: warranty expiry of the escalator carries unit_type', calW.status === 200 && (calW.body.warranties || []).some((w) => w.elevator_label === 'Esk-1' && w.unit_type === 'escalator'), JSON.stringify(calW.body).slice(0, 300));
  check('calendar: record expiry of the escalator carries unit_type', calR.status === 200 && (calR.body.elevator_records || []).some((x) => x.elevator_label === 'Esk-1' && x.unit_type === 'escalator'), JSON.stringify(calR.body).slice(0, 300));
  // work order
  r = await api('POST', '/api/work-orders', { cookie: cAdmin, json: { location_id: locA, elevator_ids: [elEsc], items: [{ description: 'Replace comb plate' }], due_date: '2030-01-01', general_comment: 'from fault', finding_id: fEsc.id } });
  check('work order for an escalator (from its fault) -> 201', r.status === 201, JSON.stringify(r.body));
  const woId = r.body.id;
  const wo = await api('GET', `/api/work-orders/${woId}`, { cookie: cAdmin });
  check('work order detail lists the escalator with unit_type', wo.status === 200 && (wo.body.elevators || []).some((x) => x.id === elEsc && x.unit_type === 'escalator'), JSON.stringify(wo.body.elevators));
  const lbWo = await api('GET', `/api/elevators/${elEsc}/logbook?${tq}`, { cookie: cAdmin });
  check('the work order shows in the escalator logbook', lbWo.body.sections.work_orders.total === 1);
  check('work order for an escalator of ANOTHER company is refused', (await api('POST', '/api/work-orders', { cookie: cAdminB, json: { location_id: locB, elevator_ids: [elEsc], items: [{ description: 'x' }], due_date: '2030-01-01' } })).status >= 400);
  // PDFs
  const woPdfEn = await pdfText(cAdmin, `/api/work-orders/${woId}/pdf?lang=en`);
  check('work order PDF (en): "ESCALATORS" heading + label', woPdfEn.ok && /Escalators/.test(woPdfEn.text) && /Esk-1/.test(woPdfEn.text), woPdfEn.text.slice(0, 300));
  const rmsPdf = await pdfText(cAdmin, `/api/rms/${rmsId}/pdf?lang=en`);
  check('RMS PDF (en): "Items by unit" (location has an escalator), escalator wording for its repair status', rmsPdf.ok && /Items by unit/.test(rmsPdf.text) && /Esk-1 Status: Repair required - escalator in service/.test(rmsPdf.text.replace(/\s+/g, ' ').replace(/ ?- /g, ' - ')) , rmsPdf.text.slice(0, 700));
  const rmsPdfHr = await pdfText(cAdmin, `/api/rms/${rmsId}/pdf?lang=hr`);
  check('RMS PDF (hr): "Stavke po uređajima", "eskalator u funkciji"', rmsPdfHr.ok && /Stavke po ure.{1,3}ajima/.test(rmsPdfHr.text) && /eskalator u funkciji/.test(rmsPdfHr.text), rmsPdfHr.text.slice(0, 600));
  const intPdf = await pdfText(cAdmin, `/api/interventions/${intId}/pdf?lang=en`);
  check('intervention PDF (en): "Items by unit (intervention)"', intPdf.ok && /Items by unit \(intervention\)/.test(intPdf.text) && /Items by unit \(latest RMS\)/.test(intPdf.text), intPdf.text.slice(0, 500));
  // an elevator-only location keeps the old wording
  const locElOnly = await mkLocation(A, `EscElOnly-${tag}`);
  await addUnit(cAdmin, locElOnly, { label: 'EO-1' });
  const rEo = await api('POST', '/api/rms-visits', { cookie: cAdmin, json: { location_id: locElOnly, visit_date: `${TODAY} 10:00:00`, rms_month: '2026-12-01', items: [{ elevator_label: 'EO-1', status: 'O.K.' }] } });
  const eoPdf = await pdfText(cAdmin, `/api/rms/${rEo.body.id}/pdf?lang=en`);
  check('RMS PDF of an elevator-only location keeps "Items by elevator"', eoPdf.ok && /Items by elevator/.test(eoPdf.text) && !/Items by unit/.test(eoPdf.text));
  // public share page
  const share = await api('POST', `/api/locations/${locA}/share-link`, { cookie: cAdmin, json: {} });
  const pub = await api('GET', `/api/public/share/${share.body.token}`);
  const pubEsc = (pub.body.elevators || []).find((x) => x.label === 'Esk-1');
  check('public share page: escalator with unit_type, last RMS + open faults, no ids', pub.status === 200 && pubEsc?.unit_type === 'escalator' && pubEsc.last_rms_date === TODAY && pubEsc.open_faults >= 2
    && !/"elevator_id"|"id"/.test(JSON.stringify(pub.body)), JSON.stringify(pubEsc));
  // company export keeps the type
  const exp = await q('SELECT unit_type FROM elevators WHERE company_id = ? AND id = ?', [A, elEsc]);
  check('the row used by the company export (SELECT *) has unit_type', exp[0].unit_type === 'escalator');

  // import
  console.log('\n[5b. import: optional Type column]');
  const csv = (rows) => Buffer.from(rows.join('\n'), 'utf8');
  const upload = (url, buffer, fields = {}) => {
    const f = new FormData();
    f.append('file', new Blob([buffer], { type: 'text/csv' }), 'import.csv');
    for (const [k, v] of Object.entries(fields)) f.append(k, String(v));
    return api('POST', url, { cookie: cAdmin, form: f });
  };
  const importCsv = csv([
    'Name;Address;Elevator;Type;Serial number;Control type',
    `ImpEsc-${tag};Imp street 1;E-1;eskalator;SN-I1;MLC`,
    `ImpEsc-${tag};Imp street 1;L-1;dizalo;SN-I2;MLC`,
    `ImpEsc-${tag};Imp street 1;E-2;Escalator;;`,
    `ImpEsc-${tag};Imp street 1;L-2;;;`,
    `ImpBad-${tag};Imp street 2;B-1;moving walkway;;`
  ]);
  const prev = await upload('/api/import/locations/preview', importCsv);
  const prevRows = prev.body?.rows || [];
  check('import preview: type recognised per row (eskalator/dizalo/Escalator/empty)', prev.status === 200 && prevRows.filter((x) => x.unit_type === 'escalator').length === 2 && prevRows.filter((x) => x.unit_type === 'elevator').length >= 2, JSON.stringify(prev.body).slice(0, 400));
  check('import preview: unknown type -> row error invalid_unit_type', prevRows.some((x) => x.status === 'error' && x.messages.some((m) => m.code === 'invalid_unit_type')));
  const apply = await upload('/api/import/locations/apply', importCsv, { client_request_id: crypto.randomUUID() });
  check('import apply: creates the valid rows (the bad row is skipped)', apply.status === 201 && apply.body.elevators_created === 4, JSON.stringify(apply.body));
  const impLoc = (await one('SELECT id FROM locations WHERE company_id = ? AND name = ?', [A, `ImpEsc-${tag}`])).id;
  const impUnits = await q('SELECT label, unit_type, control_group_type FROM elevators WHERE company_id = ? AND location_id = ? ORDER BY label', [A, impLoc]);
  check('imported units have the right types; escalators ignore the control type', impUnits.length === 4 && impUnits.find((x) => x.label === 'E-1').unit_type === 'escalator' && impUnits.find((x) => x.label === 'E-1').control_group_type === null
    && impUnits.find((x) => x.label === 'E-2').unit_type === 'escalator' && impUnits.find((x) => x.label === 'L-1').unit_type === 'elevator' && impUnits.find((x) => x.label === 'L-1').control_group_type === 'MLC' && impUnits.find((x) => x.label === 'L-2').unit_type === 'elevator', JSON.stringify(impUnits));
  const tpl = await api('GET', '/api/import/template.csv?lang=en', { cookie: cAdmin, raw: true });
  check('import template has the optional Type column (en)', tpl.status === 200 && /;Type\r?\n/.test(tpl.buffer.toString('utf8').split('\n')[0] + '\n'), tpl.buffer.toString('utf8').split('\n')[0]);

  // ============================================================ 6. without the migration
  console.log('\n[6. migration not applied: everything is an elevator, escalators are refused]');
  await q('ALTER TABLE elevators DROP INDEX idx_elevators_company_unit_type');
  await q('ALTER TABLE elevators DROP COLUMN unit_type');
  resetUnitTypeCache();
  resetElevatorLinkCache();
  list = await listUnits(cAdmin, locA);
  check('list works; every row is reported as an elevator', list.status === 200 && list.body.length >= 3 && list.body.every((x) => x.unit_type === 'elevator'));
  check('?unit_type=escalator -> empty list, ?unit_type=elevator -> everything', (await listUnits(cAdmin, locA, '?unit_type=escalator')).body.length === 0 && (await listUnits(cAdmin, locA, '?unit_type=elevator')).body.length === list.body.length);
  r = await addUnit(cAdmin, locA, { label: 'Esk-NoMig', unit_type: 'escalator' });
  check('creating an escalator -> 503 unit_type_unavailable, nothing created', r.status === 503 && r.body?.code === 'unit_type_unavailable' && !(await idByLabel(A, locA, 'Esk-NoMig')), JSON.stringify(r.body));
  r = await addUnit(cAdmin, locA, { label: 'Lift-NoMig' });
  check('creating an elevator still works (201)', r.status === 201 && r.body.unit_type === 'elevator');
  r = await addUnit(cAdmin, locA, { label: 'Lift-Bad', unit_type: 'lift' });
  check('invalid type is still 400', r.status === 400 && r.body?.code === 'invalid_unit_type');
  check('update works (same type accepted, other type refused)', (await putUnit(cAdmin, elLift, { serial_number: 'SN-NM', unit_type: 'elevator' })).status === 200 && (await putUnit(cAdmin, elLift, { unit_type: 'escalator' })).body?.code === 'unit_type_immutable');
  const lbNo = await api('GET', `/api/elevators/${elLift}/logbook?${tq}`, { cookie: cAdmin });
  check('logbook works, unit_type elevator', lbNo.status === 200 && lbNo.body.elevator.unit_type === 'elevator');
  const lbEscNo = await api('GET', `/api/elevators/${elEsc}/logbook?${tq}`, { cookie: cAdmin });
  check('an existing "escalator" row is just an elevator without the column (no 500)', lbEscNo.status === 200 && lbEscNo.body.elevator.unit_type === 'elevator');
  const pdfNo = await pdfText(cViewer, `/api/elevators/${elLift}/logbook/pdf?${tq}&lang=en`);
  check('logbook PDF works', pdfNo.ok && /Elevator service logbook/.test(pdfNo.text));
  check('QR labels, scan, search, calendar, warranties, records, findings, share, work order PDF all answer 200', (await api('POST', '/api/elevators/qr-labels', { cookie: cAdmin, json: { elevator_id: elLift } })).body[0].unit_type === 'elevator'
    && (await api('GET', `/api/elevators/by-qr/${tok}`, { cookie: cAdmin })).body.elevator.unit_type === 'elevator'
    && (await api('GET', '/api/search?q=Lift', { cookie: cAdmin })).status === 200
    && (await api('GET', '/api/calendar?from=2026-12-01&to=2027-01-31', { cookie: cAdmin })).status === 200
    && (await api('GET', `/api/warranties?${tq}`, { cookie: cAdmin })).status === 200
    && (await api('GET', `/api/elevator-records?${tq}`, { cookie: cAdmin })).status === 200
    && (await api('GET', `/api/findings?location_id=${locA}&state=all`, { cookie: cAdmin })).status === 200
    && (await api('GET', `/api/public/share/${share.body.token}`)).status === 200
    && (await api('GET', '/api/locations/all-elevators', { cookie: cAdmin })).status === 200
    && (await pdfText(cAdmin, `/api/work-orders/${woId}/pdf?lang=en`)).ok
    && (await pdfText(cAdmin, `/api/rms/${rmsId}/pdf?lang=en`)).ok
    && (await pdfText(cAdmin, `/api/interventions/${intId}/pdf?lang=en`)).ok);
  const rNo = await api('POST', '/api/rms-visits', { cookie: cAdmin, json: { location_id: locA, visit_date: '2026-09-05 10:00:00', rms_month: '2026-09-01', items: [{ elevator_label: 'Lift-1', status: 'O.K.' }] } });
  check('RMS write works without the column', rNo.status === 201);
  const impNo = await upload('/api/import/locations/apply', csv(['Name;Address;Elevator;Type', `ImpNo-${tag};Street 9;E-9;escalator`]), { client_request_id: crypto.randomUUID() });
  check('import with an escalator row -> 503 unit_type_unavailable, nothing written', impNo.status === 503 && impNo.body?.code === 'unit_type_unavailable' && await count('SELECT COUNT(*) c FROM locations WHERE company_id = ? AND name = ?', [A, `ImpNo-${tag}`]) === 0, JSON.stringify(impNo.body));
  const impNoEl = await upload('/api/import/locations/apply', csv(['Name;Address;Elevator;Type', `ImpNo2-${tag};Street 9;L-9;dizalo`]), { client_request_id: crypto.randomUUID() });
  check('import with elevator rows only still works', impNoEl.status === 201 && impNoEl.body.elevators_created === 1, JSON.stringify(impNoEl.body));
  applyMigration();
  resetUnitTypeCache();
  check('after re-applying the migration the old rows are elevators again (data lost in this test only)', (await one('SELECT unit_type FROM elevators WHERE id = ?', [elEsc])).unit_type === 'elevator');
  r = await addUnit(cAdmin, locA, { label: 'Esk-After', unit_type: 'escalator' });
  check('escalators work again after the migration (cache refreshed)', r.status === 201 && r.body.unit_type === 'escalator' && (await one('SELECT unit_type FROM elevators WHERE company_id = ? AND label = ?', [A, 'Esk-After'])).unit_type === 'escalator');

  void legacyElB;
  console.log(`\n${passed} passed, ${failed} failed`);
}

main()
  .catch((e) => { console.error(e); failed++; })
  .finally(async () => {
    try { await db.end?.(); } catch { /* ignore */ }
    process.exit(failed ? 1 : 0);
  });
