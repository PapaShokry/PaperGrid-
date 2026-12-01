'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');

test('Legacy watched folders carry over: Arabic path, nested folders, a missing folder and a settings round trip', { timeout: 120000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-legroots-')); let child = null;
  try {
    const arabic = path.join(base, 'الهلال الأحمر', 'ملفات'); fs.mkdirSync(arabic, { recursive: true });
    fs.writeFileSync(path.join(arabic, 'تقرير.txt'), 'تقرير سنوي');
    const outer = path.join(base, 'outer'); const inner = path.join(outer, 'inner'); fs.mkdirSync(inner, { recursive: true });
    fs.writeFileSync(path.join(outer, 'o.txt'), 'outer'); fs.writeFileSync(path.join(inner, 'i.txt'), 'inner');
    const gone = path.join(base, 'drive-not-connected');
    const legacy = path.join(base, 'legacy'); fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, documents: [], roots: [
      { id: 'r-ar', path: arabic, label: 'الهلال الأحمر', addedAt: '2026-01-01T00:00:00.000Z', lastScanAt: null, fileCount: 0 },
      { id: 'r-out', path: outer, label: 'Outer', addedAt: '2026-01-02T00:00:00.000Z', lastScanAt: null, fileCount: 0 },
      { id: 'r-in', path: inner, label: 'Inner', addedAt: '2026-01-03T00:00:00.000Z', lastScanAt: null, fileCount: 0 },
      { id: 'r-gone', path: gone, label: 'Missing drive', addedAt: '2026-01-04T00:00:00.000Z', lastScanAt: null, fileCount: 0 }
    ] }));
    const data = path.join(base, 'native');
    assert.equal(spawnSync(bin, ['native-import', '--source', legacy, '--output', data], { encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL' }).status, 0);
    const token = crypto.randomBytes(32).toString('hex'); const tokenFile = path.join(base, 'token'); fs.writeFileSync(tokenFile, token);
    // No --root on the command line: the migrated list is what the service must watch.
    child = spawn(bin, ['native-serve', '--data-dir', data, '--token-file', tokenFile, '--allow-write'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = ''; child.stderr.on('data', (d) => { err += d; });
    const url = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('the service did not start with a missing legacy folder: ' + err)), 20000); let out = '';
      child.stdout.on('data', (d) => { out += d; const m = out.match(/"address":"([^"]+)"/); if (m) { clearTimeout(t); resolve('http://' + m[1]); } });
      child.once('exit', (c) => { clearTimeout(t); reject(new Error('service exited ' + c + ': ' + err)); });
    });
    const H = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const j = async (m, p, body) => { const r = await fetch(url + p, { method: m, headers: H, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
    const roots = (await j('GET', '/api/roots')).body.roots;
    assert.deepEqual(roots.map((r) => r.id).sort(), ['r-ar', 'r-gone', 'r-in', 'r-out'], 'every legacy folder is kept, even the missing one');
    assert.equal(roots.find((r) => r.id === 'r-ar').label, 'الهلال الأحمر');
    assert.equal(roots.find((r) => r.id === 'r-ar').path.startsWith('\\\\?\\'), false, 'no extended prefix shown');
    await new Promise((r) => setTimeout(r, 1500));
    const docs = (await j('GET', '/api/docs?limit=50')).body;
    const names = docs.documents.map((d) => d.name).sort();
    assert.deepEqual(names, ['i.txt', 'o.txt', 'تقرير.txt'], 'each file is listed once, none twice');
    // Removing the missing folder keeps everything else.
    assert.equal((await j('DELETE', '/api/roots/r-gone')).status, 200);
    assert.equal((await j('GET', '/api/roots')).body.roots.length, 3);
  } finally { await require('./helpers/stop').stopChild(child); fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});
