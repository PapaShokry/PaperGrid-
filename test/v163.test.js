'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { startServer } = require('../src/main');
const util = require('../src/util');

const stop = (app) => { app.watcher.stop(); app.server.close(); if (app.server.closeAllConnections) app.server.closeAllConnections(); };

test('Office lock files and temp files are never indexed', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg163-'));
  const docs = path.join(base, 'docs');
  fs.mkdirSync(docs);
  for (const n of ['a.txt', '~$a.docx', 'x.tmp', 'Thumbs.db', 'desktop.ini']) fs.writeFileSync(path.join(docs, n), 'hello');
  const app = await startServer({ dataDir: path.join(base, 'data'), open: false, quiet: true, port: 28000 + Math.floor(Math.random() * 2000) });
  await fetch(app.url + 'api/roots', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: docs }) });
  await app.indexer.scan(null, {});
  assert.deepStrictEqual(Array.from(app.store.docs.values()).map((d) => d.name), ['a.txt']);
  assert.ok(util.isNoiseFile('~$report.docx'));
  stop(app);
});

test('a finished scan does not leave the store in slow-save mode, and the hash map is released', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg163b-'));
  const docs = path.join(base, 'docs');
  fs.mkdirSync(docs);
  fs.writeFileSync(path.join(docs, 'a.txt'), 'same');
  fs.writeFileSync(path.join(docs, 'b.txt'), 'same');
  const app = await startServer({ dataDir: path.join(base, 'data'), open: false, quiet: true, port: 28000 + Math.floor(Math.random() * 2000) });
  await fetch(app.url + 'api/roots', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: docs }) });
  await app.indexer.scan(null, {});
  assert.strictEqual(app.store.bulk, false);
  assert.strictEqual(app.indexer._hashMap, null);
  const dups = Array.from(app.store.docs.values()).filter((d) => d.dupOf);
  assert.strictEqual(dups.length, 1);
  stop(app);
});

test('MCP endpoint answers GET quickly with 405', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg163c-'));
  const app = await startServer({ dataDir: path.join(base, 'data'), open: false, quiet: true, port: 28000 + Math.floor(Math.random() * 2000) });
  const r = await fetch(app.url + 'api/agent/mcp');
  assert.strictEqual(r.status, 405);
  stop(app);
});
