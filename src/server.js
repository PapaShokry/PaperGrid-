'use strict';
/**
 * HTTP server. Builds the route table from the route modules, applies the
 * local-only / token-protected access rules and serves the UI files.
 */
const http = require('http');
const automation = require('./automation');
const { sendJson, sendError, readBody } = require('./http-utils');
const { createEventHub } = require('./events');
const { createAppState } = require('./app-state');
const { staticNameFor, serveStatic } = require('./static-files');
const files = require('./files');
const util = require('./util');
const reminders = require('./reminders');
const library = require('./library');
const routes12 = require('./routes12');
const routes15 = require('./routes15');
const agent = require('./agent');
const routesSystem = require('./routes-system');
const routesDocs = require('./routes-docs');
const routesSources = require('./routes-sources');
const routesSchema = require('./routes-schema');
const routesSettings = require('./routes-settings');

function createApp(store, jobs, indexer, watcher, options) {
  const opts = options || {};
  const applog = require('./applog');
  applog.init(store.dataDir);
  applog.log('info', 'app', 'PaperGrid started', { version: opts.version, platform: process.platform, node: process.version, docs: store.docs.size, roots: store.db.roots.length });
  const events = createEventHub();
  const { broadcast } = events;
  const state = createAppState({ store, jobs, indexer, opts });

  jobs.on('update', (job) => broadcast('job', job));

  const routes = [];
  function route(method, pattern, handler) {
    routes.push({ method, pattern, handler });
  }

  registerRoutes({ route, routes, store, jobs, indexer, watcher, opts, events, broadcast, state });

  const server = http.createServer((req, res) => handleRequest(req, res, routes, opts));
  server.on('close', () => events.closeAll());
  return server;
}

/** Registers every route module in matching order (first match wins). */
function registerRoutes(env) {
  const { route, routes, store, jobs, indexer, watcher, opts, events, broadcast, state } = env;
  const ctx = Object.assign({ route, sendJson, sendError, readBody, store, jobs, indexer, watcher, opts, events, broadcast }, state);

  routesSystem.register(ctx);
  const { runDocsQuery } = routesDocs.register(ctx);
  routesSources.register(ctx);
  routesSchema.register(ctx);
  routesSettings.register(ctx);

  library.register({ route, sendJson, sendError, readBody, store, jobs, indexer, watcher, util, files, broadcast });
  routes12.register({ route, sendJson, sendError, readBody, store, jobs, indexer, watcher, broadcast, runDocsQuery, logAsk: state.logAsk, opts, util, applyDocPatch: state.applyDocPatch, reminders, automation, routes });
  routes15.register({ route, sendJson, readBody, store, jobs, files, broadcast });
  agent.register({ route, sendJson, readBody, store, jobs, indexer, watcher, automation, files, opts, getPort: () => (opts.getPort ? opts.getPort() : null) });
}

/** Handles one HTTP request: access rules, CORS for /api/v1, API routing, then static files. */
async function handleRequest(req, res, routes, opts) {
  const started = Date.now();
  let url;
  try {
    url = new URL(req.url, 'http://127.0.0.1');
  } catch (err) {
    return sendError(res, Object.assign(new Error('Bad request'), { status: 400 }));
  }
  req.query = url.searchParams;
  const pathname = url.pathname;
  res.on('finish', () => {
    if (opts.log) opts.log(req.method + ' ' + pathname + ' ' + res.statusCode + ' ' + (Date.now() - started) + 'ms');
    const ms = Date.now() - started;
    const mutating = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
    if (pathname.startsWith('/api/') && !pathname.startsWith('/api/debug/')) {
      const path0 = pathname.replace(/doc_[\w-]+/g, 'doc_*').replace(/\/(root|tag|corr|view)_[\w-]+/g, '/$1_*');
      if (mutating) require('./applog').log('audit', 'action', req.method + ' ' + path0 + ' -> ' + res.statusCode, { ms });
      else if (res.statusCode >= 400) require('./applog').log('warn', 'http', req.method + ' ' + path0 + ' -> ' + res.statusCode, { ms });
      else if (ms > 800) require('./applog').log('debug', 'http', 'slow ' + req.method + ' ' + path0, { ms });
    }
  });
  try {
    const local = automation.isLocalRequest(req);
    if (!local && !(pathname.startsWith('/api/v1/') || pathname === '/api/health')) {
      return sendError(res, Object.assign(new Error('Only the token-protected /api/v1 API is available from other machines'), { status: 403 }));
    }
    if (pathname.startsWith('/api/v1/')) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-API-Key');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    }
    if (pathname.startsWith('/api/')) {
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const match = pathname.match(r.pattern);
        if (!match) continue;
        await r.handler(req, res, match);
        return;
      }
      return sendError(res, Object.assign(new Error('Unknown endpoint ' + pathname), { status: 404 }));
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendError(res, Object.assign(new Error('Method not allowed'), { status: 405 }));
    }
    const name = staticNameFor(pathname);
    if (name) return serveStatic(res, name);
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  } catch (err) {
    sendError(res, err);
  }
}

module.exports = { createApp, sendJson, sendError };
