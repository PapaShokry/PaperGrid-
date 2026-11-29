'use strict';
/** File operations on disk: rename, move, trash, restore and reveal, always inside a watched folder. */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const util = require('./util');

function assertInsideRoot(store, doc) {
  const root = store.getRoot(doc.rootId);
  if (!root) {
    const err = new Error('This document is not inside a watched folder');
    err.status = 409;
    throw err;
  }
  if (!util.withinPath(root.path, doc.path)) {
    const err = new Error('The file is outside its watched folder; refusing to touch it');
    err.status = 409;
    throw err;
  }
  return root;
}

function relFrom(rootPath, filePath) {
  return path.relative(rootPath, filePath);
}

async function rename(store, doc, newName) {
  assertInsideRoot(store, doc);
  const clean = util.safeFileName(newName);
  if (!clean) {
    const err = new Error('A file name is required');
    err.status = 400;
    throw err;
  }
  const dir = path.dirname(doc.path);
  const target = path.join(dir, clean);
  if (path.resolve(target) === path.resolve(doc.path)) return doc;
  if (fs.existsSync(target)) {
    const err = new Error('A file named "' + clean + '" already exists in that folder');
    err.status = 409;
    throw err;
  }
  fs.renameSync(doc.path, target);
  const root = store.getRoot(doc.rootId);
  return store.updateDoc(doc.id, {
    path: target,
    name: clean,
    relPath: relFrom(root.path, target),
    ext: util.extOf(clean),
    kind: util.kindFor(clean),
    mime: util.mimeFor(clean)
  });
}

async function moveToRoot(store, doc, targetRootId) {
  assertInsideRoot(store, doc);
  const target = store.getRoot(targetRootId);
  if (!target) {
    const err = new Error('Unknown target folder');
    err.status = 400;
    throw err;
  }
  const dest = path.join(target.path, doc.relPath || doc.name);
  if (util.withinPath(doc.path, dest)) {
    const err = new Error('Cannot move a folder into itself');
    err.status = 400;
    throw err;
  }
  if (fs.existsSync(dest)) {
    const err = new Error('A file already exists at ' + dest);
    err.status = 409;
    throw err;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(doc.path, dest);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    fs.copyFileSync(doc.path, dest);
    fs.unlinkSync(doc.path);
  }
  return store.updateDoc(doc.id, { rootId: target.id, path: dest, relPath: relFrom(target.path, dest) });
}

function trashDir(store) {
  const dir = path.join(store.dataDir, 'trash');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function trash(store, doc) {
  const root = store.getRoot(doc.rootId);
  if (!root) {
    const err = new Error('This document is not inside a watched folder');
    err.status = 409;
    throw err;
  }
  if (!fs.existsSync(doc.path)) {
    const err = new Error('The file is already gone from disk');
    err.status = 404;
    throw err;
  }
  const target = path.join(trashDir(store), doc.id + '__' + util.safeFileName(doc.name));
  try {
    fs.renameSync(doc.path, target);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    fs.copyFileSync(doc.path, target);
    fs.unlinkSync(doc.path);
  }
  return store.updateDoc(doc.id, { trashed: true, trashPath: target, originalPath: doc.path, missing: false });
}

async function restore(store, doc) {
  if (!doc.trashed || !doc.trashPath) {
    const err = new Error('This document is not in the trash');
    err.status = 400;
    throw err;
  }
  const dest = doc.originalPath || doc.path;
  if (fs.existsSync(dest)) {
    const err = new Error('A file already exists at ' + dest);
    err.status = 409;
    throw err;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(doc.trashPath, dest);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    fs.copyFileSync(doc.trashPath, dest);
    fs.unlinkSync(doc.trashPath);
  }
  return store.updateDoc(doc.id, { trashed: false, trashPath: null, path: dest, missing: false });
}

function reveal(doc) {
  if (!fs.existsSync(doc.path)) {
    const err = new Error('The file is not on disk');
    err.status = 404;
    throw err;
  }
  if (process.platform === 'win32') {
    spawn('explorer.exe', ['/select,', doc.path], { detached: true, windowsHide: true }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', ['-R', doc.path], { detached: true }).unref();
  } else {
    spawn('xdg-open', [path.dirname(doc.path)], { detached: true, stdio: 'ignore' }).unref();
  }
  return true;
}

// Rename and/or move inside the same watched folder. relFolder is relative to the root ('' = root itself).
async function renameAndMove(store, doc, newName, relFolder) {
  const root = assertInsideRoot(store, doc);
  const clean = util.safeFileName(newName || doc.name);
  const folder = String(relFolder === undefined || relFolder === null ? path.dirname(doc.relPath || '') : relFolder).replace(/\\/g, '/');
  const dir = path.resolve(root.path, folder === '.' ? '' : folder);
  if (!util.withinPath(root.path, dir)) {
    const err = new Error('The target folder is outside the watched folder');
    err.status = 400;
    throw err;
  }
  const target = path.join(dir, clean);
  if (path.resolve(target) === path.resolve(doc.path)) return doc;
  if (fs.existsSync(target)) {
    const err = new Error('A file already exists at ' + target);
    err.status = 409;
    throw err;
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.renameSync(doc.path, target);
  return store.updateDoc(doc.id, {
    path: target, name: clean, relPath: relFrom(root.path, target),
    ext: util.extOf(clean), kind: util.kindFor(clean), mime: util.mimeFor(clean)
  });
}

module.exports = { renameAndMove, rename, moveToRoot, trash, restore, reveal, assertInsideRoot };
