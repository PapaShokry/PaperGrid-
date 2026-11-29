'use strict';
/**
 * Rules and auto-arrange routes: suggest, apply and manage filing rules.
 */
const util = require('./util');
const rulesLib = require('./rules');

function register(ctx) {
  const { route, sendJson, readBody, store, indexer, nf, need } = ctx;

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
}

module.exports = { register };
