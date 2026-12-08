// Unit test (no database): outbox status updates survive a missing optional `last_error` column, and each claim cycle
// reads back only the rows it claimed itself (regression: a delivered invitation was re-sent every 10 s).
const assert = require('assert');
const path = require('path');

const calls = [];
let missingLastError = true;
require.cache[require.resolve(path.join('..', 'db'))] = {
  exports: {
    async query(sql, params) {
      calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      if (missingLastError && /last_error/.test(sql)) {
        const err = new Error("Unknown column 'last_error' in 'field list'");
        err.code = 'ER_BAD_FIELD_ERROR';
        err.errno = 1054;
        throw err;
      }
      return [[]];
    },
  },
  loaded: true,
  id: 'db-mock',
};
const outbox = require('../utils/email-outbox');

(async () => {
  await outbox.markEmailSent(5);
  assert(calls.some((c) => /status = 'sent', sent_at = NOW\(\) WHERE id = \?/.test(c.sql) && !/last_error/.test(c.sql)), 'sent falls back without last_error');
  await outbox.markEmailFailed(5, 'boom', 2);
  assert(calls.some((c) => /status = 'failed'/.test(c.sql) && !/last_error/.test(c.sql)), 'failed falls back without last_error');

  calls.length = 0;
  await outbox.claimPendingEmails({ workerId: 'host-123', limit: 20 });
  const update = calls.find((c) => /^UPDATE email_outbox SET status = 'sending'/.test(c.sql));
  const select = calls.find((c) => /^SELECT/.test(c.sql));
  assert(update && select, 'claim runs UPDATE then SELECT');
  assert.strictEqual(update.params[0], select.params[0], 'SELECT uses the same unique claim token');
  assert(update.params[0].length <= 64 && update.params[0] !== 'host-123', 'token is unique per cycle and fits locked_by');
  const first = update.params[0];
  await new Promise((r) => setTimeout(r, 5));
  calls.length = 0;
  await outbox.claimPendingEmails({ workerId: 'host-123', limit: 20 });
  assert.notStrictEqual(calls.find((c) => /^UPDATE/.test(c.sql)).params[0], first, 'next cycle gets a new token');

  missingLastError = false;
  calls.length = 0;
  await outbox.markEmailSent(6);
  assert(calls.length === 1 && /last_error = NULL/.test(calls[0].sql), 'uses last_error when the column exists');
  console.log('email-outbox-test: OK');
})().catch((e) => { console.error(e); process.exit(1); });
