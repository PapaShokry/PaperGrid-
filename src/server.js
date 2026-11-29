'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const util = require('./util');
const files = require('./files');
const ai = require('./ai');
const ocr = require('./ocr');
const vlm = require('./vlm');
const embedLib = require('./embed');
const { spawn } = require('child_process');
const automation = require('./automation');
const reminders = require('./reminders');
const routes12 = require('./routes12');
const library = require('./library');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

function sendJson(res, code, body) {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

function sendError(res, err) {
  const code = err && err.status ? err.status : 500;
  sendJson(res, code, { error: (err && err.message) || 'Something went wrong' });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function contentTypeFor(file) {
  const ext = util.extOf(file);
  return util.mimeFor(file) || 'application/octet-stream';
}

function createApp(store, jobs, indexer, watcher, options) {
  const opts = options || {};
  const sseClients = new Set();

  jobs.on('update', (job) => broadcast('job', job));

  function broadcast(event, data) {
    const payload = 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
    for (const client of sseClients) {
      try { client.write(payload); } catch (e) { sseClients.delete(client); }
    }
  }

  function settingsView() {
    const s = store.db.settings;
    return Object.assign({}, s, {
      ai: Object.assign({}, s.ai, { apiKey: s.ai.apiKey || '' }),
      vlm: Object.assign({}, s.vlm),
      embed: Object.assign({}, s.embed),
      drive: { clientId: s.drive.clientId, clientSecret: '', secretSet: !!s.drive.clientSecret, connected: !!s.drive.refreshToken, folderName: s.drive.folderName, auto: !!s.drive.auto, lastBackupAt: s.drive.lastBackupAt, lastError: s.drive.lastError },
      api: { tokens: (s.api.tokens || []).map(automation.publicToken) }
    });
  }

  function bootstrap() {
    const settings = settingsView();
    return {
      version: opts.version || '1.0.0',
      dataDir: store.dataDir,
      platform: process.platform,
      settings,
      roots: store.db.roots,
      fields: store.db.fields,
      views: store.db.views,
      tags: store.db.tags,
      correspondents: store.db.correspondents,
      docTypes: store.db.docTypes,
      stats: store.stats(),
      rules: store.db.rules,
      charts: store.db.charts,
      webhooks: store.db.webhooks.map((h) => Object.assign({}, h, { secret: h.secret ? '********' : '' })),
      reminderCount: reminders.collect(store, { horizonDays: 0 }).length,
      engines: ocr.engineStatus(settings),
      aiConfigured: ai.isConfigured(settings),
      embedStats: indexer.embedder.stats(),
      jobs: jobs.list().slice(0, 8)
    };
  }

  function logAsk(question, out, via) {
    const h = store.db.askHistory;
    h.push({ at: util.nowIso(), via, question: String(question || '').slice(0, 500), answer: String(out.answer || '').slice(0, 4000), grounded: out.grounded !== false, sources: (out.sources || []).map((x) => ({ id: x.id, name: x.name })) });
    if (h.length > 300) h.splice(0, h.length - 300);
    store.scheduleSave();
  }

  function applyDocPatch(doc, patch) {
    const out = {};
    if (patch.correspondent !== undefined) {
      if (patch.correspondent === null || patch.correspondent === '') out.correspondent = null;
      else {
        const entry = store.ensureCorrespondent(patch.correspondent);
        out.correspondent = entry ? entry.name : null;
      }
    }
    if (patch.docType !== undefined) {
      if (patch.docType === null || patch.docType === '') out.docType = null;
      else {
        const entry = store.ensureDocType(patch.docType);
        out.docType = entry ? entry.name : null;
      }
    }
    if (patch.tags !== undefined) {
      const list = Array.isArray(patch.tags) ? patch.tags : String(patch.tags || '').split(',');
      const names = [];
      for (const raw of list) {
        const entry = store.ensureTag(String(raw).trim());
        if (entry) names.push(entry.name);
      }
      out.tags = Array.from(new Set(names));
    }
    if (patch.docDate !== undefined) out.docDate = patch.docDate ? util.parseDateLoose(patch.docDate) : null;
    if (patch.expiryDate !== undefined) out.expiryDate = patch.expiryDate ? util.parseDateLoose(patch.expiryDate) : null;
    if (patch.amount !== undefined) out.amount = patch.amount === null || patch.amount === '' ? null : util.parseAmount(patch.amount);
    if (patch.summary !== undefined) out.summary = String(patch.summary || '');
    if (patch.notes !== undefined) out.notes = String(patch.notes || '');
    if (patch.custom !== undefined && patch.custom && typeof patch.custom === 'object') {
      out.custom = Object.assign({}, doc.custom || {}, patch.custom);
    }
    return out;
  }

  function shortVal(v) {
    if (v === null || v === undefined || v === '') return '(empty)';
    const t = Array.isArray(v) ? v.join(', ') : String(v);
    return t.length > 60 ? t.slice(0, 57) + '...' : t;
  }

  const routes = [];
  function route(method, pattern, handler) {
    routes.push({ method, pattern, handler });
  }

  // ---------- health and bootstrap ----------
  route('GET', /^\/api\/health$/, async (req, res) => sendJson(res, 200, { ok: true, version: opts.version || '1.0.0', uptime: process.uptime() }));
  route('GET', /^\/api\/bootstrap$/, async (req, res) => sendJson(res, 200, bootstrap()));
  route('GET', /^\/api\/stats$/, async (req, res) => sendJson(res, 200, store.stats()));
  route('GET', /^\/api\/engines$/, async (req, res) => sendJson(res, 200, { engines: ocr.engineStatus(store.db.settings) }));
  route('GET', /^\/api\/jobs$/, async (req, res) => sendJson(res, 200, { jobs: jobs.list() }));

  route('GET', /^\/api\/events$/, async (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    });
    res.write('event: hello\ndata: {}\n\n');
    sseClients.add(res);
    const keepAlive = setInterval(() => {
      try { res.write(': ping\n\n'); } catch (e) { /* ignore */ }
    }, 25000);
    if (keepAlive.unref) keepAlive.unref();
    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  });

  // ---------- documents ----------
  async function runDocsQuery(q, extra) {
    const ex = extra || {};
    let filters = [];
    let sorts = [];
    try {
      if (q.get('filters')) filters = JSON.parse(q.get('filters'));
    } catch (e) { filters = []; }
    try {
      if (q.get('sorts')) sorts = JSON.parse(q.get('sorts'));
    } catch (e) { sorts = []; }
    let view = null;
    if (q.get('view')) view = store.db.views.find((v) => v.id === q.get('view')) || null;
    if (view) {
      if (!filters.length) filters = view.filters || [];
      if (!sorts.length) sorts = view.sorts || [];
    }
    const mode = q.get('mode') || 'keyword';
    let rankedIds = null;
    let snippets = null;
    let note = null;
    if (q.get('q') && mode !== 'keyword') {
      if (!indexer.embedder.enabled()) {
        note = 'Semantic search is off. Turn on embeddings in Settings. Showing keyword results.';
      } else {
        try {
          if (mode === 'semantic') {
            const hits = await indexer.embedder.searchDocs(q.get('q'), 100);
            rankedIds = hits.map((h) => [h.id, h.score]);
            snippets = new Map(hits.map((h) => [h.id, h.text]));
          } else {
            const h = await indexer.embedder.hybrid(q.get('q'), 100);
            rankedIds = h.ranked;
            snippets = h.snippets;
          }
        } catch (err) {
          note = err.message + ' Showing keyword results.';
        }
      }
    }
    const result = store.query(Object.assign({
      rankedIds,
      snippets,
      q: q.get('q') || '',
      filters,
      sorts,
      groupBy: q.get('groupBy') || (view && view.groupBy) || null,
      rootId: q.get('rootId') || null,
      limit: q.get('limit') || 200,
      offset: q.get('offset') || 0,
      includeTrashed: q.get('trashed') === '1'
    }, ex));
    if (note && !Array.isArray(result)) result.note = note;
    return result;
  }

  route('GET', /^\/api\/docs$/, async (req, res) => {
    sendJson(res, 200, await runDocsQuery(req.query));
  });

  route('POST', /^\/api\/ask$/, async (req, res) => {
    const body = await readBody(req);
    try {
      const out = await indexer.embedder.ask(body.question, { maxChunks: body.maxChunks });
      logAsk(body.question, out, 'app');
      sendJson(res, 200, out);
    } catch (err) {
      sendJson(res, 422, { error: err.message });
    }
  });

  route('GET', /^\/api\/embed\/stats$/, async (req, res) => sendJson(res, 200, indexer.embedder.stats()));

  route('GET', /^\/api\/docs\/([\w-]+)$/, async (req, res, m) => {
    const doc = store.getDoc(m[1]);
    if (!doc) return sendError(res, Object.assign(new Error('Document not found'), { status: 404 }));
    const text = store.readText(doc.id);
    sendJson(res, 200, Object.assign({}, doc, { text, textAvailable: !!text }));
  });

  route('PATCH', /^\/api\/docs\/([\w-]+)$/, async (req, res, m) => {
    const doc = store.getDoc(m[1]);
    if (!doc) return sendError(res, Object.assign(new Error('Document not found'), { status: 404 }));
    const body = await readBody(req);
    const patch = applyDocPatch(doc, body);
    const changedKeys = Object.keys(patch).filter((k) => JSON.stringify(patch[k]) !== JSON.stringify(doc[k]));
    const diff = changedKeys.map((k) => k === 'custom' ? 'custom fields' : k + ': ' + shortVal(doc[k]) + ' \u2192 ' + shortVal(patch[k])).join('; ');
    const updated = store.updateDoc(doc.id, patch);
    store.reindexDoc(doc.id);
    if (diff) {
      store.log(doc.id, 'edit', diff);
      indexer.bus.emit('doc.updated', store.getDoc(doc.id));
    }
    sendJson(res, 200, updated);
  });

  route('POST', /^\/api\/docs\/bulk$/, async (req, res) => {
    const body = await readBody(req);
    const ids = Array.isArray(body.ids) ? body.ids : [];
    if (!ids.length) return sendError(res, Object.assign(new Error('No documents selected'), { status: 400 }));
    let changed = 0;
    const addTags = Array.isArray(body.addTags) ? body.addTags : [];
    const removeTags = Array.isArray(body.removeTags) ? body.removeTags : [];
    for (const id of ids) {
      const doc = store.getDoc(id);
      if (!doc) continue;
      const patch = applyDocPatch(doc, body.patch || {});
      if (addTags.length || removeTags.length) {
        const set = new Set(doc.tags || []);
        for (const t of addTags) {
          const entry = store.ensureTag(t);
          if (entry) set.add(entry.name);
        }
        for (const t of removeTags) set.delete(String(t));
        patch.tags = Array.from(set);
      }
      store.updateDoc(id, patch);
      store.reindexDoc(id);
      changed++;
    }
    sendJson(res, 200, { changed, total: ids.length });
  });

  route('POST', /^\/api\/docs\/([\w-]+)\/ocr$/, async (req, res, m) => {
    const result = await indexer.runOcr(m[1]);
    sendJson(res, result.ok ? 200 : 422, result);
  });

  route('POST', /^\/api\/docs\/([\w-]+)\/summarize$/, async (req, res, m) => {
    const result = await indexer.runSummary(m[1]);
    sendJson(res, result.ok ? 200 : 422, result);
  });

  route('POST', /^\/api\/docs\/([\w-]+)\/enrich$/, async (req, res, m) => {
    const result = await indexer.runEnrich(m[1]);
    sendJson(res, result.ok ? 200 : 422, result);
  });

  route('POST', /^\/api\/docs\/([\w-]+)\/rename$/, async (req, res, m) => {
    const doc = store.getDoc(m[1]);
    if (!doc) return sendError(res, Object.assign(new Error('Document not found'), { status: 404 }));
    const body = await readBody(req);
    const before = doc.name;
    const updated = await files.rename(store, doc, body.name);
    store.reindexDoc(updated.id);
    store.log(updated.id, 'rename', before + ' \u2192 ' + updated.name);
    sendJson(res, 200, updated);
  });

  route('POST', /^\/api\/docs\/([\w-]+)\/move$/, async (req, res, m) => {
    const doc = store.getDoc(m[1]);
    if (!doc) return sendError(res, Object.assign(new Error('Document not found'), { status: 404 }));
    const body = await readBody(req);
    const updated = await files.moveToRoot(store, doc, body.rootId);
    store.reindexDoc(updated.id);
    store.log(updated.id, 'move', 'Moved to ' + updated.relPath);
    sendJson(res, 200, updated);
  });

  route('POST', /^\/api\/docs\/([\w-]+)\/trash$/, async (req, res, m) => {
    const doc = store.getDoc(m[1]);
    if (!doc) return sendError(res, Object.assign(new Error('Document not found'), { status: 404 }));
    const updated = await files.trash(store, doc);
    store.log(updated.id, 'trash', 'Moved to the PaperGrid trash');
    sendJson(res, 200, updated);
  });

  route('POST', /^\/api\/docs\/([\w-]+)\/restore$/, async (req, res, m) => {
    const doc = store.getDoc(m[1]);
    if (!doc) return sendError(res, Object.assign(new Error('Document not found'), { status: 404 }));
    const updated = await files.restore(store, doc);
    store.reindexDoc(updated.id);
    store.log(updated.id, 'restore', 'Restored from the trash');
    sendJson(res, 200, updated);
  });

  route('POST', /^\/api\/docs\/([\w-]+)\/reveal$/, async (req, res, m) => {
    const doc = store.getDoc(m[1]);
    if (!doc) return sendError(res, Object.assign(new Error('Document not found'), { status: 404 }));
    files.reveal(doc);
    sendJson(res, 200, { ok: true });
  });

  route('GET', /^\/api\/docs\/([\w-]+)\/text$/, async (req, res, m) => {
    const doc = store.getDoc(m[1]);
    if (!doc) return sendError(res, Object.assign(new Error('Document not found'), { status: 404 }));
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(store.readText(doc.id));
  });

  route('GET', /^\/api\/docs\/([\w-]+)\/raw$/, async (req, res, m) => {
    const doc = store.getDoc(m[1]);
    if (!doc) return sendError(res, Object.assign(new Error('Document not found'), { status: 404 }));
    if (!fs.existsSync(doc.path)) return sendError(res, Object.assign(new Error('The file is not on disk'), { status: 404 }));
    const stat = fs.statSync(doc.path);
    const download = req.query.get('download') === '1';
    const headers = {
      'Content-Type': contentTypeFor(doc.path),
      'Cache-Control': 'no-store',
      'Accept-Ranges': 'bytes'
    };
    if (download) headers['Content-Disposition'] = 'attachment; filename="' + encodeURIComponent(doc.name) + '"';
    const range = req.headers.range;
    if (range && /^bytes=\d*-\d*$/.test(range)) {
      const [startRaw, endRaw] = range.replace('bytes=', '').split('-');
      let start = startRaw ? parseInt(startRaw, 10) : 0;
      let end = endRaw ? parseInt(endRaw, 10) : stat.size - 1;
      if (Number.isNaN(start)) start = 0;
      if (Number.isNaN(end) || end >= stat.size) end = stat.size - 1;
      if (start > end) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + stat.size });
        return res.end();
      }
      headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + stat.size;
      headers['Content-Length'] = end - start + 1;
      res.writeHead(206, headers);
      return fs.createReadStream(doc.path, { start, end }).pipe(res);
    }
    headers['Content-Length'] = stat.size;
    res.writeHead(200, headers);
    fs.createReadStream(doc.path).pipe(res);
  });

  // ---------- scanning ----------
  route('POST', /^\/api\/scan$/, async (req, res) => {
    const body = await readBody(req);
    const running = jobs.running('scan');
    if (running) return sendJson(res, 202, { jobId: running.id, alreadyRunning: true });
    const scanPromise = indexer.scan(body.rootId || null, { ocr: !!body.ocr, ai: !!body.ai });
    const started = jobs.running('scan');
    scanPromise.catch(() => null);
    sendJson(res, 202, { jobId: started ? started.id : null, started: true });
  });

  route('POST', /^\/api\/batch\/(ocr|summary|enrich|embed)$/, async (req, res, m) => {
    const body = await readBody(req);
    const kind = m[1] === 'summary' ? 'summary' : m[1];
    const running = jobs.running(kind);
    if (running) return sendJson(res, 202, { jobId: running.id, alreadyRunning: true });
    indexer.batch(kind, { limit: body.limit }).catch(() => null);
    const started = jobs.running(kind);
    sendJson(res, 202, { jobId: started ? started.id : null, started: true });
  });

  // ---------- roots ----------
  route('GET', /^\/api\/roots$/, async (req, res) => sendJson(res, 200, { roots: store.db.roots }));
  route('POST', /^\/api\/roots$/, async (req, res) => {
    const body = await readBody(req);
    const root = store.addRoot(body.path, body.label);
    if (watcher) watcher.refresh();
    sendJson(res, 201, root);
  });
  route('DELETE', /^\/api\/roots\/([\w-]+)$/, async (req, res, m) => {
    const ok = store.removeRoot(m[1], { removeDocuments: req.query.get('keep') !== '1' });
    if (watcher) watcher.refresh();
    sendJson(res, ok ? 200 : 404, { ok });
  });
  route('POST', /^\/api\/pick-folder$/, async (req, res) => {
    if (process.platform !== 'win32') return sendJson(res, 200, { path: null, unsupported: true });
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
      '$f = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$f.Description = "Choose a folder to index in PaperGrid"',
      '$f.ShowNewFolderButton = $true',
      'if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $f.SelectedPath }'
    ].join('; ');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], { windowsHide: false });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.on('close', () => sendJson(res, 200, { path: out.trim() || null }));
    child.on('error', () => sendJson(res, 200, { path: null, unsupported: true }));
  });

  // ---------- registries ----------
  route('GET', /^\/api\/registries$/, async (req, res) => sendJson(res, 200, {
    tags: store.db.tags, correspondents: store.db.correspondents, docTypes: store.db.docTypes
  }));
  route('POST', /^\/api\/registries\/(tags|correspondents|docTypes)$/, async (req, res, m) => {
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    if (!name) return sendError(res, Object.assign(new Error('A name is required'), { status: 400 }));
    let entry;
    if (m[1] === 'tags') entry = store.ensureTag(name, body.color);
    else if (m[1] === 'correspondents') entry = store.ensureCorrespondent(name);
    else entry = store.ensureDocType(name);
    sendJson(res, 201, entry);
  });
  route('PATCH', /^\/api\/registries\/(tags|correspondents|docTypes)\/([\w-]+)$/, async (req, res, m) => {
    const body = await readBody(req);
    const entry = store.renameRegistryEntry(m[1], m[2], body.name);
    if (entry && m[1] === 'tags' && body.color) entry.color = body.color;
    sendJson(res, entry ? 200 : 404, entry || { error: 'Not found' });
  });
  route('DELETE', /^\/api\/registries\/(tags|correspondents|docTypes)\/([\w-]+)$/, async (req, res, m) => {
    const ok = store.deleteRegistryEntry(m[1], m[2]);
    sendJson(res, ok ? 200 : 404, { ok });
  });

  // ---------- fields ----------
  route('POST', /^\/api\/fields$/, async (req, res) => {
    const body = await readBody(req);
    const field = store.addField(body);
    sendJson(res, 201, field);
  });
  route('PATCH', /^\/api\/fields\/([\w-]+)$/, async (req, res, m) => {
    const body = await readBody(req);
    const field = store.updateField(m[1], body);
    sendJson(res, field ? 200 : 404, field || { error: 'Not found' });
  });
  route('DELETE', /^\/api\/fields\/([\w-]+)$/, async (req, res, m) => {
    const ok = store.deleteField(m[1]);
    sendJson(res, ok ? 200 : 409, { ok });
  });

  // ---------- views ----------
  route('POST', /^\/api\/views$/, async (req, res) => {
    const body = await readBody(req);
    sendJson(res, 201, store.addView(body));
  });
  route('PATCH', /^\/api\/views\/([\w-]+)$/, async (req, res, m) => {
    const body = await readBody(req);
    const view = store.updateView(m[1], body);
    sendJson(res, view ? 200 : 404, view || { error: 'Not found' });
  });
  route('DELETE', /^\/api\/views\/([\w-]+)$/, async (req, res, m) => {
    const ok = store.deleteView(m[1]);
    sendJson(res, ok ? 200 : 404, { ok });
  });

  // ---------- settings ----------
  route('PATCH', /^\/api\/settings$/, async (req, res) => {
    const body = await readBody(req);
    const s = store.db.settings;
    const allowed = ['port', 'host', 'watch', 'scanOnStart', 'ocrEngine', 'ocrMaxPages', 'ocrLang',
      'tesseractPath', 'ocrCliTemplate', 'ocrApiUrl', 'ocrApiKey', 'maxTextBytes', 'theme', 'autoOcr'];
    for (const key of allowed) {
      if (body[key] !== undefined) s[key] = body[key];
    }
    if (['ember', 'paper', 'slate'].includes(body.skin)) s.skin = body.skin;
    if (body.ai && typeof body.ai === 'object') {
      for (const key of ['enabled', 'baseUrl', 'apiKey', 'model', 'maxChars', 'autoEnrich', 'autoSummary']) {
        if (body.ai[key] !== undefined) s.ai[key] = body.ai[key];
      }
    }
    if (body.vlm && typeof body.vlm === 'object') {
      for (const key of ['enabled', 'baseUrl', 'apiKey', 'model', 'prompt', 'maxTokens']) {
        if (body.vlm[key] !== undefined) s.vlm[key] = body.vlm[key];
      }
    }
    if (body.embed && typeof body.embed === 'object') {
      for (const key of ['enabled', 'baseUrl', 'apiKey', 'model', 'dimensions']) {
        if (body.embed[key] !== undefined) s.embed[key] = body.embed[key];
      }
    }
    const nested = {
      autoArrange: ['enabled', 'applyRules', 'suggest', 'rename', 'move'],
      naming: ['template', 'folderTemplate', 'useAI'],
      versioning: ['enabled', 'maxVersions', 'maxFileMB'],
      reminders: ['enabled', 'leadDays', 'desktop'],
      backup: ['dir', 'auto', 'everyHours', 'keep', 'includeText', 'includeSecrets'],
      drive: ['clientId', 'folderName', 'auto']
    };
    for (const [group, keys] of Object.entries(nested)) {
      if (body[group] && typeof body[group] === 'object') {
        for (const key of keys) if (body[group][key] !== undefined) s[group][key] = body[group][key];
      }
    }
    if (body.drive && body.drive.clientSecret) s.drive.clientSecret = body.drive.clientSecret;
    if (body.drive && body.drive.disconnect) { s.drive.refreshToken = ''; s.drive.folderId = ''; }
    store.scheduleSave();
    if (watcher) watcher.refresh();
    sendJson(res, 200, settingsView());
  });
  route('POST', /^\/api\/settings\/test-ai$/, async (req, res) => {
    try {
      const result = await ai.testConnection(store.db.settings);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 422, { ok: false, error: err.message });
    }
  });

  route('POST', /^\/api\/settings\/test-vlm$/, async (req, res) => {
    try {
      sendJson(res, 200, await vlm.testConnection(store.db.settings));
    } catch (err) {
      sendJson(res, 422, { ok: false, error: err.message });
    }
  });
  route('POST', /^\/api\/settings\/test-embed$/, async (req, res) => {
    try {
      const [v] = await embedLib.embedTexts(store.db.settings, ['test \u0627\u062e\u062a\u0628\u0627\u0631']);
      sendJson(res, 200, { ok: true, dimensions: v.length, model: store.db.settings.embed.model });
    } catch (err) {
      sendJson(res, 422, { ok: false, error: err.message });
    }
  });

  route('POST', /^\/api\/shutdown$/, async (req, res) => {
    sendJson(res, 200, { ok: true });
    setTimeout(() => {
      try { store.saveNow(); } catch (e) { /* ignore */ }
      process.exit(0);
    }, 150);
  });

  library.register({ route, sendJson, sendError, readBody, store, jobs, indexer, watcher, util, files, broadcast });
  routes12.register({ route, sendJson, sendError, readBody, store, jobs, indexer, watcher, broadcast, runDocsQuery, logAsk, opts, util, applyDocPatch, reminders, automation, routes });

  require('./routes15').register({ route, sendJson, readBody, store, jobs, files, broadcast });
  require('./agent').register({ route, sendJson, readBody, store, jobs, indexer, watcher, automation, files, opts, getPort: () => (opts.getPort ? opts.getPort() : null) });

  // ---------- static files ----------
  const STATIC = {
    '/': 'index.html',
    '/index.html': 'index.html',
    '/app.js': 'app.js',
    '/v12.js': 'v12.js',
    '/v15.js': 'v15.js',
    '/v16.js': 'v16.js',
    '/styles.css': 'styles.css',
    '/ui16.css': 'ui16.css',
    '/favicon.svg': 'favicon.svg'
  };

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

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch (err) {
      return sendError(res, Object.assign(new Error('Bad request'), { status: 400 }));
    }
    req.query = url.searchParams;
    const pathname = url.pathname;
    res.on('finish', () => {
      if (opts.log) opts.log(req.method + ' ' + pathname + ' ' + res.statusCode + ' ' + (Date.now() - started) + 'ms');
    });
    try {
      const local = automation.isLocalRequest(req);
      if (!local && !(pathname.startsWith('/api/v1/') || pathname === '/api/health')) {
        return sendError(res, Object.assign(new Error('Only the token-protected /api/v1 API is available from other machines'), { status: 403 }));
      }
      if (pathname.startsWith('/api/v1/')) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-API-Key');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
      }
      if (pathname.startsWith('/api/')) {
        for (const r of routes) {
          if (r.method !== req.method) continue;
          const match = pathname.match(r.pattern);
          if (!match) continue;
          await r.handler(req, res, match);
          return;
        }
        return sendError(res, Object.assign(new Error('Unknown endpoint ' + pathname), { status: 404 }));
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendError(res, Object.assign(new Error('Method not allowed'), { status: 405 }));
      }
      const name = STATIC[pathname];
      if (name) return serveStatic(res, name);
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    } catch (err) {
      sendError(res, err);
    }
  });

  server.on('close', () => {
    for (const client of sseClients) {
      try { client.end(); } catch (e) { /* ignore */ }
    }
    sseClients.clear();
  });

  return server;
}

module.exports = { createApp, sendJson, sendError };
