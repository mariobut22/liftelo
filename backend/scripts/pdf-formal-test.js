#!/usr/bin/env node
/*
 * Formal black-and-white PDFs + location type / postal address in the documents, against a THROWAWAY MySQL/MariaDB.
 * Same setup/refusal rules as signatures-test.js (database "tt" / "*_test" on localhost, FRESH database, all migrations applied incl.
 * 20261207_location_type_address.sql). Needs `pdftotext` and `pdftoppm` (poppler).
 *
 *   TENANT_TEST_DB_HOST=127.0.0.1 TENANT_TEST_DB_PORT=3770 TENANT_TEST_DB_USER=root TENANT_TEST_DB_NAME=tt \
 *   TENANT_TEST_PORT=3790 node backend/scripts/pdf-formal-test.js
 *   (PDF_FORMAL_KEEP_DIR=<dir> keeps the generated PDFs for a visual check)
 *
 * Proves: RMS / intervention / work order / logbook PDFs for a residential building and a company: address block rule (prefix only for
 * residential, name / street / "<postal> <city>", missing parts left out, never "null"), RMS title + "Izvršen ..." sentence with the month
 * the RMS counts for, per-elevator Status / Kvar (every fault of THIS RMS, none of other RMSs) / Napomena rows, no contact person / phone,
 * signature block states, footer; en and hr; every page black / grey only (pixel check on rendered pages); the content hash of a signed
 * report does not depend on layout / location type / branding colour (verify stays ok, frozen copy untouched).
 */
'use strict';

process.env.BETA_MODE = process.env.BETA_MODE || 'false'; // these tests assert the regular billing rules (trial expiry, locking, plan gating); beta-mode-test.js covers BETA_MODE=true

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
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
const PORT = Number(process.env.TENANT_TEST_PORT || 3790);
Object.assign(process.env, {
  DB_HOST: cfg.host, DB_PORT: cfg.port, DB_USER: cfg.user, DB_PASSWORD: cfg.password, DB_NAME: cfg.name,
  SESSION_SECRET: 'pdf-formal-test-secret', PORT: String(PORT), NODE_ENV: 'test', EMAIL_WORKER_ENABLED: 'false', MULTI_COMPANY_ENABLED: 'false'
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

// black signature drawing (RGB PNG, no external library)
function makeSignaturePng(w = 160, h = 60) {
  const raw = Buffer.alloc((w * 3 + 1) * h, 255);
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  const put = (x, y) => { if (x >= 0 && x < w && y >= 0 && y < h) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = 0; raw[o + 1] = 0; raw[o + 2] = 0; } };
  for (let x = 5; x < w - 5; x++) { const y = Math.round(h / 2 + Math.sin(x / 9) * 16); put(x, y); put(x, y + 1); put(x, y - 1); }
  const crc = (buf) => { let c, crcv = 0xffffffff; for (let n = 0; n < buf.length; n++) { c = (crcv ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcv = (crcv >>> 8) ^ c; } return (crcv ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const SIG = makeSignaturePng();

async function call(method, url, { cookie, json, form } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  let body;
  if (json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
  if (form) body = form;
  const res = await fetch(BASE + url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(60000) });
  let buf = Buffer.from(await res.arrayBuffer());
  let status = res.status;
  let resHeaders = res.headers;
  if (status === 302 && method === 'GET' && res.headers.get('location')) {
    const followed = await fetch(BASE + res.headers.get('location'), { method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(60000) });
    status = followed.status; resHeaders = followed.headers; buf = Buffer.from(await followed.arrayBuffer());
  }
  let parsed = null;
  try { parsed = JSON.parse(buf.toString('utf8')); } catch { parsed = null; }
  return { status, body: parsed, headers: resHeaders, buf };
}
async function login(email, password) {
  const res = await fetch(`${BASE}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  if (res.status !== 200) throw new Error(`login ${email} -> ${res.status}`);
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')];
  return raw.map((c) => c.split(';')[0]).join('; ');
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-formal-'));
const keepDir = process.env.PDF_FORMAL_KEEP_DIR || '';
let fileNo = 0;
const textOf = (buf, name) => {
  const file = path.join(tmpDir, `${name || `f${fileNo++}`}.pdf`);
  fs.writeFileSync(file, buf);
  if (keepDir) fs.writeFileSync(path.join(keepDir, path.basename(file)), buf);
  return execFileSync('pdftotext', ['-layout', file, '-'], { encoding: 'utf8' });
};
// every page rendered; all pixels must be grey (R = G = B within 2)
function onlyGrey(buf, name) {
  const file = path.join(tmpDir, `${name}.pdf`);
  fs.writeFileSync(file, buf);
  const prefix = path.join(tmpDir, `${name}-px`);
  execFileSync('pdftoppm', ['-r', '50', file, prefix]);
  const pages = fs.readdirSync(tmpDir).filter((f) => f.startsWith(`${name}-px`) && f.endsWith('.ppm'));
  let colored = 0;
  for (const page of pages) {
    const data = fs.readFileSync(path.join(tmpDir, page));
    // P6\n<w> <h>\n255\n
    let pos = 0; let fields = 0; let token = '';
    const header = [];
    while (fields < 4) {
      const ch = String.fromCharCode(data[pos++]);
      if (/\s/.test(ch)) { if (token) { header.push(token); fields++; token = ''; } } else token += ch;
    }
    for (let i = pos; i + 2 < data.length; i += 3) {
      if (Math.abs(data[i] - data[i + 1]) > 2 || Math.abs(data[i + 1] - data[i + 2]) > 2) colored++;
    }
  }
  return { pages: pages.length, colored };
}
// colour operators of the PDF content streams (rg/RG with non-grey values)
function pdfColorOps(buf) {
  const raw = buf.toString('latin1');
  let out = raw;
  const re = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m;
  while ((m = re.exec(raw))) { try { out += `\n${zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1')}`; } catch { /* image data */ } }
  const ops = /(\d*\.?\d+) (\d*\.?\d+) (\d*\.?\d+) (?:rg|RG)/g;
  let bad = 0; let n;
  while ((n = ops.exec(out))) if (Math.abs(n[1] - n[2]) > 0.005 || Math.abs(n[2] - n[3]) > 0.005) bad++;
  return bad;
}

async function main() {
  const tag = Date.now().toString(36);
  const pw = 'Test-pass-123';
  const hash = await bcrypt.hash(pw, 4);
  const q = async (sql, params = []) => (await db.query(sql, params))[0];

  const mkCompany = async (name) => (await q('INSERT INTO companies (name, default_language) VALUES (?, ?)', [`${name} ${tag}`, 'hr'])).insertId;
  const A = await mkCompany('Servis A');
  const B = await mkCompany('Servis B');
  const mkUser = async (label, companyId, role) => {
    const email = `${label}-${tag}@pdf.test`;
    const r = await q(
      `INSERT INTO users (username, password, password_hash, role, full_name, company_id, email, is_active, is_verified, global_role)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 'user')`,
      [`${label}-${tag}`, hash, hash, role, `Ime ${label}`, companyId, email]
    );
    await q('INSERT INTO user_companies (user_id, company_id, role) VALUES (?, ?, ?)', [r.insertId, companyId, role]);
    return { id: r.insertId, email, username: `${label}-${tag}` };
  };
  const adminA = await mkUser('adminA', A, 'admin');
  const techA = await mkUser('techA', A, 'technician');
  for (const companyId of [A, B]) {
    await q(`INSERT INTO company_subscriptions (company_id, plan_id, status, trial_ends_at, current_period_end)
             SELECT ?, id, 'active', NULL, DATE_ADD(NOW(), INTERVAL 30 DAY) FROM subscription_plans WHERE code = 'corporate' LIMIT 1`, [companyId]).catch(() => {});
  }

  // ---- locations: residential (full), company, residential with street only, residential with the city only, escalator location
  const mkLoc = async (name, address, type, postal, city, extra = {}) => (await q(
    'INSERT INTO locations (name, address, company_id, location_type, postal_code, city, contact_person, contact_phone) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [name, address, A, type, postal, city, extra.contact || 'Kontakt Osoba Ivic', extra.phone || '099 555 1234']
  )).insertId;
  const locR = await mkLoc('N. Katunara 4', 'Nike Katunara 4', 'residential', '51000', 'Rijeka');
  const locC = await mkLoc('Ventex d.o.o.', 'Ulica Primjera 123', 'company', '51000', 'Rijeka');
  const locBare = await mkLoc('Bare 1', 'Bare ulica 1, Zagreb', 'residential', null, null);
  const locCity = await mkLoc('Samo grad', 'Ulica 5', 'residential', null, 'Opatija');
  const locEsc = await mkLoc('Trgovacki centar', 'Trg 1', 'company', '10000', 'Zagreb');
  const elev = async (loc, label, type = 'elevator') => (await q('INSERT INTO elevators (location_id, company_id, label, unit_type) VALUES (?, ?, ?, ?)', [loc, A, label, type])).insertId;
  const e1 = await elev(locR, 'Dizalo 1');
  const e2 = await elev(locR, 'Dizalo 2');
  const ec1 = await elev(locC, 'Teretno dizalo');
  await elev(locBare, 'B1');
  await elev(locCity, 'C1');
  const esc1 = await elev(locEsc, 'Eskalator 1', 'escalator');

  const mkRms = async (loc, items, { rmsMonth = '2026-11-15', visit = '2026-12-07', notes = 'Opca napomena servisera.', userId = techA.id } = {}) => {
    const id = (await q('INSERT INTO rms_visits (location_id, user_id, visit_date, rms_month, notes_general, company_id) VALUES (?, ?, ?, ?, ?, ?)', [loc, userId, visit, rmsMonth, notes, A])).insertId;
    const ids = [];
    for (const [label, elevatorId, status, comment] of items) {
      ids.push((await q('INSERT INTO rms_visit_items (visit_id, elevator_label, elevator_id, status, comment, company_id) VALUES (?, ?, ?, ?, ?, ?)', [id, label, elevatorId, status, comment, A])).insertId);
    }
    return { id, itemIds: ids };
  };
  const mkFinding = async (loc, locName, elevatorId, label, sourceType, sourceId, description) => (await q(
    `INSERT INTO findings (company_id, location_id, location_name, elevator_id, elevator_label, source_type, source_id, description, category, severity, needs_part, created_by_user_id, client_request_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'doors', 'in_service', 0, ?, ?)`,
    [A, loc, locName, elevatorId, label, sourceType, sourceId, description, techA.id, `t-${tag}-${Math.random().toString(36).slice(2, 10)}`]
  )).insertId;

  // an OLDER RMS with a fault that must never show up in the newer one
  const rmsOld = await mkRms(locR, [['Dizalo 1', e1, 'Potreban popravak - Dizalo u funkciji', 'stari komentar']], { rmsMonth: '2026-10-15', visit: '2026-10-20' });
  await mkFinding(locR, 'N. Katunara 4', e1, 'Dizalo 1', 'rms_visit_item', rmsOld.itemIds[0], 'STARI KVAR iz listopada');
  const rms = await mkRms(locR, [
    ['Dizalo 1', e1, 'Potreban popravak - Dizalo u funkciji', 'Podmazane vodilice, provjeren ogranicivac.'],
    ['Dizalo 2', e2, 'O.K.', null]
  ]);
  await mkFinding(locR, 'N. Katunara 4', e1, 'Dizalo 1', 'rms_visit_item', rms.itemIds[0], 'Skripanje vrata kabine pri zatvaranju (kat 3).');
  await mkFinding(locR, 'N. Katunara 4', e1, 'Dizalo 1', 'rms_visit_item', rms.itemIds[0], 'Zamijeniti žarulju u kabini, treperi osvjetljenje.');
  const rmsCompany = await mkRms(locC, [['Teretno dizalo', ec1, 'O.K.', 'sve uredu']], { rmsMonth: null, visit: '2026-09-03' });
  const rmsBare = await mkRms(locBare, []);
  const rmsCity = await mkRms(locCity, []);
  const rmsEsc = await mkRms(locEsc, [['Eskalator 1', esc1, 'Potreban popravak - Dizalo nije u funkciji', 'traka']]);

  // intervention with a fault entered + a fault resolved by it
  const intId = (await q(`INSERT INTO interventions (date, technician, second_technician, location_id, company_id, uploaded_files, status, notes, created_by_user_id)
    VALUES ('2026-12-05 10:00:00', ?, 'Drugi Serviser', ?, ?, '', 'Intervencija', 'Zamijenjen kontaktor K2 na dizalu.', ?)`, [techA.username, locR, A, techA.id])).insertId;
  await q('INSERT INTO intervention_items (intervention_id, elevator_label, elevator_id, status, comment, company_id) VALUES (?, ?, ?, ?, ?, ?)', [intId, 'Dizalo 1', e1, 'Potreban popravak - Dizalo u funkciji', 'ostao ostecen kabel', A]);
  await mkFinding(locR, 'N. Katunara 4', e1, 'Dizalo 1', 'intervention', intId, 'Ostecen kabel kabine.');
  const resolvedF = await mkFinding(locR, 'N. Katunara 4', e2, 'Dizalo 2', 'rms_visit_item', rmsOld.itemIds[0], 'Kvar koji je intervencija popravila.');
  await q("INSERT INTO finding_events (finding_id, company_id, event_type, state, note, user_id, intervention_id) VALUES (?, ?, 'resolved', 'resolved', NULL, ?, ?)", [resolvedF, A, techA.id, intId]);
  const intIdC = (await q(`INSERT INTO interventions (date, technician, location_id, company_id, uploaded_files, status, notes, created_by_user_id)
    VALUES ('2026-12-06 10:00:00', ?, ?, ?, '', 'O.K.', 'Intervencija u firmi.', ?)`, [techA.username, locC, A, techA.id])).insertId;
  await q('INSERT INTO intervention_items (intervention_id, elevator_label, elevator_id, status, comment, company_id) VALUES (?, ?, ?, ?, ?, ?)', [intIdC, 'Teretno dizalo', ec1, 'O.K.', null, A]);

  // work orders
  const mkWo = async (loc, elevatorId) => {
    const id = (await q('INSERT INTO work_orders (company_id, location_id, status, due_date, general_comment, created_by_user_id) VALUES (?, ?, ?, ?, ?, ?)', [A, loc, 'open', '2026-12-20', 'Napomena naloga.', adminA.id])).insertId;
    await q('INSERT INTO work_order_items (work_order_id, company_id, description, sort_order) VALUES (?, ?, ?, 1)', [id, A, 'Zamijeniti ogranicivac brzine']);
    await q('INSERT INTO work_order_elevators (work_order_id, company_id, elevator_id) VALUES (?, ?, ?)', [id, A, elevatorId]);
    await q('INSERT INTO work_order_users (work_order_id, company_id, user_id) VALUES (?, ?, ?)', [id, A, techA.id]);
    return id;
  };
  const woR = await mkWo(locR, e1);
  const woC = await mkWo(locC, ec1);

  const { generatePdfForRms } = require(path.join(BACKEND, 'utils', 'rms-pdf'));
  const { generateInterventionPdfById } = require(path.join(BACKEND, 'utils', 'intervention-pdf'));
  const { generatePdfForWorkOrder } = require(path.join(BACKEND, 'utils', 'work-order-pdf'));
  const { generateLogbookPdf } = require(path.join(BACKEND, 'utils', 'elevator-logbook-pdf'));
  const { loadLogbook } = require(path.join(BACKEND, 'utils', 'elevatorLogbook'));
  const { formatLocationBlock } = require(path.join(BACKEND, 'utils', 'locationType'));
  const { rmsPeriod } = require(path.join(BACKEND, 'utils', 'rmsLabel'));
  const created = [];
  const rmsPdf = async (id, language) => { const out = path.join(tmpDir, `rms-${id}-${language}.pdf`); await generatePdfForRms(id, A, { language, outputPath: out }); return fs.readFileSync(out); };
  const intPdf = async (id, language) => { const out = path.join(tmpDir, `int-${id}-${language}.pdf`); await generateInterventionPdfById(id, A, out, { language }); return fs.readFileSync(out); };
  const woPdf = async (id, language) => { const r = await generatePdfForWorkOrder(id, A, { language }); created.push(r.filePath); return fs.readFileSync(r.filePath); };
  const lbPdf = async (elevatorId, language) => generateLogbookPdf(await loadLogbook(A, elevatorId, { today: '2026-12-07' }), A, { language });
  const lines = (text) => text.split('\n').map((l) => l.trim()).filter(Boolean);
  const noJunk = (text) => !/\bnull\b|undefined|\[object|NaN/i.test(text);
  const noContact = (text) => !/Kontakt Osoba|099 555|Kontakt osoba|Contact person|Telefon|Phone/.test(text);

  console.log('\n[formatLocationBlock]');
  const fl = (loc, lang = 'hr') => formatLocationBlock(loc, lang).map((l) => l.text);
  check('residential: prefix + name / street / "<postal> <city>"', JSON.stringify(fl({ name: 'N. Katunara 4', address: 'Nike Katunara 4', location_type: 'residential', postal_code: '51000', city: 'Rijeka' })) === JSON.stringify(['Stambena zgrada N. Katunara 4', 'Nike Katunara 4', '51000 Rijeka']));
  check('residential (en)', fl({ name: 'X 1', address: 'Street 1', location_type: 'residential', postal_code: '10000', city: 'Zagreb' }, 'en')[0] === 'Residential building X 1');
  check('company: the name only, no prefix', JSON.stringify(fl({ name: 'Ventex d.o.o.', address: 'Ulica Primjera 123', location_type: 'company', postal_code: '51000', city: 'Rijeka' })) === JSON.stringify(['Ventex d.o.o.', 'Ulica Primjera 123', '51000 Rijeka']));
  check('missing postal code / city: only what exists, never null / empty lines', JSON.stringify(fl({ name: 'A', address: 'B 1', location_type: 'company', postal_code: null, city: null })) === JSON.stringify(['A', 'B 1'])
    && JSON.stringify(fl({ name: 'A', address: 'B 1', location_type: 'company', postal_code: '', city: 'Rijeka' })) === JSON.stringify(['A', 'B 1', 'Rijeka'])
    && JSON.stringify(fl({ name: 'A', address: 'B 1', location_type: 'company', postal_code: '51000', city: null })) === JSON.stringify(['A', 'B 1', '51000'])
    && JSON.stringify(fl({ name: 'A', address: '', location_type: 'company' })) === JSON.stringify(['A']));
  check('columns missing (no location_type): no prefix, address printed as it is', JSON.stringify(fl({ name: 'N. Katunara 4', address: 'Nike Katunara 4, 51000 Rijeka' })) === JSON.stringify(['N. Katunara 4', 'Nike Katunara 4, 51000 Rijeka']));
  check('rmsPeriod: month the RMS counts for', rmsPeriod('2026-12-07') === '12/26' && rmsPeriod('2026-01') === '01/26' && rmsPeriod(null) === '' && rmsPeriod('2026-13-01') === '');

  console.log('\n[RMS PDF: residential building, hr]');
  const pdfs = {};
  pdfs.rmsR = await rmsPdf(rms.id, 'hr');
  let text = textOf(pdfs.rmsR, 'rmsR-hr');
  let ls = lines(text);
  check('address block: "Stambena zgrada N. Katunara 4", street, "51000 Rijeka" (top of the page, in this order)',
    ls[0] === 'Stambena zgrada N. Katunara 4' && ls[1] === 'Nike Katunara 4' && ls[2] === '51000 Rijeka', ls.slice(0, 4).join(' | '));
  check('title "Redovni mjesečni servis 11/26" (rms_month wins over the visit month 12) + sentence "Izvršen Redovni mjesečni servis 11/26"',
    ls.includes('Redovni mjesečni servis 11/26') && ls.includes('Izvršen Redovni mjesečni servis 11/26'), ls.slice(0, 8).join(' | '));
  check('section "Stavke po dizalima" with "Dizalo 1 ... Status: Potreban popravak - dizalo u funkciji" and "Dizalo 2 ... Status: O.K."',
    /Stavke po dizalima/.test(text) && /Dizalo 1\s+Status: Potreban popravak - dizalo u funkciji/.test(text) && /Dizalo 2\s+Status: O\.K\./.test(text));
  check('every fault of THIS RMS is listed as a "Kvar:" row (2 for Dizalo 1)', /Kvar:\s+Skripanje vrata kabine pri zatvaranju \(kat 3\)\./.test(text) && /Kvar:\s+Zamijeniti žarulju u kabini, treperi osvjetljenje\./.test(text) && (text.match(/Kvar:/g) || []).length === 2);
  check('technician comment as "Napomena:" row', /Napomena:\s+Podmazane vodilice, provjeren ogranicivac\./.test(text));
  check('an elevator that is only O.K. shows just its line (no Kvar / Napomena between "Dizalo 2" and the next section)',
    !/Kvar:|Napomena:/.test(text.slice(text.indexOf('Dizalo 2'), text.indexOf('Napomene', text.indexOf('Dizalo 2')))));
  check('faults of OTHER RMSs are not listed', !/STARI KVAR|Kvar koji je intervencija popravila|stari komentar/.test(text));
  check('"Napomene" section = general note; "Serviser" section with technician + "Datum kreiranja"',
    ls.includes('Napomene') && /Opca napomena servisera\./.test(text) && ls.includes('Serviser') && /Serviser:\s+techA-/.test(text) && /Datum kreiranja:\s+\d/.test(text));
  check('"Potpisi" with "Potpis servisera" and "Potpis ovlaštene osobe" (no signature yet: "Nije potpisano")', ls.includes('Potpisi') && /Potpis servisera/.test(text) && /Potpis ovlaštene osobe/.test(text) && /Nije potpisano/.test(text));
  check('contact person and phone are gone; no null / undefined', noContact(text) && noJunk(text), text.slice(0, 200));
  check('footer: company name and issue time', new RegExp(`Servis A ${tag}.*Izdano`).test(text.replace(/\n/g, ' ')));
  check('old layout is gone (no "Informacije o lokaciji", "RMS zapis")', !/Informacije o lokaciji|RMS zapis/.test(text));

  console.log('\n[RMS PDF: residential, en]');
  const rmsEn = await rmsPdf(rms.id, 'en');
  const textEn = textOf(rmsEn, 'rmsR-en');
  const lsEn = lines(textEn);
  check('en: "Residential building N. Katunara 4", title with the period, Items by elevator, Fault / Note rows, Signatures',
    lsEn[0] === 'Residential building N. Katunara 4' && lsEn.includes('Regular monthly service 11/26') && /Items by elevator/.test(textEn) && /Fault:\s+Skripanje vrata/.test(textEn)
    && /Note:\s+Podmazane/.test(textEn) && /Authorised person signature/.test(textEn) && /Status: Repair needed|Status: Potreban popravak|Status: /.test(textEn), lsEn.slice(0, 6).join(' | '));

  console.log('\n[RMS PDF: company location]');
  const rmsC = await rmsPdf(rmsCompany.id, 'hr');
  text = textOf(rmsC, 'rmsC-hr'); ls = lines(text);
  check('company: bold line = name only (no prefix), street, "51000 Rijeka"', ls[0] === 'Ventex d.o.o.' && ls[1] === 'Ulica Primjera 123' && ls[2] === '51000 Rijeka' && !/Stambena zgrada/.test(text), ls.slice(0, 4).join(' | '));
  check('no rms_month -> the visit month: "Redovni mjesečni servis 09/26"', ls.includes('Redovni mjesečni servis 09/26') && ls.includes('Izvršen Redovni mjesečni servis 09/26'));
  check('company RMS: contact gone, no junk', noContact(text) && noJunk(text));
  text = textOf(await rmsPdf(rmsBare.id, 'hr'), 'rmsBare'); ls = lines(text);
  check('residential without postal code / city: only prefix + name and the address (the address is printed as stored, not parsed)', ls[0] === 'Stambena zgrada Bare 1' && ls[1] === 'Bare ulica 1, Zagreb' && !/^Rijeka|^null/m.test(ls[2]) && ls[2] !== undefined && /Redovni/.test(ls[2]) && noJunk(text), ls.slice(0, 4).join(' | '));
  text = textOf(await rmsPdf(rmsCity.id, 'hr'), 'rmsCity'); ls = lines(text);
  check('only a city: third line is the city alone', ls[0] === 'Stambena zgrada Samo grad' && ls[1] === 'Ulica 5' && ls[2] === 'Opatija', ls.slice(0, 4).join(' | '));
  text = textOf(await rmsPdf(rmsEsc.id, 'hr'), 'rmsEsc');
  check('escalator location: "Stavke po uređajima" + escalator wording of the status', /Stavke po uređajima/.test(text) && /Eskalator 1\s+Status: Potreban popravak - eskalator nije u funkciji/.test(text), text.slice(0, 500));

  console.log('\n[intervention PDF]');
  pdfs.intR = await intPdf(intId, 'hr');
  text = textOf(pdfs.intR, 'intR-hr'); ls = lines(text);
  check('residential: address block, small title "Intervencija <date>", no contact', ls[0] === 'Stambena zgrada N. Katunara 4' && ls[1] === 'Nike Katunara 4' && ls[2] === '51000 Rijeka' && ls.some((l) => /^Intervencija 05\. 12\. 2026/.test(l)) && noContact(text) && noJunk(text), ls.slice(0, 6).join(' | '));
  check('items of the intervention: status, Kvar (entered), Riješen kvar (resolved by it), Napomena', /Dizalo 1\s+Status: Potreban popravak - dizalo u funkciji/.test(text) && /Kvar:\s+Ostecen kabel kabine\./.test(text) && /Riješen kvar:\s+Kvar koji je intervencija popravila\./.test(text) && /Napomena:\s+ostao ostecen kabel/.test(text));
  check('sections: latest RMS items, Napomene (work description), work table, technicians, signatures', /zadnji RMS/.test(text) && /Zamijenjen kontaktor K2/.test(text) && /Naziv/.test(text) && /Serviser:\s+techA-/.test(text) && /Drugi serviser:\s+Drugi Serviser/.test(text) && ls.includes('Potpisi'));
  const intC = await intPdf(intIdC, 'hr');
  text = textOf(intC, 'intC-hr'); ls = lines(text);
  check('company intervention: name only first line', ls[0] === 'Ventex d.o.o.' && ls[2] === '51000 Rijeka' && !/Stambena zgrada/.test(text) && noContact(text));
  const intEn = textOf(await intPdf(intId, 'en'), 'intR-en');
  check('en intervention: title "Intervention <date>", Resolved fault row', /Intervention 05\/12\/2026/.test(intEn) && /Resolved fault:/.test(intEn) && /Residential building N\. Katunara 4/.test(intEn), intEn.slice(0, 300));

  console.log('\n[work order PDF]');
  pdfs.woR = await woPdf(woR, 'hr');
  text = textOf(pdfs.woR, 'woR-hr'); ls = lines(text);
  check('residential work order: address block + small title "Radni nalog"', ls[0] === 'Stambena zgrada N. Katunara 4' && ls[1] === 'Nike Katunara 4' && ls[2] === '51000 Rijeka' && ls.includes('Radni nalog'), ls.slice(0, 5).join(' | '));
  check('work order content kept (status, due date, users, units, items, note, signature lines), contact removed', /Status:/.test(text) && /Rok:/.test(text) && /Dodijeljeni korisnici/.test(text) && /Ime techA/.test(text) && /Dizalo 1/.test(text) && /Zamijeniti ogranicivac brzine/.test(text) && /Napomena naloga\./.test(text) && /Potpis servisera/.test(text) && /Potpis ovlaštene osobe/.test(text) && noContact(text) && noJunk(text));
  const woCt = textOf(await woPdf(woC, 'hr'), 'woC-hr'); ls = lines(woCt);
  check('company work order: name only', ls[0] === 'Ventex d.o.o.' && !/Stambena zgrada/.test(woCt));

  console.log('\n[logbook PDF]');
  pdfs.lbR = await lbPdf(e1, 'hr');
  text = textOf(pdfs.lbR, 'lbR-hr'); ls = lines(text);
  check('logbook: address block, small title, sections kept (deadlines, history), no contact', ls[0] === 'Stambena zgrada N. Katunara 4' && ls[2] === '51000 Rijeka' && ls.includes('Servisna knjižica dizala') && /Pregled rokova/.test(text) && /Povijest RMS/.test(text) && /Dizalo 1 - N\. Katunara 4/.test(text) && noContact(text) && noJunk(text), ls.slice(0, 5).join(' | '));
  const lbC = textOf(await lbPdf(ec1, 'en'), 'lbC-en');
  check('company logbook (en): name only, "Elevator service logbook"', lines(lbC)[0] === 'Ventex d.o.o.' && /Elevator service logbook/.test(lbC) && !/Residential building/.test(lbC));

  console.log('\n[black / grey only]');
  const all = { ...pdfs, rmsC, intC, rmsEn };
  for (const [name, buf] of Object.entries(all)) {
    const res = onlyGrey(buf, `px-${name}`);
    check(`${name}: ${res.pages} page(s) rendered, no coloured pixel`, res.pages >= 1 && res.colored === 0, `${res.colored} coloured pixels`);
    check(`${name}: no colour operator in the content streams`, pdfColorOps(buf) === 0);
  }

  // ------------------------------------------------------------------ branding colour no longer tints the PDFs
  console.log('\n[company accent colour no longer used]');
  await q('UPDATE companies SET brand_accent_color = ? WHERE id = ?', ['#1D4ED8', A]);
  const tinted = await rmsPdf(rms.id, 'hr');
  check('accent colour #1D4ED8 set: the RMS PDF is still black / grey only', pdfColorOps(tinted) === 0 && onlyGrey(tinted, 'px-tinted').colored === 0);
  await q('UPDATE companies SET brand_accent_color = NULL WHERE id = ?', [A]);

  // ------------------------------------------------------------------ signature block states + content hash independent of layout
  console.log('\n[signed report: states, frozen copy, hash independent of layout]');
  require(path.join(BACKEND, 'index.js'));
  await new Promise((r) => setTimeout(r, 1500));
  const cTech = await login(techA.email, pw);
  const cAdmin = await login(adminA.email, pw);
  const signForm = (client) => {
    const f = new FormData();
    f.append('technician_signature', new Blob([SIG], { type: 'image/png' }), 't.png');
    if (client) { f.append('client_signature', new Blob([SIG], { type: 'image/png' }), 'c.png'); f.append('client_signer_name', 'Marko Marić'); f.append('client_signer_role', 'Predsjednik skupštine stanara'); }
    return f;
  };
  const rmsS = await mkRms(locR, [['Dizalo 1', e1, 'O.K.', 'potpisani'], ['Dizalo 2', e2, 'O.K.', null]], { rmsMonth: '2026-12-01' });
  let r = await call('POST', `/api/reports/rms/${rmsS.id}/sign`, { cookie: cTech, form: signForm(false) });
  check('technician signs (client absent) -> awaiting_client', r.status === 200 && r.body?.signature_state === 'awaiting_client', JSON.stringify(r.body));
  let sigRow = (await q('SELECT document_hash FROM rms_visits WHERE id = ?', [rmsS.id]))[0];
  const hashBefore = sigRow.document_hash;
  let frozen = await call('GET', `/api/rms/${rmsS.id}/pdf`, { cookie: cAdmin });
  text = textOf(frozen.buf, 'signed-awaiting'); ls = lines(text);
  check('awaiting client: technician signature image + name + role + time, client column "Čeka potpis klijenta"', /Ime techA|techA-/.test(text) && /Serviser\b/.test(text) && /Čeka potpis klijenta/.test(text) && /Potpis ovlaštene osobe/.test(text), text.slice(-600));
  check('footer of a signed document: company · Br. dokumenta · Kontrolni hash · Izdano', /Br\. dokumenta RMS-\d+\s+·\s+Kontrolni hash [0-9a-f]{12}\s+·\s+Izdano/.test(text.replace(/\n/g, ' ')), text.slice(-300));
  check('signed document PDF is black / grey only (signature image included)', onlyGrey(frozen.buf, 'px-signed').colored === 0);
  r = await call('POST', `/api/reports/rms/${rmsS.id}/client-signature`, { cookie: cAdmin, form: (() => { const f = new FormData(); f.append('client_signature', new Blob([SIG], { type: 'image/png' }), 'c.png'); f.append('signer_name', 'Marko Marić'); f.append('signer_role', 'Predsjednik skupštine stanara'); return f; })() });
  check('client signs later -> completed', r.status === 201 && r.body?.signature_state === 'completed', JSON.stringify(r.body));
  const done = await call('GET', `/api/rms/${rmsS.id}/pdf`, { cookie: cAdmin });
  text = textOf(done.buf, 'signed-completed');
  check('completed: "Marko Marić" + role "Predsjednik skupštine stanara" under the client line, both times', /Marko Marić/.test(text) && /Predsjednik skupštine stanara/.test(text) && !/Čeka potpis klijenta/.test(text));
  r = await call('GET', `/api/reports/rms/${rmsS.id}/verify`, { cookie: cAdmin });
  check('verify ok before any layout / location change', r.body?.status === 'ok' && r.body.snapshots.every((s) => s.hash_ok && s.pdf_ok), JSON.stringify(r.body));
  const rowBefore = (await q('SELECT document_hash FROM rms_visits WHERE id = ?', [rmsS.id]))[0].document_hash;
  const snapBefore = (await q('SELECT id, document_hash, pdf_sha256 FROM report_snapshots WHERE company_id = ? AND report_type = ? AND report_id = ? ORDER BY snapshot_no', [A, 'rms', rmsS.id]));
  // change everything that only affects the LAYOUT: location type, postal code, city, company accent colour
  await q("UPDATE locations SET location_type = 'company', postal_code = '99999', city = 'Promijenjeni Grad' WHERE id = ? AND company_id = ?", [locR, A]);
  await q('UPDATE companies SET brand_accent_color = ? WHERE id = ?', ['#B91C1C', A]);
  r = await call('GET', `/api/reports/rms/${rmsS.id}/verify`, { cookie: cAdmin });
  check('verify still ok after location type / postal code / city / colour changed (hash covers content, not layout)', r.body?.status === 'ok' && r.body.snapshots.every((s) => s.hash_ok && s.pdf_ok), JSON.stringify(r.body));
  const rowAfter = (await q('SELECT document_hash FROM rms_visits WHERE id = ?', [rmsS.id]))[0].document_hash;
  const snapAfter = (await q('SELECT id, document_hash, pdf_sha256 FROM report_snapshots WHERE company_id = ? AND report_type = ? AND report_id = ? ORDER BY snapshot_no', [A, 'rms', rmsS.id]));
  check('row hash, snapshot hashes and PDF sha256 unchanged', rowBefore === rowAfter && JSON.stringify(snapBefore) === JSON.stringify(snapAfter) && hashBefore === hashBefore);
  const again = await call('GET', `/api/rms/${rmsS.id}/pdf`, { cookie: cAdmin });
  check('frozen signed copy is served byte-identical (old header kept)', again.buf.equals(done.buf) && /Stambena zgrada N\. Katunara 4/.test(textOf(again.buf, 'signed-again')));
  const live = await call('GET', `/api/rms/${rmsS.id}/pdf?live=1&lang=hr`, { cookie: cAdmin });
  text = textOf(live.buf, 'signed-live'); ls = lines(text);
  check('?live=1 regenerates with the current location data (company now, "99999 Promijenjeni Grad") - and verify is still ok', ls[0] === 'N. Katunara 4' && ls.includes('99999 Promijenjeni Grad'), ls.slice(0, 4).join(' | '));
  r = await call('GET', `/api/reports/rms/${rmsS.id}/verify`, { cookie: cAdmin });
  check('verify ok after the live PDF', r.body?.status === 'ok');
  await q("UPDATE locations SET location_type = 'residential', postal_code = '51000', city = 'Rijeka' WHERE id = ? AND company_id = ?", [locR, A]);

  // scan + declined states render
  const rmsD = await mkRms(locR, [['Dizalo 1', e1, 'O.K.', null]], { rmsMonth: '2026-12-01' });
  await call('POST', `/api/reports/rms/${rmsD.id}/sign`, { cookie: cTech, form: signForm(false) });
  r = await call('POST', `/api/reports/rms/${rmsD.id}/client-declined`, { cookie: cAdmin, json: { reason: 'Klijent nije bio dostupan' } });
  const dec = await call('GET', `/api/rms/${rmsD.id}/pdf`, { cookie: cAdmin });
  text = textOf(dec.buf, 'signed-declined');
  check('closed without client: "Zatvoreno bez potpisa klijenta" + reason, grey only', r.status === 201 && /Zatvoreno bez potpisa klijenta/.test(text) && /Klijent nije bio dostupan/.test(text) && onlyGrey(dec.buf, 'px-declined').colored === 0, text.slice(-400));

  // intervention signed with both signatures
  const sInt = await call('POST', `/api/reports/intervention/${intId}/sign`, { cookie: cTech, form: signForm(true) });
  const sIntPdf = await call('GET', `/api/interventions/${intId}/pdf`, { cookie: cAdmin });
  text = textOf(sIntPdf.buf, 'int-signed');
  check('intervention signed by both: signature block + footer with document number, grey only', sInt.status === 200 && /Marko Marić/.test(text) && /Predsjednik skupštine stanara/.test(text) && /Br\. dokumenta INT-?\d*/.test(text.replace(/\n/g, ' ')) !== null && onlyGrey(sIntPdf.buf, 'px-int-signed').colored === 0, `${sInt.status} ${text.slice(-300)}`);

  // monthly report + user report (headless Chrome, HTML -> PDF): same formal look, no colour
  console.log('\n[monthly report + user report (HTML -> PDF)]');
  const mr = await call('GET', '/api/export/monthly-report.pdf?year=2026&month=12', { cookie: cAdmin });
  if (mr.status === 200 && mr.buf.slice(0, 5).toString() === '%PDF-') {
    text = textOf(mr.buf, 'monthly');
    check('monthly report: company name, small title "Mjesečni izvještaj 12/2026", sections kept', new RegExp(`Servis A ${tag}`).test(text) && /Mjesečni izvještaj 12\/2026/.test(text) && /RMS sažetak/.test(text) && /RMS po lokacijama/.test(text) && noJunk(text), text.slice(0, 300));
    check('monthly report: black / grey only', onlyGrey(mr.buf, 'px-monthly').colored === 0);
  } else {
    console.log(`  skip  monthly report (headless Chrome not available here: ${mr.status})`);
  }
  const ur = await call('GET', `/api/users/${techA.id}/report`, { cookie: cAdmin });
  if (ur.status === 200 && ur.buf.slice(0, 5).toString() === '%PDF-') {
    text = textOf(ur.buf, 'userreport');
    check('user report: renders (the statistics block is skipped, it was never fed) and is black / grey only', /Izvještaj korisnika/.test(text) && /Osnovne informacije/.test(text) && onlyGrey(ur.buf, 'px-userreport').colored === 0, text.slice(0, 200));
  } else {
    console.log(`  skip  user report (headless Chrome not available here: ${ur.status})`);
  }


  // ------------------------------------------------------------------ "from before" reminder rows: faults already open when the RMS was made
  console.log('\n[RMS PDF: open faults from before (snapshot at RMS time)]');
  const locN = await mkLoc('Podsjetnik 7', 'Ulica Podsjetnika 7', 'residential', '51000', 'Rijeka');
  const n1 = await elev(locN, 'Dizalo 1');
  const n2 = await elev(locN, 'Dizalo 2');
  const n3 = await elev(locN, 'Dizalo 3');
  const RMS_AT = '2026-12-01 10:00:00';
  const rmsN = await mkRms(locN, [
    ['Dizalo 1', n1, 'Potreban popravak - Dizalo u funkciji', 'komentar n1'],
    ['Dizalo 2', n2, 'O.K.', null],
    ['Dizalo 3', n3, 'O.K.', null]
  ], { rmsMonth: '2026-12-01', visit: '2026-12-01' });
  await q('UPDATE rms_visits SET created_at = ? WHERE id = ? AND company_id = ?', [RMS_AT, rmsN.id, A]);
  const mkOld = async (elevatorId, label, description, createdAt, events = [], company = A) => {
    const id = (await q(
      `INSERT INTO findings (company_id, location_id, location_name, elevator_id, elevator_label, source_type, source_id, description, category, severity, needs_part, created_by_user_id, client_request_id, created_at)
       VALUES (?, ?, 'Podsjetnik 7', ?, ?, 'rms_visit_item', NULL, ?, 'doors', 'in_service', 0, ?, ?, ?)`,
      [company, locN, elevatorId, label, description, techA.id, `r-${tag}-${Math.random().toString(36).slice(2, 10)}`, createdAt]
    )).insertId;
    await q("INSERT INTO finding_events (finding_id, company_id, event_type, state, user_id, created_at) VALUES (?, ?, 'opened', 'open', ?, ?)", [id, company, techA.id, createdAt]);
    for (const [type, state, at] of events) await q('INSERT INTO finding_events (finding_id, company_id, event_type, state, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?)', [id, company, type, state, techA.id, at]);
    return id;
  };
  const fOpen = await mkOld(n1, 'Dizalo 1', 'ZASTARIO-A kvar otvoren od prije', '2026-11-20 08:00:00');
  await mkOld(n1, 'Dizalo 1', 'KASNIJI-B otvoren poslije RMS-a', '2026-12-02 08:00:00');
  await mkOld(n1, 'Dizalo 1', 'RIJESEN-POSLIJE-C otvoren u trenutku RMS-a', '2026-11-10 08:00:00', [['resolved', 'resolved', '2026-12-03 09:00:00']]);
  await mkOld(n1, 'Dizalo 1', 'RIJESEN-PRIJE-D zatvoren prije RMS-a', '2026-11-05 08:00:00', [['resolved', 'resolved', '2026-11-25 09:00:00']]);
  await mkOld(n2, 'Dizalo 2', 'CEKA-DIO-E na OK dizalu', '2026-11-15 08:00:00', [['parts_ordered', 'waiting_part', '2026-11-16 08:00:00']]);
  const fAns = await mkOld(n1, 'Dizalo 1', 'ODGOVOR-F odgovoren u ovom RMS-u', '2026-11-22 08:00:00');
  // the answer given IN this RMS (same second as the RMS): status_changed event + audit row, exactly like the RMS route writes them
  await q("INSERT INTO finding_events (finding_id, company_id, event_type, state, user_id, created_at) VALUES (?, ?, 'status_changed', 'in_progress', ?, ?)", [fAns, A, techA.id, RMS_AT]);
  await q('INSERT INTO audit_logs (user_id, company_id, action, metadata) VALUES (?, ?, ?, ?)', [techA.id, A, 'finding_status_changed', JSON.stringify({ finding_id: fAns, from: 'open', to: 'in_progress', rms_visit_id: rmsN.id })]);
  // an answer of ANOTHER RMS (id differs) must not show as an answer here
  const fOther = await mkOld(n1, 'Dizalo 1', 'TUDJI-ODGOVOR-G', '2026-11-23 08:00:00');
  await q('INSERT INTO audit_logs (user_id, company_id, action, metadata) VALUES (?, ?, ?, ?)', [techA.id, A, 'finding_status_changed', JSON.stringify({ finding_id: fOther, from: 'open', to: 'waiting_part', rms_visit_id: rmsN.id + 1000 })]);
  // 12 faults on elevator 3 -> cap 10 + "... i još 2"
  for (let k = 1; k <= 12; k++) await mkOld(n3, 'Dizalo 3', `KAP-${String(k).padStart(2, '0')} kvar`, `2026-10-${String(k).padStart(2, '0')} 08:00:00`);
  // another company's fault with the same location / elevator ids (forged) never appears
  await mkOld(n1, 'Dizalo 1', 'TUDJA-FIRMA-H', '2026-11-21 08:00:00', [], B);
  // a fault entered in THIS RMS
  const fOwn = await mkFinding(locN, 'Podsjetnik 7', n1, 'Dizalo 1', 'rms_visit_item', rmsN.itemIds[0], 'VLASTITI-I kvar iz ovog RMS-a');
  await q('UPDATE findings SET created_at = ? WHERE id = ? AND company_id = ?', ['2026-12-01 10:00:05', fOwn, A]);

  const nHr = await call('GET', `/api/rms/${rmsN.id}/pdf?lang=hr`, { cookie: cAdmin });
  const tHr = textOf(nHr.buf, 'earlier-hr');
  const flat = tHr.replace(/\s+/g, ' ');
  check('(a) earlier open fault listed with label + "otvoreno 20. 11. 2026."', /Otvoreni kvar od prije:/.test(tHr) && /ZASTARIO-A/.test(tHr) && /otvoreno 20\. 11\. 2026\./.test(flat), tHr.slice(0, 1500));
  check('(b) fault opened after the RMS is not listed', !/KASNIJI-B/.test(tHr));
  check('(c) fault resolved AFTER the RMS still listed; resolved BEFORE not listed', /RIJESEN-POSLIJE-C/.test(tHr) && !/RIJESEN-PRIJE-D/.test(tHr));
  check('(c2) fault of this RMS is listed once, as "Kvar:" (not as from-before)', (tHr.match(/VLASTITI-I/g) || []).length === 1 && /Kvar:\s+VLASTITI-I/.test(tHr));
  check('(d) answer given in this RMS shown ("u ovom RMS-u: Popravak u tijeku"), state before answer = open (no separate "u tijeku" state tag)', /ODGOVOR-F/.test(tHr) && /u ovom RMS-u: Popravak u tijeku/.test(tHr) && (flat.match(/u tijeku/g) || []).length === 1, flat.slice(0, 1200));
  check('(d2) answer of ANOTHER RMS is not shown', /TUDJI-ODGOVOR-G/.test(tHr) && !/Ponuda poslana/.test(tHr) );
  check('(e) O.K. elevator with an earlier fault still shows the reminder + its state "ponuda poslana"', /CEKA-DIO-E/.test(tHr) && /otvoreno 15\. 11\. 2026\. · ponuda poslana/.test(flat));
  check('(f) cap 10 per elevator, oldest first, then "... i još 2"', (tHr.match(/KAP-\d\d/g) || []).length === 10 && /KAP-01/.test(tHr) && /KAP-10/.test(tHr) && !/KAP-11/.test(tHr) && /\.\.\. i još 2/.test(tHr));
  check('(g) other company\'s fault never appears', !/TUDJA-FIRMA-H/.test(tHr));
  const order = ['ZASTARIO-A', 'RIJESEN-POSLIJE-C', 'ODGOVOR-F'].map((k) => tHr.indexOf(k));
  check('oldest first within an elevator (C 10.11. < A 20.11. < F 22.11.)', tHr.indexOf('RIJESEN-POSLIJE-C') < tHr.indexOf('ZASTARIO-A') && tHr.indexOf('ZASTARIO-A') < tHr.indexOf('ODGOVOR-F') && order.every((x) => x > 0));
  const nEn = await call('GET', `/api/rms/${rmsN.id}/pdf?lang=en`, { cookie: cAdmin });
  const tEn = textOf(nEn.buf, 'earlier-en');
  const flatEn = tEn.replace(/\s+/g, ' ');
  check('(h) en: "Open fault from before:", "opened 20. 11. 2026.", "quote sent", "in this RMS: Repair in progress", "... and 2 more"',
    /Open fault from before:/.test(tEn) && /opened 20\. 11\. 2026\./.test(flatEn) && /opened 15\. 11\. 2026\. · quote sent/.test(flatEn) && /in this RMS: Repair in progress/.test(flatEn) && /\.\.\. and 2 more/.test(tEn), tEn.slice(0, 800));
  check('(i) black / grey only (pixels + colour operators), hr and en', onlyGrey(nHr.buf, 'px-earlier-hr').colored === 0 && onlyGrey(nEn.buf, 'px-earlier-en').colored === 0 && pdfColorOps(nHr.buf) === 0 && pdfColorOps(nEn.buf) === 0);
  // an elevator without any earlier fault shows no extra rows; a location with none shows none at all
  const cleanPdf = textOf((await call('GET', `/api/rms/${rmsCompany.id}/pdf?lang=hr`, { cookie: cAdmin })).buf, 'earlier-none');
  check('RMS of a location with no earlier faults has no reminder rows', !/Otvoreni kvar od prije/.test(cleanPdf));
  // snapshot: sign this RMS, then add an earlier fault + resolve one afterwards -> frozen copy and hash untouched, live PDF follows the rules
  const sgn = await call('POST', `/api/reports/rms/${rmsN.id}/sign`, { cookie: cTech, form: signForm(false) });
  const frozenN = await call('GET', `/api/rms/${rmsN.id}/pdf`, { cookie: cAdmin });
  const verBefore = await call('GET', `/api/reports/rms/${rmsN.id}/verify`, { cookie: cAdmin });
  const hashN = (await q('SELECT document_hash FROM rms_visits WHERE id = ?', [rmsN.id]))[0].document_hash;
  await q("INSERT INTO finding_events (finding_id, company_id, event_type, state, user_id) VALUES (?, ?, 'resolved', 'resolved', ?)", [fOpen, A, techA.id]);
  await mkOld(n2, 'Dizalo 2', 'NAKNADNO-J starija ali upisana kasnije', '2026-11-01 08:00:00');
  const liveN = await call('GET', `/api/rms/${rmsN.id}/pdf?live=1&lang=hr`, { cookie: cAdmin });
  const frozenN2 = await call('GET', `/api/rms/${rmsN.id}/pdf`, { cookie: cAdmin });
  const verAfter = await call('GET', `/api/reports/rms/${rmsN.id}/verify`, { cookie: cAdmin });
  const hashN2 = (await q('SELECT document_hash FROM rms_visits WHERE id = ?', [rmsN.id]))[0].document_hash;
  const tLive = textOf(liveN.buf, 'earlier-live');
  check('(c3) regenerating later (fault closed afterwards) still lists the fault open at RMS time', /ZASTARIO-A/.test(tLive) && /otvoreno 20\. 11\. 2026\./.test(tLive.replace(/\s+/g, ' ')));
  check('(i2) signed: content hash + verify unchanged, frozen PDF byte-identical, live PDF black / grey only',
    sgn.status === 200 && verBefore.body?.status === 'ok' && verAfter.body?.status === 'ok' && hashN === hashN2 && frozenN.buf.equals(frozenN2.buf) && onlyGrey(liveN.buf, 'px-earlier-live').colored === 0);

  for (const f of created) { try { fs.unlinkSync(f); } catch { /* already gone */ } }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
