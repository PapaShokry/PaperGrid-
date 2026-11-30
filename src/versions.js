'use strict';
/** Version history for documents. */
const fs = require('fs');
const path = require('path');
const util = require('./util');

function dirFor(store, docId) {
  return path.join(store.dataDir, 'versions', docId);
}

function cfg(store) {
  const v = (store.db.settings && store.db.settings.versioning) || {};
  return { enabled: v.enabled !== false, maxVersions: Number(v.maxVersions) || 30, maxFileMB: Number(v.maxFileMB) || 100 };
}

// Record the file as it is on disk right now, unless the newest version already has the same content.
function record(store, doc, reason) {
  const c = cfg(store);
  if (!c.enabled || !doc || !doc.path || !fs.existsSync(doc.path)) return null;
  if (!doc.sha256) return null; // content unknown (cloud-only or unreadable): nothing to compare, so no version
  const list = Array.isArray(doc.versions) ? doc.versions : [];
  const last = list[list.length - 1];
  if (last && last.sha256 && last.sha256 === doc.sha256) return null;
  const n = (last ? last.n : 0) + 1;
  const entry = {
    n,
    at: util.nowIso(),
    reason: reason || (n === 1 ? 'added' : 'modified'),
    size: doc.size,
    mtime: doc.mtime,
    sha256: doc.sha256,
    name: doc.name,
    textLen: doc.textLen || 0,
    summary: (doc.summary || '').slice(0, 300),
    file: null
  };
  if (doc.size <= c.maxFileMB * 1024 * 1024) {
    const d = dirFor(store, doc.id);
    fs.mkdirSync(d, { recursive: true });
    const rel = 'v' + n + '__' + util.safeFileName(doc.name);
    try {
      fs.copyFileSync(doc.path, path.join(d, rel));
      entry.file = rel;
    } catch (err) {
      entry.error = err.message;
    }
  } else {
    entry.error = 'File is larger than the version size limit; metadata only';
  }
  list.push(entry);
  prune(store, doc.id, list, c.maxVersions);
  store.updateDoc(doc.id, { versions: list });
  store.log(doc.id, 'version', 'Version ' + n + ' saved (' + entry.reason + ')');
  return entry;
}

// Keep the first and the newest versions; drop the oldest in between once the limit is passed.
function prune(store, docId, list, max) {
  while (list.length > max) {
    const victim = list[1] || list[0];
    const idx = list.indexOf(victim);
    if (victim.file) {
      try { fs.unlinkSync(path.join(dirFor(store, docId), victim.file)); } catch (e) { /* ignore */ }
    }
    list.splice(idx, 1);
  }
}

function filePath(store, doc, n) {
  const entry = (doc.versions || []).find((v) => v.n === Number(n));
  if (!entry || !entry.file) return null;
  const p = path.join(dirFor(store, doc.id), entry.file);
  return fs.existsSync(p) ? { entry, path: p } : null;
}

function removeAll(store, docId) {
  try { fs.rmSync(dirFor(store, docId), { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

module.exports = { record, filePath, removeAll, dirFor, cfg };
