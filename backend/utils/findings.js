// Findings module (step 1): shared logic for creating findings (inside RMS / intervention requests and manually),
// validating them, deriving the current state, and the in-app notifications. See docs/infrastructure.md section 19.
//
// Hard rules: every query filters by company_id; findings and finding_events are INSERT-only; the state is DERIVED from
// the latest event that carries a state and is never stored on `findings`.
const crypto = require('crypto');
const { logAudit } = require('./auditLog');
const db = require('../db');
const { translate } = require('./i18n/translate');
const { pushToUsers } = require('./push');
const { normalizeLanguage, getCompanyLanguage } = require('./i18n/getResolvedLanguage');

const CATEGORIES = ['doors', 'car', 'ropes_suspension', 'drive_machine', 'controller', 'safety_devices', 'shaft_pit', 'intercom_emergency', 'other'];
const SEVERITIES = ['out_of_service', 'in_service', 'recommendation'];
const STATES = ['open', 'waiting_part', 'in_progress', 'resolved'];
const OPEN_STATES = ['open', 'waiting_part', 'in_progress'];
const SEVERITY_RANK = { out_of_service: 0, in_service: 1, recommendation: 2 };

// Status strings are DB values (never translated): the two repair statuses create a finding
const REPAIR_SEVERITY = {
  'Potreban popravak - Dizalo nije u funkciji': 'out_of_service',
  'Potreban popravak - Dizalo u funkciji': 'in_service'
};

const MAX_FINDINGS_PER_REQUEST = 50;
const MAX_DESCRIPTION = 2000;
const MAX_PART_NOTE = 255;

// Until the migration ran on an environment the tables do not exist: the rest of the app must keep working there.
let tablesCache = { present: false, checkedAt: 0 };
const hasFindingsTables = async () => {
  if (tablesCache.present) return true;
  if (tablesCache.checkedAt && Date.now() - tablesCache.checkedAt < 60 * 1000) return false;
  const [rows] = await db.query(
    `SELECT COUNT(*) AS c FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('findings', 'finding_events')`
  );
  tablesCache = { present: Number(rows[0].c) === 2, checkedAt: Date.now() };
  return tablesCache.present;
};

const cleanText = (value, max) =>
  String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim().slice(0, max);

/**
 * Validates one finding entry from a request. Returns { value } or { error: { status, code, error } }.
 * `severity` is passed in by the caller (derived from the RMS status for RMS/intervention findings).
 */
const normalizeFinding = (raw, severity) => {
  const description = cleanText(raw?.description, MAX_DESCRIPTION);
  if (!description) {
    return { error: { status: 400, code: 'finding_description_required', error: 'Finding description is required' } };
  }
  const category = raw?.category === undefined || raw?.category === null || raw?.category === '' ? 'other' : String(raw.category);
  if (!CATEGORIES.includes(category)) {
    return { error: { status: 400, code: 'invalid_request', error: 'Invalid finding category' } };
  }
  if (!SEVERITIES.includes(severity)) {
    return { error: { status: 400, code: 'invalid_request', error: 'Invalid finding severity' } };
  }
  const needsPart = raw?.needs_part === true || raw?.needs_part === 1 || raw?.needs_part === '1' || raw?.needs_part === 'true';
  const partNote = needsPart ? (cleanText(raw?.part_note, MAX_PART_NOTE) || null) : null;
  return { value: { description, category, severity, needs_part: needsPart ? 1 : 0, part_note: partNote } };
};

// Per-finding idempotency key derived from the request's client_request_id (<= 64 chars, stable across replays)
const derivedRequestId = (clientRequestId, index) =>
  clientRequestId ? `f-${crypto.createHash('sha1').update(`${clientRequestId}:${index}`).digest('hex')}` : null;

/**
 * Validates the `findings` array of an RMS / intervention request against the request's items.
 * items: [{ elevator_label, status }]. Each finding names an elevator_label whose item has a repair status.
 * Several findings per elevator are allowed (max 50 per request in total). The idempotency key of a finding uses its
 * position in the request's findings array (see derivedRequestId), so it is stable on replay and unchanged for old payloads.
 * Returns { findings: [{ elevator_label, severity, ...normalized }] } or { error }.
 */
const prepareRequestFindings = (rawFindings, items) => {
  if (rawFindings === undefined || rawFindings === null || rawFindings === '') return { findings: [] };
  if (!Array.isArray(rawFindings)) {
    return { error: { status: 400, code: 'invalid_request', error: 'findings must be an array' } };
  }
  if (rawFindings.length > MAX_FINDINGS_PER_REQUEST) {
    return { error: { status: 400, code: 'invalid_request', error: 'Too many findings' } };
  }
  const severityByLabel = new Map();
  for (const item of items || []) {
    if (item?.elevator_label && REPAIR_SEVERITY[item.status]) severityByLabel.set(item.elevator_label, REPAIR_SEVERITY[item.status]);
  }
  const out = [];
  for (const raw of rawFindings) {
    const label = typeof raw?.elevator_label === 'string' ? raw.elevator_label : '';
    const severity = severityByLabel.get(label);
    if (!label || !severity) {
      return { error: { status: 400, code: 'finding_requires_repair_status', error: 'A finding needs an item with a repair status for the same elevator' } };
    }
    const normalized = normalizeFinding(raw, severity);
    if (normalized.error) return normalized;
    out.push({ elevator_label: label, ...normalized.value });
  }
  return { findings: out };
};

const resolveElevatorId = async (connection, companyId, locationId, label) => {
  const [[row]] = await connection.query(
    'SELECT id FROM elevators WHERE company_id = ? AND location_id = ? AND label = ? ORDER BY id ASC LIMIT 1',
    [companyId, locationId, label]
  );
  return row?.id ?? null;
};

/**
 * INSERTs findings + their 'opened' events through `connection` (the caller's open transaction).
 * entries: [{ elevator_label, elevator_id?, severity, description, category, needs_part, part_note, source_id }]
 * Idempotency: each finding gets a request id derived from the request's client_request_id.
 */
const insertFindings = async (connection, { companyId, userId, locationId, locationName, sourceType, clientRequestId, entries }) => {
  const created = [];
  let index = 0;
  for (const entry of entries) {
    const elevatorId = entry.elevator_id ?? await resolveElevatorId(connection, companyId, locationId, entry.elevator_label);
    const requestId = entry.client_request_id ?? derivedRequestId(clientRequestId, index);
    index += 1;
    const [result] = await connection.query(
      `INSERT INTO findings
        (company_id, location_id, location_name, elevator_id, elevator_label, source_type, source_id, description, category,
         severity, needs_part, part_note, created_by_user_id, client_request_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [companyId, locationId, locationName || null, elevatorId, entry.elevator_label, sourceType, entry.source_id ?? null,
        entry.description, entry.category, entry.severity, entry.needs_part, entry.part_note, userId || null, requestId]
    );
    await connection.query(
      `INSERT INTO finding_events (finding_id, company_id, event_type, state, note, user_id)
       VALUES (?, ?, 'opened', 'open', NULL, ?)`,
      [result.insertId, companyId, userId || null]
    );
    created.push({
      id: result.insertId, elevator_label: entry.elevator_label, severity: entry.severity,
      description: entry.description, location_name: locationName || null
    });
  }
  return created;
};

// ---- derived state (SQL fragments shared by list / summary / detail) ----
// Latest event that carries a state wins (created_at, then id). All subqueries repeat the company_id filter.
const DERIVED_SELECT = `
  SELECT f.*,
    (SELECT el.label FROM elevators el WHERE el.id = f.elevator_id AND el.company_id = f.company_id) AS elevator_label_live,
    (SELECT e.state FROM finding_events e
      WHERE e.finding_id = f.id AND e.company_id = f.company_id AND e.state IS NOT NULL
      ORDER BY e.created_at DESC, e.id DESC LIMIT 1) AS state,
    (SELECT MAX(e.created_at) FROM finding_events e
      WHERE e.finding_id = f.id AND e.company_id = f.company_id AND e.event_type = 'parts_ordered') AS parts_ordered_at,
    (SELECT MAX(e.created_at) FROM finding_events e
      WHERE e.finding_id = f.id AND e.company_id = f.company_id AND e.state = 'resolved') AS resolved_at
  FROM findings f
  WHERE f.company_id = ?`;

const serializeFinding = (row) => {
  const state = row.state || 'open';
  const resolved = state === 'resolved';
  const end = resolved && row.resolved_at ? new Date(row.resolved_at) : new Date();
  const days = Math.max(0, Math.floor((end.getTime() - new Date(row.created_at).getTime()) / 86400000));
  return {
    id: row.id,
    location_id: row.location_id,
    location_name: row.location_name_live || row.location_name,
    elevator_id: row.elevator_id,
    // current label of the elevator when it is identified by id (survives renames); the stored label is the snapshot
    elevator_label: row.elevator_label_live || row.elevator_label,
    source_type: row.source_type,
    source_id: row.source_id,
    description: row.description,
    category: row.category,
    severity: row.severity,
    needs_part: Boolean(row.needs_part),
    part_note: row.part_note,
    created_by_user_id: row.created_by_user_id,
    created_at: row.created_at,
    state,
    parts_ordered: Boolean(row.parts_ordered_at),
    parts_ordered_at: row.parts_ordered_at || null,
    resolved_at: resolved ? row.resolved_at || null : null,
    days_open: days
  };
};

// ---- state machine ----
// returns the target state for an event, or null when the transition is not allowed
const nextState = (current, eventType, requestedState) => {
  switch (eventType) {
    case 'status_changed':
      if (current === 'resolved' || !OPEN_STATES.includes(requestedState) || requestedState === current) return null;
      return requestedState;
    case 'parts_ordered':
      return current === 'resolved' ? null : 'waiting_part';
    case 'resolved':
      return current === 'resolved' ? null : 'resolved';
    case 'reopened':
      return current === 'resolved' ? 'open' : null;
    default:
      return null;
  }
};

// ---- notifications (in-app only; no e-mail is queued for findings) ----
const getMemberIds = async (companyId, roles) => {
  const [rows] = await db.query(
    `SELECT u.id, u.language
     FROM user_companies uc
     INNER JOIN users u ON u.id = uc.user_id
     WHERE uc.company_id = ? AND uc.role IN (${roles.map(() => '?').join(',')})
       AND u.is_active = 1 AND u.disabled_at IS NULL`,
    [companyId, ...roles]
  );
  return rows;
};

/**
 * notifications: [{ recipients: [{id, language}], titleKey, messageKey, params, link }].
 * One multi-row INSERT for everything; text is translated per recipient language (users.language -> company -> hr).
 */
const insertNotifications = async (companyId, notifications) => {
  const [[company]] = await db.query('SELECT default_language FROM companies WHERE id = ? LIMIT 1', [companyId]);
  const fallback = normalizeLanguage(company?.default_language);
  const rows = [];
  for (const n of notifications) {
    for (const recipient of n.recipients) {
      const lang = normalizeLanguage(recipient.language, fallback);
      rows.push([recipient.id, 'finding', translate(n.titleKey, lang, n.params), translate(n.messageKey, lang, n.params), n.link]);
    }
  }
  if (!rows.length) return 0;
  await db.query('INSERT INTO notifications (user_id, type, title, message, link) VALUES ?', [rows]);
  // Web Push for the same notifications (fire-and-forget, never rejects)
  for (const [userId, type, title, message, link] of rows) void pushToUsers([userId], { title, body: message, link, tag: type });
  return rows.length;
};

const shortText = (text, max = 120) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** New findings: out_of_service -> all admins + all technicians; others -> admins only. The actor never gets his own notification. */
const notifyNewFindings = async ({ companyId, actorUserId, findings }) => {
  if (!findings.length) return;
  const admins = await getMemberIds(companyId, ['admin']);
  const needsTechnicians = findings.some((f) => f.severity === 'out_of_service');
  const technicians = needsTechnicians ? await getMemberIds(companyId, ['technician']) : [];
  const notAnActor = (list) => list.filter((u) => u.id !== actorUserId);
  const notifications = findings.map((f) => ({
    recipients: notAnActor(f.severity === 'out_of_service' ? [...admins, ...technicians] : admins),
    titleKey: f.severity === 'out_of_service' ? 'notifications:findingNewUrgent.title' : 'notifications:findingNew.title',
    messageKey: f.severity === 'out_of_service' ? 'notifications:findingNewUrgent.message' : 'notifications:findingNew.message',
    params: { elevator: f.elevator_label, location: f.location_name || '', description: shortText(f.description) },
    link: `/dashboard/findings?id=${f.id}`
  }));
  await insertNotifications(companyId, notifications);
};

/** parts_ordered / resolved: the creator + all admins, not the actor. */
const notifyFindingEvent = async ({ companyId, actorUserId, finding, eventType }) => {
  const admins = await getMemberIds(companyId, ['admin']);
  const recipients = [...admins];
  if (finding.created_by_user_id && !recipients.some((u) => u.id === finding.created_by_user_id)) {
    const [[creator]] = await db.query(
      `SELECT u.id, u.language FROM user_companies uc INNER JOIN users u ON u.id = uc.user_id
       WHERE uc.company_id = ? AND uc.user_id = ? AND u.is_active = 1 AND u.disabled_at IS NULL LIMIT 1`,
      [companyId, finding.created_by_user_id]
    );
    if (creator) recipients.push(creator);
  }
  const key = eventType === 'parts_ordered' ? 'findingPartsOrdered' : 'findingResolved';
  await insertNotifications(companyId, [{
    recipients: recipients.filter((u) => u.id !== actorUserId),
    titleKey: `notifications:${key}.title`,
    messageKey: `notifications:${key}.message`,
    params: { elevator: finding.elevator_label, location: finding.location_name || '' },
    link: `/dashboard/findings?id=${finding.id}`
  }]);
};

// ---- per-location summary, per-elevator open list, "fixed" reports from an intervention ----

/** Open (not resolved) counts per location for the list/map badges. One grouped query, company filtered. */
const getOpenByLocation = async (companyId) => {
  const [rows] = await db.query(
    `SELECT x.location_id,
       COUNT(*) AS open_count,
       COALESCE(SUM(x.severity = 'out_of_service'), 0) AS out_of_service,
       COALESCE(SUM(x.severity = 'in_service'), 0) AS in_service,
       COALESCE(SUM(x.severity = 'recommendation'), 0) AS recommendation,
       COALESCE(SUM(x.needs_part = 1), 0) AS needs_part,
       COALESCE(SUM(x.needs_part = 1 AND x.parts_ordered_at IS NULL), 0) AS to_order,
       TIMESTAMPDIFF(DAY, MIN(x.created_at), NOW()) AS oldest_days
     FROM (${DERIVED_SELECT}) x
     WHERE x.state <> 'resolved'
     GROUP BY x.location_id`,
    [companyId]
  );
  return rows.map((r) => ({
    location_id: r.location_id,
    open: Number(r.open_count),
    out_of_service: Number(r.out_of_service),
    in_service: Number(r.in_service),
    recommendation: Number(r.recommendation),
    needs_part: Number(r.needs_part),
    to_order: Number(r.to_order),
    oldest_days: r.oldest_days === null ? null : Math.max(0, Number(r.oldest_days))
  }));
};

/** Open findings of ONE elevator (matched by id, or by label inside the location for findings without an elevator id). */
const getOpenForElevator = async (companyId, elevator) => {
  if (!(await hasFindingsTables())) return [];
  const [rows] = await db.query(
    `SELECT x.* FROM (${DERIVED_SELECT}) x
     WHERE x.state <> 'resolved'
       AND (x.elevator_id = ? OR (x.elevator_id IS NULL AND x.location_id = ? AND x.elevator_label = ?))
     ORDER BY CASE x.severity WHEN 'out_of_service' THEN 0 WHEN 'in_service' THEN 1 ELSE 2 END ASC, x.created_at ASC, x.id ASC
     LIMIT 50`,
    [companyId, elevator.id, elevator.location_id, elevator.label]
  );
  return rows.map(serializeFinding);
};

const FINDING_UPDATE_ACTIONS = ['still_present', 'fixed', 'waiting_part', 'in_progress'];
const MAX_FINDING_UPDATES = 50;

/**
 * Validates the `finding_updates` field: [{ finding_id, action }].
 * mode 'rms':          still_present (no change) | waiting_part | in_progress (status_changed event). An RMS can NOT resolve a fault:
 *                      'fixed' is accepted (old offline payloads) but ignored, never applied (counted in `ignoredFixed`).
 * mode 'intervention': fixed (resolved event linked to the intervention); every other action is a no-op.
 */
const prepareFindingUpdates = (raw, mode = 'intervention') => {
  if (raw === undefined || raw === null || raw === '') return { updates: [], ignoredFixed: 0 };
  if (!Array.isArray(raw) || raw.length > MAX_FINDING_UPDATES) {
    return { error: { status: 400, code: 'invalid_request', error: 'finding_updates must be an array' } };
  }
  const seen = new Set();
  const updates = [];
  let ignoredFixed = 0;
  for (const entry of raw) {
    const id = Number.parseInt(entry?.finding_id, 10);
    if (!Number.isInteger(id) || id <= 0 || !FINDING_UPDATE_ACTIONS.includes(entry?.action) || seen.has(id)) {
      return { error: { status: 400, code: 'invalid_request', error: 'Invalid finding update' } };
    }
    seen.add(id);
    if (mode === 'rms') {
      if (entry.action === 'fixed') ignoredFixed += 1;
      else if (entry.action !== 'still_present') updates.push({ finding_id: id, action: entry.action });
    } else if (entry.action === 'fixed') {
      updates.push({ finding_id: id, action: 'fixed' });
    }
  }
  return { updates, ignoredFixed };
};

class FindingUpdateError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const lockFinding = async (connection, companyId, id) => {
  const [[finding]] = await connection.query(
    'SELECT id, location_id, location_name, elevator_id, elevator_label, created_by_user_id FROM findings WHERE id = ? AND company_id = ? LIMIT 1 FOR UPDATE',
    [id, companyId]
  );
  return finding || null;
};

const currentStateOf = async (connection, companyId, findingId) => {
  const [[current]] = await connection.query(
    `SELECT state FROM finding_events WHERE finding_id = ? AND company_id = ? AND state IS NOT NULL
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    [findingId, companyId]
  );
  return current?.state || 'open';
};

const itemIncludesFinding = (items, finding) => items.some((item) => (
  (finding.elevator_id && item.elevator_id && Number(item.elevator_id) === Number(finding.elevator_id))
  || ((!finding.elevator_id || !item.elevator_id) && item.elevator_label === finding.elevator_label)
));

/** Read-only pre-check (before anything is written): every ticked fault is this company's, at this location, on an included elevator. */
const validateResolutionTargets = async (conn, { companyId, locationId, updates, items }) => {
  const ids = updates.map((u) => u.finding_id);
  const [rows] = await conn.query(
    `SELECT id, elevator_id, elevator_label FROM findings WHERE company_id = ? AND location_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
    [companyId, locationId, ...ids]
  );
  if (rows.length !== ids.length) return { status: 404, code: 'finding_not_found', error: 'Finding not found' };
  if (rows.some((f) => !itemIncludesFinding(items, f))) {
    return { status: 400, code: 'finding_elevator_not_in_intervention', error: 'The fault belongs to an elevator that is not part of this intervention' };
  }
  return null;
};

/**
 * RMS answers for open faults: 'waiting_part' | 'in_progress' -> a 'status_changed' event (INSERT-only, no intervention link;
 * the visit number is in the note + audit log). Already resolved or already in that state = skipped. Unknown / other company /
 * other location -> FindingUpdateError (caller rolls back, 404 finding_not_found).
 */
const applyRmsFindingUpdates = async (connection, { companyId, userId, locationId, rmsVisitId, updates, noteLanguage }) => {
  let changed = 0;
  for (const update of updates) {
    const finding = await lockFinding(connection, companyId, update.finding_id);
    if (!finding || Number(finding.location_id) !== Number(locationId)) throw new FindingUpdateError('finding_not_found');
    const from = await currentStateOf(connection, companyId, finding.id);
    const to = nextState(from, 'status_changed', update.action);
    if (!to) continue;
    await connection.query(
      `INSERT INTO finding_events (finding_id, company_id, event_type, state, note, user_id)
       VALUES (?, ?, 'status_changed', ?, ?, ?)`,
      [finding.id, companyId, to, translate('notifications:findingStatusInRms.note', noteLanguage, { visit: rmsVisitId }), userId]
    );
    await logAudit({
      userId, companyId, action: 'finding_status_changed',
      metadata: { finding_id: finding.id, from, to, rms_visit_id: rmsVisitId }, connection, throwOnError: true
    });
    changed += 1;
  }
  return { changed };
};

/**
 * Faults ticked in an intervention ("This intervention resolves"): a 'resolved' event with intervention_id (INSERT-only), for admin
 * AND technician. Every fault must be this company's, at this location and on an elevator included in the intervention
 * (`items`: [{elevator_id, elevator_label}]). Errors (caller rolls back, nothing is written): 404 finding_not_found,
 * 400 finding_elevator_not_in_intervention. Already resolved faults are skipped (idempotent).
 */
const applyInterventionResolutions = async (connection, { companyId, userId, locationId, interventionId, updates, items, noteLanguage }) => {
  const resolved = [];
  for (const update of updates) {
    const finding = await lockFinding(connection, companyId, update.finding_id);
    if (!finding || Number(finding.location_id) !== Number(locationId)) throw new FindingUpdateError('finding_not_found');
    if (!itemIncludesFinding(items, finding)) throw new FindingUpdateError('finding_elevator_not_in_intervention');
    const from = await currentStateOf(connection, companyId, finding.id);
    if (from === 'resolved') continue;
    await connection.query(
      `INSERT INTO finding_events (finding_id, company_id, event_type, state, note, user_id, intervention_id)
       VALUES (?, ?, 'resolved', 'resolved', ?, ?, ?)`,
      [finding.id, companyId, translate('notifications:findingResolvedInIntervention.note', noteLanguage, { intervention: interventionId }), userId, interventionId]
    );
    await logAudit({
      userId, companyId, action: 'finding_resolved',
      metadata: { finding_id: finding.id, from, to: 'resolved', intervention_id: interventionId },
      connection, throwOnError: true
    });
    resolved.push({ id: finding.id, elevator_label: finding.elevator_label, location_name: finding.location_name, created_by_user_id: finding.created_by_user_id });
  }
  return { resolved };
};

module.exports = {
  CATEGORIES, SEVERITIES, STATES, OPEN_STATES, SEVERITY_RANK, REPAIR_SEVERITY,
  hasFindingsTables, normalizeFinding, prepareRequestFindings, insertFindings, resolveElevatorId,
  DERIVED_SELECT, serializeFinding, nextState, notifyNewFindings, notifyFindingEvent, cleanText,
  getOpenByLocation, getOpenForElevator, prepareFindingUpdates, applyRmsFindingUpdates, applyInterventionResolutions, validateResolutionTargets,
  FindingUpdateError, getCompanyLanguage
};
