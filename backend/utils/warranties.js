// Warranties ("jamstva"): one row = a warranty item on one elevator. Everything shown (end date, days left, state) is DERIVED from
// installed_on + duration_months and today's date; nothing but the facts is stored. "Removal" sets voided_at (never DELETE).
const db = require('../db');
const { normalizeLanguage } = require('./i18n/getResolvedLanguage');
const { translate } = require('./i18n/translate');
const { pushToUsers } = require('./push');

const EXPIRING_DAYS = 60; // state "expiring_soon" when <= 60 days are left
const REMINDER_DAYS = 30; // in-app reminder to admins when <= 30 days are left
const MIN_MONTHS = 1;
const MAX_MONTHS = 240;
const MAX_FUTURE_DAYS = 730; // a planned installation may be at most ~2 years ahead
const NOTIFICATION_TYPE = 'warranty_expiring';
const MAX_REMINDERS_PER_CALL = 25;

const pad = (n) => String(n).padStart(2, '0');
const toYmd = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const todayYmd = (now = new Date()) => `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

/** Real calendar date YYYY-MM-DD -> UTC Date, otherwise null (rejects 2026-02-30). */
const parseYmd = (value) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return toYmd(d) === value ? d : null;
};

const daysBetween = (fromYmd, toYmdValue) => Math.round((parseYmd(toYmdValue) - parseYmd(fromYmd)) / 86400000);

/** installed_on + N months, month-end safe (31 Jan + 1 month = 28/29 Feb) - same rule as SQL DATE_ADD(.., INTERVAL n MONTH). */
const addMonthsYmd = (ymd, months) => {
  const d = parseYmd(ymd);
  const total = d.getUTCFullYear() * 12 + d.getUTCMonth() + months;
  const year = Math.floor(total / 12);
  const month = total % 12;
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return toYmd(new Date(Date.UTC(year, month, Math.min(d.getUTCDate(), last))));
};

/** State from the end date and today: expired (end < today) | expiring_soon (<= 60 days left, incl. the end day itself) | active. */
const deriveState = (endYmd, today) => {
  const daysLeft = daysBetween(today, endYmd);
  if (daysLeft < 0) return { state: 'expired', days_left: daysLeft };
  return { state: daysLeft <= EXPIRING_DAYS ? 'expiring_soon' : 'active', days_left: daysLeft };
};

const rawText = (value) => String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim();

const err = (status, code, error) => ({ error: { status, code, error } });

const LIMITS = { title: 150, supplier: 150, document_ref: 100, notes: 2000 };

/**
 * Validates the writable fields. `partial` = PUT (only the given keys are checked/returned).
 * Returns { value } or { error: { status, code, error } }. Future installation dates are allowed (flagged by the API as
 * starts_in_future) up to ~2 years ahead.
 */
const normalizeWarranty = (body, { partial = false, today = todayYmd() } = {}) => {
  const b = body || {};
  const has = (k) => b[k] !== undefined;
  const value = {};

  if (!partial || has('title')) {
    const title = rawText(b.title);
    if (!title) return err(400, 'warranty_title_required', 'Title is required');
    if (title.length > LIMITS.title) return err(400, 'warranty_title_too_long', 'Title is too long');
    value.title = title;
  }
  for (const key of ['supplier', 'document_ref', 'notes']) {
    if (!partial || has(key)) {
      const text = rawText(b[key]);
      if (text.length > LIMITS[key]) return err(400, 'warranty_text_too_long', `${key} is too long`);
      value[key] = text || null;
    }
  }
  if (!partial || has('installed_on')) {
    const raw = String(b.installed_on ?? '').slice(0, 10);
    if (!parseYmd(raw) || raw < '1990-01-01') return err(400, 'warranty_invalid_installed_on', 'Invalid installation date');
    if (daysBetween(today, raw) > MAX_FUTURE_DAYS) return err(400, 'warranty_installed_on_too_far', 'Installation date is too far in the future');
    value.installed_on = raw;
  }
  if (!partial || has('duration_months')) {
    const n = typeof b.duration_months === 'number' ? b.duration_months : (/^\d{1,4}$/.test(String(b.duration_months ?? '').trim()) ? Number(b.duration_months) : NaN);
    if (!Number.isInteger(n) || n < MIN_MONTHS || n > MAX_MONTHS) return err(400, 'warranty_invalid_duration', 'Duration must be 1 to 240 months');
    value.duration_months = n;
  }
  return { value };
};

// Until the migration ran on an environment the table does not exist: the rest of the app must keep working there.
let tableCache = { present: false, checkedAt: 0 };
const hasWarrantiesTable = async () => {
  if (tableCache.present) return true;
  if (tableCache.checkedAt && Date.now() - tableCache.checkedAt < 60 * 1000) return false;
  const [rows] = await db.query(
    `SELECT COUNT(*) AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'warranties'`
  );
  tableCache = { present: Number(rows[0].c) === 1, checkedAt: Date.now() };
  return tableCache.present;
};

// SQL pieces (alias w). End date = installed_on + duration_months (MySQL clamps to the month end).
const END_SQL = 'DATE_ADD(w.installed_on, INTERVAL w.duration_months MONTH)';
const SELECT_SQL = `
  SELECT w.id, w.company_id, w.location_id, w.elevator_id, w.elevator_label AS elevator_label_snapshot, e.label AS elevator_label_live,
         w.title, w.supplier, w.document_ref, w.notes, w.duration_months, w.created_by, w.voided_by,
         DATE_FORMAT(w.installed_on, '%Y-%m-%d') AS installed_on,
         DATE_FORMAT(${END_SQL}, '%Y-%m-%d') AS end_date,
         w.created_at, w.voided_at, l.name AS location_name
  FROM warranties w
  LEFT JOIN locations l ON l.id = w.location_id AND l.company_id = w.company_id
  LEFT JOIN elevators e ON e.id = w.elevator_id AND e.company_id = w.company_id`;

const serialize = (row, today) => {
  const { state, days_left } = deriveState(row.end_date, today);
  return {
    id: row.id,
    location_id: row.location_id,
    location_name: row.location_name || null,
    elevator_id: row.elevator_id,
    elevator_label: row.elevator_label_live || row.elevator_label_snapshot || null,
    title: row.title,
    supplier: row.supplier,
    document_ref: row.document_ref,
    notes: row.notes,
    installed_on: row.installed_on,
    duration_months: Number(row.duration_months),
    end_date: row.end_date,
    days_left,
    state,
    starts_in_future: row.installed_on > today,
    created_by: row.created_by,
    created_at: row.created_at,
    voided_at: row.voided_at || null
  };
};

/**
 * Lazy, idempotent in-app reminder: every active admin gets ONE notification per warranty (and end date) when it is in force and
 * <= 30 days are left. The link (it carries the warranty id and the end date) is the idempotency key - an existing row with the
 * same user + type + link means "already sent"; changing the duration (new end date) sends a new reminder. A per-company MySQL named
 * lock serialises concurrent callers. Never sends e-mail (plain INSERT, not createNotification). Returns the number of
 * notifications created; never throws. Called from GET /api/warranties/summary.
 */
async function notifyAdminsExpiring(companyId, today = todayYmd()) {
  let conn;
  try {
    conn = await db.getConnection();
    const lockName = `warranty_reminder_${companyId}`;
    const [[lock]] = await conn.query('SELECT GET_LOCK(?, 5) AS got', [lockName]);
    if (!lock || Number(lock.got) !== 1) return 0;
    try {
      const [rows] = await conn.query(
        `${SELECT_SQL}
         WHERE w.company_id = ? AND w.voided_at IS NULL
           AND ${END_SQL} >= DATE(?) AND ${END_SQL} <= DATE_ADD(DATE(?), INTERVAL ${REMINDER_DAYS} DAY)
         ORDER BY ${END_SQL} ASC, w.id ASC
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
      const links = rows.map((w) => `/dashboard/locations/${w.location_id}?warranty=${w.id}&until=${w.end_date}#warranties`);
      const [existing] = await conn.query(
        `SELECT user_id, link FROM notifications WHERE type = ? AND link IN (${links.map(() => '?').join(',')})
           AND user_id IN (${admins.map(() => '?').join(',')})`,
        [NOTIFICATION_TYPE, ...links, ...admins.map((a) => a.id)]
      );
      const already = new Set(existing.map((r) => `${r.user_id}|${r.link}`));
      const values = [];
      for (let i = 0; i < rows.length && values.length < MAX_REMINDERS_PER_CALL; i += 1) {
        const w = rows[i];
        const { days_left: daysLeft } = deriveState(w.end_date, today);
        for (const a of admins) {
          if (already.has(`${a.id}|${links[i]}`)) continue;
          const lang = normalizeLanguage(a.language, normalizeLanguage(a.default_language));
          const [y, m, d] = w.end_date.split('-');
          const params = {
            title: w.title,
            elevator: w.elevator_label_live || w.elevator_label_snapshot || '-',
            location: w.location_name || '-',
            date: lang === 'hr' ? `${Number(d)}.${Number(m)}.${y}.` : w.end_date,
            days: daysLeft
          };
          values.push([a.id, NOTIFICATION_TYPE, translate('notifications:warrantyExpiring.title', lang, params),
            translate('notifications:warrantyExpiring.message', lang, params), links[i]]);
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
    console.error('Warranty reminder failed:', e.message);
    return 0;
  } finally {
    if (conn) conn.release();
  }
}

module.exports = {
  EXPIRING_DAYS, REMINDER_DAYS, MIN_MONTHS, MAX_MONTHS, NOTIFICATION_TYPE,
  todayYmd, parseYmd, daysBetween, addMonthsYmd, deriveState, normalizeWarranty,
  hasWarrantiesTable, END_SQL, SELECT_SQL, serialize, notifyAdminsExpiring
};
