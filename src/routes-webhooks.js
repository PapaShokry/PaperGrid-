'use strict';
/**
 * API token and webhook management routes.
 */
const util = require('./util');

function register(ctx) {
  const { route, sendJson, readBody, store, automation, nf, hooks, scopeQuery } = ctx;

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
}

module.exports = { register };
