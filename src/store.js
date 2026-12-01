'use strict';
/** The data store: documents, registries, fields, views and settings, saved to disk. */
const fs = require('fs');
const path = require('path');
const util = require('./util');
const { SearchIndex } = require('./search');

const BUILTIN_FIELDS = [
  { id: 'name', name: 'Name', type: 'text', width: 300, builtin: true },
  { id: 'correspondent', name: 'Correspondent', type: 'correspondent', width: 170, builtin: true },
  { id: 'docType', name: 'Doc type', type: 'docType', width: 140, builtin: true },
  { id: 'tags', name: 'Tags', type: 'tags', width: 220, builtin: true },
  { id: 'docDate', name: 'Doc date', type: 'date', width: 120, builtin: true },
  { id: 'amount', name: 'Amount', type: 'number', width: 110, builtin: true },
  { id: 'expiryDate', name: 'Expires', type: 'date', width: 120, builtin: true },
  { id: 'transcript', name: 'Transcript', type: 'longtext', width: 420, builtin: true, readonly: true },
  { id: 'summary', name: 'AI summary', type: 'longtext', width: 380, builtin: true },
  { id: 'folder', name: 'Folder', type: 'text', width: 200, builtin: true },
  { id: 'ext', name: 'Format', type: 'text', width: 90, builtin: true },
  { id: 'size', name: 'Size', type: 'number', width: 90, builtin: true },
  { id: 'mtime', name: 'Modified', type: 'date', width: 130, builtin: true },
  { id: 'pages', name: 'Pages', type: 'number', width: 80, builtin: true },
  { id: 'ocrStatus', name: 'OCR', type: 'status', width: 100, builtin: true },
  { id: 'aiStatus', name: 'AI', type: 'status', width: 100, builtin: true },
  { id: 'versionCount', name: 'Versions', type: 'number', width: 90, builtin: true, readonly: true, hidden: true }
];

const DEFAULT_SETTINGS = {
  port: 8737,
  host: '127.0.0.1',
  watch: true,
  scanOnStart: false,
  ocrEngine: 'auto',
  ocrMaxPages: 5,
  ocrLang: 'ara+eng',
  tesseractPath: '',
  ocrCliTemplate: '',
  ocrApiUrl: '',
  ocrApiKey: '',
  maxTextBytes: 25 * 1024 * 1024,
  ai: {
    enabled: false,
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o-mini',
    maxChars: 12000,
    autoEnrich: false,
    autoSummary: true
  },
  vlm: {
    enabled: false,
    baseUrl: '',
    apiKey: '',
    model: '',
    prompt: '',
    maxTokens: 8000
  },
  embed: {
    enabled: false,
    baseUrl: '',
    apiKey: '',
    model: 'embeddinggemma',
    dimensions: 0
  },
  autoOcr: true,
  autoArrange: { enabled: false, applyRules: true, suggest: true, rename: false, move: false },
  naming: { template: '', folderTemplate: '', useAI: true },
  versioning: { enabled: true, maxVersions: 30, maxFileMB: 100 },
  reminders: { enabled: true, leadDays: [30, 7, 1], desktop: true },
  api: { tokens: [] },
  agent: { enabled: false, allowWrite: false, tokenHash: '', tokenPrefix: '', createdAt: null, lastUsedAt: null },
  ollama: { host: '' },
  backup: { dir: '', auto: false, everyHours: 24, keep: 14, includeText: true, includeSecrets: false, lastBackupAt: null, lastError: null },
  drive: { clientId: '', clientSecret: '', refreshToken: '', folderId: '', folderName: 'PaperGrid Backups', auto: false, lastBackupAt: null, lastError: null },
  theme: 'dark',
  skin: 'ember'
};

const DEFAULT_VIEWS = [
  {
    id: 'view_all', name: 'All documents', type: 'grid',
    filters: [], sorts: [{ field: 'mtime', dir: 'desc' }],
    groupBy: null, hidden: [], kanbanField: 'docType'
  },
  {
    id: 'view_inbox', name: 'Needs attention', type: 'grid',
    filters: [{ field: 'ocrStatus', op: 'is', value: 'pending' }],
    sorts: [{ field: 'addedAt', dir: 'desc' }],
    groupBy: null, hidden: [], kanbanField: 'docType'
  }
];

function defaultDb() {
  return {
    version: 1,
    settings: JSON.parse(JSON.stringify(DEFAULT_SETTINGS)),
    roots: [],
    tags: [],
    correspondents: [],
    docTypes: [],
    fields: JSON.parse(JSON.stringify(BUILTIN_FIELDS)),
    views: JSON.parse(JSON.stringify(DEFAULT_VIEWS)),
    documents: [],
    rules: [],
    charts: [],
    webhooks: [],
    askHistory: [],
    savedAt: null
  };
}

function emptyDoc() {
  return {
    id: null, rootId: null, path: null, relPath: '', name: '', ext: '', kind: 'other',
    mime: 'application/octet-stream', size: 0, mtime: 0, ctime: 0, sha256: null, pages: null,
    textSource: 'none', textLen: 0, excerpt: '',
    correspondent: null, docType: null, tags: [], docDate: null, amount: null,
    summary: '', notes: '', custom: {}, expiryDate: null,
    versions: [], history: [], reminders: [], remindersAck: {}, suggest: null,
    ocr: { status: 'pending', engine: null, at: null, error: null },
    ai: { summaryAt: null, enrichAt: null, model: null, error: null },
    dupOf: null, missing: false, trashed: false, trashPath: null,
    addedAt: null, updatedAt: null
  };
}

/** Copy of an object without keys whose value is undefined (so they never overwrite stored values). */
function withoutUndefined(obj) {
  const out = {};
  for (const k of Object.keys(obj)) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

function pathKey(p) {
  const r = path.resolve(String(p)).normalize('NFC');
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

// Copy a folder tree. Windows can fail fs.cpSync with ENOENT on the extended-length form of a short
// (8.3) temp path, so create the destination first, resolve both paths, and fall back to a plain
// recursive copy if cpSync still throws ENOENT.
function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  let from = src; let to = dest;
  try { from = fs.realpathSync.native(src); to = fs.realpathSync.native(dest); } catch (e) { /* keep the given paths */ }
  try {
    fs.cpSync(from, to, { recursive: true });
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e;
    const walk = (a, b) => {
      fs.mkdirSync(b, { recursive: true });
      for (const entry of fs.readdirSync(a, { withFileTypes: true })) {
        const x = path.join(a, entry.name); const y = path.join(b, entry.name);
        if (entry.isDirectory()) walk(x, y);
        else { try { fs.copyFileSync(x, y); } catch (err) { if (err.code !== 'ENOENT') throw err; } }
      }
    };
    walk(from, to);
  }
}

class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.dbPath = path.join(dataDir, 'db.json');
    this.textDir = path.join(dataDir, 'text');
    this.db = defaultDb();
    this.docs = new Map();
    this.byPath = new Map();
    this.index = new SearchIndex();
    this._saveTimer = null;
    this._dirty = false;
    fs.mkdirSync(this.textDir, { recursive: true });
  }

  load() {
    let loaded = null;
    for (const candidate of [this.dbPath, this.dbPath + '.bak']) {
      try {
        if (!fs.existsSync(candidate)) continue;
        const raw = fs.readFileSync(candidate, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') { loaded = parsed; break; }
      } catch (err) {
        // keep the unreadable file for inspection, try the backup next
        try { fs.renameSync(candidate, candidate + '.corrupt-' + Date.now()); } catch (e) { /* ignore */ }
      }
    }
    if (loaded) {
      this.db = Object.assign(defaultDb(), loaded);
      this.db.settings = Object.assign({}, DEFAULT_SETTINGS, loaded.settings || {});
      this.db.settings.ai = Object.assign({}, DEFAULT_SETTINGS.ai, (loaded.settings || {}).ai || {});
      this.db.settings.vlm = Object.assign({}, DEFAULT_SETTINGS.vlm, (loaded.settings || {}).vlm || {});
      this.db.settings.embed = Object.assign({}, DEFAULT_SETTINGS.embed, (loaded.settings || {}).embed || {});
      for (const k of ['autoArrange', 'naming', 'versioning', 'reminders', 'api', 'backup', 'drive', 'agent', 'ollama']) {
        this.db.settings[k] = Object.assign({}, DEFAULT_SETTINGS[k], (loaded.settings || {})[k] || {});
      }
      for (const k of ['rules', 'charts', 'webhooks', 'askHistory']) if (!Array.isArray(this.db[k])) this.db[k] = [];
      this.db.fields = this._reconcileFields(loaded.fields || []);
      if (!Array.isArray(this.db.views) || !this.db.views.length) this.db.views = JSON.parse(JSON.stringify(DEFAULT_VIEWS));
      if (!Array.isArray(this.db.roots)) this.db.roots = [];
    }
    this._loadDocuments(this.db.documents || []);
    this.reindexAll();
    if (this._droppedIds && this._droppedIds.length) {
      for (const id of this._droppedIds) {
        try { fs.rmSync(path.join(this.dataDir, 'versions', id), { recursive: true, force: true }); } catch (e) { /* ignore */ }
        try { fs.rmSync(this.textPath(id), { force: true }); } catch (e) { /* ignore */ }
      }
      this._droppedIds = [];
    }
    if (this.mergedDuplicates) this.scheduleSave();
    return this;
  }

  /** Loads saved documents. Entries that share one file path (created by an old scan bug) are merged into the oldest one. */
  _loadDocuments(list) {
    const sorted = list.slice().sort((a, b) => String(a.addedAt || '').localeCompare(String(b.addedAt || '')));
    for (const doc of sorted) {
      const d = Object.assign(emptyDoc(), doc);
      const key = d.path ? pathKey(d.path) : null;
      if (key && this.byPath.has(key)) {
        // clone from an old scan bug: drop it with its saved versions and text, the oldest entry keeps the history
        this.mergedDuplicates = (this.mergedDuplicates || 0) + 1;
        (this._droppedIds = this._droppedIds || []).push(d.id);
        continue;
      }
      // old bug also copied one version per scan: keep one per distinct content
      if (Array.isArray(d.versions) && d.versions.length > 1) {
        const seenSha = new Set();
        d.versions = d.versions.filter((v) => { const k = v.sha256 || ('n' + v.n); if (seenSha.has(k)) return false; seenSha.add(k); return true; });
      }
      if (Array.isArray(d.history) && d.history.length > 100) d.history = d.history.slice(-100);
      this.docs.set(d.id, d);
      if (key) this.byPath.set(key, d.id);
    }
  }

  _reconcileFields(fields) {
    const byId = new Map(fields.map((f) => [f.id, f]));
    const out = [];
    for (const b of BUILTIN_FIELDS) {
      const existing = byId.get(b.id);
      out.push(Object.assign({}, b, existing ? {
        width: existing.width || b.width,
        hidden: !!existing.hidden,
        order: existing.order
      } : { hidden: !!b.hidden }));
      byId.delete(b.id);
    }
    for (const extra of byId.values()) out.push(extra);
    return out;
  }

  reindexAll() {
    this.index.clear();
    for (const doc of this.docs.values()) {
      if (doc.trashed) continue;
      this.index.add(doc.id, this._indexParts(doc));
    }
  }

  _indexParts(doc) {
    const text = this.readText(doc.id);
    return {
      name: doc.name,
      folder: doc.relPath ? path.dirname(doc.relPath).replace(/\\/g, '/') : '',
      tags: (doc.tags || []).join(' '),
      text: (doc.excerpt || '') + ' ' + (doc.summary || '') + ' ' + (text || '')
    };
  }

  // ---------- persistence ----------
  scheduleSave() {
    this._dirty = true;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.saveAsync();
    }, this.bulk ? 15000 : 3000);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  /** Writes the database without blocking the app: serialise, then write in the background. One write at a time. */
  saveAsync() {
    if (this._saving) { this._dirtyAgain = true; return; }
    this._saving = true;
    this.db.documents = Array.from(this.docs.values());
    this.db.savedAt = util.nowIso();
    const payload = JSON.stringify(this.db);
    const tmp = this.dbPath + '.tmp';
    fs.promises.writeFile(tmp, payload).then(() => fs.promises.rename(tmp, this.dbPath)).then(() => { this._dirty = false; })
      .catch((err) => console.error('Failed to save database:', err.message))
      .finally(() => { this._saving = false; if (this._dirtyAgain) { this._dirtyAgain = false; this.scheduleSave(); } });
  }

  saveNow() {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    this.db.documents = Array.from(this.docs.values());
    this.db.savedAt = util.nowIso();
    const payload = JSON.stringify(this.db);
    try {
      if (fs.existsSync(this.dbPath) && Date.now() - (this._lastBak || 0) > 3600000) {
        this._lastBak = Date.now();
        try { fs.copyFileSync(this.dbPath, this.dbPath + '.bak'); } catch (e) { /* ignore */ }
      }
      util.atomicWrite(this.dbPath, payload);
      this._dirty = false;
    } catch (err) {
      console.error('Failed to save database:', err.message);
    }
  }

  // Append to a document's change history (newest last, capped).
  log(id, type, detail, by) {
    const doc = this.docs.get(id);
    if (!doc) return;
    if (!Array.isArray(doc.history)) doc.history = [];
    doc.history.push({ at: util.nowIso(), type, detail: String(detail || '').slice(0, 400), by: by || 'user' });
    if (doc.history.length > 300) doc.history.splice(0, doc.history.length - 300);
    this.scheduleSave();
  }

  // ---------- documents ----------
  getDoc(id) {
    return this.docs.get(id) || null;
  }

  getByPath(p) {
    const id = this.byPath.get(pathKey(p));
    return id ? this.docs.get(id) : null;
  }

  upsertDoc(input) {
    const existing = input.id ? this.docs.get(input.id) : (input.path ? this.getByPath(input.path) : null);
    const doc = Object.assign(emptyDoc(), existing || {}, withoutUndefined(input));
    if (!doc.id) doc.id = util.newId('doc');
    if (!doc.addedAt) doc.addedAt = util.nowIso();
    doc.updatedAt = util.nowIso();
    doc.ocr = Object.assign({ status: 'pending', engine: null, at: null, error: null }, doc.ocr || {});
    doc.ai = Object.assign({ summaryAt: null, enrichAt: null, model: null, error: null }, doc.ai || {});
    if (existing && existing.path && existing.path !== doc.path) this.byPath.delete(pathKey(existing.path));
    this.docs.set(doc.id, doc);
    if (doc.path) this.byPath.set(pathKey(doc.path), doc.id);
    if (doc.trashed) this.index.remove(doc.id);
    else this.index.add(doc.id, this._indexParts(doc));
    this.scheduleSave();
    return doc;
  }

  updateDoc(id, patch) {
    const doc = this.docs.get(id);
    if (!doc) return null;
    const next = Object.assign({}, doc, patch);
    return this.upsertDoc(next);
  }

  removeDoc(id) {
    const doc = this.docs.get(id);
    if (!doc) return false;
    this.index.remove(id);
    if (doc.path) this.byPath.delete(pathKey(doc.path));
    this.docs.delete(id);
    this.scheduleSave();
    return true;
  }

  reindexDoc(id) {
    const doc = this.docs.get(id);
    if (!doc) return;
    if (doc.trashed) this.index.remove(id);
    else this.index.add(id, this._indexParts(doc));
  }

  // ---------- extracted text ----------
  textPath(id) {
    return path.join(this.textDir, id + '.txt');
  }

  writeText(id, text) {
    const body = String(text || '');
    util.atomicWrite(this.textPath(id), body);
    return body.length;
  }

  /** First n characters of the saved text, reading only the start of the file (a grid page no longer loads whole documents). */
  readTextHead(id, n) {
    let fd = null;
    try {
      fd = fs.openSync(this.textPath(id), 'r');
      const buf = Buffer.alloc(n * 4);
      const got = fs.readSync(fd, buf, 0, buf.length, 0);
      const text = buf.slice(0, got).toString('utf8').replace(/\uFFFD+$/, '');
      return text.length > n ? text.slice(0, n) + '\u2026' : text;
    } catch (e) { return ''; } finally { if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* ignore */ } } }
  }

  readText(id) {
    try {
      return fs.readFileSync(this.textPath(id), 'utf8');
    } catch (err) {
      return '';
    }
  }

  deleteText(id) {
    try { fs.unlinkSync(this.textPath(id)); } catch (e) { /* ignore */ }
  }

  // ---------- registries ----------
  _registry(key) {
    if (!Array.isArray(this.db[key])) this.db[key] = [];
    return this.db[key];
  }

  ensureTag(name, color) {
    const clean = String(name || '').trim();
    if (!clean) return null;
    const list = this._registry('tags');
    const found = list.find((t) => t.name.toLowerCase() === clean.toLowerCase());
    if (found) return found;
    const palette = ['#2f6feb', '#8b5cf6', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#64748b'];
    const entry = { id: util.newId('tag'), name: clean, color: color || palette[list.length % palette.length] };
    list.push(entry);
    this.scheduleSave();
    return entry;
  }

  ensureCorrespondent(name) {
    const clean = String(name || '').trim();
    if (!clean) return null;
    const list = this._registry('correspondents');
    const found = list.find((t) => t.name.toLowerCase() === clean.toLowerCase());
    if (found) return found;
    const entry = { id: util.newId('corr'), name: clean };
    list.push(entry);
    this.scheduleSave();
    return entry;
  }

  ensureDocType(name) {
    const clean = String(name || '').trim();
    if (!clean) return null;
    const list = this._registry('docTypes');
    const found = list.find((t) => t.name.toLowerCase() === clean.toLowerCase());
    if (found) return found;
    const entry = { id: util.newId('dtype'), name: clean };
    list.push(entry);
    this.scheduleSave();
    return entry;
  }

  renameRegistryEntry(key, id, name) {
    const list = this._registry(key);
    const entry = list.find((e) => e.id === id);
    if (!entry) return null;
    const old = entry.name;
    entry.name = String(name || '').trim() || old;
    const field = key === 'tags' ? 'tags' : (key === 'correspondents' ? 'correspondent' : 'docType');
    for (const doc of this.docs.values()) {
      if (field === 'tags') {
        if (Array.isArray(doc.tags) && doc.tags.includes(old)) {
          doc.tags = doc.tags.map((t) => (t === old ? entry.name : t));
        }
      } else if (doc[field] === old) {
        doc[field] = entry.name;
      }
    }
    this.reindexAll();
    this.scheduleSave();
    return entry;
  }

  deleteRegistryEntry(key, id) {
    const list = this._registry(key);
    const idx = list.findIndex((e) => e.id === id);
    if (idx < 0) return false;
    const [entry] = list.splice(idx, 1);
    const field = key === 'tags' ? 'tags' : (key === 'correspondents' ? 'correspondent' : 'docType');
    for (const doc of this.docs.values()) {
      if (field === 'tags') {
        if (Array.isArray(doc.tags)) doc.tags = doc.tags.filter((t) => t !== entry.name);
      } else if (doc[field] === entry.name) {
        doc[field] = null;
      }
    }
    this.reindexAll();
    this.scheduleSave();
    return true;
  }

  // ---------- roots ----------
  addRoot(p, label) {
    const resolved = path.resolve(String(p || ''));
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      const err = new Error('Folder does not exist or is not a directory: ' + resolved);
      err.status = 400;
      throw err;
    }
    const existing = this.db.roots.find((r) => pathKey(r.path) === pathKey(resolved));
    if (existing) return existing;
    const key = pathKey(resolved);
    const sep = path.sep;
    for (const r of this.db.roots) {
      const rk = pathKey(r.path);
      if (key.startsWith(rk + sep) || rk.startsWith(key + sep)) {
        const err = new Error('This folder overlaps with "' + r.label + '" (' + r.path + '). Overlapping folders would list the same files twice. Remove that folder first, or add a folder outside it.');
        err.status = 400;
        throw err;
      }
    }
    const root = {
      id: util.newId('root'),
      path: resolved,
      label: String(label || '').trim() || path.basename(resolved) || resolved,
      addedAt: util.nowIso(),
      lastScanAt: null,
      fileCount: 0
    };
    this.db.roots.push(root);
    this.scheduleSave();
    return root;
  }

  removeRoot(id, opts) {
    const options = opts || {};
    const idx = this.db.roots.findIndex((r) => r.id === id);
    if (idx < 0) return false;
    this.db.roots.splice(idx, 1);
    if (options.removeDocuments !== false) {
      for (const doc of Array.from(this.docs.values())) {
        if (doc.rootId === id) {
          this.index.remove(doc.id);
          this.byPath.delete(pathKey(doc.path));
          this.docs.delete(doc.id);
          this.deleteText(doc.id);
        }
      }
    }
    this.scheduleSave();
    return true;
  }

  // Forget documents whose files are gone from disk. Never touches files on disk.
  purgeMissing() {
    let n = 0;
    for (const doc of Array.from(this.docs.values())) {
      if (!doc.missing || doc.trashed) continue;
      this.index.remove(doc.id);
      this.byPath.delete(pathKey(doc.path));
      this.docs.delete(doc.id);
      this.deleteText(doc.id);
      n++;
    }
    this.scheduleSave();
    return n;
  }

  // Rebuild the search index from the files on disk. Keeps every record that still has a file (or sits in the
  // PaperGrid trash), with its version history, tags, correspondent, type, notes, alarms and custom fields.
  // Records whose folder was removed or whose file is gone are dropped, with their versions. Each kept record is
  // marked stale so the next scan re-extracts its text. Never touches the user's files.
  rebuildIndex() {
    const rootIds = new Set(this.db.roots.map((r) => r.id));
    let kept = 0;
    let dropped = 0;
    this.index.clear();
    for (const doc of Array.from(this.docs.values())) {
      const alive = doc.trashed
        ? !!(doc.trashPath && fs.existsSync(doc.trashPath))
        : rootIds.has(doc.rootId) && !!doc.path && fs.existsSync(doc.path);
      if (!alive) {
        this.byPath.delete(pathKey(doc.path || ''));
        this.docs.delete(doc.id);
        this.deleteText(doc.id);
        try { fs.rmSync(path.join(this.dataDir, 'versions', doc.id), { recursive: true, force: true }); } catch (e) { /* ignore */ }
        dropped++;
        continue;
      }
      doc.mtime = 0; // forces re-extraction on the next scan; the saved versions are left alone
      doc.missing = false;
      this.reindexDoc(doc.id);
      kept++;
    }
    try { fs.rmSync(path.join(this.dataDir, 'vectors'), { recursive: true, force: true }); } catch (e) { /* ignore */ }
    for (const r of this.db.roots) { r.fileCount = 0; r.lastScanAt = null; }
    this.saveNow();
    return { kept, dropped };
  }

  // Copy PaperGrid's own data (database, extracted text, saved versions, trash) to a sibling folder.
  backupData() {
    // one backup per minute: repeated clicks or calls return the one just made
    if (this._lastBackup && Date.now() - this._lastBackup.at < 60000 && fs.existsSync(this._lastBackup.dest)) return this._lastBackup.dest;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(path.dirname(path.resolve(this.dataDir)), path.basename(path.resolve(this.dataDir)) + '-backup-' + stamp);
    this.saveNow();
    copyTree(this.dataDir, dest);
    this._lastBackup = { at: Date.now(), dest };
    return dest;
  }

  // FACTORY RESET: wipes PaperGrid's own data (records, extracted text, saved versions, vectors) and, with
  // mode 'everything', folders and settings too. Never touches the user's files. Use rebuildIndex to keep history.
  resetLibrary(mode) {
    const keep = mode === 'everything' ? null : this.db;
    this.docs.clear();
    this.byPath.clear();
    this.index.clear();
    for (const dir of [this.textDir, path.join(this.dataDir, 'versions'), path.join(this.dataDir, 'vectors')]) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }
    fs.mkdirSync(this.textDir, { recursive: true });
    if (keep) {
      keep.documents = [];
      for (const r of keep.roots) { r.fileCount = 0; r.lastScanAt = null; }
      this.db = keep;
    } else {
      this.db = defaultDb();
    }
    for (const f of ['db.json.bak']) { try { fs.rmSync(path.join(this.dataDir, f), { force: true }); } catch (e) { /* ignore */ } }
    this.saveNow();
    return true;
  }

  getRoot(id) {
    return this.db.roots.find((r) => r.id === id) || null;
  }

  // ---------- fields ----------
  addField(def) {
    const type = def.type || 'text';
    const field = {
      id: util.newId('fld'),
      name: String(def.name || 'Field').trim() || 'Field',
      type,
      options: Array.isArray(def.options) ? def.options : [],
      width: Number(def.width) || 160,
      hidden: false,
      builtin: false,
      order: this.db.fields.length
    };
    this.db.fields.push(field);
    this.scheduleSave();
    return field;
  }

  updateField(id, patch) {
    const field = this.db.fields.find((f) => f.id === id);
    if (!field) return null;
    if (patch.name !== undefined && field.builtin !== true) field.name = String(patch.name).trim() || field.name;
    if (patch.width !== undefined) field.width = Math.max(60, Math.min(900, Number(patch.width) || field.width));
    if (patch.hidden !== undefined) field.hidden = !!patch.hidden;
    if (patch.order !== undefined) field.order = Number(patch.order) || 0;
    if (patch.options !== undefined && Array.isArray(patch.options)) field.options = patch.options;
    this.scheduleSave();
    return field;
  }

  deleteField(id) {
    const field = this.db.fields.find((f) => f.id === id);
    if (!field || field.builtin) return false;
    this.db.fields = this.db.fields.filter((f) => f.id !== id);
    for (const doc of this.docs.values()) {
      if (doc.custom && Object.prototype.hasOwnProperty.call(doc.custom, id)) delete doc.custom[id];
    }
    this.scheduleSave();
    return true;
  }

  // ---------- views ----------
  addView(view) {
    const entry = {
      id: util.newId('view'),
      name: String(view.name || 'View').trim() || 'View',
      type: view.type || 'grid',
      filters: Array.isArray(view.filters) ? view.filters : [],
      sorts: Array.isArray(view.sorts) ? view.sorts : [],
      groupBy: view.groupBy || null,
      hidden: Array.isArray(view.hidden) ? view.hidden : [],
      kanbanField: view.kanbanField || 'docType'
    };
    this.db.views.push(entry);
    this.scheduleSave();
    return entry;
  }

  updateView(id, patch) {
    const view = this.db.views.find((v) => v.id === id);
    if (!view) return null;
    for (const key of ['name', 'type', 'filters', 'sorts', 'groupBy', 'hidden', 'kanbanField']) {
      if (patch[key] !== undefined) view[key] = patch[key];
    }
    this.scheduleSave();
    return view;
  }

  deleteView(id) {
    const before = this.db.views.length;
    this.db.views = this.db.views.filter((v) => v.id !== id);
    this.scheduleSave();
    return this.db.views.length < before;
  }

  // ---------- query ----------
  fieldValue(doc, fieldId) {
    if (fieldId === 'transcript') return this.readText(doc.id) || '';
    if (fieldId === 'versionCount') return (doc.versions || []).length;
    if (Object.prototype.hasOwnProperty.call(doc, fieldId)) {
      if (fieldId === 'folder') return doc.relPath ? path.dirname(doc.relPath).replace(/\\/g, '/') : '';
      return doc[fieldId];
    }
    if (doc.custom && Object.prototype.hasOwnProperty.call(doc.custom, fieldId)) return doc.custom[fieldId];
    return null;
  }

  _matchesFilter(doc, filter) {
    const value = this.fieldValue(doc, filter.field);
    const target = filter.value;
    const op = filter.op || 'contains';
    const asText = (v) => (v === null || v === undefined ? '' : String(v)).toLowerCase();
    switch (op) {
      case 'contains': return asText(Array.isArray(value) ? value.join(' ') : value).includes(asText(target));
      case 'notcontains': return !asText(Array.isArray(value) ? value.join(' ') : value).includes(asText(target));
      case 'is': return asText(value) === asText(target);
      case 'isnot': return asText(value) !== asText(target);
      case 'empty': return value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length);
      case 'notempty': return !(value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length));
      case 'any': return Array.isArray(value) && value.some((v) => asText(v) === asText(target));
      case 'none': return !(Array.isArray(value) && value.some((v) => asText(v) === asText(target)));
      case 'gt': return Number(value) > Number(target);
      case 'gte': return Number(value) >= Number(target);
      case 'lt': return Number(value) < Number(target);
      case 'lte': return Number(value) <= Number(target);
      case 'before': return value && new Date(value).getTime() < new Date(target).getTime();
      case 'after': return value && new Date(value).getTime() > new Date(target).getTime();
      case 'on': return value && new Date(value).toISOString().slice(0, 10) === String(target).slice(0, 10);
      case 'between': {
        const [a, b] = Array.isArray(target) ? target : [];
        const t = new Date(value).getTime();
        return t >= new Date(a).getTime() && t <= new Date(b).getTime();
      }
      default: return true;
    }
  }

  _compare(a, b, field, dir) {
    const av = this.fieldValue(a, field);
    const bv = this.fieldValue(b, field);
    const an = (av === null || av === undefined || av === '') ? null : av;
    const bn = (bv === null || bv === undefined || bv === '') ? null : bv;
    let cmp;
    if (an === null && bn === null) cmp = 0;
    else if (an === null) cmp = 1;
    else if (bn === null) cmp = -1;
    else if (typeof an === 'number' && typeof bn === 'number') cmp = an - bn;
    else if (field === 'mtime' || field === 'docDate' || field === 'addedAt' || field === 'updatedAt') {
      cmp = new Date(an).getTime() - new Date(bn).getTime();
    } else if (Array.isArray(an) && Array.isArray(bn)) cmp = an.join(',').localeCompare(bn.join(','));
    else cmp = String(an).localeCompare(String(bn), undefined, { numeric: true, sensitivity: 'base' });
    return dir === 'desc' ? -cmp : cmp;
  }

  query(opts) {
    const options = opts || {};
    const filters = Array.isArray(options.filters) ? options.filters : [];
    const sorts = Array.isArray(options.sorts) && options.sorts.length ? options.sorts : [{ field: 'mtime', dir: 'desc' }];
    const limit = Math.max(1, Math.min(Number(options.limit) || 200, 5000));
    const offset = Math.max(0, Number(options.offset) || 0);
    const includeTrashed = !!options.includeTrashed;

    let candidates;
    let searchScores = null;
    if (options.rankedIds) {
      searchScores = new Map(options.rankedIds);
      candidates = options.rankedIds.map(([id]) => this.docs.get(id)).filter(Boolean);
    } else if (options.q && String(options.q).trim()) {
      const hits = this.index.search(String(options.q), { prefix: options.prefix !== false });
      searchScores = new Map((hits || []).map((h) => [h.id, h.score]));
      candidates = (hits || []).map((h) => this.docs.get(h.id)).filter(Boolean);
      if (!candidates.length) {
        // fall back to a plain substring scan over names and summaries so a typo still finds something
        const needle = String(options.q).toLowerCase();
        candidates = Array.from(this.docs.values()).filter((d) =>
          (d.name || '').toLowerCase().includes(needle) ||
          (d.summary || '').toLowerCase().includes(needle) ||
          (d.correspondent || '').toLowerCase().includes(needle));
      }
    } else {
      candidates = Array.from(this.docs.values());
    }

    const filtered = candidates.filter((doc) => {
      if (!includeTrashed && doc.trashed) return false;
      if (options.rootId && doc.rootId !== options.rootId) return false;
      if (options.folder && !String(doc.relPath || '').replace(/\\/g, '/').startsWith(options.folder + '/')) return false;
      if (options.missing !== true && doc.missing) return false;
      for (const f of filters) {
        if (!this._matchesFilter(doc, f)) return false;
      }
      return true;
    });

    if (searchScores && !options.sortByField) {
      filtered.sort((a, b) => (searchScores.get(b.id) || 0) - (searchScores.get(a.id) || 0));
    } else {
      filtered.sort((a, b) => {
        for (const s of sorts) {
          const c = this._compare(a, b, s.field, s.dir);
          if (c !== 0) return c;
        }
        return 0;
      });
    }

    if (options.raw) return filtered;

    const groupBy = options.groupBy || null;
    let groupKeys = null;
    if (groupBy) {
      filtered.sort((a, b) => {
        const av = String(this.fieldValue(a, groupBy) ?? '');
        const bv = String(this.fieldValue(b, groupBy) ?? '');
        if (av === bv) return 0;
        if (!av) return 1;
        if (!bv) return -1;
        return av.localeCompare(bv);
      });
      groupKeys = [];
      let last = '\u0000';
      for (const doc of filtered) {
        const key = String(this.fieldValue(doc, groupBy) ?? '');
        if (key !== last) { groupKeys.push(key); last = key; }
      }
    }

    const total = filtered.length;
    const page = filtered.slice(offset, offset + limit).map((doc) => {
      const out = Object.assign({}, doc);
      out.text = undefined;
      out.versionCount = (doc.versions || []).length;
      out.versions = undefined;
      out.history = undefined;
      out.transcript = this.readTextHead(doc.id, 1500);
      if (searchScores && options.q) {
        const sem = options.snippets && options.snippets.get(doc.id);
        out.snippet = sem ? sem.replace(/\s+/g, ' ').slice(0, 240) : this._snippetFor(doc, options.q);
      }
      return out;
    });

    return { total, offset, limit, docs: page, groupKeys, groupBy };
  }

  _snippetFor(doc, q) {
    const { snippet } = require('./search');
    const text = this.readText(doc.id);
    const fromText = text ? snippet(text, q, 220) : '';
    if (fromText && fromText.replace(/\u2026/g, '').trim()) return fromText;
    return snippet([doc.name, doc.correspondent, doc.summary].filter(Boolean).join(' '), q, 220);
  }

  stats() {
    const s = {
      documents: 0, trashed: 0, missing: 0, totalSize: 0,
      byKind: {}, ocrPending: 0, ocrFailed: 0, aiMissing: 0, duplicates: 0,
      byRoot: {}, missingByRoot: {}, lastScanAt: null
    };
    const seenHash = new Set();
    for (const doc of this.docs.values()) {
      if (doc.trashed) { s.trashed++; continue; }
      if (doc.missing) {
        s.missing++;
        const mid = doc.rootId || 'unknown';
        s.missingByRoot[mid] = (s.missingByRoot[mid] || 0) + 1;
        continue;
      }
      s.documents++;
      s.totalSize += doc.size || 0;
      s.byKind[doc.kind] = (s.byKind[doc.kind] || 0) + 1;
      if (doc.ocr && doc.ocr.status === 'pending') s.ocrPending++;
      if (doc.ocr && doc.ocr.status === 'failed') s.ocrFailed++;
      if (!doc.summary) s.aiMissing++;
      if (doc.sha256) {
        if (seenHash.has(doc.sha256)) s.duplicates++;
        else seenHash.add(doc.sha256);
      }
      const rootId = doc.rootId || 'unknown';
      s.byRoot[rootId] = (s.byRoot[rootId] || 0) + 1;
    }
    for (const r of this.db.roots) {
      if (r.lastScanAt && (!s.lastScanAt || r.lastScanAt > s.lastScanAt)) s.lastScanAt = r.lastScanAt;
    }
    return s;
  }
}

module.exports = { Store, BUILTIN_FIELDS, DEFAULT_SETTINGS, emptyDoc, defaultDb };
