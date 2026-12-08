const db = require('../db');

async function enqueueEmail({ companyId, userId, toEmail, subject, html, text, type }) {
  if (!companyId || !toEmail || !subject || !html || !type) {
    return;
  }

  await db.query(
    `INSERT INTO email_outbox (company_id, user_id, to_email, subject, html, text, type)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [companyId, userId || null, toEmail, subject, html, text || null, type]
  );
}

async function claimPendingEmails({ workerId, limit }) {
  // Unique token per claim cycle: rows are read back by THIS token only. (Reading by workerId alone re-selected any row left
  // in 'sending' by an earlier cycle, e.g. when the status update after a successful send failed, and re-sent it every cycle.)
  const claimToken = `${String(workerId).slice(0, 30)}:${Date.now().toString(36)}`;
  await db.query(
    `UPDATE email_outbox
     SET status = 'sending',
         locked_at = NOW(),
         locked_by = ?,
         attempts = attempts + 1
     WHERE status IN ('pending','failed')
       AND next_attempt_at <= NOW()
       AND (locked_at IS NULL OR locked_at < NOW() - INTERVAL 10 MINUTE)
     ORDER BY next_attempt_at ASC
     LIMIT ?`,
    [claimToken, limit]
  );

  const [rows] = await db.query(
    `SELECT id, company_id, user_id, to_email, subject, html, text, type, attempts
     FROM email_outbox
     WHERE status = 'sending' AND locked_by = ?
     ORDER BY locked_at ASC`,
    [claimToken]
  );

  return rows;
}

// `last_error` does not exist on every database (older email_outbox tables were created without it): never let a missing
// optional column stop the status update, otherwise a delivered e-mail looks undelivered.
const isMissingColumn = (err) => err && (err.code === 'ER_BAD_FIELD_ERROR' || err.errno === 1054);

async function markEmailSent(id) {
  try {
    await db.query(
      `UPDATE email_outbox
       SET status = 'sent', sent_at = NOW(), last_error = NULL
       WHERE id = ?`,
      [id]
    );
  } catch (err) {
    if (!isMissingColumn(err)) throw err;
    await db.query(`UPDATE email_outbox SET status = 'sent', sent_at = NOW() WHERE id = ?`, [id]);
  }
}

async function markEmailFailed(id, errorMessage, attempts) {
  const cappedDelay = Math.min(Math.pow(2, attempts), 60);
  const nextAttempt = attempts >= 10 ? 1440 : cappedDelay;
  try {
    await db.query(
      `UPDATE email_outbox
       SET status = 'failed',
           last_error = ?,
           next_attempt_at = DATE_ADD(NOW(), INTERVAL ? MINUTE)
       WHERE id = ?`,
      [errorMessage, nextAttempt, id]
    );
  } catch (err) {
    if (!isMissingColumn(err)) throw err;
    await db.query(
      `UPDATE email_outbox
       SET status = 'failed',
           next_attempt_at = DATE_ADD(NOW(), INTERVAL ? MINUTE)
       WHERE id = ?`,
      [nextAttempt, id]
    );
  }
}

module.exports = {
  enqueueEmail,
  claimPendingEmails,
  markEmailSent,
  markEmailFailed,
};
