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
    assert.strictEqual((await call(url, '/stats')).json.documents, 3);
    assert.strictEqual((await call(url, '/roots')).json.roots.length, 1);
    await app.indexer.scan(null, {});
    assert.strictEqual((await call(url, '/stats')).json.documents, 3);
    const r2 = await call(url, '/library/reset', 'POST', { mode: 'everything', confirm: 'RESET' });
    assert.strictEqual(r2.status, 200);
    assert.strictEqual((await call(url, '/roots')).json.roots.length, 0);
    assert.strictEqual((await call(url, '/stats')).json.documents, 0);
    assert.strictEqual(fs.readdirSync(docs).filter((f) => f.endsWith('.txt')).length, 3);
  } finally {
    app.watcher.stop(); app.server.close(); if (app.server.closeAllConnections) app.server.closeAllConnections();
  }
});

test('rebuild keeps version history and metadata; reset erases them; failed restore keeps the record', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-rb-'));
  const data = path.join(base, 'data');
  const docs = path.join(base, 'docs');
  fs.mkdirSync(docs);
  const fa = path.join(docs, 'a.txt');
  const fb = path.join(docs, 'b.txt');
  fs.writeFileSync(fa, 'alpha one');
  fs.writeFileSync(fb, 'bravo one');
  const app = await startServer({ dataDir: data, open: false, quiet: true, port: 21000 + Math.floor(Math.random() * 2000) });
  try {
    const url = app.url;
    await call(url, '/roots', 'POST', { path: docs });
    await app.indexer.scan(null, {});
    const a = app.store.getByPath(fa);
    const b = app.store.getByPath(fb);
    // second version of a.txt
    fs.writeFileSync(fa, 'alpha two, longer');
    fs.utimesSync(fa, new Date(), new Date(Date.now() + 5000));
    await app.indexer.scan(null, {});
    app.store.updateDoc(a.id, { tags: ['t1'], notes: 'keep me', correspondent: 'Acme', docType: 'Invoice', reminders: [{ id: 'r1', at: '2030-01-01' }] });
    const before = app.store.getDoc(a.id);
    assert.strictEqual(before.versions.length, 2);
    const vdir = path.join(data, 'versions', a.id);
    const vfiles = fs.readdirSync(vdir).sort();
    assert.strictEqual(vfiles.length, 2);
    // b.txt disappears: its record is dropped by a rebuild
    fs.unlinkSync(fb);
    const rb = await call(url, '/library/reset', 'POST', { mode: 'index', confirm: 'RESET' });
    assert.strictEqual(rb.status, 200);
    assert.strictEqual(rb.json.versionsKept, true);
    assert.strictEqual(rb.json.dropped, 1);
    await app.indexer.scan(null, {});
    const after = app.store.getDoc(a.id);
    assert.ok(after, 'record kept with the same id');
    assert.strictEqual(after.versions.length, 2, 'no duplicate or lost versions');
    assert.deepStrictEqual(fs.readdirSync(vdir).sort(), vfiles);
    assert.deepStrictEqual(after.tags, ['t1']);
    assert.strictEqual(after.notes, 'keep me');
    assert.strictEqual(after.correspondent, 'Acme');
    assert.strictEqual(after.docType, 'Invoice');
    assert.strictEqual(after.reminders.length, 1);
    assert.strictEqual(app.store.getDoc(b.id), null);
    // the version file can still be restored content-wise
    assert.strictEqual(fs.readFileSync(path.join(vdir, vfiles[0]), 'utf8'), 'alpha one');
    // search still finds the file after the rebuild
    assert.ok((await call(url, '/docs?q=alpha')).json.total >= 1);

    // a trashed file whose restore fails keeps its record and blocks the reset
    const trashed = (await call(url, '/docs/' + a.id + '/trash', 'POST', {})).json;
    assert.strictEqual(trashed.trashed, true);
    fs.writeFileSync(fa, 'someone put a new file here');
    const blocked = await call(url, '/library/reset', 'POST', { mode: 'everything', confirm: 'RESET' });
    assert.strictEqual(blocked.status, 409);
    assert.ok(app.store.getDoc(a.id), 'record kept after failed restore');
    assert.strictEqual(app.store.getDoc(a.id).versions.length, 2);
    assert.strictEqual(blocked.json.leftInTrash.length, 1);
    // rebuild leaves trashed records alone
    assert.strictEqual((await call(url, '/library/reset', 'POST', { mode: 'index', confirm: 'RESET' })).status, 200);
    assert.ok(app.store.getDoc(a.id) && app.store.getDoc(a.id).trashed);

    // factory reset with backup: backup holds the versions, live data is erased
    fs.unlinkSync(fa);
    const rs = await call(url, '/library/reset', 'POST', { mode: 'everything', confirm: 'RESET', backupFirst: true });
    assert.strictEqual(rs.status, 200);
    assert.ok(rs.json.backupFolder && fs.existsSync(path.join(rs.json.backupFolder, 'versions', a.id)));
    assert.strictEqual(fs.existsSync(vdir), false);
    assert.strictEqual((await call(url, '/stats')).json.documents, 0);
  } finally {
    app.watcher.stop(); app.server.close(); if (app.server.closeAllConnections) app.server.closeAllConnections();
  }
});
