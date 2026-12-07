#!/usr/bin/env node
/*
 * Elevator-ID history test against a THROWAWAY MySQL/MariaDB (same setup/refusal rules as elevator-logbook-test.js: database "tt" / "*_test"
 * on localhost, FRESH database, all migrations applied incl. 20261205_history_elevator_id.sql). Replaces elevator-rename-guard-test.js.
 *
 *   TENANT_TEST_DB_HOST=127.0.0.1 TENANT_TEST_DB_PORT=3701 TENANT_TEST_DB_USER=root TENANT_TEST_DB_NAME=tt \
 *   node backend/scripts/elevator-id-history-test.js
 *
 * History (RMS items, intervention items, findings) is linked to an elevator by its stable id; the label is only a snapshot. Proves:
 *  1. migration backfill: unique match -> id, no match / other location / ambiguous (duplicate labels) -> NULL, case-insensitive, other company's
 *     elevator never used, signed-report findings left alone, NO other column changes, re-run is idempotent, columns + indexes exist
 *  2. writers: label-only (offline queue / old clients) and id-sent requests store the id, snapshot kept, wrong location / other company's id ->
 *     404 elevator_not_found and nothing written, malformed id 400, unknown label -> NULL, findings get the id, offline replay (same
 *     client_request_id) is idempotent, also when the elevator was renamed in between
 *  3. renaming is allowed again (no elevator_label_locked, no has_history) and afterwards the logbook (RMS, next RMS, last visit, interventions,
 *     findings), location lists, prefill, QR lookup, public share page and PDFs still show the whole history under the NEW label
 *  4. legacy rows (elevator_id NULL) are still found by label, never counted twice, never found under an old label of an id'd row
 *  5. tenant isolation in both directions; duplicate label 409; label_required; roles
 *  6. migration missing (columns dropped): everything keeps working by label; re-applying the migration restores id linking
 */
'use strict';

const os = require('os');
const path = require('path');
const crypto = require('crypto');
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
const PORT = Number(process.env.TENANT_TEST_PORT || 3662);
Object.assign(process.env, {
  DB_HOST: cfg.host, DB_PORT: cfg.port, DB_USER: cfg.user, DB_PASSWORD: cfg.password, DB_NAME: cfg.name,
  SESSION_SECRET: 'id-history-test-secret', PORT: String(PORT), NODE_ENV: 'test', EMAIL_WORKER_ENABLED: 'false',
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
async function api(method, url, { cookie, json, form } = {}) {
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
const MIGRATION = fs.readFileSync(path.join(BACKEND, 'migrations', '20261205_history_elevator_id.sql'), 'utf8');
const applyMigration = () => execFileSync('mariadb', ['--no-defaults', `-h${cfg.host}`, `-P${cfg.port}`, `-u${cfg.user}`, cfg.name], { input: MIGRATION, stdio: ['pipe', 'pipe', 'inherit'] }).toString();

async function main() {
  const tag = Date.now().toString(36);
  const pw = 'Test-pass-123';
  const hash = await bcrypt.hash(pw, 4);
  const q = async (sql, params = []) => (await db.query(sql, params))[0];
  const one = async (sql, params = []) => (await q(sql, params))[0];
  const count = async (sql, params = []) => Number((await one(sql, params)).c);

  const mkCompany = async (name) => (await q('INSERT INTO companies (name) VALUES (?)', [`${name} ${tag}`])).insertId;
  const A = await mkCompany('Id A');
  const B = await mkCompany('Id B');
  const mkUser = async (label, companyId, role) => {
    const email = `${label}-${tag}@idh.test`;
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
  const mkElevator = async (companyId, locationId, label, serial = null) => (await q('INSERT INTO elevators (location_id, label, serial_number, company_id) VALUES (?, ?, ?, ?)', [locationId, label, serial, companyId])).insertId;
  const locA = await mkLocation(A, `IdLocA-${tag}`);
  const locA2 = await mkLocation(A, `IdLocA2-${tag}`);
  const locB = await mkLocation(B, `IdLocB-${tag}`);
  const locNameA = `IdLocA-${tag}`;

  // ============================================================ 1. migration backfill (legacy state = columns removed)
  console.log('\n[1. migration: backfill of legacy rows]');
  const dropColumns = async () => {
    for (const [table, index] of [['rms_visit_items', 'idx_rms_visit_items_company_elevator'], ['intervention_items', 'idx_intervention_items_company_elevator']]) {
      await q(`ALTER TABLE ${table} DROP INDEX ${index}`).catch(() => {});
      await q(`ALTER TABLE ${table} DROP COLUMN elevator_id`).catch(() => {});
    }
  };
  await dropColumns();
  check('legacy state: rms_visit_items / intervention_items have no elevator_id', await count(
    "SELECT COUNT(*) c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'elevator_id' AND TABLE_NAME IN ('rms_visit_items', 'intervention_items')") === 0);

  const elU = await mkElevator(A, locA, 'U-1');            // unique match
  const elCase = await mkElevator(A, locA, 'Case-1');      // matched case-insensitively
  const elOnlyA2 = await mkElevator(A, locA2, 'ONLY-A2');  // exists only in the OTHER location
  const elBU = await mkElevator(B, locB, 'U-1');           // other company, same label
  const elFindOk = await mkElevator(A, locA, 'F-1');
  const elSigned = await mkElevator(A, locA, 'S-1');
  const mkRmsLegacy = async (companyId, locationId, date, label) => {
    const v = await q('INSERT INTO rms_visits (location_id, user_id, visit_date, company_id, notes_general) VALUES (?, ?, ?, ?, ?)', [locationId, adminA.id, date, companyId, 'general']);
    const it = await q('INSERT INTO rms_visit_items (visit_id, elevator_label, status, comment, company_id) VALUES (?, ?, ?, ?, ?)', [v.insertId, label, 'O.K.', 'c', companyId]);
    return { visit: v.insertId, item: it.insertId };
  };
  const mkIntLegacy = async (companyId, locationId, label) => {
    const i = await q('INSERT INTO interventions (date, technician, description, location_id, company_id, status) VALUES (?, ?, ?, ?, ?, ?)', ['2026-11-20 09:00:00', 'Ivo', 'desc', locationId, companyId, 'O.K.']);
    const it = await q('INSERT INTO intervention_items (intervention_id, elevator_label, status, comment, company_id) VALUES (?, ?, ?, ?, ?)', [i.insertId, label, 'O.K.', 'c', companyId]);
    return { intervention: i.insertId, item: it.insertId };
  };
  const mkFindingRaw = async (companyId, locationId, elevatorId, label, source = 'manual', sourceId = null) => (await q(
    `INSERT INTO findings (company_id, location_id, location_name, elevator_id, elevator_label, source_type, source_id, description, category, severity)
     VALUES (?, ?, 'loc', ?, ?, ?, ?, 'fault', 'doors', 'recommendation')`, [companyId, locationId, elevatorId, label, source, sourceId])).insertId;

  const rU = await mkRmsLegacy(A, locA, '2026-10-10 10:00:00', 'U-1');
  const rCase = await mkRmsLegacy(A, locA, '2026-10-11 10:00:00', 'case-1');
  const rGone = await mkRmsLegacy(A, locA, '2026-10-12 10:00:00', 'GONE-1');        // no such elevator
  const rOtherLoc = await mkRmsLegacy(A, locA, '2026-10-13 10:00:00', 'ONLY-A2');   // elevator exists only in locA2
  const rB = await mkRmsLegacy(B, locB, '2026-10-14 10:00:00', 'U-1');              // company B's own
  const iU = await mkIntLegacy(A, locA, 'U-1');
  const iGone = await mkIntLegacy(A, locA, 'GONE-1');
  const iB = await mkIntLegacy(B, locB, 'U-1');
  const fMatch = await mkFindingRaw(A, locA, null, 'F-1');                          // NULL id, label matches -> filled
  const fKeep = await mkFindingRaw(A, locA, elU, 'U-1');                            // already has an id -> untouched
  const fGone = await mkFindingRaw(A, locA, null, 'GONE-1');                        // no match -> NULL
  const sigInt = await mkIntLegacy(A, locA, 'S-1');
  const fSigned = await mkFindingRaw(A, locA, null, 'S-1', 'intervention', sigInt.intervention); // part of a signed report -> left alone
  await q("INSERT INTO report_snapshots (company_id, report_type, report_id, snapshot_no, document_number, file_path, pdf_sha256, document_hash) VALUES (?, 'intervention', ?, 1, 'INT-T', 'x.pdf', ?, ?)",
    [A, sigInt.intervention, 'a'.repeat(64), 'b'.repeat(64)]);
  // ambiguous: duplicate labels in one location (only possible where uniq_elevators_location_label is missing: some databases lack it -> remove it for this check only)
  const hadUnique = await count("SELECT COUNT(*) c FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'elevators' AND INDEX_NAME = 'uniq_elevators_location_label'") > 0;
  if (hadUnique) await q('ALTER TABLE elevators DROP INDEX uniq_elevators_location_label');
  const dupA = await mkElevator(A, locA, 'DUP-1');
  const dupB = await mkElevator(A, locA, 'DUP-1');
  const rDup = await mkRmsLegacy(A, locA, '2026-10-15 10:00:00', 'DUP-1');
  const fDup = await mkFindingRaw(A, locA, null, 'DUP-1');

  const otherColumns = async () => JSON.stringify({
    rms: await q('SELECT id, visit_id, elevator_label, status, comment, company_id, created_at FROM rms_visit_items ORDER BY id'),
    int: await q('SELECT id, intervention_id, elevator_label, status, comment, company_id, created_at FROM intervention_items ORDER BY id'),
    fnd: await q('SELECT id, company_id, location_id, location_name, elevator_label, source_type, source_id, description, category, severity, needs_part, part_note, created_by_user_id, created_at, client_request_id FROM findings ORDER BY id')
  });
  const before = await otherColumns();
  const out1 = applyMigration();
  const idOf = async (table, id) => (await one(`SELECT elevator_id e FROM ${table} WHERE id = ?`, [id])).e;
  check('columns and indexes exist after the migration', await count(
    "SELECT COUNT(*) c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'elevator_id' AND TABLE_NAME IN ('rms_visit_items', 'intervention_items')") === 2
    && await count("SELECT COUNT(*) c FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND INDEX_NAME IN ('idx_rms_visit_items_company_elevator', 'idx_intervention_items_company_elevator')") === 4);
  check('RMS item with exactly one matching elevator gets its id', await idOf('rms_visit_items', rU.item) === elU);
  check('matching is case-insensitive (item "case-1" -> elevator "Case-1")', await idOf('rms_visit_items', rCase.item) === elCase);
  check('RMS item without a matching elevator stays NULL', await idOf('rms_visit_items', rGone.item) === null);
  check('RMS item whose label exists only in ANOTHER location stays NULL', await idOf('rms_visit_items', rOtherLoc.item) === null);
  check('company B item gets B\'s elevator (never A\'s)', await idOf('rms_visit_items', rB.item) === elBU);
  check('intervention items: unique match -> id, no match -> NULL, company B -> B\'s elevator',
    await idOf('intervention_items', iU.item) === elU && await idOf('intervention_items', iGone.item) === null && await idOf('intervention_items', iB.item) === elBU);
  check('ambiguous label (two elevators in the location) stays NULL (RMS item and finding)', await idOf('rms_visit_items', rDup.item) === null && await idOf('findings', fDup) === null);
  check('findings: NULL id with a unique label match is filled, an existing id is untouched, no match stays NULL',
    await idOf('findings', fMatch) === elFindOk && await idOf('findings', fKeep) === elU && await idOf('findings', fGone) === null);
  check('finding of an already SIGNED report is left alone (its id is part of the signed hash)', await idOf('findings', fSigned) === null);
  check('NO other column of the history tables changed', await otherColumns() === before);
  check('duplicate check in the output reports the ambiguous group', /ambiguous_elevator_label_groups\s*\n\s*1/.test(out1), out1.slice(0, 300));
  check('verification SELECT reports the NULL counts per table', /rms_visit_items\s+\d+\s+\d+/.test(out1) && /findings\s+\d+\s+\d+/.test(out1), out1.slice(-300));
  const out2 = applyMigration();
  check('re-run is idempotent (no error, nothing changes)', await otherColumns() === before && await idOf('rms_visit_items', rU.item) === elU && await idOf('rms_visit_items', rDup.item) === null && /already exists/.test(out2));
  await q('DELETE FROM elevators WHERE id IN (?, ?)', [dupA, dupB]);
  if (hadUnique) await q('ALTER TABLE elevators ADD UNIQUE KEY uniq_elevators_location_label (location_id, label)');
  void elOnlyA2; void elSigned;

  // ============================================================ app running
  const { resetElevatorLinkCache } = require(path.join(BACKEND, 'utils', 'elevatorLink'));
  require(path.join(BACKEND, 'index.js'));
  await new Promise((rs) => setTimeout(rs, 1500));
  const cAdmin = await login(adminA.email, pw);
  const cTech = await login(techA.email, pw);
  const cViewer = await login(viewerA.email, pw);
  const cAdminB = await login(adminB.email, pw);
  const uuid = () => crypto.randomUUID();
  const TODAY = '2026-12-07';
  const month = '2026-12';
  const put = (cookie, id, body) => api('PUT', `/api/elevators/${id}`, { cookie, json: body });
  const logbook = (cookie, id) => api('GET', `/api/elevators/${id}/logbook?today=${TODAY}&limit=50`, { cookie });
  const postRms = (cookie, location_id, items, extra = {}) => api('POST', '/api/rms-visits', {
    cookie, json: { location_id, visit_date: `${TODAY} 10:00:00`, rms_month: `${month}-01`, items, ...extra }
  });
  const postInt = (cookie, items, { location = locNameA, requestId, findings } = {}) => {
    const form = new FormData();
    form.append('technician', techA.full_name);
    form.append('location', location);
    form.append('date', TODAY);
    form.append('notes', 'note');
    form.append('status', 'O.K.');
    form.append('elevator_items', JSON.stringify(items));
    if (findings) form.append('findings', JSON.stringify(findings));
    if (requestId) form.append('client_request_id', requestId);
    return api('POST', '/api/interventions', { cookie, form });
  };
  const itemRow = (table, fk, id, label) => one(`SELECT * FROM ${table} WHERE ${fk} = ? AND elevator_label = ?`, [id, label]);

  // ============================================================ 2. writers
  console.log('\n[2. writers: RMS]');
  const elR = await mkElevator(A, locA, 'R-1', 'SN-R');     // renamed later
  const elR2 = await mkElevator(A, locA, 'R-2');
  const elB = await mkElevator(B, locB, 'B-1');
  let r = await postRms(cAdmin, locA, [{ elevator_label: 'R-1', status: 'O.K.', comment: 'label only' }]);
  check('label-only RMS request (offline queue / old client) -> 201', r.status === 201, JSON.stringify(r.body));
  const v1 = r.body.id;
  let row = await itemRow('rms_visit_items', 'visit_id', v1, 'R-1');
  check('server resolved the id by company + location + label, snapshot kept', row?.elevator_id === elR && row.elevator_label === 'R-1');

  r = await postRms(cAdmin, locA, [{ elevator_id: elR2, elevator_label: 'R-2', status: 'O.K.' }], { visit_date: '2026-11-05 10:00:00', rms_month: '2026-11-01' });
  row = await itemRow('rms_visit_items', 'visit_id', r.body.id, 'R-2');
  check('id-sent RMS request -> id stored, snapshot kept', r.status === 201 && row?.elevator_id === elR2);

  const visitsBefore = await count('SELECT COUNT(*) c FROM rms_visits WHERE company_id = ?', [A]);
  r = await postRms(cAdmin, locA2, [{ elevator_id: elR, elevator_label: 'R-1', status: 'O.K.' }]);
  check('elevator of ANOTHER location of the company -> 404 elevator_not_found', r.status === 404 && r.body?.code === 'elevator_not_found', JSON.stringify(r.body));
  r = await postRms(cAdmin, locA, [{ elevator_id: elB, elevator_label: 'B-1', status: 'O.K.' }]);
  check('elevator of ANOTHER company -> 404 elevator_not_found', r.status === 404 && r.body?.code === 'elevator_not_found');
  r = await postRms(cAdmin, locA, [{ elevator_id: 'abc', elevator_label: 'R-1', status: 'O.K.' }]);
  check('malformed elevator_id -> 400 invalid_request', r.status === 400 && r.body?.code === 'invalid_request');
  r = await postRms(cAdmin, locA, [{ elevator_id: 99999999, elevator_label: 'R-1', status: 'O.K.' }]);
  check('unknown elevator_id -> 404', r.status === 404);
  check('nothing was written by the rejected requests', await count('SELECT COUNT(*) c FROM rms_visits WHERE company_id = ?', [A]) === visitsBefore);
  r = await postRms(cAdmin, locA, [{ elevator_label: 'NO-SUCH', status: 'O.K.' }], { visit_date: '2026-09-05 10:00:00', rms_month: '2026-09-01' });
  row = await itemRow('rms_visit_items', 'visit_id', r.body.id, 'NO-SUCH');
  check('unknown label (deleted elevator) -> stored with elevator_id NULL, request still succeeds', r.status === 201 && row?.elevator_id === null);

  console.log('\n[2b. writers: RMS with findings + offline replay idempotency]');
  const rid = uuid();
  const payload = {
    items: [{ elevator_label: 'R-2', status: 'Potreban popravak - Dizalo u funkciji', comment: 'door' }],
    findings: [{ elevator_label: 'R-2', description: 'Door roller worn', category: 'doors', needs_part: false }],
    client_request_id: rid, visit_date: '2026-10-05 10:00:00', rms_month: '2026-10-01'
  };
  r = await api('POST', '/api/rms-visits', { cookie: cAdmin, json: { location_id: locA, ...payload } });
  check('RMS with a finding -> 201', r.status === 201, JSON.stringify(r.body));
  const visitRid = r.body.id;
  const fRow = await one('SELECT * FROM findings WHERE company_id = ? AND source_type = ? AND elevator_label = ? ORDER BY id DESC LIMIT 1', [A, 'rms_visit_item', 'R-2']);
  check('the finding got the elevator id', fRow?.elevator_id === elR2, JSON.stringify(fRow));
  await put(cAdmin, elR2, { label: 'R-2 renamed' });   // renamed while the request sits in the offline queue
  r = await api('POST', '/api/rms-visits', { cookie: cAdmin, json: { location_id: locA, ...payload } });
  check('replay with the same client_request_id (after a rename) -> 200 duplicate of the same visit', r.status === 200 && r.body?.duplicate === true && r.body.id === visitRid, JSON.stringify(r.body));
  check('replay wrote no second visit / item / finding', await count('SELECT COUNT(*) c FROM rms_visits WHERE company_id = ? AND client_request_id = ?', [A, rid]) === 1
    && await count('SELECT COUNT(*) c FROM rms_visit_items WHERE visit_id = ?', [visitRid]) === 1
    && await count("SELECT COUNT(*) c FROM findings WHERE company_id = ? AND source_type = 'rms_visit_item' AND elevator_label = 'R-2'", [A]) === 1);
  // a NEW label-only request that still carries the old label (queued before the rename, never sent): no elevator has that label -> NULL
  r = await postRms(cAdmin, locA, [{ elevator_label: 'R-2', status: 'O.K.' }], { visit_date: '2026-08-05 10:00:00', rms_month: '2026-08-01', client_request_id: uuid() });
  row = await itemRow('rms_visit_items', 'visit_id', r.body.id, 'R-2');
  check('label-only request with a label that no longer exists -> NULL id (client sending the id avoids this)', r.status === 201 && row?.elevator_id === null);
  r = await postRms(cAdmin, locA, [{ elevator_id: elR2, elevator_label: 'R-2', status: 'O.K.' }], { visit_date: '2026-07-05 10:00:00', rms_month: '2026-07-01', client_request_id: uuid() });
  row = await itemRow('rms_visit_items', 'visit_id', r.body.id, 'R-2');
  check('id-sent request queued under the OLD label -> id stored, old label kept as snapshot', r.status === 201 && row?.elevator_id === elR2);
  await put(cAdmin, elR2, { label: 'R-2' });  // back (that old-label NULL row only matches again by label, see section 4)

  console.log('\n[2c. writers: interventions]');
  r = await postInt(cAdmin, [{ elevator_label: 'R-1', status: 'O.K.', comment: 'i1' }]);
  check('label-only intervention -> 200', r.status === 200, JSON.stringify(r.body));
  const int1 = r.body.id;
  row = await itemRow('intervention_items', 'intervention_id', int1, 'R-1');
  check('intervention item stores the resolved id + snapshot', row?.elevator_id === elR && row.elevator_label === 'R-1');
  r = await postInt(cAdmin, [{ elevator_id: elR2, elevator_label: 'R-2', status: 'O.K.', comment: 'i2' }]);
  row = await itemRow('intervention_items', 'intervention_id', r.body.id, 'R-2');
  check('id-sent intervention item -> id stored', r.status === 200 && row?.elevator_id === elR2);
  const intsBefore = await count('SELECT COUNT(*) c FROM interventions WHERE company_id = ?', [A]);
  r = await postInt(cAdmin, [{ elevator_id: elB, elevator_label: 'B-1', status: 'O.K.' }]);
  check('another company\'s elevator id -> 404 elevator_not_found', r.status === 404 && r.body?.code === 'elevator_not_found', JSON.stringify(r.body));
  r = await postInt(cAdmin, [{ elevator_id: elOnlyA2, elevator_label: 'ONLY-A2', status: 'O.K.' }]);
  check('an elevator of another location of the company -> 404', r.status === 404);
  check('nothing was written by the rejected interventions', await count('SELECT COUNT(*) c FROM interventions WHERE company_id = ?', [A]) === intsBefore);
  const irid = uuid();
  r = await postInt(cAdmin, [{ elevator_label: 'R-1', status: 'O.K.', comment: 'queued' }], { requestId: irid });
  const intQ = r.body.id;
  r = await postInt(cAdmin, [{ elevator_label: 'R-1', status: 'O.K.', comment: 'queued' }], { requestId: irid });
  check('intervention replay (same client_request_id) -> duplicate, one row', r.body?.duplicate === true && r.body.id === intQ
    && await count('SELECT COUNT(*) c FROM interventions WHERE company_id = ? AND client_request_id = ?', [A, irid]) === 1
    && await count('SELECT COUNT(*) c FROM intervention_items WHERE intervention_id = ?', [intQ]) === 1);
  r = await postInt(cAdmin, [{ elevator_label: 'R-1', status: 'Potreban popravak - Dizalo u funkciji', comment: 'f' }],
    { findings: [{ elevator_label: 'R-1', description: 'Noise in shaft', category: 'other', needs_part: false }] });
  const fInt = await one("SELECT * FROM findings WHERE company_id = ? AND source_type = 'intervention' AND source_id = ?", [A, r.body.id]);
  check('finding created from an intervention gets the elevator id', r.status === 200 && fInt?.elevator_id === elR);

  console.log('\n[2d. writers: manual findings]');
  r = await api('POST', '/api/findings', { cookie: cAdmin, json: { location_id: locA, elevator_label: 'R-1', description: 'Manual by label', category: 'other', severity: 'in_service' } });
  const fm1 = await one('SELECT * FROM findings WHERE id = ?', [r.body.id]);
  check('manual finding by label -> id resolved', r.status === 201 && fm1?.elevator_id === elR);
  r = await api('POST', '/api/findings', { cookie: cAdmin, json: { location_id: locA, elevator_id: elR, description: 'Manual by id', category: 'other', severity: 'in_service' } });
  const fm2 = await one('SELECT * FROM findings WHERE id = ?', [r.body.id]);
  check('manual finding by id -> id + current label stored', r.status === 201 && fm2?.elevator_id === elR && fm2.elevator_label === 'R-1');
  r = await api('POST', '/api/findings', { cookie: cAdmin, json: { location_id: locA, elevator_id: elB, description: 'x', category: 'other', severity: 'in_service' } });
  check('manual finding with another company\'s elevator -> 404', r.status === 404 && r.body?.code === 'elevator_not_found');

  // ============================================================ 3. rename keeps the whole history
  console.log('\n[3. rename: the whole history follows the elevator]');
  const lb0 = await logbook(cAdmin, elR);
  const sum0 = { rms: lb0.body.sections.rms.total, int: lb0.body.sections.interventions.total, fnd: lb0.body.sections.findings.total, next: lb0.body.summary.next_rms, last: lb0.body.summary.next_rms.last_visit_date };
  check('before the rename: RMS 1, interventions 3, findings 3, no RMS due this month', sum0.rms === 1 && sum0.int === 3 && sum0.fnd === 3 && sum0.next.state !== 'overdue' && sum0.next.last_month === month, JSON.stringify(sum0));
  r = await put(cAdmin, elR, { label: 'Dizalo 1', serial_number: 'SN-R2' });
  check('rename of an elevator WITH history -> 200 (no elevator_label_locked)', r.status === 200, JSON.stringify(r.body));
  check('stored label is new, snapshots in the history rows are unchanged', (await one('SELECT label FROM elevators WHERE id = ?', [elR])).label === 'Dizalo 1'
    && (await itemRow('rms_visit_items', 'visit_id', v1, 'R-1'))?.elevator_id === elR);
  const lb1 = await logbook(cAdmin, elR);
  check('logbook: header shows the new label and the stable id', lb1.body.elevator.label === 'Dizalo 1' && lb1.body.elevator.id === elR);
  check('logbook after rename: same RMS / intervention / finding totals', lb1.body.sections.rms.total === sum0.rms && lb1.body.sections.interventions.total === sum0.int && lb1.body.sections.findings.total === sum0.fnd,
    JSON.stringify(lb1.body.sections.rms.total));
  check('logbook after rename: next RMS (months done, last visit) unchanged', JSON.stringify(lb1.body.summary.next_rms) === JSON.stringify(sum0.next));
  check('logbook after rename: open findings still counted', lb1.body.summary.open_findings === 3);
  check('findings in the logbook show the CURRENT label', lb1.body.sections.findings.items.every((f) => f.elevator_label === 'Dizalo 1'));
  const list = await api('GET', `/api/locations/${locA}/elevators`, { cookie: cAdmin });
  check('location elevator list has no has_history any more', list.status === 200 && list.body.every((e) => !('has_history' in e)));
  let act = await api('GET', '/api/locations/with-last-activity', { cookie: cAdmin });
  const statuses = (act.body.find((l) => l.id === locA)?.elevator_statuses || []).map((s) => s.elevator_label);
  check('location activity statuses use the new label (no stale "R-1")', statuses.includes('Dizalo 1') && !statuses.includes('R-1'), JSON.stringify(statuses));
  const latest = await api('GET', `/api/locations/${locA}/rms-visits/latest`, { cookie: cAdmin });
  check('latest RMS items: current label for the id-linked item (snapshot kept separately)', latest.status === 200 && (latest.body.items || []).some((i) => i.elevator_label === 'Dizalo 1' && i.elevator_label_snapshot === 'R-1'), JSON.stringify(latest.body).slice(0, 300));
  const rmsList = await api('GET', `/api/rms-visits/location/${locA}`, { cookie: cAdmin });
  const detail = await api('GET', `/api/rms-visits/${v1}`, { cookie: cAdmin });
  check('RMS list / detail show the current label', (rmsList.body || []).flatMap((v) => v.items).some((i) => i.id === row.id || i.elevator_label === 'Dizalo 1') && detail.body.items[0].elevator_label === 'Dizalo 1' && detail.body.items[0].elevator_label_snapshot === 'R-1');
  const intDetail = await api('GET', `/api/interventions/${int1}`, { cookie: cAdmin });
  const intByLoc = await api('GET', `/api/interventions/by-location/${locA}`, { cookie: cAdmin });
  check('intervention detail / by-location show the current label', intDetail.body.items[0].elevator_label === 'Dizalo 1' && (intByLoc.body || []).find((i) => i.id === int1)?.items[0].elevator_label === 'Dizalo 1');
  const prefill = await api('GET', `/api/interventions/prefill/elevator?location_id=${locA}&elevator_label=${encodeURIComponent('Dizalo 1')}`, { cookie: cAdmin });
  check('"prefill from last intervention" finds the elevator by its NEW label', prefill.body?.found === true && prefill.body.items.some((i) => i.elevator_label === 'Dizalo 1'), JSON.stringify(prefill.body).slice(0, 200));
  const rmsPrefill = await api('GET', `/api/rms-visits/prefill/location/${locA}`, { cookie: cAdmin });
  check('"prefill from last RMS" lists the new label (once)', rmsPrefill.body?.found === true && rmsPrefill.body.items.filter((i) => i.elevator_label === 'Dizalo 1').length === 1 && !rmsPrefill.body.items.some((i) => i.elevator_label === 'R-1'));
  const faults = await api('GET', `/api/findings?location_id=${locA}&state=open`, { cookie: cAdmin });
  check('findings list: elevator_id + current label', (faults.body.items || faults.body || []).filter((f) => f.elevator_id === elR).length === 3 && (faults.body.items || faults.body || []).filter((f) => f.elevator_id === elR).every((f) => f.elevator_label === 'Dizalo 1'));
  const elevRow = (await one('SELECT qr_token FROM elevators WHERE id = ?', [elR]));
  if (!elevRow.qr_token) await api('POST', '/api/elevators/qr-labels', { cookie: cAdmin, json: { elevator_id: elR } });
  const tok = (await one('SELECT qr_token FROM elevators WHERE id = ?', [elR])).qr_token;
  const qr = await api('GET', `/api/elevators/by-qr/${tok}`, { cookie: cAdmin });
  check('QR lookup after rename: history + open faults of the elevator', qr.status === 200 && qr.body.history.length >= 3 && qr.body.open_findings.length === 3, JSON.stringify(qr.body).slice(0, 200));
  const pdfBody = await fetch(`${BASE}/api/rms/${v1}/pdf?lang=hr`, { headers: { cookie: cAdmin }, redirect: 'manual' });
  check('RMS PDF still generates after a rename', [200, 302].includes(pdfBody.status), String(pdfBody.status));
  const share = await api('POST', `/api/locations/${locA}/share-link`, { cookie: cAdmin, json: {} });
  const pub = await api('GET', `/api/public/share/${share.body.token}`);
  const pubEl = (pub.body.elevators || []).find((e) => e.label === 'Dizalo 1');
  check('public share page: renamed elevator keeps last RMS + open faults, and exposes no ids', pub.status === 200 && pubEl?.last_rms_date === TODAY && pubEl.open_faults === 3
    && !/"elevator_id"|"id"/.test(JSON.stringify(pub.body)), JSON.stringify(pubEl));

  console.log('\n[3b. rename: RMS due calculation after the rename]');
  const lbAfter = await logbook(cAdmin, elR);
  check('months already done stay done: next RMS is not "overdue" and the due month is the next expected one', lbAfter.body.summary.next_rms.overdue_since === null && lbAfter.body.summary.next_rms.due_date === '2027-01-31', JSON.stringify(lbAfter.body.summary.next_rms));
  const deadlines = await api('GET', '/api/rms/deadlines', { cookie: cAdmin });
  check('RMS deadlines endpoint still answers', deadlines.status === 200, String(deadlines.status));

  // ============================================================ 4. legacy rows
  console.log('\n[4. legacy NULL rows: fall back to label, never double counted]');
  const legacy = await mkRmsLegacyWithId(null, 'Dizalo 1', '2026-06-10 10:00:00');
  async function mkRmsLegacyWithId(elevatorId, label, date) {
    const v = await q('INSERT INTO rms_visits (location_id, user_id, visit_date, rms_month, company_id) VALUES (?, ?, ?, ?, ?)', [locA, adminA.id, date, `${date.slice(0, 7)}-01`, A]);
    const it = await q('INSERT INTO rms_visit_items (visit_id, elevator_label, elevator_id, status, comment, company_id) VALUES (?, ?, ?, ?, ?, ?)', [v.insertId, label, elevatorId, 'O.K.', 'legacy', A]);
    return { visit: v.insertId, item: it.insertId };
  }
  const oldLabel = await mkRmsLegacyWithId(null, 'R-1', '2026-05-10 10:00:00');
  const lb2 = await logbook(cAdmin, elR);
  check('legacy row (id NULL) with the current label is found by label (+1)', lb2.body.sections.rms.total === sum0.rms + 1, String(lb2.body.sections.rms.total));
  check('legacy row with an OLD label is not guessed (stays unlinked, honest limitation)', !lb2.body.sections.rms.items.some((x) => x.id === oldLabel.visit));
  const intLegacy = await q('INSERT INTO interventions (date, technician, description, location_id, company_id, status) VALUES (?, ?, ?, ?, ?, ?)', ['2026-04-20 09:00:00', 'Ivo', 'd', locA, A, 'O.K.']);
  await q('INSERT INTO intervention_items (intervention_id, elevator_label, elevator_id, status, company_id) VALUES (?, ?, NULL, ?, ?)', [intLegacy.insertId, 'Dizalo 1', 'O.K.', A]);
  const lb3 = await logbook(cAdmin, elR);
  check('legacy intervention item found by label, exactly +1', lb3.body.sections.interventions.total === sum0.int + 1);
  const total = await count('SELECT COUNT(*) c FROM rms_visit_items i JOIN rms_visits v ON v.id = i.visit_id WHERE v.location_id = ? AND (i.elevator_id = ? OR (i.elevator_id IS NULL AND i.elevator_label = ?))', [locA, elR, 'Dizalo 1']);
  check('no double counting: logbook total equals the id-or-NULL-label rule', lb3.body.sections.rms.total === total, `${lb3.body.sections.rms.total} vs ${total}`);
  // an id-linked row whose snapshot label equals ANOTHER elevator's current label must not leak into that elevator
  await mkRmsLegacyWithId(elR, 'R-2', '2026-03-10 10:00:00');
  const lbR2 = await logbook(cAdmin, elR2);
  check('a row linked to elevator X never shows in elevator Y even if its snapshot equals Y\'s label', !lbR2.body.sections.rms.items.some((x) => x.effective_date === '2026-03-10'));

  // ============================================================ 5. isolation, validation, roles
  console.log('\n[5. tenant isolation, duplicates, roles]');
  const rB1 = await postRms(cAdminB, locB, [{ elevator_label: 'B-1', status: 'O.K.' }]);
  check('company B writes its own history with its id', rB1.status === 201 && (await itemRow('rms_visit_items', 'visit_id', rB1.body.id, 'B-1')).elevator_id === elB);
  const lbB = await logbook(cAdminB, elB);
  check('company B logbook only has B\'s rows', lbB.body.sections.rms.total === 1);
  check('A cannot open B\'s logbook (404) and B cannot open A\'s', (await logbook(cAdmin, elB)).status === 404 && (await logbook(cAdminB, elR)).status === 404);
  check('B cannot rename A\'s elevator (404)', (await put(cAdminB, elR, { label: 'HACK' })).status === 404 && (await one('SELECT label FROM elevators WHERE id = ?', [elR])).label === 'Dizalo 1');
  const elDup = await mkElevator(A, locA, 'TAKEN-1');
  r = await put(cAdmin, elR, { label: 'TAKEN-1' });
  check('duplicate label in the location -> 409 elevator_label_exists, unchanged', r.status === 409 && r.body?.code === 'elevator_label_exists' && (await one('SELECT label FROM elevators WHERE id = ?', [elR])).label === 'Dizalo 1');
  r = await put(cAdmin, elR, { label: 'taken-1' });
  check('case-only duplicate -> 409', r.status === 409 && r.body?.code === 'elevator_label_exists');
  r = await put(cAdmin, elOnlyA2, { label: 'TAKEN-1' });
  check('same label in ANOTHER location is fine', r.status === 200);
  r = await put(cAdmin, elR, { label: '   ' });
  check('blank label -> 400 label_required', r.status === 400 && r.body?.code === 'label_required');
  r = await put(cAdmin, elR, { label: 'Dizalo 1', serial_number: 'SN-R3' });
  check('same label + other fields -> 200', r.status === 200 && (await one('SELECT serial_number s FROM elevators WHERE id = ?', [elR])).s === 'SN-R3');
  check('technician / viewer cannot rename (403)', (await put(cTech, elR, { label: 'T' })).status === 403 && (await put(cViewer, elR, { label: 'V' })).status === 403);
  void elDup;
  const lbBack = await logbook(cAdmin, elR);
  check('history is complete after all the renames', lbBack.body.sections.interventions.total >= sum0.int);

  // ============================================================ 6. migration missing -> graceful label fallback
  console.log('\n[6. migration not applied: the app falls back to label matching]');
  await dropColumns();
  resetElevatorLinkCache();
  r = await postRms(cAdmin, locA, [{ elevator_label: 'Dizalo 1', status: 'O.K.', comment: 'no column' }], { visit_date: '2026-02-05 10:00:00', rms_month: '2026-02-01' });
  check('RMS write works without the column', r.status === 201, JSON.stringify(r.body));
  r = await postRms(cAdmin, locA, [{ elevator_id: elR, elevator_label: 'Dizalo 1', status: 'O.K.' }], { visit_date: '2026-01-05 10:00:00', rms_month: '2026-01-01' });
  check('RMS write with an id from a new client also works (id ignored)', r.status === 201);
  r = await postInt(cAdmin, [{ elevator_label: 'Dizalo 1', status: 'O.K.', comment: 'x' }]);
  check('intervention write works without the column', r.status === 200, JSON.stringify(r.body));
  const lbNo = await logbook(cAdmin, elR);
  check('logbook matches by label (no 500)', lbNo.status === 200 && lbNo.body.sections.rms.total >= 3, JSON.stringify(lbNo.status));
  check('lists, prefill, QR, share page, activity answer 200', (await api('GET', `/api/locations/with-last-activity`, { cookie: cAdmin })).status === 200
    && (await api('GET', `/api/rms-visits/location/${locA}`, { cookie: cAdmin })).status === 200
    && (await api('GET', `/api/rms-visits/prefill/location/${locA}`, { cookie: cAdmin })).status === 200
    && (await api('GET', `/api/interventions/prefill/elevator?location_id=${locA}&elevator_label=${encodeURIComponent('Dizalo 1')}`, { cookie: cAdmin })).status === 200
    && (await api('GET', `/api/interventions/by-location/${locA}`, { cookie: cAdmin })).status === 200
    && (await api('GET', `/api/locations/${locA}/rms-visits/latest`, { cookie: cAdmin })).status === 200
    && (await api('GET', `/api/elevators/by-qr/${tok}`, { cookie: cAdmin })).status === 200
    && (await api('GET', `/api/public/share/${share.body.token}`)).status === 200);
  r = await put(cAdmin, elR, { label: 'Dizalo 1b' });
  check('renaming waits for the migration (503 elevator_rename_unavailable, label unchanged: history would detach)', r.status === 503 && r.body?.code === 'elevator_rename_unavailable' && (await one('SELECT label FROM elevators WHERE id = ?', [elR])).label === 'Dizalo 1');
  check('other elevator fields can still be saved without the column', (await put(cAdmin, elR, { label: 'Dizalo 1', serial_number: 'SN-R4' })).status === 200);
  applyMigration();
  resetElevatorLinkCache();
  const lbRe = await logbook(cAdmin, elR);
  check('re-applying the migration (backfill) links the rows written without the column again', lbRe.status === 200 && lbRe.body.sections.rms.total >= lbNo.body.sections.rms.total
    && await count("SELECT COUNT(*) c FROM rms_visit_items WHERE elevator_id = ?", [elR]) > 0);
  r = await postRms(cAdmin, locA, [{ elevator_label: 'Dizalo 1', status: 'O.K.' }], { visit_date: '2026-01-06 10:00:00', rms_month: '2026-01-01' });
  check('writes store the id again after the migration', r.status === 201 && (await itemRow('rms_visit_items', 'visit_id', r.body.id, 'Dizalo 1')).elevator_id === elR);

  console.log(`\n${passed} passed, ${failed} failed`);
}

main()
  .catch((e) => { console.error(e); failed++; })
  .finally(async () => {
    try { await db.end?.(); } catch { /* ignore */ }
    process.exit(failed ? 1 : 0);
  });
