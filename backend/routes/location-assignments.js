// Location assignments ("raspored"). Mounted in index.js at /api/location-assignments behind requireCompanyContext +
// requireSubscriptionAccess; `putAssignee` is also registered by routes/locations.js as PUT /api/locations/:id/assignee.
//   GET  /api/location-assignments        admin: every current assignment + per-person counts + assignable users + warnings;
//                                         technician: only OWN assignments; viewer: nothing extra.
//   POST /api/location-assignments/bulk   admin: { user_id|null, location_ids[] } in ONE transaction (all or nothing).
//   PUT  /api/locations/:id/assignee      admin: { user_id|null } assign / reassign / unassign one location.
// Writes are admin only (technician 403 assignments_admin_only, viewer 403 viewer_read_only), the table must exist
// (otherwise 503 assignments_unavailable), every query filters by company_id, history is INSERT-only (utils/locationAssignments.js).
const express = require('express');
const router = express.Router();
const db = require('../db');
const { logAudit } = require('../utils/auditLog');
const { getCompanyRole } = require('../utils/membership');
const {
  MAX_BULK_LOCATIONS, AssignmentError, hasLocationAssignmentsTable, loadAssignees, loadActiveAssignments, assertAssignable,
  setLocationAssignee, toPositiveInt, notifyLocationsAssigned
} = require('../utils/locationAssignments');

const roleOf = async (req) => (req.session?.global_role === 'superadmin' ? 'admin' : getCompanyRole(req.session?.user_id, req.companyId));

const sendError = (res, err) => {
  if (err instanceof AssignmentError) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error('Location assignment failed:', err);
  return res.status(500).json({ error: 'Database error' });
};

// Shared gate for the write endpoints: table present, caller is an admin of the company.
async function gateAdmin(req, res) {
  if (!req.companyId) { res.status(400).json({ error: 'Company context required', code: 'invalid_request' }); return null; }
  if (!(await hasLocationAssignmentsTable())) {
    res.status(503).json({ error: 'Location assignments are not available yet', code: 'assignments_unavailable' });
    return null;
  }
  const role = await roleOf(req);
  if (role === 'viewer') {
    res.status(403).json({ error: 'Viewers have read-only access and cannot create or change data', code: 'viewer_read_only' });
    return null;
  }
  if (role !== 'admin') {
    res.status(403).json({ error: 'Only an administrator can assign locations', code: 'assignments_admin_only' });
    return null;
  }
  return role;
}

const parseUserId = (body) => {
  if (!body || !Object.prototype.hasOwnProperty.call(body, 'user_id')) return undefined;
  if (body.user_id === null) return null;
  return toPositiveInt(body.user_id) || undefined;
};

router.get('/', async (req, res) => {
  const companyId = req.companyId;
  if (!companyId) return res.status(400).json({ error: 'Company context required', code: 'invalid_request' });
  res.set('Cache-Control', 'no-store');
  try {
    if (!(await hasLocationAssignmentsTable())) {
      return res.status(503).json({ error: 'Location assignments are not available yet', code: 'assignments_unavailable' });
    }
    const role = await roleOf(req);
    const userId = req.session?.user_id;
    if (role !== 'admin' && role !== 'technician') {
      return res.json({ role, assignments: [], my_location_ids: [] });
    }
    const map = await loadActiveAssignments(companyId);
    const rows = [...map.values()];
    if (role !== 'admin') {
      const mine = rows.filter((a) => a.active && Number(a.user_id) === Number(userId));
      return res.json({
        role,
        assignments: mine.map((a) => ({ location_id: a.location_id, user_id: a.user_id, assigned_at: a.assigned_at })),
        my_location_ids: mine.map((a) => a.location_id)
      });
    }
    const [[locCount]] = await db.query('SELECT COUNT(*) AS c FROM locations WHERE company_id = ?', [companyId]);
    const [existing] = await db.query('SELECT id FROM locations WHERE company_id = ?', [companyId]);
    const existingIds = new Set(existing.map((r) => r.id));
    const live = rows.filter((a) => existingIds.has(a.location_id)); // a deleted location keeps its history row, not a current assignment
    const assignees = await loadAssignees(companyId);
    const counts = new Map(assignees.map((a) => [a.id, 0]));
    let inactiveCount = 0;
    const inactiveLocationIds = [];
    live.forEach((a) => {
      if (a.active) counts.set(a.user_id, (counts.get(a.user_id) || 0) + 1);
      else { inactiveCount += 1; inactiveLocationIds.push(a.location_id); }
    });
    const activeAssigned = live.filter((a) => a.active).length;
    return res.json({
      role,
      total_locations: Number(locCount.c),
      assignments: live.map((a) => ({
        location_id: a.location_id, user_id: a.user_id, user_name: a.user_name, assigned_at: a.assigned_at, assignee_active: a.active
      })),
      assignees,
      counts: assignees.map((a) => ({ user_id: a.id, name: a.name, role: a.role, location_count: counts.get(a.id) || 0 })),
      unassigned_count: Number(locCount.c) - activeAssigned,
      inactive_assignee_count: inactiveCount,
      inactive_assignee_location_ids: inactiveLocationIds
    });
  } catch (err) {
    return sendError(res, err);
  }
});

router.post('/bulk', async (req, res) => {
  let conn;
  try {
    if (!(await gateAdmin(req, res))) return;
    const companyId = req.companyId;
    const userId = parseUserId(req.body);
    if (userId === undefined) return res.status(400).json({ error: 'user_id must be a user id or null', code: 'invalid_request' });
    const raw = req.body.location_ids;
    if (!Array.isArray(raw) || !raw.length) return res.status(400).json({ error: 'location_ids must be a non-empty array', code: 'invalid_request' });
    if (raw.length > MAX_BULK_LOCATIONS) {
      return res.status(400).json({ error: `At most ${MAX_BULK_LOCATIONS} locations per request`, code: 'too_many_locations', max: MAX_BULK_LOCATIONS });
    }
    const ids = [...new Set(raw.map(toPositiveInt))];
    if (ids.some((id) => id === null)) return res.status(400).json({ error: 'location_ids must be positive integers', code: 'invalid_request' });
    ids.sort((a, b) => a - b); // fixed lock order (no deadlocks between concurrent bulk calls)

    conn = await db.getConnection();
    await conn.beginTransaction();
    const [found] = await conn.query(`SELECT id FROM locations WHERE company_id = ? AND id IN (${ids.map(() => '?').join(',')})`, [companyId, ...ids]);
    if (found.length !== ids.length) throw new AssignmentError(404, 'location_not_found', 'Location not found');
    if (userId !== null) await assertAssignable(conn, companyId, userId);
    let changed = 0;
    const changedIds = [];
    for (const locationId of ids) {
      const r = await setLocationAssignee(conn, { companyId, locationId, userId, actorId: req.session.user_id });
      if (r.changed) { changed += 1; changedIds.push(locationId); }
    }
    await logAudit({
      userId: req.session.user_id, companyId, action: 'location_assignment.bulk',
      metadata: { user_id: userId, location_ids: ids, changed }, connection: conn, throwOnError: true
    });
    await conn.commit();
    if (userId !== null) await notifyLocationsAssigned({ companyId, actorId: req.session.user_id, userId, locationIds: changedIds });
    return res.json({ success: true, user_id: userId, requested: ids.length, changed });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    return sendError(res, err);
  } finally {
    if (conn) conn.release();
  }
});

// PUT /api/locations/:id/assignee { user_id: <id>|null }
async function putAssignee(req, res) {
  let conn;
  try {
    if (!(await gateAdmin(req, res))) return;
    const companyId = req.companyId;
    const locationId = toPositiveInt(req.params.id);
    if (!locationId) return res.status(404).json({ error: 'Location not found', code: 'location_not_found' });
    const userId = parseUserId(req.body);
    if (userId === undefined) return res.status(400).json({ error: 'user_id must be a user id or null', code: 'invalid_request' });
    conn = await db.getConnection();
    await conn.beginTransaction();
    if (userId !== null) await assertAssignable(conn, companyId, userId);
    const r = await setLocationAssignee(conn, { companyId, locationId, userId, actorId: req.session.user_id });
    if (r.changed) {
      const action = userId === null ? 'location_assignment.unassign' : (r.previous_user_id === null ? 'location_assignment.assign' : 'location_assignment.reassign');
      await logAudit({
        userId: req.session.user_id, companyId, action,
        metadata: { location_id: locationId, from_user_id: r.previous_user_id, to_user_id: userId }, connection: conn, throwOnError: true
      });
    }
    await conn.commit();
    if (r.changed && userId !== null) await notifyLocationsAssigned({ companyId, actorId: req.session.user_id, userId, locationIds: [locationId] });
    return res.json({ success: true, location_id: locationId, user_id: userId, changed: r.changed });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    return sendError(res, err);
  } finally {
    if (conn) conn.release();
  }
}

module.exports = router;
module.exports.putAssignee = putAssignee;
