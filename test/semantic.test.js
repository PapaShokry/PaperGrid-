'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');
const { Jobs, Indexer } = require('../src/indexer');
const { createApp } = require('../src/server');
const { chunkText } = require('../src/embed');
const { normalize } = require('../src/search');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const TRANSCRIPT = 'عقد إيجار سيارة\nCar rental agreement between Acme Motors and Nour Co.\nالمبلغ الإجمالي 4250 EGP';

// A tiny OpenAI-compatible mock: vision transcription, chat, and bag-of-words embeddings
// where "car" and "automobile" share a dimension, so only a vector search can bridge them.
function mockServer(log) {
  const dims = 32;
  const syn = { automobile: 'car', vehicle: 'car', سيارة: 'car' };
  function embed(text) {
    const v = new Array(dims).fill(0);
    for (const raw of normalize(text).match(/[\p{L}\p{N}]+/gu) || []) {
      const t = syn[raw] || raw;
      let h = 0;
      for (const ch of t) h = (h * 31 + ch.codePointAt(0)) >>> 0;
      v[h % dims] += 1;
    }
    return v;
  }
  return http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const j = JSON.parse(body || '{}');
      log.push({ url: req.url, auth: req.headers.authorization || '' });
      res.setHeader('Content-Type', 'application/json');
      if (req.url.endsWith('/embeddings')) {
        const inputs = Array.isArray(j.input) ? j.input : [j.input];
        return res.end(JSON.stringify({ data: inputs.map((t, i) => ({ index: i, embedding: embed(t) })) }));
      }
      const content = j.messages[j.messages.length - 1].content;
      if (Array.isArray(content)) {
        const img = content.find((p) => p.type === 'image_url');
        log.push({ image: img.image_url.url.slice(0, 22), prompt: content[0].text });
        return res.end(JSON.stringify({ choices: [{ message: { content: '```\n' + TRANSCRIPT + '\n```' } }] }));
      }
      if (/Excerpts:/.test(content)) {
        return res.end(JSON.stringify({ choices: [{ message: { content: 'The total is 4250 EGP [1].' } }] }));
      }
      return res.end(JSON.stringify({ choices: [{ message: { content: 'Summary: a car rental agreement.' } }] }));
    });
  });
}

test('chunkText splits long mixed Arabic and English text with overlap', () => {
  const text = 'هذه جملة عربية طويلة. This is an English sentence. '.repeat(80);
  const chunks = chunkText(text);
  assert.ok(chunks.length > 3);
  assert.ok(chunks.every((c) => c.length <= 900));
  assert.deepEqual(chunkText('short'), ['short']);
  assert.deepEqual(chunkText(''), []);
});

test('vision OCR, transcript, summary, semantic search and ask work end to end', async () => {
  const log = [];
  const mock = mockServer(log);
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + mock.address().port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-sem-data-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-sem-root-'));
  fs.writeFileSync(path.join(root, 'scan1.png'), PNG);
  fs.writeFileSync(path.join(root, 'notes.txt'), 'Quarterly gardening budget and flowers.');
  const store = new Store(dataDir).load();
  const s = store.db.settings;
  s.ai = Object.assign(s.ai, { enabled: true, baseUrl: base, apiKey: 'k-ai', model: 'm', autoSummary: true });
  s.vlm = Object.assign(s.vlm, { enabled: true, model: 'vision-x' });
  s.embed = Object.assign(s.embed, { enabled: true, model: 'embed-x' });
  const jobs = new Jobs();
  const indexer = new Indexer(store, jobs);
  const server = createApp(store, jobs, indexer, null, { version: 't' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const api = 'http://127.0.0.1:' + server.address().port + '/api';
  try {
    store.db.roots.push({ id: 'root_t', path: root, label: 'root' });
    await indexer.scan('root_t', { ocr: true });
    await indexer.embedder.idle();

    const docs = (await (await fetch(api + '/docs')).json()).docs;
    const scan = docs.find((d) => d.name === 'scan1.png');
    assert.equal(scan.ocr.engine, 'vlm');
    assert.ok(scan.transcript.includes('عقد إيجار سيارة'), 'transcript column holds the Arabic text');
    assert.ok(!scan.transcript.includes('```'), 'code fence stripped');
    assert.match(scan.summary, /car rental/);
    assert.ok(log.some((l) => l.image === 'data:image/png;base64,'), 'image sent as a data URL');
    assert.ok(log.some((l) => /Arabic/.test(l.prompt || '')), 'prompt mentions Arabic');
    assert.ok(log.some((l) => l.auth === 'Bearer k-ai'), 'VLM and embeddings fall back to the AI key');

    const boot = await (await fetch(api + '/bootstrap')).json();
    assert.ok(boot.fields.some((f) => f.id === 'transcript' && f.type === 'longtext'));
    assert.ok(boot.embedStats.documents >= 2);

    const kw = await (await fetch(api + '/docs?q=automobile')).json();
    assert.equal(kw.total, 0, 'keyword search cannot bridge the synonym');
    const sem = await (await fetch(api + '/docs?mode=semantic&q=automobile')).json();
    assert.equal(sem.docs[0].name, 'scan1.png', 'semantic search finds the car document');
    const hyb = await (await fetch(api + '/docs?mode=hybrid&q=automobile')).json();
    assert.equal(hyb.docs[0].name, 'scan1.png');

    const ask = await (await fetch(api + '/ask', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: 'What is the total for the automobile rental?' }) })).json();
    assert.match(ask.answer, /4250/);
    assert.equal(ask.sources[0].name, 'scan1.png');

    // vectors survive a restart and unchanged docs are not re-embedded
    const again = new Indexer(new Store(dataDir).load(), new Jobs());
    assert.equal(again.embedder.stats().pending, 0);
    const test = await (await fetch(api + '/settings/test-vlm', { method: 'POST' })).json();
    assert.equal(test.ok, true);
  } finally {
    await new Promise((r) => server.close(r));
    mock.close();
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('semantic search falls back to keywords with a note when embeddings are off', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-sem-off-'));
  const store = new Store(dataDir).load();
  const jobs = new Jobs();
  const server = createApp(store, jobs, new Indexer(store, jobs), null, { version: 't' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const res = await (await fetch('http://127.0.0.1:' + server.address().port + '/api/docs?mode=semantic&q=x')).json();
    assert.match(res.note, /Semantic search is off/);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
