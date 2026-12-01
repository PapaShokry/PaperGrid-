'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { startServer } = require('../src/main');
const { findChrome, openPage } = require('./helpers/chrome');

const port = () => 29600 + Math.floor(Math.random() * 3000);

/** A slow answer to an older query must not replace the answer to the newer one. */
test('UI search: a stale slower response never overwrites the newest one', { skip: !findChrome() && 'Chrome not installed' }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pgui-race-'));
  const app = await startServer({ dataDir: path.join(base, 'data'), open: false, quiet: true, port: port() });
  const page = await openPage(app.url);
  try {
    await page.waitFor("document.querySelectorAll('#sidebar [data-v15]').length > 0");
    const out = await page.eval(`(async () => {
      const real = window.api;
      let n = 0;
      window.api = (url) => {
        const mine = ++n;
        return new Promise((resolve) => setTimeout(() => resolve({ docs: [{ id: 'r' + mine, name: 'answer-' + mine }], total: 1 }), mine === 1 ? 300 : 20));
      };
      const a = loadDocs();
      const b = loadDocs();
      await Promise.all([a, b]);
      await new Promise((r) => setTimeout(r, 400));
      window.api = real;
      return state.docs.map((d) => d.name).join(',');
    })()`);
    assert.equal(out, 'answer-2', 'the newest request wins');
    assert.deepStrictEqual(page.errors, []);
  } finally {
    await page.close();
    app.watcher.stop(); app.server.close(); if (app.server.closeAllConnections) app.server.closeAllConnections();
  }
});
