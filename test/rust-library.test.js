'use strict';
// The implementation under test is the standalone Rust executable, not the Node server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-rust-library-'));
  const db = { version: 1, settings: { theme: 'dark', privateKey: 'synthetic-only' }, roots: [{ id: 'r1', path: 'synthetic' }], customFuture: { preserved: true }, documents: [
    { id: 'a', name: 'تقرير سنوي.txt', path: 'OneDrive synthetic/تقرير سنوي.txt', summary: 'Annual report', notes: 'hello', tags: ['t1'], versions: [{ n: 1, sha256: 'old' }, { n: 2, sha256: 'new' }], custom: { future: 123 } },
    { id: 'b', name: 'cloud-only.pdf', cloudOnly: true, path: 'synthetic/cloud-only.pdf', versions: [] },
    { id: 'c', name: 'trashed.txt', trashed: true, versions: [] }
  ] };
  const file = path.join(dir, 'db.json');
  fs.writeFileSync(file, JSON.stringify(db));
  return { dir, db, file, before: fs.readFileSync(file) };
}
const cli = (f, args) => spawnSync(bin, [...args, '--data-dir', f.dir], { encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' });

test('Rust reads legacy metadata without changing it; Arabic search and modelled cloud entries work', () => {
  const f = fixture();
  try {
    const r = cli(f, ['library-status']); assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { engine: 'rust', phase: 1, readOnly: true, schemaVersion: 1, documents: 3, activeDocuments: 2, versions: 2, roots: 1 });
    const q = cli(f, ['library-search', '--query', 'تَقْرِير']);
    assert.equal(q.status, 0, q.stderr); assert.equal(JSON.parse(q.stdout).documents[0].id, 'a');
    assert.deepEqual(fs.readFileSync(f.file), f.before);
    assert.deepEqual(fs.readdirSync(f.dir), ['db.json']);
    for (const invalid of [{}, {version:2,documents:[]}, {version:1, documents:[{id:'a'},{id:'a'}]}]) {
      fs.writeFileSync(f.file, JSON.stringify(invalid));
      const bytes = fs.readFileSync(f.file);
      assert.notEqual(cli(f, ['library-status']).status, 0);
      assert.deepEqual(fs.readFileSync(f.file), bytes);
    }
  } finally { fs.rmSync(f.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});

test('independent Rust HTTP service requires auth, rejects writes and browser origins, preserves metadata', async () => {
  const f = fixture(); const token = crypto.randomBytes(32).toString('hex');
  const tokenFile = path.join(f.dir, 'access-token'); fs.writeFileSync(tokenFile, token);
  const p = spawn(bin, ['library-serve', '--data-dir', f.dir, '--port', '0', '--token-file', tokenFile], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = ''; p.stderr.on('data', d => { stderr += d; });
  try {
    const address = await new Promise((resolve, reject) => {
      let out = ''; const timer = setTimeout(() => reject(new Error('Rust startup timed out: ' + stderr)), 45000);
      p.on('error', e => { clearTimeout(timer); reject(e); });
      p.on('exit', c => { clearTimeout(timer); reject(new Error('Rust exited early ' + c + ': ' + stderr)); });
      p.stdout.on('data', d => { out += d; if (out.includes('\n')) { clearTimeout(timer); resolve(JSON.parse(out.trim()).address); } });
    });
    assert.match(address, /^127\.0\.0\.1:\d+$/);
    const base = 'http://' + address;
    const headers = { Authorization: 'Bearer ' + token };
    assert.equal((await fetch(base + '/api/status')).status, 401);
    assert.equal((await fetch(base + '/api/status', { headers: { Authorization: 'Bearer wrong' } })).status, 401);
    assert.equal((await fetch(base + '/api/status', { headers: { ...headers, Origin: 'https://untrusted.invalid' } })).status, 403);
    assert.equal((await fetch(base + '/api/docs', { method: 'POST', headers, body: '{}' })).status, 405);
    assert.equal((await fetch(base + '/api/settings', { headers })).status, 404);
    const status = await (await fetch(base + '/api/status', { headers })).json();
    assert.equal(status.engine, 'rust'); assert.equal(status.versions, 2);
    const doc = await (await fetch(base + '/api/doc?id=a', { headers })).json();
    assert.deepEqual(doc, f.db.documents[0]);
    const found = await (await fetch(base + '/api/docs?q=' + encodeURIComponent('تقرير'), { headers })).json();
    assert.equal(found.total, 1); assert.equal(found.documents[0].id, 'a');
    const cloud = await (await fetch(base + '/api/doc?id=b', { headers })).json(); assert.equal(cloud.cloudOnly, true);
    assert.deepEqual(fs.readFileSync(f.file), f.before);
    assert.deepEqual(fs.readdirSync(f.dir).sort(), ['access-token', 'db.json']);
  } finally {
    if (p.exitCode === null) { const ended = new Promise(r => p.once('exit', r)); p.kill(); await ended; }
    fs.rmSync(f.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
