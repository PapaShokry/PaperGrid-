'use strict';
// PaperGrid desktop shell. Three separate pieces so memory is split sensibly:
//   1. this small main process (tray, updates, window management),
//   2. the engine in its own process (indexing, search, watchers), always light and
//      kept running in the tray so watched folders stay indexed,
//   3. the window (renderer), created on demand and fully released when you close it.
// A splash screen shows immediately while the engine starts.
const { app, BrowserWindow, Menu, Tray, shell, nativeImage, dialog, utilityProcess, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');

const isSelftest = process.argv.includes('--selftest');

function settingsFile() { return path.join(app.getPath('userData'), 'window.json'); }
function loadState() { try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch (e) { return {}; } }
function patchState(p) {
  try { fs.writeFileSync(settingsFile(), JSON.stringify(Object.assign({}, loadState(), p))); } catch (e) { /* ignore */ }
}

// Low memory mode (default on): no GPU process and a smaller JS heap in the window.
// Costs a little smoothness on big animations; the grid and charts are unaffected.
const lowMemory = loadState().lowMemory !== false;
if (lowMemory && !isSelftest) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('js-flags', '--max-old-space-size=512');
}

let win = null;
let splash = null;
let tray = null;
let engine = null;
let engineInfo = null;
let enginePromise = null;
let quitting = false;
let updater = null;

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

function iconPath() { return path.join(__dirname, '..', 'build', 'icon.png'); }

// ---------- splash ----------
function showSplash() {
  splash = new BrowserWindow({
    width: 420, height: 270, frame: false, resizable: false, movable: true, transparent: true,
    skipTaskbar: false, alwaysOnTop: false, show: false, icon: iconPath(), title: 'PaperGrid',
    webPreferences: { backgroundThrottling: false }
  });
  splash.once('ready-to-show', () => { if (splash && !splash.isDestroyed()) { splash.show(); splash.webContents.executeJavaScript('setVersion(' + JSON.stringify('v' + app.getVersion()) + ')').catch(() => {}); } });
  splash.loadFile(path.join(__dirname, 'splash.html'));
  splash.on('closed', () => { splash = null; });
}
function splashStatus(text) {
  if (splash && !splash.isDestroyed()) splash.webContents.executeJavaScript('setStatus(' + JSON.stringify(text) + ')').catch(() => {});
}
function closeSplash() { if (splash && !splash.isDestroyed()) splash.close(); splash = null; }

// ---------- engine process ----------
function startEngine() {
  if (enginePromise) return enginePromise;
  enginePromise = new Promise((resolve, reject) => {
    engine = utilityProcess.fork(path.join(__dirname, '..', 'src', 'engine.js'), [], {
      serviceName: 'PaperGrid engine', stdio: 'ignore', execArgv: ['--max-old-space-size=1024']
    });
    let settled = false;
    engine.on('message', (m) => {
      if (!m) return;
      if (m.type === 'alive') engine.postMessage({ type: 'start', options: {} });
      else if (m.type === 'status') splashStatus(m.text);
      else if (m.type === 'ready') { engineInfo = m; settled = true; resolve(m); }
      else if (m.type === 'error' && !settled) { settled = true; reject(new Error(m.message)); }
    });
    engine.on('exit', (code) => {
      engine = null; enginePromise = null;
      if (!settled) { settled = true; reject(new Error('The engine stopped (exit code ' + code + ')')); return; }
      if (!quitting) {
        // The engine died while running: bring it back, then reload the window.
        engineInfo = null;
        startEngine().then(() => { if (win && !win.isDestroyed()) win.loadURL(engineInfo.url); }).catch(() => {});
      }
    });
  });
  return enginePromise;
}

function stopEngine() {
  const e = engine;
  if (!e) return;
  try { e.postMessage({ type: 'quit' }); } catch (err) { /* ignore */ }
  setTimeout(() => { try { e.kill(); } catch (err) { /* ignore */ } }, 2500).unref();
}
function killEngineNow() {
  quitting = true;
  try { if (engine) engine.postMessage({ type: 'quit' }); } catch (e) { /* ignore */ }
  const e = engine;
  setTimeout(() => { try { if (e) e.kill(); } catch (err) { /* ignore */ } }, 400);
}

// ---------- main window ----------
function showWindow() {
  if (!engineInfo) return;
  if (!win || win.isDestroyed()) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow() {
  const st = loadState();
  const opts = Object.assign({
    width: 1360, height: 860, minWidth: 900, minHeight: 600,
    title: 'PaperGrid', backgroundColor: '#ffffff', show: false,
    icon: iconPath(), autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js') }
  }, st.bounds || {});
  win = new BrowserWindow(opts);
  Menu.setApplicationMenu(null);
  if (st.maximized) win.maximize();
  win.once('ready-to-show', () => { win.show(); closeSplash(); });
  win.loadURL(engineInfo.url);

  const base = engineInfo.url.replace(/\/$/, '');
  const isInternal = (u) => u.startsWith(base);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!isInternal(url)) shell.openExternal(url);
    return { action: isInternal(url) ? 'allow' : 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!isInternal(url)) { e.preventDefault(); shell.openExternal(url); }
  });
  win.webContents.on('did-fail-load', (e, code, desc, url, isMain) => {
    if (isMain && code !== -3) setTimeout(() => { if (win && !win.isDestroyed() && engineInfo) win.loadURL(engineInfo.url); }, 1500);
  });
  win.webContents.on('page-title-updated', (e) => e.preventDefault());

  // Closing the window really closes it, which releases the window's memory. The engine
  // and tray keep running so watched folders stay indexed.
  win.on('close', () => {
    try {
      const s = { maximized: win.isMaximized() };
      if (!win.isMaximized() && !win.isMinimized()) s.bounds = win.getBounds();
      patchState(s);
    } catch (e) { /* ignore */ }
    if (!quitting && !loadState().trayHintShown) {
      patchState({ trayHintShown: true });
      try { if (tray && tray.displayBalloon) tray.displayBalloon({ title: 'PaperGrid is still running', content: 'It keeps your watched folders indexed from the tray. Right-click the icon to quit.' }); } catch (e) { /* ignore */ }
    }
  });
  win.on('closed', () => { win = null; });
}

// ---------- tray ----------
function mb(kb) { return Math.round(kb / 1024) + ' MB'; }
function memoryLines() {
  const lines = [];
  try {
    const m = app.getAppMetrics();
    let win_ = 0; let eng = 0; let shell_ = 0;
    for (const p of m) {
      const kb = (p.memory && (p.memory.privateBytes || p.memory.workingSetSize)) || 0;
      if (engine && p.pid === engine.pid) eng += kb;
      else if (p.type === 'Browser') shell_ += kb;
      else win_ += kb;
    }
    lines.push('Engine (indexing, search): ' + mb(eng));
    lines.push('Window: ' + (win && !win.isDestroyed() ? mb(win_) : 'closed, 0 MB'));
    lines.push('App shell: ' + mb(shell_));
    lines.push('Total: ' + mb(eng + win_ + shell_));
  } catch (e) { lines.push('Memory: unavailable'); }
  return lines;
}

function updateLabel() {
  const s = updater ? updater.getState() : { status: 'idle' };
  if (s.status === 'ready') return 'Restart to install update ' + s.version;
  if (s.status === 'downloading') return 'Downloading update ' + (s.version || '') + '...';
  if (s.status === 'available') return 'Update ' + s.version + ' available';
  return 'Check for updates';
}

function buildMenu() {
  const st = loadState();
  const mem = memoryLines().map((label) => ({ label, enabled: false }));
  return Menu.buildFromTemplate([
    { label: 'Open PaperGrid', click: showWindow },
    { type: 'separator' },
    ...mem,
    {
      label: 'Low memory mode (restarts PaperGrid)', type: 'checkbox', checked: st.lowMemory !== false,
      click: (item) => { patchState({ lowMemory: item.checked }); app.relaunch(); app.quit(); }
    },
    { type: 'separator' },
    { label: 'PaperGrid ' + app.getVersion(), enabled: false },
    { label: updateLabel(), click: () => updater && updater.check(true) },
    {
      label: 'Check for updates automatically', type: 'checkbox', checked: st.autoUpdate !== false,
      click: (item) => patchState({ autoUpdate: item.checked })
    },
    {
      label: 'Start with Windows', type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked, args: ['--hidden'] })
    },
    { type: 'separator' },
    { label: 'Quit PaperGrid (stops watching folders)', click: () => app.quit() }
  ]);
}

function buildTray() {
  const img = nativeImage.createFromPath(iconPath()).resize({ width: 16, height: 16 });
  tray = new Tray(img);
  tray.setToolTip('PaperGrid');
  tray.setContextMenu(buildMenu());
  tray.on('click', showWindow);
  tray.on('right-click', () => tray.setContextMenu(buildMenu()));
  tray.on('mouse-enter', () => { try { tray.setToolTip('PaperGrid - ' + memoryLines().slice(-1)[0]); } catch (e) { /* ignore */ } });
}

// ---------- boot ----------
async function boot() {
  if (isSelftest) {
    const { runSelftest } = require('../src/selftest');
    const { VERSION } = require('../src/main');
    const result = await runSelftest({ version: VERSION });
    console.log(JSON.stringify(result));
    const probe = new BrowserWindow({ show: false });
    await probe.loadURL('data:text/html,<title>ok</title>');
    const title = probe.getTitle();
    console.log('electron window ok: ' + (title === 'ok'));
    // Prove the separate engine process starts, serves and stops.
    let engineOk = false;
    try {
      const info = await startEngine();
      const r = await fetch(info.url + 'api/health', { signal: AbortSignal.timeout(5000) });
      engineOk = r.ok;
    } catch (e) { console.log('engine error: ' + e.message); }
    console.log('engine process ok: ' + engineOk);
    quitting = true;
    try { if (engine) engine.kill(); } catch (e) { /* ignore */ }
    app.exit(result.ok && title === 'ok' && engineOk ? 0 : 1);
    return;
  }

  const hidden = process.argv.includes('--hidden');
  const splashAt = Date.now();
  if (!hidden) showSplash();
  splashStatus('Starting the engine');
  try {
    await startEngine();
  } catch (err) {
    closeSplash();
    dialog.showErrorBox('PaperGrid could not start', String((err && err.message) || err));
    app.exit(1);
    return;
  }
  splashStatus('Opening your window');
  // Keep the splash up long enough to read, so it never flashes.
  const minMs = Number(process.env.PAPERGRID_SPLASH_MS || 1200);
  const left = minMs - (Date.now() - splashAt);
  if (left > 0 && !hidden) await new Promise((r) => setTimeout(r, left));
  buildTray();

  updater = createUpdater();
  ipcMain.handle('pg:pick-folder', async () => {
    const r = await dialog.showOpenDialog(win || undefined, { title: 'Choose a folder for PaperGrid to index', properties: ['openDirectory'] });
    return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
  });
  ipcMain.handle('pg:update-state', () => (updater ? updater.publicState() : null));
  ipcMain.handle('pg:update-check', async () => { if (updater) await updater.check('inapp'); return updater ? updater.publicState() : null; });
  ipcMain.handle('pg:update-install', () => { if (updater) updater.install(); });
  ipcMain.handle('pg:update-download', () => { if (updater) updater.openDownload(); });
  const st = () => loadState().autoUpdate !== false;
  setTimeout(() => { if (st()) updater.check(false); }, 30 * 1000).unref();
  setInterval(() => { if (st()) updater.check(false); }, 6 * 60 * 60 * 1000).unref();

  app.on('before-quit', (e) => {
    if (quitting) return;
    quitting = true;
    patchState({});
    if (engine) {
      e.preventDefault();
      stopEngine();
      setTimeout(() => app.exit(0), 900);
    }
  });
  app.on('window-all-closed', () => { /* stay in the tray */ });
  if (!hidden) createWindow();
}

function createUpdater() {
  const { createUpdater: make } = require('./updater');
  return make({
    getWindow: () => win,
    beforeInstall: () => { killEngineNow(); },
    windowOpen: () => win && !win.isDestroyed() && win.isVisible(),
    onState: () => {
      try { if (tray) tray.setContextMenu(buildMenu()); } catch (e) { /* ignore */ }
      try { if (win && !win.isDestroyed() && updater) win.webContents.send('pg:update-state', updater.publicState()); } catch (e) { /* ignore */ }
    }
  });
}
