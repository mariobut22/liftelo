// Elevator records ("zapisi dizala", part of the service logbook): annual / extraordinary inspections, fire extinguishers, replaced parts
// and other dated records of ONE elevator. Everything shown (state, days left, superseded) is DERIVED from valid_until and today's date;
// valid_until itself is computed on write (annual inspection = performed_on + 12 months). "Removal" sets voided_at (never DELETE).
const db = require('../db');
const { normalizeLanguage } = require('./i18n/getResolvedLanguage');
const { translate } = require('./i18n/translate');
const { pushToUsers } = require('./push');
const { todayYmd, parseYmd, daysBetween, addMonthsYmd, deriveState, EXPIRING_DAYS, REMINDER_DAYS } = require('./warranties');

const TYPES = ['annual_inspection', 'extraordinary_inspection', 'fire_extinguisher', 'replaced_part', 'other'];
const INSPECTION_TYPES = ['annual_inspection', 'extraordinary_inspection'];
const RESULTS = ['passed', 'passed_with_remarks', 'failed'];
// Technicians may only log replaced parts (from the field); everything else is admin only.
const TECHNICIAN_TYPES = ['replaced_part'];
const ANNUAL_MONTHS = 12;
const NOTIFICATION_TYPE = 'elevator_record_expiring';
const MAX_REMINDERS_PER_CALL = 25;
const MAX_FUTURE_PERFORMED_DAYS = 1; // "performed on" may be today (+1 day of clock/time zone slack) but not in the future
const MAX_VALID_UNTIL = '2100-12-31';
const MIN_DATE = '1990-01-01';

const rawText = (value) => String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim();
const err = (status, code, error) => ({ error: { status, code, error } });
const LIMITS = { title: 150, identifier: 100, performed_by: 150, document_ref: 100, notes: 2000 };
const TITLE_REQUIRED = ['fire_extinguisher', 'replaced_part', 'other'];

/**
 * Validates the body of POST /api/elevator-records (records are INSERT-only, there is no update). Returns { value } or { error }.
 * Type rules: annual_inspection -> valid_until = performed_on + 12 months (a client value is ignored); extraordinary_inspection ->
 * optional valid_until; fire_extinguisher -> title, performed_on and valid_until required; replaced_part -> title required, no expiry;
 * other -> title required, optional valid_until. `result` only for inspections.
 */
const normalizeRecord = (body, { today = todayYmd() } = {}) => {
  const b = body || {};
  const type = String(b.record_type ?? '');
  if (!TYPES.includes(type)) return err(400, 'record_invalid_type', 'Invalid record type');
  const value = { record_type: type };

  const title = rawText(b.title);
  if (TITLE_REQUIRED.includes(type) && !title) return err(400, 'record_title_required', 'Title is required');
  if (title.length > LIMITS.title) return err(400, 'record_title_too_long', 'Title is too long');
  value.title = title || null;

  for (const key of ['identifier', 'performed_by', 'document_ref', 'notes']) {
    const text = rawText(b[key]);
    if (text.length > LIMITS[key]) return err(400, 'record_text_too_long', `${key} is too long`);
    value[key] = text || null;
  }
  if (type === 'annual_inspection' || type === 'extraordinary_inspection') value.identifier = null;

  const performed = String(b.performed_on ?? '').slice(0, 10);
  if (!parseYmd(performed) || performed < MIN_DATE) return err(400, 'record_invalid_performed_on', 'Invalid date');
  if (daysBetween(today, performed) > MAX_FUTURE_PERFORMED_DAYS) return err(400, 'record_performed_on_future', 'The date cannot be in the future');
  value.performed_on = performed;

  if (type === 'annual_inspection') {
    value.valid_until = addMonthsYmd(performed, ANNUAL_MONTHS);
  } else if (type === 'replaced_part') {
    value.valid_until = null;
  } else {
    const rawUntil = b.valid_until === undefined || b.valid_until === null ? '' : String(b.valid_until).slice(0, 10);
    if (!rawUntil) {
      if (type === 'fire_extinguisher') return err(400, 'record_valid_until_required', 'Valid until is required');
      value.valid_until = null;
    } else {
      if (!parseYmd(rawUntil) || rawUntil > MAX_VALID_UNTIL) return err(400, 'record_invalid_valid_until', 'Invalid expiry date');
      if (rawUntil < performed) return err(400, 'record_valid_until_before_performed', 'The expiry date cannot be before the date performed');
      value.valid_until = rawUntil;
    }
  }

  if (INSPECTION_TYPES.includes(type)) {
    const result = b.result === undefined || b.result === null || b.result === '' ? null : String(b.result);
    if (result !== null && !RESULTS.includes(result)) return err(400, 'record_invalid_result', 'Invalid inspection result');
    value.result = result;
  } else {
    value.result = null;
  }
  return { value };
};

let tableCache = { present: false, checkedAt: 0 };
const hasElevatorRecordsTable = async () => {
  if (tableCache.present) return true;
  if (tableCache.checkedAt && Date.now() - tableCache.checkedAt < 60 * 1000) return false;
  const [rows] = await db.query(
    `SELECT COUNT(*) AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'elevator_records'`
  );
  tableCache = { present: Number(rows[0].c) === 1, checkedAt: Date.now() };
  return tableCache.present;
};

// A dated record is SUPERSEDED when a newer, not removed record of the same kind (type + title + identifier) of the same elevator exists
// (a renewed fire extinguisher / the next annual inspection). Superseded records stay as history but never count for deadlines,
// reminders, the calendar or the status banner. Replaced parts have no expiry, so they are never superseded.
const supersededSql = (alias = 'r') => `EXISTS (
  SELECT 1 FROM elevator_records s
  WHERE s.company_id = ${alias}.company_id AND s.elevator_id = ${alias}.elevator_id AND s.record_type = ${alias}.record_type
    AND s.voided_at IS NULL AND s.valid_until IS NOT NULL AND ${alias}.valid_until IS NOT NULL
    AND s.title <=> ${alias}.title AND COALESCE(s.identifier, '') = COALESCE(${alias}.identifier, '')
    AND (s.performed_on > ${alias}.performed_on OR (s.performed_on = ${alias}.performed_on AND s.id > ${alias}.id)))`;

const SELECT_SQL = `
  SELECT r.id, r.company_id, r.location_id, r.elevator_id, r.elevator_label AS elevator_label_snapshot, e.label AS elevator_label_live,
         r.record_type, r.title, r.identifier, r.notes, r.performed_by, r.document_ref, r.result, r.intervention_id, r.finding_id,
         r.created_by, r.voided_by, r.created_at, r.voided_at,
         DATE_FORMAT(r.performed_on, '%Y-%m-%d') AS performed_on,
         DATE_FORMAT(r.valid_until, '%Y-%m-%d') AS valid_until,
         ${supersededSql('r')} AS superseded,
         l.name AS location_name, COALESCE(u.full_name, u.username) AS created_by_name
  FROM elevator_records r
  LEFT JOIN locations l ON l.id = r.location_id AND l.company_id = r.company_id
  LEFT JOIN elevators e ON e.id = r.elevator_id AND e.company_id = r.company_id
  LEFT JOIN users u ON u.id = r.created_by`;

/** valid | expiring | expired | no_expiry (+ days_left) from valid_until and today. */
const deriveRecordState = (validUntil, today) => {
  if (!validUntil) return { state: 'no_expiry', days_left: null };
  const { state, days_left } = deriveState(validUntil, today);
  return { state: state === 'active' ? 'valid' : state === 'expiring_soon' ? 'expiring' : 'expired', days_left };
};

const serialize = (row, today) => {
  const { state, days_left } = deriveRecordState(row.valid_until, today);
  return {
    id: row.id,
    location_id: row.location_id,
    location_name: row.location_name || null,
    elevator_id: row.elevator_id,
    elevator_label: row.elevator_label_live || row.elevator_label_snapshot || null,
    record_type: row.record_type,
    title: row.title,
    identifier: row.identifier,
    notes: row.notes,
    performed_on: row.performed_on,
    valid_until: row.valid_until,
    performed_by: row.performed_by,
    document_ref: row.document_ref,
    result: row.result,
    intervention_id: row.intervention_id,
    finding_id: row.finding_id,
    state,
    days_left,
    superseded: Boolean(row.superseded),
    created_by: row.created_by,
    created_by_name: row.created_by_name || null,
    created_at: row.created_at,
    voided_at: row.voided_at || null
  };
};

/** Display name of a record in the language: its title, else the translated type name; fire extinguishers/parts append the identifier. */
const recordDisplayName = (record, language) => {
  const base = record.title || translate(`elevator-logbook-pdf:types.${record.record_type}`, language);
  return record.identifier ? `${base} (${record.identifier})` : base;
};

/**
 * Lazy, idempotent in-app reminder: every active admin gets ONE notification per record AND expiry date when an ACTIVE (not removed,
 * not superseded) record expires within <= 30 days (and has not expired yet). The link carrying the record id and the expiry date is
 * the idempotency key per user (a renewed record is a new record = new reminder); a per-company MySQL named lock serialises
 * concurrent callers. Never e-mail (plain INSERT). Returns the number created; never throws. Called from GET /api/elevator-records/summary.
 */
async function notifyAdminsExpiring(companyId, today = todayYmd()) {
  let conn;
  try {
    conn = await db.getConnection();
    const lockName = `elevator_record_reminder_${companyId}`;
    const [[lock]] = await conn.query('SELECT GET_LOCK(?, 5) AS got', [lockName]);
    if (!lock || Number(lock.got) !== 1) return 0;
    try {
      const [rows] = await conn.query(
        `${SELECT_SQL}
         WHERE r.company_id = ? AND r.voided_at IS NULL AND r.valid_until IS NOT NULL
           AND r.valid_until >= DATE(?) AND r.valid_until <= DATE_ADD(DATE(?), INTERVAL ${REMINDER_DAYS} DAY)
           AND NOT ${supersededSql('r')}
         ORDER BY r.valid_until ASC, r.id ASC
         LIMIT 200`,
        [companyId, today, today]
      );
      if (!rows.length) return 0;
      const [admins] = await conn.query(
        `SELECT u.id, u.language, c.default_language
         FROM user_companies uc
         INNER JOIN users u ON u.id = uc.user_id
         INNER JOIN companies c ON c.id = uc.company_id
         WHERE uc.company_id = ? AND uc.role = 'admin' AND u.is_active = 1 AND u.disabled_at IS NULL`,
        [companyId]
      );
      if (!admins.length) return 0;
      const links = rows.map((r) => `/dashboard/elevators/${r.elevator_id}/logbook?record=${r.id}&until=${r.valid_until}`);
      const [existing] = await conn.query(
        `SELECT user_id, link FROM notifications WHERE type = ? AND link IN (${links.map(() => '?').join(',')})
           AND user_id IN (${admins.map(() => '?').join(',')})`,
        [NOTIFICATION_TYPE, ...links, ...admins.map((a) => a.id)]
      );
      const already = new Set(existing.map((r) => `${r.user_id}|${r.link}`));
      const values = [];
      for (let i = 0; i < rows.length && values.length < MAX_REMINDERS_PER_CALL; i += 1) {
        const r = rows[i];
        const { days_left: daysLeft } = deriveRecordState(r.valid_until, today);
        for (const a of admins) {
          if (already.has(`${a.id}|${links[i]}`)) continue;
          const lang = normalizeLanguage(a.language, normalizeLanguage(a.default_language));
          const [y, m, d] = r.valid_until.split('-');
          const params = {
            title: recordDisplayName(r, lang),
            elevator: r.elevator_label_live || r.elevator_label_snapshot || '-',
            location: r.location_name || '-',
            date: lang === 'hr' ? `${Number(d)}.${Number(m)}.${y}.` : r.valid_until,
            days: daysLeft
          };
          values.push([a.id, NOTIFICATION_TYPE, translate('notifications:elevatorRecordExpiring.title', lang, params),
            translate('notifications:elevatorRecordExpiring.message', lang, params), links[i]]);
        }
      }
      if (!values.length) return 0;
      await conn.query('INSERT INTO notifications (user_id, type, title, message, link) VALUES ?', [values]);
      for (const [userId, type, title, message, link] of values) void pushToUsers([userId], { title, body: message, link, tag: type });
      return values.length;
    } finally {
      await conn.query('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => {});
    }
  } catch (e) {
    console.error('Elevator record reminder failed:', e.message);
    return 0;
  } finally {
    if (conn) conn.release();
  }
}

// test hook: forget the cached "table exists" answer (backend/scripts/elevator-logbook-test.js)
const resetTableCache = () => { tableCache = { present: false, checkedAt: 0 }; };

module.exports = {
  resetTableCache, TYPES, INSPECTION_TYPES, RESULTS, TECHNICIAN_TYPES, EXPIRING_DAYS, REMINDER_DAYS, NOTIFICATION_TYPE,
  normalizeRecord, hasElevatorRecordsTable, supersededSql, SELECT_SQL, deriveRecordState, serialize, recordDisplayName, notifyAdminsExpiring
};
