'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { startServer } = require('../src/main');

async function call(url, p, method, body) {
  const r = await fetch(url + 'api' + p, { method: method || 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json() };
}

test('missing files are not counted, can be purged, and reset keeps user files', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-lib-'));
  const data = path.join(base, 'data');
  const docs = path.join(base, 'docs');
  fs.mkdirSync(docs);
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(docs, 'f' + i + '.txt'), 'hello number ' + i);
  const app = await startServer({ dataDir: data, open: false, quiet: true, port: 0 });
  try {
    const url = app.url;
    const root = (await call(url, '/roots', 'POST', { path: docs })).json;
    // nested folder must be refused
    fs.mkdirSync(path.join(docs, 'sub'));
    const nested = await call(url, '/roots', 'POST', { path: path.join(docs, 'sub') });
    assert.strictEqual(nested.status, 400);
    await app.indexer.scan(null, {});
    assert.strictEqual((await call(url, '/stats')).json.documents, 5);
    fs.unlinkSync(path.join(docs, 'f0.txt'));
    fs.unlinkSync(path.join(docs, 'f1.txt'));
    await app.indexer.scan(null, {});
    let st = (await call(url, '/stats')).json;
    assert.strictEqual(st.documents, 3);
    assert.strictEqual(st.missing, 2);
    assert.strictEqual((await call(url, '/docs')).json.total, 3);
    const check = (await call(url, '/library/check', 'POST', {})).json;
    assert.strictEqual(check.roots[0].onDisk, 3);
    const purged = (await call(url, '/library/purge-missing', 'POST', {})).json;
    assert.strictEqual(purged.removed, 2);
    // reset needs the confirmation word
    assert.strictEqual((await call(url, '/library/reset', 'POST', { mode: 'index' })).status, 400);
    const r1 = await call(url, '/library/reset', 'POST', { mode: 'index', confirm: 'RESET' });
    assert.strictEqual(r1.status, 200);
    assert.strictEqual((await call(url, '/stats')).json.documents, 0);
    assert.strictEqual((await call(url, '/roots')).json.roots.length, 1);
    await app.indexer.scan(null, {});
    assert.strictEqual((await call(url, '/stats')).json.documents, 3);
    const r2 = await call(url, '/library/reset', 'POST', { mode: 'everything', confirm: 'RESET' });
    assert.strictEqual(r2.status, 200);
    assert.strictEqual((await call(url, '/roots')).json.roots.length, 0);
    assert.strictEqual((await call(url, '/stats')).json.documents, 0);
    assert.strictEqual(fs.readdirSync(docs).filter((f) => f.endsWith('.txt')).length, 3);
  } finally {
    app.watcher.stop(); app.server.close();
  }
});
