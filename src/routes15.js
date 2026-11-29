'use strict';
/** Routes added in 1.5: local models, providers, duplicates and agent access. */
const providers = require('./providers');
const ollama = require('./ollama');
const duplicates = require('./duplicates');

function register(ctx) {
  const { route, sendJson, readBody, store, jobs, files, broadcast } = ctx;
  const pulls = new Map(); // model -> { model, status, percent, completed, total, error, done, startedAt }
  const controllers = new Map();

  // ---------- providers ----------
  route('GET', /^\/api\/providers$/, async (req, res) => sendJson(res, 200, providers.list()));
  route('POST', /^\/api\/providers\/models$/, async (req, res) => {
    const b = await readBody(req);
    const target = ['ai', 'vlm', 'embed'].includes(b.target) ? b.target : null;
    const key = b.apiKey || (target ? store.db.settings[target].apiKey : '') || '';
    sendJson(res, 200, await providers.listModels(b.baseUrl, key));
  });

  // ---------- local models (Ollama) ----------
  route('GET', /^\/api\/ollama\/status$/, async (req, res) => {
    const st = await ollama.status(store.db.settings);
    sendJson(res, 200, Object.assign(st, { catalog: ollama.CATALOG, pulls: Array.from(pulls.values()) }));
  });
  route('POST', /^\/api\/ollama\/host$/, async (req, res) => {
    const b = await readBody(req);
    const host = String(b.host || '').trim().replace(/\/+$/, '');
    if (host && !/^https?:\/\/[^\s/]+$/i.test(host)) return sendJson(res, 400, { error: 'Use a host like http://127.0.0.1:11434' });
    store.db.settings.ollama = Object.assign({}, store.db.settings.ollama, { host });
    store.scheduleSave();
    sendJson(res, 200, { host: ollama.hostOf(store.db.settings) });
  });
  route('POST', /^\/api\/ollama\/pull$/, async (req, res) => {
    const b = await readBody(req);
    let model;
    try { model = ollama.checkName(b.model); } catch (err) { return sendJson(res, err.status || 400, { error: err.message }); }
    const cur = pulls.get(model);
    if (cur && !cur.done) return sendJson(res, 200, cur);
    const st = await ollama.status(store.db.settings);
    if (!st.running) return sendJson(res, 409, { error: st.error });
    const p = { model, status: 'starting', percent: null, completed: 0, total: 0, error: null, done: false, startedAt: Date.now() };
    pulls.set(model, p);
    const ac = new AbortController();
    controllers.set(model, ac);
    let lastSent = 0;
    ollama.pull(store.db.settings, model, (u) => {
      Object.assign(p, u);
      const now = Date.now();
      if (now - lastSent > 400) { lastSent = now; broadcast('ollama.pull', p); }
    }, ac.signal).then(() => { p.done = true; p.status = 'success'; p.percent = 100; }).catch((err) => {
      p.done = true; p.error = ac.signal.aborted ? 'Cancelled' : err.message;
    }).finally(() => { controllers.delete(model); broadcast('ollama.pull', p); });
    sendJson(res, 202, p);
  });
  route('POST', /^\/api\/ollama\/cancel$/, async (req, res) => {
    const b = await readBody(req);
    const ac = controllers.get(String(b.model || ''));
    if (ac) ac.abort();
    sendJson(res, 200, { ok: !!ac });
  });
  route('POST', /^\/api\/ollama\/delete$/, async (req, res) => {
    const b = await readBody(req);
    try { await ollama.remove(store.db.settings, b.model); sendJson(res, 200, { ok: true }); } catch (err) { sendJson(res, err.status || 502, { error: err.message }); }
  });
  // Point one of PaperGrid's model slots at an installed local model.
  route('POST', /^\/api\/ollama\/use$/, async (req, res) => {
    const b = await readBody(req);
    const slot = ['ai', 'vlm', 'embed'].includes(b.as) ? b.as : null;
    if (!slot) return sendJson(res, 400, { error: 'Choose ai, vlm or embed.' });
    let model;
    try { model = ollama.checkName(b.model); } catch (err) { return sendJson(res, 400, { error: err.message }); }
    const s = store.db.settings;
    s[slot] = Object.assign({}, s[slot], { enabled: true, baseUrl: ollama.hostOf(s) + '/v1', model, apiKey: '' });
    store.scheduleSave();
    sendJson(res, 200, { ok: true, slot, model });
  });

  // ---------- duplicates ----------
  route('GET', /^\/api\/duplicates$/, async (req, res) => sendJson(res, 200, duplicates.find(store, { minSize: Number(req.query.get('minSize')) || 0 })));
  // Moves the chosen copies to the PaperGrid trash, which can be restored. At least one copy of each file stays.
  route('POST', /^\/api\/duplicates\/trash$/, async (req, res) => {
    if (jobs.running()) return sendJson(res, 409, { error: 'Wait for the running job to finish first.' });
    const b = await readBody(req);
    const ids = Array.isArray(b.ids) ? b.ids.map(String) : [];
    const check = duplicates.checkTrash(store, ids);
    const trashed = [];
    const failed = [];
    for (const id of check.ok) {
      try { await files.trash(store, store.getDoc(id)); store.log(id, 'trash', 'Duplicate moved to the PaperGrid trash'); trashed.push(id); } catch (err) { failed.push({ id, reason: err.message }); }
    }
    broadcast('library.changed', { duplicatesTrashed: trashed.length });
    sendJson(res, 200, { trashed: trashed.length, refused: check.refused, failed });
  });
}

module.exports = { register };
