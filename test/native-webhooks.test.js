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
      if (req.url === '/slow') { return setTimeout(() => { res.writeHead(200); res.end(); }, 2000); }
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

    // A slow receiver does not block the service: health answers while the delivery waits.
    const slow = (await api('POST', '/api/webhooks', { url: target + '/slow', allowPrivate: true })).json;
    const pendingSlow = api('POST', '/api/webhooks/' + slow.id + '/test');
    await new Promise((r) => setTimeout(r, 200));
    const t0 = Date.now();
    assert.equal((await fetch(url + '/api/health', { headers })).status, 200);
    assert.ok(Date.now() - t0 < 1000, 'health answered while the webhook was in flight');
    assert.equal((await pendingSlow).status, 200);

    // Events: editing a document fires doc.updated at hooks that listen, signed like a test post.
    const listener = (await api('POST', '/api/webhooks', { url: target + '/event', secret: 'evsecret', allowPrivate: true, events: ['doc.updated'] })).json;
    const doc = (await api('GET', '/api/docs')).json.documents[0];
    const quiet = (await api('POST', '/api/webhooks', { url: target + '/quiet', allowPrivate: true, events: ['scan.finished'] })).json;
    const before = seen.length;
    assert.equal((await api('PATCH', '/api/docs/' + doc.id, { notes: 'changed' })).status, 200);
    const forDoc = (e) => e.url === '/event' && JSON.parse(e.body).doc?.id === doc.id;
    for (let i = 0; i < 300 && !seen.slice(before).some(forDoc); i++) await new Promise((r) => setTimeout(r, 100));
    const ev = seen.slice(before).find(forDoc);
    assert.ok(ev, 'the event reached the receiver');
    assert.equal(ev.headers['x-papergrid-event'], 'doc.updated');
    assert.equal(JSON.parse(ev.body).doc.id, doc.id);
    assert.equal(ev.headers['x-papergrid-signature'], 'sha256=' + crypto.createHmac('sha256', 'evsecret').update(ev.body).digest('hex'));
    // A hook that does not list the event stays quiet.
    assert.equal(seen.slice(before).filter((e) => e.url === '/quiet').length, 0);
    await api('DELETE', '/api/webhooks/' + quiet.id);
    await api('DELETE', '/api/webhooks/' + listener.id);

    // Scheduled export: everyMinutes sends the library on its own.
    const timed = (await api('POST', '/api/webhooks', { url: target + '/timed', allowPrivate: true, events: [], everyMinutes: 0.05 })).json;
    let timedHit = null;
    for (let i = 0; i < 150 && !timedHit; i++) { await new Promise((r) => setTimeout(r, 100)); timedHit = seen.find((e) => e.url === '/timed'); }
    assert.ok(timedHit, 'the scheduled export arrived');
    assert.equal(timedHit.headers['x-papergrid-event'], 'export');
    await api('PATCH', '/api/webhooks/' + timed.id, { everyMinutes: 0 });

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
