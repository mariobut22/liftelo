// Location assignments ("raspored"): one responsible technician (or admin) per LOCATION; elevators inherit.
// Table location_assignments is INSERT-only history (reassign = end the active row + insert a new one, unassign = end only).
// Everything is opt-in: without the table the feature is simply absent (hasLocationAssignmentsTable() === false), unassigned
// locations behave exactly as before and nothing is ever blocked for other users. Every query filters by company_id.
const db = require('../db');
const { normalizeLanguage } = require('./i18n/getResolvedLanguage');
const { translate } = require('./i18n/translate');
const { pushToUsers } = require('./push');

const ASSIGNABLE_ROLES = ['admin', 'technician'];
const MAX_BULK_LOCATIONS = 500;

let tableCache = { present: false, checkedAt: 0 };
const hasLocationAssignmentsTable = async () => {
  if (tableCache.present) return true;
  if (tableCache.checkedAt && Date.now() - tableCache.checkedAt < 60 * 1000) return false;
  const [rows] = await db.query(
    `SELECT COUNT(*) AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'location_assignments'`
  );
  tableCache = { present: Number(rows[0].c) === 1, checkedAt: Date.now() };
  return tableCache.present;
};
const resetLocationAssignmentsCache = () => { tableCache = { present: false, checkedAt: 0 }; };

const displayName = (row) => String(row.full_name || '').trim() || String(row.username || '').trim() || String(row.email || '').trim() || `#${row.id}`;

// Active (not disabled) members of the company who can be responsible for locations: admins and technicians.
async function loadAssignees(companyId, conn = db) {
  const [rows] = await conn.query(
    `SELECT u.id, u.full_name, u.username, u.email, uc.role
     FROM user_companies uc
     INNER JOIN users u ON u.id = uc.user_id
     WHERE uc.company_id = ? AND uc.role IN ('admin', 'technician') AND u.is_active = 1 AND u.disabled_at IS NULL
     ORDER BY FIELD(uc.role, 'technician', 'admin'), u.full_name ASC, u.email ASC`,
    [companyId]
  );
  return rows.map((r) => ({ id: r.id, name: displayName(r), role: r.role }));
}

// Current assignments of the company (ended_at IS NULL). `active` = the assignee is still an active admin/technician of
// the company; an assignment to a disabled/removed/viewer user stays in the table (history) but counts as UNASSIGNED in responses.
async function loadActiveAssignments(companyId, conn = db) {
  const [rows] = await conn.query(
    `SELECT la.id, la.location_id, la.user_id, la.created_at AS assigned_at, la.assigned_by,
            u.full_name, u.username, u.email, uc.role,
            (uc.user_id IS NOT NULL AND uc.role IN ('admin', 'technician') AND u.is_active = 1 AND u.disabled_at IS NULL) AS active
     FROM location_assignments la
     LEFT JOIN users u ON u.id = la.user_id
     LEFT JOIN user_companies uc ON uc.user_id = la.user_id AND uc.company_id = la.company_id
     WHERE la.company_id = ? AND la.ended_at IS NULL`,
    [companyId]
  );
  const byLocation = new Map();
  rows.forEach((r) => {
    byLocation.set(r.location_id, {
      id: r.id,
      location_id: r.location_id,
      user_id: r.user_id,
      user_name: displayName({ ...r, id: r.user_id }),
      role: r.role || null,
      assigned_at: r.assigned_at,
      active: Number(r.active) === 1
    });
  });
  return byLocation;
}

// Adds `assignee` ({id, name} or null = unassigned/inactive) and `assigned_to_me` to rows that carry a location id.
// Viewers get nothing extra (assignee null). Never throws: on any problem the rows are returned as unassigned.
async function attachAssignees(companyId, rows, { userId, role, idKey = 'id' } = {}) {
  const blank = () => rows.forEach((r) => { r.assignee = null; r.assigned_to_me = false; });
  if (!rows.length || role === 'viewer') { blank(); return false; }
  try {
    if (!(await hasLocationAssignmentsTable())) { blank(); return false; }
    const map = await loadActiveAssignments(companyId);
    rows.forEach((r) => {
      const a = map.get(r[idKey]);
      if (a && a.active) {
        r.assignee = { id: a.user_id, name: a.user_name };
        r.assigned_to_me = Boolean(userId) && Number(a.user_id) === Number(userId);
      } else {
        r.assignee = null;
        r.assigned_to_me = false;
      }
    });
    return true;
  } catch (err) {
    console.error('Attaching location assignees failed:', err.message);
    blank();
    return false;
  }
}

class AssignmentError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

async function assertAssignable(conn, companyId, userId) {
  const [[row]] = await conn.query(
    `SELECT u.id FROM user_companies uc INNER JOIN users u ON u.id = uc.user_id
     WHERE uc.company_id = ? AND uc.user_id = ? AND uc.role IN ('admin', 'technician') AND u.is_active = 1 AND u.disabled_at IS NULL LIMIT 1`,
    [companyId, userId]
  );
  if (!row) throw new AssignmentError(400, 'assignee_invalid', 'The user cannot be assigned: not an active technician or admin of this company');
}

/**
 * Assigns (userId) or unassigns (userId = null) ONE location inside the caller's open transaction `conn`.
 * Locks the location row (so two concurrent changes serialise), ends the current active row and inserts a new one. Idempotent: the same
 * assignee again changes nothing. Returns { changed, previous_user_id, user_id }. Throws AssignmentError (404 location_not_found).
 */
async function setLocationAssignee(conn, { companyId, locationId, userId, actorId }) {
  const [[loc]] = await conn.query('SELECT id FROM locations WHERE id = ? AND company_id = ? FOR UPDATE', [locationId, companyId]);
  if (!loc) throw new AssignmentError(404, 'location_not_found', 'Location not found');
  const [[current]] = await conn.query(
    'SELECT id, user_id FROM location_assignments WHERE company_id = ? AND location_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1',
    [companyId, locationId]
  );
  const previous = current ? current.user_id : null;
  if ((previous === null && userId === null) || (previous !== null && userId !== null && Number(previous) === Number(userId))) {
    return { changed: false, previous_user_id: previous, user_id: userId };
  }
  if (current) {
    await conn.query('UPDATE location_assignments SET ended_at = NOW(), ended_by = ? WHERE id = ? AND company_id = ? AND ended_at IS NULL',
      [actorId || null, current.id, companyId]);
  }
  if (userId !== null) {
    await conn.query('INSERT INTO location_assignments (company_id, location_id, user_id, assigned_by) VALUES (?, ?, ?, ?)',
      [companyId, locationId, userId, actorId || null]);
  }
  return { changed: true, previous_user_id: previous, user_id: userId };
}

const ASSIGNED_NOTIFICATION_TYPE = 'location_assigned';

/**
 * In-app notification (+ Web Push, no e-mail) for the technician an admin just assigned locations to. Call it AFTER the assignment
 * transaction committed, with only the locations that really changed. ONE notification per call: one location -> names it and links to
 * it, several -> "N locations" linking to the Locations list filtered to the recipient's own (?mine=1). Nothing for unassign
 * (userId null), self-assign (actor === recipient), nothing changed or an inactive/foreign recipient. Never throws (a failed
 * notification must not affect the assignment). Returns 1 when created, otherwise 0.
 */
async function notifyLocationsAssigned({ companyId, actorId, userId, locationIds }) {
  try {
    const ids = [...new Set((locationIds || []).map(Number))].filter((n) => Number.isInteger(n) && n > 0);
    if (!userId || !ids.length || (actorId && Number(actorId) === Number(userId))) return 0;
    const [[recipient]] = await db.query(
      `SELECT u.id, u.language, c.default_language
       FROM user_companies uc
       INNER JOIN users u ON u.id = uc.user_id
       INNER JOIN companies c ON c.id = uc.company_id
       WHERE uc.company_id = ? AND uc.user_id = ? AND uc.role IN ('admin', 'technician') AND u.is_active = 1 AND u.disabled_at IS NULL LIMIT 1`,
      [companyId, userId]
    );
    if (!recipient) return 0;
    const lang = normalizeLanguage(recipient.language, normalizeLanguage(recipient.default_language));
    const [[actor]] = actorId
      ? await db.query(
        `SELECT u.id, u.full_name, u.username, u.email FROM user_companies uc INNER JOIN users u ON u.id = uc.user_id
         WHERE uc.company_id = ? AND uc.user_id = ? LIMIT 1`, [companyId, actorId])
      : [[null]];
    const actorName = actor ? displayName(actor) : '';
    let key = 'locationsAssigned';
    let params = { actor: actorName, count: ids.length };
    let link = '/dashboard/locations?mine=1';
    if (ids.length === 1) {
      const [[loc]] = await db.query('SELECT id, name FROM locations WHERE id = ? AND company_id = ?', [ids[0], companyId]);
      if (!loc) return 0;
      key = 'locationAssigned';
      params = { actor: actorName, location: loc.name };
      link = `/dashboard/locations/${loc.id}`;
    }
    const title = translate(`notifications:${key}.title`, lang, params);
    const message = translate(`notifications:${key}.message`, lang, params);
    await db.query('INSERT INTO notifications (user_id, type, title, message, link) VALUES (?, ?, ?, ?, ?)',
      [recipient.id, ASSIGNED_NOTIFICATION_TYPE, title, message, link]);
    void pushToUsers([recipient.id], { title, body: message, link, tag: ASSIGNED_NOTIFICATION_TYPE });
    return 1;
  } catch (err) {
    console.error('Location assigned notification failed:', err.message);
    return 0;
  }
}

const toPositiveInt = (value) => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
};

module.exports = {
  ASSIGNABLE_ROLES, MAX_BULK_LOCATIONS, AssignmentError, hasLocationAssignmentsTable, resetLocationAssignmentsCache,
  loadAssignees, loadActiveAssignments, attachAssignees, assertAssignable, setLocationAssignee, toPositiveInt, displayName, notifyLocationsAssigned, ASSIGNED_NOTIFICATION_TYPE
};
