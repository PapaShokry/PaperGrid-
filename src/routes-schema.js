'use strict';
/**
 * Schema routes: tags/correspondents/doc-types registries, custom fields and saved views.
 */

function register(ctx) {
  const { route, sendJson, sendError, readBody, store } = ctx;

  route('GET', /^\/api\/registries$/, async (req, res) => sendJson(res, 200, {
    tags: store.db.tags, correspondents: store.db.correspondents, docTypes: store.db.docTypes
  }));
  route('POST', /^\/api\/registries\/(tags|correspondents|docTypes)$/, async (req, res, m) => {
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    if (!name) return sendError(res, Object.assign(new Error('A name is required'), { status: 400 }));
    let entry;
    if (m[1] === 'tags') entry = store.ensureTag(name, body.color);
    else if (m[1] === 'correspondents') entry = store.ensureCorrespondent(name);
    else entry = store.ensureDocType(name);
    sendJson(res, 201, entry);
  });
  route('PATCH', /^\/api\/registries\/(tags|correspondents|docTypes)\/([\w-]+)$/, async (req, res, m) => {
    const body = await readBody(req);
    const entry = store.renameRegistryEntry(m[1], m[2], body.name);
    if (entry && m[1] === 'tags' && body.color) entry.color = body.color;
    sendJson(res, entry ? 200 : 404, entry || { error: 'Not found' });
  });
  route('DELETE', /^\/api\/registries\/(tags|correspondents|docTypes)\/([\w-]+)$/, async (req, res, m) => {
    const ok = store.deleteRegistryEntry(m[1], m[2]);
    sendJson(res, ok ? 200 : 404, { ok });
  });

  // ---------- fields ----------
  route('POST', /^\/api\/fields$/, async (req, res) => {
    const body = await readBody(req);
    const field = store.addField(body);
    sendJson(res, 201, field);
  });
  route('PATCH', /^\/api\/fields\/([\w-]+)$/, async (req, res, m) => {
    const body = await readBody(req);
    const field = store.updateField(m[1], body);
    sendJson(res, field ? 200 : 404, field || { error: 'Not found' });
  });
  route('DELETE', /^\/api\/fields\/([\w-]+)$/, async (req, res, m) => {
    const ok = store.deleteField(m[1]);
    sendJson(res, ok ? 200 : 409, { ok });
  });

  // ---------- views ----------
  route('POST', /^\/api\/views$/, async (req, res) => {
    const body = await readBody(req);
    sendJson(res, 201, store.addView(body));
  });
  route('PATCH', /^\/api\/views\/([\w-]+)$/, async (req, res, m) => {
    const body = await readBody(req);
    const view = store.updateView(m[1], body);
    sendJson(res, view ? 200 : 404, view || { error: 'Not found' });
  });
  route('DELETE', /^\/api\/views\/([\w-]+)$/, async (req, res, m) => {
    const ok = store.deleteView(m[1]);
    sendJson(res, ok ? 200 : 404, { ok });
  });

}

module.exports = { register };
