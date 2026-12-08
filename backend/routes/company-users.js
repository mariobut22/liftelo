const express = require('express');
const router = express.Router();
const db = require('../db');
const { logAudit } = require('../utils/auditLog');
const { isCompanyAdmin } = require('../utils/membership');
const { checkRoleCapacity, roleLimitErrorBody } = require('../utils/subscriptions');
const { anonymizeUser, PrivacyError, isAnonymizedEmail } = require('../utils/userPrivacy');
const { endUserSessions, hasLastSeenColumn, ONLINE_WINDOW_MS } = require('../utils/userSessions');
const { createResetToken, RESET_TTL_MINUTES } = require('../utils/passwordReset');
const { enqueueEmail } = require('../utils/email-outbox');
const { getEmailTranslations } = require('../utils/emailService');
const { passwordResetTemplate } = require('../utils/emailTemplates/passwordResetTemplate');
const { getRecipientLanguage } = require('../utils/i18n/getResolvedLanguage');
const { queueInviteEmail } = require('../utils/inviteEmail');

// Company user management for the ADMIN of a company (mounted at /api/company-users behind requireCompanyContext +
// requireSubscriptionAccess, so a viewer can never write and a locked workspace is read-only for admins).
// Source of truth for membership = user_companies (users.company_id is a legacy column). Every query is scoped by
// req.companyId; the target of an action must be a member of THAT company (otherwise 404 user_not_found).
// Errors: { error: '<stable English>', code } - translated in the frontend (common:apiErrors.codes.*).

const ROLES = ['admin', 'technician', 'viewer'];
const LOGIN_ACTIONS = "('login', 'login_google', 'login_apple')";

const fail = (res, status, error, code, extra = {}) => res.status(status).json({ error, code, ...extra });
const parseId = (value) => (/^[1-9]\d{0,9}$/.test(String(value)) ? Number(value) : null);

// ---- admin gate -----------------------------------------------------------------------------------------------------
router.use(async (req, res, next) => {
  try {
    const userId = req.session?.user_id;
    const companyId = req.companyId;
    if (!userId || !companyId) return fail(res, 403, 'Forbidden', 'forbidden');
    const allowed = await isCompanyAdmin({ userId, companyId, globalRole: req.session?.global_role });
    if (!allowed) return fail(res, 403, 'Forbidden', 'forbidden');
    return next();
  } catch (err) {
    console.error('company-users admin check failed:', err);
    return fail(res, 500, 'Database error', 'database_error');
  }
});

// ---- in-memory rate limit for reset links (per admin and per target user) -------------------------------------------
const RESET_WINDOW_MS = 15 * 60 * 1000;
const RESET_MAX_PER_ADMIN = 10;
const RESET_MAX_PER_TARGET = 3;
const resetHits = new Map();
const hitsIn = (key, now) => {
  const list = (resetHits.get(key) || []).filter((ts) => now - ts < RESET_WINDOW_MS);
  resetHits.set(key, list);
  return list;
};
// Returns true when allowed (and records the attempt).
const allowResetAttempt = (adminId, companyId, targetId) => {
  const now = Date.now();
  const adminKey = `a:${adminId}`;
  const targetKey = `t:${companyId}:${targetId}`;
  if (hitsIn(adminKey, now).length >= RESET_MAX_PER_ADMIN || hitsIn(targetKey, now).length >= RESET_MAX_PER_TARGET) return false;
  resetHits.get(adminKey).push(now);
  resetHits.get(targetKey).push(now);
  if (resetHits.size > 5000) {
    for (const [key, list] of resetHits) {
      if (!list.some((ts) => now - ts < RESET_WINDOW_MS)) resetHits.delete(key);
    }
  }
  return true;
};

// ---- helpers --------------------------------------------------------------------------------------------------------
const statusOf = (row) => {
  if (isAnonymizedEmail(row.email)) return 'disabled';
  if (row.is_active === 0 || row.disabled_at) {
    // account created by an admin / invite that has no password yet
    return row.invite_token && !row.password_hash ? 'invited' : 'disabled';
  }
  return 'active';
};

const isoAgo = (seconds) => (seconds === null || seconds === undefined ? null : new Date(Date.now() - Number(seconds) * 1000).toISOString());

const serializeMember = (row, { actorId, activeAdminIds }) => {
  const erased = isAnonymizedEmail(row.email);
  const status = statusOf(row);
  const isSelf = Number(row.id) === Number(actorId);
  const isSuperadmin = row.global_role === 'superadmin';
  const otherCompanies = Number(row.other_companies || 0);
  const manageable = !isSuperadmin && otherCompanies === 0 && !erased;
  const isLastAdmin = row.role === 'admin' && status === 'active' && activeAdminIds.length === 1 && Number(activeAdminIds[0]) === Number(row.id);
  const lastSeenSeconds = row.last_seen_seconds === null || row.last_seen_seconds === undefined ? null : Math.max(0, Number(row.last_seen_seconds));
  const lastLoginSeconds = row.last_login_seconds === null || row.last_login_seconds === undefined ? null : Math.max(0, Number(row.last_login_seconds));
  return {
    id: Number(row.id),
    email: erased ? null : row.email,
    full_name: erased ? null : row.full_name || null,
    role: row.role,
    status,
    erased,
    is_self: isSelf,
    is_superadmin: isSuperadmin,
    other_companies: otherCompanies,
    is_last_admin: isLastAdmin,
    created_at: row.created_at ? new Date(row.created_at).toISOString() : null,
    last_login_at: isoAgo(lastLoginSeconds),
    last_login_seconds_ago: lastLoginSeconds,
    last_seen_at: isoAgo(lastSeenSeconds),
    last_seen_seconds_ago: lastSeenSeconds,
    online: status === 'active' && lastSeenSeconds !== null && lastSeenSeconds * 1000 <= ONLINE_WINDOW_MS,
    // what the UI may offer (the server enforces the same rules again on every action)
    can: {
      edit_name: manageable,
      edit_role: !isSelf && !isSuperadmin && !erased && status !== 'invited',
      disable: manageable && !isSelf && status === 'active',
      enable: manageable && status === 'disabled',
      remove: manageable && !isSelf,
      reset_password: manageable && !isSelf && status === 'active',
      sign_out: manageable && !isSelf,
    },
  };
};

const memberSelect = (withLastSeen) => `
  SELECT u.id, u.email, u.full_name, u.username, u.is_active, u.disabled_at, u.global_role, u.created_at,
         u.invite_token, u.password_hash, uc.role,
         ${withLastSeen ? 'TIMESTAMPDIFF(SECOND, u.last_seen_at, NOW())' : 'NULL'} AS last_seen_seconds,
         (SELECT TIMESTAMPDIFF(SECOND, MAX(al.created_at), NOW()) FROM audit_logs al
           WHERE al.user_id = u.id AND al.action IN ${LOGIN_ACTIONS}) AS last_login_seconds,
         (SELECT COUNT(*) FROM user_companies x WHERE x.user_id = u.id AND x.company_id <> uc.company_id) AS other_companies
  FROM user_companies uc
  INNER JOIN users u ON u.id = uc.user_id`;

const loadActiveAdminIds = async (companyId) => {
  const [rows] = await db.query(
    `SELECT u.id FROM user_companies uc INNER JOIN users u ON u.id = uc.user_id
     WHERE uc.company_id = ? AND uc.role = 'admin' AND u.is_active = 1 AND u.disabled_at IS NULL`,
    [companyId]
  );
  return rows.map((r) => Number(r.id));
};

const loadMember = async (companyId, targetId, actorId) => {
  const withLastSeen = await hasLastSeenColumn();
  const [[row]] = await db.query(`${memberSelect(withLastSeen)} WHERE uc.company_id = ? AND uc.user_id = ? LIMIT 1`, [companyId, targetId]);
  if (!row) return null;
  const activeAdminIds = await loadActiveAdminIds(companyId);
  return serializeMember(row, { actorId, activeAdminIds });
};

// Month statistics (calendar month of the database clock). RMS = visits by user_id; interventions = created by the user or
// naming him/her as (second) technician (interventions store names as text); work orders = completed this month and either
// closed by the user or assigned to him/her.
const loadMonthStats = async (companyId, targetId) => {
  const [[user]] = await db.query(
    `SELECT u.id, u.username, u.full_name, u.email FROM user_companies uc INNER JOIN users u ON u.id = uc.user_id
     WHERE uc.company_id = ? AND uc.user_id = ? LIMIT 1`,
    [companyId, targetId]
  );
  if (!user) return null;
  const names = [...new Set([user.username, user.full_name, user.email].filter((n) => typeof n === 'string' && n.trim() !== ''))];
  const nameSql = names.length > 0 ? names.map(() => '?').join(', ') : "''";
  const monthStart = "DATE_FORMAT(NOW(), '%Y-%m-01')";

  const [[rms]] = await db.query(
    `SELECT COUNT(*) AS cnt FROM rms_visits WHERE company_id = ? AND user_id = ? AND created_at >= ${monthStart}`,
    [companyId, targetId]
  );
  const [[interventions]] = await db.query(
    `SELECT COUNT(*) AS cnt FROM interventions
     WHERE company_id = ? AND created_at >= ${monthStart}
       AND (created_by_user_id = ? OR technician IN (${nameSql}) OR second_technician IN (${nameSql}))`,
    [companyId, targetId, ...names, ...names]
  );
  const [[workOrders]] = await db.query(
    `SELECT COUNT(DISTINCT w.id) AS cnt FROM work_orders w
     LEFT JOIN work_order_users wou ON wou.work_order_id = w.id AND wou.company_id = w.company_id
     WHERE w.company_id = ? AND w.status = 'completed' AND w.closed_at >= ${monthStart}
       AND (w.closed_by_user_id = ? OR wou.user_id = ?)`,
    [companyId, targetId, targetId]
  );
  const [[month]] = await db.query("SELECT DATE_FORMAT(NOW(), '%Y-%m') AS m");
  return {
    month: month.m,
    rms: Number(rms.cnt),
    interventions: Number(interventions.cnt),
    work_orders_completed: Number(workOrders.cnt),
  };
};

// Locks the active admins of the company (serialises concurrent demote/disable/remove) and tells whether `targetId` is the last one.
const isLastActiveAdmin = async (conn, companyId, targetId) => {
  const [rows] = await conn.query(
    `SELECT u.id FROM user_companies uc INNER JOIN users u ON u.id = uc.user_id
     WHERE uc.company_id = ? AND uc.role = 'admin' AND u.is_active = 1 AND u.disabled_at IS NULL
     FOR UPDATE`,
    [companyId]
  );
  const ids = rows.map((r) => Number(r.id));
  return ids.includes(Number(targetId)) && ids.length === 1;
};

// Runs `work(conn, target)` in a transaction with the target row locked. `target` = raw member row.
// work may return a value; throw a Reject to answer with an error (rolls back).
class Reject extends Error {
  constructor(status, error, code, extra = {}) {
    super(error);
    this.status = status;
    this.body = { error, code, ...extra };
  }
}

const withTarget = async (req, res, work) => {
  const companyId = req.companyId;
  const actorId = req.session.user_id;
  const targetId = parseId(req.params.id);
  if (!targetId) return fail(res, 400, 'Invalid user id', 'invalid_request');
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [[target]] = await conn.query(
      `SELECT u.id, u.email, u.full_name, u.is_active, u.disabled_at, u.global_role, u.invite_token, u.password_hash, uc.role,
              (SELECT COUNT(*) FROM user_companies x WHERE x.user_id = u.id AND x.company_id <> uc.company_id) AS other_companies
       FROM user_companies uc INNER JOIN users u ON u.id = uc.user_id
       WHERE uc.company_id = ? AND uc.user_id = ? LIMIT 1 FOR UPDATE`,
      [companyId, targetId]
    );
    if (!target) throw new Reject(404, 'User not found in company', 'user_not_found');
    const result = await work(conn, { ...target, id: Number(target.id), isSelf: Number(target.id) === Number(actorId) });
    await conn.commit();
    return res.json({ success: true, ...(result || {}) });
  } catch (err) {
    try { await conn.rollback(); } catch (rollbackErr) { console.error('company-users rollback failed:', rollbackErr); }
    if (err instanceof Reject) return res.status(err.status).json(err.body);
    console.error('company-users action failed:', err);
    return fail(res, 500, 'Database error', 'database_error');
  } finally {
    conn.release();
  }
};

const requireManageable = (target) => {
  if (target.global_role === 'superadmin' || Number(target.other_companies) > 0 || isAnonymizedEmail(target.email)) {
    throw new Reject(403, 'This account cannot be managed by a company admin', 'user_not_manageable');
  }
};

// ---- list -----------------------------------------------------------------------------------------------------------
router.get('/', async (req, res) => {
  const companyId = req.companyId;
  const actorId = req.session.user_id;
  try {
    const withLastSeen = await hasLastSeenColumn();
    const [rows] = await db.query(
      `${memberSelect(withLastSeen)} WHERE uc.company_id = ?
       ORDER BY (u.is_active = 1 AND u.disabled_at IS NULL) DESC, FIELD(uc.role, 'admin', 'technician', 'viewer'), u.full_name ASC, u.email ASC`,
      [companyId]
    );
    const activeAdminIds = rows
      .filter((r) => r.role === 'admin' && r.is_active === 1 && !r.disabled_at)
      .map((r) => Number(r.id));
    const members = rows.map((row) => serializeMember(row, { actorId, activeAdminIds }));

    // pending e-mail invitations (never the token)
    const [invites] = await db.query(
      `SELECT id, email, role, expires_at, created_at FROM invitations
       WHERE company_id = ? AND status = 'pending' AND expires_at > NOW()
       ORDER BY created_at DESC`,
      [companyId]
    );
    return res.json({
      members,
      invitations: invites.map((i) => ({
        invitation_id: Number(i.id),
        email: i.email,
        role: i.role,
        status: 'invited',
        expires_at: i.expires_at ? new Date(i.expires_at).toISOString() : null,
      })),
      email_configured: isEmailConfigured(),
    });
  } catch (err) {
    console.error('company-users list failed:', err);
    return fail(res, 500, 'Database error', 'database_error');
  }
});

// ---- detail + month stats ------------------------------------------------------------------------------------------
router.get('/:id', async (req, res) => {
  const targetId = parseId(req.params.id);
  if (!targetId) return fail(res, 400, 'Invalid user id', 'invalid_request');
  try {
    const member = await loadMember(req.companyId, targetId, req.session.user_id);
    if (!member) return fail(res, 404, 'User not found in company', 'user_not_found');
    const companyId = req.companyId;
    const month_stats = await loadMonthStats(companyId, targetId);
    const [latestRms] = await db.query(
      `SELECT r.id, r.location_id, l.name AS location_name, r.created_at
       FROM rms_visits r LEFT JOIN locations l ON l.id = r.location_id AND l.company_id = r.company_id
       WHERE r.company_id = ? AND r.user_id = ? ORDER BY r.created_at DESC, r.id DESC LIMIT 5`,
      [companyId, targetId]
    );
    const [[nameRow]] = await db.query('SELECT username, full_name, email FROM users WHERE id = ? LIMIT 1', [targetId]);
    const names = [...new Set([nameRow?.username, nameRow?.full_name, nameRow?.email].filter((n) => typeof n === 'string' && n.trim() !== ''))];
    const nameSql = names.length > 0 ? names.map(() => '?').join(', ') : "''";
    const [latestInterventions] = await db.query(
      `SELECT i.id, i.location_id, l.name AS location_name, i.created_at
       FROM interventions i LEFT JOIN locations l ON l.id = i.location_id AND l.company_id = i.company_id
       WHERE i.company_id = ? AND (i.created_by_user_id = ? OR i.technician IN (${nameSql}) OR i.second_technician IN (${nameSql}))
       ORDER BY i.created_at DESC, i.id DESC LIMIT 5`,
      [companyId, targetId, ...names, ...names]
    );
    const iso = (d) => (d ? new Date(d).toISOString() : null);
    return res.json({
      member,
      month_stats,
      latest_rms: latestRms.map((r) => ({ id: r.id, location_id: r.location_id, location_name: r.location_name, created_at: iso(r.created_at) })),
      latest_interventions: latestInterventions.map((r) => ({ id: r.id, location_id: r.location_id, location_name: r.location_name, created_at: iso(r.created_at) })),
      email_configured: isEmailConfigured(),
    });
  } catch (err) {
    console.error('company-users detail failed:', err);
    return fail(res, 500, 'Database error', 'database_error');
  }
});

router.get('/:id/month-stats', async (req, res) => {
  const targetId = parseId(req.params.id);
  if (!targetId) return fail(res, 400, 'Invalid user id', 'invalid_request');
  try {
    const stats = await loadMonthStats(req.companyId, targetId);
    if (!stats) return fail(res, 404, 'User not found in company', 'user_not_found');
    return res.json(stats);
  } catch (err) {
    console.error('company-users month stats failed:', err);
    return fail(res, 500, 'Database error', 'database_error');
  }
});

// ---- edit (role and/or name) -----------------------------------------------------------------------------------------
router.patch('/:id', async (req, res) => {
  const companyId = req.companyId;
  const actorId = req.session.user_id;
  const body = req.body || {};
  const hasRole = body.role !== undefined;
  const hasName = body.full_name !== undefined;
  if (!hasRole && !hasName) return fail(res, 400, 'Nothing to change', 'invalid_request');
  if (hasRole && !ROLES.includes(body.role)) return fail(res, 400, 'Invalid role', 'invalid_role');
  let fullName = null;
  if (hasName) {
    fullName = typeof body.full_name === 'string' ? body.full_name.trim() : '';
    if (!fullName || fullName.length > 255) return fail(res, 400, 'Invalid name', 'invalid_request');
  }

  return withTarget(req, res, async (conn, target) => {
    if (isAnonymizedEmail(target.email)) throw new Reject(409, 'User is already anonymised', 'user_erased');
    if (target.global_role === 'superadmin') throw new Reject(403, 'This account cannot be managed by a company admin', 'user_not_manageable');
    const status = statusOf(target);
    const changed = [];

    if (hasName && fullName !== (target.full_name || '')) {
      requireManageable(target);
      await conn.query('UPDATE users SET full_name = ? WHERE id = ? LIMIT 1', [fullName, target.id]);
      changed.push('full_name');
    }

    if (hasRole && body.role !== target.role) {
      if (target.isSelf) throw new Reject(400, 'You cannot change your own role', 'cannot_change_own_role');
      if (status === 'invited') throw new Reject(409, 'User has not accepted the invitation yet', 'invalid_user_state');
      if (target.role === 'admin' && status === 'active' && (await isLastActiveAdmin(conn, companyId, target.id))) {
        throw new Reject(409, 'The last admin of the company cannot be demoted, disabled or removed', 'last_admin_protected');
      }
      if (status === 'active') {
        const capacity = await checkRoleCapacity(companyId, body.role);
        if (!capacity.allowed) throw new Reject(409, 'Role limit reached', 'role_limit_reached', roleLimitErrorBody(capacity));
      }
      await conn.query('UPDATE user_companies SET role = ? WHERE company_id = ? AND user_id = ? LIMIT 1', [body.role, companyId, target.id]);
      await logAudit({
        userId: actorId, companyId, action: 'company_user_role_changed',
        metadata: { target_user_id: target.id, from: target.role, to: body.role }, connection: conn, throwOnError: true,
      });
      changed.push('role');
    }

    if (changed.includes('full_name')) {
      await logAudit({
        userId: actorId, companyId, action: 'company_user_updated',
        metadata: { target_user_id: target.id, fields: ['full_name'] }, connection: conn, throwOnError: true,
      });
    }
    return { changed };
  });
});

// ---- disable / enable ----------------------------------------------------------------------------------------------
// Resend a pending invitation: same token (the link already sent keeps working), validity renewed for 48 h, e-mail queued again.
// Limited to one resend per invitation per minute.
const lastResend = new Map();
router.post('/invitations/:invitationId/resend', async (req, res) => {
  const invitationId = parseId(req.params.invitationId);
  if (!invitationId) return fail(res, 400, 'Invalid invitation id', 'invalid_request');
  try {
    const companyId = req.companyId;
    const [[invite]] = await db.query(
      'SELECT id, email, role, token, status FROM invitations WHERE id = ? AND company_id = ? LIMIT 1',
      [invitationId, companyId]
    );
    if (!invite) return fail(res, 404, 'Invitation not found', 'invitation_not_found');
    if (invite.status !== 'pending') return fail(res, 409, 'Invitation is not pending', 'invalid_invitation_state');

    const key = `${companyId}:${invitationId}`;
    const now = Date.now();
    if (now - (lastResend.get(key) || 0) < 60_000) {
      return fail(res, 429, 'Please wait a minute before resending', 'too_many_attempts');
    }
    lastResend.set(key, now);

    await db.query(
      `UPDATE invitations SET expires_at = DATE_ADD(NOW(), INTERVAL 48 HOUR) WHERE id = ? AND company_id = ? AND status = 'pending' LIMIT 1`,
      [invitationId, companyId]
    );
    const { emailConfigured, emailSent, inviteUrl } = await queueInviteEmail({ req, companyId, toEmail: invite.email, token: invite.token });
    await logAudit({
      userId: req.session.user_id,
      companyId,
      action: 'company_invite_resend',
      metadata: { invitation_id: invitationId, email: invite.email, role: invite.role, delivery: emailSent ? 'email' : 'link' },
    });
    return res.json({
      success: true,
      email_configured: emailConfigured,
      email_sent: emailSent,
      ...(emailSent ? {} : { invite_url: inviteUrl }),
    });
  } catch (err) {
    console.error('company-users invite resend failed:', err);
    return fail(res, 500, 'Database error', 'database_error');
  }
});

// Withdraw a pending e-mail invitation of this company (admin). The row stays (status 'expired') so history is kept;
// the address can be invited again and the seat reserved by the invitation is freed.
router.post('/invitations/:invitationId/revoke', async (req, res) => {
  const invitationId = parseId(req.params.invitationId);
  if (!invitationId) return fail(res, 400, 'Invalid invitation id', 'invalid_request');
  try {
    const companyId = req.companyId;
    const [[invite]] = await db.query(
      'SELECT id, email, role, status FROM invitations WHERE id = ? AND company_id = ? LIMIT 1',
      [invitationId, companyId]
    );
    if (!invite) return fail(res, 404, 'Invitation not found', 'invitation_not_found');
    if (invite.status !== 'pending') return fail(res, 409, 'Invitation is not pending', 'invalid_invitation_state');
    await db.query(
      `UPDATE invitations SET status = 'expired' WHERE id = ? AND company_id = ? AND status = 'pending' LIMIT 1`,
      [invitationId, companyId]
    );
    await logAudit({
      userId: req.session.user_id,
      companyId,
      action: 'company_invite_revoke',
      metadata: { invitation_id: invitationId, email: invite.email, role: invite.role },
    });
    return res.json({ success: true });
  } catch (err) {
    console.error('company-users invite revoke failed:', err);
    return fail(res, 500, 'Database error', 'database_error');
  }
});

router.post('/:id/disable', (req, res) => withTarget(req, res, async (conn, target) => {
  const companyId = req.companyId;
  requireManageable(target);
  if (target.isSelf) throw new Reject(400, 'You cannot disable yourself', 'cannot_disable_self');
  const status = statusOf(target);
  if (status !== 'active') throw new Reject(409, 'User is not active', 'invalid_user_state');
  if (target.role === 'admin' && (await isLastActiveAdmin(conn, companyId, target.id))) {
    throw new Reject(409, 'The last admin of the company cannot be demoted, disabled or removed', 'last_admin_protected');
  }
  await conn.query('UPDATE users SET is_active = 0, disabled_at = NOW() WHERE id = ? LIMIT 1', [target.id]);
  await endUserSessions(target.id, conn);
  await logAudit({
    userId: req.session.user_id, companyId, action: 'company_user_disabled',
    metadata: { target_user_id: target.id }, connection: conn, throwOnError: true,
  });
}));

router.post('/:id/enable', (req, res) => withTarget(req, res, async (conn, target) => {
  const companyId = req.companyId;
  if (isAnonymizedEmail(target.email)) throw new Reject(409, 'User is already anonymised', 'user_erased');
  requireManageable(target);
  if (statusOf(target) !== 'disabled') throw new Reject(409, 'User is not disabled', 'invalid_user_state');
  if (['admin', 'technician'].includes(target.role)) {
    const capacity = await checkRoleCapacity(companyId, target.role);
    if (!capacity.allowed) throw new Reject(409, 'Role limit reached', 'role_limit_reached', roleLimitErrorBody(capacity));
  }
  await conn.query('UPDATE users SET is_active = 1, disabled_at = NULL WHERE id = ? LIMIT 1', [target.id]);
  await logAudit({
    userId: req.session.user_id, companyId, action: 'company_user_enabled',
    metadata: { target_user_id: target.id }, connection: conn, throwOnError: true,
  });
}));

// ---- sign out all devices -------------------------------------------------------------------------------------------
router.post('/:id/sign-out', (req, res) => withTarget(req, res, async (conn, target) => {
  requireManageable(target);
  if (target.isSelf) throw new Reject(400, 'You cannot do this to your own account', 'cannot_target_self');
  await endUserSessions(target.id, conn);
  await logAudit({
    userId: req.session.user_id, companyId: req.companyId, action: 'company_user_signed_out',
    metadata: { target_user_id: target.id }, connection: conn, throwOnError: true,
  });
}));

// ---- remove ------------------------------------------------------------------------------------------------------------
// Default: the membership row is deleted (the user can no longer enter this company) and every session is ended; the account row
// and ALL history (RMS, interventions, work orders ... reference users.id / store names) stay untouched and nothing is hard-deleted.
// `anonymize: true` additionally erases the personal data through the existing GDPR mechanism (utils/userPrivacy.js: the account
// stays as a disabled "Former user #id" placeholder with its membership row; irreversible).
router.post('/:id/remove', async (req, res) => {
  const companyId = req.companyId;
  const actorId = req.session.user_id;
  const anonymize = req.body?.anonymize === true;

  if (anonymize) {
    const targetId = parseId(req.params.id);
    if (!targetId) return fail(res, 400, 'Invalid user id', 'invalid_request');
    try {
      const [[row]] = await db.query(
        `SELECT u.global_role, u.email,
                (SELECT COUNT(*) FROM user_companies x WHERE x.user_id = u.id AND x.company_id <> uc.company_id) AS other_companies
         FROM user_companies uc INNER JOIN users u ON u.id = uc.user_id
         WHERE uc.company_id = ? AND uc.user_id = ? LIMIT 1`,
        [companyId, targetId]
      );
      if (!row) return fail(res, 404, 'User not found in company', 'user_not_found');
      if (row.global_role === 'superadmin' || Number(row.other_companies) > 0) return fail(res, 403, 'This account cannot be managed by a company admin', 'user_not_manageable');
      if (Number(targetId) === Number(actorId)) return fail(res, 400, 'You cannot remove yourself', 'cannot_remove_self');
      const result = await anonymizeUser({ companyId, actorId, targetId });
      await endUserSessions(targetId);
      return res.json({ success: true, anonymized: true, ...result });
    } catch (err) {
      if (err instanceof PrivacyError) return res.status(err.status).json(err.body);
      console.error('company-users anonymise failed:', err);
      return fail(res, 500, 'Database error', 'database_error');
    }
  }

  return withTarget(req, res, async (conn, target) => {
    requireManageable(target);
    if (target.isSelf) throw new Reject(400, 'You cannot remove yourself', 'cannot_remove_self');
    if (target.role === 'admin' && statusOf(target) === 'active' && (await isLastActiveAdmin(conn, companyId, target.id))) {
      throw new Reject(409, 'The last admin of the company cannot be demoted, disabled or removed', 'last_admin_protected');
    }
    await conn.query('DELETE FROM user_companies WHERE company_id = ? AND user_id = ? LIMIT 1', [companyId, target.id]);
    await conn.query('UPDATE password_resets SET used = 1 WHERE user_id = ? AND used = 0', [target.id]);
    await endUserSessions(target.id, conn);
    await logAudit({
      userId: actorId, companyId, action: 'company_user_removed',
      metadata: { target_user_id: target.id, previous_role: target.role }, connection: conn, throwOnError: true,
    });
    return { anonymized: false };
  });
});

// ---- password reset link ---------------------------------------------------------------------------------------------
function isEmailConfigured() {
  const workerOn = String(process.env.EMAIL_WORKER_ENABLED ?? 'true').toLowerCase() === 'true';
  return Boolean(process.env.SMTP_HOST) && workerOn;
}

const appBaseUrl = (req) => {
  const configured = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  return `${req.protocol}://${req.get('host')}`;
};

const escHtml = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Creates a single-use reset link (60 min) for a member. If SMTP is configured the link is e-mailed to the user (outbox); when it
// is NOT (or queueing failed) the one-time link is returned to the admin so it can be shared by hand. The token is never logged,
// never stored in clear text and never written to the audit log.
router.post('/:id/reset-link', async (req, res) => {
  const companyId = req.companyId;
  const actorId = req.session.user_id;
  const targetId = parseId(req.params.id);
  if (!targetId) return fail(res, 400, 'Invalid user id', 'invalid_request');

  try {
    const [[target]] = await db.query(
      `SELECT u.id, u.email, u.language, u.is_active, u.disabled_at, u.global_role, u.invite_token, u.password_hash,
              (SELECT COUNT(*) FROM user_companies x WHERE x.user_id = u.id AND x.company_id <> uc.company_id) AS other_companies,
              c.default_language
       FROM user_companies uc
       INNER JOIN users u ON u.id = uc.user_id
       INNER JOIN companies c ON c.id = uc.company_id
       WHERE uc.company_id = ? AND uc.user_id = ? LIMIT 1`,
      [companyId, targetId]
    );
    if (!target) return fail(res, 404, 'User not found in company', 'user_not_found');
    if (target.global_role === 'superadmin' || Number(target.other_companies) > 0 || isAnonymizedEmail(target.email)) {
      return fail(res, 403, 'This account cannot be managed by a company admin', 'user_not_manageable');
    }
    if (Number(target.id) === Number(actorId)) return fail(res, 400, 'You cannot do this to your own account', 'cannot_target_self');
    if (statusOf(target) !== 'active') return fail(res, 409, 'User is not active', 'invalid_user_state');
    if (!target.email) return fail(res, 409, 'User has no e-mail address', 'user_no_email');

    if (!allowResetAttempt(actorId, companyId, targetId)) {
      return fail(res, 429, 'Too many reset attempts, try again later', 'too_many_attempts');
    }

    const { token, expiresAt } = await createResetToken(targetId);
    const resetUrl = `${appBaseUrl(req)}/reset-password?token=${token}`;

    let emailSent = false;
    const emailConfigured = isEmailConfigured();
    if (emailConfigured) {
      try {
        const language = await getRecipientLanguage({
          userId: targetId, companyId, userLanguage: target.language, companyLanguage: target.default_language,
        });
        const translations = getEmailTranslations(language);
        await enqueueEmail({
          companyId,
          userId: targetId,
          toEmail: target.email,
          subject: translations.passwordReset.subject,
          html: passwordResetTemplate({ ctaUrl: escHtml(resetUrl), translations, language }),
          text: `${translations.passwordReset.message}\n${resetUrl}`,
          type: 'password_reset',
        });
        emailSent = true;
      } catch (mailErr) {
        console.error('Reset e-mail could not be queued:', mailErr?.message || mailErr);
      }
    }

    await logAudit({
      userId: actorId, companyId, action: 'company_user_reset_link',
      metadata: { target_user_id: targetId, delivery: emailSent ? 'email' : 'link', expires_in_minutes: RESET_TTL_MINUTES },
    });

    return res.json({
      success: true,
      email_configured: emailConfigured,
      email_sent: emailSent,
      expires_at: expiresAt.toISOString(),
      expires_in_minutes: RESET_TTL_MINUTES,
      // shown to the admin only when the e-mail could not be sent
      ...(emailSent ? {} : { reset_url: resetUrl }),
    });
  } catch (err) {
    console.error('company-users reset-link failed:', err);
    return fail(res, 500, 'Database error', 'database_error');
  }
});

module.exports = router;
module.exports._resetRateLimits = () => resetHits.clear();
