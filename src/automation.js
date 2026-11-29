'use strict';
/** Automation helpers: CSV export, API tokens, webhooks and local-request checks. */
const crypto = require('crypto');
const util = require('./util');

// ---------- CSV ----------
function csvCell(v) {
  if (v === null || v === undefined) return '';
  let s = Array.isArray(v) ? v.join('; ') : (typeof v === 'object' ? JSON.stringify(v) : String(v));
  // neutralise spreadsheet formulas in text cells (numbers stay numbers)
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s) && !/^[-+]?\d+(\.\d+)?$/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function toCsv(rows, columns, opts) {
  const o = opts || {};
  const lines = [columns.map((c) => csvCell(c.label)).join(',')];
  for (const r of rows) lines.push(columns.map((c) => csvCell(r[c.id])).join(','));
  return (o.bom ? '\ufeff' : '') + lines.join('\r\n') + '\r\n';
}

function columnsFor(store, requested, includeText) {
  const all = store.db.fields.filter((f) => f.id !== 'versionCount').map((f) => ({ id: f.id, label: f.name }));
  const extra = [{ id: 'id', label: 'ID' }, { id: 'path', label: 'Path' }, { id: 'versions', label: 'Versions' }, { id: 'addedAt', label: 'Added' }];
  let cols = all.concat(extra);
  if (!includeText) cols = cols.filter((c) => c.id !== 'transcript');
  if (requested && requested.length) {
    const want = requested.map((r) => String(r).trim());
    cols = want.map((w) => cols.find((c) => c.id === w || c.label.toLowerCase() === w.toLowerCase())).filter(Boolean);
    if (includeText && !cols.find((c) => c.id === 'transcript') && want.includes('transcript')) cols.push({ id: 'transcript', label: 'Transcript' });
  }
  return cols;
}

function rowFor(store, doc, cols) {
  const r = {};
  for (const c of cols) {
    if (c.id === 'transcript') r[c.id] = store.readText(doc.id) || '';
    else if (c.id === 'versions') r[c.id] = (doc.versions || []).length;
    else if (c.id === 'path') r[c.id] = doc.path;
    else if (c.id === 'id') r[c.id] = doc.id;
    else if (c.id === 'addedAt') r[c.id] = doc.addedAt;
    else if (c.id === 'mtime') r[c.id] = doc.mtime ? new Date(doc.mtime).toISOString() : '';
    else r[c.id] = store.fieldValue(doc, c.id);
  }
  return r;
}

// ---------- API tokens ----------
function hashToken(t) { return crypto.createHash('sha256').update(t).digest('hex'); }

function createToken(store, name, scope) {
  const plain = 'pg_' + crypto.randomBytes(24).toString('base64url');
  const entry = { id: util.newId('tok'), name: String(name || 'Automation').slice(0, 60), hash: hashToken(plain), prefix: plain.slice(0, 7), scope: scope === 'write' ? 'write' : 'read', createdAt: util.nowIso(), lastUsedAt: null };
  store.db.settings.api.tokens.push(entry);
  store.scheduleSave();
  return { token: plain, entry: publicToken(entry) };
}

function publicToken(t) { return { id: t.id, name: t.name, prefix: t.prefix, scope: t.scope, createdAt: t.createdAt, lastUsedAt: t.lastUsedAt }; }

function authenticate(store, req) {
  const h = String(req.headers.authorization || '');
  let tok = h.startsWith('Bearer ') ? h.slice(7).trim() : String(req.headers['x-api-key'] || '').trim();
  if (!tok && req.query) tok = String(req.query.get('token') || '').trim();
  if (!tok) return null;
  const hash = hashToken(tok);
  for (const t of store.db.settings.api.tokens) {
    const a = Buffer.from(t.hash);
    const b = Buffer.from(hash);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      t.lastUsedAt = util.nowIso();
      store.scheduleSave();
      return t;
    }
  }
  return null;
}

function isLocalRequest(req) {
  const addr = (req.socket && req.socket.remoteAddress) || '';
  const loopback = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  const host = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  const hostOk = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  const proxied = !!(req.headers['x-forwarded-for'] || req.headers['x-forwarded-host'] || req.headers.forwarded || req.headers['cf-connecting-ip']);
  return loopback && hostOk && !proxied;
}

// ---------- webhooks ----------
class Webhooks {
  constructor(store, getDocPayload, log) {
    this.store = store;
    this.payload = getDocPayload;
    this.log = log || (() => {});
    this.recent = [];
    this.timer = null;
  }

  list() { return this.store.db.webhooks; }

  add(input) {
    const url = String(input.url || '').trim();
    if (!/^https?:\/\//i.test(url)) { const e = new Error('The URL must start with http:// or https://'); e.status = 400; throw e; }
    const hook = {
      id: util.newId('hook'), name: String(input.name || 'Webhook').slice(0, 80), url, enabled: input.enabled !== false,
      events: Array.isArray(input.events) ? input.events : ['doc.added', 'doc.updated'],
      format: input.format === 'csv' ? 'csv' : 'json', secret: String(input.secret || ''), includeText: !!input.includeText,
      scope: input.scope || null, everyMinutes: Math.max(0, Number(input.everyMinutes) || 0),
      lastRunAt: null, lastStatus: null, lastError: null
    };
    this.store.db.webhooks.push(hook);
    this.store.scheduleSave();
    return hook;
  }

  update(id, patch) {
    const h = this.store.db.webhooks.find((x) => x.id === id);
    if (!h) return null;
    for (const k of ['name', 'url', 'enabled', 'events', 'format', 'secret', 'includeText', 'scope', 'everyMinutes']) if (patch[k] !== undefined) h[k] = patch[k];
    this.store.scheduleSave();
    return h;
  }

  remove(id) {
    const before = this.store.db.webhooks.length;
    this.store.db.webhooks = this.store.db.webhooks.filter((x) => x.id !== id);
    this.store.scheduleSave();
    return this.store.db.webhooks.length < before;
  }

  async _post(hook, body, contentType, event) {
    const headers = { 'Content-Type': contentType, 'X-PaperGrid-Event': event, 'User-Agent': 'PaperGrid-Webhook' };
    if (hook.secret) headers['X-PaperGrid-Signature'] = 'sha256=' + crypto.createHmac('sha256', hook.secret).update(body).digest('hex');
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(hook.url, { method: 'POST', headers, body, redirect: 'follow', signal: AbortSignal.timeout(20000) });
        if (res.status >= 500) { lastErr = new Error('HTTP ' + res.status); await util.sleep(500 * (attempt + 1)); continue; }
        return { ok: res.status < 400, status: res.status };
      } catch (err) {
        lastErr = err;
        await util.sleep(500 * (attempt + 1));
      }
    }
    return { ok: false, status: 0, error: lastErr ? lastErr.message : 'failed' };
  }

  _record(hook, event, r) {
    hook.lastRunAt = util.nowIso();
    hook.lastStatus = r.ok ? 'ok ' + r.status : 'failed ' + (r.status || '');
    hook.lastError = r.ok ? null : (r.error || ('HTTP ' + r.status));
    this.recent.unshift({ at: hook.lastRunAt, hook: hook.name, event, ok: r.ok, status: r.status, error: hook.lastError });
    if (this.recent.length > 50) this.recent.pop();
    this.store.scheduleSave();
  }

  // Event delivery: JSON for everything; CSV hooks get one row per event.
  emit(event, data) {
    for (const hook of this.store.db.webhooks) {
      if (!hook.enabled || !hook.events || !hook.events.includes(event)) continue;
      const doc = data && data.doc ? this.payload(data.doc, hook.includeText) : undefined;
      const message = { event, at: util.nowIso(), doc, data: data && data.extra };
      let body; let type;
      if (hook.format === 'csv' && doc) {
        const cols = columnsFor(this.store, null, hook.includeText);
        body = toCsv([rowFor(this.store, data.doc, cols)], cols);
        type = 'text/csv; charset=utf-8';
      } else { body = JSON.stringify(message); type = 'application/json'; }
      this._post(hook, body, type, event).then((r) => this._record(hook, event, r)).catch(() => null);
    }
  }

  // Send the current result of a saved view / search as one CSV or JSON post.
  async sendScope(hook, runQuery) {
    const rows = await runQuery(hook.scope || {});
    let body; let type;
    const cols = columnsFor(this.store, null, hook.includeText);
    if (hook.format === 'csv') {
      body = toCsv(rows.map((d) => rowFor(this.store, d, cols)), cols);
      type = 'text/csv; charset=utf-8';
    } else {
      body = JSON.stringify({ event: 'export', at: util.nowIso(), count: rows.length, docs: rows.map((d) => this.payload(d, hook.includeText)) });
      type = 'application/json';
    }
    const r = await this._post(hook, body, type, 'export');
    this._record(hook, 'export', r);
    return Object.assign({ count: rows.length }, r);
  }

  startScheduler(runQuery) {
    this.stopScheduler();
    this.timer = setInterval(() => {
      const now = Date.now();
      for (const hook of this.store.db.webhooks) {
        if (!hook.enabled || !hook.everyMinutes) continue;
        const last = hook.lastScheduledAt ? new Date(hook.lastScheduledAt).getTime() : 0;
        if (now - last < hook.everyMinutes * 60000) continue;
        hook.lastScheduledAt = util.nowIso();
        this.sendScope(hook, runQuery).catch(() => null);
      }
    }, 30000);
    if (this.timer.unref) this.timer.unref();
  }

  stopScheduler() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }
}

module.exports = { toCsv, columnsFor, rowFor, createToken, publicToken, authenticate, isLocalRequest, Webhooks, csvCell };
