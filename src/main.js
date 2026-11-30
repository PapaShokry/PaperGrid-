#!/usr/bin/env node
'use strict';
/** Entry point: command line flags, data folder and server start-up. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Store } = require('./store');
const { Jobs, Indexer } = require('./indexer');
const { Watcher } = require('./watcher');
const { createApp } = require('./server');

let VERSION = '1.4.2';
try { VERSION = require('../package.json').version || VERSION; } catch (e) { /* packaged without package.json */ }

function parseArgs(argv) {
  const args = { open: true, selftest: false, port: null, dataDir: null, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-open') args.open = false;
    else if (a === '--selftest') args.selftest = true;
    else if (a === '--quiet') args.quiet = true;
    else if (a === '--lite-prepare') args.litePrepare = true;
    else if (a === '--lite-restore') args.liteRestore = argv[++i];
    else if (a === '--version' || a === '-v') args.version = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--port') args.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) args.port = Number(a.split('=')[1]);
    else if (a === '--data-dir') args.dataDir = argv[++i];
    else if (a.startsWith('--data-dir=')) args.dataDir = a.split('=')[1];
  }
  return args;
}

function defaultDataDir() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'PaperGrid');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'PaperGrid');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'papergrid');
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (err) { /* the URL is printed anyway */ }
}

function readServerInfo(dataDir) {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(dataDir, 'server.json'), 'utf8'));
    if (!info || !info.port) return null;
    return info;
  } catch (err) {
    return null;
  }
}

function writeServerInfo(dataDir, info) {
  try {
    fs.writeFileSync(path.join(dataDir, 'server.json'), JSON.stringify(info));
  } catch (err) { /* ignore */ }
}

async function probeExisting(info) {
  if (!info) return false;
  try {
    const res = await fetch('http://127.0.0.1:' + info.port + '/api/health', { signal: AbortSignal.timeout(1200) });
    if (!res.ok) return false;
    const body = await res.json();
    return !!body.ok;
  } catch (err) {
    return false;
  }
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve(server.address().port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

async function startServer(opts) {
  const dataDir = path.resolve(opts.dataDir || defaultDataDir());
  fs.mkdirSync(dataDir, { recursive: true });

  const previous = readServerInfo(dataDir);
  if (previous && await probeExisting(previous)) {
    const url = 'http://127.0.0.1:' + previous.port + '/';
    console.log('PaperGrid is already running at ' + url);
    if (opts.open) openBrowser(url);
    return { alreadyRunning: true, url };
  }

  const store = new Store(dataDir).load();
  const jobs = new Jobs();
  const indexer = new Indexer(store, jobs);
  const watcher = new Watcher(store, indexer, (msg) => { if (!opts.quiet) console.log(msg); });
  const log = opts.quiet ? null : (line) => console.log(line);
  let livePort = null;
  let shutdownRef = null;
  const server = createApp(store, jobs, indexer, watcher, { version: VERSION, log, getPort: () => livePort, quit: () => { if (shutdownRef) shutdownRef(0); } });

  const preferred = Number(opts.port || store.db.settings.port || 8737);
  let port = null;
  let lastError = null;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      port = await listen(server, preferred + attempt, store.db.settings.host || '127.0.0.1');
      break;
    } catch (err) {
      lastError = err;
      if (err.code !== 'EADDRINUSE') throw err;
    }
  }
  if (!port) throw lastError || new Error('Could not find a free port');

  livePort = port;
  const url = 'http://127.0.0.1:' + port + '/';
  writeServerInfo(dataDir, { pid: process.pid, port, url, startedAt: new Date().toISOString() });

  indexer.bus.on('scan.finished', () => { require('./core-bridge').sync(store, log).catch(() => null); });
  if (store.db.settings.watch) watcher.start();
  if (store.db.settings.scanOnStart && store.db.roots.length) {
    indexer.scan(null, {}).catch((err) => console.log('Startup scan failed: ' + err.message));
  }

  const banner = [
    '',
    '  PaperGrid ' + VERSION,
    '  ' + url,
    '  Data folder: ' + dataDir,
    '  Documents: ' + store.docs.size + '   Watched folders: ' + store.db.roots.length,
    '',
    '  Leave this window open while you use PaperGrid. Close it or press Ctrl+C to stop.',
    ''
  ].join('\n');
  if (!opts.quiet) console.log(banner);

  if (opts.open) openBrowser(url);

  let shuttingDown = false;
  const shutdown = (code) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try { watcher.stop(); } catch (e) { /* ignore */ }
    try { store.saveNow(); } catch (e) { /* ignore */ }
    try { fs.unlinkSync(path.join(dataDir, 'server.json')); } catch (e) { /* ignore */ }
    server.close(() => process.exit(code || 0));
    setTimeout(() => process.exit(code || 0), 1500).unref();
  };
  shutdownRef = shutdown;
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
  process.on('exit', () => {
    try { store.saveNow(); } catch (e) { /* ignore */ }
  });
  process.on('uncaughtException', (err) => {
    console.error('Unexpected error: ' + ((err && err.stack) || err));
    require('./applog').log('error', 'app', 'uncaught exception', { error: String((err && err.stack) || err).slice(0, 280) });
  });

  return { server, store, jobs, indexer, watcher, url, port, dataDir, shutdown };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log([
      'PaperGrid ' + VERSION,
      '',
      'Usage: papergrid [options]',
      '',
      '  --port <n>         Port to listen on (default 8737, falls back to the next free port)',
      '  --data-dir <path>  Where the database and extracted text live',
      '  --no-open          Do not open the browser on start',
      '  --selftest         Run the built-in self test and exit',
      '  --version          Print the version',
      '  --help             Show this help',
      ''
    ].join('\n'));
    return;
  }
  if (args.version) {
    console.log(VERSION);
    return;
  }
  if (args.litePrepare || args.liteRestore) {
    const lm = require('./lite-migrate');
    const dir = path.resolve(args.dataDir || defaultDataDir());
    try {
      const r = args.liteRestore ? await lm.restoreBackup(dir, path.resolve(args.liteRestore)) : await lm.prepare(dir);
      console.log(JSON.stringify(r));
      process.exit(0);
    } catch (err) {
      console.error(String((err && err.message) || err));
      process.exit(2);
    }
  }
  if (args.selftest) {
    const { runSelftest } = require('./selftest');
    const result = await runSelftest({ version: VERSION });
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  }
  await startServer(args);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('PaperGrid could not start: ' + (err && err.message));
    process.exit(1);
  });
}

module.exports = { startServer, defaultDataDir, parseArgs, VERSION };
