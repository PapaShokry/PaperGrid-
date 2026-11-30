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
