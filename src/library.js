'use strict';
/** Library health routes: count, purge missing entries, back up data and reset. */
const fs = require('fs');
const path = require('path');

// Library health, cleanup and reset. None of these routes ever delete or change the user's own files.
function register(ctx) {
  const { route, sendJson, readBody, store, jobs, indexer, watcher, util, files, broadcast } = ctx;

  function counts() {
    const s = store.stats();
    const roots = store.db.roots.map((r) => ({
      id: r.id, label: r.label, path: r.path, exists: fs.existsSync(r.path),
      indexed: s.byRoot[r.id] || 0, missing: (s.missingByRoot && s.missingByRoot[r.id]) || 0
    }));
    const known = new Set(store.db.roots.map((r) => r.id));
    let orphans = 0;
    for (const d of store.docs.values()) if (!d.trashed && !known.has(d.rootId)) orphans++;
    const overlaps = [];
    for (let i = 0; i < store.db.roots.length; i++) {
      for (let j = 0; j < store.db.roots.length; j++) {
        if (i === j) continue;
        const a = path.resolve(store.db.roots[i].path).toLowerCase();
        const b = path.resolve(store.db.roots[j].path).toLowerCase();
        if (b.startsWith(a + path.sep)) overlaps.push({ outer: store.db.roots[i].label, inner: store.db.roots[j].label });
      }
    }
    return { present: s.documents, missing: s.missing, trashed: s.trashed, orphans, overlaps, roots };
  }

  route('GET', /^\/api\/library\/health$/, async (req, res) => sendJson(res, 200, counts()));

  // Walks every folder and compares the real file count with what PaperGrid has indexed.
  route('POST', /^\/api\/library\/check$/, async (req, res) => {
    const base = counts();
    for (const r of base.roots) {
      r.onDisk = 0;
      if (!r.exists) continue;
      for await (const f of util.walkFiles(r.path)) { r.onDisk++; if (f && r.onDisk > 1000000) break; }
    }
    sendJson(res, 200, base);
  });

  route('POST', /^\/api\/library\/purge-missing$/, async (req, res) => {
    if (jobs.running()) return sendJson(res, 409, { error: 'Wait for the running job to finish first.' });
    const removed = store.purgeMissing();
    store.saveNow();
    broadcast('library.changed', { removed });
    sendJson(res, 200, { removed, health: counts() });
  });

  route('POST', /^\/api\/library\/backup-data$/, async (req, res) => {
    if (jobs.running()) return sendJson(res, 409, { error: 'Wait for the running job to finish first.' });
    try { sendJson(res, 200, { ok: true, folder: store.backupData() }); } catch (err) { sendJson(res, 500, { error: 'Backup failed: ' + err.message }); }
  });

  // mode 'index' = rebuild: keeps version history and all labels for files that still exist.
  // mode 'everything' = factory reset: erases records, version history, labels, and settings.
  route('POST', /^\/api\/library\/reset$/, async (req, res) => {
    const body = await readBody(req);
    const mode = body.mode === 'everything' ? 'everything' : 'index';
    if (body.confirm !== 'RESET') return sendJson(res, 400, { error: 'Type RESET to confirm.' });
    if (jobs.running()) return sendJson(res, 409, { error: 'Wait for the running job to finish first.' });
    if (mode === 'index') {
      if (watcher) watcher.stop();
      indexer.embedder.reset();
      const r = store.rebuildIndex();
      if (watcher && store.db.settings.watch) watcher.start();
      broadcast('library.changed', { reset: mode });
      return sendJson(res, 200, { ok: true, mode, kept: r.kept, dropped: r.dropped, versionsKept: true });
    }
    let backupFolder = null;
    if (body.backupFirst) {
      try { backupFolder = store.backupData(); } catch (err) { return sendJson(res, 500, { error: 'Backup failed, nothing was reset: ' + err.message }); }
    }
    // files in PaperGrid's trash go back where they came from before the records are wiped
    let restored = 0;
    const stuck = [];
    for (const d of Array.from(store.docs.values())) {
      if (!d.trashed) continue;
      try { await files.restore(store, d); restored++; } catch (err) { stuck.push({ name: d.name, reason: err.message }); }
    }
    if (stuck.length && !body.discardStuck) {
      return sendJson(res, 409, {
        error: stuck.length + ' trashed files could not be put back. Nothing was reset.',
        leftInTrash: stuck, restoredFromTrash: restored, backupFolder, trashFolder: path.join(store.dataDir, 'trash')
      });
    }
    if (watcher) watcher.stop();
    indexer.embedder.reset();
    store.resetLibrary(mode);
    if (watcher && store.db.settings.watch) watcher.start();
    broadcast('library.changed', { reset: mode });
    sendJson(res, 200, { ok: true, mode, restoredFromTrash: restored, leftInTrash: stuck.map((s) => s.name), backupFolder, trashFolder: path.join(store.dataDir, 'trash') });
  });
}

module.exports = { register };
