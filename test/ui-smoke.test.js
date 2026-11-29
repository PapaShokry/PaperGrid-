'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { startServer } = require('../src/main');
const { findChrome, openPage } = require('./helpers/chrome');

const port = () => 26500 + Math.floor(Math.random() * 3000);

/** Boots a real server and loads the UI in headless Chrome: every sidebar screen and the settings dialog must open without script errors. */
test('UI smoke: every screen opens without script errors', { skip: !findChrome() && 'Chrome not installed' }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pgui-'));
  const app = await startServer({ dataDir: path.join(base, 'data'), open: false, quiet: true, port: port() });
  const page = await openPage(app.url);
  try {
    await page.waitFor("document.querySelectorAll('#sidebar [data-v15]').length > 0");
    const navIds = await page.eval("Array.from(document.querySelectorAll('#sidebar [data-nav], #sidebar [data-v12], #sidebar [data-v15]')).map((b, i) => i)");
    assert.ok(navIds.length >= 3, 'sidebar has entries');
    for (const i of navIds) {
      await page.eval("document.querySelectorAll('#sidebar [data-nav], #sidebar [data-v12], #sidebar [data-v15]')[" + i + "].click()");
      await page.sleep(150);
    }
    await page.eval("document.getElementById('settingsBtn').click()");
    await page.waitFor("!!document.querySelector('.modal, [role=dialog], .modal-backdrop')");
    await page.eval("(() => { const sel = document.getElementById('vlmPreset'); sel.value = 'gemini'; sel.dispatchEvent(new Event('change')); })()");
    assert.match(await page.eval("document.getElementById('setVlmModel').value"), /gemini/);
    await page.eval("document.getElementById('libCheck').click()");
    await page.waitFor("!/Checking|Counting/.test(document.getElementById('libBox').textContent)");
    assert.deepStrictEqual(page.errors, []);
  } finally {
    await page.close();
    app.watcher.stop(); app.server.close(); if (app.server.closeAllConnections) app.server.closeAllConnections();
  }
});
