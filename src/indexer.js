'use strict';
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const util = require('./util');
const extract = require('./extract');
const ocr = require('./ocr');
const ai = require('./ai');
const { Embedder } = require('./embed');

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
    this.embedder = new Embedder(store, this.getSettings);
  }

  _afterContent(docId) {
    // keep the vector index current without blocking the caller
    if (this.embedder.enabled()) this.embedder.enqueue(docId);
  }

  async _ocrTextFor(doc, settings) {
    if (!doc.path || !fs.existsSync(doc.path)) return { text: '', error: 'File is not on disk' };
    return ocr.ocrFile(doc.path, { settings, maxPages: settings.ocrMaxPages || 3 });
  }

  async processFile(root, fileInfo, opts) {
    const options = opts || {};
    const store = this.store;
    const settings = this.getSettings();
    const full = fileInfo.path;
    const existing = store.getByPath(full);
    if (existing && !existing.missing && existing.mtime === fileInfo.mtime && existing.size === fileInfo.size) {
      return { doc: existing, skipped: true };
    }
    const kind = util.kindFor(full);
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
    let ocrStatus = 'skipped';
    if (!text && (kind === 'image' || kind === 'pdf')) ocrStatus = 'pending';
    let dupOf = null;
    if (sha) {
      for (const other of store.docs.values()) {
        if (other.id !== (existing && existing.id) && other.sha256 === sha && !other.trashed) {
          dupOf = other.id;
          break;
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
    if (existing) {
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
    if (text) store.writeText(doc.id, text);
    else if (!existing) store.deleteText(doc.id);
    store.reindexDoc(doc.id);

    if (options.ocr && doc.ocr.status === 'pending') {
      const res = await this.runOcr(doc.id);
      return { doc: store.getDoc(doc.id), skipped: false, ocr: res };
    }
    const wantSummary = (options.ai || (settings.ai && settings.ai.autoSummary)) && ai.isConfigured(settings);
    if (wantSummary && !store.getDoc(doc.id).summary && (text || store.readText(doc.id))) {
      await this.runSummary(doc.id).catch(() => null);
    }
    this._afterContent(doc.id);
    return { doc: store.getDoc(doc.id), skipped: false, note };
  }

  async scan(rootId, opts) {
    const options = opts || {};
    const store = this.store;
    const roots = rootId ? [store.getRoot(rootId)].filter(Boolean) : store.db.roots.slice();
    if (!roots.length) {
      const err = new Error(rootId ? 'Unknown folder' : 'No folders have been added yet');
      err.status = 400;
      throw err;
    }
    const job = this.jobs.create('scan', 'Scanning ' + (roots.length === 1 ? roots[0].label : roots.length + ' folders'));
    const summary = { files: 0, added: 0, updated: 0, skipped: 0, errors: 0, missing: 0 };
    try {
      for (const root of roots) {
        if (!fs.existsSync(root.path)) {
          this.jobs.update(job.id, { message: 'Folder is missing: ' + root.path });
          summary.errors++;
          continue;
        }
        this.scanning.add(root.id);
        const seen = new Set();
        for await (const fileInfo of util.walkFiles(root.path)) {
          if (options.signal && options.signal.aborted) break;
          seen.add(path.resolve(fileInfo.path));
          summary.files++;
          try {
            const before = store.getByPath(fileInfo.path);
            const res = await this.processFile(root, fileInfo, options);
            if (res.skipped) summary.skipped++;
            else if (before) summary.updated++;
            else summary.added++;
          } catch (err) {
            summary.errors++;
          }
          if (summary.files % 5 === 0 || summary.files === 1) {
            this.jobs.update(job.id, {
              done: summary.files,
              message: path.basename(fileInfo.path) + ' \u00b7 ' + summary.added + ' new, ' + summary.updated + ' updated'
            });
          }
        }
        for (const doc of Array.from(store.docs.values())) {
          if (doc.rootId !== root.id || doc.trashed) continue;
          if (!seen.has(path.resolve(doc.path)) && !doc.missing) {
            store.updateDoc(doc.id, { missing: true });
            summary.missing++;
          }
        }
        root.lastScanAt = util.nowIso();
        root.fileCount = Array.from(store.docs.values()).filter((d) => d.rootId === root.id && !d.trashed).length;
        this.scanning.delete(root.id);
      }
      store.saveNow();
      this.jobs.finish(job.id);
      return Object.assign({ jobId: job.id }, summary);
    } catch (err) {
      this.jobs.finish(job.id, err);
      throw err;
    }
  }

  async runOcr(docId) {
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
    if (settings.ai && settings.ai.autoSummary && ai.isConfigured(settings)) {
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
