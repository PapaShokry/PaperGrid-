'use strict';
/** Shared state, DOM helpers, API client, formatting and toasts. */

const state = {
  boot: null,
  docs: [],
  total: 0,
  viewId: 'view_all',
  viewType: 'grid',
  q: '',
  mode: 'keyword',
  filters: [],
  sorts: [{ field: 'mtime', dir: 'desc' }],
  groupBy: null,
  hidden: new Set(),
  showEmptyCols: true,
  selected: new Set(),
  openDoc: null,
  drawerTab: 'fields',
  jobs: [],
  rootId: null,
  nav: 'all',
  loading: false
};

const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
const esc = (s) => String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Calls the PaperGrid API (JSON in, JSON out). Throws an Error with .status and .body on failure. */
async function api(path, opts) {
  const options = Object.assign({ headers: {} }, opts || {});
  if (options.body && typeof options.body !== 'string') {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(options.body);
  }
  const res = await fetch('/api' + path, options);
  let body = null;
  const text = await res.text();
  if (text) {
    try { body = JSON.parse(text); } catch (e) { body = { raw: text }; }
  }
  if (!res.ok) {
    const err = new Error((body && body.error) || ('Request failed (' + res.status + ')'));
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

/** Shows a short message at the bottom of the window. */
function toast(message, kind) {
  const el = document.createElement('div');
  el.className = 'toast ' + (kind || '');
  el.textContent = message;
  $('#toasts').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .25s'; }, 3200);
  setTimeout(() => el.remove(), 3600);
}

/** Formats a date value for display. */
function fmtDate(value) {
  if (!value) return '';
  const d = new Date(value);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' });
}

/** Formats a byte count such as "1.2 MB". */
function fmtBytes(n) {
  if (!Number.isFinite(Number(n))) return '';
  let v = Number(n);
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (i === 0 ? v : v.toFixed(v < 10 ? 1 : 0)) + ' ' + units[i];
}

/** Formats a number with thousands separators. */
function fmtNum(n) {
  if (n === null || n === undefined || n === '') return '';
  return Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 });
}

/** Finds a field definition by id. */
function fieldById(id) {
  return (state.boot.fields || []).find((f) => f.id === id) || null;
}

/** Fields that are shown as table columns. */
function visibleFields() {
  const all = (state.boot.fields || [])
    .filter((f) => !state.hidden.has(f.id))
    .sort((a, b) => (a.order || 0) - (b.order || 0));
  state.emptyHidden = 0;
  if (state.showEmptyCols || !state.docs || !state.docs.length) return all;
  const keep = all.filter((f) => {
    if (f.id === 'name' || f.id === 'ext' || f.id === 'status') return true;
    if (state.sorts.some((s) => s.field === f.id) || state.filters.some((x) => x.field === f.id) || state.groupBy === f.id) return true;
    return state.docs.some((d) => { const v = getVal(d, f.id); return Array.isArray(v) ? v.length : (v !== '' && v !== null && v !== undefined && v !== 0 && v !== false); });
  });
  state.emptyHidden = all.length - keep.length;
  return keep;
}

/** Reads a document value for a field id. */
function getVal(doc, fieldId) {
  if (fieldId === 'folder') {
    if (!doc.relPath) return '';
    const parts = String(doc.relPath).split(/[\\/]/);
    parts.pop();
    return parts.join('/');
  }
  if (Object.prototype.hasOwnProperty.call(doc, fieldId)) return doc[fieldId];
  return (doc.custom || {})[fieldId];
}

const BUILTIN_IDS = new Set(['name', 'correspondent', 'docType', 'tags', 'docDate', 'amount', 'transcript', 'summary', 'notes', 'folder', 'ext', 'size', 'mtime', 'pages', 'ocrStatus', 'aiStatus', 'expiryDate', 'versionCount']);

/** Builds the PATCH body for changing one field. */
function patchFor(fieldId, value) {
  if (BUILTIN_IDS.has(fieldId)) return { [fieldId]: value };
  return { custom: { [fieldId]: value } };
}

/** Stable color for a tag name. */
function tagColor(name) {
  const tag = (state.boot.tags || []).find((t) => t.name.toLowerCase() === String(name).toLowerCase());
  return (tag && tag.color && tag.color !== '#64748b') ? tag.color : hashColor(name);
}

const PALETTE = ['#2f6feb', '#0f8a4d', '#d97706', '#c9331f', '#7c5cd6', '#0891b2', '#db2777', '#65a30d', '#ea580c', '#4f46e5', '#0d9488', '#b45309'];
/** Stable color derived from any text. */
function hashColor(name) {
  const str = String(name || '').toLowerCase();
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length];
}
/** HTML for a small colored pill. */
function colorPill(text) {
  if (text === null || text === undefined || text === '') return '';
  const c = hashColor(text);
  return '<span class="tag" style="background:' + c + '22;color:' + c + ';font-weight:550">' + esc(text) + '</span>';
}
