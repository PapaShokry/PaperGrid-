'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { startServer } = require('../src/main');
const { findChrome, openPage } = require('./helpers/chrome');

const port = () => 26500 + Math.floor(Math.random() * 3000);

/** "/" and Ctrl+F both move focus into the search box; Ctrl+F also selects any typed query. */
test('UI keyboard: "/" and Ctrl+F focus the search box', { skip: !findChrome() && 'Chrome not installed' }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pgui-keys-'));
  const app = await startServer({ dataDir: path.join(base, 'data'), open: false, quiet: true, port: port() });
  const page = await openPage(app.url);
  try {
    await page.waitFor("document.querySelectorAll('#sidebar [data-v15]').length > 0");
    await page.eval("document.getElementById('searchInput').blur()");
    await page.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }))");
    assert.equal(await page.eval("document.activeElement.id"), 'searchInput', '"/" focuses search');

    await page.eval("document.getElementById('searchInput').value = 'تقرير'; document.getElementById('searchInput').blur()");
    await page.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }))");
    assert.equal(await page.eval("document.activeElement.id"), 'searchInput', 'Ctrl+F focuses search');
    assert.equal(await page.eval("document.getElementById('searchInput').selectionStart"), 0, 'Ctrl+F selects the current query');
    assert.equal(await page.eval("document.getElementById('searchInput').selectionEnd"), 5, 'whole query selected');

    await page.eval("document.getElementById('searchInput').blur()");
    await page.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', metaKey: true, bubbles: true }))");
    assert.equal(await page.eval("document.activeElement.id"), 'searchInput', 'Cmd+F focuses search');
    assert.deepStrictEqual(page.errors, []);
  } finally {
    await page.close();
    app.watcher.stop(); app.server.close(); if (app.server.closeAllConnections) app.server.closeAllConnections();
  }
});
