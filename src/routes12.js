'use strict';
const fs = require('fs');
const path = require('path');
const util = require('./util');
const ai = require('./ai');
const versions = require('./versions');
const rulesLib = require('./rules');
const naming = require('./naming');
const charts = require('./charts');
const backup = require('./backup');

function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { reject(Object.assign(new Error('Upload too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function register(ctx) {
  const { route, sendJson, sendError, readBody, store, indexer, watcher, broadcast, runDocsQuery, logAsk, automation, reminders } = ctx;
  const nf = (msg, status) => Object.assign(new Error(msg), { status: status || 404 });
  const need = (id) => { const d = store.getDoc(id); if (!d) throw nf('Document not found'); return d; };

  // ---------- doc payload for API, CSV and webhooks ----------
  function docPayload(doc, includeText) {
    const p = {
      id: doc.id, name: doc.name, path: doc.path, relPath: doc.relPath,
      folder: doc.relPath ? path.dirname(doc.relPath).replace(/\\/g, '/') : '', ext: doc.ext, kind: doc.kind, size: doc.size,
      modified: doc.mtime ? new Date(doc.mtime).toISOString() : null, added: doc.addedAt,
      correspondent: doc.correspondent, docType: doc.docType, tags: doc.tags || [], docDate: doc.docDate, amount: doc.amount,
      expiryDate: doc.expiryDate, summary: doc.summary, notes: doc.notes, custom: doc.custom || {},
      versions: (doc.versions || []).length, missing: !!doc.missing, trashed: !!doc.trashed
    };
    if (includeText) p.transcript = store.readText(doc.id) || '';
    return p;
  }

  // ---------- webhooks and events ----------
  const hooks = new automation.Webhooks(store, docPayload, () => {});
  async function scopeQuery(scope) {
    const q = new URLSearchParams();
    const sc = scope || {};
    if (sc.viewId) q.set('view', sc.viewId);
    if (sc.q) q.set('q', sc.q);
    if (sc.mode) q.set('mode', sc.mode);
    if (sc.filters && sc.filters.length) q.set('filters', JSON.stringify(sc.filters));
    const r = await runDocsQuery(q, { raw: true });
    return r.slice(0, 5000);
  }
  hooks.startScheduler(scopeQuery);
  for (const ev of ['doc.added', 'doc.updated', 'doc.deleted']) {
    indexer.bus.on(ev, (doc) => { hooks.emit(ev, { doc }); broadcast('doc', { event: ev, id: doc.id }); });
  }
  indexer.bus.on('scan.finished', (summary) => { hooks.emit('scan.finished', { extra: summary }); broadcast('scan', summary); });

  // reminders tick
  const tickTimer = setInterval(() => {
    try {
      const fired = reminders.tick(store, (item) => {
        broadcast('reminder', item);
        hooks.emit('reminder.due', { doc: store.getDoc(item.docId), extra: { label: item.label, at: item.at, kind: item.kind } });
      });
      if (fired.length) store.scheduleSave();
    } catch (e) { /* keep ticking */ }
  }, 30000);
  if (tickTimer.unref) tickTimer.unref();

  // ---------- versions and history ----------
  route('GET', /^\/api\/docs\/([\w-]+)\/versions$/, async (req, res, m) => {
    const d = need(m[1]);
    sendJson(res, 200, { versions: (d.versions || []).map((v) => Object.assign({}, v, { available: !!(v.file && fs.existsSync(path.join(versions.dirFor(store, d.id), v.file))) })).reverse(), current: { size: d.size, mtime: d.mtime, sha256: d.sha256 } });
  });
  route('GET', /^\/api\/docs\/([\w-]+)\/versions\/(\d+)\/file$/, async (req, res, m) => {
    const d = need(m[1]);
    const v = versions.filePath(store, d, m[2]);
    if (!v) throw nf('That version file is not available');
    res.writeHead(200, { 'Content-Type': util.mimeFor(v.entry.name || d.name), 'Content-Disposition': 'attachment; filename="' + encodeURIComponent('v' + v.entry.n + '_' + (v.entry.name || d.name)) + '"', 'Content-Length': fs.statSync(v.path).size });
    fs.createReadStream(v.path).pipe(res);
  });
  route('POST', /^\/api\/docs\/([\w-]+)\/versions\/(\d+)\/restore$/, async (req, res, m) => {
    const d = need(m[1]);
    const v = versions.filePath(store, d, m[2]);
    if (!v) throw nf('That version file is not available');
    const root = store.getRoot(d.rootId);
    if (!root || !util.withinPath(root.path, d.path)) throw nf('The document is not inside a watched folder', 409);
    // make sure what is on disk now is saved before overwriting it
    if (fs.existsSync(d.path)) {
      const sha = await util.sha256File(d.path);
      if (sha !== d.sha256) { store.updateDoc(d.id, { sha256: sha, size: fs.statSync(d.path).size }); }
      versions.record(store, store.getDoc(d.id), 'before restore');
    }
    fs.copyFileSync(v.path, d.path);
    const st = fs.statSync(d.path);
    const info = { path: d.path, name: path.basename(d.path), ext: util.extOf(d.path), size: st.size, mtime: st.mtimeMs };
    store.updateDoc(d.id, { mtime: 0 }); // force a re-read
    await indexer.processFile(root, info, { reason: 'restored v' + v.entry.n });
    store.log(d.id, 'restore-version', 'Restored version ' + v.entry.n);
    sendJson(res, 200, store.getDoc(d.id));
  });
  route('GET', /^\/api\/docs\/([\w-]+)\/history$/, async (req, res, m) => {
    sendJson(res, 200, { history: (need(m[1]).history || []).slice().reverse() });
  });
  route('GET', /^\/api\/activity$/, async (req, res) => {
    const limit = Math.min(Number(req.query.get('limit')) || 100, 500);
    const all = [];
    for (const d of store.docs.values()) for (const h of d.history || []) all.push(Object.assign({ docId: d.id, name: d.name }, h));
    all.sort((a, b) => (a.at < b.at ? 1 : -1));
    sendJson(res, 200, { activity: all.slice(0, limit) });
  });

  // ---------- reminders ----------
  route('GET', /^\/api\/reminders$/, async (req, res) => {
    const days = req.query.get('days');
    sendJson(res, 200, { items: reminders.collect(store, { horizonDays: days === null ? 60 : Number(days) }) });
  });
  route('POST', /^\/api\/docs\/([\w-]+)\/reminders$/, async (req, res, m) => {
    need(m[1]);
    const body = await readBody(req);
    sendJson(res, 201, reminders.add(store, m[1], body));
  });
  route('PATCH', /^\/api\/docs\/([\w-]+)\/reminders\/([\w-]+)$/, async (req, res, m) => {
    need(m[1]);
    const body = await readBody(req);
    sendJson(res, 200, reminders.update(store, m[1], m[2], body));
  });
  route('DELETE', /^\/api\/docs\/([\w-]+)\/reminders\/([\w-]+)$/, async (req, res, m) => {
    need(m[1]);
    reminders.remove(store, m[1], m[2]);
    sendJson(res, 200, { ok: true });
  });
  route('POST', /^\/api\/reminders\/ack$/, async (req, res) => {
    const body = await readBody(req);
    need(body.docId);
    reminders.ackExpiry(store, body.docId, body.key, Number(body.days) || 0);
    sendJson(res, 200, { ok: true });
  });

  // ---------- rules and auto-arrange ----------
  const cleanRule = (b, base) => {
    const r = Object.assign({}, base || {});
    if (b.name !== undefined) r.name = String(b.name || 'Rule').slice(0, 80);
    if (b.enabled !== undefined) r.enabled = !!b.enabled;
    if (b.match !== undefined) r.match = b.match === 'any' ? 'any' : 'all';
    if (Array.isArray(b.conditions)) r.conditions = b.conditions.filter((c) => c && c.field).map((c) => ({ field: String(c.field), op: String(c.op || 'contains'), value: c.value === undefined ? '' : c.value }));
    if (b.actions && typeof b.actions === 'object') {
      const a = b.actions;
      r.actions = {
        addTags: Array.isArray(a.addTags) ? a.addTags.map(String).filter(Boolean) : String(a.addTags || '').split(',').map((x) => x.trim()).filter(Boolean),
        correspondent: a.correspondent ? String(a.correspondent) : '', docType: a.docType ? String(a.docType) : '',
        overwrite: !!a.overwrite, rename: !!a.rename, move: !!a.move, expiryDays: Number(a.expiryDays) || 0
      };
    }
    if (b.stopOnMatch !== undefined) r.stopOnMatch = !!b.stopOnMatch;
    return r;
  };
  route('GET', /^\/api\/rules$/, async (req, res) => sendJson(res, 200, { rules: store.db.rules }));
  route('POST', /^\/api\/rules$/, async (req, res) => {
    const body = await readBody(req);
    const r = cleanRule(body, { id: util.newId('rule'), name: 'Rule', enabled: true, match: 'all', conditions: [], actions: {}, stats: { applied: 0, lastAt: null }, createdAt: util.nowIso() });
    store.db.rules.push(r);
    store.scheduleSave();
    sendJson(res, 201, r);
  });
  route('PATCH', /^\/api\/rules\/([\w-]+)$/, async (req, res, m) => {
    const idx = store.db.rules.findIndex((r) => r.id === m[1]);
    if (idx < 0) throw nf('Rule not found');
    store.db.rules[idx] = cleanRule(await readBody(req), store.db.rules[idx]);
    store.scheduleSave();
    sendJson(res, 200, store.db.rules[idx]);
  });
  route('DELETE', /^\/api\/rules\/([\w-]+)$/, async (req, res, m) => {
    store.db.rules = store.db.rules.filter((r) => r.id !== m[1]);
    store.scheduleSave();
    sendJson(res, 200, { ok: true });
  });
  route('POST', /^\/api\/rules\/test$/, async (req, res) => {
    const body = await readBody(req);
    const rule = cleanRule(body, { id: 'test', enabled: true, match: 'all', conditions: [], actions: {} });
    const hits = [];
    let n = 0;
    for (const d of store.docs.values()) {
      if (d.trashed || d.missing) continue;
      if (rulesLib.matches(store, d, rule)) { n++; if (hits.length < 8) hits.push({ id: d.id, name: d.name, wouldChange: rulesLib.plan(store, d, rule).notes }); }
    }
    sendJson(res, 200, { matches: n, sample: hits });
  });
  route('POST', /^\/api\/rules\/apply$/, async (req, res) => {
    const body = await readBody(req);
    const ids = Array.isArray(body.ids) && body.ids.length ? body.ids : null;
    const docs = ids ? ids.map((i) => store.getDoc(i)).filter(Boolean) : Array.from(store.docs.values()).filter((d) => !d.trashed && !d.missing);
    const items = [];
    let changed = 0;
    for (const d of docs) {
      const r = rulesLib.applyToDoc(store, d, { dryRun: !!body.dryRun });
      const touched = r.applied.filter((a) => a.changes);
      if (touched.length) {
        changed++;
        if (items.length < 100) items.push({ id: d.id, name: d.name, rules: touched.map((t) => t.rule + ': ' + t.notes.join('; ')) });
        if (!body.dryRun) {
          for (const t of touched) if (t.rename || t.move) await indexer.applyNaming(d.id, { move: t.move }).catch(() => null);
        }
      }
    }
    sendJson(res, 200, { checked: docs.length, changed, dryRun: !!body.dryRun, items });
  });
  route('GET', /^\/api\/rules\/suggest$/, async (req, res) => {
    sendJson(res, 200, { suggestions: rulesLib.suggestRules(store) });
  });
  route('GET', /^\/api\/docs\/([\w-]+)\/suggest$/, async (req, res, m) => {
    const d = need(m[1]);
    sendJson(res, 200, { suggest: d.suggest || rulesLib.suggestForDoc(store, d) });
  });
  route('POST', /^\/api\/docs\/([\w-]+)\/suggest\/(accept|dismiss)$/, async (req, res, m) => {
    const d = need(m[1]);
    const sug = d.suggest || rulesLib.suggestForDoc(store, d);
    if (m[2] === 'accept' && sug) {
      const body = await readBody(req);
      const only = Array.isArray(body.fields) ? body.fields : ['docType', 'correspondent', 'tags'];
      const patch = {};
      if (only.includes('docType') && sug.docType) patch.docType = sug.docType;
      if (only.includes('correspondent') && sug.correspondent) patch.correspondent = sug.correspondent;
      if (only.includes('tags') && sug.tags) patch.addTags = sug.tags;
      rulesLib.applyPatch(store, d, patch, 'user');
      store.log(d.id, 'accepted-suggestion', Object.keys(patch).join(', '));
    }
    store.updateDoc(d.id, { suggest: null });
    sendJson(res, 200, store.getDoc(d.id));
  });

  // ---------- naming schema ----------
  route('POST', /^\/api\/naming\/preview$/, async (req, res) => {
    const body = await readBody(req);
    const docs = (body.ids || []).map((i) => store.getDoc(i)).filter((d) => d && !d.trashed);
    if (!docs.length) throw nf('Select at least one document', 400);
    const items = await naming.preview(store, docs.slice(0, 500), { template: body.template, folderTemplate: body.folderTemplate, useAI: body.useAI });
    sendJson(res, 200, { items, variables: naming.VARS });
  });
  route('POST', /^\/api\/naming\/apply$/, async (req, res) => {
    const body = await readBody(req);
    const done = [];
    const failed = [];
    for (const p of body.items || []) {
      const d = store.getDoc(p.id);
      if (!d || !p.to) continue;
      try { const u = await indexer.applyRename(p.id, Object.assign({}, p, { by: 'schema' })); done.push({ id: u.id, name: u.name, relPath: u.relPath }); }
      catch (err) { failed.push({ id: p.id, error: err.message }); }
    }
    sendJson(res, 200, { renamed: done.length, failed });
  });

  // ---------- charts ----------
  route('GET', /^\/api\/charts$/, async (req, res) => {
    if (!store.db.charts.length) { store.db.charts = charts.defaultCharts(); store.scheduleSave(); }
    sendJson(res, 200, { charts: store.db.charts, overview: charts.overview(store) });
  });
  route('POST', /^\/api\/charts$/, async (req, res) => {
    const b = await readBody(req);
    const c = { id: util.newId('chart'), name: String(b.name || 'Chart').slice(0, 80), type: b.type || 'bar', spec: b.spec || {} };
    store.db.charts.push(c);
    store.scheduleSave();
    sendJson(res, 201, c);
  });
  route('PATCH', /^\/api\/charts\/([\w-]+)$/, async (req, res, m) => {
    const c = store.db.charts.find((x) => x.id === m[1]);
    if (!c) throw nf('Chart not found');
    const b = await readBody(req);
    if (b.name !== undefined) c.name = String(b.name).slice(0, 80);
    if (b.type !== undefined) c.type = b.type;
    if (b.spec !== undefined) c.spec = b.spec;
    c.auto = false;
    store.scheduleSave();
    sendJson(res, 200, c);
  });
  route('DELETE', /^\/api\/charts\/([\w-]+)$/, async (req, res, m) => {
    store.db.charts = store.db.charts.filter((x) => x.id !== m[1]);
    store.scheduleSave();
    sendJson(res, 200, { ok: true });
  });
  route('POST', /^\/api\/charts\/data$/, async (req, res) => {
    const b = await readBody(req);
    sendJson(res, 200, charts.compute(store, b.spec || b));
  });
  route('POST', /^\/api\/charts\/ai$/, async (req, res) => {
    const b = await readBody(req);
    const settings = store.db.settings;
    if (!ai.isConfigured(settings)) throw nf('Turn on the AI model in Settings to describe charts in words', 422);
    const fields = store.db.fields.map((f) => f.id + ' (' + f.name + ', ' + f.type + ')').join('; ');
    const out = await ai.chat(settings, [
      { role: 'system', content: 'You turn a request into a chart definition for a document table. Reply with JSON only: {"name": string, "type": "bar"|"column"|"line"|"donut", "spec": {"groupBy": field id or "period" or "term" or "root", "bucket": "day"|"month"|"year" (only for dates and period), "metric": "count"|"sum"|"avg", "valueField": "amount"|"size"|"pages" (only for sum/avg), "limit": number}}. Fields: ' + fields + '. Use "period" for time series of the document date, "term" for the most common words inside document contents.' },
      { role: 'user', content: String(b.prompt || '') }
    ], { temperature: 0, maxTokens: 300, json: true });
    const j = ai.parseJsonLoose(out.text);
    const ok = new Set(store.db.fields.map((f) => f.id).concat(['period', 'term', 'root']));
    if (!j.spec || !ok.has(j.spec.groupBy)) throw nf('The AI could not map that to a chart. Try naming a field, like "documents per correspondent".', 422);
    sendJson(res, 200, { name: j.name || 'Chart', type: ['bar', 'column', 'line', 'donut'].includes(j.type) ? j.type : 'bar', spec: j.spec });
  });

  // ---------- CSV export for the UI ----------
  route('GET', /^\/api\/export\.csv$/, async (req, res) => {
    const docs = await runDocsQuery(req.query, { raw: true });
    const includeText = req.query.get('text') === '1';
    const cols = automation.columnsFor(store, (req.query.get('fields') || '').split(',').filter(Boolean), includeText);
    const body = automation.toCsv(docs.map((d) => automation.rowFor(store, d, cols)), cols, { bom: true });
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="papergrid-export.csv"', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  });

  // ---------- API tokens and webhooks ----------
  route('GET', /^\/api\/tokens$/, async (req, res) => sendJson(res, 200, { tokens: store.db.settings.api.tokens.map(automation.publicToken) }));
  route('POST', /^\/api\/tokens$/, async (req, res) => {
    const b = await readBody(req);
    sendJson(res, 201, automation.createToken(store, b.name, b.scope));
  });
  route('DELETE', /^\/api\/tokens\/([\w-]+)$/, async (req, res, m) => {
    store.db.settings.api.tokens = store.db.settings.api.tokens.filter((t) => t.id !== m[1]);
    store.scheduleSave();
    sendJson(res, 200, { ok: true });
  });
  const hookView = (h) => Object.assign({}, h, { secret: h.secret ? '********' : '' });
  route('GET', /^\/api\/webhooks$/, async (req, res) => sendJson(res, 200, { webhooks: hooks.list().map(hookView), recent: hooks.recent }));
  route('POST', /^\/api\/webhooks$/, async (req, res) => sendJson(res, 201, hookView(hooks.add(await readBody(req)))));
  route('PATCH', /^\/api\/webhooks\/([\w-]+)$/, async (req, res, m) => {
    const b = await readBody(req);
    if (b.secret === '********') delete b.secret;
    const h = hooks.update(m[1], b);
    if (!h) throw nf('Webhook not found');
    sendJson(res, 200, hookView(h));
  });
  route('DELETE', /^\/api\/webhooks\/([\w-]+)$/, async (req, res, m) => sendJson(res, 200, { ok: hooks.remove(m[1]) }));
  route('POST', /^\/api\/webhooks\/([\w-]+)\/send$/, async (req, res, m) => {
    const h = hooks.list().find((x) => x.id === m[1]);
    if (!h) throw nf('Webhook not found');
    const r = await hooks.sendScope(h, scopeQuery);
    sendJson(res, r.ok ? 200 : 502, r);
  });
  route('POST', /^\/api\/webhooks\/([\w-]+)\/test$/, async (req, res, m) => {
    const h = hooks.list().find((x) => x.id === m[1]);
    if (!h) throw nf('Webhook not found');
    const body = JSON.stringify({ event: 'test', at: util.nowIso(), message: 'PaperGrid test message' });
    const r = await hooks._post(h, h.format === 'csv' ? 'event,at\r\ntest,' + util.nowIso() + '\r\n' : body, h.format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json', 'test');
    hooks._record(h, 'test', r);
    sendJson(res, r.ok ? 200 : 502, r);
  });

  // ---------- public API v1 (token protected) ----------
  function v1(method, pattern, scope, handler) {
    route(method, pattern, async (req, res, m) => {
      const tok = automation.authenticate(store, req);
      if (!tok) return sendJson(res, 401, { error: 'Missing or invalid API token. Create one in PaperGrid: Automation, then send it as: Authorization: Bearer <token>' });
      if (scope === 'write' && tok.scope !== 'write') return sendJson(res, 403, { error: 'This token is read-only' });
      return handler(req, res, m, tok);
    });
  }
  async function v1Search(params, res) {
    const format = (params.get('format') || 'json').toLowerCase();
    const limit = Math.max(1, Math.min(Number(params.get('limit')) || 200, 5000));
    const offset = Math.max(0, Number(params.get('offset')) || 0);
    const includeText = (params.get('include') || '').split(',').includes('transcript');
    const all = await runDocsQuery(params, { raw: true });
    const page = all.slice(offset, offset + limit);
    if (format === 'csv') {
      const cols = automation.columnsFor(store, (params.get('fields') || '').split(',').filter(Boolean), includeText);
      const body = automation.toCsv(page.map((d) => automation.rowFor(store, d, cols)), cols, { bom: params.get('bom') === '1' });
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'X-Total-Count': String(all.length), 'Content-Length': Buffer.byteLength(body) });
      return res.end(body);
    }
    return sendJson(res, 200, { total: all.length, offset, limit, docs: page.map((d) => docPayload(d, includeText)) });
  }
  v1('GET', /^\/api\/v1\/docs$/, 'read', async (req, res) => v1Search(req.query, res));
  v1('POST', /^\/api\/v1\/search$/, 'read', async (req, res) => {
    const b = await readBody(req);
    const q = new URLSearchParams();
    for (const k of ['q', 'mode', 'format', 'limit', 'offset', 'fields', 'include', 'bom', 'view']) if (b[k] !== undefined) q.set(k, Array.isArray(b[k]) ? b[k].join(',') : String(b[k]));
    if (b.filters) q.set('filters', JSON.stringify(b.filters));
    return v1Search(q, res);
  });
  v1('GET', /^\/api\/v1\/docs\/([\w-]+)$/, 'read', async (req, res, m) => {
    const d = need(m[1]);
    sendJson(res, 200, docPayload(d, true));
  });
  v1('GET', /^\/api\/v1\/docs\/([\w-]+)\/file$/, 'read', async (req, res, m) => {
    const d = need(m[1]);
    if (!fs.existsSync(d.path)) throw nf('The file is not on disk');
    res.writeHead(200, { 'Content-Type': util.mimeFor(d.path), 'Content-Disposition': 'attachment; filename="' + encodeURIComponent(d.name) + '"', 'Content-Length': fs.statSync(d.path).size });
    fs.createReadStream(d.path).pipe(res);
  });
  v1('POST', /^\/api\/v1\/ask$/, 'read', async (req, res) => {
    const b = await readBody(req);
    const out = await indexer.embedder.ask(b.question, { maxChunks: b.maxChunks });
    logAsk(b.question, out, 'api');
    sendJson(res, 200, out);
  });
  v1('PATCH', /^\/api\/v1\/docs\/([\w-]+)$/, 'write', async (req, res, m) => {
    const d = need(m[1]);
    const patch = ctx.applyDocPatch(d, await readBody(req));
    const u = store.updateDoc(d.id, patch);
    store.reindexDoc(d.id);
    store.log(d.id, 'edit', 'Changed through the API: ' + Object.keys(patch).join(', '), 'api');
    sendJson(res, 200, docPayload(u, false));
  });
  v1('POST', /^\/api\/v1\/scan$/, 'write', async (req, res) => {
    indexer.scan(null, {}).catch(() => null);
    sendJson(res, 202, { started: true });
  });
  v1('GET', /^\/api\/v1\/stats$/, 'read', async (req, res) => sendJson(res, 200, Object.assign(store.stats(), charts.overview(store))));
  v1('GET', /^\/api\/v1\/health$/, 'read', async (req, res) => sendJson(res, 200, { ok: true, version: ctx.opts.version }));

  // ---------- backup, restore, Google Drive ----------
  const bk = () => store.db.settings.backup;
  async function runLocalBackup() {
    const r = backup.backupToDir(store, bk().dir, { includeText: bk().includeText, includeSecrets: bk().includeSecrets, keep: bk().keep });
    bk().lastBackupAt = util.nowIso(); bk().lastError = null; store.scheduleSave();
    hooks.emit('backup.done', { extra: { target: 'folder', file: r.file } });
    return r;
  }
  async function runDriveBackup() {
    const d = store.db.settings.drive;
    try {
      const r = await backup.backupToDrive(store, { includeText: bk().includeText, includeSecrets: false, keep: bk().keep });
      d.lastBackupAt = util.nowIso(); d.lastError = null; store.scheduleSave();
      hooks.emit('backup.done', { extra: { target: 'drive', name: r.name } });
      return r;
    } catch (err) { d.lastError = err.message; store.scheduleSave(); throw err; }
  }
  route('GET', /^\/api\/backup\/download$/, async (req, res) => {
    const buf = backup.pack(backup.build(store, { includeText: req.query.get('text') !== '0', includeSecrets: req.query.get('secrets') === '1' }));
    res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Disposition': 'attachment; filename="' + backup.fileName() + '"', 'Content-Length': buf.length });
    res.end(buf);
  });
  route('POST', /^\/api\/backup\/local$/, async (req, res) => {
    const r = await runLocalBackup().catch((err) => { bk().lastError = err.message; throw err; });
    sendJson(res, 200, r);
  });
  route('POST', /^\/api\/backup\/drive$/, async (req, res) => {
    try { sendJson(res, 200, await runDriveBackup()); } catch (err) { sendJson(res, err.status || 502, { error: err.message }); }
  });
  route('GET', /^\/api\/backup\/drive\/list$/, async (req, res) => {
    try { sendJson(res, 200, { files: await backup.listDrive(store) }); } catch (err) { sendJson(res, err.status || 502, { error: err.message }); }
  });
  route('POST', /^\/api\/drive\/auth-url$/, async (req, res) => {
    const port = req.socket.localPort;
    sendJson(res, 200, { url: backup.authUrl(store.db.settings, 'http://127.0.0.1:' + port + '/api/drive/callback') });
  });
  route('GET', /^\/api\/drive\/callback$/, async (req, res) => {
    const page = (title, msg) => { const html = '<!doctype html><meta charset="utf-8"><title>PaperGrid</title><body style="font-family:system-ui;max-width:520px;margin:15vh auto;padding:0 20px"><h2>' + title + '</h2><p>' + msg + '</p>'; res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html); };
    if (req.query.get('error')) return page('Google Drive was not connected', 'Google said: ' + String(req.query.get('error')).replace(/[<>&]/g, ''));
    try {
      await backup.handleCallback(store, req.query.get('code'), req.query.get('state'));
      broadcast('drive', { connected: true });
      page('Google Drive connected', 'You can close this tab and go back to PaperGrid.');
    } catch (err) { page('Google Drive was not connected', String(err.message).replace(/[<>&]/g, '')); }
  });
  async function doRestore(buf, mode) {
    const bundle = backup.unpack(buf);
    return backup.restore(store, bundle, { mode });
  }
  route('POST', /^\/api\/backup\/restore$/, async (req, res) => {
    const buf = await readRaw(req, 300 * 1024 * 1024);
    sendJson(res, 200, await doRestore(buf, req.query.get('mode')));
  });
  route('POST', /^\/api\/backup\/restore-drive$/, async (req, res) => {
    const b = await readBody(req);
    try { sendJson(res, 200, await doRestore(await backup.downloadFromDrive(store, b.fileId), b.mode)); } catch (err) { sendJson(res, err.status || 502, { error: err.message }); }
  });
  route('POST', /^\/api\/backup\/restore-local$/, async (req, res) => {
    const b = await readBody(req);
    const dir = bk().dir;
    let file = String(b.path || '');
    if (!file && dir && fs.existsSync(dir)) {
      const list = fs.readdirSync(dir).filter((f) => /^papergrid-backup-.*\.json\.gz$/.test(f)).sort();
      if (list.length) file = path.join(dir, list[list.length - 1]);
    }
    if (!file || !fs.existsSync(file)) throw nf('No backup file found. Give a path or set a backup folder.', 400);
    sendJson(res, 200, await doRestore(fs.readFileSync(file), b.mode));
  });
  route('GET', /^\/api\/backup\/local\/list$/, async (req, res) => {
    const dir = bk().dir;
    const files = dir && fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^papergrid-backup-.*\.json\.gz$/.test(f)).sort().reverse().map((f) => ({ name: f, path: path.join(dir, f), size: fs.statSync(path.join(dir, f)).size })) : [];
    sendJson(res, 200, { files });
  });

  // scheduled backups: checked every 10 minutes
  const backupTimer = setInterval(() => {
    const cfg = bk();
    const due = (iso) => !iso || Date.now() - new Date(iso).getTime() >= Math.max(1, Number(cfg.everyHours) || 24) * 3600000;
    if (cfg.auto && cfg.dir && due(cfg.lastBackupAt)) runLocalBackup().catch((e) => { cfg.lastError = e.message; });
    const d = store.db.settings.drive;
    if (d.auto && d.refreshToken && due(d.lastBackupAt)) runDriveBackup().catch(() => null);
  }, 600000);
  if (backupTimer.unref) backupTimer.unref();

  ctx.hooks = hooks;
}

module.exports = { register };
