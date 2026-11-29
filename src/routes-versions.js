'use strict';
/**
 * Document version history routes: list, upload, restore and diff versions.
 */
const fs = require('fs');
const path = require('path');
const util = require('./util');
const versions = require('./versions');

function register(ctx) {
  const { route, sendJson, store, indexer, nf, need } = ctx;

  // ---------- versions and history ----------
  route('GET', /^\/api\/docs\/([\w-]+)\/versions$/, async (req, res, m) => {
    const d = need(m[1]);
    sendJson(res, 200, { versions: (d.versions || []).map((v) => Object.assign({}, v, { available: !!(v.file && fs.existsSync(path.join(versions.dirFor(store, d.id), v.file))) })).reverse(), current: { size: d.size, mtime: d.mtime, sha256: d.sha256 } });
  });
  route('GET', /^\/api\/docs\/([\w-]+)\/versions\/(\d+)\/file$/, async (req, res, m) => {
    const d = need(m[1]);
    const v = versions.filePath(store, d, m[2]);
    if (!v) throw nf('That version file is not available');
    res.writeHead(200, { 'Content-Type': util.mimeFor(v.entry.name || d.name), 'Content-Disposition': 'attachment; filename="' + encodeURIComponent('v' + v.entry.n + '_' + (v.entry.name || d.name)) + '"', 'Content-Length': fs.statSync(v.path).size });
    fs.createReadStream(v.path).pipe(res);
  });
  route('POST', /^\/api\/docs\/([\w-]+)\/versions\/(\d+)\/restore$/, async (req, res, m) => {
    const d = need(m[1]);
    const v = versions.filePath(store, d, m[2]);
    if (!v) throw nf('That version file is not available');
    const root = store.getRoot(d.rootId);
    if (!root || !util.withinPath(root.path, d.path)) throw nf('The document is not inside a watched folder', 409);
    // make sure what is on disk now is saved before overwriting it
    if (fs.existsSync(d.path)) {
      const sha = await util.sha256File(d.path);
      if (sha !== d.sha256) { store.updateDoc(d.id, { sha256: sha, size: fs.statSync(d.path).size }); }
      versions.record(store, store.getDoc(d.id), 'before restore');
    }
    fs.copyFileSync(v.path, d.path);
    const st = fs.statSync(d.path);
    const info = { path: d.path, name: path.basename(d.path), ext: util.extOf(d.path), size: st.size, mtime: st.mtimeMs };
    store.updateDoc(d.id, { mtime: 0 }); // force a re-read
    await indexer.processFile(root, info, { reason: 'restored v' + v.entry.n });
    store.log(d.id, 'restore-version', 'Restored version ' + v.entry.n);
    sendJson(res, 200, store.getDoc(d.id));
  });
  route('GET', /^\/api\/docs\/([\w-]+)\/history$/, async (req, res, m) => {
    sendJson(res, 200, { history: (need(m[1]).history || []).slice().reverse() });
  });
  route('GET', /^\/api\/activity$/, async (req, res) => {
    const limit = Math.min(Number(req.query.get('limit')) || 100, 500);
    const all = [];
    for (const d of store.docs.values()) for (const h of d.history || []) all.push(Object.assign({ docId: d.id, name: d.name }, h));
    all.sort((a, b) => (a.at < b.at ? 1 : -1));
    sendJson(res, 200, { activity: all.slice(0, limit) });
  });
}

module.exports = { register };
