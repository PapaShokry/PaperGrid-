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

test('Native naming: dry run, confirm, no overwrite, undo, saved schemes', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-native-naming-'));
  let child = null;
  try {
    const watch = path.join(base, 'watch');
    fs.mkdirSync(watch);
    fs.writeFileSync(path.join(watch, 'Alpha Report.TXT'), 'alpha text');
    fs.writeFileSync(path.join(watch, 'beta.txt'), 'beta text');
    fs.writeFileSync(path.join(watch, 'taken.txt'), 'already here');
    const legacy = path.join(base, 'legacy');
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, documents: [], roots: [] }));
    const data = path.join(base, 'native');
    const imported = spawnSync(bin, ['native-import', '--source', legacy, '--output', data], { encoding: 'utf8', timeout: 30000 });
    assert.equal(imported.status, 0, imported.stderr);
    const token = crypto.randomBytes(32).toString('hex');
    const tokenFile = path.join(base, 'token');
    fs.writeFileSync(tokenFile, token);
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const url = await new Promise((resolve, reject) => {
      child = spawn(bin, ['native-serve', '--data-dir', data, '--token-file', tokenFile, '--root', watch, '--allow-write'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; let err = '';
      const timer = setTimeout(() => reject(new Error('startup timed out ' + err)), 45000);
      child.stderr.on('data', (d) => { err += d; });
      child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { clearTimeout(timer); resolve('http://' + JSON.parse(out.trim()).address); } });
    });
    const api = async (method, p, body) => {
      const res = await fetch(url + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, json: await res.json() };
    };
    let docs = [];
    for (let i = 0; i < 80 && docs.length < 3; i++) { docs = (await api('GET', '/api/docs')).json.documents || []; if (docs.length < 3) await new Promise((r) => setTimeout(r, 100)); }
    assert.equal(docs.length, 3);
    const byName = (n) => docs.find((d) => d.name === n);
    const alpha = byName('Alpha Report.TXT'); const beta = byName('beta.txt'); const taken = byName('taken.txt');

    // Style options and the new tokens in the preview.
    assert.equal((await api('PATCH', '/api/settings', { naming: { caseStyle: 'lower', replaceSpaces: 'underscore', lowercaseExt: true } })).status, 200);
    assert.equal((await api('PATCH', '/api/settings', { naming: { caseStyle: 'shout' } })).status, 400);
    const prev = (await api('POST', '/api/naming/preview', { ids: [alpha.id, beta.id], template: '{original}_{counter:2}' })).json;
    assert.deepEqual(prev.items.map((i) => i.to), ['alpha_report_01.txt', 'beta_02.txt']);
    assert.ok(prev.variables.includes('counter'));
    assert.equal(fs.existsSync(path.join(watch, 'Alpha Report.TXT')), true, 'preview touched nothing');

    // Dry run plans without touching; a clash with an existing file is reported.
    const items = [{ id: alpha.id, to: prev.items[0].to, toFolder: '' }, { id: beta.id, to: 'taken.txt', toFolder: '' }];
    const dry = await api('POST', '/api/naming/apply', { items, dryRun: true });
    assert.equal(dry.status, 200);
    assert.deepEqual(dry.json.plan.map((p) => p.status), ['ok', 'conflict']);
    assert.equal(fs.existsSync(path.join(watch, 'Alpha Report.TXT')), true);

    // Without confirm nothing happens.
    assert.equal((await api('POST', '/api/naming/apply', { items })).status, 400);
    assert.equal(fs.existsSync(path.join(watch, 'Alpha Report.TXT')), true);

    // Confirmed: the clash is skipped, never overwritten.
    const applied = await api('POST', '/api/naming/apply', { items, confirm: true });
    assert.equal(applied.status, 200);
    assert.equal(applied.json.renamed, 1);
    assert.equal(applied.json.skipped.length, 1);
    assert.ok(applied.json.batchId);
    assert.equal(fs.existsSync(path.join(watch, 'alpha_report_01.txt')), true);
    assert.equal(fs.readFileSync(path.join(watch, 'taken.txt'), 'utf8'), 'already here');
    assert.equal(fs.existsSync(path.join(watch, 'beta.txt')), true);
    const batches = (await api('GET', '/api/naming/batches')).json.batches;
    assert.equal(batches[0].id, applied.json.batchId);
    assert.equal(batches[0].undone, false);

    // Undo: a dry run first, then the real thing; the file is back under its old name.
    const undoDry = await api('POST', '/api/naming/undo', { batchId: applied.json.batchId, dryRun: true });
    assert.equal(undoDry.json.plan[0].status, 'ok');
    assert.equal(fs.existsSync(path.join(watch, 'alpha_report_01.txt')), true);
    const undone = await api('POST', '/api/naming/undo', { batchId: applied.json.batchId });
    assert.equal(undone.json.restored, 1);
    assert.equal(fs.existsSync(path.join(watch, 'Alpha Report.TXT')), true);
    assert.equal(fs.existsSync(path.join(watch, 'alpha_report_01.txt')), false);
    assert.equal((await api('POST', '/api/naming/undo', { batchId: applied.json.batchId })).status, 409);
    assert.equal((await api('POST', '/api/naming/undo', { batchId: 'nope' })).status, 404);

    // Undo leaves a file alone when it was changed again after the rename.
    const second = (await api('POST', '/api/naming/apply', { items: [{ id: beta.id, to: 'gamma.txt', toFolder: '' }], confirm: true })).json;
    assert.equal(second.renamed, 1);
    assert.equal((await api('POST', '/api/docs/' + beta.id + '/rename', { name: 'delta.txt' })).status, 200);
    const left = (await api('POST', '/api/naming/undo', { batchId: second.batchId })).json;
    assert.equal(left.restored, 0);
    assert.equal(left.left.length, 1);
    assert.equal(fs.existsSync(path.join(watch, 'delta.txt')), true);

    // The same batch is undoable through the shared file journal, with the content hash checked.
    const third = (await api('POST', '/api/naming/apply', { items: [{ id: alpha.id, to: 'omega.txt', toFolder: '' }], confirm: true })).json;
    assert.equal(third.renamed, 1);
    assert.equal(third.opId, third.batchId);
    const shared = await api('POST', '/api/files/undo', { opId: third.opId });
    assert.equal(shared.status, 200);
    assert.equal(shared.json.undone.length, 1);
    assert.equal(fs.existsSync(path.join(watch, 'Alpha Report.TXT')), true);

    // Saved schemes: unknown tokens warn, duplicates refuse, default writes settings.naming.
    const made = await api('POST', '/api/naming/schemes', { name: 'Invoices', template: '{date}_{nope}_{title}', folderTemplate: '{year}' });
    assert.equal(made.status, 201);
    assert.match(made.json.warnings[0], /nope/);
    assert.equal((await api('POST', '/api/naming/schemes', { name: 'invoices', template: '{title}' })).status, 409);
    assert.equal((await api('POST', '/api/naming/schemes', { name: 'x' })).status, 400);
    const sid = made.json.scheme.id;
    assert.equal((await api('GET', '/api/naming/schemes')).json.schemes.length, 1);
    assert.equal((await api('POST', '/api/naming/schemes/' + sid + '/default')).status, 200);
    assert.equal((await api('GET', '/api/settings')).json.settings.naming.template, '{date}_{nope}_{title}');
    assert.equal((await api('DELETE', '/api/naming/schemes/' + sid)).status, 200);
    assert.equal((await api('DELETE', '/api/naming/schemes/' + sid)).status, 404);
  } finally {
    await stopChild(child);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
