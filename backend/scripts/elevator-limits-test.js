#!/usr/bin/env node
/*
 * Elevator limit per plan (legacy rows starter 50 / pro 200 / corporate unlimited are used as fixtures; the active plans are start 100 / standard 250 / premium 600 / enterprise unlimited, see plans-test.js) against a THROWAWAY MySQL/MariaDB.
 * Same setup/refusal rules as superadmin-actions-test.js (database "tt" / "*_test" on localhost, FRESH database, all migrations
 * applied incl. 20261202_plan_elevator_limit.sql). Mounts the real routers (locations, import, billing, superadmin) in a tiny
 * express app with a fake session (headers x-uid / x-company).
 *
 *   TENANT_TEST_DB_HOST=127.0.0.1 TENANT_TEST_DB_PORT=<port> TENANT_TEST_DB_USER=root TENANT_TEST_DB_NAME=tt \
 *     node backend/scripts/elevator-limits-test.js
 *
 * Proves: plan limits, company override, NULL = unlimited, grandfathering (over the limit: keeps everything, cannot add),
 * add-elevator 409 elevator_limit_reached {limit, used}, import preview (rows over the limit) + atomic rejected apply,
 * parallel adds never exceed the limit, tenant isolation, billing/current + billing/plans + superadmin detail/limits action
 * (reason + password), migration twice.
 */
'use strict';

process.env.BETA_MODE = process.env.BETA_MODE || 'false'; // these tests assert the regular billing rules (trial expiry, locking, plan gating); beta-mode-test.js covers BETA_MODE=true

const cfg = {
  host: process.env.TENANT_TEST_DB_HOST || '127.0.0.1',
  port: process.env.TENANT_TEST_DB_PORT || '3306',
  user: process.env.TENANT_TEST_DB_USER || 'root',
  password: process.env.TENANT_TEST_DB_PASSWORD || '',
  name: process.env.TENANT_TEST_DB_NAME || '',
};
if (!['127.0.0.1', 'localhost'].includes(cfg.host) || !/^(tt|.*_test|.*_tmp|tenant.*)$/i.test(cfg.name) || process.env.NODE_ENV === 'production') {
  console.error('Refusing to run: needs a local throwaway database (TENANT_TEST_DB_HOST=127.0.0.1, TENANT_TEST_DB_NAME=tt|*_test|*_tmp).');
  process.exit(2);
}
Object.assign(process.env, {
  DB_HOST: cfg.host, DB_PORT: cfg.port, DB_USER: cfg.user, DB_PASSWORD: cfg.password, DB_NAME: cfg.name,
  NODE_ENV: 'test', STRIPE_SECRET_KEY: 'sk_test_dummy_not_used',
});

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const express = require('express');
const bcrypt = require(path.join(__dirname, '../node_modules/bcrypt'));
const db = require('../db');
const { getElevatorUsage, assertCanAddElevators } = require('../utils/elevatorLimits');

let pass = 0;
let fail = 0;
const check = (label, ok, extra = '') => {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  ${extra}`}`);
};
const q = async (sql, params = []) => (await db.query(sql, params))[0];
const PW = 'Sup3rSecret!pw';

(async () => {
  const hash = await bcrypt.hash(PW, 4);
  const app = express();
  app.use(express.json());
  app.use(async (req, _res, next) => {
    const uid = Number(req.headers['x-uid']) || null;
    if (uid) {
      const [row] = await q('SELECT global_role FROM users WHERE id = ?', [uid]);
      req.session = { user_id: uid, global_role: row?.global_role || 'user', user: { global_role: row?.global_role || 'user' } };
      req.companyId = Number(req.headers['x-company']) || null;
    }
    next();
  });
  app.use('/api/locations', require('../routes/locations'));
  app.use('/api/import', require('../routes/import'));
  app.use('/api/billing', require('../routes/billing'));
  app.use('/api/superadmin', require('../routes/superadmin'));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, { uid, company, body, form } = {}) => {
    const headers = { 'x-uid': String(uid), ...(company ? { 'x-company': String(company) } : {}) };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(base + url, { method, headers, body: form || (body === undefined ? undefined : JSON.stringify(body)) });
    let json = null;
    try { json = await res.json(); } catch (_e) { json = null; }
    return { status: res.status, body: json };
  };
  const csv = (rows) => ['Naziv;Adresa;Dizalo', ...rows.map((r) => r.join(';'))].join('\r\n');
  const importCall = (url, uid, company, text, fields = {}) => {
    const form = new FormData();
    form.append('file', new Blob([Buffer.from(text, 'utf8')], { type: 'text/csv' }), 'import.csv');
    for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
    return call('POST', url, { uid, company, form });
  };

  // ---- seed: companies A (starter), B (pro), C (corporate), D (starter, grandfathered over limit) ----
  const mkCompany = async (id, name, planCode) => {
    await q('INSERT INTO companies (id, name) VALUES (?, ?)', [id, name]);
    await q(
      `INSERT INTO company_subscriptions (company_id, plan_id, status, trial_started_at, trial_ends_at, current_period_start, current_period_end)
       SELECT ?, id, 'active', NOW(), NULL, NOW(), DATE_ADD(NOW(), INTERVAL 1 MONTH) FROM subscription_plans WHERE code = ?`,
      [id, planCode]
    );
  };
  const mkUser = async (id, company, role, globalRole = 'user') => {
    await q(
      `INSERT INTO users (id, username, email, password, password_hash, role, global_role, is_active, company_id)
       VALUES (?, ?, ?, ?, ?, 'admin', ?, 1, ?)`,
      [id, `u${id}`, `u${id}@el.test`, hash, hash, globalRole, company]
    );
    if (company) await q('INSERT INTO user_companies (user_id, company_id, role) VALUES (?, ?, ?)', [id, company, role]);
  };
  await q('DELETE FROM elevators');
  await q('DELETE FROM locations');
  await mkCompany(101, 'El A', 'starter');
  await mkCompany(102, 'El B', 'pro');
  await mkCompany(103, 'El C', 'corporate');
  await mkCompany(104, 'El D', 'starter');
  await mkUser(201, 101, 'admin');
  await mkUser(202, 102, 'admin');
  await mkUser(203, 103, 'admin');
  await mkUser(204, 104, 'admin');
  await mkUser(205, 101, 'technician');
  await mkUser(206, null, 'admin', 'superadmin');
  const mkLoc = async (company, name) => (await q('INSERT INTO locations (name, address, company_id) VALUES (?, ?, ?)', [name, `${name} addr`, company])).insertId;
  const fillElevators = async (company, loc, n, prefix = 'E') => {
    if (!n) return;
    const vals = Array.from({ length: n }, (_, i) => `(${loc}, ${company}, '${prefix}${i + 1}')`).join(',');
    await q(`INSERT INTO elevators (location_id, company_id, label) VALUES ${vals}`);
  };
  const locA = await mkLoc(101, 'LocA');
  const locB = await mkLoc(102, 'LocB');
  const locC = await mkLoc(103, 'LocC');
  const locD = await mkLoc(104, 'LocD');
  await fillElevators(101, locA, 47);
  await fillElevators(102, locB, 198);
  await fillElevators(103, locC, 300);
  await fillElevators(104, locD, 60); // grandfathered: 60 > 50
  const count = async (c) => Number((await q('SELECT COUNT(*) AS c FROM elevators WHERE company_id = ?', [c]))[0].c);
  const add = (uid, company, loc, label) => call('POST', `/api/locations/${loc}/elevators`, { uid, company, body: { label } });

  // ---- 1. migration data + helper ----
  const plans = await q("SELECT code, elevator_limit FROM subscription_plans WHERE code IN ('starter','pro','corporate')");
  const byCode = Object.fromEntries(plans.map((p) => [p.code, p.elevator_limit]));
  check('plans: starter 50, pro 200, corporate NULL', byCode.starter === 50 && byCode.pro === 200 && byCode.corporate === null, JSON.stringify(byCode));
  let u = await getElevatorUsage(101);
  check('usage starter 47/50 remaining 3', u.used === 47 && u.limit === 50 && u.remaining === 3 && !u.unlimited, JSON.stringify(u));
  u = await getElevatorUsage(103);
  check('usage corporate unlimited', u.unlimited && u.limit === null && u.remaining === null && u.used === 300);
  u = await getElevatorUsage(104);
  check('usage grandfathered 60/50 remaining 0', u.used === 60 && u.limit === 50 && u.remaining === 0);

  // ---- 2. add elevator: starter ----
  let r;
  for (let i = 1; i <= 3; i += 1) {
    r = await add(201, 101, locA, `N${i}`);
    check(`starter add #${i} (${47 + i}/50) -> 201`, r.status === 201, JSON.stringify(r));
  }
  r = await add(201, 101, locA, 'N4');
  check('starter add beyond 50 -> 409 elevator_limit_reached {limit, used}', r.status === 409 && r.body.code === 'elevator_limit_reached' && r.body.limit === 50 && r.body.used === 50, JSON.stringify(r));
  check('rejected add created nothing', (await count(101)) === 50);
  r = await add(205, 101, locA, 'N5');
  check('technician is blocked by the same limit', r.status === 409 && r.body.code === 'elevator_limit_reached');

  // ---- 3. pro ----
  r = await add(202, 102, locB, 'P1');
  r = await add(202, 102, locB, 'P2');
  check('pro 198 -> 200 ok', (await count(102)) === 200 && r.status === 201);
  r = await add(202, 102, locB, 'P3');
  check('pro beyond 200 -> 409', r.status === 409 && r.body.limit === 200 && r.body.used === 200);

  // ---- 4. corporate unlimited ----
  r = await add(203, 103, locC, 'C1');
  check('corporate unlimited (301st) -> 201', r.status === 201 && (await count(103)) === 301);

  // ---- 5. grandfathering ----
  r = await add(204, 104, locD, 'G1');
  check('grandfathered company (60/50) cannot add', r.status === 409 && r.body.used === 60 && r.body.limit === 50);
  check('grandfathered company keeps all 60 elevators', (await count(104)) === 60);
  // existing elevators stay editable/readable
  r = await call('GET', `/api/locations/${locD}/elevators`, { uid: 204, company: 104 });
  check('grandfathered company can still list elevators', r.status === 200 && r.body.length === 60);
  await q("DELETE FROM elevators WHERE company_id = 104 AND label IN ('E1','E2','E3','E4','E5','E6','E7','E8','E9','E10','E11')");
  r = await add(204, 104, locD, 'G2');
  check('after deleting down to 49 the company can add again (49 -> 50)', r.status === 201);
  r = await add(204, 104, locD, 'G3');
  check('and is blocked at 50 again', r.status === 409);

  // ---- 6. override ----
  r = await call('POST', '/api/superadmin/companies/101/limits', { uid: 206, body: { reason: 'Test raise', password: PW, elevator_limit_override: 55 } });
  check('superadmin sets elevator_limit_override 55 -> 200', r.status === 200 && r.body.after.elevator_limit_override === 55 && r.body.before.elevator_limit_override === null, JSON.stringify(r));
  r = await add(201, 101, locA, 'O1');
  check('override raises the limit (51/55)', r.status === 201);
  u = await getElevatorUsage(101);
  check('usage reflects override', u.limit === 55 && u.override === true && u.remaining === 4);
  r = await call('POST', '/api/superadmin/companies/101/limits', { uid: 206, body: { reason: 'x', password: PW, elevator_limit_override: 60 } });
  check('limits action still needs a reason (>= 5 chars)', r.status === 400 && r.body.code === 'reason_required');
  r = await call('POST', '/api/superadmin/companies/101/limits', { uid: 206, body: { reason: 'Test reason', password: 'wrong', elevator_limit_override: 60 } });
  check('limits action needs the superadmin password', r.status === 403 && r.body.code === 'invalid_password');
  r = await call('POST', '/api/superadmin/companies/101/limits', { uid: 201, body: { reason: 'Test reason', password: PW, elevator_limit_override: 999 } });
  check('company admin cannot use the superadmin action', r.status === 403);
  r = await call('POST', '/api/superadmin/companies/101/limits', { uid: 206, body: { reason: 'Test reason', password: PW, elevator_limit_override: -1 } });
  check('invalid override -> 400', r.status === 400 && r.body.code === 'invalid_request');
  r = await call('POST', '/api/superadmin/companies/101/limits', { uid: 206, body: { reason: 'Test reason', password: PW, elevator_limit_override: null } });
  check('override null -> back to plan limit', r.status === 200 && (await getElevatorUsage(101)).limit === 50);
  const [aud] = await q("SELECT metadata FROM audit_logs WHERE company_id = 101 AND action = 'superadmin_limits' ORDER BY id DESC LIMIT 1");
  const meta = typeof aud.metadata === 'string' ? JSON.parse(aud.metadata) : aud.metadata;
  check('audit has before/after with elevator_limit_override', meta.before.elevator_limit_override === 55 && meta.after.elevator_limit_override === null);

  // ---- 7. billing + superadmin detail ----
  r = await call('GET', '/api/billing/current', { uid: 201, company: 101 });
  check('billing/current exposes elevator usage', r.status === 200 && r.body.usage.elevators_used === 51 && r.body.usage.elevator_limit === 50 && r.body.usage.elevators_remaining === 0 && r.body.usage.can_add_elevator === false, JSON.stringify(r.body?.usage));
  r = await call('GET', '/api/billing/current', { uid: 203, company: 103 });
  check('billing/current corporate unlimited', r.body.usage.elevator_unlimited === true && r.body.usage.elevator_limit === null && r.body.usage.can_add_elevator === true);
  r = await call('GET', '/api/billing/plans', { uid: 201, company: 101 });
  const pl = Object.fromEntries((r.body || []).map((p) => [p.code, p.elevator_limit]));
  check('billing/plans lists elevator_limit per plan', pl.start === 100 && pl.standard === 250 && pl.premium === 600 && pl.enterprise === null && pl.starter === undefined, JSON.stringify(pl)); // active plans only (legacy rows are inactive)
  r = await call('GET', '/api/superadmin/companies/104', { uid: 206 });
  check('superadmin detail shows elevator_usage + plan limits', r.status === 200 && r.body.elevator_usage.used === 50 && r.body.elevator_usage.limit === 50 && r.body.plans.find((p) => p.code === 'standard').elevator_limit === 250, JSON.stringify(r.body?.elevator_usage));

  // ---- 8. tenant isolation ----
  r = await add(201, 101, locB, 'X1');
  check('adding to another company location -> 404, nothing created', r.status === 404 && (await count(102)) === 200);
  check('company A usage is independent of company B/C counts', (await getElevatorUsage(101)).used === 51);

  // ---- 9. parallel adds cannot exceed the limit ----
  await mkCompany(105, 'El E', 'starter');
  await mkUser(207, 105, 'admin');
  const locE = await mkLoc(105, 'LocE');
  await fillElevators(105, locE, 45);
  const results = await Promise.all(Array.from({ length: 15 }, (_, i) => add(207, 105, locE, `R${i + 1}`)));
  const created = results.filter((x) => x.status === 201).length;
  const refused = results.filter((x) => x.status === 409 && x.body.code === 'elevator_limit_reached').length;
  check('parallel: exactly 5 of 15 created, 10 refused', created === 5 && refused === 10 && (await count(105)) === 50, `created=${created} refused=${refused} count=${await count(105)}`);
  // helper directly (two connections)
  await mkCompany(106, 'El F', 'starter');
  const locF = await mkLoc(106, 'LocF');
  await fillElevators(106, locF, 49);
  const tryAdd = async (label) => {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      await assertCanAddElevators(conn, 106, 1);
      await conn.query('INSERT INTO elevators (location_id, company_id, label) VALUES (?, 106, ?)', [locF, label]);
      await conn.commit();
      return 'ok';
    } catch (e) {
      await conn.rollback();
      return e.code;
    } finally {
      conn.release();
    }
  };
  const direct = await Promise.all([tryAdd('Z1'), tryAdd('Z2'), tryAdd('Z3')]);
  check('assertCanAddElevators under concurrency: 1 ok, 2 refused', direct.filter((x) => x === 'ok').length === 1 && direct.filter((x) => x === 'elevator_limit_reached').length === 2 && (await count(106)) === 50, JSON.stringify(direct));

  // ---- 10. import: preview + atomic apply ----
  await mkCompany(107, 'El G', 'starter');
  await mkUser(208, 107, 'admin');
  await mkUser(209, 107, 'technician');
  const locG = await mkLoc(107, 'LocG');
  await fillElevators(107, locG, 47);
  const rows = Array.from({ length: 6 }, (_, i) => [`Imp ${i}`, `Street ${i}`, `L${i}`]);
  r = await importCall('/api/import/locations/preview', 208, 107, csv(rows));
  const el = r.body?.summary?.elevator_limit;
  check('preview: elevator_limit summary (47/50, 6 new, over by 3)', r.status === 200 && el.used === 47 && el.limit === 50 && el.remaining === 3 && el.over_by === 3 && el.rows_over_limit === 3, JSON.stringify(el));
  const flagged = (r.body?.rows || []).filter((x) => x.messages.some((m) => m.code === 'elevator_limit_exceeded'));
  check('preview: the 3 rows that do not fit carry elevator_limit_exceeded', flagged.length === 3 && flagged.map((x) => x.row).join() === r.body.rows.slice(3).map((x) => x.row).join(), JSON.stringify(flagged.map((x) => x.row)));
  const locsBefore = Number((await q('SELECT COUNT(*) AS c FROM locations WHERE company_id = 107'))[0].c);
  r = await importCall('/api/import/locations/apply', 208, 107, csv(rows), { client_request_id: 'req-over-0001' });
  check('apply that does not fit -> 409 elevator_limit_reached, whole import rejected', r.status === 409 && r.body.code === 'elevator_limit_reached' && r.body.used === 47 && r.body.limit === 50 && r.body.requested === 6, JSON.stringify(r));
  check('rejected apply wrote nothing (no locations, no elevators, no audit)',
    (await count(107)) === 47
      && Number((await q('SELECT COUNT(*) AS c FROM locations WHERE company_id = 107'))[0].c) === locsBefore
      && Number((await q("SELECT COUNT(*) AS c FROM audit_logs WHERE company_id = 107 AND action = 'locations_import'"))[0].c) === 0);
  r = await importCall('/api/import/locations/apply', 208, 107, csv(rows.slice(0, 3)), { client_request_id: 'req-fits-0001' });
  check('apply that fits exactly (3 -> 50/50) -> 201', r.status === 201 && r.body.elevators_created === 3 && (await count(107)) === 50, JSON.stringify(r));
  r = await importCall('/api/import/locations/apply', 208, 107, csv(rows.slice(0, 3)), { client_request_id: 'req-fits-0001' });
  check('idempotent replay of the same request still answers duplicate:true (no new rows)', r.status === 200 && r.body.duplicate === true && (await count(107)) === 50);
  r = await importCall('/api/import/locations/apply', 208, 107, csv([['Another', 'Street 99', 'ZZ']]), { client_request_id: 'req-over-0002' });
  check('apply at 50/50 -> 409', r.status === 409 && r.body.code === 'elevator_limit_reached');
  r = await importCall('/api/import/locations/apply', 209, 107, csv([['Another', 'Street 99', 'ZZ']]));
  check('technician still cannot import (403, unchanged)', r.status === 403);
  // location rows without elevators never use capacity
  r = await importCall('/api/import/locations/apply', 208, 107, csv([['Only loc', 'Street 100', '']]), { client_request_id: 'req-noel-0001' });
  check('import of a location without elevators works at the limit', r.status === 201 && r.body.elevators_created === 0, JSON.stringify(r));
  // corporate import is not limited
  r = await importCall('/api/import/locations/apply', 203, 103, csv(rows), { client_request_id: 'req-corp-0001' });
  check('corporate import of 6 elevators -> 201', r.status === 201 && r.body.elevators_created === 6);
  r = await importCall('/api/import/locations/preview', 203, 103, csv(rows));
  check('corporate preview: unlimited, nothing over', r.body.summary.elevator_limit.unlimited === true && r.body.summary.elevator_limit.rows_over_limit === 0);

  // ---- 11. migration twice ----
  const sqlFile = path.join(__dirname, '../migrations/20261202_plan_elevator_limit.sql');
  const run = () => execFileSync('mariadb', ['--no-defaults', `-h${cfg.host}`, `-P${cfg.port}`, `-u${cfg.user}`, cfg.name], { input: fs.readFileSync(sqlFile) }).toString();
  let twiceOk = true;
  try { run(); run(); } catch (e) { twiceOk = false; console.log(String(e.stderr || e)); }
  const cols = await q("SELECT COUNT(*) AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND ((TABLE_NAME = 'subscription_plans' AND COLUMN_NAME = 'elevator_limit') OR (TABLE_NAME = 'company_subscriptions' AND COLUMN_NAME = 'elevator_limit_override'))");
  const after = Object.fromEntries((await q("SELECT code, elevator_limit FROM subscription_plans WHERE code IN ('starter','pro','corporate')")).map((p) => [p.code, p.elevator_limit]));
  check('migration re-runs without error, 2 columns, same values', twiceOk && Number(cols[0].c) === 2 && after.starter === 50 && after.pro === 200 && after.corporate === null);

  console.log(`\n${pass} passed, ${fail} failed`);
  server.close();
  await db.end?.();
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
