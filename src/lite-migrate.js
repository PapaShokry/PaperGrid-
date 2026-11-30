'use strict';
// Safe first start for PaperGrid Lite on an existing library.
// Before Lite touches the library it makes a full copy with a manifest of sizes and SHA-256
// hashes, re-reads the copy to verify it, and only then writes a marker. A restore verifies
// the backup again, keeps a copy of what it replaces, and refuses while the engine is running.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BACKUPS = 'backups';
const SKIP_TOP = new Set([BACKUPS, 'server.json', 'lite.lock', 'lite-migrated.json', 'lite-restore-trash']);

function sha256File(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(1 << 20);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      h.update(buf.subarray(0, n));
    }
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

function walk(root, rel, out, skipTop) {
  for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = rel ? rel + '/' + e.name : e.name;
    if (!rel && skipTop && skipTop.has(e.name)) continue;
    if (e.isDirectory()) walk(root, r, out, skipTop);
    else if (e.isFile()) out.push(r);
  }
}

function stamp(d) { return d.toISOString().replace(/[:.]/g, '-'); }

function backupLibrary(dataDir, opts) {
  const o = opts || {};
  const dest = path.join(dataDir, BACKUPS, 'pre-lite-' + stamp(o.now || new Date()));
  fs.mkdirSync(dest, { recursive: true });
  const files = [];
  walk(dataDir, '', files, SKIP_TOP);
  const manifest = { kind: 'papergrid-library-backup', createdAt: new Date().toISOString(), files: [] };
  for (const rel of files) {
    const src = path.join(dataDir, ...rel.split('/'));
    const dst = path.join(dest, 'library', ...rel.split('/'));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    manifest.files.push({ path: rel, size: fs.statSync(src).size, sha256: sha256File(src) });
  }
  fs.writeFileSync(path.join(dest, 'manifest.json'), JSON.stringify(manifest, null, 1));
  const v = verifyBackup(dest);
  if (!v.ok) throw new Error('The backup did not verify: ' + v.problems.join('; '));
  return { dir: dest, files: manifest.files.length };
}

function verifyBackup(dir) {
  const problems = [];
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch (e) { return { ok: false, problems: ['manifest missing'] }; }
  for (const f of manifest.files) {
    const p = path.join(dir, 'library', ...f.path.split('/'));
    try {
      if (fs.statSync(p).size !== f.size) problems.push('size ' + f.path);
      else if (sha256File(p) !== f.sha256) problems.push('hash ' + f.path);
    } catch (e) { problems.push('missing ' + f.path); }
  }
  return { ok: problems.length === 0, problems, files: manifest.files.length };
}

async function engineRunning(dataDir) {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(dataDir, 'server.json'), 'utf8'));
    if (!info || !info.port) return null;
    const res = await fetch('http://127.0.0.1:' + info.port + '/api/health', { signal: AbortSignal.timeout(1200) });
    const body = await res.json();
    return body && body.ok ? info : null;
  } catch (e) { return null; }
}

async function restoreBackup(dataDir, backupDir) {
  if (await engineRunning(dataDir)) throw new Error('PaperGrid is running on this library. Close it before restoring.');
  const v = verifyBackup(backupDir);
  if (!v.ok) throw new Error('That backup is damaged: ' + v.problems.join('; '));
  // Keep what is there now, so a restore can itself be undone.
  const trash = path.join(dataDir, 'lite-restore-trash', stamp(new Date()));
  const current = [];
  walk(dataDir, '', current, SKIP_TOP);
  for (const rel of current) {
    const dst = path.join(trash, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.renameSync(path.join(dataDir, ...rel.split('/')), dst);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8'));
  for (const f of manifest.files) {
    const dst = path.join(dataDir, ...f.path.split('/'));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(backupDir, 'library', ...f.path.split('/')), dst);
    if (sha256File(dst) !== f.sha256) throw new Error('Restore check failed for ' + f.path);
  }
  try { fs.unlinkSync(path.join(dataDir, 'lite-migrated.json')); } catch (e) { /* none */ }
  return { restored: manifest.files.length, keptCopy: trash };
}

function takeLock(dataDir) {
  const lock = path.join(dataDir, 'lite.lock');
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
      return () => { try { fs.unlinkSync(lock); } catch (e) { /* gone */ } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let age = 0;
      try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch (e2) { /* gone */ }
      if (age < 5 * 60 * 1000) throw new Error('Another PaperGrid is preparing this library. Try again in a minute.');
      try { fs.unlinkSync(lock); } catch (e3) { /* ignore */ }
    }
  }
  throw new Error('Could not lock the library');
}

/** Runs before the engine starts. Returns { status: 'running'|'fresh'|'ok'|'migrated', ... }. */
async function prepare(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const running = await engineRunning(dataDir);
  // A live engine already owns the library and its watcher: attach to it, never start a second one.
  if (running) return { status: 'running', url: 'http://127.0.0.1:' + running.port + '/' };
  const marker = path.join(dataDir, 'lite-migrated.json');
  if (fs.existsSync(marker)) return { status: 'ok' };
  if (!fs.existsSync(path.join(dataDir, 'db.json'))) {
    fs.writeFileSync(marker, JSON.stringify({ at: new Date().toISOString(), backup: null }));
    return { status: 'fresh' };
  }
  const release = takeLock(dataDir);
  try {
    if (await engineRunning(dataDir)) return { status: 'running' };
    const b = backupLibrary(dataDir);
    fs.writeFileSync(marker, JSON.stringify({ at: new Date().toISOString(), backup: b.dir, files: b.files }));
    return { status: 'migrated', backup: b.dir, files: b.files };
  } finally { release(); }
}

module.exports = { prepare, backupLibrary, verifyBackup, restoreBackup, engineRunning, sha256File };
