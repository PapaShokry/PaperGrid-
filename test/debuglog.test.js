'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { startServer } = require('../src/main');

test('activity log records steps and actions, hides secrets, rotates, and diagnostics carry no contents', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pgl-'));
  const docs = path.join(base, 'docs');
  fs.mkdirSync(docs);
  fs.writeFileSync(path.join(docs, 'a.txt'), 'TOP-SECRET-CONTENT-12345');
  const app = await startServer({ dataDir: path.join(base, 'data'), open: false, quiet: true, port: 43000 + Math.floor(Math.random() * 900) });
  const j = (m, p, b) => fetch(app.url + 'api' + p, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
  await j('POST', '/roots', { path: docs });
  await app.indexer.scan(null, {});
  await j('PATCH', '/settings', { ai: { apiKey: 'sk-VERYSECRETKEY', model: 'm' } });
  await j('POST', '/debug/client-error', { message: 'boom', where: 'x.js:1' });
  const log = (await (await j('GET', '/debug/log?n=500')).json()).entries;
  const has = (level, area, re) => log.some((e) => e.level === level && e.area === area && re.test(e.msg));
  assert.ok(has('info', 'scan', /started/) && has('info', 'scan', /finished/));
  assert.ok(has('audit', 'action', /POST \/api\/roots/) && has('audit', 'action', /PATCH \/api\/settings/));
  assert.ok(has('error', 'ui', /boom/));
  const diag = await (await j('GET', '/debug/diagnostics')).text();
  assert.ok(diag.includes('Documents: 1') && diag.includes('Audit'));
  assert.ok(!diag.includes('TOP-SECRET-CONTENT') && !diag.includes('VERYSECRETKEY'), 'no contents or keys');
  assert.ok(!fs.readFileSync(path.join(base, 'data', 'logs', 'papergrid.log'), 'utf8').includes('VERYSECRETKEY'));
  // rotation keeps the log bounded
  const applog = require('../src/applog');
  const big = 'x'.repeat(250);
  for (let i = 0; i < 22000; i++) applog.log('debug', 'test', big);
  const files = fs.readdirSync(path.join(base, 'data', 'logs'));
  assert.ok(files.length <= 4, files.join(','));
  const total = files.reduce((n, f) => n + fs.statSync(path.join(base, 'data', 'logs', f)).size, 0);
  assert.ok(total < 4 * 5.2 * 1024 * 1024);
  app.watcher.stop(); app.server.close(); if (app.server.closeAllConnections) app.server.closeAllConnections();
});
