'use strict';
// The desktop shells have no window.prompt(). Adding tags and bulk edits must use the in-app dialog.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { startServer } = require('../src/main');
const { findChrome, openPage } = require('./helpers/chrome');

test('add tag, bulk tag and bulk correspondent work without window.prompt, and empty columns show', { skip: !findChrome() && 'Chrome not installed' }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pgp-'));
  const docs = path.join(base, 'docs');
  fs.mkdirSync(docs);
  fs.writeFileSync(path.join(docs, 'a.txt'), 'one');
  fs.writeFileSync(path.join(docs, 'b.txt'), 'two');
  const app = await startServer({ dataDir: path.join(base, 'data'), open: false, quiet: true, port: 37000 + Math.floor(Math.random() * 2000) });
  await fetch(app.url + 'api/roots', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: docs }) });
  await app.indexer.scan(null, {});
  const page = await openPage(app.url);
  try {
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr').length >= 2");
    await page.eval("window.prompt = () => { throw new Error('prompt() is not supported.'); }");
    const cols = await page.eval("Array.from(document.querySelectorAll('#tablewrap thead th[data-field]')).map((t) => t.dataset.field)");
    assert.ok(cols.includes('tags') && cols.includes('correspondent'), 'tags and correspondent columns are visible: ' + cols);
    // sidebar "+" tag
    await page.eval("document.querySelector('#addTagBtn').click()");
    await page.waitFor("!!document.querySelector('#askTextInput')");
    await page.eval("(() => { const i = document.querySelector('#askTextInput'); i.value = 'urgent'; document.querySelector('#askTextOk').click(); })()");
    await page.waitFor("document.querySelector('#tagsList').innerText.includes('urgent')");
    // select both rows, bulk tag and bulk correspondent
    await page.eval("document.querySelector('#checkAll').click()");
    await page.waitFor("!!document.querySelector('[data-bulk=\"tag\"]')");
    for (const [kind, value] of [['tag', 'alpha'], ['correspondent', 'Bob']]) {
      // The selection can be dropped by the refresh after the previous bulk edit: select again if so.
      await page.eval("(() => { if (!document.querySelector('[data-bulk=\"" + kind + "\"]')) { const c = document.querySelector('#checkAll'); if (c && !c.checked) c.click(); } })()");
      await page.waitFor("!!document.querySelector('[data-bulk=\"" + kind + "\"]')");
      await page.eval("document.querySelector('[data-bulk=\"" + kind + "\"]').click()");
      await page.waitFor("!!document.querySelector('#askTextInput')");
      await page.eval("(() => { const i = document.querySelector('#askTextInput'); i.value = '" + value + "'; document.querySelector('#askTextOk').click(); })()");
      await page.waitFor("!document.querySelector('#askTextInput')");
      await page.sleep(600);
      if (kind === 'tag') await page.eval("document.querySelector('#checkAll') && !document.querySelector('.row-check:checked') && document.querySelector('#checkAll').click()");
    }
    let r;
    for (let i = 0; i < 50; i++) {
      r = await (await fetch(app.url + 'api/docs')).json();
      if (r.docs.every((d) => (d.tags || []).includes('alpha') && d.correspondent === 'Bob')) break;
      await page.sleep(200);
    }
    assert.ok(r.docs.every((d) => (d.tags || []).includes('alpha')), 'bulk tag applied');
    assert.ok(r.docs.every((d) => d.correspondent === 'Bob'), 'bulk correspondent applied');
    assert.deepStrictEqual(page.errors.filter((e) => /prompt/.test(e)), []);
  } finally {
    await page.close();
    app.watcher.stop(); app.server.close(); if (app.server.closeAllConnections) app.server.closeAllConnections();
  }
});
