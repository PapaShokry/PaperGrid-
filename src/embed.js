'use strict';
// Local vector index for semantic search and RAG.
// Embeddings come from any OpenAI-compatible /embeddings endpoint (Ollama embeddinggemma,
// Gemini, OpenAI, LM Studio...). Vectors are stored per document on disk and searched in memory.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const util = require('./util');
const ai = require('./ai');
const { SearchIndex } = require('./search');

const CHUNK_SIZE = 900;
const CHUNK_OVERLAP = 150;
const BATCH = 16;

function isConfigured(settings) {
  const e = (settings && settings.embed) || {};
  return !!(e.enabled && e.model && (e.baseUrl || (settings.ai && settings.ai.baseUrl)));
}

function resolveConn(settings) {
  const e = settings.embed || {};
  const a = settings.ai || {};
  const baseUrl = String(e.baseUrl || a.baseUrl || '').trim().replace(/\/+$/, '');
  const apiKey = e.apiKey || (!e.baseUrl ? a.apiKey : '') || '';
  return { baseUrl, apiKey, model: e.model, dimensions: Number(e.dimensions) || 0 };
}

// EmbeddingGemma was trained with task prefixes; other models get the text as is.
function prefixFor(model, kind, title) {
  if (/embeddinggemma/i.test(model || '')) {
    return kind === 'query' ? 'task: search result | query: ' : 'title: ' + (title || 'none') + ' | text: ';
  }
  return '';
}

function chunkText(text, size, overlap) {
  const max = size || CHUNK_SIZE;
  const keep = overlap === undefined ? CHUNK_OVERLAP : overlap;
  const body = String(text || '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').trim();
  if (!body) return [];
  if (body.length <= max) return [body];
  // split into sentence-ish units; handles Arabic question mark and full stop variants
  const units = body.split(/(?<=[.!?\u061F\u06D4\n])\s+/).filter(Boolean);
  const out = [];
  let cur = '';
  for (let unit of units) {
    while (unit.length > max) {
      if (cur) { out.push(cur); cur = ''; }
      out.push(unit.slice(0, max));
      unit = unit.slice(max - keep);
    }
    if ((cur + ' ' + unit).length > max && cur) {
      out.push(cur);
      cur = cur.slice(Math.max(0, cur.length - keep));
      const sp = cur.indexOf(' ');
      cur = sp >= 0 ? cur.slice(sp + 1) : '';
    }
    cur = cur ? cur + ' ' + unit : unit;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function normalizeVec(arr) {
  const v = Float32Array.from(arr);
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

async function embedTexts(settings, texts) {
  const conn = resolveConn(settings);
  if (!conn.baseUrl || !conn.model) throw new Error('Embeddings are not configured. Set a base URL and model in Settings.');
  const url = /\/embeddings$/.test(conn.baseUrl) ? conn.baseUrl : conn.baseUrl + '/embeddings';
  const body = { model: conn.model, input: texts };
  if (conn.dimensions) body.dimensions = conn.dimensions;
  let res;
  try {
    res = await require('./reqlog').tracked('embed', conn.model, url, {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, conn.apiKey ? { Authorization: 'Bearer ' + conn.apiKey } : {}),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120000)
    });
  } catch (err) {
    throw new Error('Could not reach the embeddings endpoint: ' + err.message);
  }
  const raw = await res.text();
  if (!res.ok) {
    let detail = raw.slice(0, 300);
    try { const p = JSON.parse(raw); detail = (p.error && (p.error.message || p.error.code)) || detail; } catch (e) { /* raw */ }
    if (res.status === 401 || res.status === 403) throw new Error('The embeddings key was rejected (' + res.status + ').');
    if (res.status === 404) throw new Error('Embeddings endpoint or model not found (' + res.status + '). For Ollama run: ollama pull embeddinggemma');
    throw new Error('Embeddings request failed (' + res.status + '): ' + detail);
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (e) { throw new Error('The embeddings endpoint returned something that is not JSON'); }
  const data = (parsed.data || []).slice().sort((a, b) => (a.index || 0) - (b.index || 0));
  if (data.length !== texts.length) throw new Error('The embeddings endpoint returned ' + data.length + ' vectors for ' + texts.length + ' inputs');
  return data.map((d) => normalizeVec(d.embedding));
}

const IDLE_UNLOAD_MS = 10 * 60 * 1000;

class Embedder {
  constructor(store, getSettings) {
    this.store = store;
    this.getSettings = getSettings || (() => store.db.settings);
    this.dir = path.join(store.dataDir, 'vectors');
    this.mem = new Map(); // docId -> { hash, model, chunks: [{text, vec}] }
    this.loaded = false;
    this.queue = [];
    this.queued = new Set();
    this.working = false;
    this.lastError = null;
  }

  enabled() {
    return isConfigured(this.getSettings());
  }

  _file(id) { return path.join(this.dir, id + '.json'); }

  // Vectors are only held in memory while semantic search or Ask is in use. After
  // IDLE_UNLOAD_MS without use they are dropped and re-read from disk on demand.
  _touch() {
    this.lastUse = Date.now();
    if (this._timer) return;
    this._timer = setInterval(() => this.unloadIfIdle(), 60 * 1000);
    if (this._timer.unref) this._timer.unref();
  }

  unloadIfIdle(now) {
    if (!this.loaded || this.working || this.queue.length) return false;
    if ((now || Date.now()) - (this.lastUse || 0) < IDLE_UNLOAD_MS) return false;
    this.mem = new Map();
    this.loaded = false;
    return true;
  }

  _load() {
    this._touch();
    if (this.loaded) return;
    this.loaded = true;
    try { fs.mkdirSync(this.dir, { recursive: true }); } catch (e) { return; }
    for (const f of fs.readdirSync(this.dir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8'));
        this.mem.set(f.slice(0, -5), {
          hash: j.hash,
          model: j.model,
          chunks: j.chunks.map((c) => ({ text: c.t, vec: new Float32Array(Buffer.from(c.v, 'base64').buffer.slice(0)) }))
        });
      } catch (e) { /* skip unreadable */ }
    }
  }

  _save(id, rec) {
    fs.mkdirSync(this.dir, { recursive: true });
    const j = {
      hash: rec.hash,
      model: rec.model,
      chunks: rec.chunks.map((c) => ({ t: c.text, v: Buffer.from(c.vec.buffer, c.vec.byteOffset, c.vec.byteLength).toString('base64') }))
    };
    util.atomicWrite(this._file(id), JSON.stringify(j));
  }

  reset() {
    this.mem = new Map();
    this.loaded = false;
    this.queue = [];
    this.queued = new Set();
    this.lastError = null;
  }

  remove(id) {
    this._load();
    this.mem.delete(id);
    try { fs.unlinkSync(this._file(id)); } catch (e) { /* ignore */ }
  }

  _sourceFor(doc) {
    const text = this.store.readText(doc.id) || doc.excerpt || '';
    const head = [doc.name, doc.correspondent, doc.docType, (doc.tags || []).join(' ')].filter(Boolean).join(' | ');
    const parts = [];
    if (doc.summary) parts.push({ text: (head ? head + '\n' : '') + doc.summary, kind: 'summary' });
    for (const c of chunkText(text)) parts.push({ text: c, kind: 'text' });
    if (!parts.length && head) parts.push({ text: head, kind: 'meta' });
    return parts;
  }

  _hashFor(parts, model) {
    const h = crypto.createHash('sha1');
    h.update(String(model));
    for (const p of parts) h.update('\u0000' + p.text);
    return h.digest('hex');
  }

  isCurrent(doc) {
    this._load();
    const settings = this.getSettings();
    if (!isConfigured(settings)) return true;
    const rec = this.mem.get(doc.id);
    if (!rec) return false;
    return rec.hash === this._hashFor(this._sourceFor(doc), resolveConn(settings).model);
  }

  pendingIds() {
    const out = [];
    for (const doc of this.store.docs.values()) {
      if (doc.trashed || doc.missing) continue;
      if (!this.isCurrent(doc)) out.push(doc.id);
    }
    return out;
  }

  async indexDoc(id) {
    this._load();
    const settings = this.getSettings();
    if (!isConfigured(settings)) return { ok: false, error: 'Embeddings are turned off' };
    const doc = this.store.getDoc(id);
    if (!doc) return { ok: false, error: 'Document not found' };
    const conn = resolveConn(settings);
    const parts = this._sourceFor(doc);
    const hash = this._hashFor(parts, conn.model);
    const cur = this.mem.get(id);
    if (cur && cur.hash === hash) return { ok: true, skipped: true, chunks: cur.chunks.length };
    if (!parts.length) { this.remove(id); return { ok: true, chunks: 0 }; }
    try {
      const inputs = parts.map((p) => prefixFor(conn.model, 'doc', doc.name) + p.text);
      const vecs = [];
      for (let i = 0; i < inputs.length; i += BATCH) {
        vecs.push(...await embedTexts(settings, inputs.slice(i, i + BATCH)));
      }
      const rec = { hash, model: conn.model, chunks: parts.map((p, i) => ({ text: p.text, vec: vecs[i] })) };
      this.mem.set(id, rec);
      this._save(id, rec);
      this.lastError = null;
      return { ok: true, chunks: rec.chunks.length };
    } catch (err) {
      this.lastError = err.message;
      return { ok: false, error: err.message };
    }
  }

  // Background queue so OCR and scans never wait on the embedding endpoint.
  enqueue(id) {
    if (!this.enabled() || this.queued.has(id)) return;
    this.queued.add(id);
    this.queue.push(id);
    this._drain();
  }

  async _drain() {
    if (this.working) return;
    this.working = true;
    try {
      while (this.queue.length) {
        const id = this.queue.shift();
        this.queued.delete(id);
        await this.indexDoc(id);
      }
    } finally {
      this.working = false;
    }
  }

  async idle() {
    while (this.working || this.queue.length) await new Promise((r) => setTimeout(r, 20));
  }

  stats() {
    this._load();
    let chunks = 0;
    for (const rec of this.mem.values()) chunks += rec.chunks.length;
    const settings = this.getSettings();
    const conn = isConfigured(settings) ? resolveConn(settings) : null;
    return {
      enabled: !!conn,
      model: conn ? conn.model : null,
      documents: this.mem.size,
      chunks,
      pending: conn ? this.pendingIds().length : 0,
      queued: this.queue.length,
      lastError: this.lastError
    };
  }

  // Top chunks across all documents by cosine similarity (vectors are unit length).
  async searchChunks(query, limit, allowed) {
    this._load();
    const settings = this.getSettings();
    if (!isConfigured(settings)) throw new Error('Semantic search needs embeddings. Turn them on in Settings.');
    const conn = resolveConn(settings);
    const [qv] = await embedTexts(settings, [prefixFor(conn.model, 'query') + query]);
    const hits = [];
    for (const [id, rec] of this.mem) {
      if (rec.model !== conn.model) continue;
      if (allowed && !allowed(id)) continue;
      for (let ci = 0; ci < rec.chunks.length; ci++) {
        const v = rec.chunks[ci].vec;
        if (v.length !== qv.length) continue;
        let dot = 0;
        for (let i = 0; i < v.length; i++) dot += v[i] * qv[i];
        hits.push({ id, chunk: ci, score: dot, text: rec.chunks[ci].text });
      }
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit || 20);
  }

  // Document-level ranking: best chunk score per document.
  async searchDocs(query, limit) {
    const store = this.store;
    const chunks = await this.searchChunks(query, 400, (id) => { const d = store.getDoc(id); return d && !d.trashed; });
    const best = new Map();
    for (const h of chunks) if (!best.has(h.id)) best.set(h.id, h);
    return Array.from(best.values()).slice(0, limit || 100);
  }

  // Reciprocal rank fusion of keyword and semantic results.
  async hybrid(query, limit) {
    const store = this.store;
    const sem = await this.searchDocs(query, 100);
    const kw = (store.index.search(query, { prefix: true }) || []).slice(0, 100);
    const score = new Map();
    const snippets = new Map();
    const K = 60;
    sem.forEach((h, i) => {
      score.set(h.id, (score.get(h.id) || 0) + 1 / (K + i + 1));
      snippets.set(h.id, h.text);
    });
    kw.forEach((h, i) => score.set(h.id, (score.get(h.id) || 0) + 1 / (K + i + 1)));
    return {
      ranked: Array.from(score, ([id, s]) => [id, s]).sort((a, b) => b[1] - a[1]).slice(0, limit || 100),
      snippets
    };
  }

  // Answer a question from the user's own documents, with numbered sources.
  async ask(question, opts) {
    const options = opts || {};
    const settings = this.getSettings();
    if (!ai.isConfigured(settings)) throw new Error('Asking questions needs an AI model. Turn it on in Settings.');
    const q = String(question || '').trim();
    if (!q) throw new Error('Type a question first');
    const store = this.store;
    // semantic chunks plus keyword matches, so exact names and numbers are not missed
    let chunks = this.enabled() ? await this.searchChunks(q, 24, (id) => { const d = store.getDoc(id); return d && !d.trashed; }) : [];
    const have = new Set(chunks.map((c) => c.id));
    const kw = (store.index.search(q, { prefix: true }) || []).slice(0, 4);
    for (const h of kw) {
      if (have.has(h.id)) continue;
      const doc = store.getDoc(h.id);
      if (!doc || doc.trashed) continue;
      const text = store.readText(doc.id) || doc.excerpt || '';
      const { snippet } = require('./search');
      chunks.push({ id: doc.id, chunk: -1, score: 0, text: snippet(text, q, 1200) });
    }
    const maxChunks = Math.min(Number(options.maxChunks) || 8, 20);
    // keep at most 3 chunks per document so one file cannot crowd out the rest
    const perDoc = new Map();
    const picked = [];
    for (const c of chunks) {
      const n = perDoc.get(c.id) || 0;
      if (n >= 3) continue;
      perDoc.set(c.id, n + 1);
      picked.push(c);
      if (picked.length >= maxChunks) break;
    }
    if (!picked.length) return { answer: 'I could not find anything about that in your indexed documents.', sources: [] };
    const sources = [];
    const srcIndex = new Map();
    let context = '';
    for (const c of picked) {
      const doc = store.getDoc(c.id);
      if (!srcIndex.has(c.id)) {
        srcIndex.set(c.id, sources.length + 1);
        sources.push({ n: sources.length + 1, id: c.id, name: doc.name, relPath: doc.relPath, quote: c.text.slice(0, 280) });
      }
      context += '[' + srcIndex.get(c.id) + '] ' + doc.name + '\n' + c.text + '\n\n';
    }
    const messages = [
      {
        role: 'system',
        content: 'You answer questions using only the document excerpts provided. Excerpts may be Arabic, English or mixed. Answer in the language of the question. Every statement must come from the excerpts and end with its citation such as [1] or [2]. If the excerpts do not contain the answer, reply that you could not find it in the user\'s documents and do not guess. Never use outside knowledge. Never invent facts, names, dates or amounts.'
      },
      { role: 'user', content: 'Excerpts:\n"""\n' + context + '"""\n\nQuestion: ' + q }
    ];
    const res = await ai.chat(settings, messages, { temperature: 0.1, maxTokens: 900 });
    const answer = String(res.text || '');
    const cited = /\[\d+\]/.test(answer);
    const refused = /(could not find|couldn't find|not found in|no information|\u0644\u0645 \u0623\u062c\u062f|\u0644\u0627 \u062a\u062d\u062a\u0648\u064a|\u0644\u0645 \u0623\u0639\u062b\u0631)/i.test(answer);
    const grounded = cited || refused;
    return {
      answer: grounded ? answer : answer + '\n\n(Warning: this answer has no citations, so it may not come from your files.)',
      sources: cited ? sources : (refused ? [] : sources),
      grounded
    };
  }
}

module.exports = { Embedder, chunkText, embedTexts, isConfigured, prefixFor, normalizeVec };
