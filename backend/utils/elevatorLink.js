// Link between history rows and an elevator by its stable ID (elevators.id, never changes, unique across all companies).
//
// rms_visit_items and intervention_items carry `elevator_id` (nullable, migration 20261205_history_elevator_id.sql) next to the
// `elevator_label` SNAPSHOT (the label as it was when the row was written). Findings have had elevator_id since the beginning.
//   * writers: resolveItemElevators() resolves the id server-side and tenant-safe (company + location verified) - from the id the
//     client sent, or, for label-only requests (offline queue, old clients), from company + location + label.
//   * readers: match by elevator_id first; ONLY rows with elevator_id IS NULL (legacy / ambiguous / deleted elevator) fall back to
//     (location + label). Rows with an id are never matched by label, so nothing is counted twice and a renamed elevator keeps its history.
//   * the CURRENT label is shown wherever the id identifies the elevator (COALESCE(elevators.label, snapshot)); stored rows keep the snapshot.
//   * until the migration ran, hasItemElevatorId() is false and every helper degrades to plain label matching (the app keeps working).
const db = require('../db');

const TABLES = new Set(['rms_visit_items', 'intervention_items']);
const RECHECK_MS = 60 * 1000;
const cache = new Map();

/** True when `<table>.elevator_id` exists (cached; a missing column is re-checked every 60 s, a present one is remembered). */
const hasItemElevatorId = async (table) => {
  if (!TABLES.has(table)) return false;
  const cached = cache.get(table);
  if (cached && (cached.present || Date.now() - cached.checkedAt < RECHECK_MS)) return cached.present;
  const [rows] = await db.query(
    `SELECT 1 AS ok FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'elevator_id' LIMIT 1`,
    [table]
  );
  const present = rows.length > 0;
  cache.set(table, { present, checkedAt: Date.now() });
  return present;
};

/** Test helper: forget the cached column checks. */
const resetElevatorLinkCache = () => cache.clear();

/** LEFT JOIN that brings the current elevator row of an item (`a` = item alias, `ea` = alias for elevators). Empty when the column is missing. */
const itemElevatorJoin = (a, ea, present) => (present
  ? `LEFT JOIN elevators ${ea} ON ${ea}.id = ${a}.elevator_id AND ${ea}.company_id = ${a}.company_id`
  : '');

/** Current label of the item's elevator when it is identified by id, else the stored snapshot. */
const itemLabelSql = (a, ea, present) => (present ? `COALESCE(${ea}.label, ${a}.elevator_label)` : `${a}.elevator_label`);

/** Selected column list fragment `<a>.elevator_id` (or NULL when missing) so callers can read the link either way. */
const itemIdSql = (a, present) => (present ? `${a}.elevator_id` : 'NULL');

/**
 * WHERE fragment "item `a` belongs to this elevator": id first, label only for items without an id. Returns { sql, params }.
 * The caller still filters by company and location (the location of the visit / intervention).
 */
const itemMatch = (a, present, elevator) => (present
  ? { sql: `(${a}.elevator_id = ? OR (${a}.elevator_id IS NULL AND ${a}.elevator_label = ?))`, params: [elevator.id, elevator.label] }
  : { sql: `${a}.elevator_label = ?`, params: [elevator.label] });

/**
 * Same rule for an in-memory row list of ONE location: groups rows by elevator. `elevators` = [{ id, label }] of the location.
 * A row with an id belongs to that elevator, a row without one to the elevator with the same label (case-insensitive like the column).
 * Returns Map(elevatorId -> rows[]); rows that match nothing (deleted elevator) are left out.
 */
const groupRowsByElevator = (rows, elevators) => {
  const byLabel = new Map(elevators.map((e) => [String(e.label).trim().toLowerCase(), e.id]));
  const ids = new Set(elevators.map((e) => e.id));
  const out = new Map(elevators.map((e) => [e.id, []]));
  for (const row of rows) {
    let id = null;
    if (row.elevator_id != null) id = ids.has(Number(row.elevator_id)) ? Number(row.elevator_id) : null;
    else id = byLabel.get(String(row.elevator_label ?? '').trim().toLowerCase()) ?? null;
    if (id != null) out.get(id).push(row);
  }
  return out;
};

/** SELECT fragment `ea.label AS elevator_label_current` (NULL when the column / join is missing) for rows read with `i.*`. */
const itemCurrentLabelSql = (ea, present) => (present ? `${ea}.label AS elevator_label_current` : 'NULL AS elevator_label_current');

/** Row read with itemCurrentLabelSql: elevator_label becomes the CURRENT label, the stored one stays as elevator_label_snapshot. */
const applyCurrentLabel = (row) => {
  const { elevator_label_current: current, ...rest } = row;
  return { ...rest, elevator_label_snapshot: rest.elevator_label, elevator_label: current || rest.elevator_label };
};

/** { [current elevator label]: item } for the elevators of ONE location (PDF tables): by id first, label only for rows without an id. */
const itemsByCurrentLabel = (rows, elevators) => {
  const out = {};
  for (const [elevatorId, own] of groupRowsByElevator(rows, elevators)) {
    if (own.length) out[elevators.find((e) => e.id === elevatorId).label] = own[own.length - 1];
  }
  return out;
};

const toElevatorId = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const n = typeof value === 'number' ? value : (/^\d+$/.test(String(value).trim()) ? Number(String(value).trim()) : NaN);
  return Number.isInteger(n) && n > 0 ? n : NaN;
};

/**
 * Resolves the stable elevator id of every item of a write request, tenant-safe.
 *   items: [{ elevator_label, elevator_id? }]
 *   - elevator_id sent: the elevator must belong to `companyId` AND `locationId`, else { error: { status: 404, code: 'elevator_not_found' } }
 *     (a malformed id is 400 invalid_request). The label snapshot stays what the client sent (or the current label when none was sent).
 *   - label only (offline-queued requests, old clients): the single elevator of company + location with that label; none (label of a
 *     deleted / renamed elevator) or more than one -> elevator_id null (the row is then linked by label like legacy rows).
 * Returns { resolved: [{ elevator_id, elevator_label }] (same order as items) } or { error }. When `table` has no elevator_id column yet
 * nothing is looked up and every item resolves to { elevator_id: null }.
 */
async function resolveItemElevators(conn, companyId, locationId, items, table) {
  const present = await hasItemElevatorId(table);
  if (!present) return { resolved: items.map((item) => ({ elevator_id: null, elevator_label: item.elevator_label })) };
  const byLabel = new Map();
  const resolved = [];
  for (const item of items) {
    const sentId = toElevatorId(item.elevator_id);
    if (Number.isNaN(sentId)) return { error: { status: 400, error: 'Invalid elevator_id', code: 'invalid_request' } };
    if (sentId !== null) {
      const [[row]] = await conn.query(
        'SELECT id, label FROM elevators WHERE id = ? AND company_id = ? AND location_id = ? LIMIT 1',
        [sentId, companyId, locationId]
      );
      if (!row) return { error: { status: 404, error: 'Elevator not found', code: 'elevator_not_found' } };
      resolved.push({ elevator_id: row.id, elevator_label: item.elevator_label || row.label });
      continue;
    }
    const key = String(item.elevator_label);
    if (!byLabel.has(key)) {
      const [rows] = await conn.query(
        'SELECT id FROM elevators WHERE company_id = ? AND location_id = ? AND label = ? LIMIT 2',
        [companyId, locationId, key]
      );
      byLabel.set(key, rows.length === 1 ? rows[0].id : null);
    }
    resolved.push({ elevator_id: byLabel.get(key), elevator_label: item.elevator_label });
  }
  return { resolved };
}

module.exports = {
  hasItemElevatorId, resetElevatorLinkCache, itemElevatorJoin, itemLabelSql, itemIdSql, itemMatch, itemCurrentLabelSql, applyCurrentLabel, groupRowsByElevator, itemsByCurrentLabel, resolveItemElevators
};
