'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');
const { stopChild } = require('./helpers/stop');

test('Native document routes: one document, edits with registry creation, bulk edits, versions and history', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-native-docs-'));
  let child;
  try {
    const watch = path.join(base, 'watch');
    fs.mkdirSync(watch);
    fs.writeFileSync(path.join(watch, 'report.txt'), 'quarterly report body');
    fs.writeFileSync(path.join(watch, 'note.md'), '# a note');
    // The service opens an existing library, so seed one from an empty legacy library first.
    const legacy = path.join(base, 'legacy');
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, documents: [], roots: [] }));
    const data = path.join(base, 'native');
    const imported = spawnSync(bin, ['native-import', '--source', legacy, '--output', data], { encoding: 'utf8' });
    assert.equal(imported.status, 0, imported.stderr);
    const token = crypto.randomBytes(32).toString('hex');
    const tokenFile = path.join(base, 'token');
    fs.writeFileSync(tokenFile, token);
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const start = () => new Promise((resolve, reject) => {
      const proc = spawn(bin, ['native-serve', '--data-dir', data, '--token-file', tokenFile, '--root', watch, '--allow-write'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; let err = '';
      const timer = setTimeout(() => reject(new Error('startup timed out ' + err)), 10000);
      proc.stderr.on('data', (d) => { err += d; });
      proc.once('exit', (c) => { clearTimeout(timer); reject(new Error('exited ' + c + ' ' + err)); });
      proc.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { clearTimeout(timer); resolve({ proc, url: 'http://' + JSON.parse(out.trim()).address }); } });
    });
    const stop = () => new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGKILL'); });
    let running = await start();
    child = running.proc;
    let url = running.url;

    const docs = await (await fetch(url + '/api/docs', { headers })).json();
    const report = docs.documents.find((d) => d.name === 'report.txt');
    const note = docs.documents.find((d) => d.name === 'note.md');
    assert.ok(report && note, 'both scanned files are documents');

    // One document, flattened with its revision, and honest about text access.
    const one = await (await fetch(url + '/api/docs/' + report.id, { headers })).json();
    assert.equal(one.name, 'report.txt');
    assert.equal(typeof one.revision, 'number');
    assert.equal(one.text, null);
    assert.equal(one.textAvailable, false);
    const missing = await fetch(url + '/api/docs/nope', { headers });
    assert.equal(missing.status, 404);

    // An edit creates registry entries the way the Node store does and reads loose values.
    const edited = await fetch(url + '/api/docs/' + report.id, {
      method: 'PATCH', headers,
      body: JSON.stringify({ correspondent: 'Acme Corp', docType: 'Report', tags: 'quarterly, finance', docDate: '04/03/2026', amount: '1,234.50 EGP', summary: 'Q1', unknownKey: 'ignored' })
    });
    assert.equal(edited.status, 200);
    const patched = await edited.json();
    assert.equal(patched.correspondent, 'Acme Corp');
    assert.equal(patched.docType, 'Report');
    assert.deepEqual(patched.tags, ['quarterly', 'finance']);
    assert.ok(patched.docDate.startsWith('2026-03-04T00:00:00'), 'DD/MM/YYYY became ISO');
    assert.equal(patched.amount, 1234.5);
    assert.equal(patched.summary, 'Q1');
    const correspondents = await (await fetch(url + '/api/registries/correspondents', { headers })).json();
    assert.ok(correspondents.entries.some((e) => e.name === 'Acme Corp'), 'the correspondent joined the registry');

    // A second edit in another case reuses the entry and keeps its spelling.
    const again = await (await fetch(url + '/api/docs/' + note.id, {
      method: 'PATCH', headers, body: JSON.stringify({ correspondent: 'acme corp', tags: ['finance', 'internal'] })
    })).json();
    assert.equal(again.correspondent, 'Acme Corp');
    assert.deepEqual(again.tags, ['finance', 'internal']);
    const correspondentsAfter = await (await fetch(url + '/api/registries/correspondents', { headers })).json();
    assert.equal(correspondentsAfter.entries.filter((e) => e.name.toLowerCase() === 'acme corp').length, 1, 'no duplicate entry');

    // The bulk bar edits both documents and adds and removes tags.
    const bulk = await (await fetch(url + '/api/docs/bulk', {
      method: 'POST', headers,
      body: JSON.stringify({ ids: [report.id, note.id, 'ghost'], patch: { docType: 'Filing' }, addTags: ['shared'], removeTags: ['internal'] })
    })).json();
    assert.equal(bulk.total, 3);
    assert.equal(bulk.changed, 2, 'the ghost id is skipped');
    const reportAfter = await (await fetch(url + '/api/docs/' + report.id, { headers })).json();
    assert.equal(reportAfter.docType, 'Filing');
    assert.ok(reportAfter.tags.includes('shared'));
    const noteAfter = await (await fetch(url + '/api/docs/' + note.id, { headers })).json();
    assert.ok(!noteAfter.tags.includes('internal'), 'the removed tag is gone');

    // Versions: the service extracts scanned text in the background, so the stored bytes appear
    // without a CLI run; the CLI extraction below is then an idempotent no-op.
    let versions;const vdeadline=Date.now()+20000;
    while(Date.now()<vdeadline){versions=await (await fetch(url+'/api/docs/'+report.id+'/versions',{headers})).json();if(versions.versions.length===1)break;await new Promise(r=>setTimeout(r,150));}
    assert.equal(versions.versions.length,1,'background extraction stored the current content');
    assert.equal(versions.versions[0].n,1);
    assert.equal(typeof versions.current.size,'number');
    // Extraction owns the library, so the service steps aside for it and starts again.
    await stop();
    const extracted = spawnSync(bin, ['native-extract', '--data-dir', data, '--path', path.join(watch, 'report.txt')], { encoding: 'utf8' });
    assert.equal(extracted.status, 0, extracted.stderr);
    running = await start();
    child = running.proc;
    url = running.url;
    versions = await (await fetch(url + '/api/docs/' + report.id + '/versions', { headers })).json();
    assert.equal(versions.versions.length, 1);
    assert.equal(versions.versions[0].n, 1);
    assert.equal(versions.versions[0].available, true);
    const withText = await (await fetch(url + '/api/docs/' + report.id, { headers })).json();
    assert.equal(withText.textAvailable, true, 'extraction made the text readable');
    assert.equal(withText.text, 'quarterly report body');
    const file = await fetch(url + '/api/docs/' + report.id + '/versions/1/file', { headers });
    assert.equal(file.status, 200);
    assert.match(file.headers.get('content-type'), /text\/plain/);
    assert.equal(await file.text(), 'quarterly report body');
    const noVersion = await fetch(url + '/api/docs/' + report.id + '/versions/9/file', { headers });
    assert.equal(noVersion.status, 404);
    const restore = await fetch(url + '/api/docs/' + report.id + '/versions/1/restore', { method: 'POST', headers, body: '{}' });
    assert.equal(restore.status, 501, 'restoring over the current file is honestly unsupported');

    // History reads through the alias route.
    const history = await (await fetch(url + '/api/docs/' + report.id + '/history', { headers })).json();
    assert.ok(Array.isArray(history.history));
    assert.ok(history.history.length >= 2, 'scan and edits were recorded');
  } finally {
    await stopChild(child);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
