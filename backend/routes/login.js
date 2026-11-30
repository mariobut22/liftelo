const express = require('express');
const router = express.Router();
const db = require('../db');
const bcrypt = require('bcrypt');
const { linkIdentityToUser } = require('../utils/identities');
const { logAudit } = require('../utils/auditLog');
const { establishSessionForUser } = require('../utils/sessionAuth');
const { isEnforced, isUserVerified } = require('../utils/emailVerification');

router.use(express.json()); // ✅ Dodano lokalno parsiranje JSON-a

router.post('/', async (req, res) => {
  try {
    console.log('✅ POST /login primljen');
    console.log('[SESSION DEBUG]', {
      NODE_ENV: process.env.NODE_ENV,
      SESSION_SECRET: !!process.env.SESSION_SECRET,
      secure: req.secure,
      proto: req.headers['x-forwarded-proto']
    });

    const { password, email } = req.body;
    console.log('[LOGIN HIT]', email);

    const rateLimiter = req.app.get('loginRateLimiter');
    const ip = req.ip;
    if (rateLimiter?.isRateLimited?.(ip)) {
      return res.status(429).json({ error: 'Too many attempts. Try again later.', code: 'too_many_attempts' });
    }

    if (!email || !password) {
      return res.status(400).json({ error: 'Missing required fields', code: 'missing_required_fields' });
    }

    const [users] = await db.query(
      'SELECT * FROM users WHERE email = ? LIMIT 1',
      [email]
    );

    if (users.length === 0) {
      rateLimiter?.recordFailedAttempt?.(ip);
      return res.status(401).json({ error: 'Invalid username or password', code: 'invalid_credentials' });
    }

    const user = users[0];

    const hashedPassword = user.password_hash;
    if (!hashedPassword) {
      rateLimiter?.recordFailedAttempt?.(ip);
      return res.status(401).json({ error: 'Invalid username or password', code: 'invalid_credentials' });
    }
    const valid = await bcrypt.compare(password, hashedPassword);
    if (!valid) {
      rateLimiter?.recordFailedAttempt?.(ip);
      return res.status(401).json({ error: 'Invalid username or password', code: 'invalid_credentials' });
    }

    if (user.disabled_at) {
      return res.status(401).json({ error: 'Account disabled', code: 'account_disabled' });
    }

    if (user.is_active === 0) {
      return res.status(401).json({ error: 'Account not active', code: 'account_not_active' });
    }

    console.log('[LOGIN USER]', { user_id: user.id, global_role: user.global_role });

    const context = await establishSessionForUser(req, user.id);
    if (!context) {
      return res.status(401).json({ error: 'Invalid username or password', code: 'invalid_credentials' });
    }
    if (context.error === 'inactive') {
      return res.status(401).json({ error: 'Account not active', code: 'account_not_active' });
    }
    if (context.error === 'no_company') {
      return res.status(403).json({ error: 'No company access', code: 'no_company_access' });
    }

    try {
      await linkIdentityToUser({
        userId: user.id,
        provider: 'local',
        providerSub: null,
        emailAtLinkTime: user.email,
      });
    } catch (identityErr) {
      console.error('Failed to sync local identity mapping:', identityErr);
    }

    console.log('[LOGIN SESSION]', {
      user_id: req.session.user_id,
      active_company_id: req.session.active_company_id,
      global_role: req.session.global_role
    });

    rateLimiter?.clearAttempts?.(ip);
    await logAudit({
      userId: user.id,
      companyId: context.activeCompanyId,
      action: 'login',
      metadata: { ip }
    });

    return res.json({
      success: true,
      user: req.session.user
    });
  } catch (err) {
    console.error('Login greška:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ✅ Endpoint za provjeru sesije
router.get('/check', async (req, res) => {
  if (req.session && req.session.user) {
    // email_unverified = true only while REQUIRE_EMAIL_VERIFICATION is on and this account has not confirmed its address (UI banner)
    let emailUnverified = false;
    try {
      if (req.session.global_role !== 'superadmin' && (await isEnforced())) {
        emailUnverified = !(await isUserVerified(req.session.user_id));
      }
    } catch (err) {
      console.error('Email verification state failed:', err);
    }
    res.json({ user: emailUnverified ? { ...req.session.user, email_unverified: true } : req.session.user });
  } else {
    res.status(401).json({ error: 'Not authenticated', code: 'not_authenticated' });
  }
});

module.exports = router;
