const crypto = require('crypto');
const db = require('../db');
const { enqueueEmail } = require('./email-outbox');
const { getEmailTranslations } = require('./emailService');
const { buildEmailTemplate } = require('./emailTemplates/baseTemplate');

// Optional e-mail verification for self-service signups. Switch: env REQUIRE_EMAIL_VERIFICATION (only `true` / `1` turns it ON;
// default OFF so nothing changes when SMTP is not configured). The token is random, single use, expires after 24 h and only its
// sha256 hash is stored (table email_verifications, migration 20261129_email_verification.sql).
const TOKEN_TTL_HOURS = 24;

const isVerificationRequired = () => ['true', '1'].includes(String(process.env.REQUIRE_EMAIL_VERIFICATION || '').trim().toLowerCase());

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

let schemaOk = false;
let schemaCheckedAt = 0;
// True when migration 20261129 is applied. Only a positive answer is cached; a negative one is re-checked after a minute.
const hasVerificationSchema = async () => {
  if (schemaOk) return true;
  if (Date.now() - schemaCheckedAt < 60 * 1000) return false;
  schemaCheckedAt = Date.now();
  try {
    const [[row]] = await db.query(
      `SELECT
         (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'email_verified_at') AS c,
         (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'email_verifications') AS t`
    );
    schemaOk = Number(row?.c) === 1 && Number(row?.t) === 1;
  } catch {
    schemaOk = false;
  }
  return schemaOk;
};

// Verification is enforced only when the switch is ON *and* the migration exists (otherwise fail open and say so in the log).
const isEnforced = async () => {
  if (!isVerificationRequired()) return false;
  if (await hasVerificationSchema()) return true;
  console.error('REQUIRE_EMAIL_VERIFICATION is on but migration 20261129_email_verification.sql is not applied: verification is NOT enforced');
  return false;
};

const isUserVerified = async (userId) => {
  const [[row]] = await db.query('SELECT email_verified_at FROM users WHERE id = ? LIMIT 1', [userId]);
  return Boolean(row?.email_verified_at);
};

// Creates a fresh token (every earlier unused token of the user is invalidated) -> raw token (shown only in the e-mail link).
const createVerificationToken = async (userId, connection = db) => {
  const token = crypto.randomBytes(32).toString('hex');
  await connection.query('UPDATE email_verifications SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL', [userId]);
  await connection.query(
    `INSERT INTO email_verifications (user_id, token_hash, expires_at)
     VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? HOUR))`,
    [userId, hashToken(token), TOKEN_TTL_HOURS]
  );
  return token;
};

// Single use: the claim is one atomic UPDATE (parallel use -> exactly one wins). Returns the user id or null.
const consumeVerificationToken = async (token) => {
  if (typeof token !== 'string' || token.length < 16 || token.length > 200) return null;
  const hashed = hashToken(token);
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [claim] = await conn.query(
      `UPDATE email_verifications SET used_at = NOW()
       WHERE token_hash = ? AND used_at IS NULL AND expires_at > NOW()`,
      [hashed]
    );
    if (claim.affectedRows !== 1) {
      await conn.rollback();
      return null;
    }
    const [[row]] = await conn.query('SELECT user_id FROM email_verifications WHERE token_hash = ? LIMIT 1', [hashed]);
    await conn.query('UPDATE users SET email_verified_at = NOW() WHERE id = ? AND email_verified_at IS NULL LIMIT 1', [row.user_id]);
    await conn.commit();
    return row.user_id;
  } catch (err) {
    try { await conn.rollback(); } catch { /* ignore */ }
    throw err;
  } finally {
    conn.release();
  }
};

const esc = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Queues the verification mail through the normal outbox (retry + worker). Never throws: signup must not fail because of mail.
const sendVerificationEmail = async ({ userId, companyId, email, language, token }) => {
  try {
    const appUrl = String(process.env.APP_URL || 'http://localhost:5173').trim().replace(/\/$/, '');
    const link = `${appUrl}/verify-email?token=${encodeURIComponent(token)}`;
    const lang = language === 'en' ? 'en' : 'hr';
    const t = getEmailTranslations(lang);
    const html = buildEmailTemplate({
      title: esc(t.verifyEmail.subject),
      content: `<p style="margin: 0 0 12px 0;">${esc(t.verifyEmail.message)}</p><p style="margin: 0; color: #64748b;">${esc(t.verifyEmail.ignore)}</p>`,
      ctaText: esc(t.verifyEmail.cta),
      ctaUrl: esc(link),
      footerText: t.footer.text,
      language: lang
    });
    await enqueueEmail({
      companyId, userId, toEmail: email, subject: t.verifyEmail.subject, html,
      text: `${t.verifyEmail.message} ${link}`, type: 'verify_email'
    });
    return true;
  } catch (err) {
    console.error('Failed to queue the verification e-mail:', err.message);
    return false;
  }
};

// Express middleware for COMPANY-WIDE actions (invite, create user, checkout): 403 email_not_verified while the account is unverified.
const requireVerifiedEmail = async (req, res, next) => {
  try {
    if (!(await isEnforced())) return next();
    const userId = req.session?.user_id;
    if (!userId || req.session?.global_role === 'superadmin') return next();
    if (await isUserVerified(userId)) return next();
    return res.status(403).json({ error: 'Verify your e-mail address first', code: 'email_not_verified' });
  } catch (err) {
    console.error('Email verification gate failed:', err);
    return res.status(500).json({ error: 'Database error' });
  }
};

module.exports = {
  TOKEN_TTL_HOURS, isVerificationRequired, isEnforced, hasVerificationSchema, isUserVerified, hashToken,
  createVerificationToken, consumeVerificationToken, sendVerificationEmail, requireVerifiedEmail
};
