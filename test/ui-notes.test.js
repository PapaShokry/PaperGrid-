'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { startServer } = require('../src/main');
const { findChrome, openPage } = require('./helpers/chrome');

test('Notes typed in the drawer are saved as the document notes and survive a reload', { skip: !findChrome() && 'Chrome not installed' }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pgn-'));
  const docs = path.join(base, 'docs');
  fs.mkdirSync(docs);
  fs.writeFileSync(path.join(docs, 'a.txt'), 'one');
  const app = await startServer({ dataDir: path.join(base, 'data'), open: false, quiet: true, port: 38000 + Math.floor(Math.random() * 900) });
  await fetch(app.url + 'api/roots', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: docs }) });
  await app.indexer.scan(null, {});
  const page = await openPage(app.url);
  const note = '\u0645\u0644\u0627\u062d\u0638\u0629 notes';
  try {
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length === 1");
    await page.eval("document.querySelector('#tablewrap tbody td[data-field=name]').click()");
    await page.waitFor("!!document.querySelector('.field-input[data-field=notes]')");
    await page.eval("(() => { const i = document.querySelector('.field-input[data-field=notes]'); i.value = '" + note + "'; i.dispatchEvent(new Event('change', { bubbles: true })); i.blur(); })()");
    let d;
    for (let i = 0; i < 50; i++) {
      d = (await (await fetch(app.url + 'api/docs')).json()).docs[0];
      if (d.notes === note) break;
      await page.sleep(200);
    }
    assert.strictEqual(d.notes, note, 'saved as notes');
    assert.ok(!(d.custom && d.custom.notes), 'not saved as a custom field');
    await page.eval('location.reload()');
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length === 1");
    await page.eval("document.querySelector('#tablewrap tbody td[data-field=name]').click()");
    await page.waitFor("!!document.querySelector('.field-input[data-field=notes]')");
    assert.strictEqual(await page.eval("document.querySelector('.field-input[data-field=notes]').value"), note);
    assert.deepStrictEqual(page.errors, []);
  } finally {
    await page.close();
    app.watcher.stop(); app.server.close(); if (app.server.closeAllConnections) app.server.closeAllConnections();
  }
});
