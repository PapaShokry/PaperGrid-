'use strict';
/** Sidebar navigation, registries and saved views. */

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
  renderFolderTree();
  if (typeof renderNeedsNav === 'function') renderNeedsNav();
}

/** Nested folders of the selected watched folder, so you can move between them. */
function folderOpenKey() { return 'pg.folderOpen.' + (state.rootId || ''); }
function loadFolderOpen() {
  if (state.folderOpen && state.folderOpenRoot === state.rootId) return state.folderOpen;
  let saved = [];
  try { saved = JSON.parse(localStorage.getItem(folderOpenKey()) || '[]'); } catch (e) { saved = []; }
  state.folderOpenRoot = state.rootId;
  return (state.folderOpen = new Set(Array.isArray(saved) ? saved : []));
}
function saveFolderOpen() {
  try { localStorage.setItem(folderOpenKey(), JSON.stringify(Array.from(state.folderOpen || []))); } catch (e) { /* private mode */ }
}

function renderFolderTree() {
  const host = $('#folderTree');
  if (!host) return;
  const tree = state.folderTree || [];
  if (!state.rootId || !tree.length) { host.innerHTML = state.rootId ? '<div class="tree-tools"><button class="tree-tool" data-newfolder title="New folder">+ New folder</button></div>' : ''; return; }
  const open = loadFolderOpen();
  const cur = state.folderPath || '';
  // A selected folder is always visible: open its ancestors.
  const curParts = cur ? cur.split('/') : [];
  for (let i = 1; i < curParts.length; i++) open.add(curParts.slice(0, i).join('/'));
  const visible = tree.filter((f) => {
    const parts = f.path.split('/');
    if (parts.length === 1) return true;
    for (let i = 1; i < parts.length; i++) if (!open.has(parts.slice(0, i).join('/'))) return false;
    return true;
  });
  const hasKids = (p) => tree.some((f) => f.path.startsWith(p + '/'));
  const rootCount = tree.filter((f) => f.path.indexOf('/') === -1).reduce((n, f) => n + (f.count || 0), 0);
  host.innerHTML = '<div class="tree-tools"><button class="tree-tool" data-treeall="expand" title="Expand all">Expand</button><button class="tree-tool" data-treeall="collapse" title="Collapse all">Collapse</button><button class="tree-tool" data-newfolder title="New folder">+ New folder</button></div>' +
    '<div role="tree" aria-label="Folders">' +
    '<button role="treeitem" class="side-item tree-item' + (cur ? '' : ' active') + '" data-folder="" aria-selected="' + (!cur) + '" style="padding-left:14px"><span class="label">All files</span></button>' +
    visible.map((f) => {
      const parts = f.path.split('/');
      const kids = hasKids(f.path);
      return '<button role="treeitem" class="side-item tree-item' + (cur === f.path ? ' active' : '') + '" data-folder="' + esc(f.path) + '" aria-selected="' + (cur === f.path) + '"' + (kids ? ' aria-expanded="' + open.has(f.path) + '"' : '') + ' style="padding-left:' + (14 + parts.length * 12) + 'px">' +
        (kids ? '<span class="tree-caret" data-toggle="' + esc(f.path) + '">' + (open.has(f.path) ? '\u25be' : '\u25b8') + '</span>' : '<span class="tree-caret"></span>') +
        '<span class="label" title="' + esc(f.path) + '" dir="auto">' + esc(parts[parts.length - 1]) + '</span><span class="num">' + f.count + '</span></button>';
    }).join('') + '</div>';
}

/** Arrow keys walk the tree: Up/Down move, Right opens, Left closes, Enter opens the folder's files. */
function bindFolderTreeKeys() {
  const host = $('#folderTree');
  if (!host) return;
  host.addEventListener('keydown', (e) => {
    const item = e.target.closest && e.target.closest('[data-folder]');
    if (!item || !['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft'].includes(e.key)) return;
    const items = Array.from(host.querySelectorAll('[data-folder]'));
    const i = items.indexOf(item);
    const path = item.dataset.folder;
    const open = loadFolderOpen();
    if (e.key === 'ArrowDown' && items[i + 1]) items[i + 1].focus();
    else if (e.key === 'ArrowUp' && items[i - 1]) items[i - 1].focus();
    else if (e.key === 'ArrowRight' && path && item.hasAttribute('aria-expanded') && !open.has(path)) { open.add(path); saveFolderOpen(); renderFolderTree(); host.querySelector('[data-folder="' + CSS.escape(path) + '"]').focus(); }
    else if (e.key === 'ArrowLeft' && path) {
      if (open.has(path)) { open.delete(path); saveFolderOpen(); renderFolderTree(); host.querySelector('[data-folder="' + CSS.escape(path) + '"]').focus(); }
      else { const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''; const up = host.querySelector('[data-folder="' + CSS.escape(parent) + '"]'); if (up) up.focus(); }
    } else return;
    e.preventDefault();
  });
}

async function loadFolderTree() {
  if (!state.rootId) { state.folderTree = []; renderFolderTree(); return; }
  try { state.folderTree = (await api('/folders?rootId=' + encodeURIComponent(state.rootId))).folders; } catch (e) { state.folderTree = []; }
  renderFolderTree();
}
