'use strict';
/**
 * Naming schema routes: preview and apply file naming templates.
 */
const naming = require('./naming');

function register(ctx) {
  const { route, sendJson, readBody, store, indexer, nf } = ctx;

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
}

module.exports = { register };
