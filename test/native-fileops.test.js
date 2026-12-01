'use strict';
// Planned, confirmed, undoable copy/move between folders over the real Rust service.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');

test('files plan/apply/undo: never overwrite, confirm required, copy keeps the original, undo restores', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-fileops-'));
  let child;
  try {
    const legacy = path.join(base, 'legacy'); fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, documents: [] }));
    const data = path.join(base, 'native');
    const r = spawnSync(bin, ['native-import', '--source', legacy, '--output', data], { encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' });
    assert.equal(r.status, 0, r.stderr);
    const root = path.join(base, 'files'); fs.mkdirSync(path.join(root, 'فواتير'), { recursive: true });
    fs.writeFileSync(path.join(root, 'a.txt'), 'alpha');
    fs.writeFileSync(path.join(root, 'b.txt'), 'bravo');
    fs.writeFileSync(path.join(root, 'تقرير.txt'), 'arabic');
    fs.writeFileSync(path.join(root, 'فواتير', 'b.txt'), 'existing b');
    const token = crypto.randomBytes(32).toString('hex');
    const tokenFile = path.join(base, 'token'); fs.writeFileSync(tokenFile, token);
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    child = spawn(bin, ['native-serve', '--data-dir', data, '--token-file', tokenFile, '--root', root, '--allow-write'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const url = await new Promise((resolve, reject) => {
      let out = ''; const t = setTimeout(() => reject(new Error('startup timed out')), 45000);
      child.once('exit', (c) => { clearTimeout(t); reject(new Error('exited ' + c)); });
      child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { clearTimeout(t); resolve('http://' + JSON.parse(out.trim()).address); } });
    });
    const post = async (p, body) => { const res = await fetch(url + p, { method: 'POST', headers, body: JSON.stringify(body) }); return { status: res.status, json: await res.json() }; };
    const docs = (await (await fetch(url + '/api/docs?limit=100', { headers })).json()).docs;
    const id = (rel) => docs.find((d) => d.relPath === rel).id;
    const [a, b, ar] = [id('a.txt'), id('b.txt'), id('تقرير.txt')];

    // Dry run touches nothing and shows the clash.
    const plan = await post('/api/files/plan', { op: 'move', ids: [a, b, ar], destFolder: 'فواتير' });
    assert.equal(plan.status, 200, JSON.stringify(plan.json));
    const st = Object.fromEntries(plan.json.items.map((i) => [i.name, i.status]));
    assert.deepEqual(st, { 'a.txt': 'ok', 'b.txt': 'exists', 'تقرير.txt': 'ok' });
    assert.ok(fs.existsSync(path.join(root, 'a.txt')), 'plan moved nothing');
    assert.equal((await post('/api/files/plan', { op: 'move', ids: [a], destFolder: '../x' })).json.items[0].status, 'outside-root');
    assert.equal((await post('/api/files/plan', { op: 'delete', ids: [a], destFolder: '' })).status, 400);

    // No confirm, no change.
    const noConfirm = await post('/api/files/apply', { op: 'move', ids: [a], destFolder: 'فواتير' });
    assert.equal(noConfirm.status, 400);
    assert.ok(fs.existsSync(path.join(root, 'a.txt')));

    // Skip policy: the clashing file stays put and the existing file is untouched.
    const moved = await post('/api/files/apply', { op: 'move', ids: [a, b, ar], destFolder: 'فواتير', confirm: true, onConflict: 'skip' });
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
    assert.equal(moved.json.done.length, 2);
    assert.equal(moved.json.skipped.length, 1);
    assert.equal(moved.json.skipped[0].id, b);
    assert.equal(fs.readFileSync(path.join(root, 'فواتير', 'b.txt'), 'utf8'), 'existing b');
    assert.ok(fs.existsSync(path.join(root, 'b.txt')));
    assert.ok(fs.existsSync(path.join(root, 'فواتير', 'تقرير.txt')));
    const rec = await (await fetch(url + '/api/docs/' + a, { headers })).json();
    assert.equal((rec.document || rec).relPath, 'فواتير/a.txt', 'the record follows the file');

    // Undo puts both back.
    const undo = await post('/api/files/undo', { opId: moved.json.opId });
    assert.equal(undo.json.undone.length, 2, JSON.stringify(undo.json));
    assert.ok(fs.existsSync(path.join(root, 'a.txt')) && fs.existsSync(path.join(root, 'تقرير.txt')));

    // Keep both: the moved file gets a suffix.
    const both = await post('/api/files/apply', { op: 'move', ids: [b], destFolder: 'فواتير', confirm: true, onConflict: 'keepBoth' });
    assert.equal(both.json.done.length, 1, JSON.stringify(both.json));
    assert.ok(fs.existsSync(path.join(root, 'فواتير', 'b (2).txt')));
    assert.equal(fs.readFileSync(path.join(root, 'فواتير', 'b.txt'), 'utf8'), 'existing b');

    // A file that changed after the move is not moved back by undo.
    fs.writeFileSync(path.join(root, 'فواتير', 'b (2).txt'), 'edited');
    const stale = await post('/api/files/undo', { opId: both.json.opId });
    assert.equal(stale.json.undone.length, 0);
    assert.equal(stale.json.skipped.length, 1);
    assert.ok(fs.existsSync(path.join(root, 'فواتير', 'b (2).txt')));

    // Copy keeps the original; undo moves the copy to the PaperGrid trash, not to nowhere.
    const copy = await post('/api/files/apply', { op: 'copy', ids: [a], destFolder: 'فواتير', confirm: true });
    assert.equal(copy.json.done.length, 1, JSON.stringify(copy.json));
    assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'alpha');
    assert.equal(fs.readFileSync(path.join(root, 'فواتير', 'a.txt'), 'utf8'), 'alpha');
    const again = await post('/api/files/apply', { op: 'copy', ids: [a], destFolder: 'فواتير', confirm: true });
    assert.equal(again.json.done.length, 0, 'copying onto a taken name is skipped by default');
    const undoCopy = await post('/api/files/undo', { opId: copy.json.opId });
    assert.equal(undoCopy.json.undone.length, 1, JSON.stringify(undoCopy.json));
    assert.ok(!fs.existsSync(path.join(root, 'فواتير', 'a.txt')));
    assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'alpha', 'undoing a copy never touches the original');
    assert.equal((await post('/api/files/undo', { opId: 'nope' })).status, 404);

    // Folder creation stays inside the watched folder.
    const rootId = (await (await fetch(url + '/api/roots', { headers })).json()).roots[0].id;
    const made = await post('/api/folders/create', { rootId, path: 'جديد/2026' });
    assert.equal(made.status, 200, JSON.stringify(made.json));
    assert.ok(fs.statSync(path.join(root, 'جديد', '2026')).isDirectory());
    assert.equal((await post('/api/folders/create', { rootId, path: '../escape' })).status, 400);
    assert.equal((await post('/api/folders/create', { rootId, path: 'bad:name' })).status, 400);
    assert.ok(!fs.existsSync(path.join(base, 'escape')));
  } finally {
    if (child) { child.kill(); await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r))); }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
