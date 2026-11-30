'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { startServer } = require('../src/main');

test('remote MCP is off by default, needs a token, serves only /mcp, and rate limits wrong tokens', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pgr-'));
  const app = await startServer({ dataDir: path.join(base, 'data'), open: false, quiet: true, port: 41000 + Math.floor(Math.random() * 500) });
  const post = (p, b) => fetch(app.url + 'api/agent/' + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) });
  // cannot enable remote before agent access and a token exist
  assert.strictEqual((await post('config', { remoteEnabled: true })).status, 400);
  const tok = (await (await post('token')).json()).token;
  assert.ok(tok.startsWith('pgagent_'));
  assert.strictEqual((await post('config', { enabled: true })).status, 200);
  assert.strictEqual((await post('config', { remotePort: 80 })).status, 400);
  const port = 42000 + Math.floor(Math.random() * 500);
  const r = await post('config', { remotePort: port, remoteBind: 'local', remoteEnabled: true });
  assert.strictEqual(r.status, 200);
  await new Promise((x) => setTimeout(x, 400));
  const url = 'http://127.0.0.1:' + port;
  const rpc = (headers) => fetch(url + '/mcp', { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, headers), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  const ok = await rpc({ Authorization: 'Bearer ' + tok });
  assert.strictEqual(ok.status, 200);
  assert.ok((await ok.json()).result.tools.length > 0);
  assert.strictEqual((await fetch(url + '/api/health')).status, 404, 'only /mcp is served');
  assert.strictEqual((await fetch(url + '/')).status, 404, 'no UI on the remote port');
  assert.strictEqual((await rpc({})).status, 401);
  assert.strictEqual(ok.headers.get('access-control-allow-origin'), null, 'no CORS');
  for (let i = 0; i < 12; i++) await rpc({ Authorization: 'Bearer wrong' });
  assert.strictEqual((await rpc({ Authorization: 'Bearer ' + tok })).status, 429, 'blocked after repeated wrong tokens');
  // turning it off closes the port
  await post('config', { remoteEnabled: false });
  await new Promise((x) => setTimeout(x, 300));
  await assert.rejects(() => rpc({ Authorization: 'Bearer ' + tok }));
  app.watcher.stop(); app.server.close(); if (app.server.closeAllConnections) app.server.closeAllConnections();
});
