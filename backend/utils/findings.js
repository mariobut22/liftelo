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

const FINDING_UPDATE_ACTIONS = ['still_present', 'fixed'];
const MAX_FINDING_UPDATES = 50;

/** Validates the `finding_updates` field of an intervention request: [{ finding_id, action: 'still_present' | 'fixed' }]. */
const prepareFindingUpdates = (raw) => {
  if (raw === undefined || raw === null || raw === '') return { updates: [] };
  if (!Array.isArray(raw) || raw.length > MAX_FINDING_UPDATES) {
    return { error: { status: 400, code: 'invalid_request', error: 'finding_updates must be an array' } };
  }
  const seen = new Set();
  const updates = [];
  for (const entry of raw) {
    const id = Number.parseInt(entry?.finding_id, 10);
    if (!Number.isInteger(id) || id <= 0 || !FINDING_UPDATE_ACTIONS.includes(entry?.action) || seen.has(id)) {
      return { error: { status: 400, code: 'invalid_request', error: 'Invalid finding update' } };
    }
    seen.add(id);
    // 'still_present' is the default and changes nothing (no event, no new finding)
    if (entry.action === 'fixed') updates.push({ finding_id: id, action: 'fixed' });
  }
  return { updates };
};

class FindingUpdateError extends Error {}

/**
 * Applies "fixed" reports from an intervention inside the caller's transaction (INSERT-only events).
 * admin -> a 'resolved' event (state resolved, intervention_id linked); technician -> a 'comment' event (no state change)
 * and the admins are notified to confirm. Findings already resolved are skipped; unknown / other company / other
 * location -> FindingUpdateError (caller rolls back, 404 finding_not_found).
 */
const applyFindingFixedReports = async (connection, { companyId, userId, role, locationId, interventionId = null, rmsVisitId = null, updates, noteLanguage }) => {
  // from an RMS visit: no intervention link (finding_events has no RMS column); the visit number is in the note + audit log
  const fromRms = !interventionId && Boolean(rmsVisitId);
  const sourceNumber = fromRms ? rmsVisitId : interventionId;
  const resolved = [];
  const reported = [];
  for (const update of updates) {
    const [[finding]] = await connection.query(
      'SELECT id, location_id, location_name, elevator_label, created_by_user_id FROM findings WHERE id = ? AND company_id = ? LIMIT 1 FOR UPDATE',
      [update.finding_id, companyId]
    );
    if (!finding || Number(finding.location_id) !== Number(locationId)) throw new FindingUpdateError('finding_not_found');
    const [[current]] = await connection.query(
      `SELECT state FROM finding_events WHERE finding_id = ? AND company_id = ? AND state IS NOT NULL
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [finding.id, companyId]
    );
    if ((current?.state || 'open') === 'resolved') continue;
    const info = { id: finding.id, elevator_label: finding.elevator_label, location_name: finding.location_name, created_by_user_id: finding.created_by_user_id };
    if (role === 'admin') {
      await connection.query(
        `INSERT INTO finding_events (finding_id, company_id, event_type, state, note, user_id, intervention_id)
         VALUES (?, ?, 'resolved', 'resolved', ?, ?, ?)`,
        [finding.id, companyId, translate(fromRms ? 'notifications:findingResolvedInRms.note' : 'notifications:findingResolvedInIntervention.note', noteLanguage, { intervention: sourceNumber, visit: sourceNumber }), userId, interventionId]
      );
      await logAudit({
        userId, companyId, action: 'finding_resolved',
        metadata: { finding_id: finding.id, from: current?.state || 'open', to: 'resolved', ...(fromRms ? { rms_visit_id: rmsVisitId } : { intervention_id: interventionId }) },
        connection, throwOnError: true
      });
      resolved.push(info);
    } else {
      await connection.query(
        `INSERT INTO finding_events (finding_id, company_id, event_type, state, note, user_id, intervention_id)
         VALUES (?, ?, 'comment', NULL, ?, ?, ?)`,
        [finding.id, companyId, translate(fromRms ? 'notifications:findingReportedFixedNoteRms.note' : 'notifications:findingReportedFixedNote.note', noteLanguage, { intervention: sourceNumber, visit: sourceNumber }), userId, interventionId]
      );
      reported.push(info);
    }
  }
  return { resolved, reported };
};

/** Technician said "fixed": all admins (not the actor) get an in-app notice to confirm and resolve. */
const notifyFindingReportedFixed = async ({ companyId, actorUserId, findings, interventionId = null, rmsVisitId = null }) => {
  if (!findings.length) return;
  const admins = (await getMemberIds(companyId, ['admin'])).filter((u) => u.id !== actorUserId);
  await insertNotifications(companyId, findings.map((f) => ({
    recipients: admins,
    titleKey: 'notifications:findingReportedFixed.title',
    messageKey: !interventionId && rmsVisitId ? 'notifications:findingReportedFixedRms.message' : 'notifications:findingReportedFixed.message',
    params: { elevator: f.elevator_label, location: f.location_name || '', intervention: interventionId, visit: rmsVisitId },
    link: `/dashboard/findings?id=${f.id}`
  })));
};

module.exports = {
  CATEGORIES, SEVERITIES, STATES, OPEN_STATES, SEVERITY_RANK, REPAIR_SEVERITY,
  hasFindingsTables, normalizeFinding, prepareRequestFindings, insertFindings, resolveElevatorId,
  DERIVED_SELECT, serializeFinding, nextState, notifyNewFindings, notifyFindingEvent, cleanText,
  getOpenByLocation, getOpenForElevator, prepareFindingUpdates, applyFindingFixedReports, notifyFindingReportedFixed,
  FindingUpdateError, getCompanyLanguage
};
