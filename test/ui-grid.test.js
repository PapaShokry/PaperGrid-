'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { startServer } = require('../src/main');
const { findChrome, openPage } = require('./helpers/chrome');

test('UI grid draws a first page of rows, adds more on scroll, and rows still open the drawer', { skip: !findChrome() && 'Chrome not installed' }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pgg-'));
  const docs = path.join(base, 'docs');
  fs.mkdirSync(docs);
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(docs, 'file-' + String(i).padStart(3, '0') + '.txt'), 'content ' + i);
  const app = await startServer({ dataDir: path.join(base, 'data'), open: false, quiet: true, port: 33000 + Math.floor(Math.random() * 2000) });
  await fetch(app.url + 'api/roots', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: docs }) });
  await app.indexer.scan(null, {});
  const page = await openPage(app.url);
  try {
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length > 0");
    assert.strictEqual(await page.eval("document.querySelectorAll('#tablewrap tbody tr[data-id]').length"), 80);
    await page.eval("(() => { const w = document.getElementById('tablewrap'); w.scrollTop = w.scrollHeight; })()");
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length >= 160");
    await page.eval("document.querySelector('#tablewrap tbody tr[data-id] td[data-field=name]').click()");
    await page.waitFor("!!document.querySelector('.drawer.open, #drawer.open, .drawer')");
    await page.eval("document.getElementById('settingsBtn').click()");
    await page.waitFor("!!document.getElementById('embPreset')");
    await page.eval("(() => { const sel = document.getElementById('embPreset'); sel.value = 'ollama-gemma'; sel.dispatchEvent(new Event('change')); })()");
    assert.match(await page.eval("document.getElementById('setEmbModel').value"), /embeddinggemma/);
    assert.deepStrictEqual(page.errors, []);
  } finally {
    await page.close();
    app.watcher.stop(); app.server.close(); if (app.server.closeAllConnections) app.server.closeAllConnections();
  }
});
