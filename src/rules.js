'use strict';
/** Filing rules: match documents, plan changes and apply them. */
const util = require('./util');
const { normAr, tokens } = require('./text');

// A rule: { id, name, enabled, match: 'all'|'any', conditions: [{field, op, value}],
//           actions: { addTags: [], correspondent, docType, overwrite, rename, move }, stats }
const FIELDS = ['text', 'name', 'folder', 'ext', 'kind', 'correspondent', 'docType', 'tags', 'amount', 'size'];

function fieldText(store, doc, field) {
  switch (field) {
    case 'text': return (store.readText(doc.id) || doc.excerpt || '') + '\n' + (doc.summary || '');
    case 'name': return doc.name || '';
    case 'folder': return doc.relPath ? doc.relPath.replace(/\\/g, '/').split('/').slice(0, -1).join('/') : '';
    case 'ext': return String(doc.ext || '').replace('.', '');
    case 'tags': return (doc.tags || []).join(' ');
    default: return doc[field] === null || doc[field] === undefined ? '' : String(doc[field]);
  }
}

function condMatches(store, doc, c) {
  const raw = fieldText(store, doc, c.field);
  const op = c.op || 'contains';
  const value = String(c.value === undefined ? '' : c.value);
  if (op === 'gt' || op === 'lt') {
    const n = Number(c.field === 'amount' ? doc.amount : (c.field === 'size' ? doc.size : raw));
    return op === 'gt' ? n > Number(value) : n < Number(value);
  }
  if (op === 'empty') return !raw.trim();
  if (op === 'notempty') return !!raw.trim();
  if (op === 'regex') {
    try { return new RegExp(value, 'iu').test(raw); } catch (e) { return false; }
  }
  const a = normAr(raw);
  const b = normAr(value);
  if (op === 'is') return a.trim() === b.trim();
  if (op === 'startswith') return a.trim().startsWith(b);
  if (op === 'notcontains') return !a.includes(b);
  return a.includes(b);
}

function matches(store, doc, rule) {
  const conds = (rule.conditions || []).filter((c) => c && c.field);
  if (!conds.length) return false;
  return rule.match === 'any' ? conds.some((c) => condMatches(store, doc, c)) : conds.every((c) => condMatches(store, doc, c));
}

// What a rule would change on this document. Only fills blanks unless actions.overwrite is set.
function plan(store, doc, rule) {
  const a = rule.actions || {};
  const patch = {};
  const notes = [];
  if (a.correspondent && (a.overwrite || !doc.correspondent) && doc.correspondent !== a.correspondent) {
    patch.correspondent = a.correspondent; notes.push('correspondent: ' + a.correspondent);
  }
  if (a.docType && (a.overwrite || !doc.docType) && doc.docType !== a.docType) {
    patch.docType = a.docType; notes.push('type: ' + a.docType);
  }
  const addTags = (a.addTags || []).map((t) => String(t).trim()).filter(Boolean);
  const missing = addTags.filter((t) => !(doc.tags || []).some((x) => x.toLowerCase() === t.toLowerCase()));
  if (missing.length) { patch.addTags = missing; notes.push('tags: +' + missing.join(', +')); }
  if (a.expiryDays && !doc.expiryDate) {
    const base = doc.docDate ? new Date(doc.docDate) : new Date(doc.mtime || Date.now());
    patch.expiryDate = new Date(base.getTime() + Number(a.expiryDays) * 86400000).toISOString();
    notes.push('expires in ' + a.expiryDays + ' days');
  }
  return { patch, notes, rename: !!a.rename, move: !!a.move };
}

function applyPatch(store, doc, p, by) {
  const patch = {};
  for (const k of ['correspondent', 'docType', 'expiryDate']) if (p[k]) patch[k] = p[k];
  if (p.correspondent) store.ensureCorrespondent(p.correspondent);
  if (p.docType) store.ensureDocType(p.docType);
  if (p.addTags && p.addTags.length) {
    const set = new Set(doc.tags || []);
    for (const t of p.addTags) { const e = store.ensureTag(t); if (e) set.add(e.name); }
    patch.tags = Array.from(set);
  }
  if (!Object.keys(patch).length) return doc;
  const updated = store.updateDoc(doc.id, patch);
  store.reindexDoc(doc.id);
  return updated;
}

// Evaluate all enabled rules for a document. Returns the list of matching rules with their planned changes.
function evaluate(store, doc) {
  const out = [];
  for (const rule of store.db.rules) {
    if (!rule.enabled) continue;
    if (!matches(store, doc, rule)) continue;
    const p = plan(store, doc, rule);
    out.push({ rule, plan: p });
    if (rule.stopOnMatch) break;
  }
  return out;
}

function applyToDoc(store, doc, opts) {
  const o = opts || {};
  const hits = evaluate(store, doc);
  const applied = [];
  let cur = doc;
  for (const h of hits) {
    const hasChange = Object.keys(h.plan.patch).length > 0;
    if (!o.dryRun && hasChange) {
      cur = applyPatch(store, cur, h.plan.patch, 'rule');
      store.log(cur.id, 'rule', 'Rule "' + h.rule.name + '": ' + h.plan.notes.join('; '), 'rule');
      h.rule.stats = h.rule.stats || { applied: 0, lastAt: null };
      h.rule.stats.applied++;
      h.rule.stats.lastAt = util.nowIso();
      store.scheduleSave();
    }
    applied.push({ ruleId: h.rule.id, rule: h.rule.name, notes: h.plan.notes, rename: h.plan.rename, move: h.plan.move, changes: hasChange });
  }
  return { doc: cur, applied };
}

// ---------- learning from the library ----------
function docTokenSet(store, doc) {
  const text = (store.readText(doc.id) || doc.excerpt || '').slice(0, 4000);
  const set = new Set(tokens(doc.name + ' ' + text));
  for (const t of tokens((doc.relPath || '').replace(/[\\/]/g, ' '), { min: 3 })) set.add('folder:' + t);
  if (doc.ext) set.add('ext:' + String(doc.ext).replace('.', ''));
  return set;
}

// Suggest rules from labels the user already assigned: a word that (almost) always goes with a label.
function suggestRules(store, opts) {
  const o = opts || {};
  const minSupport = o.minSupport || 3;
  const minPrecision = o.minPrecision || 0.85;
  const docs = Array.from(store.docs.values()).filter((d) => !d.trashed && !d.missing);
  const sets = new Map();
  const df = new Map();
  for (const d of docs) {
    const s = docTokenSet(store, d);
    sets.set(d.id, s);
    for (const t of s) df.set(t, (df.get(t) || 0) + 1);
  }
  const labels = new Map(); // key -> {kind, value, ids}
  const add = (kind, value, id) => {
    const key = kind + '\u0000' + value;
    if (!labels.has(key)) labels.set(key, { kind, value, ids: [] });
    labels.get(key).ids.push(id);
  };
  for (const d of docs) {
    if (d.docType) add('docType', d.docType, d.id);
    if (d.correspondent) add('correspondent', d.correspondent, d.id);
    for (const t of d.tags || []) add('tag', t, d.id);
  }
  const existing = new Set(store.db.rules.map((r) => JSON.stringify([r.conditions, r.actions])));
  const out = [];
  for (const L of labels.values()) {
    if (L.ids.length < minSupport) continue;
    if (docs.length > 10 && L.ids.length > docs.length * 0.9) continue;
    const counts = new Map();
    for (const id of L.ids) for (const t of sets.get(id)) counts.set(t, (counts.get(t) || 0) + 1);
    const cands = [];
    for (const [t, c] of counts) {
      const total = df.get(t) || c;
      const precision = c / total;
      const coverage = c / L.ids.length;
      if (c < minSupport || precision < minPrecision || coverage < 0.4) continue;
      cands.push({ t, c, precision, coverage, score: precision * coverage });
    }
    cands.sort((a, b) => b.score - a.score || b.t.length - a.t.length);
    const pick = cands.slice(0, 3);
    if (!pick.length) continue;
    const conditions = pick.map((p) => {
      if (p.t.startsWith('folder:')) return { field: 'folder', op: 'contains', value: p.t.slice(7) };
      if (p.t.startsWith('ext:')) return { field: 'ext', op: 'is', value: p.t.slice(4) };
      return { field: 'text', op: 'contains', value: p.t };
    });
    const actions = L.kind === 'tag' ? { addTags: [L.value] } : (L.kind === 'docType' ? { docType: L.value } : { correspondent: L.value });
    const key = JSON.stringify([conditions, actions]);
    if (existing.has(key)) continue;
    const matched = new Set();
    for (const d of docs) if (conditions.some((c) => condMatches(store, d, c))) matched.add(d.id);
    const hits = L.ids.filter((id) => matched.has(id)).length;
    out.push({
      name: (L.kind === 'tag' ? 'Tag ' : L.kind === 'docType' ? 'Type ' : 'From ') + L.value,
      match: 'any', enabled: true, conditions, actions,
      evidence: { label: L.value, kind: L.kind, labelled: L.ids.length, wouldMatch: matched.size, correct: hits, precision: matched.size ? +(hits / matched.size).toFixed(2) : 0 }
    });
  }
  out.sort((a, b) => b.evidence.correct - a.evidence.correct);
  return out.slice(0, o.limit || 25);
}

// Nearest labelled neighbours vote for a type, correspondent and tags.
function suggestForDoc(store, doc, ctx) {
  const mine = docTokenSet(store, doc);
  if (!mine.size) return null;
  const cache = ctx && ctx.sets ? ctx.sets : new Map();
  const scored = [];
  for (const d of store.docs.values()) {
    if (d.id === doc.id || d.trashed || d.missing) continue;
    if (!d.docType && !d.correspondent && !(d.tags || []).length) continue;
    let s = cache.get(d.id);
    if (!s) { s = docTokenSet(store, d); cache.set(d.id, s); }
    let inter = 0;
    for (const t of mine) if (s.has(t)) inter++;
    if (!inter) continue;
    const sim = inter / Math.sqrt(mine.size * s.size);
    if (sim >= 0.08) scored.push({ d, sim });
  }
  scored.sort((a, b) => b.sim - a.sim);
  const top = scored.slice(0, 5);
  if (top.length < 2) return null;
  const vote = (get) => {
    const m = new Map();
    let total = 0;
    for (const { d, sim } of top) {
      total += sim;
      for (const v of [].concat(get(d) || [])) m.set(v, (m.get(v) || 0) + sim);
    }
    return { m, total };
  };
  const out = { basis: top.map((t) => t.d.name).slice(0, 3) };
  const dt = vote((d) => d.docType);
  const bestType = Array.from(dt.m).sort((a, b) => b[1] - a[1])[0];
  if (bestType && bestType[1] / dt.total >= 0.55 && !doc.docType) out.docType = bestType[0];
  const co = vote((d) => d.correspondent);
  const bestCo = Array.from(co.m).sort((a, b) => b[1] - a[1])[0];
  if (bestCo && bestCo[1] / co.total >= 0.55 && !doc.correspondent) out.correspondent = bestCo[0];
  const tg = vote((d) => d.tags);
  const tags = Array.from(tg.m).filter(([t, w]) => w / tg.total >= 0.5 && !(doc.tags || []).includes(t)).map(([t]) => t).slice(0, 4);
  if (tags.length) out.tags = tags;
  if (!out.docType && !out.correspondent && !out.tags) return null;
  return out;
}

module.exports = { FIELDS, matches, evaluate, plan, applyToDoc, applyPatch, suggestRules, suggestForDoc };
