'use strict';
/** Small shared helpers: ids, dates, hashing, paths, file types and safe writes. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', '$RECYCLE.BIN', 'System Volume Information',
  '.papergrid-trash', 'AppData', '.cache', '__pycache__', 'venv', '.venv'
]);

/** Returns a new unique id with the given prefix. */
function newId(prefix) {
  return (prefix || 'id') + '_' + crypto.randomBytes(9).toString('base64url');
}

/** Current time as an ISO string. */
function nowIso() {
  return new Date().toISOString();
}

/** Hashes a file with SHA-256 (streamed). */
function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (d) => h.update(d));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}

/** Writes a file safely: temp file first, then rename. */
function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

const MIME = {
  '.pdf': 'application/pdf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff',
  '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json',
  '.html': 'text/html', '.htm': 'text/html', '.xml': 'application/xml', '.log': 'text/plain',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.eml': 'message/rfc822',
  '.zip': 'application/zip',
  '.rtf': 'application/rtf',
  '.odt': 'application/vnd.oasis.opendocument.text'
};

const KIND_BY_EXT = {
  '.pdf': 'pdf',
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.gif': 'image', '.webp': 'image',
  '.bmp': 'image', '.tif': 'image', '.tiff': 'image',
  '.txt': 'text', '.md': 'text', '.csv': 'text', '.json': 'text', '.log': 'text',
  '.html': 'text', '.htm': 'text', '.xml': 'text',
  '.doc': 'doc', '.docx': 'doc', '.rtf': 'doc', '.odt': 'doc',
  '.xls': 'sheet', '.xlsx': 'sheet',
  '.ppt': 'slides', '.pptx': 'slides',
  '.eml': 'email'
};

/** Lower-case file extension without the dot. */
function extOf(p) {
  return path.extname(p || '').toLowerCase();
}

/** MIME type for a path, or empty when unknown. */
function mimeFor(p) {
  return MIME[extOf(p)] || 'application/octet-stream';
}

/** Broad kind of a file (pdf, image, doc, ...). */
function kindFor(p) {
  return KIND_BY_EXT[extOf(p)] || 'other';
}

/** True when the extension is plain text we can read directly. */
function isTextExt(p) {
  const e = extOf(p);
  return ['.txt', '.md', '.csv', '.json', '.log', '.html', '.htm', '.xml', '.rtf', '.eml'].includes(e);
}

// True when target is root itself or lives under it.
/** True when target is inside root. */
function withinPath(root, target) {
  const r = path.resolve(root);
  const t = path.resolve(target);
  if (r === t) return true;
  const withSep = r.endsWith(path.sep) ? r : r + path.sep;
  return t.startsWith(withSep);
}

/** Removes characters that are not allowed in file names. */
function safeFileName(name) {
  const base = path.basename(String(name || '')).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
  return base || 'untitled';
}

/** Formats a byte count such as "1.2 MB". */
function humanBytes(n) {
  if (!Number.isFinite(n)) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (i === 0 ? String(v) : v.toFixed(v < 10 ? 1 : 0)) + ' ' + units[i];
}

/** True for Office lock files, temp files and system files that are never real documents. */
function isNoiseFile(name) {
  return name.startsWith('~$') || name.startsWith('.~lock') || /^(desktop\.ini|thumbs\.db|\.ds_store)$/i.test(name) || /\.(tmp|crdownload|part)$/i.test(name);
}

// Async recursive file walk. Yields {path, name, ext, size, mtime} for files only.
/** Async generator that yields every file under a folder. */
async function* walkFiles(root, opts) {
  const options = opts || {};
  const maxFiles = options.maxFiles || 500000;
  let count = 0;
  const stack = [path.resolve(root)];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (options.onError) options.onError(dir, err);
      continue;
    }
    for (const ent of entries) {
      if (options.signal && options.signal.aborted) return;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        if (ent.name.startsWith('.papergrid')) continue;
        stack.push(full);
        continue;
      }
      if (!ent.isFile()) continue; // skip symlinks and specials
      if (isNoiseFile(ent.name)) continue;
      let st;
      try {
        st = await fs.promises.stat(full);
      } catch (err) {
        continue;
      }
      count++;
      if (count > maxFiles) return;
      // OneDrive "online only" files report a size but have no space allocated on disk. Reading them would download them.
      const cloud = process.platform === 'win32' && st.size > 4096 && st.blocks === 0;
      yield { path: full, name: ent.name, ext: extOf(ent.name), size: st.size, mtime: st.mtimeMs, cloud };
    }
  }
}

/** Parses many date formats into YYYY-MM-DD, or null. */
function parseDateLoose(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return isNaN(value.getTime()) ? null : value.toISOString();
  const s = String(value).trim();
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) {
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/);
  if (m) {
    const d = new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

/** Parses an amount such as "1,234.50 EGP" into a number, or null. */
function parseAmount(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const cleaned = String(value).replace(/[^0-9.,-]/g, '').replace(/,(?=\d{3}\b)/g, '');
  const n = parseFloat(cleaned.replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

/** Shortens text to n characters with an ellipsis. */
function truncate(s, n) {
  const str = String(s || '');
  return str.length > n ? str.slice(0, n - 1) + '\u2026' : str;
}

/** Promise that resolves after ms milliseconds. */
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = {
  SKIP_DIRS, isNoiseFile, newId, nowIso, sha256File, atomicWrite, mimeFor, kindFor, isTextExt,
  extOf, withinPath, safeFileName, humanBytes, walkFiles, parseDateLoose, parseAmount,
  truncate, sleep
};
