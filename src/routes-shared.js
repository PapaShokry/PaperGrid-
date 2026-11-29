'use strict';
/**
 * Helpers shared by the route modules: error helpers, the document payload for
 * API/CSV/webhooks, the webhook hub wired to indexer events, and the reminder tick.
 */
const path = require('path');

function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { reject(Object.assign(new Error('Upload too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function createShared(ctx) {
  const { store, indexer, broadcast, runDocsQuery, automation, reminders } = ctx;
  const nf = (msg, status) => Object.assign(new Error(msg), { status: status || 404 });
  const need = (id) => { const d = store.getDoc(id); if (!d) throw nf('Document not found'); return d; };

  // ---------- doc payload for API, CSV and webhooks ----------
  function docPayload(doc, includeText) {
    const p = {
      id: doc.id, name: doc.name, path: doc.path, relPath: doc.relPath,
      folder: doc.relPath ? path.dirname(doc.relPath).replace(/\\/g, '/') : '', ext: doc.ext, kind: doc.kind, size: doc.size,
      modified: doc.mtime ? new Date(doc.mtime).toISOString() : null, added: doc.addedAt,
      correspondent: doc.correspondent, docType: doc.docType, tags: doc.tags || [], docDate: doc.docDate, amount: doc.amount,
      expiryDate: doc.expiryDate, summary: doc.summary, notes: doc.notes, custom: doc.custom || {},
      versions: (doc.versions || []).length, missing: !!doc.missing, trashed: !!doc.trashed
    };
    if (includeText) p.transcript = store.readText(doc.id) || '';
    return p;
  }

  // ---------- webhooks and events ----------
  const hooks = new automation.Webhooks(store, docPayload, () => {});
  async function scopeQuery(scope) {
    const q = new URLSearchParams();
    const sc = scope || {};
    if (sc.viewId) q.set('view', sc.viewId);
    if (sc.q) q.set('q', sc.q);
    if (sc.mode) q.set('mode', sc.mode);
    if (sc.filters && sc.filters.length) q.set('filters', JSON.stringify(sc.filters));
    const r = await runDocsQuery(q, { raw: true });
    return r.slice(0, 5000);
  }
  hooks.startScheduler(scopeQuery);
  for (const ev of ['doc.added', 'doc.updated', 'doc.deleted']) {
    indexer.bus.on(ev, (doc) => { hooks.emit(ev, { doc }); broadcast('doc', { event: ev, id: doc.id }); });
  }
  indexer.bus.on('scan.finished', (summary) => { hooks.emit('scan.finished', { extra: summary }); broadcast('scan', summary); });

  // reminders tick
  const tickTimer = setInterval(() => {
    try {
      const fired = reminders.tick(store, (item) => {
        broadcast('reminder', item);
        hooks.emit('reminder.due', { doc: store.getDoc(item.docId), extra: { label: item.label, at: item.at, kind: item.kind } });
      });
      if (fired.length) store.scheduleSave();
    } catch (e) { /* keep ticking */ }
  }, 30000);
  if (tickTimer.unref) tickTimer.unref();

  return { nf, need, docPayload, hooks, scopeQuery, readRaw };
}

module.exports = { createShared };
