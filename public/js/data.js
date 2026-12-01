'use strict';
/** Document table, filters, sorting, cell editing and grouping. */

// ---------------- data ----------------
let loadSeq = 0;
async function loadDocs() {
  // A slower, older request must never overwrite the answer to what is typed now.
  const seq = ++loadSeq;
  state.loading = true;
  renderStatus();
  const params = new URLSearchParams();
  if (state.q) params.set('q', state.q);
  if (state.q && state.mode !== 'keyword') params.set('mode', state.mode);
  if (state.filters.length) params.set('filters', JSON.stringify(state.filters));
  if (state.sorts.length) params.set('sorts', JSON.stringify(state.sorts));
  if (state.groupBy) params.set('groupBy', state.groupBy);
  if (state.rootId) params.set('rootId', state.rootId);
  if (state.rootId && state.folderPath) params.set('folder', state.folderPath);
  params.set('limit', '500');
  state.renderCount = 80;
  try {
    const result = await api('/docs?' + params.toString());
    if (seq !== loadSeq) return;
    state.docs = result.docs || [];
    state.total = result.total || 0;
    if (state.needFilter) { state.docs = state.docs.filter((d) => state.needFilter.ids.has(d.id)); state.total = state.docs.length; }
    state.searchNote = result.note || null;
    if (state.searchNote && state.searchNote !== state.lastNote) toast(state.searchNote, 'error');
    state.lastNote = state.searchNote;
    state.groupKeys = result.groupKeys || null;
    if (state.openDoc) {
      const fresh = state.docs.find((d) => d.id === state.openDoc.id);
      if (fresh) state.openDoc = Object.assign({}, state.openDoc, fresh);
    }
  } catch (err) {
    if (seq !== loadSeq) return;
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
  if (state.needFilter) parts.push('<span class="filter-chip">Showing files that need <b>' + (state.needFilter.kind === 'ocr' ? 'OCR' : 'an AI summary') + '</b><button data-needclear title="Show everything again">\u00d7</button></span>');
  if (state.clip && state.clip.ids.length) {
    parts.push('<span class="filter-chip clip-chip"><b>' + state.clip.ids.length + ' ' + (state.clip.mode === 'cut' ? 'cut' : 'copied') + '</b>' +
      '<button data-paste title="Ctrl+V">Paste here</button><button data-clipclear title="Forget it">\u00d7</button></span>');
  }
  if (state.selected.size) {
    parts.push('<span class="filter-chip" style="border-color:var(--accent);color:var(--accent-text);background:var(--accent-soft)"><b>' + state.selected.size + ' selected</b></span>');
    parts.push('<button class="filter-add" data-bulk="tag">Tag</button>');
    parts.push('<button class="filter-add" data-bulk="correspondent">Correspondent</button>');
    parts.push('<button class="filter-add" data-bulk="type">Doc type</button>');
    parts.push('<button class="filter-add" data-bulk="ocr">Run OCR</button>');
    parts.push('<button class="filter-add" data-bulk="summarize">Summarise</button>');
    parts.push('<button class="filter-add" data-bulk="cut" title="Ctrl+X">Cut</button>');
    parts.push('<button class="filter-add" data-bulk="copy" title="Ctrl+C">Copy</button>');
    parts.push('<button class="filter-add" data-bulk="moveto">Move to\u2026</button>');
    parts.push('<button class="filter-add" data-bulk="copyto">Copy to\u2026</button>');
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

// Content-match snippet: FTS marks hits with [brackets]. Escape the whole text first, then turn the markers into <mark>.
function snippetHtml(doc) {
  if (!state.q || typeof doc.snippet !== 'string') return '';
  const text = doc.snippet.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const html = esc(text).replace(/\[([^\[\]]+)\]/g, '<mark>$1</mark>');
  return '<span class="doc-snippet" dir="auto">' + html + '</span>';
}

function cellHtml(doc, field) {
  const value = getVal(doc, field.id);
  switch (field.id) {
    case 'name':
      return '<div class="doc-name row-open">' + fileIcon(doc) + '<span class="name-col"><span class="name">' + esc(doc.name) + '</span>' + snippetHtml(doc) + '</span></div>';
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
    return '<th data-field="' + esc(f.id) + '" draggable="true" style="width:' + (f.width || 160) + 'px"><div class="th-inner">' +
      '<span>' + esc(f.name) + '</span>' +
      '<span class="th-type">' + esc(f.type === 'longtext' ? 'text' : f.type) + '</span>' +
      (sort ? '<span class="sort-mark">' + (sort.dir === 'asc' ? '↑' : '↓') + '</span>' : '') +
      '</div><span class="col-resize" data-resize="' + esc(f.id) + '" title="Drag to resize"></span></th>';
  }).join('');
  const tableWidth = 36 + fields.reduce((n, f) => n + (f.width || 160), 0);

  const rows = [];
  let lastGroup = '\u0000';
  // Only the first rows are drawn; more are added while scrolling, so a big library opens instantly.
  const shown = state.docs.slice(0, state.renderCount || 80);
  for (const doc of shown) {
    if (state.groupBy) {
      const key = String(getVal(doc, state.groupBy) ?? '');
      if (key !== lastGroup) {
        lastGroup = key;
        rows.push('<tr class="group-row"><td colspan="' + (fields.length + 1) + '" style="background:var(--panel-2);font-weight:600;font-size:11.5px;color:var(--muted);height:30px;padding:0 10px;border-bottom:1px solid var(--border)">' + esc(key || 'No value') + '</td></tr>');
      }
    }
    const selected = state.selected.has(doc.id);
    const isCut = state.clip && state.clip.mode === 'cut' && state.clip.ids.includes(doc.id);
    rows.push('<tr data-id="' + doc.id + '" draggable="true" class="' + (selected ? 'selected' : '') + (doc.missing ? ' missing' : '') + (isCut ? ' is-cut' : '') + '">' +
      '<td class="col-check"><div class="cell-inner"><input type="checkbox" class="row-check" ' + (selected ? 'checked' : '') + '></div></td>' +
      fields.map((f) => '<td class="cell" data-field="' + esc(f.id) + '"><div class="cell-inner">' + cellHtml(doc, f) + '</div></td>').join('') +
      '</tr>');
  }

  const table = '<table class="grid" style="table-layout:fixed;width:' + tableWidth + 'px"><thead><tr><th class="col-check"><div class="cell-inner"><input type="checkbox" id="checkAll"></div></th>' + head + '</tr></thead><tbody>' + rows.join('') + '</tbody></table>';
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

  bindRowEvents();
  bindRowScroll();
  bindColumnDrag();

  $$('#tablewrap thead th[data-field]').forEach((th) => {
    th.addEventListener('click', () => {
      if (Date.now() - (state.colGestureAt || 0) < 300) return; // a resize or drag just ended, not a sort click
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

/** Saves a column width or position change to the server and keeps the local copy in step. */
function saveFieldPatch(id, patch) {
  const f = (state.boot.fields || []).find((x) => x.id === id);
  if (f) Object.assign(f, patch);
  return api('/fields/' + encodeURIComponent(id), { method: 'PATCH', body: patch }).catch((err) => toast(err.message, 'error'));
}

/** Moves a column next to another one and renumbers every field's order so the new layout is kept. */
function moveColumn(dragId, targetId, after) {
  const all = (state.boot.fields || []).slice().sort((a, b) => (a.order || 0) - (b.order || 0));
  const from = all.findIndex((f) => f.id === dragId);
  if (from < 0 || dragId === targetId) return;
  const [moved] = all.splice(from, 1);
  const to = all.findIndex((f) => f.id === targetId);
  if (to < 0) return;
  all.splice(after ? to + 1 : to, 0, moved);
  const saves = [];
  all.forEach((f, i) => { const order = (i + 1) * 10; if (f.order !== order) saves.push(saveFieldPatch(f.id, { order })); });
  renderTable();
  return Promise.all(saves);
}

/** Notion-style header: drag the right edge to resize, drag a header to move the column. */
function bindColumnDrag() {
  const head = $('#tablewrap thead');
  if (!head) return;
  let dragId = null;
  const clear = () => $$('#tablewrap th.drop-before, #tablewrap th.drop-after, #tablewrap th.dragging').forEach((el) => el.classList.remove('drop-before', 'drop-after', 'dragging'));

  head.addEventListener('pointerdown', (e) => {
    const handle = e.target.closest('.col-resize');
    if (!handle) return;
    e.preventDefault();
    e.stopPropagation();
    const th = handle.closest('th');
    const id = handle.dataset.resize;
    const startX = e.clientX;
    const startW = th.getBoundingClientRect().width;
    const table = th.closest('table');
    const startTable = table.getBoundingClientRect().width;
    let width = startW;
    th.draggable = false;
    handle.setPointerCapture(e.pointerId);
    const move = (ev) => {
      width = Math.max(60, Math.min(900, Math.round(startW + ev.clientX - startX)));
      th.style.width = width + 'px';
      table.style.width = Math.round(startTable + width - startW) + 'px';
    };
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      th.draggable = true;
      state.colGestureAt = Date.now();
      if (Math.abs(width - startW) >= 1) saveFieldPatch(id, { width });
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  });
  head.addEventListener('click', (e) => { if (e.target.closest('.col-resize')) e.stopPropagation(); }, true);

  head.addEventListener('dragstart', (e) => {
    const th = e.target.closest && e.target.closest('th[data-field]');
    if (!th) return;
    dragId = th.dataset.field;
    th.classList.add('dragging');
    if (e.dataTransfer) { e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', dragId); } catch (err) { /* ignore */ } }
  });
  head.addEventListener('dragover', (e) => {
    const th = e.target.closest && e.target.closest('th[data-field]');
    if (!dragId || !th || th.dataset.field === dragId) return;
    e.preventDefault();
    const r = th.getBoundingClientRect();
    const after = e.clientX > r.left + r.width / 2;
    $$('#tablewrap th.drop-before, #tablewrap th.drop-after').forEach((el) => el.classList.remove('drop-before', 'drop-after'));
    th.classList.add(after ? 'drop-after' : 'drop-before');
  });
  head.addEventListener('drop', (e) => {
    const th = e.target.closest && e.target.closest('th[data-field]');
    if (!dragId || !th) return;
    e.preventDefault();
    const r = th.getBoundingClientRect();
    const id = dragId;
    dragId = null;
    state.colGestureAt = Date.now();
    moveColumn(id, th.dataset.field, e.clientX > r.left + r.width / 2);
  });
  head.addEventListener('dragend', () => { dragId = null; state.colGestureAt = Date.now(); clear(); });
}

/** One set of listeners on the table body handles every row (checkbox, open drawer, edit cell). */
function bindRowEvents() {
  const body = $('#tablewrap tbody');
  if (!body) return;
  const docFor = (tr) => state.docs.find((d) => d.id === tr.dataset.id);
  body.addEventListener('change', (e) => {
    const box = e.target.closest('.row-check');
    const tr = box && box.closest('tr[data-id]');
    if (!tr) return;
    if (box.checked) state.selected.add(tr.dataset.id); else state.selected.delete(tr.dataset.id);
    tr.classList.toggle('selected', box.checked);
    renderFilterbar();
  });
  body.addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr || e.target.closest('.row-check') || e.target.closest('input')) return;
    const doc = docFor(tr);
    if (!doc) return;
    const cell = e.target.closest('td.cell');
    if (cell && cell.dataset.field !== 'name' && !e.target.closest('.row-open')) { startCellEdit(cell, doc, cell.dataset.field); return; }
    openDrawer(doc);
  });
  body.addEventListener('dblclick', (e) => {
    const nameCell = e.target.closest('td[data-field="name"]');
    const tr = nameCell && nameCell.closest('tr[data-id]');
    const doc = tr && docFor(tr);
    if (doc) { e.stopPropagation(); startCellEdit(nameCell, doc, 'name'); }
  });
}

/** Draws 80 more rows when the user scrolls near the bottom of what is shown. */
function bindRowScroll() {
  const wrap = $('#tablewrap');
  if (!wrap || wrap._pgScroll) return;
  wrap._pgScroll = true;
  wrap.addEventListener('scroll', () => {
    if ((state.renderCount || 80) >= state.docs.length) return;
    if (wrap.scrollTop + wrap.clientHeight < wrap.scrollHeight - 500) return;
    const top = wrap.scrollTop;
    state.renderCount = (state.renderCount || 80) + 80;
    renderTable();
    wrap.scrollTop = top;
  }, { passive: true });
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
    const ix = state.indexStatus && state.indexStatus.text;
    left.textContent = state.loading ? 'Loading…' : (ix && ix.pending ? 'Indexing text: ' + ix.pending + ' left (search already works)' : 'Ready');
    right.innerHTML = '<span>' + (s.documents || 0) + ' documents</span>' + (s.missing ? '<span title="Entries whose file is gone. Settings > Library and reset > Remove missing entries">' + s.missing + ' missing</span>' : '') + '<span>' + fmtBytes(s.totalSize || 0) + '</span>' +
      (typeof indexStatusHtml === 'function' && indexStatusHtml() || ('<span>' + (s.ocrPending || 0) + ' to OCR</span><span>' + (s.aiMissing || 0) + ' without summary</span>')) +
      (s.lastScanAt ? '<span>Last scan ' + esc(fmtDate(s.lastScanAt)) + '</span>' : '');
  }
}
