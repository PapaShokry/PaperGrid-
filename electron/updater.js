'use strict';
// Updates from GitHub releases.
//  - Installed app (NSIS): electron-updater downloads the new installer in the background
//    and installs it when you restart (or on quit).
//  - Portable build or a dev run: cannot replace itself, so we only tell you a newer
//    release exists and open its download page.
const { dialog, shell, app, Notification } = require('electron');
const { isNewer } = require('./versions');

const OWNER = 'PapaShokry';
const REPO = 'PaperGrid-';
const RELEASES = 'https://github.com/' + OWNER + '/' + REPO + '/releases/latest';

function createUpdater({ getWindow, beforeInstall, onState, windowOpen }) {
  const inappOpen = () => { try { return !!(windowOpen && windowOpen()); } catch (e) { return false; } };
  let au = null;
  let manual = false;
  let state = { status: 'idle', version: null };
  const portable = !!process.env.PORTABLE_EXECUTABLE_DIR;
  const canAuto = app.isPackaged && !portable && process.platform === 'win32';

  function set(s) { state = Object.assign({}, state, s); if (onState) onState(state); }
  function parentOpts() { const w = getWindow(); return w && !w.isDestroyed() && w.isVisible() ? w : undefined; }
  function note(title, body) { try { if (Notification.isSupported()) new Notification({ title, body }).show(); } catch (e) { /* ignore */ } }

  if (canAuto) {
    try {
      ({ autoUpdater: au } = require('electron-updater'));
      au.autoDownload = true;
      au.autoInstallOnAppQuit = true;
      au.logger = null;
      au.on('checking-for-update', () => set({ status: 'checking' }));
      au.on('update-available', (info) => {
        set({ status: 'downloading', version: info.version });
        note('PaperGrid update', 'Downloading version ' + info.version + ' in the background.');
      });
      au.on('download-progress', (pr) => set({ status: 'downloading', percent: Math.round(pr.percent || 0) }));
      au.on('update-not-available', () => {
        set({ status: 'current' });
        if (manual === true) { manual = false; dialog.showMessageBox(parentOpts(), { type: 'info', title: 'PaperGrid', message: 'You are on the latest version (' + app.getVersion() + ').' }); }
      });
      au.on('update-downloaded', (info) => {
        set({ status: 'ready', version: info.version });
        if (inappOpen()) return;
        dialog.showMessageBox(parentOpts(), {
          type: 'question', title: 'PaperGrid update',
          message: 'PaperGrid ' + info.version + ' is ready to install.',
          detail: 'Restart now to finish the update, or it installs the next time you quit PaperGrid. Your data stays as it is.',
          buttons: ['Restart now', 'Later'], defaultId: 0, cancelId: 1
        }).then((r) => { if (r.response === 0) install(); });
      });
      au.on('error', (err) => {
        set({ status: 'error', error: String((err && err.message) || err) });
        if (manual === true) { manual = false; dialog.showErrorBox('PaperGrid update', 'Could not check for updates.\n' + String((err && err.message) || err)); }
      });
    } catch (e) { au = null; }
  }

  function install() {
    try { if (beforeInstall) beforeInstall(); } catch (e) { /* ignore */ }
    au.quitAndInstall(false, true);
  }

  async function checkRelease(userInitiated) {
    try {
      const res = await fetch('https://api.github.com/repos/' + OWNER + '/' + REPO + '/releases/latest', {
        headers: { 'User-Agent': 'PaperGrid', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(15000)
      });
      if (!res.ok) throw new Error('GitHub answered ' + res.status);
      const rel = await res.json();
      const latest = String(rel.tag_name || '').replace(/^v/i, '');
      if (isNewer(latest, app.getVersion())) {
        set({ status: 'available', version: latest });
        if (userInitiated === 'inapp') return;
        const r = await dialog.showMessageBox(parentOpts(), {
          type: 'info', title: 'PaperGrid update', message: 'PaperGrid ' + latest + ' is available (you have ' + app.getVersion() + ').',
          detail: portable ? 'The portable build cannot update itself. Download the new one from GitHub.' : 'Download it from GitHub.',
          buttons: ['Open download page', 'Later'], defaultId: 0, cancelId: 1
        });
        if (r.response === 0) shell.openExternal(rel.html_url || RELEASES);
      } else {
        set({ status: 'current' });
        if (userInitiated === true) dialog.showMessageBox(parentOpts(), { type: 'info', title: 'PaperGrid', message: 'You are on the latest version (' + app.getVersion() + ').' });
      }
    } catch (err) {
      set({ status: 'error', error: String((err && err.message) || err) });
      if (userInitiated === true) dialog.showErrorBox('PaperGrid update', 'Could not check for updates.\n' + String((err && err.message) || err));
    }
  }

  function check(userInitiated) {
    if (state.status === 'ready' && au) { install(); return; }
    if (au) { manual = userInitiated === true; return au.checkForUpdates().catch(() => {}); }
    return checkRelease(userInitiated);
  }

  function publicState() {
    return Object.assign({}, state, { current: app.getVersion(), mode: au ? 'auto' : 'manual', portable });
  }
  return { check, install: () => { if (au && state.status === 'ready') install(); }, getState: () => state, publicState, mode: au ? 'auto' : 'manual', openDownload: () => shell.openExternal(RELEASES) };
}

module.exports = { createUpdater };
