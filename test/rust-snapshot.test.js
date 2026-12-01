'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');
const run = (...args) => spawnSync(bin, args, { encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' });
const success = (...args) => { const r = run(...args); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
function allFiles(dir, rel = '', out = {}) {
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const p = path.join(rel, e.name);
    if (e.isDirectory()) allFiles(dir, p, out); else out[p] = fs.readFileSync(path.join(dir, p)).toString('hex');
  }
  return out;
}

test('Rust snapshots all library data files, verifies every byte, restores only to a new directory', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-snapshot-'));
  try {
    const source = path.join(base, 'بيانات synthetic'); fs.mkdirSync(source);
    fs.mkdirSync(path.join(source, 'versions', 'doc-a'), { recursive: true }); fs.mkdirSync(path.join(source, 'text'));
    fs.writeFileSync(path.join(source, 'versions', 'doc-a', '1.bin'), Buffer.from([0, 255, 2, 3, 5]));
    fs.writeFileSync(path.join(source, 'text', 'doc-a.txt'), 'نص تقرير سنوي');
    fs.writeFileSync(path.join(source, 'db.json'), JSON.stringify({ version: 1, settings: { theme: 'dark' }, documents: [{ id: 'doc-a', name: 'تقرير.pdf', versions: [{ n: 1 }], cloudOnly: true }] }));
    const before = allFiles(source); const backup = path.join(base, 'snapshot');
    const result = success('snapshot-create', '--source', source, '--output', backup);
    assert.equal(result.verified, true); assert.equal(result.files, 3);
    assert.deepEqual(allFiles(source), before);
    assert.deepEqual(success('snapshot-verify', '--backup', backup), result);
    const restored = path.join(base, 'restored');
    assert.deepEqual(success('snapshot-restore', '--backup', backup, '--output', restored), result);
    assert.deepEqual(allFiles(restored), before);
    assert.notEqual(run('snapshot-restore', '--backup', backup, '--output', source).status, 0);
    assert.notEqual(run('snapshot-create', '--source', source, '--output', path.join(source, 'nested')).status, 0);
    fs.writeFileSync(path.join(source, 'server.json'), '{}');
    assert.notEqual(run('snapshot-create', '--source', source, '--output', path.join(base, 'blocked')).status, 0);
    fs.unlinkSync(path.join(source, 'server.json'));
    const manifestPath = path.join(backup, 'manifest.json');
    const manifest = fs.readFileSync(manifestPath, 'utf8');
    fs.writeFileSync(manifestPath, JSON.stringify({ kind: 'papergrid-library-snapshot-v1', files: [{path: '../escape', bytes:0, sha256:''}] }));
    assert.notEqual(run('snapshot-verify', '--backup', backup).status, 0);
    fs.writeFileSync(manifestPath, manifest);
    fs.appendFileSync(path.join(backup, 'library', 'versions', 'doc-a', '1.bin'), 'damage');
    assert.notEqual(run('snapshot-restore', '--backup', backup, '--output', path.join(base, 'corrupt')).status, 0);
    assert.equal(fs.existsSync(path.join(base, 'corrupt')), false);
    const link = path.join(source, 'linked');
    // Directory junctions are available without elevated symlink privileges on Windows.
    fs.symlinkSync(path.join(source, 'text'), link, process.platform === 'win32' ? 'junction' : 'dir');
    assert.notEqual(run('snapshot-create', '--source', source, '--output', path.join(base, 'links-refused')).status, 0);
    fs.rmSync(link, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } finally { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});
