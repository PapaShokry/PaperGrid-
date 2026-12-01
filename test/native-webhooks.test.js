'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');
const { stopChild } = require('./helpers/stop');

test('Native webhooks: signed delivery to a local receiver, redirects and unsafe targets refused', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-native-hooks-'));
  let child = null;
  const seen = [];
  let redirectedHit = false;
  const receiver = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/redirect') { res.writeHead(302, { Location: '/landed' }); return res.end(); }
      if (req.url === '/landed') { redirectedHit = true; res.writeHead(200); return res.end(); }
      if (req.url === '/fail') { res.writeHead(400); return res.end(); }
      seen.push({ url: req.url, headers: req.headers, body });
      res.writeHead(200); res.end('ok');
    });
  });
  await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
  const target = 'http://127.0.0.1:' + receiver.address().port;
  try {
    const watch = path.join(base, 'watch');
    fs.mkdirSync(watch);
    fs.writeFileSync(path.join(watch, 'alpha.txt'), 'hello');
    const legacy = path.join(base, 'legacy');
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, documents: [], roots: [] }));
    const data = path.join(base, 'native');
    const imported = spawnSync(bin, ['native-import', '--source', legacy, '--output', data], { encoding: 'utf8' });
    assert.equal(imported.status, 0, imported.stderr);
    const token = crypto.randomBytes(32).toString('hex');
    const tokenFile = path.join(base, 'token');
    fs.writeFileSync(tokenFile, token);
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const url = await new Promise((resolve, reject) => {
      child = spawn(bin, ['native-serve', '--data-dir', data, '--token-file', tokenFile, '--root', watch, '--allow-write'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; let err = '';
      const timer = setTimeout(() => reject(new Error('startup timed out ' + err)), 10000);
      child.stderr.on('data', (d) => { err += d; });
      child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { clearTimeout(timer); resolve('http://' + JSON.parse(out.trim()).address); } });
    });
    const api = async (method, p, body) => {
      const res = await fetch(url + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, json: await res.json() };
    };
    // Wait for the first scan so the export has a document.
    for (let i = 0; i < 50; i++) { const d = (await api('GET', '/api/docs')).json; if ((d.documents || []).length) break; await new Promise((r) => setTimeout(r, 100)); }

    // Without allowPrivate, loopback is refused and the receiver is never contacted.
    const closed = (await api('POST', '/api/webhooks', { url: target + '/closed', secret: 'k' })).json;
    const refused = await api('POST', '/api/webhooks/' + closed.id + '/test');
    assert.equal(refused.status, 502);
    assert.match(refused.json.error, /allowPrivate|blocked/);
    assert.equal(seen.length, 0);

    // Opted in: the test message is signed with the secret like the Node engine's.
    const hook = (await api('POST', '/api/webhooks', { url: target + '/hook', secret: 's3cr3t', allowPrivate: true })).json;
    const tested = await api('POST', '/api/webhooks/' + hook.id + '/test');
    assert.equal(tested.status, 200);
    assert.equal(tested.json.ok, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].headers['x-papergrid-event'], 'test');
    assert.equal(seen[0].headers['x-papergrid-signature'], 'sha256=' + crypto.createHmac('sha256', 's3cr3t').update(seen[0].body).digest('hex'));
    assert.equal(JSON.parse(seen[0].body).event, 'test');

    // Send posts the library as one export.
    const sent = await api('POST', '/api/webhooks/' + hook.id + '/send');
    assert.equal(sent.status, 200);
    assert.equal(sent.json.count >= 1, true);
    const exported = JSON.parse(seen[1].body);
    assert.equal(exported.event, 'export');
    assert.equal(exported.docs.some((d) => d.name === 'alpha.txt'), true);

    // The outcome is recorded on the hook and shows in the recent list.
    const listed = (await api('GET', '/api/webhooks')).json;
    const mine = listed.webhooks.find((h) => h.id === hook.id);
    assert.equal(mine.lastStatus, 'ok 200');
    assert.equal(mine.secret, '********');
    assert.equal(listed.recent.length >= 1, true);

    // Redirects are never followed.
    const redirecting = (await api('POST', '/api/webhooks', { url: target + '/redirect', allowPrivate: true })).json;
    const redirected = await api('POST', '/api/webhooks/' + redirecting.id + '/test');
    assert.equal(redirected.status, 502);
    assert.match(redirected.json.error, /redirect/);
    assert.equal(redirectedHit, false);

    // A 4xx answer is a failure with its status.
    const failing = (await api('POST', '/api/webhooks', { url: target + '/fail', allowPrivate: true })).json;
    const failed = await api('POST', '/api/webhooks/' + failing.id + '/test');
    assert.equal(failed.status, 502);
    assert.equal(failed.json.status, 400);

    // Metadata addresses are refused even with allowPrivate; the scheme is checked at creation.
    const meta = (await api('POST', '/api/webhooks', { url: 'http://169.254.169.254/latest/meta-data', allowPrivate: true })).json;
    const blocked = await api('POST', '/api/webhooks/' + meta.id + '/test');
    assert.equal(blocked.status, 502);
    assert.match(blocked.json.error, /blocked/);
    assert.equal((await api('POST', '/api/webhooks', { url: 'ftp://example.com/x' })).status, 400);
    assert.equal((await api('POST', '/api/webhooks/nope/test')).status, 404);
  } finally {
    await stopChild(child);
    receiver.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
