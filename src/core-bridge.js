'use strict';
/**
 * Bridge to the Rust core (pgcore). The core keeps a fast, flat index of every file and serves it to AI agents over
 * stdio MCP. This module finds the binary, keeps its index in step with the app's scans, and describes how to launch it.
 * Everything here is optional: when the binary is missing the app works as before.
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const EXE = process.platform === 'win32' ? 'pgcore.exe' : 'pgcore';

/** Returns the path of the pgcore binary, or null when this build does not ship one. */
function binaryPath() {
  const candidates = [
    process.env.PAPERGRID_CORE,
    process.resourcesPath && path.join(process.resourcesPath, EXE),
    path.join(__dirname, '..', 'core', 'target', 'release', EXE)
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function indexPath(store) { return path.join(store.dataDir, 'fast-index.jsonl'); }

/** Launch settings for an MCP client that starts local programs (Claude Desktop, Cursor). No token needed. */
function stdioConfig(store) {
  const bin = binaryPath();
  if (!bin) return null;
  return { command: bin, args: ['mcp', '--index', indexPath(store)] };
}

/** Rescans every folder into the fast index. Runs in the background and never throws. */
function sync(store, log) {
  const bin = binaryPath();
  const roots = store.db.roots.map((r) => r.path).filter((p) => fs.existsSync(p));
  if (!bin || !roots.length) return Promise.resolve(null);
  const args = ['scan'];
  for (const r of roots) args.push('--root', r);
  args.push('--index', indexPath(store));
  return new Promise((resolve) => {
    execFile(bin, args, { windowsHide: true, timeout: 10 * 60 * 1000, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) { if (log) log('Fast index sync failed: ' + err.message); return resolve(null); }
      try { resolve(JSON.parse(String(stdout).trim())); } catch (e) { resolve(null); }
    });
  });
}

module.exports = { binaryPath, indexPath, stdioConfig, sync };
