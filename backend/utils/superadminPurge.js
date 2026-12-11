'use strict';
// Superadmin: PERMANENT deletion ("Izbrisi KOMPLETNO"). Same safety pattern as the other audited superadmin actions (superadminActions.js):
// reason (>= 5 chars) + the superadmin's own current password + the exact confirmation phrase, one transaction, an audit row that stays
// (company_id NULL, no personal data). Deletion logic and table lists: utils/purgeCompany.js. Docs: docs/infrastructure.md section 17.
//   GET  /api/superadmin/companies/:id/purge-preview
//   POST /api/superadmin/companies/:id/purge        { reason, password, confirm }
//   GET  /api/superadmin/users/purge-preview?email=
//   POST /api/superadmin/users/purge                { email, reason, password, confirm }
const db = require('../db');
const { logAudit } = require('./auditLog');
const { ActionError, parseId, verifyActorPassword, MIN_REASON, MAX_REASON } = require('./superadminActions');
const purge = require('./purgeCompany');

const CONFIRM_PHRASE = 'IZBRISI KOMPLETNO';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const sum = (list) => list.reduce((a, c) => a + c.count, 0);
const rowsTotal = (rows) => Object.values(rows).reduce((a, n) => a + Number(n || 0), 0);

const respondError = (res, err, label) => {
  if (err instanceof ActionError) return res.status(err.status).json(err.body);
  console.error(`[SUPERADMIN ${label}]`, err);
  return res.status(500).json({ error: 'Database error' });
};

// shared input checks for the two POST actions: actor, reason, password, confirmation phrase (before the password is verified)
const readCommon = (req) => {
  const actorId = parseId(req.session?.user_id);
  if (!actorId) throw new ActionError(401, 'Not authenticated', 'not_authenticated');
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (reason.length < MIN_REASON || reason.length > MAX_REASON) {
    throw new ActionError(400, `reason must be ${MIN_REASON}-${MAX_REASON} characters`, 'reason_required');
  }
  if (typeof body.password !== 'string' || !body.password) throw new ActionError(400, 'Password is required', 'password_required');
  if (typeof body.confirm !== 'string' || body.confirm.trim() !== CONFIRM_PHRASE) {
    throw new ActionError(400, `Type ${CONFIRM_PHRASE} to confirm`, 'confirmation_mismatch');
  }
  return { actorId, body, reason };
};

const readEmail = (value) => {
  const email = purge.normalizeEmail(value);
  if (!EMAIL_RE.test(email) || email.length > 190) throw new ActionError(400, 'Invalid email', 'invalid_request');
  return email;
};

// ---- company ----
const companyPreview = async (req, res) => {
  try {
    const companyId = parseId(req.params?.id);
    if (!companyId) throw new ActionError(400, 'Invalid company id', 'invalid_request');
    const [[company]] = await db.query('SELECT id, name FROM companies WHERE id = ? LIMIT 1', [companyId]);
    if (!company) throw new ActionError(404, 'Company not found', 'company_not_found');
    const plan = await purge.buildCompanyPurgePlan(db, companyId);
    const liveSubscription = await purge.findLiveSubscription(db, companyId);
    let bytes = 0;
    for (const size of plan.files.values()) bytes += Number(size) || 0;
    return res.json({
      company: { id: company.id, name: company.name },
      confirm_phrase: CONFIRM_PHRASE,
      counts: plan.counts.filter((c) => c.count > 0),
      rows_total: sum(plan.counts),
      members: plan.members.length,
      users_deleted: plan.exclusive.length,
      users_kept: plan.kept,
      files: plan.files.size,
      file_bytes: bytes,
      blockers: {
        subscription_active: liveSubscription,
        unknown_tables: plan.unknown,
      },
      can_purge: !liveSubscription && plan.unknown.length === 0,
    });
  } catch (err) {
    return respondError(res, err, 'PURGE PREVIEW');
  }
};

const companyPurge = async (req, res) => {
  let conn = null;
  let files = null;
  try {
    const { actorId, reason } = readCommon(req);
    const companyId = parseId(req.params?.id);
    if (!companyId) throw new ActionError(400, 'Invalid company id', 'invalid_request');
    await verifyActorPassword(req, actorId, req.body.password, { action: 'purge_company', companyId });

    conn = await db.getConnection();
    await conn.beginTransaction();
    const [[company]] = await conn.query('SELECT id, name FROM companies WHERE id = ? LIMIT 1 FOR UPDATE', [companyId]);
    if (!company) throw new ActionError(404, 'Company not found', 'company_not_found');
    if (await purge.findLiveSubscription(conn, companyId, { lock: true })) {
      throw new ActionError(409, 'Cancel the Stripe subscription first, then delete the company', 'subscription_active');
    }
    const plan = await purge.buildCompanyPurgePlan(conn, companyId);
    if (plan.unknown.length) {
      throw new ActionError(409, 'Unknown tables hold data of this company', 'unknown_tables', { tables: plan.unknown });
    }
    const { rows, userResult } = await purge.purgeCompanyRows(conn, companyId, plan);
    await logAudit({
      userId: actorId,
      companyId: null,
      action: 'superadmin_purge_company',
      metadata: {
        reason,
        purged_company_id: companyId,
        company_name: company.name,
        rows_total: rowsTotal(rows),
        users_deleted: userResult.users || 0,
        users_kept: plan.kept,
        files: plan.files.size,
      },
      connection: conn,
      throwOnError: true,
    });
    await conn.commit();
    files = plan.files;
    const filesRemoved = purge.removeFiles(files);
    return res.json({
      success: true,
      action: 'purge_company',
      company_id: companyId,
      rows_total: rowsTotal(rows),
      users_deleted: userResult.users || 0,
      users_kept: plan.kept,
      files_removed: filesRemoved,
    });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (rollbackErr) { console.error('Purge rollback failed:', rollbackErr); }
    }
    return respondError(res, err, 'PURGE COMPANY');
  } finally {
    if (conn) conn.release();
  }
};

// ---- user without any membership ----
const classifyUser = (plan) => {
  if (!plan.found) return 'user_not_found';
  if (plan.is_superadmin) return 'cannot_target_superadmin';
  if (plan.memberships > 0) return 'user_has_membership';
  if (plan.blockers.length) return 'user_has_company_data';
  if (plan.unknown.length) return 'unknown_tables';
  return null;
};

const userPreview = async (req, res) => {
  try {
    const email = readEmail(req.query?.email);
    const plan = await purge.buildUserPurgePlan(db, email);
    if (!plan.found) return res.json({ found: false, email, confirm_phrase: CONFIRM_PHRASE, can_purge: false, blocked_by: 'user_not_found' });
    const blockedBy = classifyUser(plan);
    return res.json({
      found: true,
      email,
      confirm_phrase: CONFIRM_PHRASE,
      is_superadmin: plan.is_superadmin,
      memberships: plan.memberships,
      counts: plan.counts.filter((c) => c.count > 0),
      rows_total: sum(plan.counts),
      blockers: plan.blockers,
      unknown_tables: plan.unknown,
      can_purge: !blockedBy,
      blocked_by: blockedBy,
    });
  } catch (err) {
    return respondError(res, err, 'USER PURGE PREVIEW');
  }
};

const userPurge = async (req, res) => {
  let conn = null;
  try {
    const { actorId, body, reason } = readCommon(req);
    const email = readEmail(body.email);
    await verifyActorPassword(req, actorId, body.password, { action: 'purge_user', companyId: null });

    conn = await db.getConnection();
    await conn.beginTransaction();
    const [[locked]] = await conn.query(
      'SELECT id FROM users WHERE LOWER(email) = ? OR LOWER(username) = ? ORDER BY (LOWER(email) = ?) DESC LIMIT 1 FOR UPDATE',
      [email, email, email]
    );
    if (!locked) throw new ActionError(404, 'User not found', 'user_not_found');
    const plan = await purge.buildUserPurgePlan(conn, email);
    const blockedBy = classifyUser(plan);
    if (blockedBy === 'cannot_target_superadmin') throw new ActionError(403, 'Superadmin accounts cannot be deleted here', blockedBy);
    if (blockedBy === 'user_has_membership') {
      throw new ActionError(409, 'The user is a member of a company: delete the company completely or remove the user from it first', blockedBy);
    }
    if (blockedBy === 'user_has_company_data') {
      throw new ActionError(409, 'Company data (projects) still references this user', blockedBy, { blockers: plan.blockers });
    }
    if (blockedBy) throw new ActionError(409, 'Unknown tables hold data of this user', blockedBy, { tables: plan.unknown });

    const result = await purge.purgeUserRows(conn, plan.user);
    await logAudit({
      userId: actorId,
      companyId: null,
      action: 'superadmin_purge_user',
      metadata: { reason, purged_user_id: plan.user.id, rows: result, rows_total: rowsTotal(result) },
      connection: conn,
      throwOnError: true,
    });
    await conn.commit();
    return res.json({ success: true, action: 'purge_user', rows_total: rowsTotal(result) });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (rollbackErr) { console.error('Purge rollback failed:', rollbackErr); }
    }
    return respondError(res, err, 'PURGE USER');
  } finally {
    if (conn) conn.release();
  }
};

module.exports = { companyPreview, companyPurge, userPreview, userPurge, CONFIRM_PHRASE };
