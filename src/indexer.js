'use strict';
/** Background indexing: job queue and the indexer that reads, OCRs and summarizes files. */
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const util = require('./util');
const extract = require('./extract');
const ocr = require('./ocr');
const ai = require('./ai');
const { Embedder } = require('./embed');
const versions = require('./versions');
const rules = require('./rules');
const naming = require('./naming');
const filesLib = require('./files');

class Jobs extends EventEmitter {
  constructor() {
    super();
    this.jobs = new Map();
    this.order = [];
  }

  create(type, label, extra) {
    const job = Object.assign({
      id: util.newId('job'),
      type,
      label: label || type,
      status: 'running',
      done: 0,
      total: 0,
      message: '',
      error: null,
      startedAt: util.nowIso(),
      finishedAt: null
    }, extra || {});
    this.jobs.set(job.id, job);
    this.order.push(job.id);
    if (this.order.length > 60) {
      const drop = this.order.shift();
      this.jobs.delete(drop);
    }
    this.emit('update', job);
    return job;
  }

  update(id, patch) {
    const job = this.jobs.get(id);
    if (!job) return null;
    Object.assign(job, patch);
    this.emit('update', job);
    return job;
  }

  finish(id, error) {
    const job = this.jobs.get(id);
    if (!job) return null;
    job.status = error ? 'failed' : 'done';
    job.error = error ? String(error.message || error) : null;
    job.finishedAt = util.nowIso();
    this.emit('update', job);
    return job;
  }

  get(id) {
    return this.jobs.get(id) || null;
  }

  list() {
    return this.order.slice().reverse().map((id) => this.jobs.get(id)).filter(Boolean);
  }

  running(type) {
    return this.list().find((j) => j.status === 'running' && (!type || j.type === type)) || null;
  }
}

class Indexer {
  constructor(store, jobs, getSettings) {
    this.store = store;
    this.jobs = jobs;
    this.getSettings = getSettings || (() => store.db.settings);
    this.scanning = new Set();
    this.bus = new EventEmitter();
    this.embedder = new Embedder(store, this.getSettings);
    this.mq = { ocr: [], ai: [] };
    this.mqBusy = false;
  }

  /** Puts one model job (ocr or ai summary) in the queue. Only one runs at a time: all OCR first, then summaries. */
  queueModel(kind, docId) {
    const list = this.mq[kind];
    if (!list || list.includes(docId)) return;
    list.push(docId);
    this._pumpModels();
  }

  modelQueueState() { return { ocr: this.mq.ocr.length, ai: this.mq.ai.length, running: this.mqBusy }; }

  async _pumpModels() {
    if (this.mqBusy) return;
    this.mqBusy = true;
    const job = this.jobs.create('model', 'Reading and summarising files');
    let done = 0;
    const used = { ai: false, vlm: false, embed: false };
    try {
      for (;;) {
        const kind = this.mq.ocr.length ? 'ocr' : (this.mq.ai.length ? 'ai' : null);
        if (!kind) break;
        const id = this.mq[kind].shift();
        const doc = this.store.getDoc(id);
        if (!doc || doc.trashed || doc.missing) continue;
        this.jobs.update(job.id, { done, message: (kind === 'ocr' ? 'OCR: ' : 'Summary: ') + doc.name + ' \u00b7 ' + (this.mq.ocr.length + this.mq.ai.length) + ' waiting' });
        const t0 = Date.now();
        const L = require('./applog');
        L.log('debug', kind === 'ocr' ? 'ocr' : 'ai', 'start ' + doc.name, { id });
        try {
          if (kind === 'ocr') {
            used.vlm = true;
            const r = await this.runOcr(id, { deferSummary: true });
            await this._arrange(id, true).catch(() => null);
            const st = this.getSettings();
            if (r && r.ok && st.ai && st.ai.autoSummary && ai.isConfigured(st)) this.mq.ai.push(id);
          } else {
            used.ai = true;
            await this.runSummary(id);
          }
          L.log('debug', kind === 'ocr' ? 'ocr' : 'ai', 'done ' + doc.name, { id, ms: Date.now() - t0 });
        } catch (err) { L.log('error', kind === 'ocr' ? 'ocr' : 'ai', 'failed ' + doc.name, { id, error: err && err.message }); }
        done++;
      }
    } finally {
      this.mqBusy = false;
      this.jobs.finish(job.id);
      this._releaseModels(used).catch(() => null);
    }
  }

  /** After a run, ask a local Ollama to unload the models it was using so they stop holding memory. */
  async _releaseModels(used) {
    const st = this.getSettings();
    const host = require('./ollama').hostOf(st);
    const seen = new Set();
    for (const key of ['ai', 'vlm']) {
      const c = st[key] || {};
      if (!c.enabled || !c.model || !String(c.baseUrl || '').startsWith(host)) continue;
      if (seen.has(c.model)) continue;
      seen.add(c.model);
      try {
        await require('./reqlog').tracked('unload', c.model, host + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: c.model, keep_alive: 0 }), signal: AbortSignal.timeout(10000) });
      } catch (err) { /* Ollama may be gone */ }
    }
  }

  _afterContent(docId) {
    // keep the vector index current without blocking the caller
    if (this.embedder.enabled()) this.embedder.enqueue(docId);
  }

  async _ocrTextFor(doc, settings) {
    if (!doc.path || !fs.existsSync(doc.path)) return { text: '', error: 'File is not on disk' };
    return ocr.ocrFile(doc.path, { settings, maxPages: settings.ocrMaxPages || 3 });
  }

  /** Indexes one file. Calls for the same path run one after another, so two callers can never create two records. */
  async processFile(root, fileInfo, opts) {
    const key = path.resolve(fileInfo.path).toLowerCase();
    this._locks = this._locks || new Map();
    const prev = this._locks.get(key) || Promise.resolve();
    const run = prev.then(() => this._processFile(root, fileInfo, opts));
    const tail = run.catch(() => null);
    this._locks.set(key, tail);
    tail.then(() => { if (this._locks.get(key) === tail) this._locks.delete(key); });
    return run;
  }

  async _processFile(root, fileInfo, opts) {
    const options = opts || {};
    const store = this.store;
    const settings = this.getSettings();
    const full = fileInfo.path;
    const existing = store.getByPath(full);
    if (existing && !existing.missing && existing.mtime === fileInfo.mtime && existing.size === fileInfo.size) {
      return { doc: existing, skipped: true };
    }
    const kind = util.kindFor(full);
    if (fileInfo.cloud) return this._indexCloudOnly(root, fileInfo, existing, kind);
    let sha = null;
    try {
      sha = await util.sha256File(full);
    } catch (err) {
      sha = null;
    }
    let text = '';
    let pages = null;
    let source = 'none';
    let note = null;
    if (kind === 'image') {
      pages = 1;
    } else {
      const extracted = await extract.extractText(full, { maxTextBytes: settings.maxTextBytes });
      text = extracted.text || '';
      pages = extracted.pages === undefined ? null : extracted.pages;
      source = extracted.source || 'none';
      note = extracted.error || extracted.note || null;
    }
    const changed = !!(existing && existing.sha256 && sha && existing.sha256 !== sha);
    let ocrStatus = 'skipped';
    if (!text && (kind === 'image' || kind === 'pdf')) ocrStatus = 'pending';
    let dupOf = null;
    if (sha) {
      const first = this._hashMap ? this._hashMap.get(sha) : null;
      if (first && first !== (existing && existing.id) && store.docs.get(first) && !store.docs.get(first).trashed) dupOf = first;
      else if (!this._hashMap) {
        for (const other of store.docs.values()) {
          if (other.id !== (existing && existing.id) && other.sha256 === sha && !other.trashed) { dupOf = other.id; break; }
        }
      }
    }
    const patch = {
      id: existing ? existing.id : undefined,
      rootId: root.id,
      path: full,
      relPath: path.relative(root.path, full),
      name: fileInfo.name,
      ext: fileInfo.ext,
      kind,
      mime: util.mimeFor(full),
      size: fileInfo.size,
      mtime: fileInfo.mtime,
      sha256: sha,
      pages,
      textSource: source,
      textLen: text.length,
      excerpt: text.replace(/\s+/g, ' ').slice(0, 600),
      dupOf,
      missing: false
    };
    if (existing && changed) {
      // the content changed: old OCR text and summary no longer describe the file
      patch.ocr = { status: ocrStatus === 'pending' ? 'pending' : 'skipped', engine: null, at: null, error: null };
      patch.summary = '';
      patch.ai = Object.assign({}, existing.ai, { summaryAt: null, error: null });
    } else if (existing) {
      patch.ocr = Object.assign({}, existing.ocr, {
        status: ocrStatus === 'pending' ? (existing.ocr && existing.ocr.status === 'done' ? 'done' : 'pending') : 'skipped'
      });
      if (patch.ocr.status === 'done' && !text && existing.textSource === 'ocr') {
        const oldText = store.readText(existing.id);
        if (oldText) {
          text = oldText;
          patch.textSource = 'ocr';
          patch.textLen = oldText.length;
          patch.excerpt = oldText.replace(/\s+/g, ' ').slice(0, 600);
        }
      }
    } else {
      patch.ocr = { status: ocrStatus, engine: null, at: null, error: null };
    }
    const doc = store.upsertDoc(patch);
    if (this._hashMap && sha && !this._hashMap.has(sha)) this._hashMap.set(sha, doc.id);
    if (text) store.writeText(doc.id, text);
    else if (!existing) store.deleteText(doc.id);
    store.reindexDoc(doc.id);
    const isNew = !existing;
    versions.record(store, store.getDoc(doc.id), options.reason || (isNew ? 'added' : 'modified'));
    if (isNew) store.log(doc.id, 'added', 'Found in ' + root.label, 'scan');
    else if (changed) store.log(doc.id, 'modified', 'File content changed on disk', 'scan');
    this.bus.emit(isNew ? 'doc.added' : 'doc.updated', store.getDoc(doc.id));

    const wantOcr = options.ocr || (settings.autoOcr !== false && this._ocrAvailable(settings));
    if (wantOcr && store.getDoc(doc.id).ocr.status === 'pending' && !options.ocr) {
      // automatic OCR is queued: scanning stays fast and only one model job runs at a time
      this.queueModel('ocr', doc.id);
      await this._arrange(doc.id, isNew || changed);
      return { doc: store.getDoc(doc.id), skipped: false, ocr: { queued: true } };
    }
    if (wantOcr && store.getDoc(doc.id).ocr.status === 'pending') {
      const res = await this.runOcr(doc.id);
      await this._arrange(doc.id, isNew || changed);
      return { doc: store.getDoc(doc.id), skipped: false, ocr: res };
    }
    const wantSummary = (options.ai || (settings.ai && settings.ai.autoSummary)) && ai.isConfigured(settings);
    if (wantSummary && !store.getDoc(doc.id).summary && (text || store.readText(doc.id))) {
      if (options.ai) await this.runSummary(doc.id).catch(() => null);
      else this.queueModel('ai', doc.id);
    }
    this._afterContent(doc.id);
    await this._arrange(doc.id, isNew || changed);
    return { doc: store.getDoc(doc.id), skipped: false, note };
  }

  /** Records a OneDrive online-only file by name, size and date without reading it, so scanning never downloads it. */
  _indexCloudOnly(root, fileInfo, existing, kind) {
    const store = this.store;
    const doc = store.upsertDoc({
      id: existing ? existing.id : undefined, rootId: root.id, path: fileInfo.path, relPath: path.relative(root.path, fileInfo.path),
      name: fileInfo.name, ext: fileInfo.ext, kind, mime: util.mimeFor(fileInfo.path), size: fileInfo.size, mtime: fileInfo.mtime,
      missing: false, cloudOnly: true,
      ocr: { status: 'skipped', engine: null, at: null, error: 'Online-only OneDrive file, not downloaded' }
    });
    if (!existing) store.log(doc.id, 'added', 'Found in ' + root.label + ' (online-only, not downloaded)', 'scan');
    return { doc, skipped: false, note: 'cloud-only' };
  }

  _ocrAvailable(settings) {
    try { return Object.values(ocr.engineStatus(settings)).some((e) => e.available); } catch (e) { return false; }
  }

  // Optional auto-arrange: rules, suggestions from similar files, and naming schema. Off unless the user turns it on.
  async _arrange(docId, fresh) {
    const settings = this.getSettings();
    const cfg = settings.autoArrange || {};
    if (!cfg.enabled || !fresh) return null;
    const store = this.store;
    let doc = store.getDoc(docId);
    if (!doc || doc.trashed) return null;
    try {
      if (cfg.applyRules !== false) {
        const res = rules.applyToDoc(store, doc);
        doc = res.doc;
        if (settings.ai && settings.ai.autoEnrich && ai.isConfigured(settings)) await this.runEnrich(docId).catch(() => null);
        doc = store.getDoc(docId);
        if (cfg.suggest !== false && (!doc.docType || !doc.correspondent || !(doc.tags || []).length)) {
          const sug = rules.suggestForDoc(store, doc);
          store.updateDoc(docId, { suggest: sug ? Object.assign(sug, { at: util.nowIso() }) : null });
        }
        const wantsRename = cfg.rename && settings.naming && (settings.naming.template || settings.naming.folderTemplate);
        if (wantsRename || cfg.move) await this.applyNaming(docId, { move: !!cfg.move });
      }
    } catch (err) {
      store.log(docId, 'error', 'Auto-arrange failed: ' + err.message, 'rule');
    }
    this.bus.emit('doc.arranged', store.getDoc(docId));
    return store.getDoc(docId);
  }

  async applyNaming(docId, opts) {
    const store = this.store;
    const doc = store.getDoc(docId);
    const o = opts || {};
    const [p] = await naming.preview(store, [doc], { folderTemplate: o.move ? undefined : '' });
    if (!p || !p.changed) return doc;
    return this.applyRename(docId, p);
  }

  async applyRename(docId, p) {
    const store = this.store;
    const doc = store.getDoc(docId);
    const before = doc.relPath;
    const patch = {};
    for (const k of ['correspondent', 'docType', 'docDate', 'amount']) if (p.filled && p.filled[k] && !doc[k]) patch[k] = p.filled[k];
    if (patch.correspondent) store.ensureCorrespondent(patch.correspondent);
    if (patch.docType) store.ensureDocType(patch.docType);
    if (Object.keys(patch).length) store.updateDoc(docId, patch);
    const updated = await filesLib.renameAndMove(store, store.getDoc(docId), p.to, p.toFolder);
    store.reindexDoc(docId);
    store.log(docId, 'rename', before + ' \u2192 ' + updated.relPath, p.by || 'schema');
    return updated;
  }

  /** True when a folder has a new, changed or removed file. Reads only names, sizes and dates, never file content. */
  async hasChanges(rootId) {
    const store = this.store;
    const root = store.getRoot(rootId);
    if (!root || !fs.existsSync(root.path)) return false;
    const seen = new Set();
    for await (const f of util.walkFiles(root.path)) {
      seen.add(path.resolve(f.path));
      const d = store.getByPath(f.path);
      if (!d || d.missing || d.mtime !== f.mtime || d.size !== f.size) return true;
    }
    for (const d of store.docs.values()) {
      if (d.rootId === rootId && !d.trashed && !d.missing && !seen.has(path.resolve(d.path))) return true;
    }
    return false;
  }

  /** Runs scans one at a time so overlapping file-change events never index the same file twice. */
  scan(rootId, opts) {
    const run = () => this._scan(rootId, opts);
    this._scanQueue = (this._scanQueue || Promise.resolve()).then(run, run);
    return this._scanQueue;
  }

  async _scan(rootId, opts) {
    const options = opts || {};
    const store = this.store;
    const roots = rootId ? [store.getRoot(rootId)].filter(Boolean) : store.db.roots.slice();
    if (!roots.length) {
      const err = new Error(rootId ? 'Unknown folder' : 'No folders have been added yet');
      err.status = 400;
      throw err;
    }
    require('./applog').log('info', 'scan', 'scan started', { roots: roots.length, rootId: rootId || 'all' });
    const job = this.jobs.create('scan', 'Scanning ' + (roots.length === 1 ? roots[0].label : roots.length + ' folders'));
    const summary = { files: 0, added: 0, updated: 0, skipped: 0, errors: 0, missing: 0 };
    this._hashMap = new Map();
    for (const d of store.docs.values()) if (d.sha256 && !d.trashed && !this._hashMap.has(d.sha256)) this._hashMap.set(d.sha256, d.id);
    store.bulk = true;
    let lastTick = 0;
    try {
      for (const root of roots) {
        if (!fs.existsSync(root.path)) {
          this.jobs.update(job.id, { message: 'Folder is missing: ' + root.path });
          summary.errors++;
          continue;
        }
        this.scanning.add(root.id);
        const seen = new Set();
        const addedDocs = [];
        for await (const fileInfo of util.walkFiles(root.path)) {
          if (options.signal && options.signal.aborted) break;
          seen.add(path.resolve(fileInfo.path));
          summary.files++;
          try {
            const before = store.getByPath(fileInfo.path);
            const res = await this.processFile(root, fileInfo, options);
            if (res.doc && res.doc.path) seen.add(path.resolve(res.doc.path));
            if (res.skipped) summary.skipped++;
            else if (before) summary.updated++;
            else { summary.added++; if (res.doc) addedDocs.push(res.doc.id); }
          } catch (err) {
            summary.errors++;
            require('./applog').log('error', 'scan', 'file failed: ' + path.basename(fileInfo.path), { error: err && err.message });
          }
          if (Date.now() - lastTick > 400) {
            lastTick = Date.now();
            this.jobs.update(job.id, {
              done: summary.files,
              message: path.basename(fileInfo.path) + ' \u00b7 ' + summary.added + ' new, ' + summary.updated + ' updated'
            });
          }
        }
        for (const doc of Array.from(store.docs.values())) {
          if (doc.rootId !== root.id || doc.trashed) continue;
          if (!seen.has(path.resolve(doc.path)) && !doc.missing) {
            // same content appeared at a new path in this scan: it was moved or renamed, keep its history
            const twin = doc.sha256 ? addedDocs.map((id) => store.getDoc(id)).find((d) => d && d.id !== doc.id && d.sha256 === doc.sha256) : null;
            if (twin) { this._relink(doc, twin); summary.moved = (summary.moved || 0) + 1; continue; }
            store.updateDoc(doc.id, { missing: true });
            store.log(doc.id, 'missing', 'File is no longer on disk', 'scan');
            this.bus.emit('doc.deleted', store.getDoc(doc.id));
            summary.missing++;
          }
        }
        root.lastScanAt = util.nowIso();
        root.fileCount = Array.from(store.docs.values()).filter((d) => d.rootId === root.id && !d.trashed).length;
        this.scanning.delete(root.id);
      }
      store.bulk = false;
      this._hashMap = null;
      this.lastScanEnd = Date.now();
      store.saveNow();
      require('./applog').log('info', 'scan', 'scan finished', summary);
      this.jobs.finish(job.id);
      try {
        const st = this.getSettings();
        if (st.autoOcr !== false && this._ocrAvailable(st)) {
          for (const d of store.docs.values()) if (!d.trashed && !d.missing && d.ocr && d.ocr.status === 'pending') this.queueModel('ocr', d.id);
        }
      } catch (e) { /* queueing is best effort */ }
      this.bus.emit('scan.finished', summary);
      return Object.assign({ jobId: job.id }, summary);
    } catch (err) {
      store.bulk = false;
      this._hashMap = null;
      this.lastScanEnd = Date.now();
      this.jobs.finish(job.id, err);
      throw err;
    }
  }

  _relink(oldDoc, twin) {
    const store = this.store;
    const text = store.readText(twin.id);
    const keep = Object.assign({}, twin);
    store.removeDoc(twin.id);
    this.embedder.remove(twin.id);
    store.deleteText(twin.id);
    versions.removeAll(store, twin.id);
    const upd = store.updateDoc(oldDoc.id, {
      rootId: keep.rootId, path: keep.path, relPath: keep.relPath, name: keep.name, ext: keep.ext, kind: keep.kind, mime: keep.mime,
      size: keep.size, mtime: keep.mtime, missing: false, dupOf: null
    });
    if (text && !store.readText(oldDoc.id)) store.writeText(oldDoc.id, text);
    store.reindexDoc(oldDoc.id);
    store.log(oldDoc.id, 'moved', 'Moved or renamed outside PaperGrid to ' + upd.relPath, 'scan');
    return upd;
  }

  async runOcr(docId, runOpts) {
    const store = this.store;
    const settings = this.getSettings();
    const doc = store.getDoc(docId);
    if (!doc) {
      const err = new Error('Document not found');
      err.status = 404;
      throw err;
    }
    const res = await this._ocrTextFor(doc, settings);
    if (res.error) {
      store.updateDoc(docId, { ocr: { status: 'failed', engine: res.engine || null, at: util.nowIso(), error: res.error } });
      return { ok: false, error: res.error };
    }
    const text = String(res.text || '').trim();
    if (!text) {
      store.updateDoc(docId, { ocr: { status: 'failed', engine: res.engine || null, at: util.nowIso(), error: 'OCR returned no text' } });
      return { ok: false, error: 'OCR returned no text' };
    }
    store.writeText(docId, text);
    const updated = store.updateDoc(docId, {
      textSource: 'ocr',
      textLen: text.length,
      excerpt: text.replace(/\s+/g, ' ').slice(0, 600),
      ocr: { status: 'done', engine: res.engine, at: util.nowIso(), error: null }
    });
    store.reindexDoc(docId);
    // transcript is in; fill the summary column and the vector index right away when those are on
    if (!(runOpts && runOpts.deferSummary) && settings.ai && settings.ai.autoSummary && ai.isConfigured(settings)) {
      await this.runSummary(docId).catch(() => null);
    }
    this._afterContent(docId);
    return { ok: true, doc: store.getDoc(docId), engine: res.engine, chars: text.length, note: res.fallback || null };
  }

  async runSummary(docId) {
    const store = this.store;
    const settings = this.getSettings();
    const doc = store.getDoc(docId);
    if (!doc) {
      const err = new Error('Document not found');
      err.status = 404;
      throw err;
    }
    const text = store.readText(docId) || doc.excerpt || '';
    try {
      const summary = await ai.summarizeDoc(doc, text, settings);
      const updated = store.updateDoc(docId, {
        summary,
        ai: Object.assign({}, doc.ai, { summaryAt: util.nowIso(), model: settings.ai.model, error: null })
      });
      store.reindexDoc(docId);
      this._afterContent(docId);
      return { ok: true, doc: updated };
    } catch (err) {
      store.updateDoc(docId, { ai: Object.assign({}, doc.ai, { error: err.message }) });
      return { ok: false, error: err.message };
    }
  }

  async runEnrich(docId) {
    const store = this.store;
    const settings = this.getSettings();
    const doc = store.getDoc(docId);
    if (!doc) {
      const err = new Error('Document not found');
      err.status = 404;
      throw err;
    }
    const text = store.readText(docId) || doc.excerpt || '';
    const known = {
      correspondents: store.db.correspondents.map((c) => c.name),
      docTypes: store.db.docTypes.map((c) => c.name),
      tags: store.db.tags.map((c) => c.name)
    };
    try {
      const meta = await ai.enrichDoc(doc, text, settings, known);
      const patch = { ai: Object.assign({}, doc.ai, { enrichAt: util.nowIso(), model: settings.ai.model, error: null }) };
      if (meta.correspondent) {
        const entry = store.ensureCorrespondent(meta.correspondent);
        if (entry) patch.correspondent = entry.name;
      }
      if (meta.docType) {
        const entry = store.ensureDocType(meta.docType);
        if (entry) patch.docType = entry.name;
      }
      if (meta.docDate) patch.docDate = meta.docDate;
      if (meta.amount !== undefined && meta.amount !== null) patch.amount = meta.amount;
      if (Array.isArray(meta.tags) && meta.tags.length) {
        const merged = new Set(doc.tags || []);
        for (const t of meta.tags) {
          const entry = store.ensureTag(t);
          if (entry) merged.add(entry.name);
        }
        patch.tags = Array.from(merged);
      }
      const updated = store.updateDoc(docId, patch);
      store.reindexDoc(docId);
      return { ok: true, doc: updated, applied: meta };
    } catch (err) {
      store.updateDoc(docId, { ai: Object.assign({}, doc.ai, { error: err.message }) });
      return { ok: false, error: err.message };
    }
  }

  async batch(kind, opts) {
    const options = opts || {};
    const store = this.store;
    const limit = Math.max(1, Math.min(Number(options.limit) || (kind === 'embed' ? 5000 : 25), 5000));
    const label = kind === 'ocr' ? 'Running OCR' : kind === 'summary' ? 'Writing AI summaries' : kind === 'embed' ? 'Building the semantic index' : 'Filling metadata with AI';
    const job = this.jobs.create(kind, label);
    let done = 0;
    let failed = 0;
    try {
      const embedPending = kind === 'embed' ? new Set(this.embedder.pendingIds()) : null;
      const pending = Array.from(store.docs.values()).filter((doc) => {
        if (doc.trashed || doc.missing) return false;
        if (kind === 'embed') return embedPending.has(doc.id);
        if (kind === 'ocr') return doc.ocr && doc.ocr.status === 'pending';
        if (kind === 'summary') return !doc.summary;
        return !doc.ai || !doc.ai.enrichAt;
      }).slice(0, limit);
      this.jobs.update(job.id, { total: pending.length });
      for (const doc of pending) {
        if (options.signal && options.signal.aborted) break;
        let res;
        if (kind === 'ocr') res = await this.runOcr(doc.id);
        else if (kind === 'summary') res = await this.runSummary(doc.id);
        else if (kind === 'embed') res = await this.embedder.indexDoc(doc.id);
        else res = await this.runEnrich(doc.id);
        if (res && res.ok) done++;
        else failed++;
        this.jobs.update(job.id, { done: done + failed, message: (store.getDoc(doc.id) || doc).name + (res && res.ok ? '' : ' \u2014 ' + ((res && res.error) || 'failed')) });
      }
      this.jobs.finish(job.id);
      return { jobId: job.id, done, failed, total: pending.length };
    } catch (err) {
      this.jobs.finish(job.id, err);
      throw err;
    }
  }
}

module.exports = { Jobs, Indexer };
