// Elevator records ("zapisi dizala" in the service logbook): inspections, fire extinguishers, replaced parts, other. Mounted in index.js
// behind requireCompanyContext + requireSubscriptionAccess (viewer = 403 on writes, locked company = 402 on admin writes).
// Reads: every role of the company. Writes: admin; a TECHNICIAN may only create a `replaced_part` record and void his OWN replaced part
// (403 elevator_records_admin_only otherwise). Records are INSERT-only: no update; "DELETE" = void (voided_at/voided_by); a mistake is
// corrected by voiding and creating a new record. Every create/void is audit-logged (action elevator_record.create|void,
// metadata {record_id, before, after}) in the SAME transaction. `today=YYYY-MM-DD` is honoured only when NODE_ENV === 'test'.
const express = require('express');
const router = express.Router();
const db = require('../db');
const { logAudit } = require('../utils/auditLog');
const { getCompanyRole } = require('../utils/membership');
const { attachUnitTypes } = require('../utils/unitType');
const { todayYmd, parseYmd } = require('../utils/warranties');
const {
  TYPES, TECHNICIAN_TYPES, EXPIRING_DAYS, normalizeRecord, hasElevatorRecordsTable, supersededSql, SELECT_SQL, serialize, notifyAdminsExpiring
} = require('../utils/elevatorRecords');
const { hasFindingsTables } = require('../utils/findings');

const STATES = ['valid', 'expiring', 'expired', 'no_expiry', 'in_force', 'all'];

router.use(async (req, res, next) => {
  if (!req.companyId) return res.status(400).json({ error: 'Company context required', code: 'invalid_request' });
  try {
    if (!(await hasElevatorRecordsTable())) {
      return res.status(503).json({ error: 'Elevator records are not available yet', code: 'elevator_records_unavailable' });
    }
    const userId = req.session?.user_id;
    req.recordRole = req.session?.global_role === 'superadmin' ? 'admin' : await getCompanyRole(userId, req.companyId);
    req.recordToday = process.env.NODE_ENV === 'test' && parseYmd(String(req.query.today || '')) ? String(req.query.today) : todayYmd();
    return next();
  } catch (e) {
    console.error('Elevator records gate failed:', e);
    return res.status(500).json({ error: 'Database error' });
  }
});

const forbidViewer = (res) => res.status(403).json({ error: 'Viewers have read-only access and cannot create or change data', code: 'viewer_read_only' });
const forbidNonAdmin = (res) => res.status(403).json({ error: 'Only an administrator can manage this record', code: 'elevator_records_admin_only' });

const toId = (value) => {
  const n = Number.parseInt(value, 10);
  return Number.isInteger(n) && n > 0 && String(n) === String(value).trim() ? n : null;
};

const escapeLike = (value) => String(value).replace(/[!%_]/g, (c) => `!${c}`);

// GET /api/elevator-records?elevator_id=&location_id=&type=&state=valid|expiring|expired|no_expiry|in_force|all&expiring_within_days=&q=
//   &include_superseded=0|1(default 1)&include_voided=1&sort=performed|expiry&limit=
//   valid = expiry more than 60 days away; expiring = expires within 60 days (incl. the last day); expired = past; in_force = valid+expiring.
//   include_voided=1 is honoured for admins only. Default sort: newest performed first. sort=expiry: expired first, then soonest expiry.
router.get('/', async (req, res) => {
  const today = req.recordToday;
  const where = ['r.company_id = ?'];
  const params = [req.companyId];
  const state = String(req.query.state || 'all');
  if (!STATES.includes(state)) return res.status(400).json({ error: 'Invalid state filter', code: 'invalid_request' });
  for (const key of ['location_id', 'elevator_id']) {
    if (req.query[key] !== undefined && req.query[key] !== '') {
      const id = toId(req.query[key]);
      if (!id) return res.status(400).json({ error: `Invalid ${key}`, code: 'invalid_request' });
      where.push(`r.${key} = ?`); params.push(id);
    }
  }
  if (req.query.type !== undefined && req.query.type !== '') {
    if (!TYPES.includes(String(req.query.type))) return res.status(400).json({ error: 'Invalid type filter', code: 'invalid_request' });
    where.push('r.record_type = ?'); params.push(String(req.query.type));
  }
  if (state === 'valid') { where.push(`r.valid_until > DATE_ADD(DATE(?), INTERVAL ${EXPIRING_DAYS} DAY)`); params.push(today); }
  else if (state === 'expiring') { where.push(`r.valid_until >= DATE(?) AND r.valid_until <= DATE_ADD(DATE(?), INTERVAL ${EXPIRING_DAYS} DAY)`); params.push(today, today); }
  else if (state === 'expired') { where.push('r.valid_until < DATE(?)'); params.push(today); }
  else if (state === 'in_force') { where.push('r.valid_until >= DATE(?)'); params.push(today); }
  else if (state === 'no_expiry') where.push('r.valid_until IS NULL');
  if (req.query.expiring_within_days !== undefined && req.query.expiring_within_days !== '') {
    const days = toId(req.query.expiring_within_days);
    if (!days || days > 3650) return res.status(400).json({ error: 'Invalid expiring_within_days', code: 'invalid_request' });
    where.push(`r.valid_until >= DATE(?) AND r.valid_until <= DATE_ADD(DATE(?), INTERVAL ${days} DAY)`); params.push(today, today);
  }
  if (String(req.query.include_superseded ?? '1') === '0') where.push(`NOT ${supersededSql('r')}`);
  if (req.query.q) {
    const like = `%${escapeLike(String(req.query.q).slice(0, 100))}%`;
    where.push("(r.title LIKE ? ESCAPE '!' OR r.identifier LIKE ? ESCAPE '!' OR r.performed_by LIKE ? ESCAPE '!' OR r.document_ref LIKE ? ESCAPE '!')");
    params.push(like, like, like, like);
  }
  if (!(req.recordRole === 'admin' && ['1', 'true'].includes(String(req.query.include_voided || '')))) where.push('r.voided_at IS NULL');
  const limit = Math.min(1000, Math.max(1, Number.parseInt(req.query.limit, 10) || 500));
  const orderBy = String(req.query.sort || '') === 'expiry'
    ? '(r.voided_at IS NOT NULL) ASC, (r.valid_until IS NULL) ASC, (r.valid_until >= DATE(?)) ASC, ABS(DATEDIFF(r.valid_until, DATE(?))) ASC, r.id ASC'
    : '(r.voided_at IS NOT NULL) ASC, r.performed_on DESC, r.id DESC';
  const orderParams = String(req.query.sort || '') === 'expiry' ? [today, today] : [];
  try {
    const [rows] = await db.query(
      `${SELECT_SQL} WHERE ${where.join(' AND ')} ORDER BY ${orderBy} LIMIT ${limit}`,
      [...params, ...orderParams]
    );
    return res.json({ items: await attachUnitTypes(req.companyId, rows.map((r) => serialize(r, today))), today });
  } catch (e) {
    console.error('Failed to load elevator records:', e);
    return res.status(500).json({ error: 'Failed to load records', code: 'elevator_records_failed' });
  }
});

// GET /api/elevator-records/summary -> { today, valid, expiring, expired, total, urgent: [5 records: expired first, then soonest expiry] }
// Counts only ACTIVE records with an expiry (not removed, not superseded). Lazily creates the in-app admin reminders.
router.get('/summary', async (req, res) => {
  const today = req.recordToday;
  try {
    const notSuperseded = `NOT ${supersededSql('r')}`;
    const [[row]] = await db.query(
      `SELECT COALESCE(SUM(r.valid_until > DATE_ADD(DATE(?), INTERVAL ${EXPIRING_DAYS} DAY)), 0) AS valid,
              COALESCE(SUM(r.valid_until >= DATE(?) AND r.valid_until <= DATE_ADD(DATE(?), INTERVAL ${EXPIRING_DAYS} DAY)), 0) AS expiring,
              COALESCE(SUM(r.valid_until < DATE(?)), 0) AS expired
       FROM elevator_records r
       WHERE r.company_id = ? AND r.voided_at IS NULL AND r.valid_until IS NOT NULL AND ${notSuperseded}`,
      [today, today, today, today, req.companyId]
    );
    const [urgent] = await db.query(
      `${SELECT_SQL}
       WHERE r.company_id = ? AND r.voided_at IS NULL AND r.valid_until IS NOT NULL AND ${notSuperseded}
       ORDER BY (r.valid_until >= DATE(?)) ASC, ABS(DATEDIFF(r.valid_until, DATE(?))) ASC, r.id ASC
       LIMIT 5`,
      [req.companyId, today, today]
    );
    await notifyAdminsExpiring(req.companyId, today);
    const valid = Number(row.valid);
    const expiring = Number(row.expiring);
    const expired = Number(row.expired);
    return res.json({ today, valid, expiring, expired, total: valid + expiring + expired, urgent: await attachUnitTypes(req.companyId, urgent.map((r) => serialize(r, today))) });
  } catch (e) {
    console.error('Failed to load elevator records summary:', e);
    return res.status(500).json({ error: 'Failed to load records summary', code: 'elevator_records_failed' });
  }
});

// Elevator (+ optional location) must belong to the caller's company; location_id, when sent, must match the elevator's location.
const resolveElevator = async (companyId, elevatorId, locationId) => {
  const [[elevator]] = await db.query('SELECT id, label, location_id FROM elevators WHERE id = ? AND company_id = ? LIMIT 1', [elevatorId, companyId]);
  if (!elevator) return { error: { status: 404, code: 'elevator_not_found', error: 'Elevator not found' } };
  if (locationId) {
    const [[location]] = await db.query('SELECT id FROM locations WHERE id = ? AND company_id = ? LIMIT 1', [locationId, companyId]);
    if (!location) return { error: { status: 404, code: 'location_not_found', error: 'Location not found' } };
    if (Number(elevator.location_id) !== locationId) {
      return { error: { status: 400, code: 'elevator_location_mismatch', error: 'Elevator does not belong to this location' } };
    }
  }
  return { elevator };
};

const snapshot = (row) => row && ({
  location_id: row.location_id, elevator_id: row.elevator_id, record_type: row.record_type, title: row.title, identifier: row.identifier,
  notes: row.notes, performed_on: row.performed_on, valid_until: row.valid_until, performed_by: row.performed_by,
  document_ref: row.document_ref, result: row.result, intervention_id: row.intervention_id, finding_id: row.finding_id, voided_at: row.voided_at || null
});

const loadOne = async (conn, companyId, id) => {
  const [rows] = await conn.query(`${SELECT_SQL} WHERE r.company_id = ? AND r.id = ? LIMIT 1`, [companyId, id]);
  return rows[0] || null;
};

// Optional links to an intervention / a finding of the SAME company and location (no foreign keys, so verified here).
const resolveLinks = async (companyId, locationId, body) => {
  const links = { intervention_id: null, finding_id: null };
  for (const [key, table] of [['intervention_id', 'interventions'], ['finding_id', 'findings']]) {
    if (body[key] === undefined || body[key] === null || body[key] === '') continue;
    const id = toId(body[key]);
    if (!id) return { error: { status: 400, code: 'record_link_invalid', error: `Invalid ${key}` } };
    if (table === 'findings' && !(await hasFindingsTables())) return { error: { status: 400, code: 'record_link_invalid', error: 'Invalid finding_id' } };
    const [[row]] = await db.query(`SELECT id FROM ${table} WHERE id = ? AND company_id = ? AND location_id = ? LIMIT 1`, [id, companyId, locationId]);
    if (!row) return { error: { status: 400, code: 'record_link_invalid', error: `Invalid ${key}` } };
    links[key] = id;
  }
  return { links };
};

// POST /api/elevator-records { elevator_id, location_id?, record_type, title?, identifier?, notes?, performed_on, valid_until?, performed_by?,
//   document_ref?, result?, intervention_id?, finding_id? }  (admin; technician only record_type = replaced_part)
router.post('/', async (req, res) => {
  const companyId = req.companyId;
  const userId = req.session?.user_id ?? null;
  const body = req.body || {};
  if (req.recordRole === 'viewer') return forbidViewer(res);
  if (req.recordRole !== 'admin' && !(req.recordRole === 'technician' && TECHNICIAN_TYPES.includes(String(body.record_type)))) return forbidNonAdmin(res);
  const elevatorId = toId(body.elevator_id);
  if (!elevatorId) return res.status(400).json({ error: 'Missing elevator_id', code: 'missing_required_fields' });
  let locationId = null;
  if (body.location_id !== undefined && body.location_id !== null && body.location_id !== '') {
    locationId = toId(body.location_id);
    if (!locationId) return res.status(400).json({ error: 'Invalid location_id', code: 'invalid_request' });
  }
  const normalized = normalizeRecord(body, { today: req.recordToday });
  if (normalized.error) return res.status(normalized.error.status).json({ error: normalized.error.error, code: normalized.error.code });
  let conn;
  try {
    const resolved = await resolveElevator(companyId, elevatorId, locationId);
    if (resolved.error) return res.status(resolved.error.status).json({ error: resolved.error.error, code: resolved.error.code });
    const elevator = resolved.elevator;
    const linked = await resolveLinks(companyId, Number(elevator.location_id), body);
    if (linked.error) return res.status(linked.error.status).json({ error: linked.error.error, code: linked.error.code });
    const v = normalized.value;
    conn = await db.getConnection();
    await conn.beginTransaction();
    const [result] = await conn.query(
      `INSERT INTO elevator_records (company_id, location_id, elevator_id, elevator_label, record_type, title, identifier, notes, performed_on,
         valid_until, performed_by, document_ref, result, intervention_id, finding_id, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [companyId, elevator.location_id, elevatorId, elevator.label, v.record_type, v.title, v.identifier, v.notes, v.performed_on,
        v.valid_until, v.performed_by, v.document_ref, v.result, linked.links.intervention_id, linked.links.finding_id, userId]
    );
    const row = await loadOne(conn, companyId, result.insertId);
    await logAudit({ userId, companyId, action: 'elevator_record.create', metadata: { record_id: result.insertId, before: null, after: snapshot(row) }, connection: conn, throwOnError: true });
    await conn.commit();
    return res.status(201).json(serialize(row, req.recordToday));
  } catch (e) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('Failed to create elevator record:', e);
    return res.status(500).json({ error: 'Failed to create record', code: 'elevator_records_failed' });
  } finally {
    if (conn) conn.release();
  }
});

// DELETE /api/elevator-records/:id = VOID (admin; a technician only his own replaced part). The row stays. Already voided -> 409 record_voided.
router.delete('/:id', async (req, res) => {
  const companyId = req.companyId;
  const userId = req.session?.user_id ?? null;
  if (req.recordRole === 'viewer') return forbidViewer(res);
  const id = toId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Record not found', code: 'record_not_found' });
  let conn;
  try {
    conn = await db.getConnection();
    await conn.beginTransaction();
    const [lockedRows] = await conn.query('SELECT id, record_type, created_by, voided_at FROM elevator_records WHERE id = ? AND company_id = ? FOR UPDATE', [id, companyId]);
    const current = lockedRows[0];
    if (!current) { await conn.rollback(); return res.status(404).json({ error: 'Record not found', code: 'record_not_found' }); }
    const ownPart = req.recordRole === 'technician' && TECHNICIAN_TYPES.includes(current.record_type) && Number(current.created_by) === Number(userId);
    if (req.recordRole !== 'admin' && !ownPart) { await conn.rollback(); return forbidNonAdmin(res); }
    if (current.voided_at) { await conn.rollback(); return res.status(409).json({ error: 'Record was already removed', code: 'record_voided' }); }
    const before = snapshot(await loadOne(conn, companyId, id));
    await conn.query('UPDATE elevator_records SET voided_at = NOW(), voided_by = ? WHERE id = ? AND company_id = ? AND voided_at IS NULL', [userId, id, companyId]);
    const row = await loadOne(conn, companyId, id);
    await logAudit({ userId, companyId, action: 'elevator_record.void', metadata: { record_id: id, before, after: snapshot(row) }, connection: conn, throwOnError: true });
    await conn.commit();
    return res.json({ id, voided: true });
  } catch (e) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('Failed to void elevator record:', e);
    return res.status(500).json({ error: 'Failed to remove record', code: 'elevator_records_failed' });
  } finally {
    if (conn) conn.release();
  }
});

module.exports = router;
