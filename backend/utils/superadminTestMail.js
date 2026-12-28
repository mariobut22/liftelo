// Superadmin "NO REPLY TEST MAIL": sends one test e-mail DIRECTLY (synchronously, not via the outbox worker) through the
// same SMTP and SMTP_FROM as registrations/invitations, to the logged-in superadmin's own address (from the DB).
const db = require('../db');
const mailer = require('./mailer');
const { buildEmailTemplate } = require('./emailTemplates/baseTemplate');
const { logAudit } = require('./auditLog');

const RATE_LIMIT_MS = 30 * 1000;
const lastSentBySuperadmin = new Map(); // userId -> timestamp (in memory, resets on restart)

const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function maskEmail(email) {
  const [local = '', domain = ''] = String(email || '').split('@');
  if (!domain) return '***';
  return `${local.slice(0, 1)}***@${domain}`;
}

// Never leak secrets: SMTP errors can echo the server response, so only code/response text without credentials is returned.
function safeError(err) {
  const raw = String(err?.response || err?.message || 'Unknown error');
  let msg = raw.split('\n')[0].slice(0, 300);
  for (const secret of [process.env.SMTP_PASS, process.env.SMTP_USER]) {
    if (secret) msg = msg.split(secret).join('***');
  }
  return msg;
}

function buildTestMail({ from, sentAt }) {
  const when = sentAt.toISOString();
  const subject = 'Liftelo – testni mail (no-reply)';
  const hr = `Ovo je testni mail poslan iz Liftelo superadmin panela. Vrijeme slanja: ${esc(when)} (UTC). Adresa pošiljatelja: ${esc(from)}. `
    + 'Za provjeru SPF/DKIM/DMARC u Gmailu otvorite izbornik poruke (tri točkice) i odaberite "Prikaži original".';
  const en = `This is a test e-mail sent from the Liftelo superadmin panel. Sent at: ${esc(when)} (UTC). Sender address: ${esc(from)}. `
    + 'To check SPF/DKIM/DMARC in Gmail, open the message menu (three dots) and choose "Show original".';
  const html = buildEmailTemplate({
    title: esc(subject),
    content: `<p style="margin:0 0 14px 0;">${hr}</p><p style="margin:0;">${en}</p>`,
    footerText: 'Liftelo – no-reply',
    language: 'hr',
  });
  const text = `${hr.replace(/&amp;/g, '&')}\n\n${en.replace(/&amp;/g, '&')}`;
  return { subject, html, text };
}

// SMTP problems return HTTP 200 with ok:false and the real (secret-free) error, so the UI can show what happened.
// deps are injectable for tests.
function createHandler({ dbm = db, mail = mailer, audit = logAudit, now = () => Date.now() } = {}) {
  return async function sendTestMail(req, res) {
    const userId = Number(req.session?.user_id || req.session?.user?.id);
    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(403).json({ ok: false, error: 'Forbidden', code: 'forbidden' });
    }
    const from = mail.getSmtpFrom();
    const last = lastSentBySuperadmin.get(userId) || 0;
    const wait = RATE_LIMIT_MS - (now() - last);
    if (wait > 0) {
      return res.status(429).json({ ok: false, code: 'test_mail_rate_limited', error: 'Wait before sending another test mail', retry_after_seconds: Math.ceil(wait / 1000) });
    }
    if (!mail.isSmtpConfigured()) {
      return res.json({ ok: false, code: 'smtp_not_configured', error: 'SMTP is not configured (SMTP_HOST missing)', from });
    }
    let to;
    try {
      const [[user]] = await dbm.query('SELECT email FROM users WHERE id = ? AND global_role = ? LIMIT 1', [userId, 'superadmin']);
      to = user?.email;
    } catch (err) {
      console.error('[SUPERADMIN TEST MAIL LOOKUP ERROR]', err?.message);
      return res.status(500).json({ ok: false, code: 'database_error', error: 'Database error' });
    }
    if (!to || !String(to).includes('@')) {
      return res.status(400).json({ ok: false, code: 'no_email', error: 'Superadmin account has no valid e-mail address', from });
    }
    lastSentBySuperadmin.set(userId, now());
    const masked = maskEmail(to);
    const sentAt = new Date(now());
    try {
      const info = await mail.sendMail({ to, ...buildTestMail({ from, sentAt }) });
      await audit({ userId, action: 'superadmin_test_mail', metadata: { ok: true, to: masked, from, message_id: info?.messageId || null } });
      return res.json({ ok: true, from, to: masked, messageId: info?.messageId || null });
    } catch (err) {
      const error = safeError(err);
      await audit({ userId, action: 'superadmin_test_mail', metadata: { ok: false, to: masked, from, error } });
      return res.json({ ok: false, code: 'send_failed', error, from, to: masked });
    }
  };
}

module.exports = { createHandler, maskEmail, RATE_LIMIT_MS, _reset: () => lastSentBySuperadmin.clear() };
