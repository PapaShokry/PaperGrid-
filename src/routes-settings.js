'use strict';
/**
 * Settings routes: update settings and test the AI, vision and embedding connections.
 */
const ai = require('./ai');
const vlm = require('./vlm');
const embedLib = require('./embed');

function register(ctx) {
  const { route, sendJson, readBody, store, watcher, settingsView } = ctx;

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
  route('GET', /^\/api\/debug\/log$/, async (req, res) => {
    const u = new URL(req.url, 'http://x');
    sendJson(res, 200, { entries: require('./applog').tail(u.searchParams.get('n'), u.searchParams.get('level')) });
  });
  let clientErrors = 0;
  route('POST', /^\/api\/debug\/client-error$/, async (req, res) => {
    const b = await readBody(req);
    if (clientErrors++ < 200) require('./applog').log('error', 'ui', String(b.message || 'error').slice(0, 300), { where: String(b.where || '').slice(0, 200) });
    sendJson(res, 200, { ok: true });
  });
  route('GET', /^\/api\/debug\/diagnostics$/, async (req, res) => {
    const applog = require('./applog');
    const docs = Array.from(store.docs.values());
    const count = (f) => docs.filter(f).length;
    const ocr = {};
    for (const d of docs) { const k = (d.ocr && d.ocr.status) || 'none'; ocr[k] = (ocr[k] || 0) + 1; }
    const mem = process.memoryUsage();
    const q = ctx.indexer ? ctx.indexer.modelQueueState() : null;
    const lines = [];
    lines.push('PaperGrid diagnostics (no file contents, keys and tokens are hidden)');
    lines.push('Created: ' + new Date().toISOString());
    lines.push('Version: ' + (ctx.opts && ctx.opts.version) + '   Node: ' + process.version + '   ' + process.platform + ' ' + process.arch);
    lines.push('Uptime: ' + Math.round(process.uptime()) + ' s   Memory (RSS): ' + Math.round(mem.rss / 1048576) + ' MB   Heap: ' + Math.round(mem.heapUsed / 1048576) + ' MB');
    lines.push('Data folder: ' + store.dataDir);
    lines.push('');
    lines.push('Documents: ' + docs.length + '   present: ' + count((d) => !d.missing && !d.trashed) + '   missing: ' + count((d) => d.missing) + '   trashed: ' + count((d) => d.trashed) + '   online-only: ' + count((d) => d.cloudOnly));
    lines.push('OCR status: ' + JSON.stringify(ocr));
    lines.push('With summary: ' + count((d) => d.summary) + '   Versions stored: ' + docs.reduce((n, d) => n + (d.versions ? d.versions.length : 0), 0));
    lines.push('Duplicate paths: ' + (docs.length - new Set(docs.map((d) => d.path)).size));
    lines.push('Folders: ' + store.db.roots.map((r) => r.label + ' (' + (r.fileCount || 0) + ' files, ' + (require('fs').existsSync(r.path) ? 'found' : 'MISSING') + ', last scan ' + (r.lastScanAt || 'never') + ')').join('; '));
    lines.push('Scanning now: ' + (ctx.indexer ? ctx.indexer.scanning.size : 0) + '   Model queue: ' + JSON.stringify(q));
    lines.push('');
    lines.push('Settings: ' + JSON.stringify(require('./agent').redact(store.db.settings)));
    lines.push('');
    const section = (title, list) => { lines.push('== ' + title + ' =='); list.forEach((e) => lines.push(e.t + ' ' + e.level + ' ' + e.area + ' ' + e.msg + (e.data ? ' ' + JSON.stringify(e.data) : ''))); lines.push(''); };
    const all = applog.tail(2000);
    section('Errors and warnings (last 60)', all.filter((e) => e.level === 'error' || e.level === 'warn').slice(-60));
    section('Scans and watcher (last 40)', all.filter((e) => e.area === 'scan' || e.area === 'watch').slice(-40));
    section('Model steps (last 40)', all.filter((e) => e.area === 'ocr' || e.area === 'ai' || e.area === 'model').slice(-40));
    section('Audit: actions taken (last 60)', all.filter((e) => e.level === 'audit').slice(-60));
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(lines.join('\n'));
  });
  route('GET', /^\/api\/ai\/requests$/, async (req, res) => {
    const u = new URL(req.url, 'http://x');
    sendJson(res, 200, { requests: require('./reqlog').list(u.searchParams.get('after')) });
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
}

module.exports = { register };
