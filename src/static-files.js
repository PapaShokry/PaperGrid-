'use strict';
/** Serves the UI files from public/ or, in the single-file executable, from the embedded bundle. */
const fs = require('fs');
const path = require('path');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

/** Pretty URLs that map to a differently named file. Everything else is served by path. */
const ALIASES = { '/': 'index.html' };

/** Maps a URL path to a file name inside public/, or null when it is not an allowed UI file. */
function staticNameFor(pathname) {
  if (ALIASES[pathname]) return ALIASES[pathname];
  if (!/^\/[\w./-]+\.(html|js|css|svg)$/.test(pathname) || pathname.includes('..')) return null;
  return pathname.slice(1);
}

// In the single-file executable the UI files are carried inside the bundle
// (build/embed.js), so fall back to them when the public folder is not on disk.
function embeddedAsset(rel) {
  try {
    const map = require('./embedded-assets');
    return map[rel] ? Buffer.from(map[rel], 'base64') : null;
  } catch (err) { return null; }
}

function serveStatic(res, name) {
  let data;
  try {
    data = fs.readFileSync(path.join(PUBLIC_DIR, name));
  } catch (err) {
    data = embeddedAsset('public/' + name);
  }
  if (!data) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Not found');
  }
  const type = name.endsWith('.js') ? 'text/javascript; charset=utf-8'
    : name.endsWith('.css') ? 'text/css; charset=utf-8'
      : name.endsWith('.svg') ? 'image/svg+xml'
        : 'text/html; charset=utf-8';
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'no-store' });
  res.end(data);
}

module.exports = { staticNameFor, serveStatic };
