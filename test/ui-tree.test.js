'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { startServer } = require('../src/main');
const { findChrome, openPage } = require('./helpers/chrome');

test('folder tree lists nested folders and filters the grid by folder', { skip: !findChrome() && 'Chrome not installed' }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pgt-'));
  const docs = path.join(base, 'docs');
  for (const d of ['a', 'a/b', '\u062a\u0642\u0627\u0631\u064a\u0631']) fs.mkdirSync(path.join(docs, d), { recursive: true });
  fs.writeFileSync(path.join(docs, 'root.txt'), 'r');
  fs.writeFileSync(path.join(docs, 'a', 'one.txt'), '1');
  fs.writeFileSync(path.join(docs, 'a', 'b', 'two.txt'), '2');
  fs.writeFileSync(path.join(docs, '\u062a\u0642\u0627\u0631\u064a\u0631', 'ar.txt'), '3');
  const app = await startServer({ dataDir: path.join(base, 'data'), open: false, quiet: true, port: 44000 + Math.floor(Math.random() * 900) });
  await fetch(app.url + 'api/roots', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: docs }) });
  await app.indexer.scan(null, {});
  const api = await (await fetch(app.url + 'api/folders?rootId=' + app.store.db.roots[0].id)).json();
  assert.deepStrictEqual(api.folders.map((f) => f.path + ':' + f.count).sort(), ['a:2', 'a/b:1', '\u062a\u0642\u0627\u0631\u064a\u0631:1'].sort());
  const page = await openPage(app.url);
  try {
    await page.waitFor("!!document.querySelector('#rootsList [data-root]')");
    await page.eval("document.querySelector('#rootsList [data-root]').click()");
    await page.waitFor("document.querySelectorAll('#folderTree [data-folder]').length >= 3");
    await page.eval("document.querySelector('#folderTree [data-toggle=\"a\"]').click()");
    await page.waitFor("!!document.querySelector('#folderTree [data-folder=\"a/b\"]')");
    await page.eval("document.querySelector('#folderTree [data-folder=\"a\"]').click()");
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr').length === 2");
    await page.eval("document.querySelector('#folderTree [data-folder=\"a/b\"]').click()");
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr').length === 1");
    await page.eval("document.querySelector('#folderTree [data-folder=\"\"]').click()");
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr').length === 4");
    assert.deepStrictEqual(page.errors, []);
  } finally {
    await page.close();
    app.watcher.stop(); app.server.close(); if (app.server.closeAllConnections) app.server.closeAllConnections();
  }
});
