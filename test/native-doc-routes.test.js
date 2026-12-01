'use strict';
// The Rust service's own document routes (get, patch, bulk, versions, history, version files) and
// the ops and model routes it took over from Node. Every case runs against the release binary over
// real HTTP, so a route that answers with the wrong status or shape fails here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawn, spawnSync } = require('child_process');
const { stopChild } = require('./helpers/stop');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-doc-routes-'));
  const legacy = path.join(base, 'legacy');
  fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, documents: [
    { id: 'a', name: 'تقرير سنوي.pdf', relPath: 'تقارير/تقرير سنوي.pdf', ext: '.pdf', kind: 'pdf',
      excerpt: 'تقرير سنوي عن المصروفات', summary: '', notes: '', tags: [], docType: 'Report', amount: 120,
      size: 12, mtime: 1767225600, sha256: 'sha-a', versions: [{ n: 1, sha256: 'v1' }, { n: 2, sha256: 'v2' }], rootId: 'r1' },
    { id: 'b', name: 'contract.docx', relPath: 'عقود/contract.docx', ext: '.docx', kind: 'doc',
      excerpt: '', summary: '', notes: '', tags: [], docType: 'Contract', size: 20, mtime: 1767312000, versions: [], rootId: 'r1' }
  ] }));
  const data = path.join(base, 'native');
  const imported = spawnSync(bin, ['native-import', '--source', legacy, '--output', data], { encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' });
  assert.equal(imported.status, 0, imported.stderr);
  const root = path.join(base, 'watched');
  fs.mkdirSync(root);
  const token = crypto.randomBytes(32).toString('hex');
  const tokenFile = path.join(base, 'token');
  fs.writeFileSync(tokenFile, token);
  return { base, data, root, tokenFile, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } };
}

async function startService(f, write) {
  const child = spawn(bin, ['native-serve', '--data-dir', f.data, '--token-file', f.tokenFile, '--root', f.root, ...(write ? ['--allow-write'] : [])], { stdio: ['ignore', 'pipe', 'pipe'] });
  const url = await new Promise((resolve, reject) => {
    let out = ''; let err = '';
    const timer = setTimeout(() => reject(new Error('startup timed out ' + err)), 10000);
    child.stderr.on('data', (d) => { err += d; });
    child.once('exit', (c) => { clearTimeout(timer); reject(new Error('exited ' + c + ' ' + err)); });
    child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { clearTimeout(timer); resolve('http://' + JSON.parse(out.trim()).address); } });
  });
  const stop = () => stopChild(child);
  return { url, stop };
}

test('Native document routes: get, patch, bulk, versions, history and version files', async () => {
  const f = fixture();
  let service;
  try {
    service = await startService(f, false);
    const readOnly = service;
    assert.equal((await fetch(readOnly.url + '/api/docs/a', { headers: f.headers })).status, 200, 'a read-only service still serves documents');
    assert.equal((await fetch(readOnly.url + '/api/docs/a', { method: 'PATCH', headers: f.headers, body: JSON.stringify({ notes: 'x' }) })).status, 403, 'a read-only service refuses edits');
    assert.equal((await fetch(readOnly.url + '/api/docs/bulk', { method: 'POST', headers: f.headers, body: JSON.stringify({ ids: ['a'], patch: { notes: 'x' } }) })).status, 403);
    await readOnly.stop();
    service = null;

    service = await startService(f, true);
    const url = service.url;
    const get = async (id) => (await fetch(url + '/api/docs/' + encodeURIComponent(id), { headers: f.headers })).json();

    const first = await get('a');
    assert.equal(first.id, 'a');
    assert.equal(first.name, 'تقرير سنوي.pdf');
    assert.equal(typeof first.revision, 'number');
    assert.equal(first.textAvailable, false, 'text is never smuggled into the record');
    const before = first.revision;

    const edited = await (await fetch(url + '/api/docs/a', { method: 'PATCH', headers: f.headers, body: JSON.stringify({ notes: 'ملاحظة من الواجهة', amount: 500 }) })).json();
    assert.equal(edited.notes, 'ملاحظة من الواجهة');
    assert.equal(edited.amount, 500);
    assert.ok(edited.revision > before, 'an edit bumps the revision');
    assert.equal((await get('a')).notes, 'ملاحظة من الواجهة', 'the edit is persisted, not just echoed');

    const versions = await (await fetch(url + '/api/docs/a/versions', { headers: f.headers })).json();
    assert.equal(versions.versions.length, 2);
    assert.equal(versions.versions[0].available, false, 'imported file versions are listed as unavailable rather than faked');
    assert.equal(typeof versions.current.size, 'number');

    const history = await (await fetch(url + '/api/docs/a/history', { headers: f.headers })).json();
    assert.ok(Array.isArray(history.history) && history.history.length >= 1, 'the edit left a history entry');
    assert.equal(history.history[0].after.notes, 'ملاحظة من الواجهة');

    const missingVersion = await fetch(url + '/api/docs/a/versions/1/file', { headers: f.headers });
    assert.equal(missingVersion.status, 404, 'an unavailable version file is a clean 404');
    assert.match((await missingVersion.json()).error, /not available/i);
    const restore = await fetch(url + '/api/docs/a/versions/1/restore', { method: 'POST', headers: f.headers, body: '{}' });
    assert.equal(restore.status, 501, 'restoring over the current file says it is not available yet');

    const bulk = await (await fetch(url + '/api/docs/bulk', { method: 'POST', headers: f.headers, body: JSON.stringify({ ids: ['a', 'b', 'gone'], patch: { docType: 'Report' }, addTags: ['مراجعة'] }) })).json();
    assert.equal(bulk.total, 3);
    assert.equal(bulk.changed, 2, 'unknown ids are counted in the total, never patched');
    const tagged = await get('a');
    assert.equal(tagged.tags.length, 1);
    assert.equal((await get('b')).tags.length, 1, 'the bulk bar reached both documents');

    assert.equal((await fetch(url + '/api/docs/bulk', { method: 'POST', headers: f.headers, body: JSON.stringify({ ids: [] }) })).status, 400, 'an empty selection is a clean 400');
    assert.equal((await fetch(url + '/api/docs/nope', { headers: f.headers })).status, 404);
    const bogus = (await fetch(url + '/api/docs/a/bogus', { headers: f.headers })).status;
    assert.ok([404, 405].includes(bogus), 'an unknown sub-route is refused, never answered as a file action: ' + bogus);
    assert.equal((await fetch(url + '/api/docs/nope/versions', { headers: f.headers })).status, 404);
    // Malformed JSON must never crash the service or change a record. Today it is read as an empty
    // patch and answers 200 with the unchanged document; 400 would be the better status (reported).
    const malformed = await fetch(url + '/api/docs/a', { method: 'PATCH', headers: f.headers, body: '{not json' });
    assert.ok([200, 400].includes(malformed.status), 'malformed JSON is answered, not a crash: ' + malformed.status);
    assert.equal((await get('a')).notes, 'ملاحظة من الواجهة', 'a malformed body changes nothing');
  } finally {
    if (service) await service.stop();
    // Best effort: background extraction children can hold library.sqlite for a moment on Windows (EBUSY); a leftover temp dir is harmless.
    try { fs.rmSync(f.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch (e) { if (e.code !== 'EBUSY') throw e; }
  }
});

test('Native ops and model routes: backup roundtrip, agent and debug surfaces, provider catalog', async () => {
  const f = fixture();
  const backups = path.join(f.base, 'backups');
  fs.mkdirSync(backups);
  let service;
  try {
    service = await startService(f, true);
    const url = service.url;
    const settings = await fetch(url + '/api/settings', { method: 'PATCH', headers: f.headers, body: JSON.stringify({ backup: { dir: backups, keep: 3 } }) });
    assert.equal(settings.status, 200, 'the backup folder can be set');

    const download = await fetch(url + '/api/backup/download', { headers: f.headers });
    assert.equal(download.status, 200);
    assert.match(download.headers.get('content-type') || '', /gzip/);
    const bundle = JSON.parse(zlib.gunzipSync(Buffer.from(await download.arrayBuffer())).toString());
    assert.equal(bundle.app, 'PaperGrid');
    assert.equal(bundle.documents.length, 2, 'the bundle carries every document');

    const local = await (await fetch(url + '/api/backup/local', { method: 'POST', headers: f.headers, body: '{}' })).json();
    assert.ok(local.file && fs.existsSync(local.file), 'a local backup lands on disk: ' + JSON.stringify(local));
    assert.ok(local.bytes > 0);
    const listed = await (await fetch(url + '/api/backup/local/list', { headers: f.headers })).json();
    assert.equal(listed.files.length, 1);
    assert.match(listed.files[0].name, /^papergrid-backup-.*\.json\.gz$/);
    const restored = await fetch(url + '/api/backup/restore-local', { method: 'POST', headers: f.headers, body: JSON.stringify({ path: local.file }) });
    assert.equal(restored.status, 200, 'restoring the backup just written succeeds: ' + (await restored.text()));
    const notBackup = path.join(f.base, 'random.json.gz');
    fs.writeFileSync(notBackup, 'x');
    const refused = await fetch(url + '/api/backup/restore-local', { method: 'POST', headers: f.headers, body: JSON.stringify({ path: notBackup }) });
    assert.equal(refused.status, 400, 'a file that is not a PaperGrid backup is refused');
    assert.match((await refused.json()).error, /not a PaperGrid backup/i);
    assert.equal((await fetch(url + '/api/drive/auth-url', { method: 'POST', headers: f.headers, body: '{}' })).status, 400, 'Drive says the client id and secret are missing instead of failing silently');

    const agent = await (await fetch(url + '/api/agent/status', { headers: f.headers })).json();
    assert.equal(agent.hasToken, false, 'no token is reported before one is made');
    assert.match(agent.stdio.command, /pgcore(\.exe)?$/);
    assert.deepEqual(agent.stdio.args.slice(0, 1), ['native-mcp']);
    assert.equal(agent.remote.listening, false);
    const audit = await (await fetch(url + '/api/agent/log', { headers: f.headers })).json();
    assert.ok(Array.isArray(audit.entries), 'the audit log answers with entries');

    const log = await (await fetch(url + '/api/debug/log?n=20', { headers: f.headers })).json();
    assert.ok(Array.isArray(log.entries));
    const clientError = await fetch(url + '/api/debug/client-error', { method: 'POST', headers: f.headers, body: JSON.stringify({ message: 'boom', source: 'ui' }) });
    assert.equal(clientError.status, 200, 'a UI error report is accepted');
    const diag = await fetch(url + '/api/debug/diagnostics', { headers: f.headers });
    assert.equal(diag.status, 200);
    assert.match(diag.headers.get('content-type') || '', /text\/plain/);
    assert.ok((await diag.text()).length > 0, 'diagnostics carry text');

    const providers = await (await fetch(url + '/api/providers', { headers: f.headers })).json();
    assert.ok(Array.isArray(providers.providers) && providers.providers.length > 3);
    assert.ok(providers.providers.some((p) => p.local === true && p.id === 'ollama'), 'the local provider is in the catalog');
    const requests = await (await fetch(url + '/api/ai/requests', { headers: f.headers })).json();
    assert.ok(Array.isArray(requests.requests));
    const ollama = await (await fetch(url + '/api/ollama/status', { headers: f.headers })).json();
    assert.equal(ollama.running, false, 'no Ollama in this sandbox');
    assert.equal(typeof ollama.host, 'string');
    assert.ok(Array.isArray(ollama.catalog), 'the model catalog comes back even when Ollama is down');
    assert.match(String(ollama.error || ''), /not running/i);
    await service.stop();
    service = null;

    service = await startService(f, false);
    const readOnly = service.url;
    // A provider test is not a store write, so read-only does not block it; with no provider
    // configured it answers 422 and says why instead of hanging on a network call.
    const testAi = await fetch(readOnly + '/api/settings/test-ai', { method: 'POST', headers: f.headers, body: '{}' });
    assert.equal(testAi.status, 422);
    const testAiBody = await testAi.json();
    assert.equal(testAiBody.ok, false);
    assert.ok(String(testAiBody.error || '').length > 0, 'the provider test explains itself');
    assert.equal((await fetch(readOnly + '/api/backup/local', { method: 'POST', headers: f.headers, body: '{}' })).status, 403);
    assert.equal((await fetch(readOnly + '/api/docs/a/ocr', { method: 'POST', headers: f.headers, body: '{}' })).status, 403, 'a read-only service refuses a model job');
    assert.equal((await fetch(readOnly + '/api/debug/diagnostics', { headers: f.headers })).status, 200, 'diagnostics stay readable');
  } finally {
    if (service) await service.stop();
    // Best effort: background extraction children can hold library.sqlite for a moment on Windows (EBUSY); a leftover temp dir is harmless.
    try { fs.rmSync(f.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch (e) { if (e.code !== 'EBUSY') throw e; }
  }
});
