'use strict';
/*
 * PERMANENT deletion of a company (all rows + uploaded files) and of user accounts. Shared by:
 *   - backend/scripts/purge-company.js            (manual script, after the closure period; dry-run by default)
 *   - POST /api/superadmin/companies/:id/purge     (superadmin, immediate, "Izbrisi KOMPLETNO")
 *   - POST /api/superadmin/users/purge             (superadmin, account without any membership)
 * This is the ONLY approved exception to the append-only rule (rms_visits, rms_visit_items, interventions): docs/decisions.md.
 *
 * The functions take a "queryable" (pool or transaction connection) so the caller owns the transaction and the audit row;
 * files are removed by the caller AFTER the commit (removeFiles). Never run against a database you are not sure about.
 * A NEW table with company_id MUST be added to COMPANY_TABLES here (and to ENTITIES of utils/companyExport.js): findUnknownTenantTables
 * makes every caller refuse while an unknown tenant table still holds rows of the company.
 */
const fs = require('fs');
const path = require('path');
const { listCompanyFiles, UPLOADS_ROOT } = require('./companyFiles');

// children first. alias + joins + where use ONE parameter: the company id.
const PROJECT_JOINS = 'INNER JOIN projects p ON p.id = ps.project_id';
const t = (name) => ({ name, alias: 't', joins: '', where: 't.company_id = ?' });
const COMPANY_TABLES = [
  { name: 'project_task_users', alias: 'ptu', joins: `INNER JOIN project_tasks pt ON pt.id = ptu.task_id INNER JOIN project_sections ps ON ps.id = pt.project_section_id ${PROJECT_JOINS}`, where: 'p.company_id = ?' },
  { name: 'project_task_comments', alias: 'c', joins: '', where: 'c.company_id = ?' },
  { name: 'project_tasks', alias: 'pt', joins: `INNER JOIN project_sections ps ON ps.id = pt.project_section_id ${PROJECT_JOINS}`, where: 'p.company_id = ?' },
  { name: 'project_sections', alias: 'ps', joins: PROJECT_JOINS, where: 'p.company_id = ?' },
  { name: 'project_users', alias: 'pu', joins: 'INNER JOIN projects p ON p.id = pu.project_id', where: 'p.company_id = ?' },
  t('project_activity'),
  t('project_attachments'),
  t('projects'),
  t('work_order_recurrence_runs'),
  t('work_order_recurrences'),
  t('work_order_work_lines'),
  t('work_order_items'),
  t('work_order_elevators'),
  t('work_order_users'),
  t('work_order_activity'),
  t('work_order_attachments'),
  t('work_orders'),
  t('push_subscriptions'),
  t('elevator_records'),
  t('warranties'),
  t('finding_events'),
  t('findings'),
  t('report_snapshots'),
  t('report_completions'),
  t('intervention_work_lines'),
  t('intervention_photos'),
  t('intervention_items'),
  t('interventions'),
  t('rms_visit_items'),
  t('rms_visits'),
  t('location_assignments'),
  t('location_share_links'),
  t('location_monthly_services'),
  t('elevators'),
  t('locations'),
  t('vehicles'),
  t('invitations'),
  t('email_outbox'),
  t('legal_acceptances'),
  t('company_signup_profile'),
  t('audit_logs'),
  t('company_subscriptions'),
];
// tables with a company_id column handled separately (users: detached / deleted; user_companies: memberships; companies: the row itself)
const SPECIAL = new Set(['users', 'user_companies', 'companies']);

// Tables that belong to ONE user (user_id). Deleted together with the account.
const USER_TABLES = ['user_identities', 'password_resets', 'email_verifications', 'notifications', 'push_subscriptions', 'legal_acceptances', 'project_users', 'project_task_users', 'audit_logs'];
// Tables with a user_id column whose rows are history of a COMPANY and are deliberately left as they are when only the account is deleted
// (no personal data besides the id; append-only). They are never "unknown". user_companies is removed with the membership.
const USER_REFERENCES_KEPT = ['finding_events', 'location_assignments', 'rms_visits', 'work_order_activity', 'work_order_users', 'user_companies', 'email_outbox'];
// user_id references protected by a foreign key (RESTRICT): the account cannot be deleted while company data still points at it.
const USER_BLOCKERS = [
  { table: 'projects', column: 'created_by' },
  { table: 'project_activity', column: 'user_id' },
  { table: 'project_task_comments', column: 'user_id' },
];

const isMissingTable = (err) => err && (err.code === 'ER_NO_SUCH_TABLE' || err.errno === 1146);
const isMissingColumn = (err) => err && (err.code === 'ER_BAD_FIELD_ERROR' || err.errno === 1054);

const countSql = (tbl) => `SELECT COUNT(*) AS c FROM ${tbl.name} ${tbl.alias} ${tbl.joins} WHERE ${tbl.where}`;
const deleteSql = (tbl) => `DELETE ${tbl.alias} FROM ${tbl.name} ${tbl.alias} ${tbl.joins} WHERE ${tbl.where}`;

const normalizeEmail = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');

// rows per table that purging the company would delete (tables missing in this database are skipped)
async function countCompanyRows(q, companyId) {
  const counts = [];
  for (const tbl of COMPANY_TABLES) {
    try {
      const [[row]] = await q.query(countSql(tbl), [companyId]);
      counts.push({ name: tbl.name, count: Number(row.c) });
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }
  }
  return counts;
}

// members of the company: exclusive = deleted with it (not superadmin, no other membership); kept = only detached
async function loadCompanyMembers(q, companyId) {
  const [members] = await q.query(
    `SELECT u.id, u.email, u.global_role,
            (SELECT COUNT(*) FROM user_companies x WHERE x.user_id = u.id AND x.company_id <> ?) AS other_companies
     FROM user_companies uc INNER JOIN users u ON u.id = uc.user_id WHERE uc.company_id = ?`,
    [companyId, companyId]
  );
  const exclusive = members
    .filter((m) => m.global_role !== 'superadmin' && Number(m.other_companies) === 0)
    .map((m) => ({ id: m.id, email: normalizeEmail(m.email) }));
  return { members, exclusive, kept: members.length - exclusive.length };
}

// files of the company: referenced by rows (present on disk) + orphans named "<companyId>-..." in the upload folders
async function collectCompanyFiles(companyId) {
  const files = await listCompanyFiles(companyId);
  const targets = new Map(files.filter((f) => f.abs && f.status === 'present').map((f) => [f.abs, f.size_bytes || 0]));
  for (const dir of ['company-logos', 'vehicles', 'signatures', 'work-orders', 'projects', 'interventions', 'signed-reports']) {
    const full = path.join(UPLOADS_ROOT, dir);
    if (!fs.existsSync(full)) continue;
    for (const name of fs.readdirSync(full)) {
      if (name.startsWith(`${companyId}-`)) {
        const abs = path.join(full, name);
        if (fs.statSync(abs).isFile()) targets.set(abs, fs.statSync(abs).size);
      }
    }
  }
  return targets;
}

// tenant tables this module does not know that still hold rows of the company: never delete blindly
async function findUnknownTenantTables(q, companyId) {
  const [tenantTables] = await q.query(
    "SELECT DISTINCT TABLE_NAME AS name FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'company_id'"
  );
  const known = new Set([...COMPANY_TABLES.map((x) => x.name), ...SPECIAL]);
  const unknown = [];
  for (const { name } of tenantTables) {
    if (known.has(name)) continue;
    const [[row]] = await q.query(`SELECT COUNT(*) AS c FROM \`${name}\` WHERE company_id = ?`, [companyId]);
    if (Number(row.c) > 0) unknown.push({ name, count: Number(row.c) });
  }
  return unknown;
}

// tables with a user_id column that are neither deleted nor deliberately kept, holding rows of these users
async function findUnknownUserTables(q, userIds) {
  if (!userIds.length) return [];
  const [cols] = await q.query(
    "SELECT DISTINCT TABLE_NAME AS name FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'user_id'"
  );
  const known = new Set([...USER_TABLES, ...USER_REFERENCES_KEPT, ...COMPANY_TABLES.map((x) => x.name)]);
  const unknown = [];
  for (const { name } of cols) {
    if (known.has(name)) continue;
    const [[row]] = await q.query(`SELECT COUNT(*) AS c FROM \`${name}\` WHERE user_id IN (?)`, [userIds]);
    if (Number(row.c) > 0) unknown.push({ name, count: Number(row.c) });
  }
  return unknown;
}

// everything the company purge needs to know (read-only)
async function buildCompanyPurgePlan(q, companyId) {
  const counts = await countCompanyRows(q, companyId);
  const { members, exclusive, kept } = await loadCompanyMembers(q, companyId);
  const files = await collectCompanyFiles(companyId);
  const unknown = await findUnknownTenantTables(q, companyId);
  const unknownUser = await findUnknownUserTables(q, exclusive.map((u) => u.id));
  return { counts, members, exclusive, kept, files, unknown: [...unknown, ...unknownUser.map((u) => ({ ...u, name: `${u.name}.user_id` }))] };
}

// Does the company still have a live (billing) Stripe subscription? Same meaning as hasLiveStripeSubscription in utils/stripe-billing.js
// (a Stripe subscription id that is not already canceled). Nothing is ever sent to Stripe from here.
async function findLiveSubscription(q, companyId, { lock = false } = {}) {
  const [[sub]] = await q.query(
    `SELECT status, stripe_subscription_id FROM company_subscriptions WHERE company_id = ? LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
    [companyId]
  );
  return Boolean(sub && sub.stripe_subscription_id && sub.status !== 'canceled');
}

// Deletes everything of ONE user account (identities, tokens, notifications, consents, push, sessions, invitations and queued mail to the address,
// memberships, the users row). users: [{id, email}]. Rows that only reference the user as history of a company are kept (USER_REFERENCES_KEPT).
async function deleteUserAccounts(conn, users) {
  const ids = users.map((u) => u.id);
  if (!ids.length) return { users: 0 };
  const emails = [...new Set(users.map((u) => u.email).filter(Boolean))];
  const result = {};
  for (const table of USER_TABLES) {
    try {
      const [res] = await conn.query(`DELETE FROM ${table} WHERE user_id IN (?)`, [ids]);
      result[table] = res.affectedRows;
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }
  }
  if (emails.length) {
    for (const [table, column] of [['invitations', 'email'], ['email_outbox', 'to_email']]) {
      try {
        const [res] = await conn.query(`DELETE FROM ${table} WHERE LOWER(${column}) IN (?)`, [emails]);
        result[table] = (result[table] || 0) + res.affectedRows;
      } catch (err) {
        if (!isMissingTable(err)) throw err;
      }
    }
  }
  try {
    const [res] = await conn.query('DELETE FROM email_outbox WHERE user_id IN (?)', [ids]);
    result.email_outbox = (result.email_outbox || 0) + res.affectedRows;
  } catch (err) {
    if (!isMissingTable(err)) throw err;
  }
  let sessions = 0;
  for (const id of ids) {
    try {
      const [res] = await conn.query('DELETE FROM sessions WHERE data LIKE ? OR data LIKE ?', [`%"user_id":${id},%`, `%"user_id":${id}}%`]);
      sessions += res.affectedRows;
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }
  }
  result.sessions = sessions;
  const [mem] = await conn.query('DELETE FROM user_companies WHERE user_id IN (?)', [ids]);
  result.user_companies = mem.affectedRows;
  const [del] = await conn.query('DELETE FROM users WHERE id IN (?)', [ids]);
  result.users = del.affectedRows;
  return result;
}

// Deletes the company rows + exclusive users inside the caller's transaction. Returns {rows, userResult}. The caller writes the audit row
// (company_id NULL) and commits; files are removed afterwards with removeFiles().
async function purgeCompanyRows(conn, companyId, plan) {
  const rows = {};
  for (const tbl of COMPANY_TABLES) {
    try {
      const [res] = await conn.query(deleteSql(tbl), [companyId]);
      rows[tbl.name] = res.affectedRows;
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }
  }
  // exclusive users are deleted with their accounts (memberships included); kept users (other company / superadmin) are only detached
  const exclusiveIds = plan.exclusive.map((u) => u.id);
  let userResult = { users: 0 };
  // detach: users.company_id has a RESTRICT foreign key to companies
  await conn.query('UPDATE users SET company_id = NULL WHERE company_id = ?', [companyId]);
  try {
    await conn.query('UPDATE users SET last_active_company_id = NULL WHERE last_active_company_id = ?', [companyId]);
  } catch (err) {
    if (!isMissingColumn(err)) throw err;
  }
  if (exclusiveIds.length) userResult = await deleteUserAccounts(conn, plan.exclusive);
  await conn.query('DELETE FROM user_companies WHERE company_id = ?', [companyId]);
  await conn.query('DELETE FROM companies WHERE id = ? LIMIT 1', [companyId]);
  return { rows, userResult };
}

// Read-only look at one account by e-mail for the "delete account completely" tool (no personal data beyond the typed e-mail).
async function buildUserPurgePlan(q, email) {
  const clean = normalizeEmail(email);
  const [[user]] = await q.query(
    'SELECT id, email, global_role FROM users WHERE LOWER(email) = ? OR LOWER(username) = ? ORDER BY (LOWER(email) = ?) DESC LIMIT 1',
    [clean, clean, clean]
  );
  if (!user) return { found: false };
  const [[mem]] = await q.query('SELECT COUNT(*) AS c FROM user_companies WHERE user_id = ?', [user.id]);
  const memberships = Number(mem.c);
  const counts = [];
  for (const table of USER_TABLES) {
    try {
      const [[row]] = await q.query(`SELECT COUNT(*) AS c FROM ${table} WHERE user_id = ?`, [user.id]);
      counts.push({ name: table, count: Number(row.c) });
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }
  }
  for (const [table, column] of [['invitations', 'email'], ['email_outbox', 'to_email']]) {
    try {
      const [[row]] = await q.query(`SELECT COUNT(*) AS c FROM ${table} WHERE LOWER(${column}) = ?`, [clean]);
      const existing = counts.find((c) => c.name === table);
      if (existing) existing.count += Number(row.c); else counts.push({ name: table, count: Number(row.c) });
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }
  }
  const blockers = [];
  for (const { table, column } of USER_BLOCKERS) {
    try {
      const [[row]] = await q.query(`SELECT COUNT(*) AS c FROM ${table} WHERE ${column} = ?`, [user.id]);
      if (Number(row.c) > 0) blockers.push({ name: `${table}.${column}`, count: Number(row.c) });
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }
  }
  const unknown = await findUnknownUserTables(q, [user.id]);
  return {
    found: true,
    user: { id: user.id, email: normalizeEmail(user.email) },
    is_superadmin: user.global_role === 'superadmin',
    memberships,
    counts,
    blockers,
    unknown,
  };
}

// Deletes one account in the caller's transaction (the caller has already checked superadmin / memberships / blockers).
async function purgeUserRows(conn, user) {
  return deleteUserAccounts(conn, [{ id: user.id, email: user.email }]);
}

function removeFiles(targets) {
  let removed = 0;
  for (const abs of targets.keys()) {
    try { fs.unlinkSync(abs); removed += 1; } catch (err) { console.error(`could not delete file ${abs}: ${err.message}`); }
  }
  return removed;
}

module.exports = {
  COMPANY_TABLES,
  SPECIAL,
  USER_TABLES,
  USER_BLOCKERS,
  UPLOADS_ROOT,
  isMissingTable,
  normalizeEmail,
  countCompanyRows,
  loadCompanyMembers,
  collectCompanyFiles,
  findUnknownTenantTables,
  findUnknownUserTables,
  buildCompanyPurgePlan,
  findLiveSubscription,
  deleteUserAccounts,
  purgeCompanyRows,
  buildUserPurgePlan,
  purgeUserRows,
  removeFiles,
};
