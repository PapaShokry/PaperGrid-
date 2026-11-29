'use strict';
/** Keyword search index: tokenizing, ranking and snippets. */

const AR_DIACRITICS = /[\u0617-\u061A\u064B-\u0652\u0670\u06D6-\u06ED]/g;
const TOKEN_RE = /[\p{L}\p{N}]+/gu;
const STOP = new Set(('a an and are as at be been but by for from had has have he her his i if in into is it its me my no not of on or our she so that the their them then there these they this those to was we were what when where which who will with you your').split(' '));

function normalize(s) {
  let t = String(s || '').toLowerCase();
  t = t.replace(AR_DIACRITICS, '');
  t = t.replace(/[\u0622\u0623\u0625\u0671]/g, '\u0627');
  t = t.replace(/\u0649/g, '\u064a');
  t = t.replace(/\u0629/g, '\u0647');
  try {
    t = t.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  } catch (e) { /* older runtimes */ }
  return t;
}

function tokenize(s) {
  const out = [];
  const m = normalize(s).match(TOKEN_RE);
  if (!m) return out;
  for (const raw of m) {
    if (raw.length < 2 && !/\d/.test(raw)) continue;
    out.push(raw);
  }
  return out;
}

function termsOf(query) {
  const terms = [];
  const seen = new Set();
  for (const t of tokenize(query)) {
    if (STOP.has(t) && terms.length > 0) continue;
    if (seen.has(t)) continue;
    seen.add(t);
    terms.push(t);
  }
  return terms;
}

const FIELD_WEIGHT = { name: 8, tags: 5, folder: 2, text: 1 };

class SearchIndex {
  constructor() {
    this.postings = new Map(); // token -> Map(docId -> weight)
    this.docs = new Map();     // docId -> {len}
  }

  get size() {
    return this.docs.size;
  }

  add(id, parts) {
    this.remove(id);
    const p = parts || {};
    let len = 0;
    const local = new Map();
    for (const field of Object.keys(FIELD_WEIGHT)) {
      const value = p[field];
      if (!value) continue;
      const tokens = Array.isArray(value) ? value.flatMap((v) => tokenize(v)) : tokenize(value);
      const weight = FIELD_WEIGHT[field];
      for (const tok of tokens) {
        len++;
        local.set(tok, (local.get(tok) || 0) + weight);
      }
    }
    for (const [tok, w] of local) {
      let bucket = this.postings.get(tok);
      if (!bucket) {
        bucket = new Map();
        this.postings.set(tok, bucket);
      }
      bucket.set(id, Math.min(w, 200));
    }
    this.docs.set(id, { len });
  }

  remove(id) {
    if (!this.docs.has(id)) return;
    this.docs.delete(id);
    for (const [tok, bucket] of this.postings) {
      if (bucket.delete(id) && bucket.size === 0) this.postings.delete(tok);
    }
  }

  has(id) {
    return this.docs.has(id);
  }

  clear() {
    this.postings.clear();
    this.docs.clear();
  }

  _postingFor(term, allowPrefix) {
    const exact = this.postings.get(term);
    const merged = new Map();
    if (exact) for (const [id, w] of exact) merged.set(id, w);
    if (allowPrefix && term.length >= 2) {
      let expansions = 0;
      for (const [tok, bucket] of this.postings) {
        if (expansions >= 40) break;
        if (tok === term || !tok.startsWith(term)) continue;
        expansions++;
        for (const [id, w] of bucket) merged.set(id, (merged.get(id) || 0) + w * 0.6);
      }
    }
    return merged;
  }

  search(query, opts) {
    const options = opts || {};
    const terms = termsOf(query);
    if (!terms.length) return null;
    const N = Math.max(this.docs.size, 1);
    const scored = new Map();
    const perTerm = terms.map((t, i) => this._postingFor(t, i === terms.length - 1 && options.prefix !== false));

    // Documents matching every term rank first; if nothing matches all terms, fall back to any.
    const allIds = new Set(perTerm[0] ? perTerm[0].keys() : []);
    for (const posting of perTerm.slice(1)) {
      for (const id of allIds) if (!posting.has(id)) allIds.delete(id);
    }
    const strict = allIds.size > 0;
    const candidateSets = strict ? perTerm : perTerm.filter((p) => p && p.size);

    for (const posting of candidateSets) {
      if (!posting) continue;
      const df = posting.size;
      const idf = Math.log(1 + N / Math.max(df, 1));
      for (const [id, weight] of posting) {
        const score = idf * (1 + Math.log(1 + weight));
        scored.set(id, (scored.get(id) || 0) + score);
      }
    }
    const results = Array.from(scored, ([id, score]) => ({ id, score }));
    results.sort((a, b) => b.score - a.score);
    return results;
  }
}

// Build a short highlight window around the first matching term in the text.
function snippet(text, query, size) {
  const width = size || 200;
  const body = String(text || '').replace(/\s+/g, ' ').trim();
  if (!body) return '';
  const terms = termsOf(query);
  if (!terms.length) return body.slice(0, width);
  const lower = body.toLowerCase();
  let best = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0 && (best < 0 || idx < best)) best = idx;
  }
  if (best < 0) return body.slice(0, width);
  const start = Math.max(0, best - Math.floor(width / 3));
  const out = body.slice(start, start + width);
  return (start > 0 ? '\u2026' : '') + out + (start + width < body.length ? '\u2026' : '');
}

module.exports = { SearchIndex, tokenize, termsOf, normalize, snippet };
