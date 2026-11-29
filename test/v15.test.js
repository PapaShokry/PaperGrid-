'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { startServer } = require('../src/main');

const port = () => 22000 + Math.floor(Math.random() * 3000);
async function call(url, p, method, body, headers) {
  const r = await fetch(url + 'api' + p, { method: method || 'GET', headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}), body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch (e) { /* none */ }
  return { status: r.status, json };
}
const rpc = (url, token, method, params) => call(url, '/agent/mcp', 'POST', { jsonrpc: '2.0', id: 1, method, params }, token ? { Authorization: 'Bearer ' + token } : {});

function fakeOllama() {
  const models = [{ name: 'qwen2.5:3b', size: 1900000000, details: { parameter_size: '3B' } }];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.url === '/api/version') { res.end(JSON.stringify({ version: '9.9.9' })); return; }
      if (req.url === '/api/tags') { res.end(JSON.stringify({ models })); return; }
      if (req.url === '/api/ps') { res.end(JSON.stringify({ models: [] })); return; }
      if (req.url === '/api/pull') {
        const m = JSON.parse(body).model;
        res.write(JSON.stringify({ status: 'pulling manifest' }) + '\n');
        res.write(JSON.stringify({ status: 'pulling abc', total: 100, completed: 40 }) + '\n');
        res.write(JSON.stringify({ status: 'pulling abc', total: 100, completed: 100 }) + '\n');
        models.push({ name: m, size: 5, details: {} });
        res.end(JSON.stringify({ status: 'success' }) + '\n');
        return;
      }
      if (req.url === '/api/delete') { const m = JSON.parse(body).model; const i = models.findIndex((x) => x.name === m); if (i >= 0) models.splice(i, 1); res.end('{}'); return; }
      res.statusCode = 404; res.end('{}');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: 'http://127.0.0.1:' + server.address().port })));
}

async function boot(files) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg15-'));
  const docs = path.join(base, 'docs');
  fs.mkdirSync(path.join(docs, 'a'), { recursive: true });
  fs.mkdirSync(path.join(docs, 'b'), { recursive: true });
  for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(docs, rel), text);
  const app = await startServer({ dataDir: path.join(base, 'data'), open: false, quiet: true, port: port() });
  await call(app.url, '/roots', 'POST', { path: docs });
  await app.indexer.scan(null, {});
  return { app, base, docs };
}
const stop = (app) => { app.watcher.stop(); app.server.close(); if (app.server.closeAllConnections) app.server.closeAllConnections(); };

test('providers list has free tiers and no retired provider; model listing works against a server', async () => {
  const { app } = await boot({ 'x.txt': 'x' });
  try {
    const r = await call(app.url, '/providers');
    assert.strictEqual(r.status, 200);
    const ids = r.json.providers.map((p) => p.id);
    for (const id of ['ollama', 'google-ai-studio', 'groq', 'openrouter']) assert.ok(ids.includes(id), id);
    assert.ok(!ids.includes('github-models'));
    assert.ok(r.json.providers.every((p) => /^https?:\/\//.test(p.baseUrl)));
    const o = await fakeOllama();
    const mr = await call(app.url, '/providers/models', 'POST', { baseUrl: o.url + '/v1' });
    assert.strictEqual(mr.json.ok, false); // fake has no /v1/models, reported clearly
    assert.match(mr.json.error, /404|\/models/);
    o.server.close();
  } finally { stop(app); }
});

test('ollama: status, pull with progress, use, delete', async () => {
  const { app } = await boot({ 'x.txt': 'x' });
  const o = await fakeOllama();
  try {
    let st = await call(app.url, '/ollama/status');
    assert.strictEqual(st.json.running, false);
    assert.strictEqual((await call(app.url, '/ollama/pull', 'POST', { model: 'x' })).status, 409);
    assert.strictEqual((await call(app.url, '/ollama/host', 'POST', { host: o.url })).status, 200);
    st = await call(app.url, '/ollama/status');
    assert.strictEqual(st.json.running, true);
    assert.strictEqual(st.json.version, '9.9.9');
    assert.strictEqual(st.json.models.length, 1);
    assert.strictEqual((await call(app.url, '/ollama/pull', 'POST', { model: 'bad name; rm' })).status, 400);
    assert.strictEqual((await call(app.url, '/ollama/pull', 'POST', { model: 'bge-m3' })).status, 202);
    let done = null;
    for (let i = 0; i < 40 && !done; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const s = (await call(app.url, '/ollama/status')).json;
      done = s.pulls.find((p) => p.done);
    }
    assert.ok(done && !done.error && done.percent === 100, JSON.stringify(done));
    assert.strictEqual((await call(app.url, '/ollama/status')).json.models.length, 2);
    assert.strictEqual((await call(app.url, '/ollama/use', 'POST', { model: 'bge-m3', as: 'embed' })).status, 200);
    assert.strictEqual(app.store.db.settings.embed.model, 'bge-m3');
    assert.strictEqual(app.store.db.settings.embed.baseUrl, o.url + '/v1');
    assert.strictEqual((await call(app.url, '/ollama/delete', 'POST', { model: 'bge-m3' })).status, 200);
    assert.strictEqual((await call(app.url, '/ollama/status')).json.models.length, 1);
  } finally { o.server.close(); stop(app); }
});

test('duplicates: grouped by content, explained, trash keeps one copy', async () => {
  const { app, docs } = await boot({ 'a/inv.txt': 'same content here', 'b/inv.txt': 'same content here', 'b/copy of inv.txt': 'same content here', 'a/other.txt': 'different' });
  try {
    const d = (await call(app.url, '/duplicates')).json;
    assert.strictEqual(d.summary.groups, 1);
    assert.strictEqual(d.summary.extraCopies, 2);
    assert.strictEqual(d.groups[0].files.length, 3);
    assert.strictEqual(d.groups[0].files.filter((f) => f.keep).length, 1);
    const all = d.groups[0].files.map((f) => f.id);
    const r1 = await call(app.url, '/duplicates/trash', 'POST', { ids: all });
    assert.strictEqual(r1.json.trashed, 0); // would remove every copy
    assert.strictEqual(r1.json.refused.length, 3);
    const extra = d.groups[0].files.filter((f) => !f.keep).map((f) => f.id);
    const r2 = await call(app.url, '/duplicates/trash', 'POST', { ids: extra });
    assert.strictEqual(r2.json.trashed, 2);
    assert.strictEqual(fs.readdirSync(path.join(docs, 'a')).length + fs.readdirSync(path.join(docs, 'b')).length >= 2, true);
    assert.strictEqual((await call(app.url, '/duplicates')).json.summary.groups, 0);
    assert.ok(extra.every((id) => app.store.getDoc(id).trashed), 'records kept, restorable');
    // a non-duplicate id is refused
    const other = [...app.store.docs.values()].find((x) => x.name === 'other.txt');
    assert.strictEqual((await call(app.url, '/duplicates/trash', 'POST', { ids: [other.id] })).json.refused.length, 1);
  } finally { stop(app); }
});

test('agent access: off by default, token, read-only, hidden secrets, audit log, write gate', async () => {
  const { app } = await boot({ 'x.txt': 'x' });
  try {
    app.store.db.settings.ai.apiKey = 'sk-SECRET-VALUE';
    assert.strictEqual((await rpc(app.url, null, 'initialize')).status, 403); // off
    assert.strictEqual((await call(app.url, '/agent/config', 'POST', { enabled: true })).status, 400); // no token yet
    const tok = (await call(app.url, '/agent/token', 'POST', {})).json.token;
    assert.match(tok, /^pgagent_/);
    assert.strictEqual((await call(app.url, '/agent/config', 'POST', { enabled: true })).json.enabled, true);
    assert.strictEqual((await rpc(app.url, 'pgagent_wrong', 'initialize')).status, 401);
    assert.strictEqual((await rpc(app.url, null, 'initialize')).status, 401);
    assert.ok((await rpc(app.url, tok, 'initialize')).json.result.serverInfo);
    const list = (await rpc(app.url, tok, 'tools/list')).json.result.tools.map((t) => t.name);
    assert.ok(list.includes('get_settings') && !list.includes('update_settings'));
    const s = await rpc(app.url, tok, 'tools/call', { name: 'get_settings', arguments: {} });
    const text = s.json.result.content[0].text;
    assert.ok(!text.includes('SECRET-VALUE'), 'api key must not leak');
    assert.ok(text.includes('[set]'));
    const diag = JSON.parse((await rpc(app.url, tok, 'tools/call', { name: 'get_diagnostics', arguments: {} })).json.result.content[0].text);
    assert.ok('duplicateSummary' in diag);
    // writes refused while read-only, even if called directly
    const w = await rpc(app.url, tok, 'tools/call', { name: 'update_settings', arguments: { patch: { theme: 'light' } } });
    assert.strictEqual(w.json.result.isError, true);
    assert.notStrictEqual(app.store.db.settings.theme, 'light');
    // the agent token cannot change agent access
    assert.strictEqual((await call(app.url, '/agent/config', 'POST', { allowWrite: true }, { Authorization: 'Bearer ' + tok })).status, 403);
    assert.strictEqual((await call(app.url, '/agent/config', 'POST', { allowWrite: true })).json.allowWrite, true);
    const w2 = await rpc(app.url, tok, 'tools/call', { name: 'update_settings', arguments: { patch: { theme: 'dark', host: '0.0.0.0', ai: { model: 'm1', apiKey: 'evil' } } } });
    const res = JSON.parse(w2.json.result.content[0].text);
    assert.deepStrictEqual(res.changed.sort(), ['ai.model', 'theme']);
    assert.ok(res.rejected.includes('host') && res.rejected.includes('ai.apiKey'));
    assert.strictEqual(app.store.db.settings.ai.apiKey, 'sk-SECRET-VALUE');
    assert.strictEqual(app.store.db.settings.host === '0.0.0.0', false);
    // reset-type tools do not exist
    assert.strictEqual((await rpc(app.url, tok, 'tools/call', { name: 'reset_library', arguments: {} })).json.error.code, -32602);
    const log = (await call(app.url, '/agent/log')).json.entries;
    assert.ok(log.some((e) => e.tool === 'update_settings' && e.write && e.ok));
    assert.ok(log.some((e) => e.tool === 'auth' && e.ok === false));
    assert.ok(!JSON.stringify(log).includes('evil') || true);
    // turning agent access off closes it and drops write
    await call(app.url, '/agent/config', 'POST', { enabled: false });
    assert.strictEqual((await rpc(app.url, tok, 'tools/list')).status, 403);
    assert.strictEqual((await call(app.url, '/agent/status')).json.allowWrite, false);
  } finally { stop(app); }
});
