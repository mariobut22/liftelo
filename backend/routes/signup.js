const express = require('express');
const router = express.Router();
const db = require('../db');
const bcrypt = require('bcrypt');
const { ensureCompanySubscription } = require('../utils/subscriptions');
const { establishSessionForUser } = require('../utils/sessionAuth');
const { logAudit } = require('../utils/auditLog');
const { recordAcceptances, termsRequiredButMissing, shouldRecordAcceptance } = require('../utils/legal');
const { parseProfile, insertProfile } = require('../utils/companySignupProfile');
const guard = require('../utils/signupGuard');
const { isEnforced, createVerificationToken, sendVerificationEmail } = require('../utils/emailVerification');

// Only 'hr' and 'en' are accepted (strict, case-sensitive); anything else is stored as NULL.
const parseSignupLanguage = (value) => (value === 'hr' || value === 'en' ? value : null);

const normalizeEmail = (value) => String(value || '').trim().toLowerCase();

const buildUsernameFromEmail = (email) => {
  const localPart = email.split('@')[0] || 'user';
  return localPart
    .replace(/[^a-zA-Z0-9._-]/g, '')
    .slice(0, 70) || 'user';
};

const ensureUniqueUsername = async (connection, baseUsername) => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = attempt === 0 ? baseUsername : `${baseUsername}${attempt + 1}`;
    const [rows] = await connection.query('SELECT id FROM users WHERE username = ? LIMIT 1', [candidate]);
    if (rows.length === 0) {
      return candidate;
    }
  }
  return `${baseUsername}${Date.now()}`;
};

// Honeypot: a field real users never see (hidden input `hp_website`). Anything in it = bot: answer like a success, create nothing.
router.post('/', async (req, res) => {
  const ip = req.ip || 'unknown';
  const companyName = String(req.body?.company_name || '').trim();
  const fullName = String(req.body?.full_name || '').trim();
  const email = normalizeEmail(req.body?.email);
  const password = String(req.body?.password || '');
  const language = parseSignupLanguage(req.body?.language);

  if (String(req.body?.hp_website || '').trim()) {
    await guard.logBlocked(req, 'honeypot', email);
    await guard.jitter();
    return res.status(201).json({ success: true, user: null });
  }

  // Per-IP attempt limit (every request) + global burst limit; counted before any DB or bcrypt work.
  if (guard.attemptsPerIp.isLimited(ip) || guard.globalBurst.isLimited(guard.GLOBAL_KEY) || guard.createdPerIp.isLimited(ip)) {
    await guard.logBlocked(req, 'rate_limited', email);
    await guard.jitter();
    return res.status(429).json({ error: 'Too many attempts. Try again later.', code: 'too_many_attempts' });
  }
  guard.attemptsPerIp.record(ip);

  // Optional welcome-questionnaire answers (omitted = exactly the old behaviour).
  const parsedProfile = parseProfile(req.body?.profile);
  if (parsedProfile.error) {
    return res.status(400).json({ error: 'Invalid profile', code: 'invalid_profile' });
  }

  if (!companyName || !fullName || !email || !password) {
    return res.status(400).json({ error: 'Missing required fields', code: 'missing_required_fields' });
  }

  // Terms + Privacy Policy must be accepted explicitly (checkbox); the acceptance is stored with the document versions.
  if (termsRequiredButMissing(req.body)) {
    return res.status(400).json({ error: 'Acceptance of the Terms and Privacy Policy is required', code: 'terms_required' });
  }

  const emailProblem = guard.checkEmail(email);
  if (emailProblem) {
    await guard.logBlocked(req, emailProblem, email);
    return res.status(400).json({
      error: emailProblem === 'email_not_allowed' ? 'This e-mail address cannot be used' : 'Email is invalid',
      code: emailProblem
    });
  }

  if (password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters', code: 'password_too_short' });
  }

  if (guard.checkFieldLengths({ companyName, fullName, password })) {
    await guard.logBlocked(req, 'invalid_fields', email);
    return res.status(400).json({ error: 'The request is not valid', code: 'invalid_request' });
  }

  // Reserve the slot now (before the async work) so parallel requests cannot all slip under the limit.
  guard.createdPerIp.record(ip);
  guard.globalBurst.record(guard.GLOBAL_KEY);

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    const [existing] = await connection.query('SELECT id FROM users WHERE email = ? LIMIT 1', [email]);

    if (existing.length > 0) {
      await connection.rollback();
      return res.status(409).json({ error: 'Email already exists', code: 'email_exists' });
    }

    const username = await ensureUniqueUsername(connection, buildUsernameFromEmail(email));

    const [companyResult] = await connection.query(
      'INSERT INTO companies (name) VALUES (?)',
      [companyName]
    );
    const companyId = companyResult.insertId;

    const hashedPassword = await bcrypt.hash(password, 10);
    const [userResult] = await connection.query(
      `INSERT INTO users (username, full_name, password, role, company_id, email, password_hash, is_active, global_role, language)
       VALUES (?, ?, ?, 'admin', ?, ?, ?, 1, 'user', ?)`,
      [username, fullName, hashedPassword, companyId, email, hashedPassword, language]
    );

    const userId = userResult.insertId;

    await connection.query(
      `INSERT INTO user_companies (user_id, company_id, role, invited_by)
       VALUES (?, ?, 'admin', ?)`,
      [userId, companyId, userId]
    );

    await connection.query(
      `UPDATE users
       SET last_active_company_id = ?
       WHERE id = ?
       LIMIT 1`,
      [companyId, userId]
    );

    await insertProfile(connection, { companyId, userId, profile: parsedProfile.value });

    if (shouldRecordAcceptance(req.body)) await recordAcceptances({ conn: connection, userId, companyId, method: 'signup' });

    await connection.commit();

    await ensureCompanySubscription(companyId);

    const context = await establishSessionForUser(req, userId);
    if (!context || context.error) {
      return res.status(500).json({ error: 'Failed to establish user session' });
    }

    await logAudit({
      userId,
      companyId,
      action: 'signup',
      metadata: { email }
    });

    // Optional e-mail verification (env REQUIRE_EMAIL_VERIFICATION, default OFF = behaviour exactly as before).
    let verificationRequired = false;
    try {
      if (await isEnforced()) {
        verificationRequired = true;
        const token = await createVerificationToken(userId);
        await sendVerificationEmail({ userId, companyId, email, language, token });
      }
    } catch (verifyErr) {
      console.error('Signup: could not create the verification token:', verifyErr.message);
    }

    return res.status(201).json({
      success: true,
      user: req.session.user,
      email_verification_required: verificationRequired,
    });
  } catch (err) {
    await connection.rollback();
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Email already exists', code: 'email_exists' });
    }
    console.error('Signup error:', err);
    return res.status(500).json({ error: 'Database error' });
  } finally {
    connection.release();
  }
});

module.exports = router;
module.exports.parseSignupLanguage = parseSignupLanguage;
module.exports._resetLimits = guard.resetLimits;
