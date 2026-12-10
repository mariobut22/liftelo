// RMS deadlines: the monthly RMS of every location is due by the end of the calendar month.
// Everything here is DERIVED from rms_visits (effective date = COALESCE(rms_month, DATE(visit_date))); nothing is stored
// except the in-app reminder notification (table notifications, type 'rms_deadline', never an e-mail).
const db = require('../db');
const { isRmsExpected } = require('./rms-expectations');
const { effectiveDateSql } = require('./rmsOverviewSync');
const { normalizeLanguage } = require('./i18n/getResolvedLanguage');
const { translate } = require('./i18n/translate');
const { pushToUsers } = require('./push');
const { hasLocationAssignmentsTable, loadActiveAssignments } = require('./locationAssignments');

// Admins get the reminder when this many days (or fewer) are left in the month and locations are still missing.
const NOTIFY_DAYS_LEFT = 5;
const WARNING_DAYS_LEFT = 7;
const CRITICAL_DAYS_LEFT = 2; // last 3 days of the month: days_left 2, 1, 0
const NOTIFICATION_TYPE = 'rms_deadline';
const ASSIGNED_NOTIFICATION_TYPE = 'rms_deadline_assigned';

const pad = (n) => String(n).padStart(2, '0');
const ymd = (year, month, day = 1) => `${year}-${pad(month)}-${pad(day)}`;

/**
 * Deadline state of one company for the month of `today` (a Date, server time).
 * days_left = days_in_month - day_of_month (0 on the last day).
 * missing = expected this month, no RMS with an effective date in this month.
 * overdue = expected LAST month, no RMS in last month and none yet this month (a visit this month counts as made up),
 *   only for locations that already had an RMS before this month (a location added/started this month is not "overdue")
 *   and only if the company existed before this month began.
 * urgency: 'done' (nothing missing/overdue) | 'critical' (overdue or <= 3 days left) | 'warning' (<= 7 days left) | 'normal'.
 * Location assignments (optional, utils/locationAssignments.js): every missing/overdue row gets `assignee` ({id, name} | null)
 * and `assigned_to_me`; `mine` = the caller's own part ({assigned_count, expected, done, missing_*, overdue_*}). Viewers get no
 * assignee info; without the table `assignments_available` is false and `mine` is null. The totals above stay company-wide.
 */
async function computeDeadlines(companyId, today = new Date(), { userId = null, role = null } = {}) {
  const year = today.getFullYear();
  const month = today.getMonth() + 1;
  const daysInMonth = new Date(year, month, 0).getDate();
  const daysLeft = daysInMonth - today.getDate();
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  const curStart = ymd(year, month);
  const nextStart = month === 12 ? ymd(year + 1, 1) : ymd(year, month + 1);
  const prevStart = ymd(prevYear, prevMonth);

  const eff = effectiveDateSql('v');
  const [rows] = await db.query(
    `SELECT l.id, l.name, l.rms_frequency,
            MAX(CASE WHEN ${eff} >= ? AND ${eff} < ? THEN 1 ELSE 0 END) AS has_current,
            MAX(CASE WHEN ${eff} >= ? AND ${eff} < ? THEN 1 ELSE 0 END) AS has_previous,
            MAX(CASE WHEN ${eff} < ? THEN 1 ELSE 0 END) AS has_earlier
     FROM locations l
     LEFT JOIN rms_visits v ON v.location_id = l.id AND v.company_id = l.company_id
     WHERE l.company_id = ?
     GROUP BY l.id, l.name, l.rms_frequency
     ORDER BY l.name ASC, l.id ASC`,
    [curStart, nextStart, prevStart, curStart, curStart, companyId]
  );

  const [[company]] = await db.query('SELECT created_at FROM companies WHERE id = ? LIMIT 1', [companyId]);
  const companyExistedBefore = !company?.created_at || new Date(company.created_at) < new Date(year, month - 1, 1);

  let expected = 0;
  let done = 0;
  const missing = [];
  const overdue = [];
  rows.forEach((row) => {
    if (isRmsExpected(row, year, month)) {
      expected += 1;
      if (row.has_current) done += 1;
      else missing.push({ id: row.id, name: row.name });
    }
    if (companyExistedBefore && isRmsExpected(row, prevYear, prevMonth)
      && !row.has_previous && !row.has_current && row.has_earlier) {
      overdue.push({ id: row.id, name: row.name, year: prevYear, month: prevMonth });
    }
  });

  let urgency = 'normal';
  if (!missing.length && !overdue.length) urgency = 'done';
  else if (overdue.length || daysLeft <= CRITICAL_DAYS_LEFT) urgency = 'critical';
  else if (daysLeft <= WARNING_DAYS_LEFT) urgency = 'warning';

  // Assignments: annotate rows and build the caller's own part ("my RMS"). Never fails the deadlines.
  let assignmentsAvailable = false;
  let mine = null;
  if (role !== 'viewer') {
    try {
      if (await hasLocationAssignmentsTable()) {
        assignmentsAvailable = true;
        const map = await loadActiveAssignments(companyId);
        const annotate = (row) => {
          const a = map.get(row.id);
          row.assignee = a && a.active ? { id: a.user_id, name: a.user_name } : null;
          row.assigned_to_me = Boolean(userId) && Boolean(row.assignee) && Number(row.assignee.id) === Number(userId);
        };
        missing.forEach(annotate);
        overdue.forEach(annotate);
        const myIds = new Set([...map.values()].filter((a) => a.active && Number(a.user_id) === Number(userId)).map((a) => a.location_id));
        const myExpected = rows.filter((r) => myIds.has(r.id) && isRmsExpected(r, year, month));
        mine = {
          assigned_count: rows.filter((r) => myIds.has(r.id)).length,
          expected: myExpected.length,
          done: myExpected.filter((r) => r.has_current).length,
          missing_count: missing.filter((r) => r.assigned_to_me).length,
          overdue_count: overdue.filter((r) => r.assigned_to_me).length,
          missing_locations: missing.filter((r) => r.assigned_to_me),
          overdue_locations: overdue.filter((r) => r.assigned_to_me)
        };
      }
    } catch (err) {
      console.error('RMS deadlines: assignments skipped:', err.message);
      assignmentsAvailable = false;
      mine = null;
    }
  }

  return {
    assignments_available: assignmentsAvailable,
    mine,
    year,
    month,
    days_in_month: daysInMonth,
    days_left: daysLeft,
    urgency,
    expected,
    done,
    missing_count: missing.length,
    overdue_count: overdue.length,
    missing_locations: missing,
    overdue_locations: overdue
  };
}

/**
 * Lazy, idempotent in-app reminder for the company admins: when <= NOTIFY_DAYS_LEFT days remain and locations are still
 * missing, every active admin gets ONE notification per month (type 'rms_deadline'; the link carries the month and is the
 * idempotency key: an existing row with the same user + type + link means "already sent"). A per-company MySQL named lock
 * serialises concurrent callers so two simultaneous requests cannot both insert. Never sends e-mail (plain INSERT, not
 * createNotification). Returns the number of notifications created. Called from GET /api/rms/deadlines; never throws.
 */
async function notifyAdminsIfDue(companyId, deadlines) {
  if (deadlines.days_left > NOTIFY_DAYS_LEFT || deadlines.missing_count === 0) return 0;
  const link = `/dashboard/rms-overview?deadline=${deadlines.year}-${pad(deadlines.month)}`;
  let conn;
  try {
    conn = await db.getConnection();
    const lockName = `rms_deadline_${companyId}`;
    const [[lock]] = await conn.query('SELECT GET_LOCK(?, 5) AS got', [lockName]);
    if (!lock || Number(lock.got) !== 1) return 0;
    try {
      const [admins] = await conn.query(
        `SELECT u.id, u.language, c.default_language
         FROM user_companies uc
         INNER JOIN users u ON u.id = uc.user_id
         INNER JOIN companies c ON c.id = uc.company_id
         WHERE uc.company_id = ? AND uc.role = 'admin' AND u.is_active = 1 AND u.disabled_at IS NULL`,
        [companyId]
      );
      if (!admins.length) return 0;
      const [existing] = await conn.query(
        `SELECT user_id FROM notifications WHERE type = ? AND link = ? AND user_id IN (${admins.map(() => '?').join(',')})`,
        [NOTIFICATION_TYPE, link, ...admins.map((a) => a.id)]
      );
      const already = new Set(existing.map((r) => r.user_id));
      const params = { days: deadlines.days_left, count: deadlines.missing_count };
      const values = admins.filter((a) => !already.has(a.id)).map((a) => {
        const lang = normalizeLanguage(a.language, normalizeLanguage(a.default_language));
        return [a.id, NOTIFICATION_TYPE, translate('notifications:rmsDeadline.title', lang, params),
          translate('notifications:rmsDeadline.message', lang, params), link];
      });
      if (!values.length) return 0;
      await conn.query('INSERT INTO notifications (user_id, type, title, message, link) VALUES ?', [values]);
      // Web Push for the same reminders (fire-and-forget, never rejects)
      for (const [userId, type, title, message, notificationLink] of values) void pushToUsers([userId], { title, body: message, link: notificationLink, tag: type });
      return values.length;
    } finally {
      await conn.query('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => {});
    }
  } catch (err) {
    console.error('RMS deadline notification failed:', err.message);
    return 0;
  } finally {
    if (conn) conn.release();
  }
}

/**
 * Lazy, idempotent in-app reminder for the ASSIGNED technician/admin of a location (type 'rms_deadline_assigned', never e-mail):
 * a person with at least one of THEIR locations overdue, or missing with <= NOTIFY_DAYS_LEFT days left in the month, gets ONE
 * notification per month (link `/dashboard/rms-overview?deadline=YYYY-MM&mine=1` = idempotency key, same user + type + link = already
 * sent; a location assigned later in the same month does not trigger a second one). Only active assignees; per-company named lock.
 * Returns the number created; never throws. Called from GET /api/rms/deadlines after notifyAdminsIfDue.
 */
async function notifyAssigneesIfDue(companyId, deadlines) {
  const nearEnd = deadlines.days_left <= NOTIFY_DAYS_LEFT;
  if ((!nearEnd || deadlines.missing_count === 0) && deadlines.overdue_count === 0) return 0;
  let conn;
  try {
    if (!(await hasLocationAssignmentsTable())) return 0;
    const link = `/dashboard/rms-overview?deadline=${deadlines.year}-${pad(deadlines.month)}&mine=1`;
    const map = await loadActiveAssignments(companyId);
    const dueByUser = new Map();
    const addDue = (locationId) => {
      const a = map.get(locationId);
      if (!a || !a.active) return;
      if (!dueByUser.has(a.user_id)) dueByUser.set(a.user_id, new Set());
      dueByUser.get(a.user_id).add(locationId);
    };
    if (nearEnd) deadlines.missing_locations.forEach((l) => addDue(l.id));
    deadlines.overdue_locations.forEach((l) => addDue(l.id));
    if (!dueByUser.size) return 0;

    conn = await db.getConnection();
    const lockName = `rms_deadline_assigned_${companyId}`;
    const [[lock]] = await conn.query('SELECT GET_LOCK(?, 5) AS got', [lockName]);
    if (!lock || Number(lock.got) !== 1) return 0;
    try {
      const userIds = [...dueByUser.keys()];
      const [users] = await conn.query(
        `SELECT u.id, u.language, c.default_language
         FROM user_companies uc
         INNER JOIN users u ON u.id = uc.user_id
         INNER JOIN companies c ON c.id = uc.company_id
         WHERE uc.company_id = ? AND uc.role IN ('admin', 'technician') AND u.is_active = 1 AND u.disabled_at IS NULL
           AND u.id IN (${userIds.map(() => '?').join(',')})`,
        [companyId, ...userIds]
      );
      if (!users.length) return 0;
      const [existing] = await conn.query(
        `SELECT user_id FROM notifications WHERE type = ? AND link = ? AND user_id IN (${users.map(() => '?').join(',')})`,
        [ASSIGNED_NOTIFICATION_TYPE, link, ...users.map((u) => u.id)]
      );
      const already = new Set(existing.map((r) => r.user_id));
      const values = users.filter((u) => !already.has(u.id)).map((u) => {
        const lang = normalizeLanguage(u.language, normalizeLanguage(u.default_language));
        const params = { days: deadlines.days_left, count: dueByUser.get(u.id).size };
        return [u.id, ASSIGNED_NOTIFICATION_TYPE, translate('notifications:rmsDeadlineAssigned.title', lang, params),
          translate('notifications:rmsDeadlineAssigned.message', lang, params), link];
      });
      if (!values.length) return 0;
      await conn.query('INSERT INTO notifications (user_id, type, title, message, link) VALUES ?', [values]);
      for (const [userId, type, title, message, notificationLink] of values) void pushToUsers([userId], { title, body: message, link: notificationLink, tag: type });
      return values.length;
    } finally {
      await conn.query('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => {});
    }
  } catch (err) {
    console.error('RMS assigned deadline notification failed:', err.message);
    return 0;
  } finally {
    if (conn) conn.release();
  }
}

module.exports = { computeDeadlines, notifyAdminsIfDue, notifyAssigneesIfDue, NOTIFY_DAYS_LEFT };
