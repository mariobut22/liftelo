const db = require('../db');

// ---- sessions -------------------------------------------------------------------------------------------------------
// IMPORTANT: express-session runs with the default MemoryStore (see index.js), so rows in the `sessions` table are NOT the live
// sessions and deleting them cannot sign anybody out. Per-user sign-out therefore works with users.session_epoch:
// every session remembers the epoch it was created under (stamped at login / adopted on first request), and the auth
// middleware in index.js kills a session whose epoch differs from the user's current one. endUserSessions() bumps the epoch
// (and still clears matching rows of the `sessions` table in case a persistent store is ever plugged in).
const isMissingTable = (err) => err && (err.code === 'ER_NO_SUCH_TABLE' || err.errno === 1146);
const isMissingColumn = (err) => err && (err.code === 'ER_BAD_FIELD_ERROR' || err.errno === 1054);

let epochColumnMissing = false;

// Reads what the auth middleware needs in ONE query: is_active + session_epoch (falls back to is_active only when the migration
// 20261128_users_admin_columns.sql has not been applied yet, so nothing breaks before it runs).
const loadAuthState = async (userId) => {
  if (!epochColumnMissing) {
    try {
      const [[row]] = await db.query('SELECT is_active, session_epoch FROM users WHERE id = ? LIMIT 1', [userId]);
      return row ? { is_active: row.is_active, session_epoch: Number(row.session_epoch || 0) } : null;
    } catch (err) {
      if (!isMissingColumn(err)) throw err;
      epochColumnMissing = true;
    }
  }
  const [[row]] = await db.query('SELECT is_active FROM users WHERE id = ? LIMIT 1', [userId]);
  return row ? { is_active: row.is_active, session_epoch: 0 } : null;
};

const getSessionEpoch = async (userId) => {
  try {
    const state = await loadAuthState(userId);
    return state ? state.session_epoch : 0;
  } catch {
    return 0;
  }
};

// Signs the user out of every device. `conn` = optional transaction connection.
const endUserSessions = async (userId, conn = null) => {
  const id = Number(userId);
  if (!Number.isInteger(id) || id <= 0) return;
  const runner = conn || db;
  if (!epochColumnMissing) {
    try {
      await runner.query('UPDATE users SET session_epoch = session_epoch + 1 WHERE id = ? LIMIT 1', [id]);
    } catch (err) {
      if (!isMissingColumn(err)) throw err;
      epochColumnMissing = true;
    }
  }
  try {
    await runner.query('DELETE FROM sessions WHERE data LIKE ? OR data LIKE ?', [`%"user_id":${id},%`, `%"user_id":${id}}%`]);
  } catch (err) {
    if (!isMissingTable(err)) throw err;
  }
};

// ---- last seen ------------------------------------------------------------------------------------------------------
// At most ONE write per user per LAST_SEEN_INTERVAL_MS per process (in-memory gate), and the UPDATE itself is conditional
// so several processes/instances cannot write more often either. If the migration is not applied yet the column is
// missing: that is detected once and the feature switches itself off (never breaks a request).
const LAST_SEEN_INTERVAL_MS = 60 * 1000;
const lastWrite = new Map();
let columnMissing = false;

const touchLastSeen = (userId) => {
  const id = Number(userId);
  if (!Number.isInteger(id) || id <= 0 || columnMissing) return;
  const now = Date.now();
  const prev = lastWrite.get(id);
  if (prev && now - prev < LAST_SEEN_INTERVAL_MS) return;
  lastWrite.set(id, now);
  if (lastWrite.size > 20000) {
    for (const [key, ts] of lastWrite) {
      if (now - ts > LAST_SEEN_INTERVAL_MS) lastWrite.delete(key);
    }
  }
  // fire and forget: a failing write must never slow down or break the request
  db.query(
    `UPDATE users SET last_seen_at = NOW()
     WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < NOW() - INTERVAL ? SECOND)`,
    [id, Math.floor(LAST_SEEN_INTERVAL_MS / 1000)]
  ).catch((err) => {
    if (err && (err.code === 'ER_BAD_FIELD_ERROR' || err.errno === 1054)) {
      columnMissing = true;
      return;
    }
    console.error('last_seen update failed:', err?.message || err);
  });
};

// Is users.last_seen_at available? (cached; re-checked every minute while missing so a migration applied later is picked up)
let columnCheck = { ok: null, at: 0 };
const hasLastSeenColumn = async () => {
  const now = Date.now();
  if (columnCheck.ok === true) return true;
  if (columnCheck.ok === false && now - columnCheck.at < 60 * 1000) return false;
  const [[row]] = await db.query(
    `SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'last_seen_at'`
  );
  columnCheck = { ok: Number(row?.cnt) > 0, at: now };
  if (columnCheck.ok) columnMissing = false;
  return columnCheck.ok;
};

// "Online" = activity within this window (used by the API; the throttle is 60 s so 5 min is comfortably above it).
const ONLINE_WINDOW_MS = 5 * 60 * 1000;

module.exports = {
  endUserSessions,
  loadAuthState,
  getSessionEpoch,
  touchLastSeen,
  hasLastSeenColumn,
  LAST_SEEN_INTERVAL_MS,
  ONLINE_WINDOW_MS,
  // test hook
  _resetLastSeenThrottle: () => { lastWrite.clear(); columnMissing = false; columnCheck = { ok: null, at: 0 }; },
};
