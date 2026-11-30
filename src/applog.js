'use strict';
// Debug and audit log. One JSON line per step, in <data folder>/logs/papergrid.log.
// It rotates at 5 MB and keeps 3 older files, so it never grows without bound.
// It never records file contents, API keys, tokens or request bodies.
const fs = require('fs');
const path = require('path');

const MAX_BYTES = 5 * 1024 * 1024;
const KEEP = 3;
let file = null;
let size = 0;
const recent = [];

function init(dataDir) {
  try {
    const dir = path.join(dataDir, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, 'papergrid.log');
    size = fs.existsSync(file) ? fs.statSync(file).size : 0;
  } catch (e) { file = null; }
}

function rotate() {
  try {
    for (let i = KEEP; i >= 1; i--) {
      const from = i === 1 ? file : file + '.' + (i - 1);
      const to = file + '.' + i;
      if (fs.existsSync(from)) { try { fs.unlinkSync(to); } catch (e) { /* none */ } fs.renameSync(from, to); }
    }
    size = 0;
  } catch (e) { /* keep logging */ }
}

const SECRET = /(key|secret|token|password|authorization)/i;
function clean(data) {
  if (!data || typeof data !== 'object') return data;
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    if (SECRET.test(k)) out[k] = '[hidden]';
    else if (typeof v === 'string') out[k] = v.length > 300 ? v.slice(0, 300) + '...' : v;
    else out[k] = v;
  }
  return out;
}

/** level: debug, info, warn, error, audit. area: http, scan, ocr, ai, watch, settings, app, ui... */
function log(level, area, msg, data) {
  const entry = { t: new Date().toISOString(), level, area, msg: String(msg).slice(0, 400) };
  if (data) entry.data = clean(data);
  recent.push(entry);
  if (recent.length > 500) recent.shift();
  if (!file) return;
  try {
    const line = JSON.stringify(entry) + '\n';
    if (size + line.length > MAX_BYTES) rotate();
    fs.appendFileSync(file, line);
    size += line.length;
  } catch (e) { /* logging must never break the app */ }
}

/** Last entries (newest last), optionally one level only. Reads the file when memory has too few. */
function tail(n, level) {
  const want = Math.min(Number(n) || 200, 2000);
  let list = recent.slice();
  if (list.length < want && file) {
    try {
      const txt = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-want * 2);
      list = txt.map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
    } catch (e) { /* use memory */ }
  }
  if (level) list = list.filter((e) => e.level === level);
  return list.slice(-want);
}

module.exports = { init, log, tail };
