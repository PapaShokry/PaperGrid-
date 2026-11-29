'use strict';
/**
 * Public API v1 (token protected, safe to call from other machines).
 */
const fs = require('fs');
const util = require('./util');
const charts = require('./charts');

function register(ctx) {
  const { route, sendJson, readBody, store, indexer, runDocsQuery, logAsk, automation, nf, need, docPayload } = ctx;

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
}

module.exports = { register };
