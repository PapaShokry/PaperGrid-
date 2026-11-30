'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { Store } = require('../src/store');
const versions = require('../src/versions');
const { attachment } = require('../src/http-utils');
const { startServer } = require('../src/main');

test('no version is recorded when the content hash is unknown', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg171-'));
  const store = new Store(dir).load();
  const f = path.join(dir, 'a.txt');
  fs.writeFileSync(f, 'x');
  const doc = store.upsertDoc({ path: f, name: 'a.txt', size: 1, sha256: null });
  assert.strictEqual(versions.record(store, doc, 'added'), null);
});

test('startup merge drops clones with their versions and trims repeated versions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg171m-'));
  const file = path.join(dir, 'f.txt');
  fs.writeFileSync(file, 'x');
  const mk = (id, at, versions) => ({ id, path: file, name: 'f.txt', rootId: 'r', addedAt: at, versions });
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({
    roots: [], settings: {}, fields: [],
    documents: [mk('doc_a', '2026-01-01', [{ n: 1, sha256: 's' }, { n: 2, sha256: 's' }, { n: 3, sha256: 's' }]), mk('doc_b', '2026-01-02', [])]
  }));
  fs.mkdirSync(path.join(dir, 'versions', 'doc_b'), { recursive: true });
  const store = new Store(dir).load();
  assert.strictEqual(store.docs.size, 1);
  assert.strictEqual(store.docs.get('doc_a').versions.length, 1);
  assert.ok(!fs.existsSync(path.join(dir, 'versions', 'doc_b')));
});

test('download header keeps Arabic names and has an ASCII fallback', () => {
  const h = attachment('\u0645\u0630\u0643\u0631\u0629.pdf');
  assert.ok(h.includes('filename="'));
  assert.ok(/filename\*=UTF-8''%D9%85/.test(h));
  assert.ok(/^[\x20-\x7e]+$/.test(h));
});

test('Windows OCR script quotes the generic type name so the backtick survives', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'ocr.js'), 'utf8');
  assert.ok(src.includes("-eq \\'IAsyncOperation`1\\'"));
  assert.ok(!src.includes('"IAsyncOperation`1"'));
});

test('two scans in a row add no documents, and backups are throttled', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg171s-'));
  const docs = path.join(base, 'docs');
  fs.mkdirSync(docs);
  fs.writeFileSync(path.join(docs, 'a.txt'), 'one');
  const app = await startServer({ dataDir: path.join(base, 'data'), open: false, quiet: true, port: 30000 + Math.floor(Math.random() * 2000) });
  await fetch(app.url + 'api/roots', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: docs }) });
  await Promise.all([app.indexer.scan(null, {}), app.indexer.scan(null, {})]);
  const n = app.store.docs.size;
  await app.indexer.scan(null, {});
  assert.strictEqual(app.store.docs.size, n);
  assert.strictEqual(n, 1);
  assert.strictEqual(app.store.backupData(), app.store.backupData());
  app.watcher.stop(); app.server.close(); if (app.server.closeAllConnections) app.server.closeAllConnections();
});
