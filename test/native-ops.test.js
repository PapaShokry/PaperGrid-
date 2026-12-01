'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
const zlib = require('zlib'); const { spawn, spawnSync } = require('child_process');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');

test('native ops routes: local backup, restore, agent token, debug log and diagnostics', { timeout: 120000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-ops-')); let child;
  try {
    const legacy = path.join(base, 'legacy'); fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, documents: [{ id: 'a', name: 'تقرير.txt', notes: '', versions: [] }] }));
    const data = path.join(base, 'native');
    assert.equal(spawnSync(bin, ['native-import', '--source', legacy, '--output', data], { encoding: 'utf8', timeout: 30000 }).status, 0);
    const token = crypto.randomBytes(32).toString('hex'); const tokenFile = path.join(base, 'token'); fs.writeFileSync(tokenFile, token);
    child = spawn(bin, ['native-serve', '--data-dir', data, '--token-file', tokenFile, '--allow-write'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const url = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('startup timed out')), 15000);
      let out = ''; child.stdout.on('data', (d) => { out += d; const m = out.match(/"address":"([^"]+)"/); if (m) { clearTimeout(t); resolve('http://' + m[1]); } });
      child.once('exit', () => { clearTimeout(t); reject(new Error('service exited')); });
    });
    const H = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const j = async (m, p, body) => { const r = await fetch(url + p, { method: m, headers: H, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };

    // local backup needs a folder first
    assert.equal((await j('POST', '/api/backup/local')).status, 400);
    const bdir = path.join(base, 'backups');
    assert.equal((await j('PATCH', '/api/settings', { backup: { dir: bdir, keep: 2 } })).status, 200);
    const made = await j('POST', '/api/backup/local');
    assert.equal(made.status, 200); assert.ok(made.body.bytes > 100); assert.ok(fs.existsSync(made.body.file));
    const bundle = JSON.parse(zlib.gunzipSync(fs.readFileSync(made.body.file)));
    assert.equal(bundle.format, 'papergrid-backup'); assert.equal(bundle.documents.length, 1);
    assert.equal(JSON.stringify(bundle).includes('apiKey":"sk-'), false);
    const list = await j('GET', '/api/backup/local/list'); assert.equal(list.body.files.length, 1);
    // restore: new tag from backup is created, document notes fill in when empty
    bundle.schema.tags.push({ id: 'tag_zz', name: 'Restored tag' }); bundle.documents[0].notes = 'from backup';
    const raw = zlib.gzipSync(Buffer.from(JSON.stringify(bundle)));
    const rr = await fetch(url + '/api/backup/restore?mode=all', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: raw });
    const rep = await rr.json(); assert.equal(rr.status, 200, JSON.stringify(rep)); assert.equal(rep.documentsMatched, 1); assert.ok(rep.labels >= 1);
    assert.equal((await j('GET', '/api/doc?id=a')).body.document.notes, 'from backup');
    const bad = await fetch(url + '/api/backup/restore', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: Buffer.from('nope') });
    assert.equal(bad.status, 400);
    const dl = await fetch(url + '/api/backup/download', { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(dl.status, 200); assert.match(dl.headers.get('content-disposition'), /papergrid-backup-.*\.json\.gz/);
    assert.equal(JSON.parse(zlib.gunzipSync(Buffer.from(await dl.arrayBuffer()))).format, 'papergrid-backup');
    // Drive: not connected yet, says so
    assert.equal((await j('POST', '/api/backup/drive')).status, 400);
    assert.equal((await j('POST', '/api/drive/auth-url')).status, 400);
    // the sign-in redirect is open to the browser but only with a live one-time state
    { const r = await fetch(url + '/api/drive/callback?code=x&state=nope'); assert.equal(r.status, 400); assert.match(await r.text(), /expired|already used/); }
    // library data backup (POST like the Node engine), once a minute, and the folder count check
    { const b1 = await j('POST', '/api/library/backup-data'); assert.equal(b1.status, 200); assert.ok(fs.existsSync(path.join(b1.body.folder, 'library.sqlite')));
      assert.equal((await j('POST', '/api/library/backup-data')).body.folder, b1.body.folder);
      const ck = await j('POST', '/api/library/check', {}); assert.equal(ck.status, 200); assert.ok(Array.isArray(ck.body.roots)); }
    // agent access
    let st = (await j('GET', '/api/agent/status')).body; assert.equal(st.hasToken, false); assert.equal(st.enabled, false);
    assert.equal((await j('POST', '/api/agent/config', { enabled: true })).status, 400);
    const tk = (await j('POST', '/api/agent/token', {})).body; assert.match(tk.token, /^pgagent_[0-9a-f]{48}$/); assert.equal(tk.hasToken, true);
    assert.equal((await j('POST', '/api/agent/config', { enabled: true, allowWrite: true })).body.allowWrite, true);
    assert.equal((await j('POST', '/api/agent/config', { remotePort: 80 })).status, 400);
    assert.equal((await j('POST', '/api/agent/config', { remoteEnabled: true, remotePort: 9001 })).body.remote.port, 9001);
    assert.equal(fs.readFileSync(path.join(data, 'agent.json'), 'utf8').includes(tk.token), false);
    assert.ok((await j('GET', '/api/agent/log')).body.entries.length >= 3);
    const rev = (await j('DELETE', '/api/agent/token')).body; assert.equal(rev.hasToken, false); assert.equal(rev.enabled, false); assert.equal(rev.remote.enabled, false);
    // debug log, client errors, diagnostics
    assert.equal((await j('POST', '/api/debug/client-error', { message: 'boom', where: 'x.js:1' })).status, 200);
    const log = (await j('GET', '/api/debug/log?n=50')).body.entries;
    assert.ok(log.some((e) => e.area === 'ui' && e.msg === 'boom')); assert.ok(log.some((e) => e.level === 'audit'));
    assert.equal(JSON.stringify(log).includes(token), false);
    const diag = await (await fetch(url + '/api/debug/diagnostics', { headers: { Authorization: 'Bearer ' + token } })).text();
    assert.match(diag, /PaperGrid diagnostics/); assert.match(diag, /Documents: 1/); assert.match(diag, /== Errors and warnings/); assert.equal(diag.includes(token), false);
    assert.deepEqual((await j('POST', '/api/pick-folder')).body, { path: null, unsupported: true });
    // shutdown answers and the service exits
    { assert.equal((await j('POST', '/api/lite-quit')).status, 200); await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r))); }
  } finally { await require('./helpers/stop').stopChild(child); fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});
