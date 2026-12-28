#!/usr/bin/env node
// Test of POST /api/superadmin/test-mail with a mocked mailer and DB (no real SMTP/DB). node backend/scripts/superadmin-test-mail-test.js
'use strict';
process.env.NODE_ENV = 'test';
const assert = require('assert');
const http = require('http');
const express = require('express');
const Module = require('module');
// db.js would open a pool: stub it before anything requires it.
const origLoad = Module._load;
Module._load = function (req, ...a) { return /(^|\/)db$/.test(req) ? { query: async () => [[]] } : origLoad.call(this, req, ...a); };
const { createHandler, _reset } = require('../utils/superadminTestMail');

const sent = []; let clock = 1000000; let smtp = true; let failWith = null;
const mail = {
  getSmtpFrom: () => 'Liftelo <no-reply@example.test>',
  isSmtpConfigured: () => smtp,
  sendMail: async (m) => { if (failWith) throw failWith; sent.push(m); return { messageId: '<id1@test>' }; },
};
const audits = [];
const dbm = { query: async () => [[{ email: 'mario@gmail.com' }]] };
const handler = createHandler({ dbm, mail, audit: async (a) => audits.push(a), now: () => clock });

// Same guard as routes/superadmin.js requireSuperadmin.
const guard = (req, res, next) => (req.session?.user?.global_role !== 'superadmin' ? res.status(403).json({ code: 'forbidden' }) : next());
let session = { user_id: 7, user: { global_role: 'superadmin' } };
const app = express();
app.use((req, _r, next) => { req.session = session; next(); });
app.post('/t', guard, handler);
const server = app.listen(0, async () => {
  const call = () => new Promise((resolve) => {
    const r = http.request({ port: server.address().port, path: '/t', method: 'POST' }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(b) })); });
    r.end();
  });
  try {
    session = { user_id: 8, user: { global_role: 'admin' } };
    assert.strictEqual((await call()).status, 403); assert.strictEqual(sent.length, 0);
    session = { user_id: 7, user: { global_role: 'superadmin' } };
    let r = await call();
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.ok, true);
    assert.strictEqual(r.body.to, 'm***@gmail.com'); assert.strictEqual(r.body.from, 'Liftelo <no-reply@example.test>');
    assert.strictEqual(sent[0].to, 'mario@gmail.com'); assert.ok(sent[0].subject.includes('testni mail'));
    assert.strictEqual(audits[0].action, 'superadmin_test_mail');
    r = await call(); assert.strictEqual(r.status, 429); assert.strictEqual(sent.length, 1);
    clock += 31000; failWith = Object.assign(new Error('Invalid login'), { response: '535 bad password hunter2' });
    process.env.SMTP_PASS = 'hunter2';
    r = await call(); assert.strictEqual(r.status, 200); assert.strictEqual(r.body.ok, false); assert.ok(!JSON.stringify(r.body).includes('hunter2'));
    failWith = null; clock += 31000; smtp = false;
    r = await call(); assert.strictEqual(r.status, 200); assert.strictEqual(r.body.code, 'smtp_not_configured'); assert.strictEqual(r.body.ok, false);
    console.log('superadmin-test-mail-test: all checks passed'); _reset(); server.close(); process.exit(0);
  } catch (e) { console.error('FAILED', e); process.exit(1); }
});
