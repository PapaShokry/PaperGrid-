'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');
const cli = (...args) => { const r = spawnSync(bin, args, { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('native service model routes: providers, Ollama, tests, queue-backed summary/metadata/embeddings, Ask, one call at a time', { timeout: 120000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-models-http-'));
  let child; let server;
  const seen = []; let active = 0; let maxActive = 0; const unloads = []; let pullDone = false;
  try {
    server = http.createServer((req, res) => {
      let b = ''; req.on('data', (d) => { b += d; });
      req.on('end', () => {
        const u = req.url; const j = b ? JSON.parse(b) : {};
        const json = (o, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (u === '/api/version') return json({ version: '0.99' });
        if (u === '/api/tags') return json({ models: [{ name: 'qwen2.5:3b', size: 1900000000, details: { family: 'qwen2', parameter_size: '3B' } }] });
        if (u === '/api/ps') return json({ models: [] });
        if (u === '/api/pull') { res.writeHead(200); res.write(JSON.stringify({ status: 'pulling', total: 100, completed: 50 }) + '\n'); return setTimeout(() => { pullDone = true; res.end(JSON.stringify({ status: 'success' }) + '\n'); }, 300); }
        if (u === '/api/delete') return json({});
        if (u === '/api/generate' || u === '/api/embed') { unloads.push(j); return json({}); }
        if (u === '/v1/models') return json({ data: [{ id: 'm-b' }, { id: 'm-a' }] });
        active++; maxActive = Math.max(maxActive, active); seen.push(u);
        setTimeout(() => {
          active--;
          if (u === '/v1/embeddings') return json({ data: [{ embedding: [1, 0, 0] }] });
          const content = JSON.stringify(j.messages[0].content);
          if (content.includes('image_url')) return json({ choices: [{ message: { content: 'نص من الصورة' } }] });
          if (content.includes('JSON object')) return json({ choices: [{ message: { content: 'Here: {"docType":"Invoice","amount":42.5,"docDate":"2026-01-31","bogus":1}' } }] });
          if (content.includes('Excerpts:')) return json({ choices: [{ message: { content: 'الجواب [1]' } }] });
          return json({ choices: [{ message: { content: 'ملخص التقرير' } }] });
        }, 80);
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const mock = 'http://127.0.0.1:' + server.address().port;

    // library with one extracted text document, prepared before the service owns it
    const root = path.join(base, 'files'); fs.mkdirSync(root);
    const file = path.join(root, 'تقرير.txt'); fs.writeFileSync(file, 'تقرير الكهرباء لشهر يناير المبلغ 42.5');
    const legacy = path.join(base, 'legacy'); fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, documents: [{ id: 'doc-1', path: file, name: 'تقرير.txt', relPath: 'تقرير.txt', versions: [{ n: 1, sha256: 'old' }] }] }));
    const data = path.join(base, 'native');
    cli('native-import', '--source', legacy, '--output', data);
    cli('native-scan', '--data-dir', data, '--root', root);
    cli('native-extract', '--data-dir', data, '--path', file);

    const token = crypto.randomBytes(32).toString('hex'); const tokenFile = path.join(base, 'token'); fs.writeFileSync(tokenFile, token);
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    child = spawn(bin, ['native-serve', '--data-dir', data, '--token-file', tokenFile, '--root', root, '--allow-write'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const url = await new Promise((resolve, reject) => {
      let out = ''; let err = ''; const timer = setTimeout(() => reject(new Error('startup timed out ' + err)), 15000);
      child.stderr.on('data', (d) => { err += d; });
      child.once('exit', (c) => { clearTimeout(timer); reject(new Error('exited ' + c + ' ' + err)); });
      child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { clearTimeout(timer); resolve('http://' + JSON.parse(out.trim()).address); } });
    });
    const api = async (method, p, body) => { const r = await fetch(url + p, { method, headers, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() }; };

    // providers and model listing
    const prov = await api('GET', '/api/providers');
    assert.ok(prov.body.providers.length >= 15 && prov.body.providers.some((p) => p.id === 'google-ai-studio'));
    const listed = await api('POST', '/api/providers/models', { baseUrl: mock + '/v1' });
    assert.deepEqual(listed.body, { ok: true, models: ['m-a', 'm-b'] });
    assert.equal((await api('POST', '/api/providers/models', { baseUrl: 'http://example.com/v1' })).body.ok, false, 'cleartext remote hosts are refused');

    // Ollama
    assert.equal((await api('POST', '/api/ollama/host', { host: mock })).body.host, mock);
    const st = await api('GET', '/api/ollama/status');
    assert.equal(st.body.running, true); assert.equal(st.body.models[0].name, 'qwen2.5:3b'); assert.ok(st.body.catalog.length >= 6);
    assert.equal((await api('POST', '/api/ollama/pull', { model: 'bad name!' })).status, 400);
    assert.equal((await api('POST', '/api/ollama/pull', { model: 'tiny:1b' })).status, 202);
    for (let i = 0; i < 40 && !pullDone; i++) await sleep(100);
    await sleep(300);
    const after = await api('GET', '/api/ollama/status');
    assert.equal(after.body.pulls.find((p) => p.model === 'tiny:1b').done, true);
    assert.equal((await api('POST', '/api/ollama/delete', { model: 'tiny:1b' })).body.ok, true);
    for (const slot of ['ai', 'vlm', 'embed']) assert.equal((await api('POST', '/api/ollama/use', { model: 'qwen2.5:3b', as: slot })).body.slot, slot);
    const settings = (await api('GET', '/api/settings')).body.settings;
    assert.equal(settings.ai.baseUrl, mock + '/v1'); assert.equal(settings.ai.apiKey, '', 'keys are never returned');
    assert.equal((await api('POST', '/api/ollama/use', { model: 'x', as: 'nope' })).status, 400);

    // Settings tests
    assert.deepEqual(Object.keys((await api('POST', '/api/settings/test-ai')).body).sort(), ['model', 'ok', 'reply']);
    assert.equal((await api('POST', '/api/settings/test-vlm')).body.ok, true);
    const emb = await api('POST', '/api/settings/test-embed'); assert.equal(emb.body.dimensions, 3);

    // per-document queue-backed actions answer with the updated document
    const sum = await api('POST', '/api/docs/doc-1/summarize'); assert.equal(sum.status, 200, JSON.stringify(sum.body));
    assert.equal(sum.body.ok, true); assert.equal(sum.body.doc.summary, 'ملخص التقرير');
    const enr = await api('POST', '/api/docs/doc-1/enrich'); assert.equal(enr.status, 200, JSON.stringify(enr.body));
    assert.equal(enr.body.doc.docType, 'Invoice'); assert.equal(enr.body.doc.amount, 42.5); assert.equal(enr.body.doc.docDate, '2026-01-31'); assert.equal(enr.body.doc.bogus, undefined);
    assert.equal((await api('POST', '/api/docs/doc-1/ocr')).status, 422, 'a text file is not an image or scanned PDF');
    assert.equal((await api('POST', '/api/docs/missing/summarize')).status, 404);

    // batch embedding then Ask
    assert.equal((await api('POST', '/api/batch/embed', {})).status, 202);
    let emb2 = null;
    for (let i = 0; i < 60; i++) { await sleep(150); const r = await api('GET', '/api/ai/requests'); emb2 = r.body.requests.filter((q) => q.kind === 'embed' && q.status === 'ok'); if (emb2.length >= 2) break; }
    await sleep(500);
    const ask = await api('POST', '/api/ask', { question: 'كم المبلغ؟' });
    assert.equal(ask.status, 200, JSON.stringify(ask.body));
    assert.equal(ask.body.answer, 'الجواب [1]'); assert.equal(ask.body.sources[0].id, 'doc-1');
    assert.equal((await api('POST', '/api/v1/ask', { question: 'كم المبلغ؟' })).body.answer, 'الجواب [1]');

    // live request list, strictly one provider call at a time, models released after the queue drained
    const reqs = (await api('GET', '/api/ai/requests')).body.requests;
    for (const kind of ['ai', 'vlm', 'embed']) assert.ok(reqs.some((q) => q.kind === kind), kind);
    assert.ok(!JSON.stringify(reqs).includes('تقرير الكهرباء'), 'no document text in the request log');
    assert.equal(maxActive, 1, 'model calls never overlap');
    for (let i = 0; i < 40 && !unloads.length; i++) await sleep(150);
    assert.ok(unloads.some((u) => u.keep_alive === 0 && u.model === 'qwen2.5:3b'), 'Ollama model released when the queue drains');
    const v1 = await api('GET', '/api/v1/docs?limit=5'); assert.equal(v1.body.docs[0].id, 'doc-1');
  } finally {
    if (child) { const ended = new Promise((r) => child.once('exit', r)); child.kill(); await Promise.race([ended, sleep(3000)]); }
    if (server) { server.closeAllConnections && server.closeAllConnections(); server.close(); }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
