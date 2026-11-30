'use strict';
/**
 * Document routes: query/list, ask, per-document actions (patch, bulk, OCR, summarize, enrich, rename, move, trash, restore, reveal, text, raw).
 * register() returns { runDocsQuery } because other route modules reuse the query.
 */
const fs = require('fs');
const { contentTypeFor, attachment } = require('./http-utils');
const files = require('./files');

function register(ctx) {
  const { route, sendJson, sendError, readBody, store, indexer, logAsk, applyDocPatch, shortVal } = ctx;

  async function runDocsQuery(q, extra) {
    const ex = extra || {};
    let filters = [];
    let sorts = [];
    try {
      if (q.get('filters')) filters = JSON.parse(q.get('filters'));
    } catch (e) { filters = []; }
    try {
      if (q.get('sorts')) sorts = JSON.parse(q.get('sorts'));
    } catch (e) { sorts = []; }
    let view = null;
    if (q.get('view')) view = store.db.views.find((v) => v.id === q.get('view')) || null;
    if (view) {
      if (!filters.length) filters = view.filters || [];
      if (!sorts.length) sorts = view.sorts || [];
    }
    const mode = q.get('mode') || 'keyword';
    let rankedIds = null;
    let snippets = null;
    let note = null;
    if (q.get('q') && mode !== 'keyword') {
      if (!indexer.embedder.enabled()) {
        note = 'Semantic search is off. Turn on embeddings in Settings. Showing keyword results.';
      } else {
        try {
          if (mode === 'semantic') {
            const hits = await indexer.embedder.searchDocs(q.get('q'), 100);
            rankedIds = hits.map((h) => [h.id, h.score]);
            snippets = new Map(hits.map((h) => [h.id, h.text]));
          } else {
            const h = await indexer.embedder.hybrid(q.get('q'), 100);
            rankedIds = h.ranked;
            snippets = h.snippets;
          }
        } catch (err) {
          note = err.message + ' Showing keyword results.';
        }
      }
    }
    const result = store.query(Object.assign({
      rankedIds,
      snippets,
      q: q.get('q') || '',
      filters,
      sorts,
      groupBy: q.get('groupBy') || (view && view.groupBy) || null,
      rootId: q.get('rootId') || null,
      folder: (q.get('folder') || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') || null,
      limit: q.get('limit') || 200,
      offset: q.get('offset') || 0,
      includeTrashed: q.get('trashed') === '1'
    }, ex));
    if (note && !Array.isArray(result)) result.note = note;
    return result;
  }

  // Folder tree of one watched folder: every sub-folder with its file count (nested files included).
  route('GET', /^\/api\/folders$/, async (req, res) => {
    const rootId = new URL(req.url, 'http://x').searchParams.get('rootId');
    const counts = new Map();
    for (const d of store.docs.values()) {
      if (d.trashed || d.missing || d.rootId !== rootId) continue;
      const parts = String(d.relPath || '').replace(/\\/g, '/').split('/').slice(0, -1);
      for (let i = 1; i <= parts.length; i++) { const p = parts.slice(0, i).join('/'); counts.set(p, (counts.get(p) || 0) + 1); }
    }
    sendJson(res, 200, { folders: Array.from(counts, ([p, n]) => ({ path: p, count: n })).sort((a, b) => a.path.localeCompare(b.path)) });
  });
  route('GET', /^\/api\/docs$/, async (req, res) => {
    sendJson(res, 200, await runDocsQuery(req.query));
  });

  route('POST', /^\/api\/ask$/, async (req, res) => {
    const body = await readBody(req);
    try {
      const out = await indexer.embedder.ask(body.question, { maxChunks: body.maxChunks });
      logAsk(body.question, out, 'app');
      sendJson(res, 200, out);
    } catch (err) {
      sendJson(res, 422, { error: err.message });
    }
  });

  route('GET', /^\/api\/embed\/stats$/, async (req, res) => sendJson(res, 200, indexer.embedder.stats()));

  route('GET', /^\/api\/docs\/([\w-]+)$/, async (req, res, m) => {
    const doc = store.getDoc(m[1]);
    if (!doc) return sendError(res, Object.assign(new Error('Document not found'), { status: 404 }));
    const text = store.readText(doc.id);
    sendJson(res, 200, Object.assign({}, doc, { text, textAvailable: !!text }));
  });

  route('PATCH', /^\/api\/docs\/([\w-]+)$/, async (req, res, m) => {
    const doc = store.getDoc(m[1]);
    if (!doc) return sendError(res, Object.assign(new Error('Document not found'), { status: 404 }));
    const body = await readBody(req);
    const patch = applyDocPatch(doc, body);
    const changedKeys = Object.keys(patch).filter((k) => JSON.stringify(patch[k]) !== JSON.stringify(doc[k]));
    const diff = changedKeys.map((k) => k === 'custom' ? 'custom fields' : k + ': ' + shortVal(doc[k]) + ' \u2192 ' + shortVal(patch[k])).join('; ');
    const updated = store.updateDoc(doc.id, patch);
    store.reindexDoc(doc.id);
    if (diff) {
      store.log(doc.id, 'edit', diff);
      indexer.bus.emit('doc.updated', store.getDoc(doc.id));
    }
    sendJson(res, 200, updated);
  });

  route('POST', /^\/api\/docs\/bulk$/, async (req, res) => {
    const body = await readBody(req);
    const ids = Array.isArray(body.ids) ? body.ids : [];
    if (!ids.length) return sendError(res, Object.assign(new Error('No documents selected'), { status: 400 }));
    let changed = 0;
    const addTags = Array.isArray(body.addTags) ? body.addTags : [];
    const removeTags = Array.isArray(body.removeTags) ? body.removeTags : [];
    for (const id of ids) {
      const doc = store.getDoc(id);
      if (!doc) continue;
      const patch = applyDocPatch(doc, body.patch || {});
      if (addTags.length || removeTags.length) {
        const set = new Set(doc.tags || []);
        for (const t of addTags) {
          const entry = store.ensureTag(t);
          if (entry) set.add(entry.name);
        }
        for (const t of removeTags) set.delete(String(t));
        patch.tags = Array.from(set);
      }
      store.updateDoc(id, patch);
      store.reindexDoc(id);
      changed++;
    }
    sendJson(res, 200, { changed, total: ids.length });
  });

  route('POST', /^\/api\/docs\/([\w-]+)\/ocr$/, async (req, res, m) => {
    const result = await indexer.runOcr(m[1]);
    sendJson(res, result.ok ? 200 : 422, result);
  });

  route('POST', /^\/api\/docs\/([\w-]+)\/summarize$/, async (req, res, m) => {
    const result = await indexer.runSummary(m[1]);
    sendJson(res, result.ok ? 200 : 422, result);
  });

  route('POST', /^\/api\/docs\/([\w-]+)\/enrich$/, async (req, res, m) => {
    const result = await indexer.runEnrich(m[1]);
    sendJson(res, result.ok ? 200 : 422, result);
  });

  route('POST', /^\/api\/docs\/([\w-]+)\/rename$/, async (req, res, m) => {
    const doc = store.getDoc(m[1]);
    if (!doc) return sendError(res, Object.assign(new Error('Document not found'), { status: 404 }));
    const body = await readBody(req);
    const before = doc.name;
    const updated = await files.rename(store, doc, body.name);
    store.reindexDoc(updated.id);
    store.log(updated.id, 'rename', before + ' \u2192 ' + updated.name);
    sendJson(res, 200, updated);
  });

  route('POST', /^\/api\/docs\/([\w-]+)\/move$/, async (req, res, m) => {
    const doc = store.getDoc(m[1]);
    if (!doc) return sendError(res, Object.assign(new Error('Document not found'), { status: 404 }));
    const body = await readBody(req);
    const updated = await files.moveToRoot(store, doc, body.rootId);
    store.reindexDoc(updated.id);
    store.log(updated.id, 'move', 'Moved to ' + updated.relPath);
    sendJson(res, 200, updated);
  });

  route('POST', /^\/api\/docs\/([\w-]+)\/trash$/, async (req, res, m) => {
    const doc = store.getDoc(m[1]);
    if (!doc) return sendError(res, Object.assign(new Error('Document not found'), { status: 404 }));
    const updated = await files.trash(store, doc);
    store.log(updated.id, 'trash', 'Moved to the PaperGrid trash');
    sendJson(res, 200, updated);
  });

  route('POST', /^\/api\/docs\/([\w-]+)\/restore$/, async (req, res, m) => {
    const doc = store.getDoc(m[1]);
    if (!doc) return sendError(res, Object.assign(new Error('Document not found'), { status: 404 }));
    const updated = await files.restore(store, doc);
    store.reindexDoc(updated.id);
    store.log(updated.id, 'restore', 'Restored from the trash');
    sendJson(res, 200, updated);
  });

  route('POST', /^\/api\/docs\/([\w-]+)\/reveal$/, async (req, res, m) => {
    const doc = store.getDoc(m[1]);
    if (!doc) return sendError(res, Object.assign(new Error('Document not found'), { status: 404 }));
    files.reveal(doc);
    sendJson(res, 200, { ok: true });
  });

  route('GET', /^\/api\/docs\/([\w-]+)\/text$/, async (req, res, m) => {
    const doc = store.getDoc(m[1]);
    if (!doc) return sendError(res, Object.assign(new Error('Document not found'), { status: 404 }));
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(store.readText(doc.id));
  });

  route('GET', /^\/api\/docs\/([\w-]+)\/raw$/, async (req, res, m) => {
    const doc = store.getDoc(m[1]);
    if (!doc) return sendError(res, Object.assign(new Error('Document not found'), { status: 404 }));
    if (!fs.existsSync(doc.path)) return sendError(res, Object.assign(new Error('The file is not on disk'), { status: 404 }));
    const stat = fs.statSync(doc.path);
    const download = req.query.get('download') === '1';
    const headers = {
      'Content-Type': contentTypeFor(doc.path),
      'Cache-Control': 'no-store',
      'Accept-Ranges': 'bytes'
    };
    if (download) headers['Content-Disposition'] = attachment(doc.name);
    const range = req.headers.range;
    if (range && /^bytes=\d*-\d*$/.test(range)) {
      const [startRaw, endRaw] = range.replace('bytes=', '').split('-');
      let start = startRaw ? parseInt(startRaw, 10) : 0;
      let end = endRaw ? parseInt(endRaw, 10) : stat.size - 1;
      if (Number.isNaN(start)) start = 0;
      if (Number.isNaN(end) || end >= stat.size) end = stat.size - 1;
      if (start > end) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + stat.size });
        return res.end();
      }
      headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + stat.size;
      headers['Content-Length'] = end - start + 1;
      res.writeHead(206, headers);
      return fs.createReadStream(doc.path, { start, end }).pipe(res);
    }
    headers['Content-Length'] = stat.size;
    res.writeHead(200, headers);
    fs.createReadStream(doc.path).pipe(res);
  });

  return { runDocsQuery };
}

module.exports = { register };
