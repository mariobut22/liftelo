#!/usr/bin/env node
/*
 * Location type (residential building / company) + postal code + city, against a THROWAWAY MySQL/MariaDB.
 * Same setup/refusal rules as signatures-test.js (database "tt" / "*_test" on localhost, FRESH database with all migrations EXCEPT
 * 20261207_location_type_address.sql - this test applies it itself, twice, in the middle).
 *
 *   TENANT_TEST_DB_HOST=127.0.0.1 TENANT_TEST_DB_PORT=3770 TENANT_TEST_DB_USER=root TENANT_TEST_DB_NAME=tt \
 *   TENANT_TEST_PORT=3790 node backend/scripts/location-type-test.js
 *
 * Proves: 1) without the migration the app keeps working (list / create / update / import without the new fields, PDFs print the address
 * only, no prefix) and the new data is refused with 503 location_type_unavailable; 2) the migration (and its re-run) adds the three columns,
 * existing rows become 'residential'; 3) create / update / validation (invalid_location_type, postal_code_too_long, city_too_long, trimming,
 * clearing, partial updates leave the other fields alone); 4) the fields come back in list / details (the data of the location profile page) / with-last-activity / search
 * / QR payloads; 5) tenant isolation both ways; 6) import: optional columns type / postal code / city, unknown type = row error, the old
 * 16-column template still imports; 7) the production bundle and the workflow option exist.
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
const PORT = Number(process.env.TENANT_TEST_PORT || 3790);
Object.assign(process.env, {
  DB_HOST: cfg.host, DB_PORT: cfg.port, DB_USER: cfg.user, DB_PASSWORD: cfg.password, DB_NAME: cfg.name,
  SESSION_SECRET: 'location-type-test-secret', PORT: String(PORT), NODE_ENV: 'test', EMAIL_WORKER_ENABLED: 'false', MULTI_COMPANY_ENABLED: 'false'
});

const BACKEND = path.join(__dirname, '..');
const REPO = path.join(BACKEND, '..');
const bcrypt = require(path.join(BACKEND, 'node_modules', 'bcrypt'));
const mysql = require(path.join(BACKEND, 'node_modules', 'mysql2', 'promise'));
const db = require(path.join(BACKEND, 'db'));

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) { passed++; console.log(`  ok    ${name}`); } else { failed++; console.log(`  FAIL  ${name} ${detail}`); }
};
const BASE = `http://127.0.0.1:${PORT}`;

async function request(method, url, { cookie, json, form, raw = false } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  let body;
  if (json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
  if (form) body = form;
  const res = await fetch(BASE + url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(60000) });
  if (raw) return { status: res.status, headers: res.headers, buffer: Buffer.from(await res.arrayBuffer()) };
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed, headers: res.headers };
}
async function login(email, password) {
  const res = await fetch(`${BASE}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  if (res.status !== 200) throw new Error(`login ${email} -> ${res.status}`);
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')];
  return raw.map((c) => c.split(';')[0]).join('; ');
}
const upload = (url, cookie, { filename, buffer, fields = {} }) => {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: 'text/csv' }), filename);
  for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
  return request('POST', url, { cookie, form });
};
const csvOf = (rows) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`${rows.map((r) => r.join(';')).join('\r\n')}\r\n`, 'utf8')]);

async function applyMigrationFile() {
  const sql = fs.readFileSync(path.join(BACKEND, 'migrations', '20261207_location_type_address.sql'), 'utf8');
  const conn = await mysql.createConnection({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, database: cfg.name, multipleStatements: true });
  try { await conn.query(sql); } finally { await conn.end(); }
}

async function main() {
  const tag = Date.now().toString(36);
  const pw = 'Test-pass-123';
  const hash = await bcrypt.hash(pw, 4);
  const q = async (sql, params = []) => (await db.query(sql, params))[0];
  const colCount = async () => Number((await q(`SELECT COUNT(*) AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'locations' AND COLUMN_NAME IN ('location_type','postal_code','city')`))[0].c);
  if ((await colCount()) !== 0) { console.error('The database must NOT have the 20261207 columns yet (fresh database without that migration).'); process.exit(2); }

  const mkCompany = async (name) => (await q('INSERT INTO companies (name, default_language) VALUES (?, ?)', [`${name} ${tag}`, 'hr'])).insertId;
  const A = await mkCompany('LT A');
  const B = await mkCompany('LT B');
  const mkUser = async (label, companyId, role) => {
    const email = `${label}-${tag}@lt.test`;
    const r = await q(
      `INSERT INTO users (username, password, password_hash, role, full_name, company_id, email, is_active, is_verified, global_role)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 'user')`,
      [`${label}-${tag}`, hash, hash, role === 'viewer' ? 'technician' : role, label, companyId, email]
    );
    await q('INSERT INTO user_companies (user_id, company_id, role) VALUES (?, ?, ?)', [r.insertId, companyId, role]);
    return { id: r.insertId, email, username: `${label}-${tag}` };
  };
  const adminA = await mkUser('adminA', A, 'admin');
  const techA = await mkUser('techA', A, 'technician');
  const viewerA = await mkUser('viewerA', A, 'viewer');
  const adminB = await mkUser('adminB', B, 'admin');
  for (const companyId of [A, B]) {
    await q(`INSERT INTO company_subscriptions (company_id, plan_id, status, trial_ends_at, current_period_end)
             SELECT ?, id, 'active', NULL, DATE_ADD(NOW(), INTERVAL 30 DAY) FROM subscription_plans WHERE code = 'enterprise' LIMIT 1`, [companyId]).catch(() => {});
  }
  // data that exists BEFORE the migration
  const oldLoc = (await q('INSERT INTO locations (name, address, company_id) VALUES (?, ?, ?)', [`Old ${tag}`, 'Stara ulica 1, 51000 Rijeka', A])).insertId;
  const oldElev = (await q('INSERT INTO elevators (location_id, company_id, label) VALUES (?, ?, ?)', [oldLoc, A, 'D1'])).insertId;
  const oldRms = (await q('INSERT INTO rms_visits (location_id, user_id, visit_date, company_id) VALUES (?, ?, ?, ?)', [oldLoc, techA.id, '2026-12-07', A])).insertId;
  await q('INSERT INTO rms_visit_items (visit_id, elevator_label, elevator_id, status, company_id) VALUES (?, ?, ?, ?, ?)', [oldRms, 'D1', oldElev, 'O.K.', A]);

  require(path.join(BACKEND, 'index.js'));
  await new Promise((r) => setTimeout(r, 1500));
  const cAdmin = await login(adminA.email, pw);
  const cTech = await login(techA.email, pw);
  const cViewer = await login(viewerA.email, pw);
  const cB = await login(adminB.email, pw);
  const { resetLocationTypeCache } = require(path.join(BACKEND, 'utils', 'locationType'));
  const { generatePdfForRms } = require(path.join(BACKEND, 'utils', 'rms-pdf'));
  const { execFileSync } = require('child_process');
  const pdfText = async (rmsId) => {
    const out = path.join(os.tmpdir(), `lt-${tag}-${rmsId}.pdf`);
    await generatePdfForRms(rmsId, A, { language: 'hr', outputPath: out });
    try { return execFileSync('pdftotext', ['-layout', out, '-'], { encoding: 'utf8' }); } finally { fs.unlinkSync(out); }
  };

  // ============================================================== 1) WITHOUT the migration
  console.log('\n[without the migration: the app keeps working]');
  let r = await request('GET', '/api/locations', { cookie: cAdmin });
  const oldRow = (r.body || []).find((l) => l.id === oldLoc);
  check('list answers, rows carry the defaults (residential, no postal code / city)', r.status === 200 && oldRow?.location_type === 'residential' && oldRow.postal_code === null && oldRow.city === null, JSON.stringify(oldRow));
  r = await request('POST', '/api/locations', { cookie: cAdmin, json: { name: `Plain ${tag}`, address: 'Plain 1' } });
  const plainId = r.body?.id;
  check('create without the new fields works (201)', r.status === 201 && plainId > 0, JSON.stringify(r.body));
  r = await request('POST', '/api/locations', { cookie: cAdmin, json: { name: 'x', address: 'y', location_type: 'residential', postal_code: null, city: null } });
  check('create with only the harmless defaults works (the forms always send them)', r.status === 201, JSON.stringify(r.body));
  r = await request('POST', '/api/locations', { cookie: cAdmin, json: { name: 'x', address: 'y', location_type: 'company' } });
  check('create type company -> 503 location_type_unavailable (no crash)', r.status === 503 && r.body?.code === 'location_type_unavailable', JSON.stringify(r.body));
  r = await request('POST', '/api/locations', { cookie: cAdmin, json: { name: 'x', address: 'y', postal_code: '51000' } });
  check('create with a postal code -> 503 location_type_unavailable', r.status === 503 && r.body?.code === 'location_type_unavailable');
  r = await request('POST', '/api/locations', { cookie: cAdmin, json: { name: 'x', address: 'y', location_type: 'castle' } });
  check('an invalid type is still 400 invalid_location_type (validation first)', r.status === 400 && r.body?.code === 'invalid_location_type');
  r = await request('PUT', `/api/locations/${plainId}`, { cookie: cAdmin, json: { name: `Plain2 ${tag}`, address: 'Plain 2', city: 'Rijeka' } });
  check('update with a city -> 503 location_type_unavailable', r.status === 503 && r.body?.code === 'location_type_unavailable');
  r = await request('PUT', `/api/locations/${plainId}`, { cookie: cAdmin, json: { name: `Plain2 ${tag}`, address: 'Plain 2', location_type: 'residential', postal_code: null, city: null } });
  check('update with the harmless defaults works (200)', r.status === 200, JSON.stringify(r.body));
  r = await request('GET', `/api/locations/${oldLoc}`, { cookie: cAdmin });
  check('details: defaults', r.status === 200 && r.body.location_type === 'residential' && r.body.postal_code === null);
  r = await request('GET', '/api/locations/with-last-activity', { cookie: cAdmin });
  check('with-last-activity answers, defaults present', r.status === 200 && r.body.every((l) => l.location_type === 'residential'));
  r = await request('GET', `/api/search?q=${encodeURIComponent('Old ')}`, { cookie: cAdmin });
  check('search answers, location rows carry the defaults', r.status === 200 && r.body.locations.some((l) => l.id === oldLoc && l.location_type === 'residential'));
  const text0 = await pdfText(oldRms);
  const lines0 = text0.split('\n').map((l) => l.trim()).filter(Boolean);
  check('RMS PDF without the columns: name + street address only, NO prefix, no "null"', lines0[0] === `Old ${tag}` && lines0[1] === 'Stara ulica 1, 51000 Rijeka' && !/Stambena zgrada|null/.test(text0), lines0.slice(0, 3).join(' | '));
  const csv0 = csvOf([['Naziv', 'Adresa', 'Dizalo'], [`Imp0 ${tag}`, 'Imp ulica 1', 'D1']]);
  r = await upload('/api/import/locations/apply', cAdmin, { filename: 'a.csv', buffer: csv0 });
  check('import of a plain file works without the columns', r.status === 201 && r.body.locations_created === 1, JSON.stringify(r.body));
  const csvT = csvOf([['Naziv', 'Adresa', 'Poštanski broj', 'Grad'], [`Imp1 ${tag}`, 'Imp ulica 2', '51000', 'Rijeka']]);
  r = await upload('/api/import/locations/apply', cAdmin, { filename: 'a.csv', buffer: csvT });
  check('import using postal code / city -> 503 location_type_unavailable and NOTHING written', r.status === 503 && r.body?.code === 'location_type_unavailable'
    && (await q('SELECT COUNT(*) AS c FROM locations WHERE company_id = ? AND name = ?', [A, `Imp1 ${tag}`]))[0].c === 0, JSON.stringify(r.body));

  // ============================================================== 2) the migration (twice)
  console.log('\n[migration 20261207_location_type_address.sql + re-run]');
  await applyMigrationFile();
  check('three columns exist after the migration', (await colCount()) === 3);
  await applyMigrationFile();
  check('re-run is safe (still exactly three columns, no error)', (await colCount()) === 3);
  const types = await q(`SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'locations' AND COLUMN_NAME IN ('location_type','postal_code','city') ORDER BY COLUMN_NAME`);
  const byName = Object.fromEntries(types.map((c) => [c.COLUMN_NAME, c]));
  check('column definitions: location_type varchar(20) NOT NULL DEFAULT residential; postal_code varchar(20) NULL; city varchar(100) NULL',
    /varchar\(20\)/i.test(byName.location_type.COLUMN_TYPE) && byName.location_type.IS_NULLABLE === 'NO' && /residential/.test(String(byName.location_type.COLUMN_DEFAULT))
    && /varchar\(20\)/i.test(byName.postal_code.COLUMN_TYPE) && byName.postal_code.IS_NULLABLE === 'YES' && /varchar\(100\)/i.test(byName.city.COLUMN_TYPE) && byName.city.IS_NULLABLE === 'YES', JSON.stringify(types));
  const existing = await q('SELECT location_type, postal_code, city FROM locations WHERE id = ?', [oldLoc]);
  check('existing locations became residential with empty postal code / city (the address is untouched)', existing[0].location_type === 'residential' && existing[0].postal_code === null && existing[0].city === null
    && (await q('SELECT address FROM locations WHERE id = ?', [oldLoc]))[0].address === 'Stara ulica 1, 51000 Rijeka');
  const bad = await q("SELECT COUNT(*) AS c FROM locations WHERE location_type NOT IN ('residential','company')");
  check('no invalid type anywhere', Number(bad[0].c) === 0);
  resetLocationTypeCache();

  // ============================================================== 3) create / update / validation
  console.log('\n[create / update / validation]');
  r = await request('POST', '/api/locations', { cookie: cAdmin, json: { name: `Firma ${tag}`, address: 'Ulica Primjera 123', location_type: 'company', postal_code: ' 51000 ', city: ' Rijeka ' } });
  const firmaId = r.body?.id;
  check('create a company with postal code + city -> 201', r.status === 201 && firmaId > 0, JSON.stringify(r.body));
  let row = (await q('SELECT * FROM locations WHERE id = ?', [firmaId]))[0];
  check('stored trimmed: company / 51000 / Rijeka, company_id of the caller', row.location_type === 'company' && row.postal_code === '51000' && row.city === 'Rijeka' && row.company_id === A);
  r = await request('POST', '/api/locations', { cookie: cAdmin, json: { name: `Zgrada ${tag}`, address: 'Nike Katunara 4' } });
  const zgradaId = r.body?.id;
  row = (await q('SELECT * FROM locations WHERE id = ?', [zgradaId]))[0];
  check('create without the new fields -> residential, postal code / city NULL (default)', r.status === 201 && row.location_type === 'residential' && row.postal_code === null && row.city === null);
  r = await request('POST', '/api/locations', { cookie: cAdmin, json: { name: `Num ${tag}`, address: 'Num 1', postal_code: 10000, city: 'Zagreb' } });
  row = (await q('SELECT * FROM locations WHERE id = ?', [r.body?.id]))[0];
  check('a numeric postal code is stored as text', r.status === 201 && row.postal_code === '10000');
  for (const [body, code] of [
    [{ location_type: 'house' }, 'invalid_location_type'],
    [{ location_type: 5 }, 'invalid_location_type'],
    [{ location_type: 'Company' }, 'invalid_location_type'],
    [{ postal_code: 'x'.repeat(21) }, 'postal_code_too_long'],
    [{ postal_code: { a: 1 } }, 'postal_code_too_long'],
    [{ city: 'y'.repeat(101) }, 'city_too_long'],
    [{ city: 12 }, 'city_too_long']
  ]) {
    r = await request('POST', '/api/locations', { cookie: cAdmin, json: { name: 'v', address: 'v', ...body } });
    check(`POST ${JSON.stringify(body).slice(0, 40)} -> 400 ${code}`, r.status === 400 && r.body?.code === code, `${r.status} ${JSON.stringify(r.body)}`);
    r = await request('PUT', `/api/locations/${zgradaId}`, { cookie: cAdmin, json: { name: 'v', address: 'v', ...body } });
    check(`PUT  ${JSON.stringify(body).slice(0, 40)} -> 400 ${code}`, r.status === 400 && r.body?.code === code, `${r.status} ${JSON.stringify(r.body)}`);
  }
  check('rejected requests wrote nothing', (await q('SELECT COUNT(*) AS c FROM locations WHERE company_id = ? AND name = ?', [A, 'v']))[0].c === 0 && (await q('SELECT name FROM locations WHERE id = ?', [zgradaId]))[0].name === `Zgrada ${tag}`);
  r = await request('POST', '/api/locations', { cookie: cAdmin, json: { name: 'max', address: 'max', postal_code: 'p'.repeat(20), city: 'c'.repeat(100) } });
  check('exactly the maximum lengths (20 / 100) are accepted', r.status === 201);
  r = await request('PUT', `/api/locations/${zgradaId}`, { cookie: cAdmin, json: { name: `Zgrada ${tag}`, address: 'Nike Katunara 4', location_type: 'residential', postal_code: '51000', city: 'Rijeka', notes: 'n', rms_frequency: 2 } });
  row = (await q('SELECT * FROM locations WHERE id = ?', [zgradaId]))[0];
  check('update sets postal code + city', r.status === 200 && row.postal_code === '51000' && row.city === 'Rijeka' && row.rms_frequency === 2);
  r = await request('PUT', `/api/locations/${zgradaId}`, { cookie: cAdmin, json: { name: `Zgrada ${tag}`, address: 'Nike Katunara 4' } });
  row = (await q('SELECT * FROM locations WHERE id = ?', [zgradaId]))[0];
  check('an update WITHOUT the new fields (old client / offline draft) leaves type, postal code and city alone', r.status === 200 && row.location_type === 'residential' && row.postal_code === '51000' && row.city === 'Rijeka');
  r = await request('PUT', `/api/locations/${zgradaId}`, { cookie: cAdmin, json: { name: `Zgrada ${tag}`, address: 'Nike Katunara 4', location_type: 'company' } });
  row = (await q('SELECT * FROM locations WHERE id = ?', [zgradaId]))[0];
  check('changing only the type keeps postal code / city', r.status === 200 && row.location_type === 'company' && row.postal_code === '51000' && row.city === 'Rijeka');
  r = await request('PUT', `/api/locations/${zgradaId}`, { cookie: cAdmin, json: { name: `Zgrada ${tag}`, address: 'Nike Katunara 4', postal_code: '', city: null } });
  row = (await q('SELECT * FROM locations WHERE id = ?', [zgradaId]))[0];
  check('"" / null clear postal code and city (NULL, never an empty string)', r.status === 200 && row.postal_code === null && row.city === null && row.location_type === 'company');
  r = await request('PUT', `/api/locations/${zgradaId}`, { cookie: cAdmin, json: { name: `Zgrada ${tag}`, address: 'Nike Katunara 4', location_type: '' } });
  row = (await q('SELECT * FROM locations WHERE id = ?', [zgradaId]))[0];
  check('an empty type is "not sent" (the type stays)', r.status === 200 && row.location_type === 'company');
  r = await request('PUT', `/api/locations/${zgradaId}`, { cookie: cViewer, json: { name: 'viewer', address: 'v', location_type: 'residential' } });
  check('a viewer cannot change a location (403)', r.status === 403, `${r.status}`);
  await request('PUT', `/api/locations/${zgradaId}`, { cookie: cAdmin, json: { name: `Zgrada ${tag}`, address: 'Nike Katunara 4', location_type: 'residential', postal_code: '51000', city: 'Rijeka' } });

  // ============================================================== 4) payloads
  console.log('\n[the fields come back where location data is returned]');
  const has = (x, type, postal, city) => x && x.location_type === type && x.postal_code === postal && x.city === city;
  r = await request('GET', '/api/locations', { cookie: cAdmin });
  check('list', has(r.body.find((l) => l.id === firmaId), 'company', '51000', 'Rijeka') && has(r.body.find((l) => l.id === oldLoc), 'residential', null, null));
  r = await request('GET', `/api/locations/${firmaId}`, { cookie: cTech });
  check('details (technician may read)', r.status === 200 && has(r.body, 'company', '51000', 'Rijeka'));
  r = await request('GET', '/api/locations/with-last-activity', { cookie: cAdmin });
  check('with-last-activity', has(r.body.find((l) => l.id === firmaId), 'company', '51000', 'Rijeka'));
  r = await request('GET', `/api/search?q=${encodeURIComponent(`Firma ${tag}`)}`, { cookie: cAdmin });
  check('search', has(r.body.locations.find((l) => l.id === firmaId), 'company', '51000', 'Rijeka'));
  const firmaElev = (await q('INSERT INTO elevators (location_id, company_id, label) VALUES (?, ?, ?)', [firmaId, A, 'F1'])).insertId;
  r = await request('POST', '/api/elevators/qr-labels', { cookie: cAdmin, json: { elevator_id: firmaElev } });
  const qrToken = r.body?.[0]?.qr_token || r.body?.[0]?.token;
  r = await request('GET', `/api/elevators/by-qr/${qrToken}`, { cookie: cTech });
  check('QR landing payload', r.status === 200 && r.body.elevator?.location_type === 'company' && r.body.elevator?.location_postal_code === '51000' && r.body.elevator?.location_city === 'Rijeka', JSON.stringify(r.body).slice(0, 300));
  const { loadLogbook } = require(path.join(BACKEND, 'utils', 'elevatorLogbook'));
  const lb = await loadLogbook(A, firmaElev, { today: '2026-12-07' });
  check('service logbook data carries the location type / postal code / city', lb.location.location_type === 'company' && lb.location.postal_code === '51000' && lb.location.city === 'Rijeka');
  const rmsFirma = (await q('INSERT INTO rms_visits (location_id, user_id, visit_date, company_id) VALUES (?, ?, ?, ?)', [firmaId, techA.id, '2026-12-07', A])).insertId;
  const textF = await pdfText(rmsFirma);
  const linesF = textF.split('\n').map((l) => l.trim()).filter(Boolean);
  check('PDF header of a company location after the migration: name / street / "51000 Rijeka" (no prefix)', linesF[0] === `Firma ${tag}` && linesF[1] === 'Ulica Primjera 123' && linesF[2] === '51000 Rijeka', linesF.slice(0, 3).join(' | '));
  const textOld = await pdfText(oldRms);
  const linesOld = textOld.split('\n').map((l) => l.trim()).filter(Boolean);
  check('an existing location (address already contains the city): "Stambena zgrada <name>" + the address AS STORED, no third line', linesOld[0] === `Stambena zgrada Old ${tag}` && linesOld[1] === 'Stara ulica 1, 51000 Rijeka' && /^Redovni/.test(linesOld[2]), linesOld.slice(0, 4).join(' | '));

  // ============================================================== 5) tenant isolation
  console.log('\n[tenant isolation, both ways]');
  r = await request('GET', `/api/locations/${firmaId}`, { cookie: cB });
  check('B cannot read A\'s location (404)', r.status === 404);
  r = await request('GET', '/api/locations', { cookie: cB });
  check('B\'s list does not contain A\'s locations', r.status === 200 && !r.body.some((l) => [firmaId, zgradaId, oldLoc].includes(l.id)));
  r = await request('PUT', `/api/locations/${firmaId}`, { cookie: cB, json: { name: 'hacked', address: 'hacked', location_type: 'residential', postal_code: '00000', city: 'Hack' } });
  row = (await q('SELECT * FROM locations WHERE id = ?', [firmaId]))[0];
  check('B\'s PUT changed nothing of A\'s location', row.name === `Firma ${tag}` && row.location_type === 'company' && row.postal_code === '51000' && row.city === 'Rijeka', `${r.status}`);
  r = await request('POST', '/api/locations', { cookie: cB, json: { name: `B loc ${tag}`, address: 'B street', location_type: 'company', postal_code: '10000', city: 'Zagreb' } });
  const bLoc = r.body?.id;
  row = (await q('SELECT * FROM locations WHERE id = ?', [bLoc]))[0];
  check('B creates its own (company_id = B)', r.status === 201 && row.company_id === B && row.location_type === 'company');
  r = await request('PUT', `/api/locations/${bLoc}`, { cookie: cAdmin, json: { name: 'hacked', address: 'hacked', city: 'Hack' } });
  row = (await q('SELECT * FROM locations WHERE id = ?', [bLoc]))[0];
  check('A\'s PUT changed nothing of B\'s location', row.name === `B loc ${tag}` && row.city === 'Zagreb');
  r = await request('GET', `/api/search?q=${encodeURIComponent(`B loc ${tag}`)}`, { cookie: cAdmin });
  check('A\'s search does not find B\'s location', r.status === 200 && r.body.locations.length === 0);
  r = await request('GET', `/api/elevators/by-qr/${qrToken}`, { cookie: cB });
  check('B cannot open A\'s QR code (404)', r.status === 404);
  r = await request('GET', '/api/locations', { cookie: cAdmin });
  check('A\'s list does not contain B\'s location', !r.body.some((l) => l.id === bLoc));

  // ============================================================== 6) import
  console.log('\n[import: optional columns type / postal code / city]');
  const header = ['Naziv', 'Adresa', 'Tip lokacije', 'Poštanski broj', 'Grad', 'Dizalo'];
  const file = csvOf([
    header,
    [`ImpFirma ${tag}`, 'Industrijska 1', 'Firma', '51000', 'Rijeka', 'T1'],
    [`ImpFirma ${tag}`, 'Industrijska 1', 'Firma', '51000', 'Rijeka', 'T2'],
    [`ImpZgrada ${tag}`, 'Ulica 3', 'Stambena zgrada', '10000', 'Zagreb', 'D1'],
    [`ImpDefault ${tag}`, 'Ulica 4', '', '', 'Pula', 'D1'],
    [`ImpEn ${tag}`, 'Street 5', 'company', 'SW1A 1AA', 'London', '']
  ]);
  r = await upload('/api/import/locations/preview', cAdmin, { filename: 'p.csv', buffer: file });
  check('preview recognises the three new columns (6 columns, none unknown)', r.status === 200 && r.body.columns.length === 6 && r.body.columns.every((c) => c.field)
    && ['location_type', 'postal_code', 'city'].every((f) => r.body.columns.some((c) => c.field === f)), JSON.stringify(r.body.columns));
  check('preview: 5 rows, no errors', r.body.summary.rows === 5 && r.body.summary.error === 0, JSON.stringify(r.body.summary));
  r = await upload('/api/import/locations/apply', cAdmin, { filename: 'p.csv', buffer: file, fields: { client_request_id: `lt-${tag}-1` } });
  check('apply -> 201, 4 locations, 4 elevators', r.status === 201 && r.body.locations_created === 4 && r.body.elevators_created === 4, JSON.stringify(r.body));
  const imp = await q('SELECT name, location_type, postal_code, city FROM locations WHERE company_id = ? AND name LIKE ? ORDER BY name', [A, `Imp%${tag}`]);
  const get = (n) => imp.find((x) => x.name === `${n} ${tag}`);
  check('company / residential / default (empty type = residential) / English "company" all stored with postal code + city',
    has(get('ImpFirma'), 'company', '51000', 'Rijeka') && has(get('ImpZgrada'), 'residential', '10000', 'Zagreb') && has(get('ImpDefault'), 'residential', null, 'Pula') && has(get('ImpEn'), 'company', 'SW1A 1AA', 'London'), JSON.stringify(imp));
  const badFile = csvOf([header, [`ImpBad ${tag}`, 'Ulica 9', 'dvorac', '10000', 'Zagreb', 'D1'], [`ImpLong ${tag}`, 'Ulica 10', 'Firma', 'x'.repeat(21), 'y'.repeat(101), 'D1']]);
  r = await upload('/api/import/locations/preview', cAdmin, { filename: 'bad.csv', buffer: badFile });
  const codes = (r.body.rows || []).map((x) => x.messages.map((m) => m.code));
  check('unknown type = row error invalid_location_type; too long postal code / city = field_too_long', r.status === 200 && codes[0].includes('invalid_location_type') && codes[1].filter((c) => c === 'field_too_long').length === 2 && r.body.summary.error === 2, JSON.stringify(codes));
  r = await upload('/api/import/locations/apply', cAdmin, { filename: 'bad.csv', buffer: badFile });
  check('apply never imports the error rows', r.status === 201 && r.body.locations_created === 0 && r.body.skipped === 2, JSON.stringify(r.body));
  r = await request('GET', '/api/import/template.csv?lang=hr', { cookie: cAdmin, raw: true });
  const headers16 = r.buffer.toString('utf8').split('\r\n')[0].split(';');
  check('the downloadable template is unchanged (16 columns) and still imports by itself', r.status === 200 && headers16.length === 16);
  const pv = await upload('/api/import/locations/preview', cAdmin, { filename: 't.csv', buffer: r.buffer });
  check('old template file: no errors', pv.status === 200 && pv.body.summary.error === 0, JSON.stringify(pv.body.summary));
  const dup = csvOf([header, [`ImpDiff ${tag}`, 'Ulica 7', 'Firma', '1', 'A', 'D1'], [`ImpDiff ${tag}`, 'Ulica 7', 'Stambena zgrada', '2', 'B', 'D2']]);
  r = await upload('/api/import/locations/preview', cAdmin, { filename: 'd.csv', buffer: dup });
  check('rows of one location that disagree about the type: first value wins, an info message', r.status === 200 && r.body.rows[1].messages.some((m) => m.code === 'location_value_differs' && m.params?.field === 'location_type'), JSON.stringify(r.body.rows[1]));

  // ============================================================== 7) release files
  console.log('\n[release files]');
  const bundle = fs.readFileSync(path.join(REPO, 'docs', 'production-migrations-2026-12f.sql'), 'utf8');
  const migration = fs.readFileSync(path.join(BACKEND, 'migrations', '20261207_location_type_address.sql'), 'utf8');
  check('production bundle contains the whole migration and every line is SQL or a "--" comment',
    bundle.includes(migration.trim()) && bundle.split('\n').every((l) => l.trim() === '' || l.trim().startsWith('--') || /^[A-Za-z(')]|^\s+[A-Za-z(')]/.test(l)));
  const wf = fs.readFileSync(path.join(REPO, '.github', 'workflows', 'production-migrate.yml'), 'utf8');
  check('workflow option release_2026_12f + SQL_FILE mapping + EXPECTED_PRICES condition', /- release_2026_12f/.test(wf) && /inputs\.sql == 'release_2026_12f' && 'docs\/production-migrations-2026-12f\.sql'/.test(wf) && /EXPECTED_PRICES:.*inputs\.sql == 'release_2026_12f'.*'14900,29900,64900'/.test(wf)); // (later bundles are appended to the same condition)
  check('release checklist has the section', /IZDANJE 2026-12f/.test(fs.readFileSync(path.join(REPO, 'docs', 'release-checklist.md'), 'utf8')));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
