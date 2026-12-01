'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');

test('Native apps routes: reminders, tokens, duplicates, naming, charts and webhooks', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-native-apps-'));
  let child;
  try {
    const watch = path.join(base, 'watch');
    fs.mkdirSync(watch);
    fs.writeFileSync(path.join(watch, 'alpha.txt'), 'identical body');
    fs.writeFileSync(path.join(watch, 'beta.txt'), 'identical body');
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

    // Reminders: the read side answers, writes say they are not available yet.
    const reminders = await (await fetch(url + '/api/reminders', { headers })).json();
    assert.deepEqual(reminders.items, []);
    const docs = await (await fetch(url + '/api/docs', { headers })).json();
    const alpha = docs.documents.find((d) => d.name === 'alpha.txt');
    const beta = docs.documents.find((d) => d.name === 'beta.txt');
    const addReminder = await fetch(url + '/api/docs/' + alpha.id + '/reminders', { method: 'POST', headers, body: JSON.stringify({ at: '2026-12-25' }) });
    assert.equal(addReminder.status, 501);
    const ack = await fetch(url + '/api/reminders/ack', { method: 'POST', headers, body: JSON.stringify({ docId: alpha.id, key: 'exp:x' }) });
    assert.equal(ack.status, 501);

    // Tokens: created once, listed publicly without the hash, deleted.
    const made = await (await fetch(url + '/api/tokens', { method: 'POST', headers, body: JSON.stringify({ name: 'sync', scope: 'write' }) })).json();
    assert.ok(made.token.startsWith('pg_'));
    assert.equal(made.entry.prefix, made.token.slice(0, 7));
    assert.equal(made.entry.scope, 'write');
    const listed = await (await fetch(url + '/api/tokens', { headers })).json();
    assert.equal(listed.tokens.length, 1);
    assert.equal(listed.tokens[0].name, 'sync');
    assert.ok(!('hash' in listed.tokens[0]), 'the hash never leaves the service');
    const deleted = await (await fetch(url + '/api/tokens/' + made.entry.id, { method: 'DELETE', headers })).json();
    assert.equal(deleted.ok, true);
    assert.equal((await (await fetch(url + '/api/tokens', { headers })).json()).tokens.length, 0);

    // Duplicates need content hashes, which extraction writes; scan alone groups nothing.
    let dups = await (await fetch(url + '/api/duplicates', { headers })).json();
    assert.equal(dups.groups.length, 0, 'unhashed documents are skipped like the Node engine');
    await stop();
    for (const f of ['alpha.txt', 'beta.txt']) {
      const ex = spawnSync(bin, ['native-extract', '--data-dir', data, '--path', path.join(watch, f)], { encoding: 'utf8' });
      assert.equal(ex.status, 0, ex.stderr);
    }
    running = await start();
    child = running.proc;
    url = running.url;
    dups = await (await fetch(url + '/api/duplicates', { headers })).json();
    assert.equal(dups.groups.length, 1);
    assert.equal(dups.groups[0].reason, 'Same content in one folder under different names');
    assert.equal(dups.groups[0].files.filter((f) => f.keep).length, 1, 'exactly one keeper');
    assert.equal(dups.summary.extraCopies, 1);
    // Trashing the whole group is refused; one copy goes.
    const both = await (await fetch(url + '/api/duplicates/trash', { method: 'POST', headers, body: JSON.stringify({ ids: [alpha.id, beta.id] }) })).json();
    assert.equal(both.trashed, 0);
    assert.equal(both.refused.length, 2);
    assert.match(both.refused[0].reason, /at least one copy/);
    const one = await (await fetch(url + '/api/duplicates/trash', { method: 'POST', headers, body: JSON.stringify({ ids: [beta.id] }) })).json();
    assert.equal(one.trashed, 1);
    assert.equal(fs.existsSync(path.join(watch, 'beta.txt')), false, 'the copy moved to the trash');

    // Naming: a template preview proposes names, and apply performs the renames.
    const remaining = await (await fetch(url + '/api/docs', { headers })).json();
    const live = remaining.documents.find((d) => d.name === 'alpha.txt');
    const preview = await (await fetch(url + '/api/naming/preview', { method: 'POST', headers, body: JSON.stringify({ ids: [live.id], template: '{date}_{name}' }) })).json();
    assert.equal(preview.items.length, 1);
    assert.match(preview.items[0].to, /^\d{4}-\d{2}-\d{2}_alpha\.txt$/);
    assert.equal(preview.items[0].note, '', 'no AI note unless asked');
    assert.ok(preview.variables.includes('correspondent'));
    const applied = await (await fetch(url + '/api/naming/apply', { method: 'POST', headers, body: JSON.stringify({ items: [{ id: live.id, to: preview.items[0].to, toFolder: preview.items[0].toFolder }] }) })).json();
    assert.equal(applied.renamed, 1);
    assert.deepEqual(applied.failed, []);
    assert.ok(fs.existsSync(path.join(watch, preview.items[0].to)), 'the file was renamed on disk');
    const askedAi = await (await fetch(url + '/api/naming/preview', { method: 'POST', headers, body: JSON.stringify({ ids: [live.id], template: '{title}', useAI: true }) })).json();
    assert.match(askedAi.items[0].note, /not available in the native engine/);

    // Charts: defaults seed on first read, data computes, the AI route says no.
    const charts = await (await fetch(url + '/api/charts', { headers })).json();
    assert.equal(charts.charts.length, 6);
    assert.equal(charts.overview.documents >= 1, true);
    const computed = await (await fetch(url + '/api/charts/data', { method: 'POST', headers, body: JSON.stringify({ spec: { groupBy: 'ext', metric: 'count' } }) })).json();
    assert.deepEqual(computed.rows, [{ key: 'txt', label: 'txt', count: 1, value: 1 }]);
    const aiChart = await fetch(url + '/api/charts/ai', { method: 'POST', headers, body: JSON.stringify({ prompt: 'documents per month' }) });
    assert.equal(aiChart.status, 422);
    const chart = await (await fetch(url + '/api/charts', { method: 'POST', headers, body: JSON.stringify({ name: 'Mine', type: 'bar', spec: { groupBy: 'docType' } }) })).json();
    const updated = await (await fetch(url + '/api/charts/' + chart.id, { method: 'PATCH', headers, body: JSON.stringify({ name: 'Renamed' }) })).json();
    assert.equal(updated.name, 'Renamed');
    assert.equal(updated.auto, false);
    await (await fetch(url + '/api/charts/' + chart.id, { method: 'DELETE', headers })).json();
    assert.ok(!(await (await fetch(url + '/api/charts', { headers })).json()).charts.some((c) => c.id === chart.id));

    // Webhooks: stored with the secret masked, delivery honestly unsupported.
    const hook = await (await fetch(url + '/api/webhooks', { method: 'POST', headers, body: JSON.stringify({ url: 'https://example.com/hook', secret: 's3cr3t' }) })).json();
    assert.equal(hook.secret, '********');
    const hooks = await (await fetch(url + '/api/webhooks', { headers })).json();
    assert.deepEqual(hooks.recent, []);
    const patched = await (await fetch(url + '/api/webhooks/' + hook.id, { method: 'PATCH', headers, body: JSON.stringify({ secret: '********', name: 'Hook' }) })).json();
    assert.equal(patched.name, 'Hook', 'the masked secret is not written back');
    const send = await fetch(url + '/api/webhooks/' + hook.id + '/send', { method: 'POST', headers, body: '{}' });
    assert.equal(send.status, 501);
    const gone = await (await fetch(url + '/api/webhooks/' + hook.id, { method: 'DELETE', headers })).json();
    assert.equal(gone.ok, true);
  } finally {
    if (child) child.kill('SIGKILL');
    fs.rmSync(base, { recursive: true, force: true });
  }
});
