'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');
const { SearchIndex, snippet } = require('../src/search');
const { extractText } = require('../src/extract');
const { Jobs, Indexer } = require('../src/indexer');
const { createApp } = require('../src/server');
const { Watcher } = require('../src/watcher');
const ai = require('../src/ai');
const PDF_FIXTURE = Buffer.from(require('../src/selftest-fixture'), 'base64');

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'papergrid-test-'));
}

test('search index ranks name matches above body text', () => {
  const ix = new SearchIndex();
  ix.add('a', { name: 'Acme invoice', text: 'unrelated body text' });
  ix.add('b', { name: 'Other file', text: 'this mentions acme once' });
  const hits = ix.search('acme');
  assert.equal(hits[0].id, 'a');
});

test('search finds partial words while typing', () => {
  const ix = new SearchIndex();
  ix.add('a', { name: 'Lease agreement Cairo' });
  assert.equal(ix.search('agre')[0].id, 'a');
});

test('snippet highlights around the match', () => {
  const s = snippet('alpha beta gamma total due EGP 4250 delta', 'egp', 40);
  assert.ok(s.includes('EGP 4250'));
});

test('store persists documents and extracted text', () => {
  const dir = tmpdir();
  const store = new Store(dir).load();
  const doc = store.upsertDoc({ path: path.join(dir, 'a.txt'), name: 'a.txt', relPath: 'a.txt', size: 3, mtime: 1 });
  store.writeText(doc.id, 'hello world invoice');
  store.reindexDoc(doc.id);
  store.saveNow();
  const again = new Store(dir).load();
  assert.equal(again.docs.size, 1);
  assert.equal(again.query({ q: 'invoice' }).total, 1);
  assert.equal(again.readText(doc.id), 'hello world invoice');
});

test('filters and sorting work', () => {
  const dir = tmpdir();
  const store = new Store(dir).load();
  store.upsertDoc({ path: '/x/one.pdf', name: 'one.pdf', kind: 'pdf', size: 10, mtime: 100, tags: ['invoice'], amount: 5 });
  store.upsertDoc({ path: '/x/two.pdf', name: 'two.pdf', kind: 'pdf', size: 20, mtime: 200, tags: ['contract'], amount: 9 });
  assert.equal(store.query({ filters: [{ field: 'tags', op: 'any', value: 'invoice' }] }).total, 1);
  const sorted = store.query({ sorts: [{ field: 'amount', dir: 'desc' }] });
  assert.equal(sorted.docs[0].name, 'two.pdf');
});

test('extracts text from PDF and plain text', async () => {
  const dir = tmpdir();
  const pdf = path.join(dir, 'x.pdf');
  fs.writeFileSync(pdf, PDF_FIXTURE);
  const res = await extractText(pdf);
  assert.ok(res.text.includes('Invoice number 2026-0042'));
  const txt = path.join(dir, 'n.txt');
  fs.writeFileSync(txt, 'plain words');
  assert.equal((await extractText(txt)).text, 'plain words');
});

test('indexer scans a folder and finds the file', async () => {
  const dir = tmpdir();
  const root = path.join(dir, 'docs');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'inv.pdf'), PDF_FIXTURE);
  fs.writeFileSync(path.join(root, 'n.txt'), 'lease renewal 2026');
  const store = new Store(path.join(dir, 'data')).load();
  store.addRoot(root, 'docs');
  const indexer = new Indexer(store, new Jobs());
  const summary = await indexer.scan(null, {});
  assert.equal(summary.files, 2);
  assert.equal(store.query({ q: 'lease' }).total, 1);
});

test('HTTP API serves documents, updates fields and streams files', async () => {
  const dir = tmpdir();
  const root = path.join(dir, 'docs');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'inv.pdf'), PDF_FIXTURE);
  const store = new Store(path.join(dir, 'data')).load();
  store.addRoot(root, 'docs');
  const jobs = new Jobs();
  const indexer = new Indexer(store, jobs);
  const watcher = new Watcher(store, indexer, () => {});
  await indexer.scan(null, {});
  const app = createApp(store, jobs, indexer, watcher, {});
  const port = await new Promise((resolve) => app.listen(0, '127.0.0.1', () => resolve(app.address().port)));
  const base = 'http://127.0.0.1:' + port;
  try {
    const health = await (await fetch(base + '/api/health')).json();
    assert.equal(health.ok, true);
    const boot = await (await fetch(base + '/api/bootstrap')).json();
    assert.ok(boot.fields.length > 5);
    const list = await (await fetch(base + '/api/docs?q=invoice')).json();
    assert.equal(list.total, 1);
    const id = list.docs[0].id;
    const patched = await (await fetch(base + '/api/docs/' + id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ correspondent: 'Acme', amount: '12.50', tags: ['a', 'b'] })
    })).json();
    assert.equal(patched.correspondent, 'Acme');
    assert.equal(patched.amount, 12.5);
    const raw = await fetch(base + '/api/docs/' + id + '/raw');
    assert.equal(raw.status, 200);
    const buf = Buffer.from(await raw.arrayBuffer());
    assert.equal(buf.slice(0, 4).toString(), '%PDF');
    const missing = await fetch(base + '/api/docs/does-not-exist');
    assert.equal(missing.status, 404);
  } finally {
    await new Promise((resolve) => app.close(resolve));
  }
});

test('AI client parses a chat completion and reports auth errors', async () => {
  const settings = { ai: { enabled: true, baseUrl: 'https://api.example.com/v1', apiKey: 'k', model: 'm' } };
  const realFetch = global.fetch;
  try {
    global.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ model: 'm', choices: [{ message: { content: 'Summary text' } }] })
    });
    const res = await ai.chat(settings, [{ role: 'user', content: 'hi' }]);
    assert.equal(res.text, 'Summary text');

    global.fetch = async () => ({ ok: false, status: 401, text: async () => '{"error":{"message":"bad key"}}' });
    await assert.rejects(() => ai.chat(settings, [{ role: 'user', content: 'hi' }]), /rejected/);
  } finally {
    global.fetch = realFetch;
  }
});

test('AI is off by default and refuses to run', async () => {
  const settings = { ai: { enabled: false, baseUrl: '', apiKey: '', model: '' } };
  assert.equal(ai.isConfigured(settings), false);
  await assert.rejects(() => ai.chat(settings, []), /turned off/);
});
