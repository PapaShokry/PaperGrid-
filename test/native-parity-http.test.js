'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');

test('Native service serves settings, schema, the document query, CSV export and refuses writes when read-only', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-native-parity-http-'));
  let child;
  try {
    const legacy = path.join(base, 'legacy');
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, documents: [
      { id: 'a', name: 'فاتورة الكهرباء.pdf', relPath: 'فواتير/فاتورة الكهرباء.pdf', ext: '.pdf', kind: 'pdf',
        excerpt: 'كهرباء يناير', summary: '', notes: '', tags: [], docType: 'Invoice', amount: 250, size: 10,
        mtime: 1767225600, versions: [{ n: 1 }], rootId: 'r1' },
      { id: 'b', name: 'عقد.docx', relPath: 'عقود/عقد.docx', ext: '.docx', kind: 'doc', excerpt: '',
        summary: '', notes: '', tags: [], docType: 'Contract', size: 20, mtime: 1767312000, versions: [], rootId: 'r1' }
    ] }));
    const data = path.join(base, 'native');
    const imported = spawnSync(bin, ['native-import', '--source', legacy, '--output', data], { encoding: 'utf8' });
    assert.equal(imported.status, 0, imported.stderr);
    const root = path.join(base, 'watched');
    fs.mkdirSync(root);
    const token = crypto.randomBytes(32).toString('hex');
    const tokenFile = path.join(base, 'token');
    fs.writeFileSync(tokenFile, token);
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const start = async (write) => {
      child = spawn(bin, ['native-serve', '--data-dir', data, '--token-file', tokenFile, '--root', root, ...(write ? ['--allow-write'] : [])], { stdio: ['ignore', 'pipe', 'pipe'] });
      return new Promise((resolve, reject) => {
        let out = ''; let err = '';
        const timer = setTimeout(() => reject(new Error('startup timed out ' + err)), 10000);
        child.stderr.on('data', (d) => { err += d; });
        child.once('exit', (c) => { clearTimeout(timer); reject(new Error('exited ' + c + ' ' + err)); });
        child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { clearTimeout(timer); resolve('http://' + JSON.parse(out.trim()).address); } });
      });
    };
    const stop = async () => { const ended = new Promise((r) => child.once('exit', r)); child.kill(); await ended; child = null; };

    let url = await start(false);
    assert.equal((await fetch(url + '/api/settings')).status, 401, 'every route needs the token');
    let settings = await (await fetch(url + '/api/settings', { headers })).json();
    assert.equal(settings.settings.port, 8737);
    assert.equal(settings.revision, 1);
    assert.equal((await fetch(url + '/api/settings', { method: 'PATCH', headers, body: JSON.stringify({ watch: false }) })).status, 403, 'a read-only service refuses settings writes');
    const schema = await (await fetch(url + '/api/schema', { headers })).json();
    assert.equal(schema.fields.length, 17);
    assert.equal(schema.views.length, 2);
    const page = await (await fetch(url + '/api/docs?q=' + encodeURIComponent('فاتوره'), { headers })).json();
    assert.equal(page.total, 1);
    assert.equal(page.docs[0].id, 'a');
    assert.equal(page.documents[0].id, 'a', 'the native key stays available');
    const filtered = await (await fetch(url + '/api/docs?filters=' + encodeURIComponent(JSON.stringify([{ field: 'docType', op: 'is', value: 'contract' }])), { headers })).json();
    assert.equal(filtered.docs[0].id, 'b');
    const csv = await fetch(url + '/api/export.csv?fields=name,amount', { headers });
    assert.match(csv.headers.get('content-type'), /text\/csv/);
    // Response.text() strips a byte order mark, so the raw bytes are what prove Excel gets one.
    const csvBytes = Buffer.from(await csv.arrayBuffer());
    assert.deepEqual([...csvBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const csvText = csvBytes.toString('utf8');
    assert.ok(csvText.includes('Name,Amount'));
    assert.ok(csvText.includes('فاتورة الكهرباء.pdf'));
    const folders = await (await fetch(url + '/api/folders?rootId=r1', { headers })).json();
    assert.deepEqual(folders.folders.map((f) => f.path), ['عقود', 'فواتير']);
    const stats = await (await fetch(url + '/api/stats', { headers })).json();
    assert.equal(stats.documents, 2);
    await stop();

    url = await start(true);
    const made = await fetch(url + '/api/registries/tags', { method: 'POST', headers, body: JSON.stringify({ name: 'Bills' }) });
    assert.equal(made.status, 201);
    const tag = await made.json();
    assert.equal(tag.created, true);
    const saved = await (await fetch(url + '/api/settings', { method: 'PATCH', headers, body: JSON.stringify({ revision: 1, watch: false, ai: { apiKey: 'sk-must-not-come-back' } }) })).json();
    assert.equal(saved.revision, 2);
    assert.equal(saved.settings.ai.apiKey, '');
    assert.ok(!JSON.stringify(saved).includes('sk-must-not-come-back'));
    assert.equal((await fetch(url + '/api/settings', { method: 'PATCH', headers, body: JSON.stringify({ revision: 1, watch: true }) })).status, 409, 'a stale settings write is refused');
    const rule = await (await fetch(url + '/api/rules', { method: 'POST', headers, body: JSON.stringify({
      name: 'Invoices', conditions: [{ field: 'ext', op: 'is', value: 'pdf' }], actions: { docType: 'Invoice', addTags: ['bills'] }
    }) })).json();
    const plan = await (await fetch(url + '/api/rules/plan', { method: 'POST', headers, body: '{}' })).json();
    assert.equal(plan.changed, 1);
    assert.equal(plan.items[0].id, 'a');
    assert.deepEqual(plan.items[0].patch.tags, ['bills'], 'a plan carries the merged tag list the edit path stores');
    assert.equal(plan.items[0].revision, 0);
    assert.equal((await fetch(url + '/api/rules/' + rule.id, { method: 'DELETE', headers })).status, 200);
    assert.equal((await fetch(url + '/api/fields/name', { method: 'DELETE', headers })).status, 400, 'built-in fields stay');
    assert.equal((await fetch(url + '/api/registries/tags/' + tag.entry.id, { method: 'DELETE', headers })).status, 200);
    await stop();
  } finally {
    // A failed assertion must never leave the service running and the test hanging.
    if (child) { try { child.kill('SIGKILL'); } catch (e) { /* already gone */ } child = null; }
    fs.rmSync(base, { recursive: true, force: true });
  }
});
