'use strict';
/**
 * Backup routes: local backups, restore and Google Drive. Also runs the scheduled backup check.
 */
const fs = require('fs');
const path = require('path');
const util = require('./util');
const backup = require('./backup');

function register(ctx) {
  const { route, sendJson, readBody, store, broadcast, nf, hooks, readRaw } = ctx;

  // ---------- backup, restore, Google Drive ----------
  const bk = () => store.db.settings.backup;
  async function runLocalBackup() {
    const r = backup.backupToDir(store, bk().dir, { includeText: bk().includeText, includeSecrets: bk().includeSecrets, keep: bk().keep });
    bk().lastBackupAt = util.nowIso(); bk().lastError = null; store.scheduleSave();
    hooks.emit('backup.done', { extra: { target: 'folder', file: r.file } });
    return r;
  }
  async function runDriveBackup() {
    const d = store.db.settings.drive;
    try {
      const r = await backup.backupToDrive(store, { includeText: bk().includeText, includeSecrets: false, keep: bk().keep });
      d.lastBackupAt = util.nowIso(); d.lastError = null; store.scheduleSave();
      hooks.emit('backup.done', { extra: { target: 'drive', name: r.name } });
      return r;
    } catch (err) { d.lastError = err.message; store.scheduleSave(); throw err; }
  }
  route('GET', /^\/api\/backup\/download$/, async (req, res) => {
    const buf = backup.pack(backup.build(store, { includeText: req.query.get('text') !== '0', includeSecrets: req.query.get('secrets') === '1' }));
    res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Disposition': 'attachment; filename="' + backup.fileName() + '"', 'Content-Length': buf.length });
    res.end(buf);
  });
  route('POST', /^\/api\/backup\/local$/, async (req, res) => {
    const r = await runLocalBackup().catch((err) => { bk().lastError = err.message; throw err; });
    sendJson(res, 200, r);
  });
  route('POST', /^\/api\/backup\/drive$/, async (req, res) => {
    try { sendJson(res, 200, await runDriveBackup()); } catch (err) { sendJson(res, err.status || 502, { error: err.message }); }
  });
  route('GET', /^\/api\/backup\/drive\/list$/, async (req, res) => {
    try { sendJson(res, 200, { files: await backup.listDrive(store) }); } catch (err) { sendJson(res, err.status || 502, { error: err.message }); }
  });
  route('POST', /^\/api\/drive\/auth-url$/, async (req, res) => {
    const port = req.socket.localPort;
    sendJson(res, 200, { url: backup.authUrl(store.db.settings, 'http://127.0.0.1:' + port + '/api/drive/callback') });
  });
  route('GET', /^\/api\/drive\/callback$/, async (req, res) => {
    const page = (title, msg) => { const html = '<!doctype html><meta charset="utf-8"><title>PaperGrid</title><body style="font-family:system-ui;max-width:520px;margin:15vh auto;padding:0 20px"><h2>' + title + '</h2><p>' + msg + '</p>'; res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html); };
    if (req.query.get('error')) return page('Google Drive was not connected', 'Google said: ' + String(req.query.get('error')).replace(/[<>&]/g, ''));
    try {
      await backup.handleCallback(store, req.query.get('code'), req.query.get('state'));
      broadcast('drive', { connected: true });
      page('Google Drive connected', 'You can close this tab and go back to PaperGrid.');
    } catch (err) { page('Google Drive was not connected', String(err.message).replace(/[<>&]/g, '')); }
  });
  async function doRestore(buf, mode) {
    const bundle = backup.unpack(buf);
    return backup.restore(store, bundle, { mode });
  }
  route('POST', /^\/api\/backup\/restore$/, async (req, res) => {
    const buf = await readRaw(req, 300 * 1024 * 1024);
    sendJson(res, 200, await doRestore(buf, req.query.get('mode')));
  });
  route('POST', /^\/api\/backup\/restore-drive$/, async (req, res) => {
    const b = await readBody(req);
    try { sendJson(res, 200, await doRestore(await backup.downloadFromDrive(store, b.fileId), b.mode)); } catch (err) { sendJson(res, err.status || 502, { error: err.message }); }
  });
  route('POST', /^\/api\/backup\/restore-local$/, async (req, res) => {
    const b = await readBody(req);
    const dir = bk().dir;
    let file = String(b.path || '');
    if (!file && dir && fs.existsSync(dir)) {
      const list = fs.readdirSync(dir).filter((f) => /^papergrid-backup-.*\.json\.gz$/.test(f)).sort();
      if (list.length) file = path.join(dir, list[list.length - 1]);
    }
    if (!file || !fs.existsSync(file)) throw nf('No backup file found. Give a path or set a backup folder.', 400);
    sendJson(res, 200, await doRestore(fs.readFileSync(file), b.mode));
  });
  route('GET', /^\/api\/backup\/local\/list$/, async (req, res) => {
    const dir = bk().dir;
    const files = dir && fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^papergrid-backup-.*\.json\.gz$/.test(f)).sort().reverse().map((f) => ({ name: f, path: path.join(dir, f), size: fs.statSync(path.join(dir, f)).size })) : [];
    sendJson(res, 200, { files });
  });

  // scheduled backups: checked every 10 minutes
  const backupTimer = setInterval(() => {
    const cfg = bk();
    const due = (iso) => !iso || Date.now() - new Date(iso).getTime() >= Math.max(1, Number(cfg.everyHours) || 24) * 3600000;
    if (cfg.auto && cfg.dir && due(cfg.lastBackupAt)) runLocalBackup().catch((e) => { cfg.lastError = e.message; });
    const d = store.db.settings.drive;
    if (d.auto && d.refreshToken && due(d.lastBackupAt)) runDriveBackup().catch(() => null);
  }, 600000);
  if (backupTimer.unref) backupTimer.unref();

}

module.exports = { register };
