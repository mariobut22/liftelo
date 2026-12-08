const db = require('../db');
const { enqueueEmail } = require('./email-outbox');
const { getEmailTranslations } = require('./emailService');
const { inviteTemplate } = require('./emailTemplates/inviteTemplate');
const { getRecipientLanguage } = require('./i18n/getResolvedLanguage');

const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const isEmailConfigured = () =>
  Boolean(process.env.SMTP_HOST) && String(process.env.EMAIL_WORKER_ENABLED ?? 'true').toLowerCase() === 'true';

const inviteUrlFor = (req, token) => {
  const configured = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
  const base = configured || `${req.protocol}://${req.get('host')}`;
  return `${base}/accept-invite?token=${token}`;
};

/**
 * Queues the invitation e-mail (same outbox as password reset), in the recipient company's language and with its name.
 * Never throws: when e-mail is not configured or queueing fails, emailSent is false and the caller returns inviteUrl to the admin.
 */
async function queueInviteEmail({ req, companyId, toEmail, token }) {
  const inviteUrl = inviteUrlFor(req, token);
  const emailConfigured = isEmailConfigured();
  let emailSent = false;
  if (emailConfigured) {
    try {
      const [[company]] = await db.query('SELECT name, default_language FROM companies WHERE id = ? LIMIT 1', [companyId]);
      const language = await getRecipientLanguage({
        userId: null, companyId, userLanguage: null, companyLanguage: company?.default_language,
      });
      const translations = getEmailTranslations(language);
      const companyName = String(company?.name || '').trim();
      const fill = (text) => String(text || '').replace('{{company}}', companyName);
      const subject = companyName ? fill(translations.invite.subjectWithCompany) : translations.invite.subject;
      const message = companyName ? fill(translations.invite.messageWithCompany) : translations.invite.message;
      await enqueueEmail({
        companyId,
        userId: null,
        toEmail,
        subject,
        html: inviteTemplate({ ctaUrl: esc(inviteUrl), translations, language, title: companyName ? esc(subject) : undefined, message: esc(message) }),
        text: `${message}\n${inviteUrl}`,
        type: 'invite',
      });
      emailSent = true;
    } catch (mailErr) {
      console.error('Invite e-mail could not be queued:', mailErr?.message || mailErr);
    }
  }
  return { emailConfigured, emailSent, inviteUrl };
}

module.exports = { queueInviteEmail, isEmailConfigured };
