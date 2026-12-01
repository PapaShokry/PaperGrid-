'use strict';
/** Top bar, toolbar and global event bindings. */

// ---------------- chrome events ----------------
/** Wires every static control in the page chrome. */
function bindChrome() {
  bindSidebarClicks();
  bindSearch();
  bindToolbar();
  bindKeyboard();
  bindTransfers();
  bindIndexUi();
  bindFolderTreeKeys();
}

/** Sidebar clicks: primary navigation, saved views, tags, correspondents, types and folders. */
function bindSidebarClicks() {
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
  $('#folderTree').addEventListener('click', (e) => {
    const caret = e.target.closest('[data-toggle]');
    if (caret) {
      const set = loadFolderOpen();
      const p = caret.dataset.toggle;
      if (set.has(p)) set.delete(p); else set.add(p);
      saveFolderOpen();
      renderFolderTree();
      e.stopPropagation();
      return;
    }
    const btn = e.target.closest('[data-folder]');
    if (!btn) return;
    state.folderPath = btn.dataset.folder || '';
    renderFolderTree();
    loadDocs();
  });
  $('#rootsList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-root]');
    if (!btn) return;
    state.rootId = state.rootId === btn.dataset.root ? null : btn.dataset.root;
    state.folderPath = '';
    state.folderTree = [];
    renderSidebar();
    loadFolderTree();
    renderFilterbar();
    loadDocs();
  });
}

/** Search box, search mode, Ask and clear button. */
function bindSearch() {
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
}

/** Toolbar buttons: view type, scan, fields, settings, new tag and theme. */
function bindToolbar() {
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
    const name = await askText('New tag', 'Tag name', { placeholder: 'invoice' });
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
}

/** Global keyboard shortcuts: "/" or Ctrl/Cmd+F focuses search, Escape closes the top layer. */
function bindKeyboard() {
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && !/input|textarea|select/i.test(document.activeElement.tagName)) {
      e.preventDefault();
      $('#searchInput').focus();
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault();
      const box = $('#searchInput');
      box.focus();
      box.select();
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
