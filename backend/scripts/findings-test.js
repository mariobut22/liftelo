#!/usr/bin/env node
/*
 * End-to-end test of the FINDINGS module (tracked defects per elevator) against a THROWAWAY MySQL/MariaDB (dev-only,
 * no extra dependencies). Loads the real backend/index.js, seeds two companies and logs in through POST /api/login.
 * Same setup/refusal rules as tenant-isolation-test.js (database "tt" / "*_test" on localhost, FRESH database with
 * liftelo.sql + ALL migrations, incl. 20261111_* and 20261113_findings.sql).
 *
 *   TENANT_TEST_DB_HOST=127.0.0.1 TENANT_TEST_DB_PORT=3461 TENANT_TEST_DB_USER=root TENANT_TEST_DB_NAME=tt \
 *   node backend/scripts/findings-test.js
 *
 * Covers: creation inside RMS / intervention requests (one transaction), idempotent replays (also concurrent), derived
 * state + lifecycle + invalid transitions, append-only, tenant isolation, role rules (viewer / technician / admin),
 * notification recipients (counts, actor excluded, language), severity vs needs_part independence, subscription lock.
 * Exit code 0 = all checks passed.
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
const PORT = Number(process.env.TENANT_TEST_PORT || 3463);
Object.assign(process.env, {
  DB_HOST: cfg.host, DB_PORT: cfg.port, DB_USER: cfg.user, DB_PASSWORD: cfg.password, DB_NAME: cfg.name,
  SESSION_SECRET: 'findings-test-secret', PORT: String(PORT), NODE_ENV: 'test', EMAIL_WORKER_ENABLED: 'false',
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const OOS = 'Potreban popravak - Dizalo nije u funkciji';
const INS = 'Potreban popravak - Dizalo u funkciji';

async function main() {
  const tag = Date.now().toString(36);
  const pw = 'Test-pass-123';
  const hash = await bcrypt.hash(pw, 4);
  const q = async (sql, params = []) => (await db.query(sql, params))[0];
  const count = async (sql, params) => Number((await q(sql, params))[0].c);

  const mkCompany = async (name) => (await q('INSERT INTO companies (name) VALUES (?)', [`${name} ${tag}`])).insertId;
  const A = await mkCompany('Find A');
  const B = await mkCompany('Find B');
  const mkUser = async (label, companyId, role, extra = {}) => {
    const email = `${label}-${tag}@find.test`;
    const r = await q(
      `INSERT INTO users (username, password, password_hash, role, full_name, company_id, email, is_active, is_verified, global_role, language)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'user', ?)`,
      [`${label}-${tag}`, hash, hash, role === 'viewer' ? 'technician' : role, label, companyId, email, extra.inactive ? 0 : 1, extra.language || null]
    );
    await q('INSERT INTO user_companies (user_id, company_id, role) VALUES (?, ?, ?)', [r.insertId, companyId, role]);
    return { id: r.insertId, email, username: `${label}-${tag}` };
  };
  const adminA = await mkUser('adminA', A, 'admin');
  const admin2A = await mkUser('admin2A', A, 'admin', { language: 'en' });
  const techA = await mkUser('techA', A, 'technician');
  const tech2A = await mkUser('tech2A', A, 'technician');
  const techOffA = await mkUser('techOffA', A, 'technician', { inactive: true });
  const viewerA = await mkUser('viewerA', A, 'viewer');
  const adminB = await mkUser('adminB', B, 'admin');
  const techB = await mkUser('techB', B, 'technician');
  const mkLocation = async (companyId, name) => (await q(
    'INSERT INTO locations (name, address, company_id) VALUES (?, ?, ?)', [name, `${name} street 1`, companyId])).insertId;
  const locA = await mkLocation(A, `FindLocA-${tag}`);
  const locA2 = await mkLocation(A, `FindLocA2-${tag}`);
  const locB = await mkLocation(B, `FindLocB-${tag}`);
  const mkElevator = async (loc, companyId, label) => (await q('INSERT INTO elevators (location_id, company_id, label) VALUES (?, ?, ?)', [loc, companyId, label])).insertId;
  const el1 = await mkElevator(locA, A, 'EL-1');
  const el2 = await mkElevator(locA, A, 'EL-2');
  const el3 = await mkElevator(locA, A, 'EL-3');
  const el4 = await mkElevator(locA2, A, 'EL-4');
  const elB = await mkElevator(locB, B, 'EL-B-1');
  for (const companyId of [A, B]) {
    await q(`INSERT INTO company_subscriptions (company_id, plan_id, status, trial_ends_at, current_period_end)
             SELECT ?, id, 'active', NULL, DATE_ADD(NOW(), INTERVAL 30 DAY) FROM subscription_plans WHERE code = 'corporate' LIMIT 1`, [companyId]).catch(() => {});
  }

  require(path.join(BACKEND, 'index.js'));
  await sleep(1500);
  const c = {
    adminA: await login(adminA.email, pw), admin2A: await login(admin2A.email, pw), techA: await login(techA.email, pw),
    tech2A: await login(tech2A.email, pw), viewerA: await login(viewerA.email, pw),
    adminB: await login(adminB.email, pw), techB: await login(techB.email, pw)
  };
  const uuid = () => require('crypto').randomUUID();
  const notifCount = (userId) => count("SELECT COUNT(*) c FROM notifications WHERE user_id = ? AND type = 'finding'", [userId]);
  const notifsOf = (userId) => q("SELECT title, message, link FROM notifications WHERE user_id = ? AND type = 'finding' ORDER BY id ASC", [userId]);

  console.log('\n[RMS visit with findings: one transaction, severity derived from the status]');
  const rid = uuid();
  const rmsBody = (loc, id, findings, items) => ({
    location_id: loc, visit_date: '2026-11-06', client_request_id: id,
    items: items || [
      { elevator_label: 'EL-1', status: OOS, comment: 'x' },
      { elevator_label: 'EL-2', status: INS },
      { elevator_label: 'EL-3', status: 'O.K.' }
    ],
    findings
  });
  const f1 = { elevator_label: 'EL-1', description: 'Cabin door does not close', category: 'doors', needs_part: true, part_note: 'door roller set' };
  const f2 = { elevator_label: 'EL-2', description: 'Noisy drive', category: 'drive_machine', needs_part: true, part_note: 'bearing' };
  const r1 = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsBody(locA, rid, [f1, f2]) });
  check('RMS with 2 findings -> 201', r1.status === 201 && r1.body?.id > 0, JSON.stringify(r1));
  await sleep(700);
  const rows = await q('SELECT * FROM findings WHERE company_id = ? ORDER BY id ASC', [A]);
  check('2 findings stored', rows.length === 2, String(rows.length));
  const byLabel = Object.fromEntries(rows.map((r) => [r.elevator_label, r]));
  check('EL-1 out_of_service, EL-2 in_service (derived from the repair status)', byLabel['EL-1']?.severity === 'out_of_service' && byLabel['EL-2']?.severity === 'in_service');
  check('elevator_id resolved from the label', byLabel['EL-1']?.elevator_id === el1 && byLabel['EL-2']?.elevator_id === el2);
  check('source = rms_visit_item with the item id', byLabel['EL-1']?.source_type === 'rms_visit_item'
    && (await count('SELECT COUNT(*) c FROM rms_visit_items WHERE id = ? AND company_id = ? AND visit_id = ?', [byLabel['EL-1'].source_id, A, r1.body.id])) === 1);
  check('needs_part + part_note stored, creator = acting technician, location snapshot',
    byLabel['EL-1'].needs_part === 1 && byLabel['EL-1'].part_note === 'door roller set' && byLabel['EL-1'].created_by_user_id === techA.id && byLabel['EL-1'].location_name === `FindLocA-${tag}`);
  check('one "opened" event per finding', await count("SELECT COUNT(*) c FROM finding_events WHERE company_id = ? AND event_type = 'opened' AND state = 'open'", [A]) === 2);
  const fOos = byLabel['EL-1'].id;
  const fIns = byLabel['EL-2'].id;

  console.log('\n[idempotent replay: same client_request_id -> still one visit and one set of findings]');
  const r2 = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsBody(locA, rid, [f1, f2]) });
  check('replay -> 200 duplicate, same visit id', r2.status === 200 && r2.body?.duplicate === true && r2.body?.id === r1.body.id, JSON.stringify(r2));
  await sleep(300);
  check('still exactly 2 findings and 2 events', await count('SELECT COUNT(*) c FROM findings WHERE company_id = ?', [A]) === 2
    && await count('SELECT COUNT(*) c FROM finding_events WHERE company_id = ?', [A]) === 2);
  const rid2 = uuid();
  const burst = await Promise.all(Array.from({ length: 5 }, () => api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsBody(locA, rid2, [f1], [{ elevator_label: 'EL-1', status: OOS }]) })));
  check('concurrent replays: all succeed, one id', burst.every((r) => [200, 201].includes(r.status)) && new Set(burst.map((r) => r.body?.id)).size === 1, JSON.stringify(burst.map((r) => r.status)));
  await sleep(500);
  check('concurrent replays created exactly one visit and one finding',
    await count('SELECT COUNT(*) c FROM rms_visits WHERE company_id = ? AND client_request_id = ?', [A, rid2]) === 1
    && await count("SELECT COUNT(*) c FROM findings WHERE company_id = ? AND source_id IN (SELECT id FROM rms_visit_items WHERE visit_id = ? AND company_id = ?)", [A, burst.find((r) => r.body?.id).body.id, A]) === 1);

  console.log('\n[validation: nothing is stored on a bad request]');
  const visitsBefore = await count('SELECT COUNT(*) c FROM rms_visits WHERE company_id = ?', [A]);
  const findingsBefore = await count('SELECT COUNT(*) c FROM findings WHERE company_id = ?', [A]);
  let r = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsBody(locA, uuid(), [{ elevator_label: 'EL-3', description: 'ok item cannot have one' }]) });
  check('finding for an O.K. item -> 400 finding_requires_repair_status', r.status === 400 && r.body?.code === 'finding_requires_repair_status', JSON.stringify(r));
  r = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsBody(locA, uuid(), [{ elevator_label: 'EL-1', description: '   ' }]) });
  check('empty description -> 400 finding_description_required', r.status === 400 && r.body?.code === 'finding_description_required', JSON.stringify(r));
  r = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsBody(locA, uuid(), [{ elevator_label: 'EL-1', description: 'x', category: 'nope' }]) });
  check('unknown category -> 400', r.status === 400 && r.body?.code === 'invalid_request');
  r = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsBody(locA, uuid(), Array.from({ length: 51 }, (_, i) => ({ elevator_label: 'EL-1', description: `f${i}` }))) });
  check('more than 50 findings in one request (even for one elevator) -> 400', r.status === 400, JSON.stringify(r));
  r = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsBody(locA, uuid(), [{ elevator_label: 'EL-1', description: 'a' }, { elevator_label: 'EL-1', description: '  ' }]) });
  check('a second finding of the same elevator still needs a description -> 400', r.status === 400 && r.body?.code === 'finding_description_required', JSON.stringify(r));
  r = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsBody(locA, uuid(), [{ elevator_label: 'EL-1', description: 'a' }, { elevator_label: 'EL-3', description: 'b' }]) });
  check('second finding for an elevator WITHOUT repair status -> 400 finding_requires_repair_status', r.status === 400 && r.body?.code === 'finding_requires_repair_status', JSON.stringify(r));
  r = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsBody(locA, uuid(), 'not-an-array') });
  check('findings not an array -> 400', r.status === 400);
  r = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsBody(locB, uuid(), [f1]) });
  check("company B's location in A's request -> 404 location_not_found", r.status === 404 && r.body?.code === 'location_not_found');
  check('no visit and no finding was stored by the bad requests',
    await count('SELECT COUNT(*) c FROM rms_visits WHERE company_id = ?', [A]) === visitsBefore && await count('SELECT COUNT(*) c FROM findings WHERE company_id = ?', [A]) === findingsBefore);
  r = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsBody(locA, uuid(), undefined, [{ elevator_label: 'EL-3', status: 'O.K.' }]) });
  check('RMS without findings still works (201)', r.status === 201);

  console.log('\n[notifications: recipients per rule, actor excluded, recipient language]');
  // r1: EL-1 out_of_service -> admins + technicians; EL-2 in_service -> admins only; actor techA excluded.
  // The concurrent-burst visit (rid2) added one more out_of_service finding.
  const nAdminA = await notifsOf(adminA.id);
  const nAdmin2 = await notifsOf(admin2A.id);
  check('adminA and admin2A: 3 notifications each (2 findings of the first visit + 1 of the burst visit)', nAdminA.length === 3 && nAdmin2.length === 3, `${nAdminA.length}/${nAdmin2.length}`);
  check('tech2A: only the out_of_service findings (2)', await notifCount(tech2A.id) === 2, String(await notifCount(tech2A.id)));
  check('in_service finding did NOT notify technicians (tech2A has no notification linking to it)',
    !(await notifsOf(tech2A.id)).some((n) => n.link === `/dashboard/findings?id=${fIns}`));
  check('actor techA got none', await notifCount(techA.id) === 0);
  check('viewer, inactive technician and company B users got none',
    await notifCount(viewerA.id) === 0 && await notifCount(techOffA.id) === 0 && await notifCount(adminB.id) === 0 && await notifCount(techB.id) === 0);
  check('link opens the finding', nAdminA.some((n) => n.link === `/dashboard/findings?id=${fOos}`) && nAdminA.some((n) => n.link === `/dashboard/findings?id=${fIns}`));
  check('admin2A (en) gets English text, adminA (no language, company default hr) Croatian text',
    nAdmin2.some((n) => /out of service/i.test(n.title)) && nAdminA.some((n) => /nije u funkciji/i.test(n.title)), JSON.stringify([nAdmin2[0], nAdminA[0]]));
  check('no e-mail was queued for findings', await count("SELECT COUNT(*) c FROM email_outbox WHERE company_id = ? AND type LIKE 'notification_finding%'", [A]) === 0);

  console.log('\n[severity and needs_part are independent: in_service + needs_part]');
  r = await api('GET', '/api/findings?state=open&needs_part=1', { cookie: c.adminA });
  const toOrderIds = (r.body?.items || []).map((i) => i.id);
  check('in_service + needs_part is in the "to order" list', toOrderIds.includes(fIns) && toOrderIds.includes(fOos), JSON.stringify(toOrderIds));
  let sm = await api('GET', '/api/findings/summary', { cookie: c.adminA });
  check('summary counts: open 3, out_of_service 2, in_service 1, needs_part 3, to_order 3 (urgent is NOT inflated)',
    sm.body.open === 3 && sm.body.out_of_service === 2 && sm.body.in_service === 1 && sm.body.needs_part === 3 && sm.body.to_order === 3 && sm.body.waiting_part === 0, JSON.stringify(sm.body));
  const m1 = await api('POST', '/api/findings', { cookie: c.techA, json: { location_id: locA, elevator_id: el3, description: 'Worn guide shoes, lift runs', severity: 'in_service', category: 'car', needs_part: true, part_note: 'guide shoes', client_request_id: uuid() } });
  check('manual in_service finding with needs_part -> 201', m1.status === 201, JSON.stringify(m1));
  await sleep(500);
  check('manual in_service finding notified admins only (adminA 4, admin2A 4, tech2A unchanged at 2)', await notifCount(adminA.id) === 4 && await notifCount(admin2A.id) === 4 && await notifCount(tech2A.id) === 2, `${await notifCount(adminA.id)}/${await notifCount(tech2A.id)}`);
  const m2 = await api('POST', '/api/findings', { cookie: c.adminA, json: { location_id: locA2, elevator_id: el4, description: 'Cosmetic: scratched panel', severity: 'recommendation', client_request_id: uuid() } });
  await sleep(500);
  check('manual recommendation by admin -> 201; only the OTHER admin is notified (actor excluded, no technicians)', m2.status === 201 && await notifCount(adminA.id) === 4 && await notifCount(admin2A.id) === 5 && await notifCount(tech2A.id) === 2, `${await notifCount(adminA.id)}/${await notifCount(admin2A.id)}/${await notifCount(tech2A.id)}`);
  sm = await api('GET', '/api/findings/summary', { cookie: c.adminA });
  check('summary after manual adds: open 5, out_of_service 2, in_service 2, recommendation 1, needs_part 4',
    sm.body.open === 5 && sm.body.out_of_service === 2 && sm.body.in_service === 2 && sm.body.recommendation === 1 && sm.body.needs_part === 4, JSON.stringify(sm.body));
  check('summary has oldest_days (number)', typeof sm.body.oldest_days === 'number');

  console.log('\n[intervention with findings (multipart), idempotent]');
  const iid = uuid();
  const intForm = (id, items, findings) => {
    const f = new FormData();
    f.append('technician', techA.username);
    f.append('location', `FindLocA2-${tag}`);
    f.append('date', '2026-11-06');
    f.append('notes', 'finding test');
    f.append('status', 'NIJE RIJEŠENO');
    f.append('elevator_items', JSON.stringify(items));
    if (findings !== undefined) f.append('findings', typeof findings === 'string' ? findings : JSON.stringify(findings));
    if (id) f.append('client_request_id', id);
    return f;
  };
  const items4 = [{ elevator_label: 'EL-4', status: OOS, comment: '' }];
  const i1 = await api('POST', '/api/interventions', { cookie: c.techA, form: intForm(iid, items4, [{ elevator_label: 'EL-4', description: 'Stuck between floors', category: 'safety_devices' }]) });
  check('intervention with finding -> 200', i1.status === 200 && i1.body?.id > 0, JSON.stringify(i1));
  const i2 = await api('POST', '/api/interventions', { cookie: c.techA, form: intForm(iid, items4, [{ elevator_label: 'EL-4', description: 'Stuck between floors', category: 'safety_devices' }]) });
  check('replay -> 200 duplicate', i2.status === 200 && i2.body?.duplicate === true && i2.body?.id === i1.body.id);
  await sleep(500);
  const intFindings = await q("SELECT * FROM findings WHERE company_id = ? AND source_type = 'intervention'", [A]);
  check('exactly one intervention finding (source_id = intervention, severity out_of_service, elevator resolved)',
    intFindings.length === 1 && intFindings[0].source_id === i1.body.id && intFindings[0].severity === 'out_of_service' && intFindings[0].elevator_id === el4 && intFindings[0].location_name === `FindLocA2-${tag}`);
  const visitsInt = await count('SELECT COUNT(*) c FROM interventions WHERE company_id = ?', [A]);
  r = await api('POST', '/api/interventions', { cookie: c.techA, form: intForm(uuid(), [{ elevator_label: 'EL-4', status: 'O.K.' }], [{ elevator_label: 'EL-4', description: 'x' }]) });
  check('intervention finding without repair item -> 400, no intervention stored', r.status === 400 && r.body?.code === 'finding_requires_repair_status' && await count('SELECT COUNT(*) c FROM interventions WHERE company_id = ?', [A]) === visitsInt, JSON.stringify(r));

  console.log('\n[manual POST /api/findings: roles, validation, idempotency]');
  const mid = uuid();
  const manual = { location_id: locA, elevator_id: el1, description: 'Manual note', severity: 'in_service', client_request_id: mid };
  r = await api('POST', '/api/findings', { cookie: c.viewerA, json: manual });
  check('viewer -> 403 viewer_read_only', r.status === 403 && r.body?.code === 'viewer_read_only');
  r = await api('POST', '/api/findings', { cookie: c.techA, json: manual });
  const first = r;
  r = await api('POST', '/api/findings', { cookie: c.techA, json: manual });
  check('technician: 201, replay -> 200 duplicate same id', first.status === 201 && r.status === 200 && r.body?.duplicate === true && r.body?.id === first.body?.id, JSON.stringify([first.status, r.status]));
  check('one finding for that client_request_id', await count('SELECT COUNT(*) c FROM findings WHERE company_id = ? AND client_request_id = ?', [A, mid]) === 1);
  r = await api('POST', '/api/findings', { cookie: c.techA, json: { ...manual, client_request_id: uuid(), description: '' } });
  check('missing description -> 400 finding_description_required', r.status === 400 && r.body?.code === 'finding_description_required');
  r = await api('POST', '/api/findings', { cookie: c.techA, json: { ...manual, client_request_id: uuid(), severity: 'catastrophic' } });
  check('invalid severity -> 400', r.status === 400);
  r = await api('POST', '/api/findings', { cookie: c.techA, json: { ...manual, client_request_id: uuid(), location_id: locB } });
  check("other company's location -> 404 location_not_found", r.status === 404 && r.body?.code === 'location_not_found');
  r = await api('POST', '/api/findings', { cookie: c.techA, json: { ...manual, client_request_id: uuid(), elevator_id: elB } });
  check("other company's elevator -> 404 elevator_not_found", r.status === 404 && r.body?.code === 'elevator_not_found');
  r = await api('POST', '/api/findings', { cookie: c.techA, json: { ...manual, client_request_id: uuid(), location_id: locA2, elevator_id: el1 } });
  check('elevator of a different location of the same company -> 404', r.status === 404);
  r = await api('POST', '/api/findings', { json: manual });
  check('anonymous -> 401', r.status === 401);

  console.log('\n[list / filters / detail]');
  r = await api('GET', '/api/findings', { cookie: c.techA });
  const list = r.body?.items || [];
  check('list works for technician; total matches', r.status === 200 && r.body.total === list.length && list.length >= 6, JSON.stringify(r.body).slice(0, 200));
  const ranks = list.map((i) => ({ out_of_service: 0, in_service: 1, recommendation: 2 }[i.severity]));
  check('sorted by severity (out_of_service first)', ranks.every((v, i) => i === 0 || ranks[i - 1] <= v), JSON.stringify(ranks));
  const oosSorted = list.filter((i) => i.severity === 'out_of_service').map((i) => i.id);
  check('same severity: oldest first', oosSorted.every((v, i) => i === 0 || oosSorted[i - 1] < v));
  check('items carry derived state, days_open, location name, elevator label', list.every((i) => i.state === 'open' && typeof i.days_open === 'number' && i.location_name && i.elevator_label));
  r = await api('GET', '/api/findings?severity=out_of_service', { cookie: c.viewerA });
  check('severity filter (viewer may read)', r.status === 200 && r.body.items.length === 3 && r.body.items.every((i) => i.severity === 'out_of_service'));
  r = await api('GET', `/api/findings?location_id=${locA2}`, { cookie: c.adminA });
  check('location filter', r.body.items.length === 2 && r.body.items.every((i) => i.location_id === locA2));
  r = await api('GET', `/api/findings?elevator_id=${el1}`, { cookie: c.adminA });
  check('elevator filter', r.body.items.length >= 2 && r.body.items.every((i) => i.elevator_id === el1));
  r = await api('GET', '/api/findings?limit=2&offset=1', { cookie: c.adminA });
  check('limit/offset', r.body.items.length === 2 && r.body.limit === 2 && r.body.offset === 1);
  r = await api('GET', '/api/findings?state=bogus', { cookie: c.adminA });
  check('invalid state filter -> 400', r.status === 400);
  r = await api('GET', `/api/findings?state=all&source_type=intervention&source_id=${i1.body.id}`, { cookie: c.viewerA });
  check('source filter: findings raised from one intervention (viewer may read)', r.status === 200 && r.body.items.length === 1 && r.body.items[0].source_type === 'intervention' && r.body.items[0].source_id === i1.body.id, JSON.stringify(r.body).slice(0, 200));
  r = await api('GET', `/api/findings?state=all&source_type=intervention&source_id=${i1.body.id}`, { cookie: c.adminB });
  check('source filter never crosses companies', r.status === 200 && r.body.items.length === 0 && r.body.total === 0);
  r = await api('GET', '/api/findings?source_type=bogus', { cookie: c.adminA });
  check('invalid source_type -> 400', r.status === 400 && r.body?.code === 'invalid_request');
  r = await api('GET', '/api/findings?source_id=abc', { cookie: c.adminA });
  check('invalid source_id -> 400', r.status === 400 && r.body?.code === 'invalid_request');
  r = await api('GET', `/api/findings/${fOos}`, { cookie: c.techA });
  check('detail has events history (opened), creator name', r.status === 200 && r.body.events.length === 1 && r.body.events[0].event_type === 'opened' && r.body.created_by_name === 'techA', JSON.stringify(r.body).slice(0, 300));
  check('detail events carry nullable intervention_id / work_order_id (step 2 ready)', 'intervention_id' in r.body.events[0] && 'work_order_id' in r.body.events[0]);

  console.log('\n[lifecycle: derived state, role rules, invalid transitions, notifications]');
  const ev = (cookie, id, body) => api('POST', `/api/findings/${id}/events`, { cookie, json: body });
  const stateOf = async (id) => (await api('GET', `/api/findings/${id}`, { cookie: c.adminA })).body.state;
  r = await ev(c.techA, fOos, { event_type: 'status_changed', state: 'in_progress' });
  check('technician cannot change state -> 403 findings_admin_only', r.status === 403 && r.body?.code === 'findings_admin_only');
  r = await ev(c.techA, fOos, { event_type: 'resolved' });
  check('technician cannot resolve -> 403', r.status === 403);
  r = await ev(c.techA, fOos, { event_type: 'parts_ordered' });
  check('technician cannot mark parts ordered -> 403', r.status === 403);
  r = await ev(c.viewerA, fOos, { event_type: 'comment', note: 'hi' });
  check('viewer cannot comment -> 403 viewer_read_only', r.status === 403 && r.body?.code === 'viewer_read_only');
  r = await ev(c.techA, fOos, { event_type: 'comment', note: 'Parts photographed' });
  check('technician comment -> 201, state unchanged', r.status === 201 && await stateOf(fOos) === 'open');
  r = await ev(c.techA, fOos, { event_type: 'comment', note: '  ' });
  check('comment without text -> 400 finding_note_required', r.status === 400 && r.body?.code === 'finding_note_required');
  r = await ev(c.adminA, fOos, { event_type: 'bogus' });
  check('unknown event type -> 400', r.status === 400);

  r = await ev(c.adminA, fOos, { event_type: 'status_changed', state: 'in_progress', note: 'tech on the way' });
  check('admin: open -> in_progress', r.status === 201 && await stateOf(fOos) === 'in_progress');
  r = await ev(c.adminA, fOos, { event_type: 'status_changed', state: 'in_progress' });
  check('same state again -> 409 invalid_finding_transition', r.status === 409 && r.body?.code === 'invalid_finding_transition');
  r = await ev(c.adminA, fOos, { event_type: 'status_changed', state: 'resolved' });
  check('status_changed cannot set resolved (use the resolved event) -> 409', r.status === 409);
  r = await ev(c.adminA, fOos, { event_type: 'reopened' });
  check('reopen a not-resolved finding -> 409', r.status === 409);
  const notifBefore = { tech2A: await notifCount(tech2A.id), techA: await notifCount(techA.id), adminA: await notifCount(adminA.id), admin2A: await notifCount(admin2A.id) };
  r = await ev(c.adminA, fOos, { event_type: 'parts_ordered', note: 'ordered at supplier X' });
  check('admin: parts_ordered -> state waiting_part', r.status === 201 && await stateOf(fOos) === 'waiting_part');
  await sleep(500);
  check('parts_ordered notified creator (techA) + other admin, NOT the actor, not other technicians',
    await notifCount(techA.id) === notifBefore.techA + 1 && await notifCount(admin2A.id) === notifBefore.admin2A + 1
    && await notifCount(adminA.id) === notifBefore.adminA && await notifCount(tech2A.id) === notifBefore.tech2A);
  r = await ev(c.adminA, fOos, { event_type: 'parts_ordered' });
  check('parts_ordered twice in a row -> 409 parts_already_ordered', r.status === 409 && r.body?.code === 'parts_already_ordered');
  let one = (await api('GET', `/api/findings/${fOos}`, { cookie: c.adminA })).body;
  check('detail: parts_ordered flag + timestamp', one.parts_ordered === true && Boolean(one.parts_ordered_at));
  sm = await api('GET', '/api/findings/summary', { cookie: c.adminA });
  check('summary: waiting_part 1, to_order down by one (needs_part unchanged), out_of_service still 3 (not resolved)', sm.body.waiting_part === 1 && sm.body.to_order === 3 && sm.body.needs_part === 4 && sm.body.out_of_service === 3, JSON.stringify(sm.body));
  r = await api('GET', '/api/findings?needs_part=1&parts_ordered=0', { cookie: c.adminA });
  check('to-order list (needs_part, not ordered) no longer has it', !r.body.items.some((i) => i.id === fOos));

  const nBeforeRes = { tech2A: await notifCount(tech2A.id), techA: await notifCount(techA.id), adminA: await notifCount(adminA.id), admin2A: await notifCount(admin2A.id) };
  r = await ev(c.admin2A, fOos, { event_type: 'resolved', note: 'door roller replaced' });
  check('admin2A: resolved', r.status === 201 && await stateOf(fOos) === 'resolved');
  await sleep(500);
  check('resolved notified creator (techA) + other admin (adminA), NOT the actor (admin2A)',
    await notifCount(techA.id) === nBeforeRes.techA + 1 && await notifCount(adminA.id) === nBeforeRes.adminA + 1
    && await notifCount(admin2A.id) === nBeforeRes.admin2A && await notifCount(tech2A.id) === nBeforeRes.tech2A);
  one = (await api('GET', `/api/findings/${fOos}`, { cookie: c.adminA })).body;
  check('resolved finding: resolved_at set, state resolved', one.state === 'resolved' && Boolean(one.resolved_at));
  r = await ev(c.adminA, fOos, { event_type: 'resolved', note: 'closed for test reasons' });
  check('resolve twice -> 409', r.status === 409);
  r = await ev(c.adminA, fOos, { event_type: 'status_changed', state: 'open' });
  check('status_changed from resolved -> 409', r.status === 409);
  r = await ev(c.adminA, fOos, { event_type: 'parts_ordered' });
  check('parts_ordered on resolved -> 409', r.status === 409);
  r = await ev(c.techA, fOos, { event_type: 'comment', note: 'Verified on site' });
  check('technician can still comment on a resolved finding', r.status === 201 && await stateOf(fOos) === 'resolved');
  r = await api('GET', '/api/findings', { cookie: c.adminA });
  check('resolved finding leaves the default (open) list', !r.body.items.some((i) => i.id === fOos));
  r = await api('GET', '/api/findings?state=all', { cookie: c.adminA });
  const allItems = r.body.items;
  check('state=all contains it, resolved sorted last', allItems.some((i) => i.id === fOos) && allItems[allItems.length - 1].state === 'resolved');
  r = await api('GET', '/api/findings?state=resolved', { cookie: c.adminA });
  check('state=resolved filter', r.body.items.length === 1 && r.body.items[0].id === fOos);
  sm = await api('GET', '/api/findings/summary', { cookie: c.adminA });
  check('summary: resolved no longer counted (out_of_service 2, open 6)', sm.body.out_of_service === 2 && sm.body.open === 6 && sm.body.waiting_part === 0, JSON.stringify(sm.body));
  r = await ev(c.adminA, fOos, { event_type: 'reopened', note: 'broke again' });
  check('admin reopens a resolved finding -> open', r.status === 201 && await stateOf(fOos) === 'open');
  one = (await api('GET', `/api/findings/${fOos}`, { cookie: c.adminA })).body;
  check('history is complete and ordered (opened, comment, status_changed, parts_ordered, resolved, comment, reopened)',
    one.events.map((e) => e.event_type).join(',') === 'opened,comment,status_changed,parts_ordered,resolved,comment,reopened', one.events.map((e) => e.event_type).join(','));
  check('events record the acting user', one.events.find((e) => e.event_type === 'resolved').user_id === admin2A.id);
  check('admin state changes are audit-logged (status_changed, parts_ordered, resolved, reopened); comments are not',
    await count("SELECT COUNT(*) c FROM audit_logs WHERE company_id = ? AND action IN ('finding_status_changed','finding_parts_ordered','finding_resolved','finding_reopened')", [A]) >= 4
    && await count("SELECT COUNT(*) c FROM audit_logs WHERE company_id = ? AND action = 'finding_comment'", [A]) === 0);
  // concurrency: two admins resolve at the same time -> exactly one wins
  const race = await Promise.all([ev(c.adminA, fIns, { event_type: 'resolved', note: 'closed for test reasons' }), ev(c.admin2A, fIns, { event_type: 'resolved', note: 'closed for test reasons' })]);
  check('two simultaneous resolves: one 201, one 409', race.map((x) => x.status).sort().join() === '201,409', JSON.stringify(race.map((x) => x.status)));

  console.log('\n[append-only]');
  const src = ['routes/findings.js', 'utils/findings.js', 'routes/rms-visits.js', 'routes/interventions.js']
    .map((f) => fs.readFileSync(path.join(BACKEND, f), 'utf8')).join('\n');
  check('no UPDATE / DELETE of findings or finding_events anywhere in the code', !/UPDATE\s+findings|UPDATE\s+finding_events|DELETE\s+FROM\s+findings|DELETE\s+FROM\s+finding_events/i.test(src));
  r = await api('PUT', `/api/findings/${fOos}`, { cookie: c.adminA, json: { description: 'edited' } });
  const r404 = await api('DELETE', `/api/findings/${fOos}`, { cookie: c.adminA });
  check('PUT / DELETE routes do not exist', [404, 405].includes(r.status) && [404, 405].includes(r404.status), `${r.status}/${r404.status}`);
  const row0 = (await q('SELECT description, severity, needs_part FROM findings WHERE id = ?', [fOos]))[0];
  check('finding row unchanged by the whole lifecycle', row0.description === 'Cabin door does not close' && row0.severity === 'out_of_service' && row0.needs_part === 1);
  check('the findings table has no state column (state is derived)', await count("SELECT COUNT(*) c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'findings' AND COLUMN_NAME IN ('state','status')", []) === 0);

  console.log('\n[tenant isolation]');
  r = await api('GET', '/api/findings?state=all', { cookie: c.adminB });
  check('company B sees none of As findings', r.status === 200 && r.body.items.length === 0 && r.body.total === 0);
  sm = await api('GET', '/api/findings/summary', { cookie: c.adminB });
  check('company B summary is empty', sm.body.open === 0 && sm.body.oldest_days === null);
  r = await api('GET', `/api/findings/${fOos}`, { cookie: c.adminB });
  check("company B cannot read A's finding -> 404", r.status === 404 && r.body?.code === 'finding_not_found');
  const eventsBefore = await count('SELECT COUNT(*) c FROM finding_events WHERE company_id = ?', [A]);
  for (const type of ['resolved', 'comment', 'parts_ordered', 'reopened']) {
    r = await ev(c.adminB, fOos, { event_type: type, note: 'valid note' });
    check(`company B admin cannot add "${type}" to A's finding -> 404`, r.status === 404 && r.body?.code === 'finding_not_found');
  }
  r = await ev(c.techB, fOos, { event_type: 'comment', note: 'x' });
  check("company B technician cannot comment on A's finding -> 404", r.status === 404);
  check('nothing was inserted by company B', await count('SELECT COUNT(*) c FROM finding_events WHERE company_id = ?', [A]) === eventsBefore && await count('SELECT COUNT(*) c FROM finding_events WHERE company_id = ?', [B]) === 0);
  r = await api('GET', `/api/findings?elevator_id=${el1}&location_id=${locA}`, { cookie: c.adminB });
  check("filtering by A's elevator/location id as B returns nothing", r.body.items.length === 0);
  r = await api('POST', '/api/findings', { cookie: c.adminB, json: { location_id: locA, elevator_id: el1, description: 'x' } });
  check("B cannot create a finding on A's location -> 404", r.status === 404);
  r = await api('POST', '/api/findings', { cookie: c.adminB, json: { location_id: locB, elevator_id: elB, description: 'B own finding', severity: 'in_service', client_request_id: mid } });
  check('B re-using the client_request_id of A gets its OWN finding', r.status === 201 && r.body.id !== first.body.id, JSON.stringify(r));
  check('company B findings stored under company B only', await count('SELECT COUNT(*) c FROM findings WHERE company_id = ?', [B]) === 1);
  const mem = await api('POST', '/api/rms-visits', { cookie: c.techB, json: { location_id: locB, visit_date: '2026-11-06', items: [{ elevator_label: 'EL-B-1', status: INS }], findings: [{ elevator_label: 'EL-B-1', description: 'B rms finding' }] } });
  check('B RMS with finding works and lands in B', mem.status === 201 && await count('SELECT COUNT(*) c FROM findings WHERE company_id = ?', [B]) === 2);

  console.log('\n[visibility: by-location summary, QR landing open faults, "fixed" reports from an intervention]');
  const locT = await mkLocation(A, `FindLocT-${tag}`);
  const locT2 = await mkLocation(A, `FindLocT2-${tag}`);
  const elT1 = await mkElevator(locT, A, 'T-1');
  const elT2 = await mkElevator(locT, A, 'T-2');
  const elT3 = await mkElevator(locT2, A, 'T-3');
  const mkF = async (cookie, loc, el, description, severity, extra = {}) =>
    (await api('POST', '/api/findings', { cookie, json: { location_id: loc, elevator_id: el, description, severity, ...extra } })).body.id;
  const tOos = await mkF(c.adminA, locT, elT1, 'T1 out of service fault', 'out_of_service', { category: 'doors', needs_part: true, part_note: 'roller' });
  const tIns = await mkF(c.adminA, locT, elT1, 'T1 in service fault', 'in_service', { category: 'car' });
  const tRec = await mkF(c.adminA, locT, elT2, 'T2 recommendation', 'recommendation');
  const tOther = await mkF(c.adminA, locT2, elT3, 'T3 other location', 'in_service', { needs_part: true });
  const tResolved = await mkF(c.adminA, locT, elT2, 'T2 old fixed fault', 'out_of_service');
  await ev(c.adminA, tResolved, { event_type: 'resolved', note: 'closed for test reasons' });
  const tB = await mkF(c.adminB, locB, elB, 'B only fault', 'out_of_service');

  r = await api('GET', '/api/findings/by-location', { cookie: c.adminA });
  const byLoc = Object.fromEntries((r.body.items || []).map((x) => [x.location_id, x]));
  check('by-location -> 200 with an items array', r.status === 200 && Array.isArray(r.body.items), JSON.stringify(r));
  check('location T: 3 open (resolved one not counted), 1 out_of_service, 1 in_service, 1 recommendation, 1 to order',
    byLoc[locT]?.open === 3 && byLoc[locT].out_of_service === 1 && byLoc[locT].in_service === 1 && byLoc[locT].recommendation === 1
    && byLoc[locT].needs_part === 1 && byLoc[locT].to_order === 1 && byLoc[locT].oldest_days === 0, JSON.stringify(byLoc[locT]));
  check('location T2: 1 open in_service, needs part', byLoc[locT2]?.open === 1 && byLoc[locT2].out_of_service === 0 && byLoc[locT2].to_order === 1);
  check("by-location holds only company A's locations (no B location)", !byLoc[locB] && Object.keys(byLoc).every((k) => [locA, locA2, locT, locT2].includes(Number(k))), JSON.stringify(Object.keys(byLoc)));
  await ev(c.adminA, tOos, { event_type: 'parts_ordered' });
  r = await api('GET', '/api/findings/by-location', { cookie: c.techA });
  check('technician reads by-location; after parts_ordered to_order drops to 0 but needs_part stays', r.status === 200 && r.body.items.find((x) => x.location_id === locT)?.to_order === 0 && r.body.items.find((x) => x.location_id === locT).needs_part === 1);
  r = await api('GET', '/api/findings/by-location', { cookie: c.viewerA });
  check('viewer reads by-location (read-only)', r.status === 200);
  r = await api('GET', '/api/findings/by-location', { cookie: c.adminB });
  check('company B sees only its own location', r.status === 200 && r.body.items.length === 1 && r.body.items[0].location_id === locB && r.body.items[0].open === 3, JSON.stringify(r.body));
  r = await api('GET', '/api/findings/by-location');
  check('anonymous by-location -> 401', r.status === 401);
  await ev(c.adminA, tRec, { event_type: 'resolved', note: 'closed for test reasons' });
  await ev(c.adminA, tIns, { event_type: 'resolved', note: 'closed for test reasons' });
  await ev(c.adminA, tIns, { event_type: 'reopened' });
  r = await api('GET', '/api/findings/by-location', { cookie: c.adminA });
  check('state is derived: resolved drops out, reopened comes back', r.body.items.find((x) => x.location_id === locT)?.open === 2, JSON.stringify(r.body.items.find((x) => x.location_id === locT)));

  // QR landing
  r = await api('POST', '/api/elevators/qr-labels', { cookie: c.adminA, json: { location_id: locT } });
  const tokT1 = r.body.find((row) => row.id === elT1)?.qr_token;
  const tokT2 = r.body.find((row) => row.id === elT2)?.qr_token;
  r = await api('POST', '/api/elevators/qr-labels', { cookie: c.adminB, json: { location_id: locB } });
  const tokB = r.body[0]?.qr_token;
  check('QR tokens exist for the test elevators', Boolean(tokT1 && tokT2 && tokB));
  r = await api('GET', `/api/elevators/by-qr/${tokT1}`);
  check('QR: anonymous -> 401 and no finding text in the response', r.status === 401 && !JSON.stringify(r.body).includes('fault'), JSON.stringify(r));
  r = await api('GET', `/api/elevators/by-qr/${tokT1}`, { cookie: c.adminB });
  check('QR: other company -> 404 qr_not_found, no findings leaked', r.status === 404 && r.body?.code === 'qr_not_found' && !('open_findings' in r.body) && !JSON.stringify(r.body).includes('T1'), JSON.stringify(r));
  const unknown = await api('GET', `/api/elevators/by-qr/${'x'.repeat(24)}`, { cookie: c.adminB });
  check('QR: other company gets the SAME response as an unknown token', JSON.stringify(unknown.body) === JSON.stringify(r.body) && unknown.status === r.status);
  r = await api('GET', `/api/elevators/by-qr/${tokT1}`, { cookie: c.techA });
  const openT1 = r.body.open_findings || [];
  check('QR: technician of the company sees THIS elevator only: 2 open (parts ordered one + reopened one), not T-2 / T-3 / B faults',
    r.status === 200 && openT1.length === 2 && openT1.every((f) => f.elevator_id === elT1) && openT1.some((f) => f.id === tOos) && openT1.some((f) => f.id === tIns)
    && !JSON.stringify(r.body).includes('T3 other') && !JSON.stringify(r.body).includes('B only'), JSON.stringify(openT1));
  check('QR: severity order (out_of_service first), fields present (severity, description, category, days_open, needs_part, state)',
    openT1[0]?.id === tOos && openT1[0].severity === 'out_of_service' && openT1[0].category === 'doors' && openT1[0].needs_part === true
    && typeof openT1[0].days_open === 'number' && openT1[0].description === 'T1 out of service fault' && openT1[0].state === 'waiting_part');
  r = await api('GET', `/api/elevators/by-qr/${tokT2}`, { cookie: c.viewerA });
  check('QR: viewer of the company sees T-2 with 0 open faults (recommendation + old fault are resolved)', r.status === 200 && Array.isArray(r.body.open_findings) && r.body.open_findings.length === 0, JSON.stringify(r.body.open_findings));
  r = await api('GET', `/api/elevators/by-qr/${tokB}`, { cookie: c.adminB });
  check('QR: company B sees its own open fault', r.status === 200 && r.body.open_findings.length === 3 && r.body.open_findings.some((f) => f.id === tB));
  r = await api('GET', `/api/elevators/by-qr/${tokB}`, { cookie: c.adminA });
  check('QR: company A cannot read the B token -> 404', r.status === 404);

  // "fixed" reports from an intervention
  const upForm = (id, updates, { loc = `FindLocT-${tag}`, items } = {}) => {
    const f = new FormData();
    f.append('technician', techA.username);
    f.append('location', loc);
    f.append('date', '2026-11-06');
    f.append('notes', 'visibility test');
    f.append('status', 'NIJE RIJEŠENO');
    f.append('elevator_items', JSON.stringify(items || [{ elevator_label: 'T-1', status: 'O.K.', comment: '' }]));
    if (updates !== undefined) f.append('finding_updates', typeof updates === 'string' ? updates : JSON.stringify(updates));
    if (id) f.append('client_request_id', id);
    return f;
  };
  const eventsOf = (id) => q('SELECT event_type, state, note, user_id, intervention_id FROM finding_events WHERE finding_id = ? AND company_id = ? ORDER BY id ASC', [id, A]);
  const intBefore = await count('SELECT COUNT(*) c FROM interventions WHERE company_id = ?', [A]);
  r = await api('POST', '/api/interventions', { cookie: c.techA, form: upForm(uuid(), [{ finding_id: tB, action: 'fixed' }]) });
  check("technician A cannot report B's finding -> 404 finding_not_found, no intervention stored", r.status === 404 && r.body?.code === 'finding_not_found' && await count('SELECT COUNT(*) c FROM interventions WHERE company_id = ?', [A]) === intBefore, JSON.stringify(r));
  r = await api('POST', '/api/interventions', { cookie: c.techA, form: upForm(uuid(), [{ finding_id: tOther, action: 'fixed' }]) });
  check('finding of another location of the same company -> 404', r.status === 404 && r.body?.code === 'finding_not_found');
  r = await api('POST', '/api/interventions', { cookie: c.techA, form: upForm(uuid(), 'not-json{') });
  check('finding_updates not valid JSON -> 400', r.status === 400);
  r = await api('POST', '/api/interventions', { cookie: c.techA, form: upForm(uuid(), [{ finding_id: tIns, action: 'deleted' }]) });
  check('unknown action -> 400 invalid_request', r.status === 400 && r.body?.code === 'invalid_request');
  check('nothing written by the rejected requests', await count('SELECT COUNT(*) c FROM interventions WHERE company_id = ?', [A]) === intBefore);

  const techANotifBefore = await notifCount(techA.id);
  const adminNotifBefore = await notifCount(adminA.id);
  const admin2NotifBefore = await notifCount(admin2A.id);
  const evBefore = (await eventsOf(tIns)).length;
  const uid = uuid();
  r = await api('POST', '/api/interventions', { cookie: c.techA, form: upForm(uid, [{ finding_id: tIns, action: 'fixed' }, { finding_id: tOos, action: 'still_present' }]) });
  check('technician: intervention with one "fixed" + one "still present" -> 200', r.status === 200 && r.body?.id > 0, JSON.stringify(r));
  const techInt = r.body.id;
  await sleep(600);
  const evIns = await eventsOf(tIns);
  check('technician "fixed" (ticked in the intervention) = a RESOLVED event linked to the intervention',
    evIns.length === evBefore + 1 && evIns.at(-1).event_type === 'resolved' && evIns.at(-1).state === 'resolved' && evIns.at(-1).intervention_id === techInt && evIns.at(-1).user_id === techA.id && /#\d+/.test(evIns.at(-1).note), JSON.stringify(evIns.at(-1)));
  check('finding is resolved after the technician intervention', await stateOf(tIns) === 'resolved');
  check('"still present" wrote nothing and created no new finding', (await eventsOf(tOos)).every((e) => e.intervention_id !== techInt)
    && await count('SELECT COUNT(*) c FROM findings WHERE company_id = ? AND elevator_id = ?', [A, elT1]) === 2);
  const adminNotifs = await notifsOf(adminA.id);
  check('admins are notified that it was resolved (in-app, link to the finding); recipient language respected',
    await notifCount(adminA.id) === adminNotifBefore + 1 && await notifCount(admin2A.id) === admin2NotifBefore + 1
    && adminNotifs.at(-1).link === `/dashboard/findings?id=${tIns}` && adminNotifs.at(-1).title === 'Kvar riješen'
    && (await notifsOf(admin2A.id)).at(-1).title === 'Fault resolved', JSON.stringify(adminNotifs.at(-1)));
  check('the technician is not notified of his own resolve', await notifCount(techA.id) === techANotifBefore);
  r = await api('POST', '/api/interventions', { cookie: c.techA, form: upForm(uid, [{ finding_id: tIns, action: 'fixed' }]) });
  await sleep(300);
  check('replay (same client_request_id) -> duplicate, no second event, no second notification',
    r.status === 200 && r.body?.duplicate === true && (await eventsOf(tIns)).length === evBefore + 1 && await notifCount(adminA.id) === adminNotifBefore + 1);

  const evOos = (await eventsOf(tOos)).length;
  const adminInt = new FormData();
  adminInt.append('technician', adminA.username);
  adminInt.append('location', `FindLocT-${tag}`);
  adminInt.append('date', '2026-11-06');
  adminInt.append('notes', 'admin fixes');
  adminInt.append('status', 'NIJE RIJEŠENO');
  adminInt.append('elevator_items', JSON.stringify([{ elevator_label: 'T-1', status: 'O.K.' }]));
  adminInt.append('finding_updates', JSON.stringify([{ finding_id: tOos, action: 'fixed' }]));
  const tech2Before = await notifCount(tech2A.id);
  r = await api('POST', '/api/interventions', { cookie: c.adminA, form: adminInt });
  check('admin: intervention with "fixed" -> 200', r.status === 200, JSON.stringify(r));
  await sleep(600);
  const evAdmin = await eventsOf(tOos);
  check('admin "fixed" = a RESOLVED event with intervention_id (through the same append-only table)',
    evAdmin.length === evOos + 1 && evAdmin.at(-1).event_type === 'resolved' && evAdmin.at(-1).state === 'resolved' && evAdmin.at(-1).intervention_id === r.body.id && evAdmin.at(-1).user_id === adminA.id, JSON.stringify(evAdmin.at(-1)));
  check('derived state is now resolved and the QR landing no longer lists it', await stateOf(tOos) === 'resolved'
    && (await api('GET', `/api/elevators/by-qr/${tokT1}`, { cookie: c.techA })).body.open_findings.every((f) => f.id !== tOos));
  check('audit row finding_resolved with the intervention id', await count("SELECT COUNT(*) c FROM audit_logs WHERE company_id = ? AND action = 'finding_resolved' AND metadata LIKE ?", [A, `%"finding_id":${tOos}%`]) >= 1);
  check('technicians are not notified about a resolve', await notifCount(tech2A.id) === tech2Before);
  const adminInt2 = new FormData();
  adminInt2.append('technician', adminA.username);
  adminInt2.append('location', `FindLocT-${tag}`);
  adminInt2.append('date', '2026-11-06');
  adminInt2.append('notes', 'fix again');
  adminInt2.append('status', 'NIJE RIJEŠENO');
  adminInt2.append('elevator_items', JSON.stringify([{ elevator_label: 'T-1', status: 'O.K.' }]));
  adminInt2.append('finding_updates', JSON.stringify([{ finding_id: tOos, action: 'fixed' }]));
  const evNow = (await eventsOf(tOos)).length;
  r = await api('POST', '/api/interventions', { cookie: c.adminA, form: adminInt2 });
  check('reporting an already resolved finding is skipped (no second resolved event, intervention still saved)', r.status === 200 && (await eventsOf(tOos)).length === evNow);
  r = await api('POST', '/api/interventions', { cookie: c.viewerA, form: upForm(uuid(), [{ finding_id: tIns, action: 'fixed' }]) });
  check('viewer cannot create an intervention (and so cannot resolve faults) -> 403', r.status === 403 && r.body?.code === 'viewer_read_only');
  check('append-only: events of T finding were only inserted (ids ascending, none removed)', (await eventsOf(tOos)).length >= 3);

  console.log('\n[several findings for one elevator in one request]');
  const mRid = uuid();
  const mItems = [{ elevator_label: 'EL-1', status: OOS }, { elevator_label: 'EL-2', status: INS }];
  const mFind = [
    { elevator_label: 'EL-1', description: 'M door one', category: 'doors' },
    { elevator_label: 'EL-2', description: 'M drive', category: 'drive_machine' },
    { elevator_label: 'EL-1', description: 'M car two', category: 'car', needs_part: true, part_note: 'panel' },
    { elevator_label: 'EL-1', description: 'M ropes three', category: 'ropes_suspension' }
  ];
  const mBefore = await count('SELECT COUNT(*) c FROM findings WHERE company_id = ?', [A]);
  const mr1 = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsBody(locA, mRid, mFind, mItems) });
  check('RMS with 3 findings on EL-1 and 1 on EL-2 -> 201', mr1.status === 201, JSON.stringify(mr1));
  await sleep(600);
  const mRows = await q("SELECT * FROM findings WHERE company_id = ? AND description LIKE 'M %' ORDER BY id ASC", [A]);
  check('4 findings stored, 3 for EL-1 (all out_of_service, same elevator_id) and 1 for EL-2',
    mRows.length === 4 && mRows.filter((x) => x.elevator_label === 'EL-1').length === 3 && mRows.filter((x) => x.elevator_label === 'EL-1').every((x) => x.severity === 'out_of_service' && x.elevator_id === el1)
    && mRows.filter((x) => x.elevator_label === 'EL-2').length === 1, JSON.stringify(mRows.map((x) => x.description)));
  check('each has its own opened event and a distinct client_request_id', await count("SELECT COUNT(*) c FROM finding_events WHERE company_id = ? AND event_type = 'opened' AND finding_id IN (?)", [A, mRows.map((x) => x.id)]) === 4
    && new Set(mRows.map((x) => x.client_request_id)).size === 4);
  const crypto = require('crypto');
  const legacyKey = (i) => `f-${crypto.createHash('sha1').update(`${mRid}:${i}`).digest('hex')}`;
  check('derived keys are f-sha1(<request id>:<position in findings array>) - unchanged scheme, first finding keeps the old key',
    mRows.map((x) => x.client_request_id).sort().join() === [0, 1, 2, 3].map(legacyKey).sort().join());
  const mr2 = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsBody(locA, mRid, mFind, mItems) });
  await sleep(300);
  check('replay -> duplicate, still 4 findings (no duplicates)', mr2.status === 200 && mr2.body?.duplicate === true
    && await count("SELECT COUNT(*) c FROM findings WHERE company_id = ? AND description LIKE 'M %'", [A]) === 4);
  const oRid = uuid();
  const oRes = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsBody(locA, oRid, [{ elevator_label: 'EL-1', description: 'Old single' }], [{ elevator_label: 'EL-1', status: OOS }]) });
  await sleep(300);
  const oRow = (await q("SELECT client_request_id FROM findings WHERE company_id = ? AND description = 'Old single'", [A]))[0];
  check('old payload with one finding per elevator still works and keeps the old key', oRes.status === 201 && oRow?.client_request_id === `f-${crypto.createHash('sha1').update(`${oRid}:0`).digest('hex')}`);
  const bigRid = uuid();
  const bigRes = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsBody(locA, bigRid, Array.from({ length: 50 }, (_, i) => ({ elevator_label: 'EL-1', description: `Big ${i}` })), [{ elevator_label: 'EL-1', status: OOS }]) });
  await sleep(1500);
  check('exactly 50 findings for one elevator are accepted', bigRes.status === 201 && await count("SELECT COUNT(*) c FROM findings WHERE company_id = ? AND description LIKE 'Big %'", [A]) === 50, JSON.stringify(bigRes));
  const mIid = uuid();
  const mi = await api('POST', '/api/interventions', { cookie: c.techA, form: intForm(mIid, [{ elevator_label: 'EL-4', status: OOS, comment: '' }], [{ elevator_label: 'EL-4', description: 'MI one' }, { elevator_label: 'EL-4', description: 'MI two', category: 'car' }]) });
  await api('POST', '/api/interventions', { cookie: c.techA, form: intForm(mIid, [{ elevator_label: 'EL-4', status: OOS, comment: '' }], [{ elevator_label: 'EL-4', description: 'MI one' }, { elevator_label: 'EL-4', description: 'MI two', category: 'car' }]) });
  await sleep(600);
  check('intervention with 2 findings for EL-4 (+ replay) stores exactly 2', mi.status === 200 && await count("SELECT COUNT(*) c FROM findings WHERE company_id = ? AND source_type = 'intervention' AND description LIKE 'MI %'", [A]) === 2);
  check('tenant isolation: company B sees none of these findings and B has no new rows',
    (await api('GET', '/api/findings?state=all&limit=200', { cookie: c.adminB })).body.items.every((x) => !/^(M |Big |Old single|MI )/.test(x.description))
    && await count("SELECT COUNT(*) c FROM findings WHERE company_id = ? AND (description LIKE 'M %' OR description LIKE 'Big %' OR description LIKE 'MI %')", [B]) === 0);
  check('details: total new findings = 4 + 1 + 50 + 2', await count('SELECT COUNT(*) c FROM findings WHERE company_id = ?', [A]) - mBefore === 57);

  console.log('\n[close rules: only an intervention or an admin with a reason resolves; RMS answers per fault]');
  const locN = await mkLocation(A, `FindLocN-${tag}`);
  const elN1 = await mkElevator(locN, A, 'N-1');
  const elN2 = await mkElevator(locN, A, 'N-2');
  const n1a = await mkF(c.adminA, locN, elN1, 'N1 door fault', 'in_service', { category: 'doors' });
  const n1b = await mkF(c.adminA, locN, elN1, 'N1 light fault', 'recommendation');
  const n2 = await mkF(c.adminA, locN, elN2, 'N2 drive fault', 'out_of_service');
  const nAdmin = await mkF(c.adminA, locN, elN2, 'N2 admin closes this', 'in_service');
  const nAudit = async (id) => q("SELECT metadata FROM audit_logs WHERE company_id = ? AND action = 'finding_resolved' AND metadata LIKE ?", [A, `%"finding_id":${id}%`]);
  // admin manual close needs a reason
  r = await ev(c.adminA, nAdmin, { event_type: 'resolved' });
  check('admin close without a reason -> 400 finding_close_reason_required', r.status === 400 && r.body?.code === 'finding_close_reason_required' && await stateOf(nAdmin) === 'open', JSON.stringify(r));
  r = await ev(c.adminA, nAdmin, { event_type: 'resolved', note: 'abc   ' });
  check('admin close with a 3 character reason (padded with spaces) -> 400', r.status === 400 && r.body?.code === 'finding_close_reason_required');
  r = await ev(c.adminA, nAdmin, { event_type: 'resolved', note: 'abcd' });
  check('admin close with a 4 character reason -> 400', r.status === 400 && r.body?.code === 'finding_close_reason_required' && (await q('SELECT id FROM finding_events WHERE finding_id = ? AND event_type = ?', [nAdmin, 'resolved'])).length === 0);
  r = await ev(c.techA, nAdmin, { event_type: 'resolved', note: 'technician tries to close' });
  check('technician cannot resolve through the events endpoint -> 403 findings_admin_only', r.status === 403 && r.body?.code === 'findings_admin_only' && await stateOf(nAdmin) === 'open');
  r = await ev(c.techA, nAdmin, { event_type: 'status_changed', state: 'in_progress' });
  check('technician cannot change the state through the events endpoint -> 403', r.status === 403 && await stateOf(nAdmin) === 'open');
  r = await ev(c.techA, nAdmin, { event_type: 'comment', note: 'still broken' });
  check('technician can still add a comment -> 201', r.status === 201);
  r = await ev(c.adminA, nAdmin, { event_type: 'resolved', note: 'duplicate of N2 drive fault' });
  check('admin close with a 5+ character reason -> 201, resolved', r.status === 201 && r.body.state === 'resolved' && await stateOf(nAdmin) === 'resolved');
  const closeEv = (await eventsOf(nAdmin)).find((e) => e.event_type === 'resolved');
  check('close event stores the reason as note, no intervention link, by the admin', closeEv?.note === 'duplicate of N2 drive fault' && closeEv.intervention_id === null && closeEv.user_id === adminA.id, JSON.stringify(closeEv));
  check('audit log has the close with its reason', (await nAudit(nAdmin)).some((row) => String(row.metadata).includes('duplicate of N2 drive fault') && String(row.metadata).includes('"closed_by":"admin"')));
  check('the fault is never deleted: row + history still there', await count('SELECT COUNT(*) c FROM findings WHERE id = ? AND company_id = ?', [nAdmin, A]) === 1 && (await eventsOf(nAdmin)).length >= 3);
  r = await ev(c.adminB, n2, { event_type: 'resolved', note: 'company B tries to close' });
  check("company B admin cannot close A's fault -> 404", r.status === 404 && r.body?.code === 'finding_not_found' && await stateOf(n2) === 'open');

  // RMS: per-fault answers; an RMS never resolves
  const rmsJson = (rid, updates, items) => ({
    location_id: locN, visit_date: '2026-11-06', client_request_id: rid,
    items: items || [{ elevator_label: 'N-1', elevator_id: elN1, status: 'O.K.' }, { elevator_label: 'N-2', elevator_id: elN2, status: 'O.K.' }],
    ...(updates === undefined ? {} : { finding_updates: updates })
  });
  const rmsBefore = await count('SELECT COUNT(*) c FROM rms_visits WHERE company_id = ?', [A]);
  const n1aEv = (await eventsOf(n1a)).length;
  const n2Ev = (await eventsOf(n2)).length;
  const rid1 = uuid();
  r = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsJson(rid1, [{ finding_id: n1a, action: 'waiting_part' }, { finding_id: n1b, action: 'in_progress' }, { finding_id: n2, action: 'fixed' }]) });
  check('RMS with answers (waiting_part, in_progress, legacy "fixed") -> 201 (old payload does not crash)', r.status === 201, JSON.stringify(r));
  const visit1 = r.body.id;
  const e1a = await eventsOf(n1a);
  check('waiting_part answer = a status_changed event with that state, by the technician, no intervention link',
    e1a.length === n1aEv + 1 && e1a.at(-1).event_type === 'status_changed' && e1a.at(-1).state === 'waiting_part' && e1a.at(-1).user_id === techA.id && e1a.at(-1).intervention_id === null && new RegExp(`#${visit1}$`).test(e1a.at(-1).note), JSON.stringify(e1a.at(-1)));
  check('state derived: n1a waiting_part, n1b in_progress', await stateOf(n1a) === 'waiting_part' && await stateOf(n1b) === 'in_progress');
  check('legacy "fixed" from an RMS is IGNORED: the fault stays open, no event', await stateOf(n2) === 'open' && (await eventsOf(n2)).length === n2Ev);
  check('audit log has the RMS visit id for the status change', await count("SELECT COUNT(*) c FROM audit_logs WHERE company_id = ? AND action = 'finding_status_changed' AND metadata LIKE ?", [A, `%"rms_visit_id":${visit1}%`]) === 2);
  r = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsJson(rid1, [{ finding_id: n1a, action: 'in_progress' }]) });
  check('replay of the RMS (same client_request_id) -> duplicate, no extra event', r.status === 200 && r.body?.duplicate === true && (await eventsOf(n1a)).length === n1aEv + 1);
  r = await api('POST', '/api/rms-visits', { cookie: c.adminA, json: rmsJson(uuid(), [{ finding_id: n2, action: 'fixed' }]) });
  check('an ADMIN cannot resolve through an RMS either (legacy "fixed" ignored, RMS saved)', r.status === 201 && await stateOf(n2) === 'open' && (await eventsOf(n2)).length === n2Ev);
  r = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsJson(uuid(), [{ finding_id: n1a, action: 'still_present' }, { finding_id: n1b, action: 'in_progress' }, { finding_id: n2, action: 'still_present' }]) });
  check('"still the same" and an unchanged state write nothing', r.status === 201 && (await eventsOf(n1a)).length === n1aEv + 1 && (await eventsOf(n2)).length === n2Ev);
  r = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsJson(uuid()) });
  check('RMS without any answer is not rejected by the server (the rule is enforced in the UI; old clients / replays keep working)', r.status === 201);
  const rmsAfter = await count('SELECT COUNT(*) c FROM rms_visits WHERE company_id = ?', [A]);
  r = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsJson(uuid(), [{ finding_id: tB, action: 'waiting_part' }]) });
  check("RMS answering B's fault -> 404 finding_not_found, nothing stored", r.status === 404 && r.body?.code === 'finding_not_found' && await count('SELECT COUNT(*) c FROM rms_visits WHERE company_id = ?', [A]) === rmsAfter);
  r = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsJson(uuid(), [{ finding_id: tOther, action: 'in_progress' }]) });
  check('RMS answering a fault of another location -> 404', r.status === 404 && r.body?.code === 'finding_not_found' && await count('SELECT COUNT(*) c FROM rms_visits WHERE company_id = ?', [A]) === rmsAfter);
  r = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsJson(uuid(), [{ finding_id: n1a, action: 'resolved' }]) });
  check('unknown action -> 400 invalid_request', r.status === 400 && r.body?.code === 'invalid_request');
  check('the RMS prefill endpoint is gone', (await api('GET', `/api/rms-visits/prefill/location/${locN}`, { cookie: c.techA })).status === 404);

  // intervention: tick the faults it resolves
  const iBefore = await count('SELECT COUNT(*) c FROM interventions WHERE company_id = ?', [A]);
  const locNName = `FindLocN-${tag}`;
  r = await api('POST', '/api/interventions', { cookie: c.techA, form: upForm(uuid(), [{ finding_id: n2, action: 'fixed' }], { loc: locNName, items: [{ elevator_label: 'N-1', elevator_id: elN1, status: 'O.K.' }] }) });
  check('ticking a fault of an elevator NOT in the intervention -> 400 finding_elevator_not_in_intervention, nothing stored',
    r.status === 400 && r.body?.code === 'finding_elevator_not_in_intervention' && await count('SELECT COUNT(*) c FROM interventions WHERE company_id = ?', [A]) === iBefore && await stateOf(n2) === 'open', JSON.stringify(r));
  r = await api('POST', '/api/interventions', { cookie: c.techA, form: upForm(uuid(), [{ finding_id: tB, action: 'fixed' }], { loc: locNName, items: [{ elevator_label: 'N-1', elevator_id: elN1, status: 'O.K.' }] }) });
  check("ticking company B's fault -> 404 finding_not_found", r.status === 404 && r.body?.code === 'finding_not_found' && await count('SELECT COUNT(*) c FROM interventions WHERE company_id = ?', [A]) === iBefore);
  r = await api('POST', '/api/interventions', { cookie: c.techA, form: upForm(uuid(), [{ finding_id: tOther, action: 'fixed' }], { loc: locNName, items: [{ elevator_label: 'N-1', elevator_id: elN1, status: 'O.K.' }] }) });
  check('ticking a fault of another location -> 404', r.status === 404 && r.body?.code === 'finding_not_found');
  r = await api('POST', '/api/interventions', { cookie: c.techA, form: upForm(uuid(), [{ finding_id: n1a, action: 'still_present' }, { finding_id: n2, action: 'still_present' }], { loc: locNName, items: [{ elevator_label: 'N-1', elevator_id: elN1, status: 'O.K.' }, { elevator_label: 'N-2', elevator_id: elN2, status: 'O.K.' }] }) });
  check('"still present" (unticked) is a no-op even for an elevator that is in the intervention', r.status === 200 && await stateOf(n2) === 'open' && await stateOf(n1a) === 'waiting_part');
  const iRid = uuid();
  const tickItems = [{ elevator_label: 'N-1', elevator_id: elN1, status: 'O.K.' }];
  const [rA, rB] = await Promise.all([
    api('POST', '/api/interventions', { cookie: c.techA, form: upForm(iRid, [{ finding_id: n1a, action: 'fixed' }, { finding_id: n1b, action: 'fixed' }], { loc: locNName, items: tickItems }) }),
    api('POST', '/api/interventions', { cookie: c.techA, form: upForm(iRid, [{ finding_id: n1a, action: 'fixed' }, { finding_id: n1b, action: 'fixed' }], { loc: locNName, items: tickItems }) })
  ]);
  await sleep(600);
  const intId = [rA, rB].find((x) => x.status === 200 && !x.body.duplicate)?.body?.id;
  check('two simultaneous identical requests: one creates, one is a duplicate', Boolean(intId) && [rA, rB].filter((x) => x.body?.duplicate === true).length === 1, JSON.stringify([rA, rB]));
  const resolvedEvents = (id) => q("SELECT * FROM finding_events WHERE finding_id = ? AND company_id = ? AND event_type = 'resolved' AND intervention_id = ?", [id, A, intId]);
  check('each ticked fault has exactly ONE resolved event linked to the intervention (idempotent, no duplicates)', (await resolvedEvents(n1a)).length === 1 && (await resolvedEvents(n1b)).length === 1);
  check('both are resolved; the unticked fault on the other elevator is still open', await stateOf(n1a) === 'resolved' && await stateOf(n1b) === 'resolved' && await stateOf(n2) === 'open');
  r = await api('POST', '/api/interventions', { cookie: c.techA, form: upForm(iRid, [{ finding_id: n1a, action: 'fixed' }, { finding_id: n1b, action: 'fixed' }], { loc: locNName, items: tickItems }) });
  check('later replay (offline outbox) -> duplicate, still one event each', r.status === 200 && r.body?.duplicate === true && (await resolvedEvents(n1a)).length === 1);
  const detail = (await api('GET', `/api/findings/${n1a}`, { cookie: c.adminA })).body;
  check('history shows the intervention id and the technician as author', detail.events.some((e) => e.event_type === 'resolved' && e.intervention_id === intId && e.user_id === techA.id));
  r = await api('POST', '/api/interventions', { cookie: c.adminA, form: upForm(uuid(), [{ finding_id: n2, action: 'fixed' }], { loc: locNName, items: [{ elevator_label: 'N-2', elevator_id: elN2, status: 'O.K.' }] }) });
  check('admin can tick a fault too (elevator included)', r.status === 200 && await stateOf(n2) === 'resolved');
  r = await api('POST', '/api/interventions', { cookie: c.adminA, form: upForm(uuid(), [{ finding_id: n2, action: 'fixed' }], { loc: locNName, items: [{ elevator_label: 'N-2', elevator_id: elN2, status: 'O.K.' }] }) });
  check('an already resolved fault is skipped (no second resolved event, intervention saved)', r.status === 200 && (await q("SELECT id FROM finding_events WHERE finding_id = ? AND company_id = ? AND event_type = 'resolved'", [n2, A])).length === 1);
  r = await api('POST', '/api/interventions', { cookie: c.techA, form: upForm(uuid(), [{ finding_id: n1a, action: 'fixed' }], { loc: locNName, items: tickItems }) });
  check('technician ticking an already resolved fault is fine (skipped)', r.status === 200);
  check('tenant isolation: B has no events on A faults; company B sees none of the N faults', await count('SELECT COUNT(*) c FROM finding_events WHERE company_id = ? AND finding_id IN (?, ?, ?)', [B, n1a, n1b, n2]) === 0
    && (await api('GET', '/api/findings?state=all&limit=200', { cookie: c.adminB })).body.items.every((x) => !/^N[12] /.test(x.description)));

  console.log('\n[subscription lock]');
  await q("UPDATE company_subscriptions SET status = 'past_due' WHERE company_id = ?", [A]);
  r = await api('GET', '/api/findings', { cookie: c.adminA });
  check('locked: admin can still read', r.status === 200);
  r = await ev(c.adminA, fIns, { event_type: 'reopened' });
  check('locked: admin write -> 402 subscription_locked', r.status === 402 && r.body?.code === 'subscription_locked', JSON.stringify(r));
  r = await api('POST', '/api/findings', { cookie: c.adminA, json: { location_id: locA, elevator_id: el1, description: 'x' } });
  check('locked: admin manual add -> 402', r.status === 402);
  r = await api('POST', '/api/rms-visits', { cookie: c.techA, json: rmsBody(locA, uuid(), [f1]) });
  check('locked: technician RMS (with findings) -> 402 service_disabled_technician', r.status === 402 && r.body?.code === 'service_disabled_technician');
  r = await ev(c.techA, fOos, { event_type: 'comment', note: 'comment while locked' });
  check('locked: technician comment still allowed (rules unchanged: only RMS/intervention creation is disabled)', r.status === 201);
  r = await ev(c.viewerA, fOos, { event_type: 'comment', note: 'x' });
  check('locked: viewer still 403', r.status === 403);
  await q("UPDATE company_subscriptions SET status = 'active' WHERE company_id = ?", [A]);
  r = await ev(c.adminA, fIns, { event_type: 'reopened' });
  check('unlocked again: admin write works', r.status === 201);

  console.log(`\n${passed} passed, ${failed} failed`);
}

main()
  .catch((err) => { console.error(err); failed++; })
  .finally(async () => {
    try { await db.end?.(); } catch { /* ignore */ }
    process.exit(failed ? 1 : 0);
  });
