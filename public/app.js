'use strict';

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

function toast(message, kind) {
  const el = document.createElement('div');
  el.className = 'toast ' + (kind || '');
  el.textContent = message;
  $('#toasts').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .25s'; }, 3200);
  setTimeout(() => el.remove(), 3600);
}

function fmtDate(value) {
  if (!value) return '';
  const d = new Date(value);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' });
}

function fmtBytes(n) {
  if (!Number.isFinite(Number(n))) return '';
  let v = Number(n);
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (i === 0 ? v : v.toFixed(v < 10 ? 1 : 0)) + ' ' + units[i];
}

function fmtNum(n) {
  if (n === null || n === undefined || n === '') return '';
  return Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function fieldById(id) {
  return (state.boot.fields || []).find((f) => f.id === id) || null;
}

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

const BUILTIN_IDS = new Set(['name', 'correspondent', 'docType', 'tags', 'docDate', 'amount', 'transcript', 'summary', 'folder', 'ext', 'size', 'mtime', 'pages', 'ocrStatus', 'aiStatus', 'expiryDate', 'versionCount']);

function patchFor(fieldId, value) {
  if (BUILTIN_IDS.has(fieldId)) return { [fieldId]: value };
  return { custom: { [fieldId]: value } };
}

function tagColor(name) {
  const tag = (state.boot.tags || []).find((t) => t.name.toLowerCase() === String(name).toLowerCase());
  return (tag && tag.color && tag.color !== '#64748b') ? tag.color : hashColor(name);
}

const PALETTE = ['#2f6feb', '#0f8a4d', '#d97706', '#c9331f', '#7c5cd6', '#0891b2', '#db2777', '#65a30d', '#ea580c', '#4f46e5', '#0d9488', '#b45309'];
function hashColor(name) {
  const str = String(name || '').toLowerCase();
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length];
}
function colorPill(text) {
  if (text === null || text === undefined || text === '') return '';
  const c = hashColor(text);
  return '<span class="tag" style="background:' + c + '22;color:' + c + ';font-weight:550">' + esc(text) + '</span>';
}

// ---------------- boot ----------------
async function boot() {
  state.boot = await api('/bootstrap');
  state.jobs = state.boot.jobs || [];
  refreshDatalists();
  document.documentElement.dataset.theme = state.boot.settings.theme === 'dark' ? 'dark' : 'light';
  const all = (state.boot.views || []).find((v) => v.id === 'view_all');
  if (all) {
    state.viewId = all.id;
    state.sorts = all.sorts && all.sorts.length ? all.sorts : state.sorts;
    state.viewType = all.type || 'grid';
  }
  renderSidebar();
  bindChrome();
  subscribeEvents();
  await loadDocs();
}

function subscribeEvents() {
  if (location.search.includes('nostream')) return;
  try {
    const es = new EventSource('/api/events');
    es.addEventListener('job', (event) => {
      const job = JSON.parse(event.data);
      const idx = state.jobs.findIndex((j) => j.id === job.id);
      if (idx >= 0) state.jobs[idx] = job; else state.jobs.unshift(job);
      state.jobs = state.jobs.slice(0, 8);
      renderStatus();
      if (job.status !== 'running') {
        if (job.status === 'failed') toast(job.label + ' failed: ' + (job.error || 'unknown error'), 'error');
        else toast(job.label + ' finished' + (job.done ? ' (' + job.done + ' processed)' : ''));
        refreshStats();
        if (job.type === 'scan' || job.type === 'ocr' || job.type === 'summary' || job.type === 'enrich') loadDocs();
      }
    });
    es.onerror = () => { /* the browser retries on its own */ };
  } catch (err) { /* no live updates, the page still works */ }
}

async function refreshStats() {
  try {
    state.boot.stats = await api('/stats');
    renderSidebar();
    renderStatus();
  } catch (err) { /* ignore */ }
}

// ---------------- sidebar ----------------
function icon(paths) {
  return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' + paths + '</svg>';
}

const ICONS = {
  all: icon('<rect x="3.5" y="3.5" width="17" height="17" rx="3"/><path d="M3.5 9h17M9 9v11.5"/>'),
  attention: icon('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v5M12 16.2v.1"/>'),
  tag: icon('<path d="M20 12.5l-7.5 7.5a2 2 0 0 1-2.8 0L3.5 13.8V4.5h9.3l7.2 7.2a1 1 0 0 1 0 .8z"/><circle cx="7.8" cy="8" r="1.2"/>'),
  corr: icon('<path d="M4 20v-1.5A3.5 3.5 0 0 1 7.5 15h3A3.5 3.5 0 0 1 14 18.5V20"/><circle cx="9" cy="8" r="3.2"/><path d="M16 4.5h4M18 2.5v4"/>'),
  type: icon('<path d="M6 3.5h8l4 4v13H6z"/><path d="M14 3.5v4h4M9 12h6M9 16h6"/>'),
  folder: icon('<path d="M3.5 7.5a2 2 0 0 1 2-2h3.2l1.8 2.2h7.5a2 2 0 0 1 2 2v8.3a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>'),
  view: icon('<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M3.5 9.5h17"/>')
};

function renderSidebar() {
  const s = state.boot.stats || {};
  const nav = [
    { id: 'all', label: 'All documents', count: s.documents || 0, ico: ICONS.all },
    { id: 'attention', label: 'Needs attention', count: (s.ocrPending || 0) + (s.ocrFailed || 0), ico: ICONS.attention }
  ];
  $('#navPrimary').innerHTML = nav.map((item) => (
    '<button class="nav-item' + (state.nav === item.id ? ' active' : '') + '" data-nav="' + item.id + '">' +
    '<span class="ico">' + item.ico + '</span><span class="label">' + esc(item.label) + '</span>' +
    '<span class="num">' + (item.count || '') + '</span></button>'
  )).join('');

  const navNames = nav.map((n) => n.label.toLowerCase());
  const extraViews = (state.boot.views || []).filter((v) => !navNames.includes(String(v.name).toLowerCase()) || state.viewId === v.id && false);
  $('#viewsList').closest('.side-section').classList.toggle('is-empty', !extraViews.length);
  $('#viewsList').innerHTML = extraViews.map((v) => (
    '<button class="side-item' + (state.viewId === v.id ? ' active' : '') + '" data-view="' + v.id + '">' +
    '<span class="ico">' + ICONS.view + '</span><span class="label">' + esc(v.name) + '</span></button>'
  )).join('');

  const tags = state.boot.tags || [];
  $('#tagsList').innerHTML = tags.length
    ? tags.map((t) => '<button class="tag-chip" data-tag="' + esc(t.name) + '"><span class="tag-dot" style="background:' + esc(tagColor(t.name)) + '"></span>' + esc(t.name) + '</button>').join('')
    : '<div class="side-empty">No tags yet</div>';

  const corr = (state.boot.correspondents || []).slice(0, 12);
  $('#corrList').innerHTML = corr.length
    ? corr.map((c) => '<button class="side-item" data-corr="' + esc(c.name) + '"><span class="ico">' + ICONS.corr + '</span><span class="label">' + esc(c.name) + '</span></button>').join('')
    : '<div class="side-empty">None yet</div>';

  $('#corrList').closest('.side-section').classList.toggle('is-empty', !corr.length);
  const types = (state.boot.docTypes || []).slice(0, 12);
  $('#typesList').closest('.side-section').classList.toggle('is-empty', !types.length);
  $('#typesList').innerHTML = types.length
    ? types.map((c) => '<button class="side-item" data-type="' + esc(c.name) + '"><span class="ico">' + ICONS.type + '</span><span class="label">' + esc(c.name) + '</span></button>').join('')
    : '<div class="side-empty">None yet</div>';

  const roots = state.boot.roots || [];
  $('#rootsList').innerHTML = roots.length
    ? roots.map((r) => '<button class="side-item' + (state.rootId === r.id ? ' active' : '') + '" data-root="' + r.id + '" title="' + esc(r.path) + '"><span class="ico">' + ICONS.folder + '</span><span class="label">' + esc(r.label) + '</span><span class="num">' + (s.byRoot && s.byRoot[r.id] ? s.byRoot[r.id] : '') + '</span></button>').join('')
    : '<div class="side-empty">Add a folder to index</div>';
}

// ---------------- chrome events ----------------
function bindChrome() {
  $('#navPrimary').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-nav]');
    if (!btn) return;
    state.nav = btn.dataset.nav;
    state.rootId = null;
    state.filters = state.nav === 'attention'
      ? [{ field: 'ocrStatus', op: 'is', value: 'pending' }]
      : [];
    state.sorts = state.nav === 'attention' ? [{ field: 'addedAt', dir: 'desc' }] : [{ field: 'mtime', dir: 'desc' }];
    state.viewId = null;
    state.q = '';
    $('#searchInput').value = '';
    renderSidebar();
    renderFilterbar();
    loadDocs();
  });

  $('#viewsList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-view]');
    if (!btn) return;
    applyView(btn.dataset.view);
  });

  $('#tagsList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tag]');
    if (!btn) return;
    toggleFilter({ field: 'tags', op: 'any', value: btn.dataset.tag });
  });
  $('#corrList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-corr]');
    if (!btn) return;
    toggleFilter({ field: 'correspondent', op: 'is', value: btn.dataset.corr });
  });
  $('#typesList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-type]');
    if (!btn) return;
    toggleFilter({ field: 'docType', op: 'is', value: btn.dataset.type });
  });
  $('#rootsList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-root]');
    if (!btn) return;
    state.rootId = state.rootId === btn.dataset.root ? null : btn.dataset.root;
    renderSidebar();
    renderFilterbar();
    loadDocs();
  });

  $('#searchTrigger').addEventListener('click', () => $('#searchInput').focus());
  let searchTimer = null;
  $('#searchInput').addEventListener('input', (e) => {
    const value = e.target.value;
    $('#searchClear').hidden = !value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { state.q = value; loadDocs(); }, 180);
  });
  try { state.mode = localStorage.getItem('pg-mode') || 'keyword'; } catch (e) { /* ignore */ }
  $('#searchMode').value = state.mode;
  $('#searchMode').addEventListener('change', (e) => {
    state.mode = e.target.value;
    try { localStorage.setItem('pg-mode', state.mode); } catch (err) { /* ignore */ }
    if (state.q) loadDocs();
  });
  $('#askBtn').addEventListener('click', openAskModal);
  $('#searchClear').addEventListener('click', () => {
    $('#searchInput').value = '';
    $('#searchClear').hidden = true;
    state.q = '';
    loadDocs();
  });

  $('#viewTypeSwitch').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-type]');
    if (!btn) return;
    state.viewType = btn.dataset.type;
    $$('#viewTypeSwitch .seg').forEach((el) => el.classList.toggle('active', el.dataset.type === state.viewType));
    if (state.viewId) api('/views/' + state.viewId, { method: 'PATCH', body: { type: state.viewType } }).catch(() => {});
    renderBody();
  });

  $('#scanBtn').addEventListener('click', async () => {
    if (!state.boot.roots.length) return openRootModal();
    try {
      await api('/scan', { method: 'POST', body: { rootId: state.rootId || null } });
      toast('Scanning started');
    } catch (err) { toast(err.message, 'error'); }
  });

  $('#fieldsBtn').addEventListener('click', openFieldsModal);
  $('#addViewBtn').addEventListener('click', openViewModal);
  $('#addRootBtn').addEventListener('click', openRootModal);
  $('#settingsBtn').addEventListener('click', openSettingsModal);
  $('#settingsTopBtn').addEventListener('click', openSettingsModal);
  $('#addTagBtn').addEventListener('click', async () => {
    const name = prompt('New tag name');
    if (!name) return;
    try {
      await api('/registries/tags', { method: 'POST', body: { name } });
      await refreshBoot();
    } catch (err) { toast(err.message, 'error'); }
  });
  $('#themeBtn').addEventListener('click', async () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { await api('/settings', { method: 'PATCH', body: { theme: next } }); } catch (err) { /* ignore */ }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && !/input|textarea|select/i.test(document.activeElement.tagName)) {
      e.preventDefault();
      $('#searchInput').focus();
    }
    if (e.key === 'Escape') {
      if ($('#modalRoot').children.length) closeModal();
      else if (state.openDoc) closeDrawer();
    }
  });
}

async function refreshBoot() {
  state.boot = await api('/bootstrap');
  renderSidebar();
  refreshDatalists();
}

function applyView(viewId) {
  const view = (state.boot.views || []).find((v) => v.id === viewId);
  if (!view) return;
  state.viewId = view.id;
  state.viewType = view.type || 'grid';
  state.filters = JSON.parse(JSON.stringify(view.filters || []));
  state.sorts = JSON.parse(JSON.stringify(view.sorts || [{ field: 'mtime', dir: 'desc' }]));
  state.groupBy = view.groupBy || null;
  state.hidden = new Set(view.hidden || []);
  state.nav = null;
  $$('#viewTypeSwitch .seg').forEach((el) => el.classList.toggle('active', el.dataset.type === state.viewType));
  renderSidebar();
  renderFilterbar();
  loadDocs();
}

function toggleFilter(filter) {
  const idx = state.filters.findIndex((f) => f.field === filter.field && f.op === filter.op && String(f.value) === String(filter.value));
  if (idx >= 0) state.filters.splice(idx, 1);
  else state.filters.push(filter);
  state.viewId = null;
  renderFilterbar();
  loadDocs();
}

// ---------------- data ----------------
async function loadDocs() {
  state.loading = true;
  renderStatus();
  const params = new URLSearchParams();
  if (state.q) params.set('q', state.q);
  if (state.q && state.mode !== 'keyword') params.set('mode', state.mode);
  if (state.filters.length) params.set('filters', JSON.stringify(state.filters));
  if (state.sorts.length) params.set('sorts', JSON.stringify(state.sorts));
  if (state.groupBy) params.set('groupBy', state.groupBy);
  if (state.rootId) params.set('rootId', state.rootId);
  params.set('limit', '500');
  try {
    const result = await api('/docs?' + params.toString());
    state.docs = result.docs || [];
    state.total = result.total || 0;
    state.searchNote = result.note || null;
    if (state.searchNote && state.searchNote !== state.lastNote) toast(state.searchNote, 'error');
    state.lastNote = state.searchNote;
    state.groupKeys = result.groupKeys || null;
    if (state.openDoc) {
      const fresh = state.docs.find((d) => d.id === state.openDoc.id);
      if (fresh) state.openDoc = Object.assign({}, state.openDoc, fresh);
    }
  } catch (err) {
    toast(err.message, 'error');
    state.docs = [];
    state.total = 0;
  }
  state.loading = false;
  $('#countPill').textContent = String(state.total);
  renderFilterbar();
  renderBody();
  renderStatus();
}

function renderFilterbar() {
  const bar = $('#filterbar');
  const parts = [];
  if (state.selected.size) {
    parts.push('<span class="filter-chip" style="border-color:var(--accent);color:var(--accent-text);background:var(--accent-soft)"><b>' + state.selected.size + ' selected</b></span>');
    parts.push('<button class="filter-add" data-bulk="tag">Tag</button>');
    parts.push('<button class="filter-add" data-bulk="correspondent">Correspondent</button>');
    parts.push('<button class="filter-add" data-bulk="type">Doc type</button>');
    parts.push('<button class="filter-add" data-bulk="ocr">Run OCR</button>');
    parts.push('<button class="filter-add" data-bulk="summarize">Summarise</button>');
    parts.push('<button class="filter-add" data-bulk="rename">Rename by schema</button>');
    parts.push('<button class="filter-add" data-bulk="rules">Apply rules</button>');
    parts.push('<button class="filter-add" data-bulk="trash" style="color:var(--red)">Trash</button>');
    parts.push('<button class="filter-add" data-bulk="clear">Clear</button>');
  } else {
    for (const [i, f] of state.filters.entries()) {
      const field = fieldById(f.field);
      parts.push('<span class="filter-chip"><span>' + esc(field ? field.name : f.field) + '</span><b>' + esc(f.op) + '</b><b>' + esc(Array.isArray(f.value) ? f.value.join(' – ') : f.value) + '</b><button data-rmfilter="' + i + '">×</button></span>');
    }
    parts.push('<button class="filter-add" id="addFilterBtn">+ Filter</button>');
    if (state.emptyHidden) parts.push('<button class="cols-hint" id="showEmptyCols">' + state.emptyHidden + ' empty columns hidden. Show</button>');
    const sort = state.sorts[0];
    if (sort) {
      const field = fieldById(sort.field);
      parts.push('<button class="sort-chip" id="sortChip">Sort: ' + esc(field ? field.name : sort.field) + ' ' + (sort.dir === 'asc' ? '↑' : '↓') + '</button>');
    }
    parts.push('<button class="sort-chip" id="groupChip">Group: ' + esc(state.groupBy ? (fieldById(state.groupBy) || {}).name || state.groupBy : 'none') + '</button>');
    if (state.q) parts.push('<span class="filter-chip">Search: <b>' + esc(state.q) + '</b></span>');
  }
  bar.innerHTML = parts.join('');
  const rm = (id) => bar.querySelector('[data-rmfilter="' + id + '"]');
  bar.querySelectorAll('[data-rmfilter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filters.splice(Number(btn.dataset.rmfilter), 1);
      renderFilterbar();
      loadDocs();
    });
  });
  const showCols = $('#showEmptyCols');
  if (showCols) showCols.addEventListener('click', () => { state.showEmptyCols = true; renderFilterbar(); render(); });
  const addBtn = $('#addFilterBtn');
  if (addBtn) addBtn.addEventListener('click', openFilterModal);
  const sortChip = $('#sortChip');
  if (sortChip) sortChip.addEventListener('click', openSortModal);
  const groupChip = $('#groupChip');
  if (groupChip) groupChip.addEventListener('click', openGroupModal);
  bar.querySelectorAll('[data-bulk]').forEach((btn) => btn.addEventListener('click', () => bulkAction(btn.dataset.bulk)));
  void rm;
}

function renderBody() {
  const wrap = $('#tablewrap');
  if (!state.docs.length) {
    if (state.loading) { wrap.innerHTML = ''; return; }
    const noRoots = !state.boot.roots.length;
    wrap.innerHTML =
      '<div class="empty">' +
      '<div class="empty-art">' + ICONS.folder.replace('width="15" height="15"', 'width="26" height="26"') + '</div>' +
      '<h2>' + (noRoots ? 'Point PaperGrid at a folder' : 'Nothing matches yet') + '</h2>' +
      '<p>' + (noRoots
        ? 'Add a folder and PaperGrid indexes every file inside it: text, PDFs, Word documents, scans. Indexing, search and storage stay on this computer; only a cloud AI or OCR provider you configure receives the text or images it processes.'
        : 'Try a different search, or clear the filters to see everything again.') + '</p>' +
      '<button class="primary-btn" id="emptyAction">' + (noRoots ? 'Add a folder' : 'Clear filters') + '</button>' +
      '</div>';
    const action = $('#emptyAction');
    if (action) action.addEventListener('click', () => {
      if (noRoots) openRootModal();
      else { state.filters = []; state.q = ''; $('#searchInput').value = ''; loadDocs(); }
    });
    return;
  }
  if (state.viewType === 'kanban') return renderKanban();
  if (state.viewType === 'gallery') return renderGallery();
  renderTable();
}

function fileIcon(doc) {
  const label = doc.kind === 'pdf' ? 'PDF' : doc.kind === 'image' ? 'IMG' : doc.kind === 'text' ? 'TXT'
    : doc.kind === 'doc' ? 'DOC' : doc.kind === 'sheet' ? 'XLS' : doc.kind === 'slides' ? 'PPT'
      : doc.kind === 'email' ? 'EML' : (doc.ext || 'FILE').replace('.', '').slice(0, 4);
  return '<span class="file-icon k-' + esc(doc.kind || 'other') + '">' + esc(label) + '</span>';
}

function statusPill(value) {
  if (!value) return '';
  const map = { done: 'ok', pending: 'warn', failed: 'bad', skipped: '' };
  const label = value === 'done' ? 'done' : value === 'pending' ? 'pending' : value === 'failed' ? 'failed' : value;
  return '<span class="pill ' + (map[value] || '') + '">' + esc(label) + '</span>';
}

function cellHtml(doc, field) {
  const value = getVal(doc, field.id);
  switch (field.id) {
    case 'name':
      return '<div class="doc-name row-open">' + fileIcon(doc) + '<span class="name">' + esc(doc.name) + '</span></div>';
    case 'tags':
      return (Array.isArray(value) ? value : []).map((t) => '<span class="tag" style="background:' + esc(tagColor(t)) + '1a;color:' + esc(tagColor(t)) + '">' + esc(t) + '</span>').join(' ');
    case 'docType':
    case 'correspondent':
      return colorPill(value);
    case 'docDate':
    case 'mtime':
      return '<span class="cell-text">' + esc(fmtDate(value)) + '</span>';
    case 'size':
      return '<span class="num">' + esc(fmtBytes(value)) + '</span>';
    case 'amount':
      return '<span class="amount">' + (value === null || value === undefined || value === '' ? '' : esc(fmtNum(value))) + '</span>';
    case 'pages':
      return '<span class="num">' + (value ? esc(value) : '') + '</span>';
    case 'ocrStatus':
    case 'aiStatus':
      return statusPill(value);
    case 'summary':
    case 'transcript':
      return '<span class="cell-text" dir="auto">' + esc(String(value || '').replace(/\s+/g, ' ')) + '</span>';
    case 'ext':
      return '<span class="cell-muted">' + esc(String(value || '').replace('.', '').toUpperCase()) + '</span>';
    default: {
      if (field.type === 'tags') {
        return (Array.isArray(value) ? value : String(value || '').split(',').filter(Boolean)).map((t) => colorPill(t)).join(' ');
      }
      if (field.type === 'date') return esc(fmtDate(value));
      if (field.type === 'checkbox') return value ? '✓' : '';
      if (field.type === 'number') return '<span class="num">' + esc(fmtNum(value)) + '</span>';
      if (field.type === 'status') return statusPill(value);
      return '<span class="cell-text">' + esc(value === null || value === undefined ? '' : value) + '</span>';
    }
  }
}

function renderTable() {
  const fields = visibleFields();
  const head = fields.map((f) => {
    const sort = state.sorts.find((s) => s.field === f.id);
    return '<th data-field="' + esc(f.id) + '" style="width:' + (f.width || 160) + 'px"><div class="th-inner">' +
      '<span>' + esc(f.name) + '</span>' +
      '<span class="th-type">' + esc(f.type === 'longtext' ? 'text' : f.type) + '</span>' +
      (sort ? '<span class="sort-mark">' + (sort.dir === 'asc' ? '↑' : '↓') + '</span>' : '') +
      '</div></th>';
  }).join('');

  const rows = [];
  let lastGroup = '\u0000';
  for (const doc of state.docs) {
    if (state.groupBy) {
      const key = String(getVal(doc, state.groupBy) ?? '');
      if (key !== lastGroup) {
        lastGroup = key;
        rows.push('<tr class="group-row"><td colspan="' + (fields.length + 1) + '" style="background:var(--panel-2);font-weight:600;font-size:11.5px;color:var(--muted);height:30px;padding:0 10px;border-bottom:1px solid var(--border)">' + esc(key || 'No value') + '</td></tr>');
      }
    }
    const selected = state.selected.has(doc.id);
    rows.push('<tr data-id="' + doc.id + '" class="' + (selected ? 'selected' : '') + (doc.missing ? ' missing' : '') + '">' +
      '<td class="col-check"><div class="cell-inner"><input type="checkbox" class="row-check" ' + (selected ? 'checked' : '') + '></div></td>' +
      fields.map((f) => '<td class="cell" data-field="' + esc(f.id) + '"><div class="cell-inner">' + cellHtml(doc, f) + '</div></td>').join('') +
      '</tr>');
  }

  const table = '<table class="grid"><thead><tr><th class="col-check"><div class="cell-inner"><input type="checkbox" id="checkAll"></div></th>' + head + '</tr></thead><tbody>' + rows.join('') + '</tbody></table>';
  $('#tablewrap').innerHTML = table;

  const checkAll = $('#checkAll');
  if (checkAll) {
    checkAll.checked = state.docs.length > 0 && state.docs.every((d) => state.selected.has(d.id));
    checkAll.addEventListener('change', () => {
      if (checkAll.checked) state.docs.forEach((d) => state.selected.add(d.id));
      else state.selected.clear();
      renderFilterbar();
      renderTable();
    });
  }

  $$('#tablewrap tbody tr[data-id]').forEach((tr) => {
    const id = tr.dataset.id;
    const doc = state.docs.find((d) => d.id === id);
    tr.querySelector('.row-check').addEventListener('change', (e) => {
      if (e.target.checked) state.selected.add(id); else state.selected.delete(id);
      tr.classList.toggle('selected', e.target.checked);
      renderFilterbar();
    });
    tr.addEventListener('click', (e) => {
      if (e.target.closest('.row-check') || e.target.closest('input')) return;
      const cell = e.target.closest('td.cell');
      if (cell && cell.dataset.field !== 'name' && !e.target.closest('.row-open')) {
        startCellEdit(cell, doc, cell.dataset.field);
        return;
      }
      openDrawer(doc);
    });
    const nameCell = tr.querySelector('td[data-field="name"]');
    if (nameCell) nameCell.addEventListener('dblclick', (e) => { e.stopPropagation(); startCellEdit(nameCell, doc, 'name'); });
  });

  $$('#tablewrap thead th[data-field]').forEach((th) => {
    th.addEventListener('click', () => {
      const field = th.dataset.field;
      const existing = state.sorts.find((s) => s.field === field);
      if (!existing) state.sorts = [{ field, dir: 'asc' }];
      else if (existing.dir === 'asc') state.sorts = [{ field, dir: 'desc' }];
      else state.sorts = [];
      if (state.viewId) api('/views/' + state.viewId, { method: 'PATCH', body: { sorts: state.sorts } }).catch(() => {});
      loadDocs();
    });
  });
}

function startCellEdit(td, doc, fieldId) {
  const field = fieldById(fieldId);
  if (!field) return;
  if (td.querySelector('input, select, textarea')) return;
  const current = getVal(doc, fieldId);
  const inner = td.querySelector('.cell-inner');
  const original = inner.innerHTML;
  let editor;
  if (fieldId === 'tags' || field.type === 'tags') {
    editor = document.createElement('input');
    editor.className = 'cell-editor';
    editor.value = (Array.isArray(current) ? current : []).join(', ');
    editor.placeholder = 'tag, tag';
  } else if (fieldId === 'docDate' || field.type === 'date') {
    editor = document.createElement('input');
    editor.type = 'date';
    editor.className = 'cell-editor';
    editor.value = current ? String(current).slice(0, 10) : '';
  } else if (field.type === 'number' || fieldId === 'amount') {
    editor = document.createElement('input');
    editor.type = 'number';
    editor.step = 'any';
    editor.className = 'cell-editor';
    editor.value = current === null || current === undefined ? '' : current;
  } else if (fieldId === 'correspondent' || fieldId === 'docType') {
    editor = document.createElement('input');
    editor.className = 'cell-editor';
    editor.value = current || '';
    editor.setAttribute('list', fieldId === 'correspondent' ? 'dl-corr' : 'dl-type');
  } else if (field.type === 'checkbox') {
    editor = document.createElement('select');
    editor.className = 'cell-editor';
    editor.innerHTML = '<option value="">—</option><option value="1">Yes</option><option value="0">No</option>';
    editor.value = current ? '1' : '';
  } else if (field.type === 'select') {
    editor = document.createElement('select');
    editor.className = 'cell-editor';
    editor.innerHTML = '<option value=""></option>' + (field.options || []).map((o) => '<option value="' + esc(o) + '">' + esc(o) + '</option>').join('');
    editor.value = current || '';
  } else {
    editor = document.createElement('input');
    editor.className = 'cell-editor';
    editor.value = current || '';
  }
  inner.innerHTML = '';
  inner.appendChild(editor);
  editor.focus();
  if (editor.select) editor.select();

  let done = false;
  const commit = async (save) => {
    if (done) return;
    done = true;
    if (!save) {
      inner.innerHTML = original;
      return;
    }
    let value = editor.value;
    if (fieldId === 'tags' || field.type === 'tags') value = String(value).split(',').map((s) => s.trim()).filter(Boolean);
    if (field.type === 'checkbox') value = value === '1';
    if (field.type === 'number' || fieldId === 'amount') value = value === '' ? null : Number(value);
    if (fieldId === 'docDate' || field.type === 'date') value = value || null;
    try {
      const updated = await api('/docs/' + doc.id, { method: 'PATCH', body: patchFor(fieldId, value) });
      Object.assign(doc, updated);
      const tr = td.closest('tr');
      if (tr) tr.outerHTML = '';
      await loadDocs();
    } catch (err) {
      inner.innerHTML = original;
      toast(err.message, 'error');
    }
  };
  editor.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(true); }
    if (e.key === 'Escape') { e.preventDefault(); commit(false); }
    if (e.key === 'Tab') { e.preventDefault(); commit(true); }
  });
  editor.addEventListener('blur', () => commit(true));
}

function renderKanban() {
  const groupField = state.groupBy || 'docType';
  const groups = new Map();
  for (const doc of state.docs) {
    const key = String(getVal(doc, groupField) ?? '') || 'No value';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(doc);
  }
  const cols = Array.from(groups.entries()).map(([key, docs]) => (
    '<div class="kanban-col" data-key="' + esc(key) + '">' +
    '<div class="kanban-col-head"><span>' + esc(key) + '</span><span class="num">' + docs.length + '</span></div>' +
    '<div class="kanban-cards">' + docs.map((doc) => (
      '<div class="kanban-card" draggable="true" data-id="' + doc.id + '">' +
      '<div class="title">' + esc(doc.name) + '</div>' +
      '<div class="meta">' + fileIcon(doc) + '<span>' + esc(fmtDate(doc.docDate || doc.mtime)) + '</span>' + (doc.summary ? '<span>· AI</span>' : '') + '</div>' +
      '</div>'
    )).join('') + '</div></div>'
  )).join('');
  $('#tablewrap').innerHTML = '<div class="kanban">' + (cols || '<div class="empty">No cards</div>') + '</div>';

  $$('#tablewrap .kanban-card').forEach((card) => {
    card.addEventListener('click', () => {
      const doc = state.docs.find((d) => d.id === card.dataset.id);
      if (doc) openDrawer(doc);
    });
    card.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', card.dataset.id);
    });
  });
  $$('#tablewrap .kanban-col').forEach((col) => {
    col.addEventListener('dragover', (e) => { e.preventDefault(); col.classList.add('drag-over'); });
    col.addEventListener('dragleave', () => col.classList.remove('drag-over'));
    col.addEventListener('drop', async (e) => {
      e.preventDefault();
      col.classList.remove('drag-over');
      const id = e.dataTransfer.getData('text/plain');
      const doc = state.docs.find((d) => d.id === id);
      if (!doc) return;
      const value = col.dataset.key === 'No value' ? null : col.dataset.key;
      try {
        await api('/docs/' + id, { method: 'PATCH', body: patchFor(groupField, value) });
        toast('Moved to ' + (value || 'No value'));
        await loadDocs();
        await refreshBoot();
      } catch (err) { toast(err.message, 'error'); }
    });
  });
}

function renderGallery() {
  const cards = state.docs.map((doc) => {
    const isImage = doc.kind === 'image';
    const thumb = isImage
      ? '<img src="/api/docs/' + doc.id + '/raw" alt="" loading="lazy">'
      : fileIcon(doc);
    return '<div class="gcard" data-id="' + doc.id + '">' +
      '<div class="gthumb">' + thumb + '</div>' +
      '<div class="gbody"><div class="title">' + esc(doc.name) + '</div>' +
      '<div class="meta"><span>' + esc(doc.correspondent || doc.docType || doc.kind) + '</span><span>·</span><span>' + esc(fmtDate(doc.docDate || doc.mtime)) + '</span></div></div>' +
      '</div>';
  }).join('');
  $('#tablewrap').innerHTML = '<div class="gallery">' + cards + '</div>';
  $$('#tablewrap .gcard').forEach((card) => {
    card.addEventListener('click', () => {
      const doc = state.docs.find((d) => d.id === card.dataset.id);
      if (doc) openDrawer(doc);
    });
  });
}

function renderStatus() {
  const left = $('#statusLeft');
  const right = $('#statusRight');
  const running = (state.jobs || []).find((j) => j.status === 'running');
  const s = state.boot.stats || {};
  if (running) {
    const pct = running.total ? Math.min(100, Math.round((running.done / running.total) * 100)) : null;
    left.innerHTML = '<span class="spinner"></span> ' + esc(running.label) + (running.message ? ' · ' + esc(running.message) : '');
    right.innerHTML = (pct !== null ? '<div class="progress"><div style="width:' + pct + '%"></div></div>' : '') + '<span>' + running.done + (running.total ? ' / ' + running.total : '') + '</span>';
  } else {
    left.textContent = state.loading ? 'Loading…' : 'Ready';
    right.innerHTML = '<span>' + (s.documents || 0) + ' documents</span>' + (s.missing ? '<span title="Entries whose file is gone. Settings > Library and reset > Remove missing entries">' + s.missing + ' missing</span>' : '') + '<span>' + fmtBytes(s.totalSize || 0) + '</span>' +
      '<span>' + (s.ocrPending || 0) + ' to OCR</span>' +
      '<span>' + (s.aiMissing || 0) + ' without summary</span>' +
      (s.lastScanAt ? '<span>Last scan ' + esc(fmtDate(s.lastScanAt)) + '</span>' : '');
  }
}

// ---------------- drawer ----------------
async function openDrawer(doc) {
  try {
    state.openDoc = await api('/docs/' + doc.id);
    state.drawerTab = state.drawerTab || 'fields';
    renderDrawer();
  } catch (err) { toast(err.message, 'error'); }
}

function closeDrawer() {
  state.openDoc = null;
  const drawer = $('#drawer');
  drawer.hidden = true;
  drawer.innerHTML = '';
}

function renderDrawer() {
  const doc = state.openDoc;
  const drawer = $('#drawer');
  if (!doc) { drawer.hidden = true; return; }
  drawer.hidden = false;
  const tabs = [['fields', 'Fields'], ['preview', 'Preview'], ['text', 'Text'], ['ai', 'AI'], ['versions', 'Versions'], ['history', 'History'], ['remind', 'Alarms']];
  drawer.innerHTML =
    '<div class="drawer-head">' +
    '<div class="titles"><h2>' + esc(doc.name) + '</h2><div class="sub">' + esc(doc.relPath || '') + '</div></div>' +
    '<div class="drawer-actions">' +
    '<button class="ghost-btn" id="drawerReveal" title="Show in File Explorer">Open folder</button>' +
    '<a class="ghost-btn" href="/api/docs/' + doc.id + '/raw?download=1" title="Download a copy">Download</a>' +
    (doc.trashed ? '<button class="ghost-btn" id="drawerRestore">Restore</button>' : '<button class="ghost-btn danger-btn" id="drawerTrash">Trash</button>') +
    '<button class="icon-btn" id="drawerClose" title="Close">×</button>' +
    '</div></div>' +
    '<div class="drawer-tabs">' + tabs.map(([id, label]) => '<button class="dtab' + (state.drawerTab === id ? ' active' : '') + '" data-tab="' + id + '">' + label + '</button>').join('') + '</div>' +
    '<div class="drawer-body" id="drawerBody"></div>';

  $('#drawerClose').addEventListener('click', closeDrawer);
  $('#drawerReveal').addEventListener('click', async () => {
    try { await api('/docs/' + doc.id + '/reveal', { method: 'POST' }); } catch (err) { toast(err.message, 'error'); }
  });
  const trashBtn = $('#drawerTrash');
  if (trashBtn) trashBtn.addEventListener('click', async () => {
    if (!confirm('Move "' + doc.name + '" to the PaperGrid trash?')) return;
    try {
      await api('/docs/' + doc.id + '/trash', { method: 'POST' });
      toast('Moved to trash');
      closeDrawer();
      await loadDocs();
      await refreshStats();
    } catch (err) { toast(err.message, 'error'); }
  });
  const restoreBtn = $('#drawerRestore');
  if (restoreBtn) restoreBtn.addEventListener('click', async () => {
    try {
      await api('/docs/' + doc.id + '/restore', { method: 'POST' });
      toast('Restored');
      closeDrawer();
      await loadDocs();
      await refreshStats();
    } catch (err) { toast(err.message, 'error'); }
  });
  $$('.dtab', drawer).forEach((tab) => tab.addEventListener('click', () => {
    state.drawerTab = tab.dataset.tab;
    renderDrawer();
  }));

  const body = $('#drawerBody');
  if (state.drawerTab === 'preview') renderPreviewPane(body, doc);
  else if (state.drawerTab === 'text') renderTextPane(body, doc);
  else if (state.drawerTab === 'ai') renderAiPane(body, doc);
  else if (['versions', 'history', 'remind'].includes(state.drawerTab)) window.renderV12Pane(state.drawerTab, body, doc);
  else renderFieldsPane(body, doc);
}

function fieldRow(doc, fieldId, label, type, value, extra) {
  const input = type === 'longtext'
    ? '<textarea class="field-input" data-field="' + esc(fieldId) + '" rows="3">' + esc(value || '') + '</textarea>'
    : type === 'date'
      ? '<input class="field-input" type="date" data-field="' + esc(fieldId) + '" value="' + esc(value ? String(value).slice(0, 10) : '') + '">'
      : type === 'number'
        ? '<input class="field-input" type="number" step="any" data-field="' + esc(fieldId) + '" value="' + esc(value === null || value === undefined ? '' : value) + '">'
        : '<input class="field-input" data-field="' + esc(fieldId) + '" value="' + esc(value || '') + '" ' + (extra || '') + '>';
  return '<div class="field-row"><div class="field-label">' + esc(label) + '</div><div>' + input + '</div></div>';
}

function renderFieldsPane(body, doc) {
  const custom = (state.boot.fields || []).filter((f) => !f.builtin);
  body.innerHTML = '<div class="pane">' +
    '<div class="section-title">Metadata</div>' +
    fieldRow(doc, 'correspondent', 'Correspondent', 'text', doc.correspondent, 'list="dl-corr" placeholder="Who is it from?"') +
    fieldRow(doc, 'docType', 'Doc type', 'text', doc.docType, 'list="dl-type" placeholder="Invoice, Contract…"') +
    fieldRow(doc, 'docDate', 'Doc date', 'date', doc.docDate) +
    fieldRow(doc, 'amount', 'Amount', 'number', doc.amount) +
    fieldRow(doc, 'expiryDate', 'Expires', 'date', doc.expiryDate) +
    fieldRow(doc, 'tags', 'Tags', 'text', (doc.tags || []).join(', '), 'placeholder="comma, separated"') +
    fieldRow(doc, 'summary', 'AI summary', 'longtext', doc.summary) +
    fieldRow(doc, 'notes', 'Notes', 'longtext', doc.notes) +
    (custom.length ? '<div class="section-title">Custom fields</div>' + custom.map((f) => fieldRow(doc, f.id, f.name, f.type === 'longtext' ? 'longtext' : (f.type === 'number' ? 'number' : (f.type === 'date' ? 'date' : 'text')), (doc.custom || {})[f.id])).join('') : '') +
    '<div class="section-title">File</div>' +
    '<dl class="meta-list">' +
    '<dt>Path</dt><dd>' + esc(doc.path || '') + '</dd>' +
    '<dt>Size</dt><dd>' + esc(fmtBytes(doc.size)) + '</dd>' +
    '<dt>Format</dt><dd>' + esc(String(doc.ext || '').replace('.', '').toUpperCase()) + (doc.pages ? ' · ' + doc.pages + ' page' + (doc.pages > 1 ? 's' : '') : '') + '</dd>' +
    '<dt>Modified</dt><dd>' + esc(fmtDate(doc.mtime)) + '</dd>' +
    '<dt>Text source</dt><dd>' + esc(doc.textSource || 'none') + (doc.textLen ? ' · ' + doc.textLen.toLocaleString() + ' chars' : '') + '</dd>' +
    '<dt>OCR</dt><dd>' + esc(doc.ocr ? doc.ocr.status : '') + (doc.ocr && doc.ocr.engine ? ' · ' + esc(doc.ocr.engine) : '') + '</dd>' +
    '<dt>Checksum</dt><dd style="font-family:ui-monospace,monospace;font-size:11px">' + esc((doc.sha256 || '').slice(0, 24) || '—') + '</dd>' +
    '</dl>' +
    (doc.ocr && doc.ocr.error ? '<div class="error-note">OCR: ' + esc(doc.ocr.error) + '</div>' : '') +
    (doc.ai && doc.ai.error ? '<div class="error-note">AI: ' + esc(doc.ai.error) + '</div>' : '') +
    '<div class="section-title">Rename</div>' +
    '<div style="display:flex;gap:8px"><input class="field-input" id="renameInput" value="' + esc(doc.name) + '" style="border-color:var(--border)"><button class="ghost-btn" id="renameBtn">Rename file</button></div>' +
    '</div>';

  $$('.field-input[data-field]', body).forEach((input) => {
    let committed = input.value;
    const commit = async () => {
      if (input.value === committed) return;
      committed = input.value;
      const fieldId = input.dataset.field;
      let value = input.value;
      if (fieldId === 'tags') value = String(value).split(',').map((s) => s.trim()).filter(Boolean);
      if (fieldId === 'amount') value = value === '' ? null : Number(value);
      if (fieldId === 'docDate') value = value || null;
      try {
        const updated = await api('/docs/' + doc.id, { method: 'PATCH', body: patchFor(fieldId, value) });
        Object.assign(state.openDoc, updated);
        const listDoc = state.docs.find((d) => d.id === doc.id);
        if (listDoc) Object.assign(listDoc, updated);
        renderBody();
        if (fieldId === 'tags' || fieldId === 'correspondent' || fieldId === 'docType') refreshBoot();
      } catch (err) { toast(err.message, 'error'); }
    };
    input.addEventListener('change', commit);
    input.addEventListener('blur', commit);
  });

  $('#renameBtn').addEventListener('click', async () => {
    const name = $('#renameInput').value.trim();
    if (!name || name === doc.name) return;
    try {
      const updated = await api('/docs/' + doc.id + '/rename', { method: 'POST', body: { name } });
      Object.assign(state.openDoc, updated);
      toast('Renamed');
      await loadDocs();
      renderDrawer();
    } catch (err) { toast(err.message, 'error'); }
  });
}

function renderPreviewPane(body, doc) {
  const src = '/api/docs/' + doc.id + '/raw';
  if (doc.kind === 'image') {
    body.innerHTML = '<div class="pane"><div class="preview-box"><img src="' + src + '" alt=""></div></div>';
  } else if (doc.kind === 'pdf') {
    body.innerHTML = '<div class="pane"><div class="preview-box"><iframe src="' + src + '" title="PDF preview"></iframe></div></div>';
  } else if (doc.kind === 'text') {
    body.innerHTML = '<div class="pane"><div class="preview-box"><pre id="textPreview">Loading…</pre></div></div>';
    fetch('/api/docs/' + doc.id + '/text').then((r) => r.text()).then((t) => {
      const pre = $('#textPreview');
      if (pre) pre.textContent = t.slice(0, 60000) || '(empty file)';
    }).catch(() => {});
  } else {
    body.innerHTML = '<div class="pane"><div class="preview-box"><div class="preview-note">' +
      'This format cannot be previewed here. Use “Open folder” to view it in its own app.' +
      '<div style="margin-top:12px"><a class="ghost-btn" href="' + src + '?download=1">Download a copy</a></div></div></div></div>';
  }
}

function renderTextPane(body, doc) {
  body.innerHTML = '<div class="pane">' +
    '<div class="section-title">Extracted text (' + esc(doc.textSource || 'none') + ')</div>' +
    '<div class="text-view" id="fullText">Loading…</div>' +
    '<div style="margin-top:10px;display:flex;gap:8px">' +
    '<button class="ghost-btn" id="reOcr">Run OCR again</button>' +
    '<button class="ghost-btn" id="copyText">Copy text</button>' +
    '</div></div>';
  fetch('/api/docs/' + doc.id + '/text').then((r) => r.text()).then((t) => {
    const el = $('#fullText');
    if (el) el.textContent = t || 'No text has been extracted for this file yet.';
  }).catch(() => {});
  $('#reOcr').addEventListener('click', async () => {
    try {
      const res = await api('/docs/' + doc.id + '/ocr', { method: 'POST' });
      toast('OCR finished (' + (res.engine || 'engine') + ', ' + (res.chars || 0) + ' chars)');
      state.openDoc = await api('/docs/' + doc.id);
      renderDrawer();
      await loadDocs();
      await refreshStats();
    } catch (err) { toast(err.message, 'error'); }
  });
  $('#copyText').addEventListener('click', async () => {
    try {
      const text = await (await fetch('/api/docs/' + doc.id + '/text')).text();
      await navigator.clipboard.writeText(text);
      toast('Text copied');
    } catch (err) { toast('Could not copy', 'error'); }
  });
}

function renderAiPane(body, doc) {
  const configured = state.boot.aiConfigured;
  body.innerHTML = '<div class="pane">' +
    '<div class="ai-actions">' +
    '<button class="primary-btn" id="summarizeBtn">' + (doc.summary ? 'Summarise again' : 'Summarise') + '</button>' +
    '<button class="ghost-btn" id="enrichBtn">Fill metadata with AI</button>' +
    '</div>' +
    (configured ? '' : '<div class="error-note">AI is not configured yet. Add an API key and model in Settings. Any OpenAI-compatible endpoint works, including a local Ollama server.</div>') +
    '<div class="section-title">Summary' + (doc.ai && doc.ai.summaryAt ? ' · ' + esc(fmtDate(doc.ai.summaryAt)) : '') + '</div>' +
    '<div class="ai-box" id="summaryBox" dir="auto">' + esc(doc.summary || 'No summary yet.') + '</div>' +
    '<div class="section-title">Metadata</div>' +
    '<dl class="meta-list">' +
    '<dt>Last enrich</dt><dd>' + esc(doc.ai && doc.ai.enrichAt ? fmtDate(doc.ai.enrichAt) : 'never') + '</dd>' +
    '<dt>Model</dt><dd>' + esc((doc.ai && doc.ai.model) || state.boot.settings.ai.model || '') + '</dd>' +
    '<dt>Text sent</dt><dd>' + esc(Math.min(doc.textLen || 0, state.boot.settings.ai.maxChars || 12000).toLocaleString()) + ' characters</dd>' +
    '</dl>' +
    (doc.ai && doc.ai.error ? '<div class="error-note">' + esc(doc.ai.error) + '</div>' : '') +
    '</div>';
  $('#summarizeBtn').addEventListener('click', async (e) => {
    e.target.disabled = true;
    e.target.textContent = 'Working…';
    try {
      const res = await api('/docs/' + doc.id + '/summarize', { method: 'POST' });
      state.openDoc = res.doc || await api('/docs/' + doc.id);
      renderDrawer();
      await loadDocs();
      await refreshStats();
      toast('Summary written');
    } catch (err) {
      toast(err.message, 'error');
      e.target.disabled = false;
      e.target.textContent = 'Summarise';
    }
  });
  $('#enrichBtn').addEventListener('click', async (e) => {
    e.target.disabled = true;
    e.target.textContent = 'Working…';
    try {
      const res = await api('/docs/' + doc.id + '/enrich', { method: 'POST' });
      state.openDoc = res.doc || await api('/docs/' + doc.id);
      renderDrawer();
      await loadDocs();
      await refreshBoot();
      toast('Metadata filled');
    } catch (err) {
      toast(err.message, 'error');
      e.target.disabled = false;
      e.target.textContent = 'Fill metadata with AI';
    }
  });
}

// ---------------- modals ----------------
function openModal(opts) {
  const root = $('#modalRoot');
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  wrap.innerHTML = '<div class="modal' + (opts.wide ? ' wide' : '') + '">' +
    '<div class="modal-head"><h3>' + esc(opts.title) + '</h3><button class="icon-btn" data-close>×</button></div>' +
    '<div class="modal-body">' + opts.body + '</div>' +
    (opts.footer === null ? '' : '<div class="modal-foot">' + (opts.footer || '<button class="ghost-btn" data-close>Close</button>') + '</div>') +
    '</div>';
  root.innerHTML = '';
  root.appendChild(wrap);
  wrap.addEventListener('click', (e) => {
    if (e.target === wrap || e.target.hasAttribute('data-close')) closeModal();
  });
  return wrap;
}

function closeModal() {
  $('#modalRoot').innerHTML = '';
}

function datalists() {
  const b = state.boot || {};
  return '<datalist id="dl-corr">' + (b.correspondents || []).map((c) => '<option value="' + esc(c.name) + '">').join('') + '</datalist>' +
    '<datalist id="dl-type">' + (b.docTypes || []).map((c) => '<option value="' + esc(c.name) + '">').join('') + '</datalist>';
}

function refreshDatalists() {
  const host = document.getElementById('datalistHost');
  if (host) host.innerHTML = datalists();
}

function openRootModal() {
  const canBrowse = state.boot.platform === 'win32';
  const wrap = openModal({
    title: 'Add a folder to index',
    body: '<div class="form-row"><label>Folder path</label>' +
      '<div style="display:flex;gap:8px"><input id="rootPath" placeholder="C:\\Users\\you\\Documents" style="flex:1">' +
      (canBrowse ? '<button class="ghost-btn" id="browseBtn">Browse…</button>' : '') + '</div>' +
      '<div class="form-hint">PaperGrid reads every file in this folder and its subfolders. Your files stay where they are; nothing is uploaded anywhere.</div></div>' +
      '<div class="form-row"><label>Label (optional)</label><input id="rootLabel" placeholder="Documents"></div>',
    footer: '<button class="ghost-btn" data-close>Cancel</button><button class="primary-btn" id="rootSave">Add folder and scan</button>'
  });
  const browse = $('#browseBtn', wrap);
  if (browse) browse.addEventListener('click', async () => {
    browse.disabled = true;
    try {
      const res = await api('/pick-folder', { method: 'POST' });
      if (res.path) $('#rootPath', wrap).value = res.path;
      else if (res.unsupported) toast('Folder picker is only available on Windows; type the path instead.');
    } catch (err) { toast(err.message, 'error'); }
    browse.disabled = false;
  });
  $('#rootSave', wrap).addEventListener('click', async () => {
    const path = $('#rootPath', wrap).value.trim();
    if (!path) return toast('Enter a folder path', 'error');
    try {
      const root = await api('/roots', { method: 'POST', body: { path, label: $('#rootLabel', wrap).value.trim() } });
      closeModal();
      await refreshBoot();
      await api('/scan', { method: 'POST', body: { rootId: root.id } });
      toast('Indexing ' + root.label + '…');
      await loadDocs();
    } catch (err) { toast(err.message, 'error'); }
  });
}

function openFieldsModal() {
  const fields = state.boot.fields || [];
  const wrap = openModal({
    title: 'Fields',
    wide: true,
    body: '<div class="form-hint">Tick a field to show it in the table. Custom fields are yours to add.</div>' +
      fields.map((f) => '<div class="field-toggle"><input type="checkbox" data-fid="' + esc(f.id) + '" ' + (state.hidden.has(f.id) ? '' : 'checked') + '>' +
        '<span class="label">' + esc(f.name) + '</span><span class="type">' + esc(f.type) + '</span>' +
        (!f.builtin ? '<button class="icon-btn tiny" data-del="' + esc(f.id) + '" title="Delete field">×</button>' : '') + '</div>').join('') +
      '<div class="section-title">Add a custom field</div>' +
      '<div class="form-grid"><div class="form-row"><label>Name</label><input id="newFieldName" placeholder="Project"></div>' +
      '<div class="form-row"><label>Type</label><select id="newFieldType">' +
      ['text', 'longtext', 'number', 'date', 'select', 'checkbox', 'url'].map((t) => '<option value="' + t + '">' + t + '</option>').join('') +
      '</select></div></div><button class="ghost-btn" id="addFieldBtn">Add field</button>',
    footer: '<button class="primary-btn" data-close>Done</button>'
  });
  $$('input[data-fid]', wrap).forEach((input) => input.addEventListener('change', () => {
    if (input.checked) state.hidden.delete(input.dataset.fid);
    else state.hidden.add(input.dataset.fid);
    const view = (state.boot.views || []).find((v) => v.id === state.viewId);
    if (view) api('/views/' + view.id, { method: 'PATCH', body: { hidden: Array.from(state.hidden) } }).catch(() => {});
    renderBody();
  }));
  $$('[data-del]', wrap).forEach((btn) => btn.addEventListener('click', async () => {
    if (!confirm('Delete this field and its values?')) return;
    try {
      await api('/fields/' + btn.dataset.del, { method: 'DELETE' });
      await refreshBoot();
      closeModal();
      openFieldsModal();
      renderBody();
    } catch (err) { toast(err.message, 'error'); }
  }));
  $('#addFieldBtn', wrap).addEventListener('click', async () => {
    const name = $('#newFieldName', wrap).value.trim();
    if (!name) return toast('Name the field first', 'error');
    try {
      await api('/fields', { method: 'POST', body: { name, type: $('#newFieldType', wrap).value } });
      await refreshBoot();
      closeModal();
      openFieldsModal();
      renderBody();
    } catch (err) { toast(err.message, 'error'); }
  });
}

function openViewModal() {
  const wrap = openModal({
    title: 'New saved view',
    body: '<div class="form-row"><label>Name</label><input id="viewName" placeholder="Invoices 2026"></div>' +
      '<div class="form-row"><label>Layout</label><select id="viewLayout"><option value="grid">Grid</option><option value="kanban">Kanban</option><option value="gallery">Gallery</option></select></div>' +
      '<div class="form-hint">The view keeps the filters and sorting you have right now (' + state.filters.length + ' filter' + (state.filters.length === 1 ? '' : 's') + ').</div>',
    footer: '<button class="ghost-btn" data-close>Cancel</button><button class="primary-btn" id="viewSave">Create view</button>'
  });
  $('#viewSave', wrap).addEventListener('click', async () => {
    const name = $('#viewName', wrap).value.trim();
    if (!name) return toast('Name the view first', 'error');
    try {
      const view = await api('/views', {
        method: 'POST',
        body: { name, type: $('#viewLayout', wrap).value, filters: state.filters, sorts: state.sorts, groupBy: state.groupBy, hidden: Array.from(state.hidden) }
      });
      await refreshBoot();
      closeModal();
      applyView(view.id);
    } catch (err) { toast(err.message, 'error'); }
  });
}

function openFilterModal() {
  const fields = state.boot.fields || [];
  const ops = [['contains', 'contains'], ['is', 'is'], ['isnot', 'is not'], ['any', 'has tag'], ['empty', 'is empty'], ['notempty', 'is not empty'], ['gt', '>'], ['lt', '<'], ['after', 'after date'], ['before', 'before date']];
  const wrap = openModal({
    title: 'Add a filter',
    body: '<div class="form-grid"><div class="form-row"><label>Field</label><select id="fField">' +
      fields.map((f) => '<option value="' + esc(f.id) + '">' + esc(f.name) + '</option>').join('') + '</select></div>' +
      '<div class="form-row"><label>Condition</label><select id="fOp">' + ops.map(([v, l]) => '<option value="' + v + '">' + l + '</option>').join('') + '</select></div></div>' +
      '<div class="form-row"><label>Value</label><input id="fValue" placeholder="Value"></div>',
    footer: '<button class="ghost-btn" data-close>Cancel</button><button class="primary-btn" id="fAdd">Add filter</button>'
  });
  $('#fAdd', wrap).addEventListener('click', () => {
    const field = $('#fField', wrap).value;
    const op = $('#fOp', wrap).value;
    const value = $('#fValue', wrap).value.trim();
    if (!value && op !== 'empty' && op !== 'notempty') return toast('Enter a value', 'error');
    state.filters.push({ field, op, value });
    state.viewId = null;
    closeModal();
    renderFilterbar();
    loadDocs();
  });
}

function openSortModal() {
  const fields = state.boot.fields || [];
  const current = state.sorts[0] || { field: 'mtime', dir: 'desc' };
  const wrap = openModal({
    title: 'Sort',
    body: '<div class="form-grid"><div class="form-row"><label>Field</label><select id="sField">' +
      fields.map((f) => '<option value="' + esc(f.id) + '"' + (current.field === f.id ? ' selected' : '') + '>' + esc(f.name) + '</option>').join('') + '</select></div>' +
      '<div class="form-row"><label>Direction</label><select id="sDir"><option value="asc"' + (current.dir === 'asc' ? ' selected' : '') + '>Ascending</option><option value="desc"' + (current.dir === 'desc' ? ' selected' : '') + '>Descending</option></select></div></div>',
    footer: '<button class="ghost-btn" data-close>Cancel</button><button class="primary-btn" id="sSave">Sort</button>'
  });
  $('#sSave', wrap).addEventListener('click', () => {
    state.sorts = [{ field: $('#sField', wrap).value, dir: $('#sDir', wrap).value }];
    if (state.viewId) api('/views/' + state.viewId, { method: 'PATCH', body: { sorts: state.sorts } }).catch(() => {});
    closeModal();
    loadDocs();
  });
}

function openGroupModal() {
  const fields = state.boot.fields || [];
  const wrap = openModal({
    title: 'Group by',
    body: '<div class="form-row"><label>Field</label><select id="gField"><option value="">No grouping</option>' +
      fields.filter((f) => f.id !== 'name').map((f) => '<option value="' + esc(f.id) + '"' + (state.groupBy === f.id ? ' selected' : '') + '>' + esc(f.name) + '</option>').join('') + '</select></div>',
    footer: '<button class="ghost-btn" data-close>Cancel</button><button class="primary-btn" id="gSave">Group</button>'
  });
  $('#gSave', wrap).addEventListener('click', () => {
    state.groupBy = $('#gField', wrap).value || null;
    if (state.viewId) api('/views/' + state.viewId, { method: 'PATCH', body: { groupBy: state.groupBy } }).catch(() => {});
    closeModal();
    loadDocs();
  });
}

function embedStatusText(st) {
  if (!st || !st.enabled) return 'Off. When on, every transcript and summary is indexed as it arrives; use Build semantic index for files already in the table.';
  return st.documents + ' documents indexed (' + st.chunks + ' passages), ' + st.pending + ' waiting. Model: ' + st.model + (st.lastError ? '. Last error: ' + st.lastError : '.');
}

function openAskModal() {
  const wrap = openModal({
    title: 'Ask your documents',
    wide: true,
    body: '<div class="form-row"><label>Question (Arabic or English)</label><input id="askInput" dir="auto" placeholder="مثال: كم قيمة فاتورة شركة النور؟ / What is the notice period in the lease?"></div>' +
      '<div class="section-title">Answer</div><div class="answer-box" id="askAnswer" dir="auto">Answers use only the passages found in your indexed documents and cite them as [1], [2].</div>' +
      '<div id="askSources"></div>',
    footer: '<button class="ghost-btn" data-close>Close</button><button class="primary-btn" id="askGo">Ask</button>'
  });
  const go = async () => {
    const question = $('#askInput', wrap).value.trim();
    if (!question) return;
    $('#askAnswer', wrap).textContent = 'Searching your documents…';
    $('#askSources', wrap).innerHTML = '';
    try {
      const res = await api('/ask', { method: 'POST', body: { question } });
      $('#askAnswer', wrap).textContent = res.answer;
      $('#askSources', wrap).innerHTML = (res.sources.length ? '<div class="section-title">Sources</div>' : '') +
        res.sources.map((s) => '<button class="source-row" data-doc="' + esc(s.id) + '"><b>[' + s.n + '] ' + esc(s.name) + '</b><span>' + esc(s.quote) + '</span></button>').join('');
      wrap.querySelectorAll('[data-doc]').forEach((b) => b.addEventListener('click', async () => {
        try { state.openDoc = await api('/docs/' + b.dataset.doc); closeModal(); renderDrawer(); } catch (err) { toast(err.message, 'error'); }
      }));
    } catch (err) { $('#askAnswer', wrap).textContent = err.message; }
  };
  $('#askGo', wrap).addEventListener('click', go);
  $('#askInput', wrap).addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  $('#askInput', wrap).focus();
}

function openSettingsModal() {
  const s = state.boot.settings;
  const engines = state.boot.engines || {};
  const engineOptions = ['auto'].concat(Object.keys(engines)).map((key) => {
    const label = key === 'auto' ? 'Automatic (best available)' : engines[key].label + (engines[key].available ? '' : ' — not available');
    return '<option value="' + key + '"' + (s.ocrEngine === key ? ' selected' : '') + '>' + esc(label) + '</option>';
  }).join('');
  const wrap = openModal({
    title: 'Settings',
    wide: true,
    body: '<div class="section-title">OCR</div>' +
      '<div class="form-grid">' +
      '<div class="form-row"><label>OCR engine</label><select id="setEngine">' + engineOptions + '</select>' +
      '<div class="form-hint">' + Object.keys(engines).map((k) => esc(engines[k].label) + ': ' + (engines[k].available ? 'ready' : 'not available')).join('<br>') + '</div></div>' +
      '<div class="form-row"><label>Pages per PDF</label><input id="setOcrPages" type="number" min="1" max="20" value="' + esc(s.ocrMaxPages) + '"></div>' +
      '</div>' +
      '<div class="form-grid">' +
      '<div class="form-row"><label>Tesseract path (optional)</label><input id="setTess" value="' + esc(s.tesseractPath) + '" placeholder="C:\\Program Files\\Tesseract-OCR\\tesseract.exe"></div>' +
      '<div class="form-row"><label>Language</label><input id="setLang" value="' + esc(s.ocrLang) + '" placeholder="eng"></div>' +
      '</div>' +
      '<div class="form-row"><label>Custom OCR command (optional)</label><input id="setCli" value="' + esc(s.ocrCliTemplate) + '" placeholder="ocrmypdf {input} {output}">' +
      '<div class="form-hint">Use {input} for the image file and {output} for a text file the command should write.</div></div>' +
      '<div class="form-grid">' +
      '<div class="form-row"><label>OCR API URL (optional)</label><input id="setOcrApi" value="' + esc(s.ocrApiUrl) + '" placeholder="https://api.example.com/ocr"></div>' +
      '<div class="form-row"><label>OCR API key</label><input id="setOcrKey" type="password" value="' + esc(s.ocrApiKey) + '"></div>' +
      '</div>' +
      '<div class="section-title">Vision model OCR (Arabic + English)</div>' +
      '<label class="check-row"><input type="checkbox" id="setVlmOn" ' + (s.vlm.enabled ? 'checked' : '') + '> Read scans and photos with a vision-language model</label>' +
      '<div class="form-grid">' +
      '<div class="form-row"><label>Preset</label><select id="vlmPreset"><option value="">Choose a preset…</option>' +
      '<option value="gemini">Gemini 3.8 Flash (cloud, best accuracy, free tier)</option>' +
      '<option value="gemini-pro">Gemini 3.5 Flash-Lite (cloud, cheapest, free tier)</option>' +
      '<option value="ollama-qwen3b">Qwen2.5-VL 3B via Ollama (local, 3.2 GB, about 3 GB GPU or CPU)</option>' +
      '<option value="ollama-qwen">Qwen2.5-VL 7B via Ollama (local, needs a bigger GPU)</option>' +
      '<option value="local-custom">Other local server: LM Studio or llama.cpp (for Arabic OCR models like Qari)</option>' +
      '<option value="openrouter-qwen">Qwen2.5-VL 72B via OpenRouter (cloud)</option></select></div>' +
      '<div class="form-row"><label>Model</label><input id="setVlmModel" value="' + esc(s.vlm.model) + '" placeholder="gemini-3.8-flash"></div>' +
      '</div>' +
      '<div class="form-grid">' +
      '<div class="form-row"><label>Base URL (empty = same as AI summaries)</label><input id="setVlmUrl" value="' + esc(s.vlm.baseUrl) + '" placeholder="https://generativelanguage.googleapis.com/v1beta/openai"></div>' +
      '<div class="form-row"><label>API key (empty = same as AI summaries)</label><input id="setVlmKey" type="password" value="' + esc(s.vlm.apiKey) + '"></div>' +
      '</div>' +
      '<div class="form-hint">Page images are sent to this endpoint, so the cloud presets share your scans with that provider. The Ollama preset keeps everything on your computer. If the vision model fails, PaperGrid falls back to Tesseract on Automatic.</div>' +
      '<div class="section-title">Semantic search and Ask (embeddings)</div>' +
      '<label class="check-row"><input type="checkbox" id="setEmbOn" ' + (s.embed.enabled ? 'checked' : '') + '> Index every transcript and summary for search by meaning</label>' +
      '<div class="form-grid">' +
      '<div class="form-row"><label>Preset</label><select id="embPreset"><option value="">Choose a preset…</option>' +
      '<option value="ollama-gemma">EmbeddingGemma via Ollama (local, multilingual)</option>' +
      '<option value="ollama-bge">BGE-M3 via Ollama (local, 1.2 GB, strong Arabic)</option>' +
      '<option value="ollama-qwen3">Qwen3-Embedding 0.6B via Ollama (local, 639 MB, multilingual)</option>' +
      '<option value="gemini">Gemini embedding 2 (cloud, free tier)</option>' +
      '<option value="openai">OpenAI text-embedding-3-small (cloud)</option></select></div>' +
      '<div class="form-row"><label>Model</label><input id="setEmbModel" value="' + esc(s.embed.model) + '" placeholder="embeddinggemma"></div>' +
      '</div>' +
      '<div class="form-grid">' +
      '<div class="form-row"><label>Base URL (empty = same as AI summaries)</label><input id="setEmbUrl" value="' + esc(s.embed.baseUrl) + '" placeholder="http://127.0.0.1:11434/v1"></div>' +
      '<div class="form-row"><label>API key (empty = same as AI summaries)</label><input id="setEmbKey" type="password" value="' + esc(s.embed.apiKey) + '"></div>' +
      '</div>' +
      '<div class="form-hint" id="embStatus">' + esc(embedStatusText(state.boot.embedStats)) + '</div>' +
      '<div class="section-title">AI summaries</div>' +
      '<label class="check-row"><input type="checkbox" id="setAutoSum" ' + (s.ai.autoSummary ? 'checked' : '') + '> Write the summary automatically after each file is read</label>' +
      '<label class="check-row"><input type="checkbox" id="setAiOn" ' + (s.ai.enabled ? 'checked' : '') + '> Use an AI model for summaries and metadata</label>' +
      '<div class="form-grid">' +
      '<div class="form-row"><label>Base URL</label><input id="setAiUrl" value="' + esc(s.ai.baseUrl) + '" placeholder="https://api.openai.com/v1"></div>' +
      '<div class="form-row"><label>Model</label><input id="setAiModel" value="' + esc(s.ai.model) + '" placeholder="gpt-4o-mini"></div>' +
      '</div>' +
      '<div class="form-row"><label>API key</label><input id="setAiKey" type="password" value="' + esc(s.ai.apiKey) + '" placeholder="sk-…">' +
      '<div class="form-hint">Stored only in this computer\'s PaperGrid data folder. Works with OpenAI, OpenRouter, Gemini, LM Studio or a local Ollama server.</div></div>' +
      '<div class="form-row"><label>Characters of text sent per document</label><input id="setAiChars" type="number" min="1000" max="60000" value="' + esc(s.ai.maxChars) + '"></div>' +
      '<div class="section-title">Indexing</div>' +
      '<label class="check-row"><input type="checkbox" id="setWatch" ' + (s.watch ? 'checked' : '') + '> Watch folders and re-index when files change</label>' +
      '<label class="check-row"><input type="checkbox" id="setScanOnStart" ' + (s.scanOnStart ? 'checked' : '') + '> Scan every folder when PaperGrid starts</label>' +
      '<div class="section-title">Library and reset</div>' +
      '<div id="libBox" class="form-hint">Checking the library…</div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap;margin:8px 0"><button class="ghost-btn" id="libCheck">Count files on disk</button><button class="ghost-btn" id="libPurge">Remove missing entries</button><button class="ghost-btn" id="libRebuild">Rebuild index</button><button class="ghost-btn" id="libReset" style="color:#c0392b">Reset everything</button></div>' +
      '<div id="libConfirm"></div>' +
      '<div class="section-title">About</div>' +
      '<div id="updBox" class="upd-box"></div>' +
      '<dl class="meta-list"><dt>Version</dt><dd>' + esc(state.boot.version) + '</dd><dt>Data folder</dt><dd>' + esc(state.boot.dataDir) + '</dd><dt>Platform</dt><dd>' + esc(state.boot.platform) + '</dd></dl>',
    footer: '<button class="ghost-btn" id="testVlm">Test vision</button><button class="ghost-btn" id="testEmb">Test embeddings</button><button class="ghost-btn" id="buildIndex">Build semantic index</button><button class="ghost-btn" id="testAi">Test AI</button><button class="ghost-btn" data-close>Cancel</button><button class="primary-btn" id="saveSettings">Save</button>'
  });

  function renderHealth(h, checked) {
    const rows = (h.roots || []).map((r) => '<tr><td>' + esc(r.label) + '<div class="form-hint" style="margin:0">' + esc(r.path) + (r.exists ? '' : ' (folder not found)') + '</div></td>' +
      (checked ? '<td style="text-align:right">' + (r.onDisk || 0) + '</td>' : '') +
      '<td style="text-align:right">' + r.indexed + '</td><td style="text-align:right">' + r.missing + '</td></tr>').join('');
    let note = '';
    if (h.orphans) note += '<div>' + h.orphans + ' entries belong to a folder that was removed. Use Rebuild index to clear them.</div>';
    if (h.overlaps && h.overlaps.length) note += '<div>Folders overlap: "' + esc(h.overlaps[0].inner) + '" is inside "' + esc(h.overlaps[0].outer) + '". Remove one of them.</div>';
    $('#libBox', wrap).innerHTML = '<div><b>' + h.present + '</b> files indexed' + (h.missing ? ', <b>' + h.missing + '</b> entries whose file no longer exists (hidden)' : '') + (h.trashed ? ', ' + h.trashed + ' in trash' : '') + '.</div>' +
      (rows ? '<table style="width:100%;font-size:12px;margin-top:6px"><thead><tr><th style="text-align:left">Folder</th>' + (checked ? '<th style="text-align:right">On disk now</th>' : '') + '<th style="text-align:right">Indexed</th><th style="text-align:right">Missing</th></tr></thead><tbody>' + rows + '</tbody></table>' : '<div>No folders added.</div>') + note;
  }
  async function loadHealth(check) {
    try { renderHealth(await api(check ? '/library/check' : '/library/health', check ? { method: 'POST', body: {} } : undefined), !!check); }
    catch (err) { $('#libBox', wrap).textContent = err.message; }
  }
  loadHealth(false);
  if (window.pgUpdateBind) window.pgUpdateBind($('#updBox', wrap));
  $('#libCheck', wrap).addEventListener('click', () => { $('#libBox', wrap).textContent = 'Counting files…'; loadHealth(true); });
  $('#libPurge', wrap).addEventListener('click', async () => {
    try {
      const r = await api('/library/purge-missing', { method: 'POST', body: {} });
      toast(r.removed + ' stale entries removed. Your files were not touched.');
      renderHealth(r.health, false);
      await refreshBoot(); loadDocs();
    } catch (err) { toast(err.message, 'error'); }
  });
  function askReset(mode) {
    const everything = mode === 'everything';
    $('#libConfirm', wrap).innerHTML = '<div class="form-row" style="border:1px solid #c0392b;border-radius:10px;padding:10px"><div class="form-hint" style="margin:0 0 6px">' +
      (everything
        ? '<b>This erases everything PaperGrid stores, including the version history of every file and all metadata (tags, correspondents, document types, notes, alarms).</b> It also wipes your folders list, rules, views, settings and API keys. Your own files are never deleted. Files in PaperGrid trash go back to where they were. This cannot be undone unless you back up first.'
        : 'Rebuild re-reads your files and refreshes the search index. Version history, tags, correspondents, types, notes and alarms are kept for every file that still exists. Entries for deleted files or removed folders are dropped.') +
      ' Type RESET to continue.</div>' +
      (everything ? '<label style="display:flex;gap:6px;align-items:center;margin:0 0 8px"><input type="checkbox" id="libBackup" checked> Back up PaperGrid data first (database, text and version history)</label>' : '') +
      '<div style="display:flex;gap:8px"><input id="libWord" placeholder="RESET" style="flex:1"><button class="primary-btn" id="libGo">' + (everything ? 'Reset everything' : 'Rebuild index') + '</button></div></div>';
    $('#libGo', wrap).addEventListener('click', async () => {
      const send = (extra) => api('/library/reset', { method: 'POST', body: Object.assign({ mode, confirm: $('#libWord', wrap).value.trim(), backupFirst: everything && $('#libBackup', wrap).checked }, extra || {}) });
      try {
        let r;
        try {
          r = await send();
        } catch (err) {
          const stuck = err.body && err.body.leftInTrash;
          if (!stuck || !stuck.length) throw err;
          const list = stuck.map((s) => s.name || s).join(', ');
          if (!confirm(stuck.length + ' trashed files could not be put back (' + list + '). Nothing was reset. Reset anyway? They stay in ' + err.body.trashFolder + ' but their records are lost.')) return;
          r = await send({ discardStuck: true, backupFirst: false });
        }
        if (r.backupFolder) toast('Backup saved to ' + r.backupFolder);
        if (r.leftInTrash && r.leftInTrash.length) toast(r.leftInTrash.length + ' trashed files could not be put back. They are in ' + r.trashFolder, 'error');
        closeModal();
        if (everything) { toast('Everything was reset. Reloading…'); setTimeout(() => location.reload(), 600); return; }
        await refreshBoot(); loadDocs();
        const scan = await api('/scan', { method: 'POST', body: {} }).catch(() => null);
        toast(scan ? 'Index rebuilt. Version history and labels kept. Rescanning now.' : 'Index rebuilt. Version history and labels kept.');
      } catch (err) { toast(err.message, 'error'); }
    });
  }
  $('#libRebuild', wrap).addEventListener('click', () => askReset('index'));
  $('#libReset', wrap).addEventListener('click', () => askReset('everything'));

  $('#testAi', wrap).addEventListener('click', async () => {
    const body = {
      ai: {
        enabled: $('#setAiOn', wrap).checked,
        baseUrl: $('#setAiUrl', wrap).value.trim(),
        apiKey: $('#setAiKey', wrap).value,
        model: $('#setAiModel', wrap).value.trim()
      }
    };
    try {
      await api('/settings', { method: 'PATCH', body });
      const res = await api('/settings/test-ai', { method: 'POST' });
      toast('AI replied: ' + (res.reply || 'ok'));
    } catch (err) { toast(err.message, 'error'); }
  });

  const presets = {
    vlm: {
      'gemini': { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.8-flash' },
      'gemini-pro': { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.5-flash-lite' },
      'ollama-qwen3b': { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5vl:3b' },
      'local-custom': { baseUrl: 'http://127.0.0.1:1234/v1', model: '' },
      'ollama-qwen': { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5vl:7b' },
      'openrouter-qwen': { baseUrl: 'https://openrouter.ai/api/v1', model: 'qwen/qwen2.5-vl-72b-instruct' }
    },
    emb: {
      'ollama-gemma': { baseUrl: 'http://127.0.0.1:11434/v1', model: 'embeddinggemma' },
      'ollama-bge': { baseUrl: 'http://127.0.0.1:11434/v1', model: 'bge-m3' },
      'ollama-qwen3': { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3-embedding:0.6b' },
      'gemini': { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-embedding-2' },
      'openai': { baseUrl: 'https://api.openai.com/v1', model: 'text-embedding-3-small' }
    }
  };
  $('#vlmPreset', wrap).addEventListener('change', (e) => {
    const p = presets.vlm[e.target.value];
    if (!p) return;
    $('#setVlmUrl', wrap).value = p.baseUrl; $('#setVlmModel', wrap).value = p.model; $('#setVlmOn', wrap).checked = true;
    toast('Preset filled in. Add an API key if it is a cloud model, then press Test vision.');
  });
  $('#embPreset', wrap).addEventListener('change', (e) => {
    const p = presets.emb[e.target.value];
    if (!p) return;
    $('#setEmbUrl', wrap).value = p.baseUrl; $('#setEmbModel', wrap).value = p.model; $('#setEmbOn', wrap).checked = true;
    toast('Preset filled in. For Ollama run "ollama pull embeddinggemma" first.');
  });
  function modelBody() {
    return {
      vlm: { enabled: $('#setVlmOn', wrap).checked, baseUrl: $('#setVlmUrl', wrap).value.trim(), apiKey: $('#setVlmKey', wrap).value, model: $('#setVlmModel', wrap).value.trim() },
      embed: { enabled: $('#setEmbOn', wrap).checked, baseUrl: $('#setEmbUrl', wrap).value.trim(), apiKey: $('#setEmbKey', wrap).value, model: $('#setEmbModel', wrap).value.trim() }
    };
  }
  $('#testVlm', wrap).addEventListener('click', async () => {
    try {
      await api('/settings', { method: 'PATCH', body: Object.assign(modelBody(), { ai: { baseUrl: $('#setAiUrl', wrap).value.trim(), apiKey: $('#setAiKey', wrap).value } }) });
      const res = await api('/settings/test-vlm', { method: 'POST' });
      toast('Vision model works (' + res.model + ')');
    } catch (err) { toast(err.message, 'error'); }
  });
  $('#testEmb', wrap).addEventListener('click', async () => {
    try {
      await api('/settings', { method: 'PATCH', body: Object.assign(modelBody(), { ai: { baseUrl: $('#setAiUrl', wrap).value.trim(), apiKey: $('#setAiKey', wrap).value } }) });
      const res = await api('/settings/test-embed', { method: 'POST' });
      toast('Embeddings work (' + res.model + ', ' + res.dimensions + ' dimensions)');
    } catch (err) { toast(err.message, 'error'); }
  });
  $('#buildIndex', wrap).addEventListener('click', async () => {
    try {
      await api('/settings', { method: 'PATCH', body: Object.assign(modelBody(), { ai: { baseUrl: $('#setAiUrl', wrap).value.trim(), apiKey: $('#setAiKey', wrap).value } }) });
      await api('/batch/embed', { method: 'POST', body: {} });
      toast('Building the semantic index. Progress shows in the status bar.');
    } catch (err) { toast(err.message, 'error'); }
  });

  $('#saveSettings', wrap).addEventListener('click', async () => {
    const body = {
      vlm: modelBody().vlm,
      embed: modelBody().embed,
      ocrEngine: $('#setEngine', wrap).value,
      ocrMaxPages: Number($('#setOcrPages', wrap).value) || 3,
      tesseractPath: $('#setTess', wrap).value.trim(),
      ocrLang: $('#setLang', wrap).value.trim() || 'eng',
      ocrCliTemplate: $('#setCli', wrap).value.trim(),
      ocrApiUrl: $('#setOcrApi', wrap).value.trim(),
      ocrApiKey: $('#setOcrKey', wrap).value,
      watch: $('#setWatch', wrap).checked,
      scanOnStart: $('#setScanOnStart', wrap).checked,
      ai: {
        enabled: $('#setAiOn', wrap).checked,
        baseUrl: $('#setAiUrl', wrap).value.trim(),
        apiKey: $('#setAiKey', wrap).value,
        model: $('#setAiModel', wrap).value.trim(),
        maxChars: Number($('#setAiChars', wrap).value) || 12000,
        autoSummary: $('#setAutoSum', wrap).checked
      }
    };
    try {
      await api('/settings', { method: 'PATCH', body });
      closeModal();
      await refreshBoot();
      toast('Settings saved');
    } catch (err) { toast(err.message, 'error'); }
  });
}

// ---------------- bulk ----------------
async function bulkAction(kind) {
  const ids = Array.from(state.selected);
  if (!ids.length) return;
  try {
    if (kind === 'clear') {
      state.selected.clear();
      renderFilterbar();
      renderTable();
      return;
    }
    if (kind === 'rename') return window.v12Rename(ids);
    if (kind === 'rules') return window.v12ApplyRules(ids);
    if (kind === 'tag') {
      const value = prompt('Add a tag to ' + ids.length + ' document(s)');
      if (!value) return;
      await api('/docs/bulk', { method: 'POST', body: { ids, addTags: [value] } });
      toast('Tag added');
    } else if (kind === 'correspondent') {
      const value = prompt('Set correspondent for ' + ids.length + ' document(s)');
      if (!value) return;
      await api('/docs/bulk', { method: 'POST', body: { ids, patch: { correspondent: value } } });
      toast('Correspondent set');
    } else if (kind === 'type') {
      const value = prompt('Set doc type for ' + ids.length + ' document(s)');
      if (!value) return;
      await api('/docs/bulk', { method: 'POST', body: { ids, patch: { docType: value } } });
      toast('Doc type set');
    } else if (kind === 'ocr') {
      toast('Running OCR on ' + ids.length + ' document(s)…');
      for (const id of ids) {
        try { await api('/docs/' + id + '/ocr', { method: 'POST' }); } catch (err) { /* keep going */ }
      }
      toast('OCR finished');
    } else if (kind === 'summarize') {
      toast('Summarising ' + ids.length + ' document(s)…');
      for (const id of ids) {
        try { await api('/docs/' + id + '/summarize', { method: 'POST' }); } catch (err) { /* keep going */ }
      }
      toast('Summaries finished');
    } else if (kind === 'trash') {
      if (!confirm('Move ' + ids.length + ' file(s) to the PaperGrid trash?')) return;
      for (const id of ids) {
        try { await api('/docs/' + id + '/trash', { method: 'POST' }); } catch (err) { /* keep going */ }
      }
      toast('Moved to trash');
    }
    state.selected.clear();
    await loadDocs();
    await refreshBoot();
  } catch (err) { toast(err.message, 'error'); }
}

// ---------------- start ----------------
function startApp() {
  const lists = document.createElement('div');
  lists.id = 'datalistHost';
  document.body.appendChild(lists);
  boot().catch((err) => {
    const wrap = document.createElement('div');
    wrap.className = 'empty';
    wrap.innerHTML = '<h2>PaperGrid could not load</h2><p>' + esc(err.message) + '</p>';
    document.body.innerHTML = '';
    document.body.appendChild(wrap);
  });
}

window.addEventListener('error', (event) => {
  try { toast('Page error: ' + (event.message || 'unknown'), 'error'); } catch (e) { /* ignore */ }
});

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startApp);
else startApp();
