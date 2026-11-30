const crypto = require('crypto');
const { createRateLimiter } = require('./publicRateLimit');
const { logAudit } = require('./auditLog');

// Abuse protection for the PUBLIC POST /api/signup (in-memory, single PM2 process; see docs/infrastructure.md "Public signup").
// Limits are read from env at start-up (names only in docs): SIGNUP_MAX_PER_IP_PER_HOUR (default 5, successful signups),
// SIGNUP_MAX_ATTEMPTS_PER_IP_PER_HOUR (default 30, every request incl. validation errors), SIGNUP_MAX_PER_10_MIN_GLOBAL (default 40).
const intEnv = (name, fallback) => {
  const value = Number.parseInt(process.env[name], 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const HOUR = 60 * 60 * 1000;
const createdPerIp = createRateLimiter({ windowMs: HOUR, max: intEnv('SIGNUP_MAX_PER_IP_PER_HOUR', 5) });
const attemptsPerIp = createRateLimiter({ windowMs: HOUR, max: intEnv('SIGNUP_MAX_ATTEMPTS_PER_IP_PER_HOUR', 30) });
const globalBurst = createRateLimiter({ windowMs: 10 * 60 * 1000, max: intEnv('SIGNUP_MAX_PER_10_MIN_GLOBAL', 40) });
const GLOBAL_KEY = 'global';

const MAX = { companyName: 120, fullName: 120, email: 254, emailLocal: 64, password: 200 };

// Obvious throwaway providers (small, conservative list; extend when abuse shows up). Matching is on the full domain.
const DISPOSABLE_DOMAINS = new Set([
  'mailinator.com', 'guerrillamail.com', 'guerrillamail.net', 'guerrillamail.org', '10minutemail.com', 'tempmail.com', 'temp-mail.org',
  'throwawaymail.com', 'yopmail.com', 'trashmail.com', 'getnada.com', 'sharklasers.com', 'maildrop.cc', 'dispostable.com',
  'fakeinbox.com', 'mintemail.com', 'mohmal.com', 'emailondeck.com', 'spamgourmet.com', 'tempinbox.com'
]);
const RESERVED_DOMAINS = new Set(['example.com', 'example.org', 'example.net', 'test.com']);
const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const hasControlChars = (value) => /[\u0000-\u001f\u007f]/.test(value);

// -> null when OK, else a stable error code. `email` is already trimmed + lower-cased.
const checkEmail = (email) => {
  if (email.length > MAX.email || email.split('@').length !== 2) return 'invalid_email';
  const [local, domain] = email.split('@');
  if (!local || !domain || local.length > MAX.emailLocal) return 'invalid_email';
  if (!EMAIL_RE.test(email) || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return 'invalid_email';
  const tld = domain.split('.').pop();
  if (!/^[a-z]{2,24}$/.test(tld) && !/^xn--[a-z0-9-]{2,}$/.test(tld)) return 'invalid_email';
  if (DISPOSABLE_DOMAINS.has(domain) || RESERVED_DOMAINS.has(domain)) return 'email_not_allowed';
  return null;
};

// Field-level checks that go beyond "missing". Returns a stable error code or null.
const checkFieldLengths = ({ companyName, fullName, password }) => {
  if (companyName.length > MAX.companyName || fullName.length > MAX.fullName || password.length > MAX.password) return 'invalid_request';
  if (hasControlChars(companyName) || hasControlChars(fullName)) return 'invalid_request';
  return null;
};

const hashIp = (ip) =>
  crypto.createHash('sha256').update(`${process.env.SESSION_SECRET || ''}|${ip || 'unknown'}`).digest('hex').slice(0, 12);
const emailDomain = (email) => String(email || '').split('@')[1]?.slice(0, 100) || null;

// Blocked attempts are logged WITHOUT PII: a salted IP hash and the e-mail domain only. DB audit rows are capped per IP hash so an
// attacker cannot flood audit_logs; the console line is always written.
const auditCap = createRateLimiter({ windowMs: HOUR, max: 5 });
const logBlocked = async (req, reason, email) => {
  const ipHash = hashIp(req.ip);
  const meta = { reason, ip_hash: ipHash, email_domain: email ? emailDomain(email) : null };
  console.warn('[SIGNUP BLOCKED]', JSON.stringify(meta));
  if (auditCap.isLimited(ipHash)) return;
  auditCap.record(ipHash);
  await logAudit({ userId: null, companyId: null, action: 'signup_blocked', metadata: meta });
};

// Constant-ish delay for silenced / throttled requests (a bot cannot tell a honeypot hit from a real signup by speed).
const jitter = () => new Promise((resolve) => setTimeout(resolve, 250 + Math.floor(Math.random() * 350)));

const resetLimits = () => {
  createdPerIp.reset(); attemptsPerIp.reset(); globalBurst.reset(); auditCap.reset();
};

module.exports = {
  MAX, GLOBAL_KEY, createdPerIp, attemptsPerIp, globalBurst,
  checkEmail, checkFieldLengths, hashIp, emailDomain, logBlocked, jitter, resetLimits
};
