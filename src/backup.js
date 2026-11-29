'use strict';
/** Backup and restore of PaperGrid data: local files and Google Drive. */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const util = require('./util');

const FORMAT = 'papergrid-backup';

function googleBases() {
  return {
    auth: process.env.PAPERGRID_GOOGLE_AUTH || 'https://accounts.google.com/o/oauth2/v2/auth',
    token: process.env.PAPERGRID_GOOGLE_TOKEN || 'https://oauth2.googleapis.com/token',
    api: process.env.PAPERGRID_GOOGLE_API || 'https://www.googleapis.com/drive/v3',
    upload: process.env.PAPERGRID_GOOGLE_UPLOAD || 'https://www.googleapis.com/upload/drive/v3'
  };
}

function stripSecrets(settings) {
  const s = JSON.parse(JSON.stringify(settings));
  if (s.ai) s.ai.apiKey = '';
  if (s.vlm) s.vlm.apiKey = '';
  if (s.embed) s.embed.apiKey = '';
  s.ocrApiKey = '';
  if (s.drive) { s.drive.clientSecret = ''; s.drive.refreshToken = ''; }
  if (s.api) s.api.tokens = [];
  return s;
}

// A backup carries schema, settings, labels, history and (optionally) transcripts. Original files are not included.
function build(store, opts) {
  const o = opts || {};
  const db = store.db;
  const includeText = o.includeText !== false;
  const docs = Array.from(store.docs.values()).map((d) => {
    const copy = Object.assign({}, d);
    if (includeText) copy.transcript = store.readText(d.id) || '';
    copy.versions = (d.versions || []).map((v) => Object.assign({}, v, { file: null }));
    return copy;
  });
  return {
    format: FORMAT,
    version: 2,
    createdAt: util.nowIso(),
    app: 'PaperGrid',
    note: 'Original files, saved file versions and search vectors are not in this backup. Vectors are rebuilt with Build semantic index.',
    settings: o.includeSecrets ? JSON.parse(JSON.stringify(db.settings)) : stripSecrets(db.settings),
    schema: {
      fields: db.fields, views: db.views, tags: db.tags, correspondents: db.correspondents, docTypes: db.docTypes,
      rules: db.rules, charts: db.charts,
      webhooks: db.webhooks.map((h) => Object.assign({}, h, o.includeSecrets ? {} : { secret: '' }))
    },
    interactions: { askHistory: db.askHistory },
    roots: db.roots.map((r) => ({ id: r.id, label: r.label, path: r.path })),
    documents: docs
  };
}

function pack(bundle) {
  return zlib.gzipSync(Buffer.from(JSON.stringify(bundle), 'utf8'), { level: 6 });
}

function unpack(buf) {
  let raw = buf;
  if (buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b) raw = zlib.gunzipSync(buf);
  let j;
  try { j = JSON.parse(raw.toString('utf8')); } catch (e) { const err = new Error('That file is not a PaperGrid backup'); err.status = 400; throw err; }
  if (!j || j.format !== FORMAT) { const err = new Error('That file is not a PaperGrid backup'); err.status = 400; throw err; }
  return j;
}

function fileName(date) {
  const d = date || new Date();
  return 'papergrid-backup-' + d.toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.json.gz';
}

// Restore into the running store. mode 'schema' = settings and schema only; 'all' also merges document data.
function restore(store, bundle, opts) {
  const o = opts || {};
  const mode = o.mode === 'schema' ? 'schema' : 'all';
  const db = store.db;
  const report = { mode, settings: false, fields: 0, views: 0, rules: 0, charts: 0, webhooks: 0, labels: 0, documentsMatched: 0, documentsUnmatched: 0, transcripts: 0 };
  if (bundle.settings && o.settings !== false) {
    const keep = { ai: db.settings.ai.apiKey, vlm: db.settings.vlm.apiKey, embed: db.settings.embed.apiKey, ocr: db.settings.ocrApiKey, drive: db.settings.drive, tokens: db.settings.api.tokens, host: db.settings.host, port: db.settings.port };
    const merged = Object.assign({}, db.settings, bundle.settings);
    for (const k of ['ai', 'vlm', 'embed', 'autoArrange', 'naming', 'versioning', 'reminders', 'backup', 'drive', 'api']) merged[k] = Object.assign({}, db.settings[k], bundle.settings[k] || {});
    if (!merged.ai.apiKey) merged.ai.apiKey = keep.ai || '';
    if (!merged.vlm.apiKey) merged.vlm.apiKey = keep.vlm || '';
    if (!merged.embed.apiKey) merged.embed.apiKey = keep.embed || '';
    if (!merged.ocrApiKey) merged.ocrApiKey = keep.ocr || '';
    merged.drive.clientSecret = merged.drive.clientSecret || keep.drive.clientSecret;
    merged.drive.refreshToken = merged.drive.refreshToken || keep.drive.refreshToken;
    merged.api.tokens = (merged.api.tokens && merged.api.tokens.length) ? merged.api.tokens : keep.tokens;
    merged.host = keep.host; merged.port = keep.port; // never restore network exposure from a file
    db.settings = merged;
    report.settings = true;
  }
  const sch = bundle.schema || {};
  const byId = (list) => new Map((list || []).map((x) => [x.id, x]));
  if (Array.isArray(sch.fields)) {
    const cur = byId(db.fields);
    for (const f of sch.fields) if (!cur.has(f.id)) { db.fields.push(f); report.fields++; } else if (!f.builtin) Object.assign(cur.get(f.id), f);
    for (const f of db.fields) { const b = sch.fields.find((x) => x.id === f.id); if (b && f.builtin) { f.width = b.width || f.width; f.hidden = !!b.hidden; } }
  }
  for (const [key, label] of [['views', 'views'], ['rules', 'rules'], ['charts', 'charts']]) {
    if (!Array.isArray(sch[key])) continue;
    const cur = byId(db[key]);
    for (const x of sch[key]) { if (cur.has(x.id)) Object.assign(cur.get(x.id), x); else { db[key].push(x); report[label]++; } }
  }
  if (Array.isArray(sch.webhooks)) {
    const cur = byId(db.webhooks);
    for (const h of sch.webhooks) { if (cur.has(h.id)) { const secret = cur.get(h.id).secret; Object.assign(cur.get(h.id), h, { secret: h.secret || secret }); } else { db.webhooks.push(h); report.webhooks++; } }
  }
  for (const key of ['tags', 'correspondents', 'docTypes']) {
    if (!Array.isArray(sch[key])) continue;
    for (const e of sch[key]) {
      if (!db[key].some((x) => x.name.toLowerCase() === e.name.toLowerCase())) { db[key].push(e); report.labels++; }
    }
  }
  if (bundle.interactions && Array.isArray(bundle.interactions.askHistory) && !db.askHistory.length) db.askHistory = bundle.interactions.askHistory.slice(-200);
  if (mode === 'all') {
    const bySha = new Map();
    const byRel = new Map();
    for (const d of store.docs.values()) {
      if (d.sha256) bySha.set(d.sha256, d);
      const r = store.getRoot(d.rootId);
      byRel.set((r ? r.label : '') + '|' + (d.relPath || '').replace(/\\/g, '/'), d);
    }
    const rootLabel = new Map((bundle.roots || []).map((r) => [r.id, r.label]));
    for (const b of bundle.documents || []) {
      const cur = (b.sha256 && bySha.get(b.sha256)) || byRel.get((rootLabel.get(b.rootId) || '') + '|' + (b.relPath || '').replace(/\\/g, '/'));
      if (!cur) { report.documentsUnmatched++; continue; }
      report.documentsMatched++;
      const patch = {};
      for (const k of ['correspondent', 'docType', 'docDate', 'amount', 'expiryDate', 'notes', 'summary']) if (b[k] !== null && b[k] !== undefined && b[k] !== '' && (cur[k] === null || cur[k] === undefined || cur[k] === '')) patch[k] = b[k];
      if (Array.isArray(b.tags)) patch.tags = Array.from(new Set((cur.tags || []).concat(b.tags)));
      if (b.custom) patch.custom = Object.assign({}, b.custom, cur.custom || {});
      if (Array.isArray(b.reminders) && !(cur.reminders || []).length) patch.reminders = b.reminders;
      if (Array.isArray(b.history) && (cur.history || []).length < b.history.length) patch.history = b.history;
      if (Array.isArray(b.versions) && !(cur.versions || []).some((v) => v.file)) patch.versions = (cur.versions || []).length > b.versions.length ? cur.versions : b.versions;
      store.updateDoc(cur.id, patch);
      if (b.transcript && !store.readText(cur.id)) {
        store.writeText(cur.id, b.transcript);
        store.updateDoc(cur.id, { textLen: b.transcript.length, excerpt: b.transcript.replace(/\s+/g, ' ').slice(0, 600) });
        report.transcripts++;
      }
      store.reindexDoc(cur.id);
    }
  }
  store.reindexAll();
  store.saveNow();
  return report;
}

// ---------- local folder (works with "Google Drive for desktop" too) ----------
function backupToDir(store, dir, opts) {
  const o = opts || {};
  if (!dir) { const e = new Error('Choose a backup folder in Settings first'); e.status = 400; throw e; }
  fs.mkdirSync(dir, { recursive: true });
  const buf = pack(build(store, o));
  const file = path.join(dir, fileName());
  util.atomicWrite(file, buf);
  const keep = Math.max(1, Number(o.keep) || 14);
  const old = fs.readdirSync(dir).filter((f) => /^papergrid-backup-.*\.json\.gz$/.test(f)).sort();
  while (old.length > keep) { try { fs.unlinkSync(path.join(dir, old.shift())); } catch (e) { break; } }
  return { file, bytes: buf.length };
}

// ---------- Google Drive ----------
const pendingAuth = new Map(); // state -> { redirect, at }

function driveConfigured(settings) {
  const d = settings.drive || {};
  return !!(d.clientId && d.clientSecret);
}

function authUrl(settings, redirect) {
  const d = settings.drive;
  if (!driveConfigured(settings)) { const e = new Error('Add your Google OAuth client ID and secret first'); e.status = 400; throw e; }
  const state = crypto.randomBytes(16).toString('hex');
  pendingAuth.set(state, { redirect, at: Date.now() });
  const q = new URLSearchParams({ client_id: d.clientId, redirect_uri: redirect, response_type: 'code', scope: 'https://www.googleapis.com/auth/drive.file', access_type: 'offline', prompt: 'consent', state });
  return googleBases().auth + '?' + q.toString();
}

async function handleCallback(store, code, state) {
  const p = pendingAuth.get(state);
  if (!p || Date.now() - p.at > 15 * 60000) throw Object.assign(new Error('This sign-in link expired. Start the connection again from Settings.'), { status: 400 });
  pendingAuth.delete(state);
  const d = store.db.settings.drive;
  const res = await fetch(googleBases().token, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: d.clientId, client_secret: d.clientSecret, redirect_uri: p.redirect, grant_type: 'authorization_code' }).toString()
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.refresh_token) throw new Error('Google did not return a refresh token' + (j.error_description ? ': ' + j.error_description : '. Try connecting again.'));
  d.refreshToken = j.refresh_token;
  d.lastError = null;
  store.scheduleSave();
  return true;
}

async function accessToken(settings) {
  const d = settings.drive;
  if (!d.refreshToken) throw Object.assign(new Error('Google Drive is not connected yet'), { status: 400 });
  const res = await fetch(googleBases().token, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: d.clientId, client_secret: d.clientSecret, refresh_token: d.refreshToken, grant_type: 'refresh_token' }).toString()
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error('Google sign-in failed' + (j.error_description ? ': ' + j.error_description : '') + '. Reconnect Google Drive in Settings.');
  return j.access_token;
}

async function gfetch(settings, url, opts) {
  const token = await accessToken(settings);
  const res = await fetch(url, Object.assign({}, opts, { headers: Object.assign({ Authorization: 'Bearer ' + token }, (opts && opts.headers) || {}) }));
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error('Google Drive error ' + res.status + (t ? ': ' + t.slice(0, 200) : ''));
  }
  return res;
}

async function ensureFolder(store) {
  const settings = store.db.settings;
  const d = settings.drive;
  const B = googleBases();
  if (d.folderId) return d.folderId;
  const name = d.folderName || 'PaperGrid Backups';
  const q = "name='" + name.replace(/'/g, "\\'") + "' and mimeType='application/vnd.google-apps.folder' and trashed=false";
  const found = await (await gfetch(settings, B.api + '/files?q=' + encodeURIComponent(q) + '&fields=files(id,name)')).json();
  if (found.files && found.files.length) { d.folderId = found.files[0].id; store.scheduleSave(); return d.folderId; }
  const created = await (await gfetch(settings, B.api + '/files?fields=id', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder' }) })).json();
  d.folderId = created.id;
  store.scheduleSave();
  return d.folderId;
}

async function listDrive(store) {
  const B = googleBases();
  const folder = await ensureFolder(store);
  const q = "'" + folder + "' in parents and trashed=false";
  const j = await (await gfetch(store.db.settings, B.api + '/files?q=' + encodeURIComponent(q) + '&orderBy=createdTime desc&pageSize=100&fields=files(id,name,size,createdTime)')).json();
  return (j.files || []).filter((f) => /^papergrid-backup-/.test(f.name));
}

async function backupToDrive(store, opts) {
  const o = opts || {};
  const settings = store.db.settings;
  const B = googleBases();
  const folder = await ensureFolder(store);
  const buf = pack(build(store, o));
  const name = fileName();
  const boundary = 'pg' + crypto.randomBytes(8).toString('hex');
  const meta = JSON.stringify({ name, parents: [folder], mimeType: 'application/gzip' });
  const body = Buffer.concat([
    Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + meta + '\r\n--' + boundary + '\r\nContent-Type: application/gzip\r\n\r\n'),
    buf,
    Buffer.from('\r\n--' + boundary + '--')
  ]);
  const res = await gfetch(settings, B.upload + '/files?uploadType=multipart&fields=id,name,size', { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + boundary }, body });
  const file = await res.json();
  const keep = Math.max(1, Number(o.keep) || 14);
  try {
    const all = await listDrive(store);
    for (const f of all.slice(keep)) await gfetch(settings, B.api + '/files/' + f.id, { method: 'DELETE' });
  } catch (e) { /* retention is best effort */ }
  return { id: file.id, name, bytes: buf.length };
}

async function downloadFromDrive(store, fileId) {
  const res = await gfetch(store.db.settings, googleBases().api + '/files/' + encodeURIComponent(fileId) + '?alt=media');
  return Buffer.from(await res.arrayBuffer());
}

module.exports = { build, pack, unpack, restore, backupToDir, fileName, driveConfigured, authUrl, handleCallback, backupToDrive, listDrive, downloadFromDrive, googleBases };
