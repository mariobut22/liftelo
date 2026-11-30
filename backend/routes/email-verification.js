const express = require('express');
const db = require('../db');
const { createRateLimiter } = require('../utils/publicRateLimit');
const { logAudit } = require('../utils/auditLog');
const {
  isEnforced, isUserVerified, createVerificationToken, consumeVerificationToken, sendVerificationEmail,
} = require('../utils/emailVerification');

// Mounted at /api/email-verification WITHOUT requireSubscriptionAccess (a locked workspace must still be able to verify).
//   POST /verify  {token}  PUBLIC: uses a single-use token (also works when opened on another device, no session needed)
//   POST /resend           signed-in user: queues a fresh link (older links stop working); 3 / hour / user, 10 / hour / IP
//   GET  /status           signed-in user: { required, verified }
const router = express.Router();

const verifyLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 30 });
const resendPerIp = createRateLimiter({ windowMs: 60 * 60 * 1000, max: 10 });
const resendPerUser = createRateLimiter({ windowMs: 60 * 60 * 1000, max: 3 });

const requireSignedIn = (req, res, next) => {
  if (!req.session?.user_id) {
    return res.status(401).json({ error: 'Not authenticated', code: 'not_authenticated' });
  }
  return next();
};

router.post('/verify', async (req, res) => {
  const ip = req.ip || 'unknown';
  if (verifyLimiter.isLimited(ip)) {
    return res.status(429).json({ error: 'Too many attempts. Try again later.', code: 'too_many_attempts' });
  }
  verifyLimiter.record(ip);
  try {
    const userId = await consumeVerificationToken(req.body?.token);
    if (!userId) {
      return res.status(400).json({ error: 'Invalid or expired token', code: 'invalid_or_expired_token' });
    }
    await logAudit({ userId, companyId: null, action: 'email_verified', metadata: {} });
    return res.json({ success: true });
  } catch (err) {
    console.error('Email verification error:', err);
    return res.status(500).json({ error: 'Database error' });
  }
});

router.get('/status', requireSignedIn, async (req, res) => {
  try {
    const required = await isEnforced();
    const verified = required ? await isUserVerified(req.session.user_id) : true;
    return res.json({ required, verified });
  } catch (err) {
    console.error('Email verification status error:', err);
    return res.status(500).json({ error: 'Database error' });
  }
});

router.post('/resend', requireSignedIn, async (req, res) => {
  const userId = req.session.user_id;
  const ip = req.ip || 'unknown';
  try {
    if (!(await isEnforced())) return res.json({ success: true, already_verified: true });
    if (resendPerUser.isLimited(String(userId)) || resendPerIp.isLimited(ip)) {
      return res.status(429).json({ error: 'Too many attempts. Try again later.', code: 'too_many_attempts' });
    }
    if (await isUserVerified(userId)) return res.json({ success: true, already_verified: true });
    resendPerUser.record(String(userId));
    resendPerIp.record(ip);

    const [[user]] = await db.query('SELECT email, language FROM users WHERE id = ? LIMIT 1', [userId]);
    const [[membership]] = await db.query(
      'SELECT company_id FROM user_companies WHERE user_id = ? ORDER BY company_id ASC LIMIT 1', [userId]
    );
    const companyId = membership?.company_id || null;
    if (!user?.email || !companyId) {
      return res.status(400).json({ error: 'No e-mail address on this account', code: 'invalid_request' });
    }
    const token = await createVerificationToken(userId);
    await sendVerificationEmail({ userId, companyId, email: user.email, language: user.language, token });
    return res.json({ success: true, already_verified: false });
  } catch (err) {
    console.error('Resend verification error:', err);
    return res.status(500).json({ error: 'Database error' });
  }
});

module.exports = router;
module.exports._resetLimits = () => { verifyLimiter.reset(); resendPerIp.reset(); resendPerUser.reset(); };
