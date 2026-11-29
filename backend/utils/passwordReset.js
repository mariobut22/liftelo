const crypto = require('crypto');
const db = require('../db');
const { endUserSessions } = require('./userSessions');

// Password reset tokens (table password_resets). The raw token is only ever shown once (e-mail / link for the admin); the
// table stores `sha256:<hex of sha256(token)>`, so a database read does not give a usable reset link.
// Single use + short expiry: `used` flips atomically (UPDATE ... WHERE used = 0 AND expires_at > NOW()).
const RESET_TTL_MINUTES = 60;
const TOKEN_PREFIX = 'sha256:';

const hashToken = (token) => `${TOKEN_PREFIX}${crypto.createHash('sha256').update(String(token)).digest('hex')}`;

// Creates a fresh token for `userId`; every earlier unused token of that user is invalidated (one live link at a time).
const createResetToken = async (userId, { ttlMinutes = RESET_TTL_MINUTES } = {}) => {
  const token = crypto.randomBytes(32).toString('hex');
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query('UPDATE password_resets SET used = 1 WHERE user_id = ? AND used = 0', [userId]);
    await conn.query(
      `INSERT INTO password_resets (user_id, token, expires_at, used)
       VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? MINUTE), 0)`,
      [userId, hashToken(token), ttlMinutes]
    );
    const [[row]] = await conn.query(
      'SELECT expires_at FROM password_resets WHERE user_id = ? AND token = ? LIMIT 1',
      [userId, hashToken(token)]
    );
    await conn.commit();
    return { token, expiresAt: row?.expires_at ? new Date(row.expires_at) : new Date(Date.now() + ttlMinutes * 60 * 1000) };
  } catch (err) {
    try { await conn.rollback(); } catch { /* ignore */ }
    throw err;
  } finally {
    conn.release();
  }
};

// Uses the token once and sets the new password (bcrypt hash in `passwordHash`), then signs the account out everywhere.
// Returns the user id, or null when the token is unknown / used / expired / the account is disabled.
const consumeResetToken = async (token, passwordHash) => {
  if (typeof token !== 'string' || token.length < 16 || token.length > 200) return null;
  const hashed = hashToken(token);
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [claim] = await conn.query(
      `UPDATE password_resets pr
       INNER JOIN users u ON u.id = pr.user_id
       SET pr.used = 1
       WHERE pr.token = ? AND pr.used = 0 AND pr.expires_at > NOW()
         AND u.is_active = 1 AND u.disabled_at IS NULL`,
      [hashed]
    );
    if (claim.affectedRows !== 1) {
      await conn.rollback();
      return null;
    }
    const [[row]] = await conn.query('SELECT user_id FROM password_resets WHERE token = ? LIMIT 1', [hashed]);
    const userId = row.user_id;
    await conn.query('UPDATE users SET password_hash = ? WHERE id = ? LIMIT 1', [passwordHash, userId]);
    await endUserSessions(userId, conn);
    await conn.commit();
    return userId;
  } catch (err) {
    try { await conn.rollback(); } catch { /* ignore */ }
    throw err;
  } finally {
    conn.release();
  }
};

module.exports = { RESET_TTL_MINUTES, hashToken, createResetToken, consumeResetToken };
