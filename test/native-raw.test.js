'use strict';
// GET /api/docs/<id>/raw serves watched-folder files only. A record whose path points outside every
// watched folder must never leak that file, and unauthenticated requests get nothing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { stopChild } = require('./helpers/stop');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');

test('Raw file route serves watched files and refuses paths outside the watched folders', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-raw-'));
  let child;
  try {
    const root = path.join(base, 'watched'); fs.mkdirSync(root);
    const inside = path.join(root, 'ملف.txt'); fs.writeFileSync(inside, 'محتوى داخل المجلد inside');
    const secret = path.join(base, 'secret.txt'); fs.writeFileSync(secret, 'TOP-SECRET-OUTSIDE');
    fs.writeFileSync(path.join(base, 'secret2.txt'), 'TOP-SECRET-OUTSIDE');
    const legacy = path.join(base, 'legacy'); fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, documents: [
      { id: 'evil', name: 'secret.txt', path: secret, ext: '.txt', kind: 'text', excerpt: '', summary: '', notes: '', tags: [], size: 18, mtime: 1767225600, versions: [] },
      { id: 'dots', name: 'x.txt', path: path.join(root, '..', 'secret2.txt'), ext: '.txt', kind: 'text', excerpt: '', summary: '', notes: '', tags: [], size: 18, mtime: 1767225600, versions: [] }
    ] }));
    const data = path.join(base, 'native');
    const imp = spawnSync(bin, ['native-import', '--source', legacy, '--output', data], { encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' });
    assert.equal(imp.status, 0, imp.stderr);
    const token = crypto.randomBytes(32).toString('hex');
    const tokenFile = path.join(base, 'token'); fs.writeFileSync(tokenFile, token);
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    child = spawn(bin, ['native-serve', '--data-dir', data, '--token-file', tokenFile, '--root', root, '--allow-write'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const url = await new Promise((resolve, reject) => {
      let out = ''; let err = '';
      const timer = setTimeout(() => reject(new Error('startup timed out ' + err)), 10000);
      child.stderr.on('data', (d) => { err += d; });
      child.once('exit', (c) => { clearTimeout(timer); reject(new Error('exited ' + c + ' ' + err)); });
      child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { clearTimeout(timer); resolve('http://' + JSON.parse(out.trim()).address); } });
    });
    // Let the startup scan pick up the watched file.
    let live;
    for (let i = 0; i < 50 && !live; i++) {
      const page = await (await fetch(url + '/api/docs?q=' + encodeURIComponent('ملف'), { headers })).json();
      live = (page.docs || [])[0];
      if (!live) await new Promise((r) => setTimeout(r, 200));
    }
    if (!live) await fetch(url + '/api/scan', { method: 'POST', headers, body: '{}' });
    for (let i = 0; i < 50 && !live; i++) {
      const page = await (await fetch(url + '/api/docs?q=' + encodeURIComponent('ملف'), { headers })).json();
      live = (page.docs || [])[0];
      if (!live) await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(live, 'the watched file was scanned');

    assert.equal((await fetch(url + '/api/docs/' + live.id + '/raw')).status, 401, 'no token, no file');
    const ok = await fetch(url + '/api/docs/' + live.id + '/raw', { headers });
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /inside/);
    for (const id of ['evil', 'dots']) {
      const r = await fetch(url + '/api/docs/' + id + '/raw', { headers });
      const body = await r.text();
      assert.notEqual(r.status, 200, id + ' must not be served: ' + r.status);
      assert.ok(!body.includes('TOP-SECRET-OUTSIDE'), id + ' leaked the outside file');
      const t = await fetch(url + '/api/docs/' + id + '/text', { headers });
      assert.ok(!(await t.text()).includes('TOP-SECRET-OUTSIDE'), id + ' text leaked the outside file');
    }
  } finally {
    await stopChild(child);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
