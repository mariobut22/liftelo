// Warranties ("jamstva"): warranty items on elevators. Mounted in index.js behind requireCompanyContext + requireSubscriptionAccess
// (viewer = 403 on writes, locked company = 402 on admin writes). Reads: every role. Writes: admin only (technician 403).
// State and end date are DERIVED (utils/warranties.js); "DELETE" only sets voided_at. Every create/update/void is audit-logged
// (action warranty.create|update|void, metadata {warranty_id, before, after}) in the SAME transaction as the change.
// `today=YYYY-MM-DD` is honoured only when NODE_ENV === 'test' (backend test scripts).
const express = require('express');
const router = express.Router();
const db = require('../db');
const { logAudit } = require('../utils/auditLog');
const { getCompanyRole } = require('../utils/membership');
const { attachUnitTypes } = require('../utils/unitType');
const {
  EXPIRING_DAYS, todayYmd, parseYmd, normalizeWarranty, hasWarrantiesTable, END_SQL, SELECT_SQL, serialize, notifyAdminsExpiring
} = require('../utils/warranties');

const STATES = ['active', 'expiring', 'expired', 'in_force', 'all'];

router.use(async (req, res, next) => {
  if (!req.companyId) return res.status(400).json({ error: 'Company context required', code: 'invalid_request' });
  try {
    if (!(await hasWarrantiesTable())) {
      return res.status(503).json({ error: 'Warranties are not available yet', code: 'warranties_unavailable' });
    }
    const userId = req.session?.user_id;
    req.warrantyRole = req.session?.global_role === 'superadmin' ? 'admin' : await getCompanyRole(userId, req.companyId);
    req.warrantyToday = process.env.NODE_ENV === 'test' && parseYmd(String(req.query.today || '')) ? String(req.query.today) : todayYmd();
    return next();
  } catch (err) {
    console.error('Warranties gate failed:', err);
    return res.status(500).json({ error: 'Database error' });
  }
});

const requireAdmin = (req, res, next) => {
  if (req.warrantyRole === 'viewer') {
    return res.status(403).json({ error: 'Viewers have read-only access and cannot create or change data', code: 'viewer_read_only' });
  }
  if (req.warrantyRole !== 'admin') {
    return res.status(403).json({ error: 'Only an administrator can manage warranties', code: 'warranties_admin_only' });
  }
  return next();
};

const toId = (value) => {
  const n = Number.parseInt(value, 10);
  return Number.isInteger(n) && n > 0 && String(n) === String(value).trim() ? n : null;
};

// GET /api/warranties?location_id=&elevator_id=&state=active|expiring|expired|in_force|all&expiring_within_days=&q=&include_voided=1&limit=
//   active = in force and more than 60 days left; expiring = in force, <= 60 days left; expired = ended; in_force = active + expiring.
//   include_voided=1 is honoured for admins only. Sorted: in force first (soonest end first), then expired (latest end first).
router.get('/', async (req, res) => {
  const today = req.warrantyToday;
  const where = ['w.company_id = ?'];
  const params = [req.companyId];
  const state = String(req.query.state || 'all');
  if (!STATES.includes(state)) return res.status(400).json({ error: 'Invalid state filter', code: 'invalid_request' });
  for (const key of ['location_id', 'elevator_id']) {
    if (req.query[key] !== undefined && req.query[key] !== '') {
      const id = toId(req.query[key]);
      if (!id) return res.status(400).json({ error: `Invalid ${key}`, code: 'invalid_request' });
      where.push(`w.${key} = ?`); params.push(id);
    }
  }
  if (state === 'active') { where.push(`${END_SQL} > DATE_ADD(DATE(?), INTERVAL ${EXPIRING_DAYS} DAY)`); params.push(today); }
  else if (state === 'expiring') { where.push(`${END_SQL} >= DATE(?) AND ${END_SQL} <= DATE_ADD(DATE(?), INTERVAL ${EXPIRING_DAYS} DAY)`); params.push(today, today); }
  else if (state === 'expired') { where.push(`${END_SQL} < DATE(?)`); params.push(today); }
  else if (state === 'in_force') { where.push(`${END_SQL} >= DATE(?)`); params.push(today); }
  if (req.query.expiring_within_days !== undefined && req.query.expiring_within_days !== '') {
    const days = toId(req.query.expiring_within_days);
    if (!days || days > 3650) return res.status(400).json({ error: 'Invalid expiring_within_days', code: 'invalid_request' });
    where.push(`${END_SQL} >= DATE(?) AND ${END_SQL} <= DATE_ADD(DATE(?), INTERVAL ${days} DAY)`); params.push(today, today);
  }
  if (!(req.warrantyRole === 'admin' && ['1', 'true'].includes(String(req.query.include_voided || '')))) where.push('w.voided_at IS NULL');
  const limit = Math.min(1000, Math.max(1, Number.parseInt(req.query.limit, 10) || 500));
  try {
    const [rows] = await db.query(
      `${SELECT_SQL}
       WHERE ${where.join(' AND ')}
       ORDER BY (w.voided_at IS NOT NULL) ASC, (${END_SQL} < DATE(?)) ASC,
         CASE WHEN ${END_SQL} >= DATE(?) THEN ${END_SQL} END ASC, ${END_SQL} DESC, w.id ASC
       LIMIT ${limit}`,
      [...params, today, today]
    );
    return res.json({ items: await attachUnitTypes(req.companyId, rows.map((r) => serialize(r, today))), today });
  } catch (err) {
    console.error('Failed to load warranties:', err);
    return res.status(500).json({ error: 'Failed to load warranties', code: 'warranties_failed' });
  }
});

// GET /api/warranties/summary -> { today, active, expiring, expired, in_force, soonest: [5 in-force items, soonest end first] }
// Lazily creates the in-app reminders for admins (utils/warranties.js notifyAdminsExpiring).
router.get('/summary', async (req, res) => {
  const today = req.warrantyToday;
  try {
    const [[row]] = await db.query(
      `SELECT COALESCE(SUM(${END_SQL} > DATE_ADD(DATE(?), INTERVAL ${EXPIRING_DAYS} DAY)), 0) AS active,
              COALESCE(SUM(${END_SQL} >= DATE(?) AND ${END_SQL} <= DATE_ADD(DATE(?), INTERVAL ${EXPIRING_DAYS} DAY)), 0) AS expiring,
              COALESCE(SUM(${END_SQL} < DATE(?)), 0) AS expired
       FROM warranties w WHERE w.company_id = ? AND w.voided_at IS NULL`,
      [today, today, today, today, req.companyId]
    );
    const [soonest] = await db.query(
      `${SELECT_SQL}
       WHERE w.company_id = ? AND w.voided_at IS NULL AND ${END_SQL} >= DATE(?)
       ORDER BY ${END_SQL} ASC, w.id ASC
       LIMIT 5`,
      [req.companyId, today]
    );
    await notifyAdminsExpiring(req.companyId, today);
    const active = Number(row.active);
    const expiring = Number(row.expiring);
    return res.json({ today, active, expiring, expired: Number(row.expired), in_force: active + expiring, soonest: await attachUnitTypes(req.companyId, soonest.map((r) => serialize(r, today))) });
  } catch (err) {
    console.error('Failed to load warranties summary:', err);
    return res.status(500).json({ error: 'Failed to load warranties summary', code: 'warranties_failed' });
  }
});

// Elevator + location pair must belong to the caller's company and to each other. Returns { elevator } or { error }.
const resolveElevator = async (companyId, locationId, elevatorId) => {
  const [[location]] = await db.query('SELECT id FROM locations WHERE id = ? AND company_id = ? LIMIT 1', [locationId, companyId]);
  if (!location) return { error: { status: 404, code: 'location_not_found', error: 'Location not found' } };
  const [[elevator]] = await db.query('SELECT id, label, location_id FROM elevators WHERE id = ? AND company_id = ? LIMIT 1', [elevatorId, companyId]);
  if (!elevator) return { error: { status: 404, code: 'elevator_not_found', error: 'Elevator not found' } };
  if (Number(elevator.location_id) !== locationId) {
    return { error: { status: 400, code: 'elevator_location_mismatch', error: 'Elevator does not belong to this location' } };
  }
  return { elevator };
};

const snapshot = (row) => row && ({
  location_id: row.location_id, elevator_id: row.elevator_id, title: row.title, supplier: row.supplier, document_ref: row.document_ref,
  notes: row.notes, installed_on: row.installed_on, duration_months: Number(row.duration_months), voided_at: row.voided_at || null
});

const loadOne = async (conn, companyId, id) => {
  const [rows] = await conn.query(`${SELECT_SQL} WHERE w.company_id = ? AND w.id = ? LIMIT 1`, [companyId, id]);
  return rows[0] || null;
};

// POST /api/warranties { location_id, elevator_id, title, installed_on, duration_months, supplier?, document_ref?, notes? }  (admin)
router.post('/', requireAdmin, async (req, res) => {
  const companyId = req.companyId;
  const userId = req.session?.user_id ?? null;
  const body = req.body || {};
  const locationId = toId(body.location_id);
  const elevatorId = toId(body.elevator_id);
  if (!locationId || !elevatorId) return res.status(400).json({ error: 'Missing location_id or elevator_id', code: 'missing_required_fields' });
  const normalized = normalizeWarranty(body, { today: req.warrantyToday });
  if (normalized.error) return res.status(normalized.error.status).json({ error: normalized.error.error, code: normalized.error.code });
  let conn;
  try {
    const resolved = await resolveElevator(companyId, locationId, elevatorId);
    if (resolved.error) return res.status(resolved.error.status).json({ error: resolved.error.error, code: resolved.error.code });
    const v = normalized.value;
    conn = await db.getConnection();
    await conn.beginTransaction();
    const [result] = await conn.query(
      `INSERT INTO warranties (company_id, location_id, elevator_id, elevator_label, title, supplier, document_ref, notes, installed_on, duration_months, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [companyId, locationId, elevatorId, resolved.elevator.label, v.title, v.supplier, v.document_ref, v.notes, v.installed_on, v.duration_months, userId]
    );
    const row = await loadOne(conn, companyId, result.insertId);
    await logAudit({ userId, companyId, action: 'warranty.create', metadata: { warranty_id: result.insertId, before: null, after: snapshot(row) }, connection: conn, throwOnError: true });
    await conn.commit();
    return res.status(201).json(serialize(row, req.warrantyToday));
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('Failed to create warranty:', err);
    return res.status(500).json({ error: 'Failed to create warranty', code: 'warranties_failed' });
  } finally {
    if (conn) conn.release();
  }
});

// PUT /api/warranties/:id (admin) - any of the writable fields; a voided warranty cannot be edited (409 warranty_voided).
router.put('/:id', requireAdmin, async (req, res) => {
  const companyId = req.companyId;
  const userId = req.session?.user_id ?? null;
  const id = toId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Warranty not found', code: 'warranty_not_found' });
  const body = req.body || {};
  const normalized = normalizeWarranty(body, { partial: true, today: req.warrantyToday });
  if (normalized.error) return res.status(normalized.error.status).json({ error: normalized.error.error, code: normalized.error.code });
  let conn;
  try {
    conn = await db.getConnection();
    await conn.beginTransaction();
    const [lockedRows] = await conn.query('SELECT id, location_id, elevator_id, voided_at FROM warranties WHERE id = ? AND company_id = ? FOR UPDATE', [id, companyId]);
    const current = lockedRows[0];
    if (!current) { await conn.rollback(); return res.status(404).json({ error: 'Warranty not found', code: 'warranty_not_found' }); }
    if (current.voided_at) { await conn.rollback(); return res.status(409).json({ error: 'Warranty was removed', code: 'warranty_voided' }); }

    const v = normalized.value;
    let locationId = Number(current.location_id);
    let elevatorId = Number(current.elevator_id);
    if (body.location_id !== undefined) { locationId = toId(body.location_id); }
    if (body.elevator_id !== undefined) { elevatorId = toId(body.elevator_id); }
    if (!locationId || !elevatorId) { await conn.rollback(); return res.status(400).json({ error: 'Invalid location_id or elevator_id', code: 'invalid_request' }); }
    const before = snapshot(await loadOne(conn, companyId, id));
    if (body.location_id !== undefined || body.elevator_id !== undefined) {
      const resolved = await resolveElevator(companyId, locationId, elevatorId);
      if (resolved.error) { await conn.rollback(); return res.status(resolved.error.status).json({ error: resolved.error.error, code: resolved.error.code }); }
      v.location_id = locationId;
      v.elevator_id = elevatorId;
      v.elevator_label = resolved.elevator.label;
    }
    const keys = Object.keys(v);
    if (keys.length) {
      await conn.query(`UPDATE warranties SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ? AND company_id = ?`, [...keys.map((k) => v[k]), id, companyId]);
    }
    const row = await loadOne(conn, companyId, id);
    await logAudit({ userId, companyId, action: 'warranty.update', metadata: { warranty_id: id, before, after: snapshot(row) }, connection: conn, throwOnError: true });
    await conn.commit();
    return res.json(serialize(row, req.warrantyToday));
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('Failed to update warranty:', err);
    return res.status(500).json({ error: 'Failed to update warranty', code: 'warranties_failed' });
  } finally {
    if (conn) conn.release();
  }
});

// DELETE /api/warranties/:id (admin) = VOID: sets voided_at/voided_by; the row stays (history). Already voided -> 409 warranty_voided.
router.delete('/:id', requireAdmin, async (req, res) => {
  const companyId = req.companyId;
  const userId = req.session?.user_id ?? null;
  const id = toId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Warranty not found', code: 'warranty_not_found' });
  let conn;
  try {
    conn = await db.getConnection();
    await conn.beginTransaction();
    const [lockedRows] = await conn.query('SELECT id, voided_at FROM warranties WHERE id = ? AND company_id = ? FOR UPDATE', [id, companyId]);
    const current = lockedRows[0];
    if (!current) { await conn.rollback(); return res.status(404).json({ error: 'Warranty not found', code: 'warranty_not_found' }); }
    if (current.voided_at) { await conn.rollback(); return res.status(409).json({ error: 'Warranty was already removed', code: 'warranty_voided' }); }
    const before = snapshot(await loadOne(conn, companyId, id));
    await conn.query('UPDATE warranties SET voided_at = NOW(), voided_by = ? WHERE id = ? AND company_id = ? AND voided_at IS NULL', [userId, id, companyId]);
    const row = await loadOne(conn, companyId, id);
    await logAudit({ userId, companyId, action: 'warranty.void', metadata: { warranty_id: id, before, after: snapshot(row) }, connection: conn, throwOnError: true });
    await conn.commit();
    return res.json({ id, voided: true });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('Failed to void warranty:', err);
    return res.status(500).json({ error: 'Failed to remove warranty', code: 'warranties_failed' });
  } finally {
    if (conn) conn.release();
  }
});

module.exports = router;
