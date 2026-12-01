'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');
const run = (...args) => spawnSync(bin, args, { encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' });
const ok = (...args) => { const r = run(...args); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };

test('Rust SQLite imports metadata into a separate store, verifies backup and restore, exports identical legacy bytes', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-native-store-'));
  try {
    const source = path.join(base, 'الهلال synthetic'); fs.mkdirSync(source);
    const raw = JSON.stringify({ version: 1, settings: { theme: 'dark', future: { value: 123 } }, roots: [{ id: 'r' }], futureTop: ['unknown'], documents: [
      { id: 'a', name: 'تقرير سنوي.txt', versions: [{ n: 1, sha256: 'old' }, { n: 2, sha256: 'new' }], custom: { unknown: true } },
      { id: 'b', name: 'cloud-only.pdf', cloudOnly: true, versions: [] }
    ] }, null, 2);
    fs.writeFileSync(path.join(source, 'db.json'), raw);
    const dest = path.join(base, 'native');
    const s = ok('native-import', '--source', source, '--output', dest);
    assert.equal(s.engine, 'rust'); assert.equal(s.storage, 'sqlite'); assert.equal(s.versions, 2); assert.equal(s.documents, 2);
    assert.equal(fs.readFileSync(path.join(source, 'db.json'), 'utf8'), raw);
    assert.deepEqual(fs.readdirSync(source), ['db.json']);
    assert.notEqual(run('native-import', '--source', source, '--output', dest).status, 0, 'never overwrite an existing destination');
    const exported = path.join(base, 'export.json');
    ok('native-export-snapshot', '--data-dir', dest, '--output', exported);
    assert.equal(fs.readFileSync(exported, 'utf8'), raw);
    assert.notEqual(run('native-export-snapshot', '--data-dir', dest, '--output', exported).status, 0);
    const backup = path.join(base, 'backup');
    assert.equal(ok('native-backup', '--data-dir', dest, '--backup', backup).verified, true);
    assert.notEqual(run('native-backup', '--data-dir', dest, '--backup', backup).status, 0);
    // Destroy the original native store, then restore into a different new directory.
    fs.writeFileSync(path.join(dest, 'library.sqlite'), 'damaged library');
    const restored = path.join(base, 'restored');
    assert.deepEqual(ok('native-restore', '--backup', backup, '--output', restored), s);
    const export2 = path.join(base, 'export-restored.json');
    ok('native-export-snapshot', '--data-dir', restored, '--output', export2);
    assert.equal(fs.readFileSync(export2, 'utf8'), raw);
    assert.notEqual(run('native-restore', '--backup', backup, '--output', restored).status, 0);
    fs.appendFileSync(path.join(backup, 'library.sqlite'), 'corruption');
    const rejected = path.join(base, 'must-not-exist');
    assert.notEqual(run('native-restore', '--backup', backup, '--output', rejected).status, 0);
    assert.equal(fs.existsSync(rejected), false);
    fs.writeFileSync(path.join(source, 'server.json'), '{}');
    assert.notEqual(run('native-import', '--source', source, '--output', path.join(base, 'blocked')).status, 0);
    assert.equal(fs.readFileSync(path.join(source, 'db.json'), 'utf8'), raw);
  } finally { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});
