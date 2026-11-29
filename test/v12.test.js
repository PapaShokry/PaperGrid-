'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Store } = require('../src/store');
const { Jobs, Indexer } = require('../src/indexer');
const { createApp } = require('../src/server');
const { Watcher } = require('../src/watcher');
const naming = require('../src/naming');
const rules = require('../src/rules');
const charts = require('../src/charts');
const reminders = require('../src/reminders');
const automation = require('../src/automation');
const backup = require('../src/backup');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'papergrid-v12-'));

async function setup(files) {
  const dir = tmp();
  const root = path.join(dir, 'docs');
  fs.mkdirSync(root, { recursive: true });
  for (const [name, body] of Object.entries(files || {})) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), body);
  }
  const store = new Store(path.join(dir, 'data')).load();
  store.db.settings.ocrEngine = 'none';
  store.addRoot(root, 'docs');
  const jobs = new Jobs();
  const indexer = new Indexer(store, jobs);
  const watcher = new Watcher(store, indexer, () => {});
  return { dir, root, store, jobs, indexer, watcher };
}

async function serve(ctx) {
  const app = createApp(ctx.store, ctx.jobs, ctx.indexer, ctx.watcher, { version: '1.3.0' });
  const port = await new Promise((r) => app.listen(0, '127.0.0.1', () => r(app.address().port)));
  const base = 'http://127.0.0.1:' + port;
  const j = async (p, opts) => {
    const o = Object.assign({}, opts);
    if (o.body && typeof o.body !== 'string') { o.body = JSON.stringify(o.body); o.headers = Object.assign({ 'Content-Type': 'application/json' }, o.headers); }
    const res = await fetch(base + p, o);
    const text = await res.text();
    let body = text;
    try { body = JSON.parse(text); } catch (e) { /* csv or html */ }
    return { status: res.status, body, headers: res.headers };
  };
  return { app, base, j, close: () => new Promise((r) => app.close(r)) };
}

test('version history keeps every content change and can restore an old one', async () => {
  const c = await setup({ 'lease.txt': 'lease version one' });
  await c.indexer.scan(null, {});
  const doc = Array.from(c.store.docs.values())[0];
  assert.equal(doc.versions.length, 1);
  await new Promise((r) => setTimeout(r, 15));
  fs.writeFileSync(path.join(c.root, 'lease.txt'), 'lease version two with changes');
  await c.indexer.scan(null, {});
  const d2 = c.store.getDoc(doc.id);
  assert.equal(d2.versions.length, 2);
  assert.ok(c.store.readText(doc.id).includes('two'));
  const srv = await serve(c);
  try {
    const list = await srv.j('/api/docs/' + doc.id + '/versions');
    assert.equal(list.body.versions.length, 2);
    assert.equal(list.body.versions[0].reason, 'modified');
    const r = await srv.j('/api/docs/' + doc.id + '/versions/1/restore', { method: 'POST' });
    assert.equal(r.status, 200);
    assert.equal(fs.readFileSync(path.join(c.root, 'lease.txt'), 'utf8'), 'lease version one');
    assert.ok(c.store.readText(doc.id).includes('one'));
    assert.equal(c.store.getDoc(doc.id).versions.length, 3);
    const hist = await srv.j('/api/docs/' + doc.id + '/history');
    assert.ok(hist.body.history.some((h) => h.type === 'restore-version'));
  } finally { await srv.close(); }
});

test('a file moved outside the app keeps its labels and history', async () => {
  const c = await setup({ 'a/contract.txt': 'service contract between parties' });
  await c.indexer.scan(null, {});
  const doc = Array.from(c.store.docs.values())[0];
  c.store.updateDoc(doc.id, { docType: 'Contract', tags: ['legal'] });
  fs.mkdirSync(path.join(c.root, 'b'));
  fs.renameSync(path.join(c.root, 'a/contract.txt'), path.join(c.root, 'b/renamed.txt'));
  const sum = await c.indexer.scan(null, {});
  assert.equal(sum.moved, 1);
  assert.equal(c.store.docs.size, 1);
  const again = c.store.getDoc(doc.id);
  assert.equal(again.name, 'renamed.txt');
  assert.equal(again.docType, 'Contract');
  assert.equal(again.missing, false);
});

test('rules fill blanks and suggestions learn from labelled files', async () => {
  const files = {};
  for (let i = 1; i <= 4; i++) files['inv' + i + '.txt'] = 'فاتورة كهرباء رقم ' + i + ' شركة النور الإجمالي ' + (i * 100);
  for (let i = 1; i <= 3; i++) files['lease' + i + '.txt'] = 'lease agreement tenant landlord clause ' + i;
  const c = await setup(files);
  await c.indexer.scan(null, {});
  for (const d of c.store.docs.values()) c.store.updateDoc(d.id, d.name.startsWith('inv') ? { docType: 'Invoice' } : { docType: 'Lease' });
  const sugg = rules.suggestRules(c.store);
  const inv = sugg.find((s) => s.actions.docType === 'Invoice');
  assert.ok(inv, 'suggests an Invoice rule');
  assert.ok(inv.evidence.precision >= 0.85);
  // a new unlabelled file gets a neighbour suggestion and a rule applies
  fs.writeFileSync(path.join(c.root, 'new.txt'), 'فاتورة كهرباء جديدة شركة النور المبلغ 900');
  await c.indexer.scan(null, {});
  const nd = c.store.getByPath(path.join(c.root, 'new.txt'));
  const s = rules.suggestForDoc(c.store, nd);
  assert.equal(s && s.docType, 'Invoice');
  c.store.db.rules.push({ id: 'r1', name: 'Arabic electricity', enabled: true, match: 'any', conditions: [{ field: 'text', op: 'contains', value: 'كهرباء' }], actions: { addTags: ['utilities'], correspondent: 'Al Nour' } });
  const res = rules.applyToDoc(c.store, nd);
  assert.deepEqual(c.store.getDoc(nd.id).tags, ['utilities']);
  assert.equal(c.store.getDoc(nd.id).correspondent, 'Al Nour');
  assert.ok(c.store.getDoc(nd.id).history.some((h) => h.type === 'rule'));
  // Arabic tashkeel and alef variants still match
  assert.equal(rules.matches(c.store, nd, { match: 'all', conditions: [{ field: 'text', op: 'contains', value: 'فَاتُورَة' }] }), true);
  assert.equal(res.applied.length, 1);
});

test('auto-arrange is off by default and renames by schema when on', async () => {
  const c = await setup({});
  const settings = c.store.db.settings;
  assert.equal(settings.autoArrange.enabled, false);
  settings.autoArrange = { enabled: true, applyRules: true, suggest: true, rename: true, move: true };
  settings.naming = { template: '{date:YYYY-MM}_{correspondent}_{docType}_{name}', folderTemplate: '{year}/{docType}', useAI: false };
  c.store.db.rules.push({ id: 'r', name: 'x', enabled: true, match: 'any', conditions: [{ field: 'text', op: 'contains', value: 'invoice' }], actions: { docType: 'Invoice', correspondent: 'Acme' } });
  fs.writeFileSync(path.join(c.root, 'scan001.txt'), 'invoice for services');
  await c.indexer.scan(null, {});
  const d = Array.from(c.store.docs.values())[0];
  assert.match(d.relPath.replace(/\\/g, '/'), /^\d{4}\/Invoice\/\d{4}-\d{2}_Acme_Invoice_scan001\.txt$/);
  assert.ok(fs.existsSync(d.path));
  assert.ok(d.history.some((h) => h.type === 'rename'));
});

test('naming schema variables render, tidy separators and avoid collisions', async () => {
  assert.equal(naming.render('{date}_{correspondent}_{title}', { dateIso: '2026-03-05T00:00:00Z', correspondent: '', title: 'كهرباء مارس' }), '2026-03-05_كهرباء مارس');
  assert.equal(naming.render('{docType}-{seq:2}', { docType: 'Bill', seq: 7 }), 'Bill-07');
  const c = await setup({ 'x.txt': 'one', 'y.txt': 'two' });
  await c.indexer.scan(null, {});
  const docs = Array.from(c.store.docs.values());
  for (const d of docs) c.store.updateDoc(d.id, { docType: 'Memo', docDate: '2026-01-02T00:00:00.000Z' });
  const items = await naming.preview(c.store, docs.map((d) => c.store.getDoc(d.id)), { template: '{date}_{docType}', useAI: false });
  assert.equal(new Set(items.map((i) => i.to)).size, 2);
  assert.ok(items.some((i) => i.to === '2026-01-02_Memo.txt'));
  assert.ok(items.some((i) => i.to === '2026-01-02_Memo (2).txt'));
});

test('AI fills a title and missing fields for the naming schema', async () => {
  const c = await setup({ 'scan.txt': 'Electricity bill March 2026 total 450' });
  await c.indexer.scan(null, {});
  Object.assign(c.store.db.settings.ai, { enabled: true, baseUrl: 'http://x.invalid/v1', model: 'm' });
  const real = global.fetch;
  global.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const wantsJson = !!body.response_format;
    const content = wantsJson ? JSON.stringify({ title: 'Electricity bill', correspondent: 'Cairo Power', docType: 'Bill', docDate: '2026-03-31', amount: 450, tags: ['utilities'] }) : 'Electricity bill March 2026';
    return { ok: true, status: 200, text: async () => JSON.stringify({ model: 'm', choices: [{ message: { content } }] }) };
  };
  try {
    const d = Array.from(c.store.docs.values())[0];
    const [p] = await naming.preview(c.store, [d], { template: '{date:YYYY-MM}_{correspondent}_{title}', useAI: true });
    assert.equal(p.to, '2026-03_Cairo Power_Electricity bill.txt');
    assert.equal(p.filled.docType, 'Bill');
  } finally { global.fetch = real; }
});

test('charts group by field, month and words in contents', async () => {
  const c = await setup({ 'a.txt': 'cement delivery cairo', 'b.txt': 'cement invoice alexandria', 'c.txt': 'steel invoice cairo' });
  await c.indexer.scan(null, {});
  const docs = Array.from(c.store.docs.values());
  c.store.updateDoc(docs[0].id, { docType: 'Delivery', amount: 100, docDate: '2026-01-10T00:00:00.000Z' });
  c.store.updateDoc(docs[1].id, { docType: 'Invoice', amount: 200, docDate: '2026-01-20T00:00:00.000Z' });
  c.store.updateDoc(docs[2].id, { docType: 'Invoice', amount: 50, docDate: '2026-02-02T00:00:00.000Z' });
  const byType = charts.compute(c.store, { groupBy: 'docType', metric: 'count' });
  assert.equal(byType.rows.find((r) => r.label === 'Invoice').value, 2);
  const spend = charts.compute(c.store, { groupBy: 'period', bucket: 'month', metric: 'sum', valueField: 'amount' });
  assert.deepEqual(spend.rows.map((r) => [r.label, r.value]), [['2026-01', 300], ['2026-02', 50]]);
  const terms = charts.compute(c.store, { groupBy: 'term', metric: 'count', limit: 12 });
  assert.equal(terms.rows.find((r) => r.label === 'cement').value, 2);
  assert.equal(terms.rows.find((r) => r.label === 'steel').value, 1);
  const filtered = charts.compute(c.store, { groupBy: 'docType', filters: [{ field: 'docType', op: 'is', value: 'Invoice' }] });
  assert.equal(filtered.documents, 2);
});

test('reminders: custom alarms, expiry lead time, snooze and dismiss', async () => {
  const c = await setup({ 'id.txt': 'passport copy' });
  await c.indexer.scan(null, {});
  const d = Array.from(c.store.docs.values())[0];
  reminders.add(c.store, d.id, { at: new Date(Date.now() - 1000).toISOString(), label: 'Renew passport' });
  c.store.updateDoc(d.id, { expiryDate: new Date(Date.now() + 5 * 86400000).toISOString() });
  c.store.db.settings.reminders.desktop = false;
  const items = reminders.collect(c.store, { horizonDays: 60 });
  assert.equal(items.length, 2);
  const fired = [];
  reminders.tick(c.store, (i) => fired.push(i.kind));
  assert.deepEqual(fired.sort(), ['custom', 'expiry']);
  const again = [];
  reminders.tick(c.store, (i) => again.push(i.kind));
  assert.equal(again.length, 0);
  const exp = reminders.collect(c.store, {}).find((i) => i.kind === 'expiry');
  reminders.ackExpiry(c.store, d.id, exp.key, 0);
  assert.equal(reminders.collect(c.store, {}).filter((i) => i.kind === 'expiry').length, 0);
});

test('CSV neutralises formulas and keeps Arabic', () => {
  const csv = automation.toCsv([{ a: '=HYPERLINK("x")', b: 'فاتورة, كهرباء', c: -5 }], [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }, { id: 'c', label: 'C' }]);
  assert.match(csv, /'=HYPERLINK/);
  assert.match(csv, /"فاتورة, كهرباء"/);
  assert.match(csv, /,-5\r\n/);
});

test('API v1 needs a token, returns CSV and JSON, and other machines are shut out of the UI API', async () => {
  const c = await setup({ 'a.txt': 'hello contract', 'b.txt': 'other thing' });
  await c.indexer.scan(null, {});
  const srv = await serve(c);
  try {
    assert.equal((await srv.j('/api/v1/docs')).status, 401);
    const made = await srv.j('/api/tokens', { method: 'POST', body: { name: 'sheets', scope: 'read' } });
    assert.match(made.body.token, /^pg_/);
    const H = { Authorization: 'Bearer ' + made.body.token };
    const json = await srv.j('/api/v1/docs?q=contract', { headers: H });
    assert.equal(json.body.total, 1);
    const csv = await srv.j('/api/v1/docs?format=csv&fields=name,docType', { headers: H });
    assert.match(csv.body, /^Name,Doc type\r\n/);
    assert.ok(csv.body.includes('a.txt,') && csv.body.includes('b.txt,'));
    assert.equal((await srv.j('/api/v1/docs/' + json.body.docs[0].id, { method: 'PATCH', headers: H, body: { docType: 'X' } })).status, 403);
    const w = await srv.j('/api/tokens', { method: 'POST', body: { name: 'writer', scope: 'write' } });
    const patched = await srv.j('/api/v1/docs/' + json.body.docs[0].id, { method: 'PATCH', headers: { Authorization: 'Bearer ' + w.body.token }, body: { docType: 'Contract' } });
    assert.equal(patched.body.docType, 'Contract');
    // a request that arrives through a tunnel (foreign Host header) cannot reach the UI API
    const viaTunnel = await fetch(srv.base + '/api/bootstrap', { headers: { 'X-Forwarded-For': '203.0.113.9' } });
    assert.equal(viaTunnel.status, 403);
    const tunnelApi = await fetch(srv.base + '/api/v1/docs', { headers: Object.assign({ 'X-Forwarded-For': '203.0.113.9' }, H) });
    assert.equal(tunnelApi.status, 200);
    const exported = Buffer.from(await (await fetch(srv.base + '/api/export.csv')).arrayBuffer());
    assert.deepEqual(Array.from(exported.slice(0, 3)), [0xef, 0xbb, 0xbf]);
  } finally { await srv.close(); }
});

test('webhooks post events and CSV exports to a receiver', async () => {
  const got = [];
  const receiver = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => { got.push({ ev: req.headers['x-papergrid-event'], type: req.headers['content-type'], sig: req.headers['x-papergrid-signature'], body: b }); res.writeHead(200); res.end('ok'); });
  });
  await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + receiver.address().port + '/hook';
  const c = await setup({ 'a.txt': 'alpha' });
  const srv = await serve(c);
  try {
    const ev = await srv.j('/api/webhooks', { method: 'POST', body: { name: 'events', url, events: ['doc.added'], secret: 's3cret' } });
    assert.equal(ev.status, 201);
    const csvHook = await srv.j('/api/webhooks', { method: 'POST', body: { name: 'csv', url, format: 'csv', events: [] } });
    await c.indexer.scan(null, {});
    await new Promise((r) => setTimeout(r, 300));
    const added = got.find((g) => g.ev === 'doc.added');
    assert.ok(added);
    assert.match(added.sig, /^sha256=/);
    assert.equal(JSON.parse(added.body).doc.name, 'a.txt');
    const sent = await srv.j('/api/webhooks/' + csvHook.body.id + '/send', { method: 'POST' });
    assert.equal(sent.status, 200);
    const exp = got.find((g) => g.ev === 'export');
    assert.match(exp.type, /text\/csv/);
    assert.match(exp.body, /^Name,/);
  } finally { await srv.close(); receiver.close(); }
});

test('backup round trip restores schema, labels, history and transcripts', async () => {
  const a = await setup({ 'x.txt': 'important transcript text' });
  await a.indexer.scan(null, {});
  const d = Array.from(a.store.docs.values())[0];
  a.store.updateDoc(d.id, { docType: 'Memo', tags: ['keep'], notes: 'n1', summary: 'short' });
  a.store.addField({ name: 'Case no', type: 'text' });
  a.store.db.rules.push({ id: 'rr', name: 'r', enabled: true, match: 'all', conditions: [], actions: {} });
  a.store.db.settings.ai.apiKey = 'SECRET-KEY';
  const bundle = backup.unpack(backup.pack(backup.build(a.store)));
  assert.equal(JSON.stringify(bundle).includes('SECRET-KEY'), false);
  // a fresh install with the same files
  const b = await setup({ 'x.txt': 'important transcript text' });
  await b.indexer.scan(null, {});
  const rep = backup.restore(b.store, bundle, { mode: 'all' });
  assert.equal(rep.documentsMatched, 1);
  const bd = Array.from(b.store.docs.values())[0];
  assert.equal(bd.docType, 'Memo');
  assert.deepEqual(bd.tags, ['keep']);
  assert.ok(b.store.db.fields.some((f) => f.name === 'Case no'));
  assert.equal(b.store.db.rules.length, 1);
  // local folder backup with retention
  const dir = path.join(a.dir, 'bk');
  for (let i = 0; i < 4; i++) { backup.backupToDir(a.store, dir, { keep: 2 }); await new Promise((r) => setTimeout(r, 1100)); }
  assert.equal(fs.readdirSync(dir).length, 2);
});

test('Google Drive backup talks OAuth and uploads, lists and downloads', async () => {
  const calls = [];
  const files = new Map();
  const google = http.createServer((req, res) => {
    let b = [];
    req.on('data', (d) => b.push(d));
    req.on('end', () => {
      const body = Buffer.concat(b);
      calls.push(req.method + ' ' + req.url.split('?')[0]);
      const send = (o, code) => { res.writeHead(code || 200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.url.startsWith('/token')) {
        const p = new URLSearchParams(body.toString());
        if (p.get('grant_type') === 'authorization_code') return send({ access_token: 'at', refresh_token: 'rt-1' });
        return p.get('refresh_token') === 'rt-1' ? send({ access_token: 'at2' }) : send({ error: 'invalid_grant' }, 400);
      }
      if (req.headers.authorization !== 'Bearer at2') return send({ error: 'auth' }, 401);
      if (req.method === 'GET' && req.url.startsWith('/api/files?')) {
        const q = new URLSearchParams(req.url.split('?')[1]).get('q');
        if (q.includes('vnd.google-apps.folder')) return send({ files: [] });
        return send({ files: Array.from(files.entries()).map(([id, f]) => ({ id, name: f.name, size: String(f.buf.length) })) });
      }
      if (req.method === 'POST' && req.url.startsWith('/api/files')) return send({ id: 'folder1' });
      if (req.method === 'POST' && req.url.startsWith('/upload/files')) {
        const text = body.toString('latin1');
        const name = JSON.parse(text.split('\r\n\r\n')[1].split('\r\n--')[0]).name;
        const start = body.indexOf(Buffer.from([0x1f, 0x8b]));
        const end = body.lastIndexOf(Buffer.from('\r\n--pg'));
        const id = 'f' + (files.size + 1);
        files.set(id, { name, buf: body.slice(start, end) });
        return send({ id, name });
      }
      if (req.method === 'GET' && req.url.startsWith('/api/files/f')) { const f = files.get(req.url.split('/').pop().split('?')[0]); res.writeHead(200); return res.end(f.buf); }
      if (req.method === 'DELETE') { files.delete(req.url.split('/').pop()); res.writeHead(204); return res.end(); }
      send({ error: 'unhandled ' + req.url }, 404);
    });
  });
  await new Promise((r) => google.listen(0, '127.0.0.1', r));
  const gb = 'http://127.0.0.1:' + google.address().port;
  Object.assign(process.env, { PAPERGRID_GOOGLE_TOKEN: gb + '/token', PAPERGRID_GOOGLE_API: gb + '/api', PAPERGRID_GOOGLE_UPLOAD: gb + '/upload', PAPERGRID_GOOGLE_AUTH: gb + '/auth' });
  const c = await setup({ 'x.txt': 'hello drive' });
  await c.indexer.scan(null, {});
  const srv = await serve(c);
  try {
    assert.equal((await srv.j('/api/drive/auth-url', { method: 'POST' })).status, 400);
    await srv.j('/api/settings', { method: 'PATCH', body: { drive: { clientId: 'cid', clientSecret: 'csec' } } });
    const au = await srv.j('/api/drive/auth-url', { method: 'POST' });
    const u = new URL(au.body.url);
    assert.equal(u.searchParams.get('scope'), 'https://www.googleapis.com/auth/drive.file');
    assert.equal(u.searchParams.get('access_type'), 'offline');
    const cb = await srv.j('/api/drive/callback?code=abc&state=' + u.searchParams.get('state'));
    assert.match(cb.body, /connected/);
    assert.equal(c.store.db.settings.drive.refreshToken, 'rt-1');
    const boot = await srv.j('/api/bootstrap');
    assert.equal(boot.body.settings.drive.connected, true);
    assert.equal(JSON.stringify(boot.body.settings).includes('rt-1'), false);
    for (let i = 0; i < 3; i++) { const r = await srv.j('/api/backup/drive', { method: 'POST' }); assert.equal(r.status, 200, JSON.stringify(r.body)); }
    assert.equal(files.size, 3);
    c.store.db.settings.backup.keep = 2;
    await srv.j('/api/backup/drive', { method: 'POST' });
    assert.equal(files.size, 2);
    const list = await srv.j('/api/backup/drive/list');
    assert.equal(list.body.files.length, 2);
    const first = list.body.files[0];
    c.store.updateDoc(Array.from(c.store.docs.values())[0].id, { notes: 'zzz' });
    const rest = await srv.j('/api/backup/restore-drive', { method: 'POST', body: { fileId: first.id, mode: 'all' } });
    assert.equal(rest.status, 200, JSON.stringify(rest.body));
  } finally { await srv.close(); google.close(); for (const k of ['PAPERGRID_GOOGLE_TOKEN', 'PAPERGRID_GOOGLE_API', 'PAPERGRID_GOOGLE_UPLOAD', 'PAPERGRID_GOOGLE_AUTH']) delete process.env[k]; }
});

test('a library of 5000 documents stays fast to query, chart, save and load', async () => {
  const dir = tmp();
  const store = new Store(path.join(dir, 'data')).load();
  const types = ['Invoice', 'Contract', 'Receipt', 'ID', 'Letter'];
  for (let i = 0; i < 5000; i++) {
    const d = store.upsertDoc({ path: path.join(dir, 'f' + i + '.txt'), name: 'file' + i + '.txt', relPath: 'f' + (i % 40) + '/file' + i + '.txt', kind: 'text', size: 1000 + i, mtime: 1.7e12 + i * 1e6, docType: types[i % 5], amount: i % 90, tags: ['t' + (i % 7)] });
    store.writeText(d.id, 'document number ' + i + ' الشركة فاتورة ' + types[i % 5] + ' ' + 'lorem ipsum '.repeat(40));
  }
  store.reindexAll();
  let t = Date.now();
  const r = store.query({ q: 'فاتورة Invoice', limit: 200 });
  assert.ok(r.total > 0);
  const tQuery = Date.now() - t;
  t = Date.now();
  charts.compute(store, { groupBy: 'term', metric: 'count' });
  charts.compute(store, { groupBy: 'period', bucket: 'month', metric: 'sum', valueField: 'amount' });
  const tChart = Date.now() - t;
  t = Date.now();
  store.saveNow();
  const tSave = Date.now() - t;
  t = Date.now();
  const again = new Store(path.join(dir, 'data')).load();
  const tLoad = Date.now() - t;
  assert.equal(again.docs.size, 5000);
  t = Date.now();
  const sug = rules.suggestRules(store);
  const tRules = Date.now() - t;
  console.log('5000 docs: query ' + tQuery + 'ms, charts ' + tChart + 'ms, save ' + tSave + 'ms, load ' + tLoad + 'ms, rule suggestions ' + tRules + 'ms (' + sug.length + ')');
  assert.ok(tQuery < 1500 && tChart < 8000 && tSave < 5000 && tLoad < 10000);
});
