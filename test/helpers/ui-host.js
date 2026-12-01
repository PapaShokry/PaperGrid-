'use strict';
/**
 * Hosts the embedded UI the way the native window does, for headless Chrome on any OS:
 * the pgcore service runs with a bearer token, and a small loopback server serves public/ from disk
 * (native/src/assets.rs serves the same folder from memory) and forwards /api/* and /mcp with the token,
 * dropping the Origin header like native/src/service.rs. The page never sees the token.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const bin = path.join(__dirname, '..', '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');
const publicDir = path.join(__dirname, '..', '..', 'public');
const MIME = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', json: 'application/json' };

/** Returns { url, root, docs, data, api(path, opts), stop() }. `files` maps relative names to contents inside the watched folder. */
async function startUi(options) {
  const opts = options || {};
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-ui-'));
  const data = path.join(base, 'library');
  const legacy = path.join(base, 'legacy');
  fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, documents: [] }));
  const imp = spawnSync(bin, ['native-import', '--source', legacy, '--output', data], { encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' });
  if (imp.status !== 0) throw new Error('native-import failed: ' + imp.stderr);
  const docs = path.join(base, 'docs');
  fs.mkdirSync(docs);
  for (const [rel, content] of Object.entries(opts.files || {})) {
    const f = path.join(docs, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, content);
  }
  const token = crypto.randomBytes(32).toString('hex');
  const tokenFile = path.join(base, 'token');
  fs.writeFileSync(tokenFile, token);
  const args = ['native-serve', '--data-dir', data, '--token-file', tokenFile, '--port', '0', '--allow-write'];
  if (opts.watch !== false) args.push('--root', docs);
  const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((r) => child.once('exit', r));
  const addr = await new Promise((resolve, reject) => {
    let out = ''; let err = '';
    const timer = setTimeout(() => reject(new Error('core startup timed out ' + err)), 15000);
    child.stderr.on('data', (d) => { err += d; });
    child.once('exit', (c) => { clearTimeout(timer); reject(new Error('core exited ' + c + ' ' + err)); });
    child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { clearTimeout(timer); resolve(JSON.parse(out.trim()).address); } });
  });
  const [coreHost, corePort] = addr.split(':');
  const server = http.createServer((req, res) => {
    const u = req.url || '/';
    if (u.startsWith('/api/') || u === '/mcp') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const headers = { Host: addr, Authorization: 'Bearer ' + token, 'Content-Type': req.headers['content-type'] || 'application/json', 'Content-Length': body.length };
        const up = http.request({ host: coreHost, port: corePort, method: req.method, path: u, headers }, (r) => {
          res.writeHead(r.statusCode, { 'Content-Type': r.headers['content-type'] || 'application/json', 'Cache-Control': 'no-store' });
          r.pipe(res);
        });
        up.on('error', () => { res.statusCode = 502; res.end('{}'); });
        up.end(body);
      });
      return;
    }
    const rel = decodeURIComponent(u.split(/[?#]/)[0]).replace(/^\/+/, '') || 'index.html';
    if (rel.includes('..') || rel.includes('\\')) { res.statusCode = 404; return res.end(); }
    const f = path.join(publicDir, rel);
    if (!fs.existsSync(f) || !fs.statSync(f).isFile()) { res.statusCode = 404; return res.end(); }
    res.writeHead(200, { 'Content-Type': MIME[rel.split('.').pop()] || 'application/octet-stream' });
    res.end(fs.readFileSync(f));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  const api = async (p, init) => {
    const i = init || {};
    const r = await fetch(url + p.replace(/^\//, ''), { method: i.method || 'GET', headers: { 'Content-Type': 'application/json' }, body: i.body === undefined ? undefined : JSON.stringify(i.body) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch (e) { /* not json */ }
    return { status: r.status, json, text };
  };
  async function stop() {
    server.close(); if (server.closeAllConnections) server.closeAllConnections();
    if (child.exitCode === null) { child.kill(); await exited; }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  return { url, docs, data, base, api, stop };
}

module.exports = { startUi };
