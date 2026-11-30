'use strict';
// A short in-memory log of the model requests PaperGrid makes (summaries, vision OCR, embeddings),
// so Settings can show live activity. It keeps no prompts, no keys and no document text.
const LIMIT = 200;
const entries = [];
let seq = 0;

function clean(url) {
  try { const u = new URL(url); return u.origin + u.pathname; } catch (e) { return String(url).slice(0, 120); }
}

/** fetch() that records one entry: kind (ai, vlm, embed), model, endpoint, status and time taken. */
async function tracked(kind, model, url, init) {
  const e = { id: ++seq, kind, model: String(model || ''), url: clean(url), startedAt: new Date().toISOString(), status: 'running', http: null, ms: null, error: null };
  entries.push(e);
  while (entries.length > LIMIT) entries.shift();
  const t0 = Date.now();
  try {
    const res = await fetch(url, init);
    e.http = res.status;
    e.status = res.ok ? 'ok' : 'error';
    if (!res.ok) e.error = 'HTTP ' + res.status;
    return res;
  } catch (err) {
    e.status = 'error';
    e.error = String((err && err.message) || err).slice(0, 200);
    throw err;
  } finally {
    e.ms = Date.now() - t0;
    try { require('./applog').log(e.status === 'error' ? 'warn' : 'debug', 'model', kind + ' request ' + e.status, { model: e.model, endpoint: e.url, http: e.http, ms: e.ms, error: e.error }); } catch (x) { /* ignore */ }
  }
}

function list(afterId) { return entries.filter((e) => e.id > (Number(afterId) || 0)).slice(-100); }

module.exports = { tracked, list };
