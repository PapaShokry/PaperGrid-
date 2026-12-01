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

test('Native system routes: activity, jobs, engines, embed stats, learned suggestions, byte ranges', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-native-system-'));
  let child = null;
  try {
    const watch = path.join(base, 'watch');
    fs.mkdirSync(watch);
    for (let i = 1; i <= 8; i++) fs.writeFileSync(path.join(watch, 'acme-invoice-' + i + '.txt'), 'abcdefghij');
    fs.writeFileSync(path.join(watch, 'holiday-photos.md'), 'something else');
    fs.writeFileSync(path.join(watch, 'acme-invoice-new.txt'), 'abcdefghij');
    const legacy = path.join(base, 'legacy');
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, documents: [], roots: [] }));
    const data = path.join(base, 'native');
    assert.equal(spawnSync(bin, ['native-import', '--source', legacy, '--output', data], { encoding: 'utf8' }).status, 0);
    const token = crypto.randomBytes(32).toString('hex');
    const tokenFile = path.join(base, 'token');
    fs.writeFileSync(tokenFile, token);
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const url = await new Promise((resolve, reject) => {
      child = spawn(bin, ['native-serve', '--data-dir', data, '--token-file', tokenFile, '--root', watch, '--allow-write'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; let err = '';
      const timer = setTimeout(() => reject(new Error('startup timed out ' + err)), 10000);
      child.stderr.on('data', (d) => { err += d; });
      child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { clearTimeout(timer); resolve('http://' + JSON.parse(out.trim()).address); } });
    });
    const get = async (p, extra) => fetch(url + p, { headers: Object.assign({}, headers, extra || {}) });
    let docs = [];
    for (let i = 0; i < 60; i++) { docs = (await (await get('/api/docs')).json()).documents || []; if (docs.length >= 10) break; await new Promise((r) => setTimeout(r, 100)); }
    assert.equal(docs.length, 10);
    const invoices = docs.filter((d) => /^acme-invoice-\d\.txt$/.test(d.name));
    assert.equal(invoices.length, 8);

    // Activity lists edits, newest first, with the document name.
    for (const d of invoices) {
      const patched = await fetch(url + '/api/docs/' + d.id, { method: 'PATCH', headers, body: JSON.stringify({ docType: 'Invoice' }) });
      assert.equal(patched.status, 200);
    }
    const activity = (await (await get('/api/activity?limit=3')).json()).activity;
    assert.equal(activity.length, 3);
    assert.ok(activity[0].name.startsWith('acme-invoice-'));
    assert.match(activity[0].detail, /docType/);
    assert.ok(activity[0].docId && activity[0].at);

    // Rule suggestions learn from the labels just assigned.
    const suggested = (await (await get('/api/rules/suggest')).json()).suggestions;
    const rule = suggested.find((s) => s.name === 'Type Invoice');
    assert.ok(rule, 'a rule for the Invoice label is suggested');
    assert.equal(rule.actions.docType, 'Invoice');
    assert.equal(rule.evidence.labelled, 8);
    assert.ok(rule.conditions.length >= 1);

    // An unlabelled neighbour gets a document suggestion from its labelled siblings.
    const fresh = docs.find((d) => d.name === 'acme-invoice-new.txt');
    const sug = (await (await get('/api/docs/' + fresh.id + '/suggest')).json()).suggest;
    assert.equal(sug.docType, 'Invoice');
    const accepted = await (await fetch(url + '/api/docs/' + fresh.id + '/suggest/accept', { method: 'POST', headers, body: '{}' })).json();
    assert.equal(accepted.docType, 'Invoice');

    // Jobs, engines and embedding stats answer in the Node shapes.
    assert.ok(Array.isArray((await (await get('/api/jobs')).json()).jobs));
    const engines = (await (await get('/api/engines')).json()).engines;
    assert.deepEqual(Object.keys(engines).sort(), ['api', 'cli', 'tesseract', 'vlm', 'windows']);
    assert.equal(engines.vlm.available, false);
    assert.ok(engines.tesseract.reason);
    const stats = await (await get('/api/embed/stats')).json();
    assert.equal(stats.enabled, false);
    assert.equal(stats.documents, 0);
    assert.equal(stats.pending, 0);

    // Byte ranges on the raw file.
    const id = invoices[0].id;
    const whole = await get('/api/docs/' + id + '/raw');
    assert.equal(whole.status, 200);
    assert.equal(await whole.text(), 'abcdefghij');
    const mid = await get('/api/docs/' + id + '/raw', { Range: 'bytes=2-4' });
    assert.equal(mid.status, 206);
    assert.equal(mid.headers.get('content-range'), 'bytes 2-4/10');
    assert.equal(await mid.text(), 'cde');
    const tail = await get('/api/docs/' + id + '/raw', { Range: 'bytes=-3' });
    assert.equal(tail.status, 206);
    assert.equal(await tail.text(), 'hij');
    const open = await get('/api/docs/' + id + '/raw', { Range: 'bytes=8-' });
    assert.equal(await open.text(), 'ij');
    const past = await get('/api/docs/' + id + '/raw', { Range: 'bytes=50-' });
    assert.equal(past.status, 416);
    assert.equal(past.headers.get('content-range'), 'bytes */10');
  } finally {
    await stopChild(child);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
