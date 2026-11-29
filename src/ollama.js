'use strict';
// Manage a local Ollama server: status, installed models, pull with progress, delete.
// PaperGrid never installs Ollama itself. It talks to the server on this PC (or the host in settings.ollama.host).

const NAME_RE = /^[A-Za-z0-9][\w.\-]*(\/[\w.\-]+)*(:[\w.\-]+)?$/;

function hostOf(settings) {
  const h = String((settings && settings.ollama && settings.ollama.host) || '').trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(h) ? h : 'http://127.0.0.1:11434';
}

function checkName(model) {
  const m = String(model || '').trim();
  if (!m || m.length > 120 || !NAME_RE.test(m)) {
    throw Object.assign(new Error('That is not a valid model name. Example: qwen2.5:3b'), { status: 400 });
  }
  return m;
}

async function status(settings) {
  const host = hostOf(settings);
  const out = { host, running: false, version: null, models: [], loaded: [], error: null };
  try {
    const v = await fetch(host + '/api/version', { signal: AbortSignal.timeout(2500) });
    if (!v.ok) throw new Error('HTTP ' + v.status);
    out.version = (await v.json()).version || null;
    out.running = true;
  } catch (err) {
    out.error = 'Ollama is not running at ' + host + '. Install it from https://ollama.com/download and start it.';
    return out;
  }
  try {
    const t = await fetch(host + '/api/tags', { signal: AbortSignal.timeout(5000) });
    const j = await t.json();
    out.models = (j.models || []).map((m) => ({ name: m.name || m.model, size: m.size || 0, modified: m.modified_at || null, family: (m.details && m.details.family) || null, params: (m.details && m.details.parameter_size) || null }));
  } catch (err) { out.error = 'Could not list models: ' + err.message; }
  try {
    const p = await fetch(host + '/api/ps', { signal: AbortSignal.timeout(3000) });
    if (p.ok) out.loaded = ((await p.json()).models || []).map((m) => m.name || m.model);
  } catch (err) { /* older servers have no /api/ps */ }
  return out;
}

// Streams /api/pull and calls onProgress({status, completed, total, percent}). Resolves when the pull ends.
async function pull(settings, model, onProgress, signal) {
  const name = checkName(model);
  const res = await fetch(hostOf(settings) + '/api/pull', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: name, stream: true }), signal
  });
  if (!res.ok || !res.body) {
    let msg = 'Ollama answered ' + res.status;
    try { msg = (await res.json()).error || msg; } catch (e) { /* keep */ }
    throw new Error(msg);
  }
  const decoder = new TextDecoder();
  let buf = '';
  let last = null;
  const handle = (line) => {
    if (!line.trim()) return;
    let j;
    try { j = JSON.parse(line); } catch (e) { return; }
    if (j.error) throw new Error(j.error);
    last = j;
    const total = j.total || 0;
    const completed = j.completed || 0;
    onProgress({ status: j.status || '', completed, total, percent: total ? Math.min(100, Math.round((completed / total) * 100)) : null });
  };
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i)); buf = buf.slice(i + 1); }
  }
  handle(buf);
  if (!last || last.status !== 'success') throw new Error('The download ended before Ollama reported success.');
  return true;
}

async function remove(settings, model) {
  const name = checkName(model);
  const res = await fetch(hostOf(settings) + '/api/delete', {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: name }), signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) {
    let msg = 'Ollama answered ' + res.status;
    try { msg = (await res.json()).error || msg; } catch (e) { /* keep */ }
    throw new Error(msg);
  }
  return true;
}

// Suggested models. Sizes are only given where PaperGrid's Model guide already verified them.
const CATALOG = [
  { model: 'qwen2.5:3b', use: 'ai', note: 'Summaries and the Ask box on modest hardware (about 1.9 GB).' },
  { model: 'qwen2.5vl:3b', use: 'vlm', note: 'Reads scans and photos, including Arabic (about 3.2 GB).' },
  { model: 'qwen2.5vl:7b', use: 'vlm', note: 'More accurate vision OCR, needs more memory.' },
  { model: 'embeddinggemma', use: 'embed', note: 'Small multilingual embeddings (about 622 MB).' },
  { model: 'bge-m3', use: 'embed', note: 'Strong multilingual search including Arabic.' },
  { model: 'qwen3-embedding:0.6b', use: 'embed', note: 'Multilingual embeddings with long inputs (about 639 MB).' }
];

module.exports = { status, pull, remove, hostOf, checkName, CATALOG };
