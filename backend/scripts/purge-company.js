#!/usr/bin/env node
/*
 * PERMANENTLY deletes all data of ONE company (rows + uploaded files) after its closure period. MANUAL tool, never run by the app.
 * DRY-RUN BY DEFAULT: without --execute it only prints what would be deleted (rows per table, files).
 *
 *   node backend/scripts/purge-company.js --company-id 12                      # dry-run
 *   node backend/scripts/purge-company.js --company-id 12 --execute            # asks you to type  DELETE COMPANY 12
 *   node backend/scripts/purge-company.js --company-id 12 --execute --confirm "DELETE COMPANY 12"   # non-interactive
 *
 * Refuses unless: the superadmin requested the closure (companies.closure_requested_at), the purge date has passed
 * (closure_purge_after <= NOW) and the subscription is still canceled; refuses when NODE_ENV=production unless
 * --i-am-sure-production is given; refuses --execute while any other tenant table still holds rows of the company that this
 * script does not know about. Reads DB_* from the environment / backend/.env like the app (the target DB is printed first).
 * Take a database backup before running it anywhere real. Deleting is one transaction; files are removed after it commits.
 * Users that belong ONLY to this company are deleted; users that are members of other companies keep their account.
 * Docs: docs/infrastructure.md section 17 (company closure).
 */
'use strict';

const readline = require('readline');

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const fail = (message, code = 1) => {
  console.error(`purge-company: ${message}`);
  process.exit(code);
};

const companyId = /^[1-9]\d{0,9}$/.test(String(option('company-id') ?? '')) ? Number(option('company-id')) : null;
if (!companyId) fail('--company-id <id> is required', 2);
const execute = flag('execute');
if (process.env.NODE_ENV === 'production' && !flag('i-am-sure-production')) {
  fail('NODE_ENV=production: refusing to run without --i-am-sure-production', 2);
}

const db = require('../db');
const purge = require('../utils/purgeCompany');

// the table list, user rules and file collection live in utils/purgeCompany.js (shared with the superadmin endpoint)

const ask = (question) => new Promise((resolve) => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question(question, (answer) => { rl.close(); resolve(answer); });
});

async function main() {
  console.log(`Target database: ${process.env.DB_NAME || '(default)'} on ${process.env.DB_HOST || 'localhost'}:${process.env.DB_PORT || 3306}  NODE_ENV=${process.env.NODE_ENV || '(unset)'}`);
  console.log(execute ? 'MODE: EXECUTE (permanent deletion)' : 'MODE: dry-run (nothing is deleted; add --execute to delete)');

  const [[company]] = await db.query(
    'SELECT id, name, closure_requested_at, closure_purge_after, closure_status_before FROM companies WHERE id = ? LIMIT 1',
    [companyId]
  );
  if (!company) fail(`company ${companyId} does not exist`);
  console.log(`Company #${company.id}: ${company.name}`);

  if (!company.closure_requested_at) fail('REFUSED: no closure was requested for this company (superadmin action "request closure")');
  if (!company.closure_purge_after || new Date(company.closure_purge_after).getTime() > Date.now()) {
    fail(`REFUSED: the purge date has not passed yet (closure_purge_after = ${company.closure_purge_after instanceof Date ? company.closure_purge_after.toISOString() : company.closure_purge_after})`);
  }
  const [[sub]] = await db.query('SELECT status FROM company_subscriptions WHERE company_id = ? LIMIT 1', [companyId]);
  if (sub && sub.status !== 'canceled') fail(`REFUSED: the subscription is "${sub.status}", not "canceled" (the closure was probably reverted by a plan change)`);

  // what would be deleted
  const plan = await purge.buildCompanyPurgePlan(db, companyId);
  const { counts, members, exclusive, kept, unknown } = plan;
  const fileTargets = plan.files;

  console.log('\nRows that would be deleted:');
  for (const c of counts) console.log(`  ${c.name.padEnd(26)} ${String(c.count).padStart(8)}`);
  console.log(`  ${'user_companies'.padEnd(26)} ${String(members.length).padStart(8)}   (memberships)`);
  console.log(`  ${'users (only this company)'.padEnd(26)} ${String(exclusive.length).padStart(8)}   (+ their sign-in identities, reset tokens, notifications)`);
  console.log(`  ${'users kept (other company / superadmin)'.padEnd(26)} ${String(kept).padStart(4)}   (only detached from this company)`);
  console.log(`  ${'companies'.padEnd(26)} ${String(1).padStart(8)}`);
  const bytes = [...fileTargets.values()].reduce((a, b) => a + b, 0);
  console.log(`Files that would be deleted: ${fileTargets.size} (${(bytes / 1024 / 1024).toFixed(2)} MB)`);
  if (unknown.length) {
    console.log('\nUNKNOWN tenant tables still holding rows of this company (add them to this script first):');
    unknown.forEach((u) => console.log(`  ${u.name}: ${u.count}`));
  }

  if (!execute) {
    console.log('\nDry-run only. Nothing was deleted.');
    return;
  }
  if (unknown.length) fail('REFUSED: unknown tenant tables hold data of this company (see above)');

  const expected = `DELETE COMPANY ${companyId}`;
  const typed = option('confirm') !== undefined ? option('confirm') : await ask(`\nThis is PERMANENT. Type "${expected}" to continue: `);
  if (typed !== expected) fail('REFUSED: confirmation text did not match, nothing was deleted');

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const { rows: deleted } = await purge.purgeCompanyRows(conn, companyId, plan);
    // the purge itself stays on record (no personal data, no company reference left)
    await conn.query('INSERT INTO audit_logs (user_id, company_id, action, metadata) VALUES (NULL, NULL, ?, ?)', [
      'company_purged',
      JSON.stringify({ purged_company_id: companyId, rows: deleted, users_deleted: exclusive.length, users_kept: kept, files: fileTargets.size }),
    ]);
    await conn.commit();
    console.log('\nDatabase rows deleted (committed).');
  } catch (err) {
    await conn.rollback();
    conn.release();
    fail(`database error, NOTHING was deleted (rolled back): ${err.message}`);
  }
  conn.release();

  const removed = purge.removeFiles(fileTargets);
  console.log(`Files deleted: ${removed} of ${fileTargets.size}.`);
  console.log('Done. Reminder: backups still contain the data until they rotate out (see retention in the DPA).');
}

main()
  .catch((err) => fail(`unexpected error: ${err.message}`))
  .finally(() => db.end().catch(() => {}));
