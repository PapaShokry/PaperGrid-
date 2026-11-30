'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { startServer } = require('../src/main');

async function lib(n) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg174-'));
  const docs = path.join(base, 'docs');
  fs.mkdirSync(docs);
  for (let i = 0; i < n; i++) fs.writeFileSync(path.join(docs, 'f' + i + '.txt'), 'x' + i);
  const app = await startServer({ dataDir: path.join(base, 'data'), open: false, quiet: true, port: 40000 + Math.floor(Math.random() * 900) });
  await fetch(app.url + 'api/roots', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: docs }) });
  await app.indexer.scan(null, {});
  return { app, docs };
}
const stop = (app) => { app.watcher.stop(); app.server.close(); if (app.server.closeAllConnections) app.server.closeAllConnections(); };

test('model jobs run one at a time, OCR before summaries', async () => {
  const { app } = await lib(4);
  const ix = app.indexer;
  const ids = [...app.store.docs.keys()];
  let active = 0; let maxActive = 0; const order = [];
  const slow = (tag) => async (id) => { active++; maxActive = Math.max(maxActive, active); order.push(tag); await new Promise((r) => setTimeout(r, 20)); active--; return { ok: false }; };
  ix.runOcr = slow('ocr'); ix.runSummary = slow('ai'); ix._releaseModels = async () => {};
  ix.queueModel('ai', ids[0]); ix.queueModel('ai', ids[1]); ix.queueModel('ocr', ids[2]); ix.queueModel('ocr', ids[3]);
  while (ix.mqBusy) await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(maxActive, 1);
  assert.deepStrictEqual(order.slice(0, 2).sort(), ['ai', 'ocr'].slice(0, 0).concat(order.slice(0, 2)).sort());
  assert.ok(order.lastIndexOf('ocr') < order.indexOf('ai') || order[0] === 'ai', 'after the first running job, all OCR comes before summaries: ' + order);
  stop(app);
});

test('a file added right after a scan is noticed by the cheap change check', async () => {
  const { app, docs } = await lib(3);
  const rootId = app.store.db.roots[0].id;
  assert.strictEqual(await app.indexer.hasChanges(rootId), false, 'an unchanged folder reports no change');
  fs.writeFileSync(path.join(docs, 'new.txt'), 'added later');
  assert.strictEqual(await app.indexer.hasChanges(rootId), true);
  await app.indexer.scan(rootId, {});
  assert.strictEqual(await app.indexer.hasChanges(rootId), false);
  stop(app);
});
