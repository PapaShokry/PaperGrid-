'use strict';
const http = require('http');
// Opt-in agent access: a Model Context Protocol (MCP) endpoint so an AI agent on this PC can inspect PaperGrid
// settings and diagnostics. Off by default. Needs its own bearer token. Read-only unless the user also turns on
// "allow changes". Never exposes API keys, never resets, deletes or trashes anything. Every call is logged.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const util = require('./util');

const SERVER_INFO = { name: 'papergrid', version: '1.7.5' };
const SECRET_KEYS = /(apikey|secret|token|password|refresh)/i;

function hash(t) { return crypto.createHash('sha256').update(String(t)).digest('hex'); }

const remote = { srv: null, listening: false, error: null, port: null, bind: null };

function cfg(store) {
  const s = store.db.settings;
  if (!s.agent) s.agent = { enabled: false, allowWrite: false, tokenHash: '', tokenPrefix: '', createdAt: null, lastUsedAt: null };
  return s.agent;
}

function publicStatus(store, port) {
  const a = cfg(store);
  const rr = a.remote || {};
  return { remote: { enabled: !!rr.enabled, port: rr.port || 8765, bind: rr.bind || 'local', listening: !!remote.listening, error: remote.error, warning: 'Remote access is plain HTTP. Use it only inside a VPN or SSH tunnel (for example Tailscale), never open the port to the internet.' }, enabled: !!a.enabled, allowWrite: !!a.allowWrite, hasToken: !!a.tokenHash, tokenPrefix: a.tokenPrefix || '', createdAt: a.createdAt, lastUsedAt: a.lastUsedAt, endpoint: port ? 'http://127.0.0.1:' + port + '/api/agent/mcp' : null, stdio: require('./core-bridge').stdioConfig(store) };
}

function newToken(store) {
  const a = cfg(store);
  const plain = 'pgagent_' + crypto.randomBytes(24).toString('hex');
  a.tokenHash = hash(plain);
  a.tokenPrefix = plain.slice(0, 12);
  a.createdAt = util.nowIso();
  a.lastUsedAt = null;
  store.scheduleSave();
  return plain;
}

function tokenOk(store, header) {
  const a = cfg(store);
  const m = /^Bearer\s+(\S+)$/i.exec(String(header || ''));
  if (!m || !a.tokenHash) return false;
  const x = Buffer.from(hash(m[1]), 'hex');
  const y = Buffer.from(a.tokenHash, 'hex');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function redact(obj) {
  if (Array.isArray(obj)) return obj.map(redact);
  if (obj && typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (SECRET_KEYS.test(k)) out[k] = (typeof v === 'string' ? (v ? '[set]' : '') : (Array.isArray(v) ? '[' + v.length + ' hidden]' : v));
      else out[k] = redact(v);
    }
    return out;
  }
  return obj;
}

function logFile(store) { return path.join(store.dataDir, 'agent-audit.jsonl'); }

function audit(store, entry) {
  try { fs.appendFileSync(logFile(store), JSON.stringify(Object.assign({ at: util.nowIso() }, entry)) + '\n'); } catch (e) { /* ignore */ }
}

function readLog(store, limit) {
  try {
    const lines = fs.readFileSync(logFile(store), 'utf8').split('\n').filter(Boolean);
    return lines.slice(-(limit || 100)).reverse().map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
  } catch (e) { return []; }
}

const READ_TOOLS = [
  { name: 'get_status', description: 'PaperGrid version, platform, data folder, document counts and running jobs.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_settings', description: 'All PaperGrid settings. API keys, tokens and secrets are hidden.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_diagnostics', description: 'Health checks: folders on disk vs indexed, missing files, overlapping folders, data folder inside an indexed folder, duplicate summary.', inputSchema: { type: 'object', properties: {} } },
  { name: 'find_duplicates', description: 'Groups of files with identical content, with the likely reason and wasted space.', inputSchema: { type: 'object', properties: { limit: { type: 'number', description: 'Max groups, default 20' } } } },
  { name: 'list_documents', description: 'List indexed documents, optionally filtered by a name or path substring.', inputSchema: { type: 'object', properties: { contains: { type: 'string' }, limit: { type: 'number', description: 'Default 50, max 200' } } } },
  { name: 'get_audit_log', description: 'The most recent agent calls recorded by PaperGrid.', inputSchema: { type: 'object', properties: { limit: { type: 'number' } } } }
];
const WRITE_TOOLS = [
  { name: 'update_settings', description: 'Change a safe subset of settings (watch, scanOnStart, ocrEngine, ocrMaxPages, ocrLang, autoOcr, theme, versioning, reminders, and enabled/baseUrl/model of ai, vlm, embed). Keys, folders, ports, backup, API and agent settings cannot be changed.', inputSchema: { type: 'object', properties: { patch: { type: 'object' } }, required: ['patch'] } },
  { name: 'start_scan', description: 'Start a scan of the indexed folders.', inputSchema: { type: 'object', properties: {} } }
];

const SAFE_TOP = ['watch', 'scanOnStart', 'ocrEngine', 'ocrMaxPages', 'ocrLang', 'autoOcr', 'theme'];
const SAFE_NESTED = { versioning: ['enabled', 'maxVersions', 'maxFileMB'], reminders: ['enabled', 'leadDays', 'desktop'], ai: ['enabled', 'baseUrl', 'model'], vlm: ['enabled', 'baseUrl', 'model'], embed: ['enabled', 'baseUrl', 'model'] };

function register(ctx) {
  const { route, sendJson, store, jobs, indexer, watcher, automation, files, opts, getPort } = ctx;
  const duplicates = require('./duplicates');
  const ollama = require('./ollama');

  const reject = (res, status, msg) => sendJson(res, status, { error: msg });
  // The settings page uses these. A request carrying an Authorization header is an agent, not the UI.
  const uiOnly = (req, res) => {
    if (req.headers.authorization) { reject(res, 403, 'Agent tokens cannot change agent access.'); return false; }
    return true;
  };

  route('GET', /^\/api\/agent\/status$/, async (req, res) => { if (uiOnly(req, res)) sendJson(res, 200, publicStatus(store, getPort())); });
  route('POST', /^\/api\/agent\/config$/, async (req, res) => {
    if (!uiOnly(req, res)) return;
    const body = await ctx.readBody(req);
    const a = cfg(store);
    if (body.remoteEnabled !== undefined || body.remotePort !== undefined || body.remoteBind !== undefined) {
      const r = a.remote = Object.assign({ enabled: false, port: 8765, bind: 'local' }, a.remote || {});
      if (body.remotePort !== undefined) {
        const n = Number(body.remotePort);
        if (!Number.isInteger(n) || n < 1024 || n > 65535) return reject(res, 400, 'Pick a port between 1024 and 65535.');
        if (n === getPort()) return reject(res, 400, 'That port is the PaperGrid app port. Pick another.');
        r.port = n;
      }
      if (body.remoteBind !== undefined) r.bind = body.remoteBind === 'all' ? 'all' : 'local';
      if (body.remoteEnabled !== undefined) {
        if (body.remoteEnabled && !(a.enabled && a.tokenHash)) return reject(res, 400, 'Turn on agent access and create a token first.');
        r.enabled = !!body.remoteEnabled;
      }
      audit(store, { by: 'user', tool: 'remote-config', enabled: r.enabled, port: r.port, bind: r.bind });
    }
    if (body.enabled !== undefined) {
      if (body.enabled && !a.tokenHash) return reject(res, 400, 'Create a token first.');
      a.enabled = !!body.enabled;
      if (!a.enabled) a.allowWrite = false;
    }
    if (body.allowWrite !== undefined) a.allowWrite = !!body.allowWrite && a.enabled;
    store.scheduleSave();
    if (ctx.agentRemote) ctx.agentRemote.apply();
    audit(store, { by: 'user', tool: 'config', enabled: a.enabled, allowWrite: a.allowWrite });
    sendJson(res, 200, publicStatus(store, getPort()));
  });
  route('POST', /^\/api\/agent\/token$/, async (req, res) => {
    if (!uiOnly(req, res)) return;
    const plain = newToken(store);
    audit(store, { by: 'user', tool: 'token-created' });
    sendJson(res, 200, Object.assign(publicStatus(store, getPort()), { token: plain }));
  });
  route('DELETE', /^\/api\/agent\/token$/, async (req, res) => {
    if (!uiOnly(req, res)) return;
    const a = cfg(store);
    a.tokenHash = ''; a.tokenPrefix = ''; a.enabled = false; a.allowWrite = false; if (a.remote) a.remote.enabled = false; if (ctx.agentRemote) ctx.agentRemote.stop();
    store.scheduleSave();
    audit(store, { by: 'user', tool: 'token-revoked' });
    sendJson(res, 200, publicStatus(store, getPort()));
  });
  route('GET', /^\/api\/agent\/log$/, async (req, res) => { if (uiOnly(req, res)) sendJson(res, 200, { entries: readLog(store, 200) }); });

  async function callTool(name, args, a) {
    switch (name) {
      case 'get_status': {
        const s = store.stats();
        return { version: opts.version || null, platform: process.platform, dataDir: store.dataDir, documents: s.documents, missing: s.missing, trashed: s.trashed, roots: store.db.roots.map((r) => ({ label: r.label, path: r.path, exists: fs.existsSync(r.path) })), jobRunning: !!jobs.running(), agent: { allowWrite: !!a.allowWrite }, ollama: await ollama.status(store.db.settings).then((o) => ({ running: o.running, version: o.version, models: o.models.map((m) => m.name) })) };
      }
      case 'get_settings': return redact(JSON.parse(JSON.stringify(store.db.settings)));
      case 'get_diagnostics': {
        const s = store.stats();
        const d = duplicates.find(store);
        return { documents: s.documents, missing: s.missing, trashed: s.trashed, byRoot: s.byRoot, roots: store.db.roots.map((r) => ({ label: r.label, path: r.path, exists: fs.existsSync(r.path), indexed: (s.byRoot || {})[r.id] || 0 })), duplicateSummary: d.summary, likelyDuplicateCauses: d.causes, settingsProblems: [].concat(store.db.settings.ai.enabled && !store.db.settings.ai.model ? ['AI is on but no model is set'] : [], store.db.settings.vlm.enabled && !store.db.settings.vlm.baseUrl ? ['Vision OCR is on but no base URL is set'] : []) };
      }
      case 'find_duplicates': {
        const d = duplicates.find(store);
        const n = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
        return { summary: d.summary, causes: d.causes, groups: d.groups.slice(0, n).map((g) => ({ size: g.size, count: g.count, reason: g.reason, files: g.files.map((f) => f.path) })) };
      }
      case 'list_documents': {
        const n = Math.min(Math.max(Number(args.limit) || 50, 1), 200);
        const q = String(args.contains || '').toLowerCase();
        const out = [];
        for (const d of store.docs.values()) {
          if (d.trashed) continue;
          if (q && !(d.name + ' ' + d.relPath).toLowerCase().includes(q)) continue;
          out.push({ id: d.id, name: d.name, path: d.path, size: d.size, kind: d.kind, missing: !!d.missing, versions: (d.versions || []).length, tags: d.tags || [] });
          if (out.length >= n) break;
        }
        return { count: out.length, documents: out };
      }
      case 'get_audit_log': return { entries: readLog(store, Math.min(Number(args.limit) || 50, 200)) };
      case 'update_settings': {
        if (!a.allowWrite) throw Object.assign(new Error('Changes are not allowed. The user must turn on "Allow changes" in PaperGrid.'), { code: -32001 });
        const patch = args.patch && typeof args.patch === 'object' ? args.patch : {};
        const s = store.db.settings;
        const changed = [];
        const rejected = [];
        for (const [k, v] of Object.entries(patch)) {
          if (SAFE_TOP.includes(k)) { s[k] = v; changed.push(k); }
          else if (SAFE_NESTED[k] && v && typeof v === 'object') {
            for (const [k2, v2] of Object.entries(v)) {
              if (SAFE_NESTED[k].includes(k2)) { s[k][k2] = v2; changed.push(k + '.' + k2); } else rejected.push(k + '.' + k2);
            }
          } else rejected.push(k);
        }
        store.scheduleSave();
        if (watcher) watcher.refresh();
        return { changed, rejected };
      }
      case 'start_scan': {
        if (!a.allowWrite) throw Object.assign(new Error('Changes are not allowed. The user must turn on "Allow changes" in PaperGrid.'), { code: -32001 });
        if (jobs.running()) return { started: false, reason: 'A job is already running.' };
        indexer.scan(null, {}).catch(() => null);
        return { started: true };
      }
      default: throw Object.assign(new Error('Unknown tool ' + name), { code: -32602 });
    }
  }

  // Streamable HTTP clients probe with GET for a server-push stream and DELETE to end a session. We have no stream: answer fast.
  route('GET', /^\/api\/agent\/mcp$/, async (req, res) => { res.writeHead(405, { Allow: 'POST' }); res.end(); });
  route('DELETE', /^\/api\/agent\/mcp$/, async (req, res) => { res.writeHead(200); res.end(); });

  const mcpPost = async (req, res, remote) => {
    const a = cfg(store);
    if (remote ? !(a.remote && a.remote.enabled) : !automation.isLocalRequest(req)) return reject(res, 403, remote ? 'Remote access is turned off.' : 'Agent access works from this PC only.');
    if (!a.enabled) return reject(res, 403, 'Agent access is turned off in PaperGrid Settings.');
    if (!tokenOk(store, req.headers.authorization)) { audit(store, { by: 'agent', tool: 'auth', ok: false }); return reject(res, 401, 'Missing or wrong agent token.'); }
    a.lastUsedAt = util.nowIso();
    const msg = await ctx.readBody(req);
    const reply = (result) => sendJson(res, 200, { jsonrpc: '2.0', id: msg.id === undefined ? null : msg.id, result });
    const fail = (code, message) => sendJson(res, 200, { jsonrpc: '2.0', id: msg.id === undefined ? null : msg.id, error: { code, message } });
    const method = msg.method;
    if (method === 'initialize') return reply({ protocolVersion: (msg.params && msg.params.protocolVersion) || '2025-03-26', capabilities: { tools: {} }, serverInfo: SERVER_INFO, instructions: 'PaperGrid local agent access. Read-only unless the user allows changes. Every call is logged.' });
    if (method && method.startsWith('notifications/')) { res.writeHead(202); return res.end(); }
    if (method === 'ping') return reply({});
    if (method === 'tools/list') return reply({ tools: a.allowWrite ? READ_TOOLS.concat(WRITE_TOOLS) : READ_TOOLS });
    if (method === 'tools/call') {
      const p = msg.params || {};
      const args = p.arguments && typeof p.arguments === 'object' ? p.arguments : {};
      const isWrite = WRITE_TOOLS.some((t) => t.name === p.name);
      try {
        const out = await callTool(String(p.name), args, a);
        audit(store, { by: 'agent', tool: p.name, write: isWrite, args: redact(args), ok: true });
        return reply({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] });
      } catch (err) {
        audit(store, { by: 'agent', tool: p.name, write: isWrite, args: redact(args), ok: false, error: err.message });
        if (err.code === -32602) return fail(-32602, err.message);
        return reply({ isError: true, content: [{ type: 'text', text: err.message }] });
      }
    }
    return fail(-32601, 'Method not found');
  };
  route('POST', /^\/api\/agent\/mcp$/, (req, res) => mcpPost(req, res, false));

  // ---- Optional remote MCP: its own listener on a port the user picks. Off by default. It serves only /mcp, never the UI. ----
  const fails = new Map();
  const blocked = (ip) => { const f = fails.get(ip); return !!(f && f.n >= 10 && Date.now() - f.t < 60000); };
  const noteFail = (ip) => { const f = fails.get(ip); if (!f || Date.now() - f.t >= 60000) fails.set(ip, { n: 1, t: Date.now() }); else f.n++; };
  const stopRemote = () => { if (remote.srv) { try { remote.srv.close(); if (remote.srv.closeAllConnections) remote.srv.closeAllConnections(); } catch (e) { /* ignore */ } } remote.srv = null; remote.listening = false; remote.error = null; };
  const applyRemote = () => {
    stopRemote();
    const a = cfg(store);
    const r = a.remote;
    if (!(a.enabled && a.tokenHash && r && r.enabled)) return;
    const bindHost = r.bind === 'local' ? '127.0.0.1' : '0.0.0.0';
    const srv = http.createServer(async (req, res) => {
      const ip = req.socket.remoteAddress || '?';
      const pathname = String(req.url || '').split('?')[0];
      res.setHeader('Cache-Control', 'no-store');
      if (pathname !== '/mcp') { res.writeHead(404); return res.end(); }
      if (blocked(ip)) { res.setHeader('Retry-After', '60'); return reject(res, 429, 'Too many wrong tokens. Wait a minute.'); }
      if (!tokenOk(store, req.headers.authorization)) { noteFail(ip); audit(store, { by: 'remote', tool: 'auth', ok: false, ip }); return reject(res, 401, 'Missing or wrong agent token.'); }
      if (req.method === 'GET') { res.writeHead(405, { Allow: 'POST' }); return res.end(); }
      if (req.method === 'DELETE') { res.writeHead(200); return res.end(); }
      if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
      try { await mcpPost(req, res, true); } catch (err) { if (!res.headersSent) reject(res, 400, 'Bad request'); }
    });
    srv.requestTimeout = 60000; srv.headersTimeout = 15000;
    srv.on('error', (err) => { remote.listening = false; remote.error = err.code === 'EADDRINUSE' ? 'Port ' + r.port + ' is already in use.' : err.message; });
    srv.listen(r.port, bindHost, () => { remote.listening = true; remote.error = null; });
    if (srv.unref) srv.unref();
    remote.srv = srv; remote.port = r.port; remote.bind = bindHost;
  };
  ctx.agentRemote = { apply: applyRemote, stop: stopRemote };
  applyRemote();
}

module.exports = { register, publicStatus, newToken, tokenOk, redact, READ_TOOLS, WRITE_TOOLS };
