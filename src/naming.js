'use strict';
/** File naming templates: variables, rendering and preview. */
const path = require('path');
const util = require('./util');
const ai = require('./ai');

// Variables a naming schema can use:
//  {date} {date:YYYY-MM} {year} {month} {day}   document date (falls back to the file's modified date)
//  {correspondent} {docType} {tags} {tag1} {amount}
//  {title}   short title written by the AI (falls back to the original name)
//  {name}    original name without extension   {ext}   extension without the dot
//  {folder}  current folder name               {seq}    running number, 001, 002 ...
const VARS = ['date', 'year', 'month', 'day', 'correspondent', 'docType', 'tags', 'tag1', 'amount', 'title', 'name', 'ext', 'folder', 'seq'];

function pad(n, w) { return String(n).padStart(w || 2, '0'); }

function fmtDate(iso, format) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const map = { YYYY: String(d.getUTCFullYear()), YY: String(d.getUTCFullYear()).slice(2), MM: pad(d.getUTCMonth() + 1), DD: pad(d.getUTCDate()) };
  return String(format || 'YYYY-MM-DD').replace(/YYYY|YY|MM|DD/g, (t) => map[t]);
}

function usesVar(template, name) {
  return new RegExp('\\{' + name + '(?::[^}]*)?\\}').test(String(template || ''));
}

function cleanPart(s) {
  return String(s || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
}

// Replace variables, then tidy separators left behind by empty values.
function render(template, vars) {
  let out = String(template || '').replace(/\{([a-zA-Z0-9]+)(?::([^}]*))?\}/g, (all, name, arg) => {
    if (!VARS.includes(name)) return '';
    if (name === 'date') return vars.dateIso ? fmtDate(vars.dateIso, arg || 'YYYY-MM-DD') : '';
    if (name === 'year') return vars.dateIso ? fmtDate(vars.dateIso, 'YYYY') : '';
    if (name === 'month') return vars.dateIso ? fmtDate(vars.dateIso, 'MM') : '';
    if (name === 'day') return vars.dateIso ? fmtDate(vars.dateIso, 'DD') : '';
    if (name === 'seq') return pad(vars.seq || 1, Number(arg) || 3);
    return cleanPart(vars[name]);
  });
  out = out.replace(/([\s._-])[\s._-]*\1/g, '$1');
  out = out.replace(/(^[\s._-]+|[\s._-]+$)/g, '').replace(/\s*\/\s*/g, '/');
  return out;
}

function varsFor(doc, extra) {
  const base = path.basename(doc.name || '', path.extname(doc.name || ''));
  const dateIso = doc.docDate || (doc.mtime ? new Date(doc.mtime).toISOString() : '');
  const folder = doc.relPath ? path.basename(path.dirname(doc.relPath)) : '';
  const e = extra || {};
  return {
    dateIso,
    correspondent: doc.correspondent || '',
    docType: doc.docType || '',
    tags: (doc.tags || []).join('-'),
    tag1: (doc.tags || [])[0] || '',
    amount: doc.amount === null || doc.amount === undefined ? '' : String(doc.amount),
    title: e.title || base,
    name: base,
    ext: (doc.ext || '').replace(/^\./, ''),
    folder: folder === '.' ? '' : folder,
    seq: e.seq || 1
  };
}

async function suggestTitle(settings, doc, text) {
  const body = String(text || doc.excerpt || '').slice(0, 3000);
  const res = await ai.chat(settings, [
    { role: 'system', content: 'You write short file names. Reply with the title only, 2 to 7 words, no quotes, no extension, no punctuation except spaces and hyphens. Use the same language as the document (Arabic or English).' },
    { role: 'user', content: 'Current name: ' + doc.name + '\n\nDocument text:\n"""\n' + body + '\n"""' }
  ], { temperature: 0.1, maxTokens: 40 });
  return cleanPart(String(res.text || '').split('\n')[0].replace(/^["'\u201c]|["'\u201d]$/g, '')).slice(0, 80);
}

// Build rename/move proposals for a set of documents. Nothing is changed on disk here.
async function preview(store, docs, opts) {
  const o = opts || {};
  const settings = store.db.settings;
  const template = o.template !== undefined ? o.template : settings.naming.template;
  const folderTemplate = o.folderTemplate !== undefined ? o.folderTemplate : settings.naming.folderTemplate;
  const useAI = (o.useAI !== undefined ? o.useAI : settings.naming.useAI) && ai.isConfigured(settings);
  if (!template && !folderTemplate) {
    const err = new Error('Add a naming schema first, for example {date}_{correspondent}_{docType}_{title}');
    err.status = 400;
    throw err;
  }
  const taken = new Map(); // dir|name (lower) -> true for names proposed in this batch
  const out = [];
  let seq = Number(o.startSeq) || 1;
  for (const doc of docs) {
    const current = Object.assign({}, doc);
    const note = [];
    let title = null;
    const needsMeta = usesVar(template + '|' + folderTemplate, 'correspondent') || usesVar(template + '|' + folderTemplate, 'docType') ||
      usesVar(template + '|' + folderTemplate, 'date') || usesVar(template + '|' + folderTemplate, 'amount');
    if (useAI && o.fillMissing !== false && needsMeta && (!current.correspondent || !current.docType || !current.docDate)) {
      try {
        const text = store.readText(doc.id) || doc.excerpt || '';
        if (text) {
          const known = { correspondents: store.db.correspondents.map((c) => c.name), docTypes: store.db.docTypes.map((c) => c.name), tags: store.db.tags.map((c) => c.name) };
          const meta = await ai.enrichDoc(doc, text, settings, known);
          if (!current.correspondent && meta.correspondent) current.correspondent = meta.correspondent;
          if (!current.docType && meta.docType) current.docType = meta.docType;
          if (!current.docDate && meta.docDate) current.docDate = meta.docDate;
          if ((current.amount === null || current.amount === undefined) && meta.amount !== undefined) current.amount = meta.amount;
          if (meta.title) title = cleanPart(meta.title);
          note.push('AI filled missing fields');
        }
      } catch (err) { note.push('AI: ' + err.message); }
    }
    if (useAI && usesVar(template, 'title') && !title) {
      try {
        const text = store.readText(doc.id) || doc.excerpt || '';
        if (text) title = await suggestTitle(settings, doc, text);
      } catch (err) { note.push('AI: ' + err.message); }
    }
    const vars = varsFor(current, { title, seq: seq++ });
    const ext = doc.ext || path.extname(doc.name);
    let newBase = template ? render(template, vars) : path.basename(doc.name, ext);
    newBase = util.safeFileName(newBase || path.basename(doc.name, ext)).slice(0, 150);
    let newName = newBase + (new RegExp(ext.replace('.', '\\.') + '$', 'i').test(newBase) ? '' : ext);
    let folderRel = null;
    if (folderTemplate) {
      folderRel = render(folderTemplate, vars).split('/').map(cleanPart).filter((p) => p && p !== '.' && p !== '..').join('/');
    }
    const curDir = path.dirname(doc.relPath || doc.name);
    const targetDir = folderRel === null ? (curDir === '.' ? '' : curDir) : folderRel;
    const dirKey = (doc.rootId || '') + '|' + targetDir.toLowerCase();
    let candidate = newName;
    let k = 2;
    const sameFile = (nm) => (path.join(targetDir, nm).toLowerCase() === (doc.relPath || doc.name).toLowerCase().replace(/\\/g, '/'));
    while (!sameFile(candidate) && (taken.has(dirKey + '|' + candidate.toLowerCase()) || existsInStore(store, doc, targetDir, candidate))) {
      candidate = newBase + ' (' + k++ + ')' + ext;
    }
    taken.set(dirKey + '|' + candidate.toLowerCase(), true);
    const changed = candidate !== doc.name || targetDir !== (curDir === '.' ? '' : curDir);
    out.push({
      id: doc.id, from: doc.name, fromFolder: curDir === '.' ? '' : curDir.replace(/\\/g, '/'),
      to: candidate, toFolder: targetDir.replace(/\\/g, '/'), changed, note: note.join('; '),
      filled: { correspondent: current.correspondent || null, docType: current.docType || null, docDate: current.docDate || null, amount: current.amount === undefined ? null : current.amount }
    });
  }
  return out;
}

function existsInStore(store, doc, dir, name) {
  const root = store.getRoot(doc.rootId);
  if (!root) return false;
  const target = path.join(root.path, dir, name);
  if (path.resolve(target) === path.resolve(doc.path)) return false;
  try { return require('fs').existsSync(target); } catch (e) { return false; }
}

module.exports = { VARS, render, varsFor, preview, usesVar, fmtDate };
