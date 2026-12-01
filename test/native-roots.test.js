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

test('Native root routes: imported roots survive, folders can be added and removed, and removal drops their documents', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-native-roots-'));
  let child;
  try {
    // A legacy library with one watched folder of its own.
    const legacyRoot = path.join(base, 'legacy-watch');
    fs.mkdirSync(legacyRoot);
    fs.writeFileSync(path.join(legacyRoot, 'old.txt'), 'old file');
    const legacy = path.join(base, 'legacy');
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, documents: [], roots: [
      { id: 'r-legacy', path: legacyRoot, label: 'Legacy folder', addedAt: '2026-01-01T00:00:00.000Z', lastScanAt: null, fileCount: 0 }
    ] }));
    const data = path.join(base, 'native');
    const imported = spawnSync(bin, ['native-import', '--source', legacy, '--output', data], { encoding: 'utf8' });
    assert.equal(imported.status, 0, imported.stderr);
    const cliRoot = path.join(base, 'cli-watch');
    fs.mkdirSync(cliRoot);
    fs.writeFileSync(path.join(cliRoot, 'new.txt'), 'new file');
    const token = crypto.randomBytes(32).toString('hex');
    const tokenFile = path.join(base, 'token');
    fs.writeFileSync(tokenFile, token);
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    child = spawn(bin, ['native-serve', '--data-dir', data, '--token-file', tokenFile, '--root', cliRoot, '--allow-write'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const url = await new Promise((resolve, reject) => {
      let out = ''; let err = '';
      const timer = setTimeout(() => reject(new Error('startup timed out ' + err)), 10000);
      child.stderr.on('data', (d) => { err += d; });
      child.once('exit', (c) => { clearTimeout(timer); reject(new Error('exited ' + c + ' ' + err)); });
      child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { clearTimeout(timer); resolve('http://' + JSON.parse(out.trim()).address); } });
    });

    // The imported folder and the command-line folder are both there.
    let roots = await (await fetch(url + '/api/roots', { headers })).json();
    assert.equal(roots.roots.length, 2);
    const legacyEntry = roots.roots.find((r) => r.id === 'r-legacy');
    assert.ok(legacyEntry, 'the imported root keeps its id');
    assert.equal(legacyEntry.label, 'Legacy folder');
    const cliEntry = roots.roots.find((r) => samePath(r.path, cliRoot));
    assert.ok(cliEntry, 'the command-line root was seeded');
    assert.ok(cliEntry.id.startsWith('root_'));
    assert.equal(cliEntry.fileCount, 1, 'the startup scan counted its file');
    assert.ok(cliEntry.lastScanAt, 'the startup scan stamped it');

    // A new folder joins at runtime and its files appear in the query.
    const extra = path.join(base, 'extra');
    fs.mkdirSync(extra);
    fs.writeFileSync(path.join(extra, 'extra.txt'), 'extra file');
    const made = await fetch(url + '/api/roots', { method: 'POST', headers, body: JSON.stringify({ path: extra, label: 'Extra' }) });
    assert.equal(made.status, 201);
    const madeRoot = await made.json();
    assert.equal(madeRoot.label, 'Extra');
    roots = await (await fetch(url + '/api/roots', { headers })).json();
    assert.equal(roots.roots.length, 3);
    let page = await (await fetch(url + '/api/docs?q=extra', { headers })).json();
    assert.equal(page.total, 1, 'adding a folder indexes it');
    assert.equal(page.docs[0].rootId, madeRoot.id);

    // Overlapping and missing folders are refused with a readable reason.
    fs.mkdirSync(path.join(extra, 'sub'));
    const overlap = await fetch(url + '/api/roots', { method: 'POST', headers, body: JSON.stringify({ path: path.join(extra, 'sub') }) });
    assert.equal(overlap.status, 400);
    assert.match((await overlap.json()).error, /overlap/);
    const missingDir = await fetch(url + '/api/roots', { method: 'POST', headers, body: JSON.stringify({ path: path.join(base, 'nope') }) });
    assert.equal(missingDir.status, 400);
    const noPath = await fetch(url + '/api/roots', { method: 'POST', headers, body: '{}' });
    assert.equal(noPath.status, 400);

    // Removing a folder keeps its documents by default; ?purge=1 drops them with the folder.
    const removed = await (await fetch(url + '/api/roots/' + madeRoot.id, { method: 'DELETE', headers })).json();
    assert.equal(removed.ok, true);
    roots = await (await fetch(url + '/api/roots', { headers })).json();
    assert.equal(roots.roots.length, 2);
    page = await (await fetch(url + '/api/docs?q=extra', { headers })).json();
    assert.equal(page.total, 1, 'the documents stay by default, with their tags and notes');
    assert.ok(fs.existsSync(path.join(extra, 'extra.txt')), 'the file on disk is never touched');
    assert.equal((await fetch(url + '/api/roots/' + madeRoot.id, { method: 'DELETE', headers })).status, 404, 'removing twice says so');

    const remade = await (await fetch(url + '/api/roots', { method: 'POST', headers, body: JSON.stringify({ path: extra }) })).json();
    page = await (await fetch(url + '/api/docs?q=extra', { headers })).json();
    assert.equal(page.total, 1);
    const purged = await (await fetch(url + '/api/roots/' + remade.id + '?purge=1', { method: 'DELETE', headers })).json();
    assert.equal(purged.ok, true);
    page = await (await fetch(url + '/api/docs?q=extra', { headers })).json();
    assert.equal(page.total, 0, 'purge=1 drops the documents with the folder');
  } finally {
    if (child) { try { child.kill('SIGKILL'); } catch (e) { /* already gone */ } child = null; }
    fs.rmSync(base, { recursive: true, force: true });
  }
});
