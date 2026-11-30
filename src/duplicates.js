'use strict';
/** Finds duplicate files by content hash. */
const path = require('path');

function under(child, parent) {
  const c = path.resolve(child).toLowerCase();
  const p = path.resolve(parent).toLowerCase();
  return c === p || c.startsWith(p + path.sep);
}

// Group live (not trashed, not missing) documents that have identical content (same SHA-256).
function find(store, opts) {
  const o = opts || {};
  const minSize = Number(o.minSize) || 0;
  const roots = new Map(store.db.roots.map((r) => [r.id, r]));
  const by = new Map();
  for (const d of store.docs.values()) {
    if (d.trashed || d.missing || !d.sha256 || d.size < minSize) continue;
    if (!by.has(d.sha256)) by.set(d.sha256, []);
    by.get(d.sha256).push(d);
  }
  const groups = [];
  let extra = 0;
  let wasted = 0;
  for (const [sha, docs] of by) {
    if (docs.length < 2) continue;
    docs.sort((a, b) => (a.addedAt || '').localeCompare(b.addedAt || '') || String(a.path).length - String(b.path).length);
    const names = new Set(docs.map((d) => d.name.toLowerCase()));
    const rootIds = new Set(docs.map((d) => d.rootId));
    const dirs = new Set(docs.map((d) => path.dirname(d.path).toLowerCase()));
    let reason = 'Same content saved in different folders';
    if (rootIds.size > 1) reason = 'Same file found in more than one indexed folder';
    else if (dirs.size === 1) reason = 'Same content in one folder under different names';
    else if (names.size === 1) reason = 'Same file name copied into several subfolders';
    const size = docs[0].size;
    extra += docs.length - 1;
    wasted += size * (docs.length - 1);
    groups.push({
      sha256: sha, size, count: docs.length, reason,
      files: docs.map((d, i) => ({ id: d.id, name: d.name, path: d.path, relPath: d.relPath, root: (roots.get(d.rootId) || {}).label || '', mtime: d.mtime, keep: i === 0 }))
    });
  }
  groups.sort((a, b) => b.size * (b.count - 1) - a.size * (a.count - 1));
  // Things that make duplicates appear even though the user did not copy anything.
  const causes = [];
  const dataDir = store.dataDir;
  for (const r of store.db.roots) {
    if (under(dataDir, r.path)) causes.push('PaperGrid own data folder (' + dataDir + ') is inside the indexed folder "' + r.label + '". Saved versions, trash and backups there are copies of your files.');
    for (const r2 of store.db.roots) {
      if (r !== r2 && under(r2.path, r.path)) causes.push('Folder "' + r2.label + '" is inside folder "' + r.label + '", so its files are listed twice.');
    }
  }
  const paths = new Map();
  let clones = 0;
  for (const d of store.docs.values()) {
    if (d.trashed || !d.path) continue;
    const k = path.resolve(d.path).toLowerCase();
    if (paths.has(k)) clones++; else paths.set(k, 1);
  }
  if (clones) causes.push(clones + ' entries point at a file path that already has an entry (clones from an old scan bug). Restart PaperGrid to merge them.');
  const inData = [];
  for (const g of groups) for (const f of g.files) if (under(f.path, dataDir)) inData.push(f.path);
  if (inData.length) causes.push(inData.length + ' duplicate entries are files inside the PaperGrid data folder.');
  return { groups, summary: { samePathClones: clones, groups: groups.length, extraCopies: extra, wastedBytes: wasted, scanned: Array.from(by.values()).reduce((n, a) => n + a.length, 0) }, causes };
}

// Which of the requested ids may be trashed: each group must keep at least one live copy.
function checkTrash(store, ids) {
  const want = new Set(ids);
  const found = find(store);
  const ok = [];
  const refused = [];
  for (const g of found.groups) {
    const picked = g.files.filter((f) => want.has(f.id));
    if (!picked.length) continue;
    if (picked.length >= g.files.length) { refused.push(...picked.map((f) => ({ id: f.id, reason: 'Keeping at least one copy of each file is required.' }))); continue; }
    ok.push(...picked.map((f) => f.id));
  }
  const known = new Set(found.groups.flatMap((g) => g.files.map((f) => f.id)));
  for (const id of ids) if (!known.has(id)) refused.push({ id, reason: 'Not part of a duplicate group.' });
  return { ok, refused };
}

module.exports = { find, checkTrash, under };
