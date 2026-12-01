'use strict';
// Actual released legacy executable, downloaded and hash-checked only during Windows testing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const RELEASE_URL = 'https://github.com/PapaShokry/PaperGrid-/releases/download/v1.7.5/PaperGrid.exe';
const RELEASE_SHA256 = '22109958cd8eab381a5189e09190e5787e03e0d69bb9866f8974608cc4299951';
const rust = path.join(__dirname, '..', 'core', 'target', 'release', 'pgcore.exe');
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('Windows actual v1.7.5 executable library survives Rust snapshot, restore and metadata import', { skip: process.platform !== 'win32', timeout: 180000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-old-release-'));
  let child;
  const run = (...args) => spawnSync(rust, args, { encoding: 'utf8', timeout: 15000 });
  const ok = (...args) => { const r = run(...args); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  try {
    const response = await fetch(RELEASE_URL, { signal: AbortSignal.timeout(60000) }); assert.equal(response.ok, true);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), RELEASE_SHA256, 'released executable bytes changed');
    const exe = path.join(base, 'old.exe'); fs.writeFileSync(exe, bytes);
    const data = path.join(base, 'data'); const root = path.join(base, 'OneDrive synthetic الهلال');
    fs.mkdirSync(root); const source = path.join(root, 'تقرير سنوي.txt'); fs.writeFileSync(source, 'annual report version one');
    child = spawn(exe, ['--no-open', '--quiet', '--data-dir', data, '--port', '38571'], { stdio: 'ignore' });
    const exited = new Promise(resolve => child.once('exit', resolve));
    let baseUrl;
    for (let i = 0; i < 160; i++) {
      if (child.exitCode !== null) throw new Error('old executable exited before startup');
      try {
        const info = JSON.parse(fs.readFileSync(path.join(data, 'server.json'), 'utf8'));
        const url = 'http://127.0.0.1:' + info.port;
        const health = await (await fetch(url + '/api/health')).json();
        if (health.version === '1.7.5') { baseUrl = url; break; }
      } catch (_) { /* waiting for actual executable */ }
      await sleep(250);
    }
    assert.ok(baseUrl, 'old executable did not start');
    const api = async (route, body, method = 'POST', extra = {}) => {
      const r = await fetch(baseUrl + route, { method, headers: { 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(body) });
      assert.ok(r.ok, route + ': ' + r.status); return r.json();
    };
    await api('/api/settings', { watch: false, autoOcr: false, theme: 'light' }, 'PATCH');
    await api('/api/roots', { path: root, label: 'Synthetic Arabic fixture' });
    const scan = async () => {
      const previous = new Set((await (await fetch(baseUrl + '/api/jobs')).json()).jobs.map(j => j.id));
      const job = await api('/api/scan', {});
      for (let i = 0; i < 160; i++) {
        const j = (await (await fetch(baseUrl + '/api/jobs')).json()).jobs.find(j => j.type === 'scan' && (job.jobId ? j.id === job.jobId : !previous.has(j.id)));
        if (j && j.status !== 'running') { assert.equal(j.status, 'done', JSON.stringify(j)); return; }
        await sleep(100);
      }
      throw new Error('old executable scan timed out');
    };
    await scan(); fs.writeFileSync(source, 'annual report version two, different bytes'); await scan();
    assert.notEqual(run('snapshot-create', '--source', data, '--output', path.join(base, 'blocked')).status, 0, 'refuse snapshot while actual legacy engine runs');
    await api('/api/lite-quit', {}, 'POST', { 'X-PG-Lite': '1' });
    let exitTimer;
    try { await Promise.race([exited, new Promise((_, reject) => { exitTimer = setTimeout(() => reject(new Error('old engine did not stop')), 10000); })]); } finally { clearTimeout(exitTimer); }
    assert.equal(child.exitCode, 0); child = null;
    assert.equal(fs.existsSync(path.join(data, 'server.json')), false);
    const original = fs.readFileSync(path.join(data, 'db.json'));
    const db = JSON.parse(original); assert.equal(db.settings.theme, 'light');
    const doc = db.documents.find(d => d.name === 'تقرير سنوي.txt'); assert.ok(doc);
    assert.ok(doc.versions.length >= 2, 'actual old executable must create version history');
    assert.ok(fs.readdirSync(path.join(data, 'text')).length > 0);
    assert.ok(fs.existsSync(path.join(data, 'versions', doc.id)));
    const backup = path.join(base, 'verified-backup');
    assert.equal(ok('snapshot-create', '--source', data, '--output', backup).verified, true);
    const restored = path.join(base, 'restored');
    ok('snapshot-restore', '--backup', backup, '--output', restored);
    assert.deepEqual(fs.readFileSync(path.join(restored, 'db.json')), original);
    const native = path.join(base, 'native');
    const status = ok('native-import', '--source', restored, '--output', native);
    assert.equal(status.documents, db.documents.length); assert.equal(status.versions, db.documents.reduce((n,d) => n + d.versions.length, 0));
    const exported = path.join(base, 'exported.json');
    ok('native-export-snapshot', '--data-dir', native, '--output', exported);
    assert.deepEqual(fs.readFileSync(exported), original);
    assert.deepEqual(fs.readFileSync(path.join(data, 'db.json')), original, 'legacy source is unchanged');
  } finally {
    if (child && child.exitCode === null) { const exit = new Promise(r => child.once('exit', r)); child.kill(); await exit; }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
