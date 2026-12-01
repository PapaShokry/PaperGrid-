'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto'); const net = require('net');
const http = require('http'); const { spawn, spawnSync } = require('child_process');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
// Raw request so Host and Origin headers can be set freely.
const raw = (port, { method = 'POST', p = '/mcp', headers = {}, body }) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...headers, 'Content-Length': body === undefined ? 0 : Buffer.byteLength(body) }, agent: false }, (res) => { let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve({ status: res.statusCode, text: t })); });
  req.setTimeout(5000, () => { req.destroy(new Error('request timed out: ' + method + ' ' + p)); }); req.on('error', reject); if (body !== undefined) req.write(body); req.end();
});
const until = async (fn, ms = 8000) => { const t = Date.now(); for (;;) { try { const v = await fn(); if (v) return v; } catch (e) { /* retry */ } if (Date.now() - t > ms) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 150)); } };

test('Remote MCP: off by default, opt-in with its own agent token, read-only, loopback, revocable', { timeout: 120000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-remote-')); let child = null;
  try {
    const legacy = path.join(base, 'legacy'); fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, documents: [{ id: 'a', name: 'تقرير.txt', notes: '', versions: [] }] }));
    const data = path.join(base, 'native');
    assert.equal(spawnSync(bin, ['native-import', '--source', legacy, '--output', data], { encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL' }).status, 0);
    const token = crypto.randomBytes(32).toString('hex'); const tokenFile = path.join(base, 'token'); fs.writeFileSync(tokenFile, token);
    child = spawn(bin, ['native-serve', '--data-dir', data, '--token-file', tokenFile, '--allow-write'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const url = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('startup timed out')), 15000); let out = '';
      child.stdout.on('data', (d) => { out += d; const m = out.match(/"address":"([^"]+)"/); if (m) { clearTimeout(t); resolve('http://' + m[1]); } });
      child.once('exit', () => { clearTimeout(t); reject(new Error('service exited')); });
    });
    const H = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const j = async (m, p, body) => { const r = await fetch(url + p, { method: m, headers: H, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
    const port = await freePort(); 
    const rpc = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_documents', arguments: { query: 'تقرير' } } });

    // Off by default: nothing listens until the user opts in.
    assert.equal((await j('GET', '/api/agent/status')).body.remote.listening, false);
    assert.equal((await j('POST', '/api/agent/config', { remoteEnabled: true, remotePort: port })).status, 400, 'needs agent access and a token first');
    const tk = (await j('POST', '/api/agent/token', {})).body.token;
    assert.equal((await j('POST', '/api/agent/config', { enabled: true })).status, 200);
    assert.equal((await j('POST', '/api/agent/config', { remoteEnabled: true, remotePort: port })).status, 200);
    const st = await until(async () => { const s = (await j('GET', '/api/agent/status')).body; return s.remote.listening ? s : null; });
    assert.equal(st.remote.exposedToNetwork, false);
    assert.equal(st.endpoint, 'http://127.0.0.1:' + port + '/mcp');

    const good = { Authorization: 'Bearer ' + tk, 'Content-Type': 'application/json', Host: '127.0.0.1:' + port };
    const ok = await raw(port, { headers: good, body: rpc });
    assert.equal(ok.status, 200, ok.text); assert.ok(JSON.parse(ok.text).result.content[0].text.includes('تقرير'));
    const list = JSON.parse((await raw(port, { headers: good, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) })).text);
    assert.deepEqual(list.result.tools.map((t) => t.name).sort(), ['get_document', 'get_status', 'search_documents'], 'read-only tools only');

    // The service token is not an agent token, and bad or missing tokens are refused.
    assert.equal((await raw(port, { headers: { ...good, Authorization: 'Bearer ' + token }, body: rpc })).status, 401);
    assert.equal((await raw(port, { headers: { ...good, Authorization: 'Bearer nope' }, body: rpc })).status, 401);
    const noAuth = { ...good }; delete noAuth.Authorization;
    assert.equal((await raw(port, { headers: noAuth, body: rpc })).status, 401);
    // Browser origins, foreign hosts, wrong method and wrong path are refused.
    assert.equal((await raw(port, { headers: { ...good, Origin: 'http://evil.example' }, body: rpc })).status, 403);
    assert.equal((await raw(port, { headers: { ...good, Host: 'evil.example' }, body: rpc })).status, 403);
    assert.equal((await raw(port, { method: 'GET', headers: good })).status, 405);
    assert.equal((await raw(port, { p: '/api/docs', headers: good, body: rpc })).status, 404);
    // The audit log records the call without arguments or the token.
    const audit = fs.readFileSync(path.join(data, 'agent-audit.jsonl'), 'utf8');
    assert.ok(audit.includes('remote-agent')); assert.equal(audit.includes(tk), false); assert.equal(audit.includes('تقرير'), false);

    // Rotating the token revokes the old one at once.
    const tk2 = (await j('POST', '/api/agent/token', {})).body.token;
    assert.equal((await raw(port, { headers: good, body: rpc })).status, 401, 'old token revoked');
    assert.equal((await raw(port, { headers: { ...good, Authorization: 'Bearer ' + tk2 }, body: rpc })).status, 200);

    // Bad tokens are counted per peer address: a flood of bad tokens from this peer is throttled with 429,
    // and the throttle is a per-peer count, so a different peer address would not share it.
    for (let i = 0; i < 12; i++) await raw(port, { headers: { ...good, Authorization: 'Bearer wrong' + i }, body: rpc });
    assert.equal((await raw(port, { headers: { ...good, Authorization: 'Bearer wrongX' }, body: rpc })).status, 429);
    assert.equal((await raw(port, { headers: { ...good, Authorization: 'Bearer ' + tk2 }, body: rpc })).status, 429, 'the same peer stays throttled for the window');
    if (process.platform === 'linux') {
      // A different peer address is not affected by this peer's failures.
      const other = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/mcp', localAddress: '127.0.0.2', agent: false, headers: { ...good, Authorization: 'Bearer ' + tk2, 'Content-Length': Buffer.byteLength(rpc) } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
        req.on('error', reject); req.write(rpc); req.end();
      });
      assert.equal(other, 200, 'another peer address is not locked out');
    }
    // Turning it off closes the port.
    assert.equal((await j('POST', '/api/agent/config', { remoteEnabled: false })).status, 200);
    await until(async () => !(await j('GET', '/api/agent/status')).body.remote.listening);
    await until(async () => { try { await raw(port, { headers: good, body: rpc }); return false; } catch (e) { return true; } });
  } finally { await require('./helpers/stop').stopChild(child); fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});
