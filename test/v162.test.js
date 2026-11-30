'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { startServer } = require('../src/main');
const { Store } = require('../src/store');

async function boot(files) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg162-'));
  const docs = path.join(base, '\u0645\u0644\u0641\u0627\u062a_\u0627\u0644\u0645\u0643\u062a\u0628');
  fs.mkdirSync(docs, { recursive: true });
  for (const name of files) fs.writeFileSync(path.join(docs, name), 'same content');
  const app = await startServer({ dataDir: path.join(base, 'data'), open: false, quiet: true, port: 25000 + Math.floor(Math.random() * 3000) });
  await fetch(app.url + 'api/roots', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: docs }) });
  return { app, base, docs };
}
const stop = (app) => { app.watcher.stop(); app.server.close(); if (app.server.closeAllConnections) app.server.closeAllConnections(); };

test('overlapping scans of an Arabic-named folder index each file once', async () => {
  const { app } = await boot(['\u0645\u0630\u0643\u0631\u0629-1.pdf', '\u0645\u0630\u0643\u0631\u0629-2.pdf']);
  await Promise.all([1, 2, 3, 4].map(() => app.indexer.scan(null, {})));
  assert.strictEqual(app.store.docs.size, 2);
  stop(app);
});

test('saved documents that share one path are merged when the library loads', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg162s-'));
  const store = new Store(dir).load();
  const p = path.join(dir, 'a.pdf');
  store.db.documents = [1, 2, 3].map((n) => ({ id: 'doc_' + n, path: p, name: 'a.pdf', addedAt: '2026-01-0' + n }));
  const again = new Store(dir);
  again.db = store.db;
  again._loadDocuments(store.db.documents);
  assert.strictEqual(again.docs.size, 1);
  assert.ok(again.docs.has('doc_1'));
});

test('folder picker output is decoded from base64 UTF-8', () => {
  const arabic = 'D:\\\u0645\u0644\u0641\u0627\u062a';
  const { decodePickedPath } = require('../src/routes-sources');
  assert.strictEqual(decodePickedPath(Buffer.from(arabic, 'utf8').toString('base64') + '\r\n'), arabic);
  assert.strictEqual(decodePickedPath(''), null);
});
