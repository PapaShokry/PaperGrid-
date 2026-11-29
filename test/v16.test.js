'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { startServer } = require('../src/main');

const port = () => 25500 + Math.floor(Math.random() * 3000);

test('1.6 UI assets are served and the skin setting is validated', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg16-'));
  const app = await startServer({ dataDir: path.join(base, 'data'), open: false, quiet: true, port: port() });
  try {
    for (const f of ['ui16.css', 'v16.js', 'index.html']) {
      const r = await fetch(app.url + f);
      assert.strictEqual(r.status, 200, f);
    }
    const html = await (await fetch(app.url)).text();
    assert.match(html, /ui16\.css/);
    assert.match(html, /v16\.js/);
    const patch = (body) => fetch(app.url + 'api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    await patch({ skin: 'paper' });
    let b = await (await fetch(app.url + 'api/bootstrap')).json();
    assert.strictEqual(b.settings.skin, 'paper');
    await patch({ skin: '<script>' });
    b = await (await fetch(app.url + 'api/bootstrap')).json();
    assert.strictEqual(b.settings.skin, 'paper'); // junk ignored
    assert.strictEqual(b.settings.theme, 'dark'); // new default
  } finally { app.watcher.stop(); app.server.close(); if (app.server.closeAllConnections) app.server.closeAllConnections(); }
});
