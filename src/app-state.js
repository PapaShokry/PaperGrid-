'use strict';
/**
 * App state views: the settings payload with secrets stripped, the bootstrap
 * payload the UI loads on start, the ask-history log and document patch helpers.
 */
const util = require('./util');
const ai = require('./ai');
const ocr = require('./ocr');
const automation = require('./automation');
const reminders = require('./reminders');

function createAppState({ store, jobs, indexer, opts }) {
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


  return { settingsView, bootstrap, logAsk, applyDocPatch, shortVal };
}

module.exports = { createAppState };
