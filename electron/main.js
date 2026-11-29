'use strict';
// PaperGrid desktop shell: a real window, tray icon and installer around the same
// local server. The server still binds to 127.0.0.1 only; the window just shows it.
const { app, BrowserWindow, Menu, Tray, shell, nativeImage, dialog } = require('electron');
const fs = require('fs');
const path = require('path');

const isSelftest = process.argv.includes('--selftest');
let win = null;
let tray = null;
let running = null;
let quitting = false;

const gotLock = isSelftest ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.whenReady().then(boot).catch((err) => {
    dialog.showErrorBox('PaperGrid could not start', String((err && err.message) || err));
    app.exit(1);
  });
}

function iconPath() {
  return path.join(__dirname, '..', 'build', 'icon.png');
}

function settingsFile() {
  return path.join(app.getPath('userData'), 'window.json');
}

function loadWindowState() {
  try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch (e) { return {}; }
}

function saveWindowState() {
  if (!win || win.isDestroyed()) return;
  try {
    const prev = loadWindowState();
    const state = Object.assign({}, prev, { maximized: win.isMaximized() });
    if (!win.isMaximized() && !win.isMinimized()) state.bounds = win.getBounds();
    fs.writeFileSync(settingsFile(), JSON.stringify(state));
  } catch (e) { /* ignore */ }
}

function showWindow() {
  if (!win || win.isDestroyed()) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow() {
  const state = loadWindowState();
  const opts = Object.assign({
    width: 1360, height: 860, minWidth: 900, minHeight: 600,
    title: 'PaperGrid', backgroundColor: '#ffffff', show: false,
    icon: iconPath(), autoHideMenuBar: true
  }, state.bounds || {});
  win = new BrowserWindow(opts);
  Menu.setApplicationMenu(null);
  if (state.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());
  win.loadURL(running.url);

  // Links to other sites open in the normal browser, never inside the app window.
  const isInternal = (u) => u.startsWith(running.url.replace(/\/$/, ''));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!isInternal(url)) shell.openExternal(url);
    return { action: isInternal(url) ? 'allow' : 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!isInternal(url)) { e.preventDefault(); shell.openExternal(url); }
  });
  win.webContents.on('did-fail-load', (e, code, desc, url, isMain) => {
    if (isMain && code !== -3) setTimeout(() => { if (win && !win.isDestroyed()) win.loadURL(running.url); }, 1500);
  });
  win.webContents.on('page-title-updated', (e) => e.preventDefault());

  win.on('close', (e) => {
    saveWindowState();
    if (!quitting && tray) { e.preventDefault(); win.hide(); }
  });
  win.on('closed', () => { win = null; });
}

function buildTray() {
  const img = nativeImage.createFromPath(iconPath()).resize({ width: 16, height: 16 });
  tray = new Tray(img);
  tray.setToolTip('PaperGrid');
  const menu = () => Menu.buildFromTemplate([
    { label: 'Open PaperGrid', click: showWindow },
    { type: 'separator' },
    {
      label: 'Start with Windows', type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked, args: ['--hidden'] })
    },
    { type: 'separator' },
    { label: 'Quit PaperGrid (stops watching folders)', click: () => app.quit() }
  ]);
  tray.setContextMenu(menu());
  tray.on('click', showWindow);
  tray.on('right-click', () => tray.setContextMenu(menu()));
}

async function boot() {
  const { startServer, VERSION } = require('../src/main');
  if (isSelftest) {
    const { runSelftest } = require('../src/selftest');
    const result = await runSelftest({ version: VERSION });
    console.log(JSON.stringify(result));
    // Prove the window layer works too: create a hidden window and load a page.
    const probe = new BrowserWindow({ show: false });
    await probe.loadURL('data:text/html,<title>ok</title>');
    const title = probe.getTitle();
    console.log('electron window ok: ' + (title === 'ok'));
    app.exit(result.ok && title === 'ok' ? 0 : 1);
    return;
  }
  running = await startServer({ open: false, quiet: true });
  buildTray();
  app.on('before-quit', () => {
    quitting = true;
    saveWindowState();
    try { if (running && running.shutdown) running.shutdown(0); } catch (e) { /* ignore */ }
  });
  app.on('window-all-closed', () => { /* stay in the tray */ });
  if (!process.argv.includes('--hidden')) createWindow();
}
