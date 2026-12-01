'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');
// Windows serves canonicalized paths; compare resolved real paths, not spellings.
const samePath = (a, b) => fs.realpathSync(a.replace(/^\\\\\?\\/, '')) === fs.realpathSync(b.replace(/^\\\\\?\\/, ''));

test('Native service serves the bootstrap payload, the watched folders, a scan and the live event stream', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-native-boot-'));
  let child;
  try {
    const legacy = path.join(base, 'legacy');
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, documents: [] }));
    const data = path.join(base, 'native');
    const imported = spawnSync(bin, ['native-import', '--source', legacy, '--output', data], { encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' });
    assert.equal(imported.status, 0, imported.stderr);
    const root = path.join(base, 'watched');
    fs.mkdirSync(root);
    const token = crypto.randomBytes(32).toString('hex');
    const tokenFile = path.join(base, 'token');
    fs.writeFileSync(tokenFile, token);
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    child = spawn(bin, ['native-serve', '--data-dir', data, '--token-file', tokenFile, '--root', root, '--allow-write'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const url = await new Promise((resolve, reject) => {
      let out = ''; let err = '';
      const timer = setTimeout(() => reject(new Error('startup timed out ' + err)), 10000);
      child.stderr.on('data', (d) => { err += d; });
      child.once('exit', (c) => { clearTimeout(timer); reject(new Error('exited ' + c + ' ' + err)); });
      child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { clearTimeout(timer); resolve('http://' + JSON.parse(out.trim()).address); } });
    });

    // The payload the UI loads on start.
    const boot = await (await fetch(url + '/api/bootstrap', { headers })).json();
    assert.equal(boot.engine, 'rust');
    assert.equal(typeof boot.version, 'string');
    assert.equal(boot.settings.port, 8737);
    assert.equal(boot.settings.ai.apiKey, '', 'no secret comes back');
    assert.equal(boot.roots.length, 1);
    assert.ok(samePath(boot.roots[0].path, root), 'the watched folder is the root');
    assert.equal(boot.roots[0].label, 'watched');
    assert.ok(boot.roots[0].id.startsWith('root_'));
    assert.equal(boot.fields.length, 17);
    assert.equal(boot.views.length, 2);
    assert.deepEqual(boot.tags, []);
    assert.deepEqual(boot.correspondents, []);
    assert.deepEqual(boot.docTypes, []);
    assert.deepEqual(boot.rules, []);
    assert.deepEqual(boot.charts, []);
    assert.deepEqual(boot.jobs, []);
    assert.equal(boot.reminderCount, 0);
    assert.equal(boot.aiConfigured, false);
    assert.equal(typeof boot.stats.documents, 'number');
    assert.match(boot.platform, /^(win32|darwin|linux|android|freebsd)$/);

    const roots = await (await fetch(url + '/api/roots', { headers })).json();
    assert.deepEqual(roots.roots, boot.roots, 'the folder list matches the payload');
    // Adding the folder the service already watches is idempotent and returns the same record.
    const added = await fetch(url + '/api/roots', { method: 'POST', headers, body: JSON.stringify({ path: root }) });
    assert.equal(added.status, 201);
    assert.equal((await added.json()).id, boot.roots[0].id);

    // The live stream opens and carries the scan's job record.
    const stream = await fetch(url + '/api/events', { headers });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type'), /text\/event-stream/);
    const reader = stream.body.getReader();
    const decoder = new TextDecoder();
    const first = decoder.decode((await reader.read()).value);
    assert.match(first, /: connected/);

    fs.writeFileSync(path.join(root, 'added.txt'), 'a new file');
    const scan = await fetch(url + '/api/scan', { method: 'POST', headers, body: '{}' });
    assert.equal(scan.status, 202);
    const scanBody = await scan.json();
    assert.equal(scanBody.started, true);
    assert.ok(scanBody.jobId);
    assert.equal(scanBody.scan.files, 1);

    let frames = '';
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !frames.includes('event: job')) {
      const chunk = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r({ value: null }), 500))]);
      if (chunk.value) frames += decoder.decode(chunk.value);
    }
    assert.match(frames, /event: job/, 'the scan is pushed to open tabs');
    assert.match(frames, /"status":"done"/);
    await reader.cancel();

    const page = await (await fetch(url + '/api/docs', { headers })).json();
    assert.equal(page.total, 1, 'the scan reached the document query');
    assert.equal((await fetch(url + '/api/scan', { method: 'POST', headers, body: '{}' })).status, 202);
  } finally {
    await require('./helpers/stop').stopChild(child); child = null;
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
