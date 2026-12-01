'use strict';
/** Cut, copy and move files between folders: confirm dialog with a dry-run list, undo, drag and drop. */

function pgDocById(id) { return (state.docs || []).find((d) => d.id === id); }
function pgSelectedIds() { return Array.from(state.selected || []); }
function pgEditing() { return /input|textarea|select/i.test(document.activeElement.tagName) || document.activeElement.isContentEditable; }

/** The watched folder file operations apply to: the open one, or the only one there is. */
function pgTargetRoot() {
  if (state.rootId) return state.rootId;
  const roots = (state.boot && state.boot.roots) || [];
  return roots.length === 1 ? roots[0].id : null;
}

async function pgEnsureTree() {
  const rootId = pgTargetRoot();
  if (!rootId) { toast('Open one watched folder first to choose where files go.', 'error'); return null; }
  if (state.rootId !== rootId || !(state.folderTree || []).length) {
    try { return { rootId, folders: (await api('/folders?rootId=' + encodeURIComponent(rootId))).folders || [] }; } catch (e) { return { rootId, folders: [] }; }
  }
  return { rootId, folders: state.folderTree };
}

function pgSetClip(mode) {
  const ids = pgSelectedIds();
  if (!ids.length) { toast('Select files first.', 'error'); return; }
  state.clip = { mode, ids };
  toast((mode === 'cut' ? 'Cut ' : 'Copied ') + ids.length + ' file' + (ids.length === 1 ? '' : 's') + '. Open a folder and press Ctrl+V or Paste.');
  renderFilterbar();
  renderTable();
}

function pgClearClip() { state.clip = null; renderFilterbar(); renderTable(); }

/** A folder chooser. Resolves to a folder path ('' is the top of the watched folder) or null. */
function pgPickFolder(title, rootId, folders) {
  return new Promise((resolve) => {
    let chosen = state.folderPath || '';
    let settled = false;
    const finish = (v) => { if (settled) return; settled = true; closeModal(); resolve(v); };
    const body = () => '<div class="pick-list" id="pickList">' +
      '<button class="pick-item' + (chosen === '' ? ' active' : '') + '" data-pick="">Top of the watched folder</button>' +
      folders.map((f) => {
        const depth = f.path.split('/').length;
        return '<button class="pick-item' + (chosen === f.path ? ' active' : '') + '" data-pick="' + esc(f.path) + '" style="padding-inline-start:' + (10 + depth * 14) + 'px">' + esc(f.path.split('/').pop()) + '</button>';
      }).join('') + '</div>';
    const wrap = openModal({ title, body: body(),
      footer: '<button class="ghost-btn" id="pickNew">New folder…</button><span style="flex:1"></span><button class="ghost-btn" data-close>Cancel</button><button class="primary-btn" id="pickOk">Choose</button>' });
    const redraw = () => { $('.modal-body', wrap).innerHTML = body(); };
    wrap.addEventListener('click', async (e) => {
      const item = e.target.closest('[data-pick]');
      if (item) { chosen = item.dataset.pick; redraw(); return; }
      if (e.target.id === 'pickOk') finish(chosen);
      if (e.target.id === 'pickNew') {
        const name = await askText('New folder', 'Folder name' + (chosen ? ' inside ' + chosen : ''), { placeholder: 'Invoices 2026' });
        if (!name) return;
        const rel = (chosen ? chosen + '/' : '') + name;
        try {
          await api('/folders/create', { method: 'POST', body: { rootId, path: rel } });
          folders.push({ path: rel, count: 0 });
          folders.sort((a, b) => a.path.localeCompare(b.path));
          chosen = rel;
        } catch (err) { toast(err.message, 'error'); }
        // askText closed the dialog; reopen the chooser with the new folder selected.
        const again = await pgPickFolder(title, rootId, folders);
        settled = true; resolve(again);
      }
    });
    wrap.addEventListener('click', (e) => { if (e.target === wrap || e.target.hasAttribute('data-close')) finish(null); });
  });
}

function pgStatusLabel(s) {
  return { ok: 'ready', exists: 'name taken', same: 'already here', missing: 'file missing', 'outside-root': 'other watched folder' }[s] || s;
}

/** The confirm step: lists every file and where it lands, then applies only after the user says so. */
async function pgTransfer(op, ids, destFolder) {
  const rootId = pgTargetRoot();
  // Files that live in another watched folder keep their own folder tree, so they are left out here.
  const usable = ids.filter((id) => { const d = pgDocById(id); return !d || !rootId || !d.rootId || d.rootId === rootId; });
  const leftOut = ids.length - usable.length;
  if (!usable.length) { toast('Those files are in a different watched folder. Open theirs to move them.', 'error'); return; }
  let policy = 'skip';
  const verb = op === 'copy' ? 'Copy' : 'Move';
  const plan = async () => api('/files/plan', { method: 'POST', body: { op, ids: usable, destFolder, onConflict: policy } });
  let current;
  try { current = await plan(); } catch (err) { toast(err.message, 'error'); return; }
  const where = destFolder || 'the top of the watched folder';
  const list = (p) => '<div class="xfer-list">' + p.items.map((i) =>
    '<div class="xfer-row st-' + esc(i.status) + '"><span class="xfer-name">' + esc(i.name || i.id) + '</span>' +
    '<span class="xfer-to">' + (i.to ? '\u2192 <bdi dir="ltr">' + esc(i.to) + '</bdi>' : '') + '</span><span class="xfer-st">' + esc(pgStatusLabel(i.status)) + (i.willRename ? ' (kept as a new name)' : '') + '</span></div>').join('') + '</div>';
  const summary = (p) => {
    const s = p.summary;
    const bits = [verb + ' ' + s.ok + ' file' + (s.ok === 1 ? '' : 's') + ' to ' + where];
    if (s.exists) bits.push(s.exists + ' with a name already taken');
    if (s.same) bits.push(s.same + ' already there');
    if (s.missing) bits.push(s.missing + ' missing');
    if (leftOut) bits.push(leftOut + ' in another watched folder, left out');
    return bits.join(' \u00b7 ');
  };
  const conflictBox = (p) => (p.summary.exists || p.items.some((i) => i.willRename)) ?
    '<div class="xfer-policy"><label><input type="radio" name="xferPolicy" value="skip"' + (policy === 'skip' ? ' checked' : '') + '> Skip files whose name is taken</label>' +
    '<label><input type="radio" name="xferPolicy" value="keepBoth"' + (policy === 'keepBoth' ? ' checked' : '') + '> Keep both (add " (2)" to the new name)</label></div>' : '';
  return new Promise((resolve) => {
    const wrap = openModal({ title: verb + ' files', wide: true, body: '', footer: '<button class="ghost-btn" data-close>Cancel</button><button class="primary-btn" id="xferGo">' + verb + '</button>' });
    const draw = () => {
      $('.modal-body', wrap).innerHTML = '<p class="xfer-summary" id="xferSummary">' + esc(summary(current)) + '</p>' + conflictBox(current) + list(current) +
        '<p class="muted xfer-note">Nothing is overwritten or deleted. ' + (op === 'move' ? 'You can undo this move right after.' : 'The originals stay where they are.') + '</p>';
      const go = $('#xferGo', wrap);
      const willDo = current.items.filter((i) => i.status === 'ok').length;
      go.disabled = willDo === 0;
    };
    draw();
    wrap.addEventListener('change', async (e) => {
      if (e.target.name !== 'xferPolicy') return;
      policy = e.target.value;
      try { current = await plan(); draw(); } catch (err) { toast(err.message, 'error'); }
    });
    wrap.addEventListener('click', async (e) => {
      if (e.target === wrap || e.target.hasAttribute('data-close')) { resolve(null); return; }
      if (e.target.id !== 'xferGo') return;
      e.target.disabled = true;
      try {
        const res = await api('/files/apply', { method: 'POST', body: { op, ids: usable, destFolder, confirm: true, onConflict: policy } });
        closeModal();
        if (op === 'move' && state.clip && state.clip.mode === 'cut') state.clip = null;
        state.selected.clear();
        if (op === 'copy') { try { await api('/scan', { method: 'POST' }); } catch (err) { /* the watcher will catch up */ } }
        await Promise.all([loadDocs(), loadFolderTree()]);
        pgDoneToast(op, res);
        resolve(res);
      } catch (err) { closeModal(); toast(err.message, 'error'); resolve(null); }
    });
  });
}

function pgDoneToast(op, res) {
  const n = (res.done || []).length;
  const skipped = (res.skipped || []).length;
  const el = document.createElement('div');
  el.className = 'toast toast-undo';
  const msg = (op === 'copy' ? 'Copied ' : 'Moved ') + n + ' file' + (n === 1 ? '' : 's') + (skipped ? ', skipped ' + skipped : '') + '.';
  el.innerHTML = '<span></span>' + (res.opId ? ' <button class="ghost-btn" data-undo>Undo</button>' : '');
  el.firstChild.textContent = msg;
  $('#toasts').appendChild(el);
  const timer = setTimeout(() => el.remove(), 20000);
  const undo = $('[data-undo]', el);
  if (undo) undo.addEventListener('click', async () => {
    undo.disabled = true;
    try {
      const out = await api('/files/undo', { method: 'POST', body: { opId: res.opId } });
      const u = (out.undone || []).length;
      const s = (out.skipped || []).length;
      toast(u + ' undone' + (s ? ', ' + s + ' could not be undone (changed since)' : '') + '.', s && !u ? 'error' : '');
      await Promise.all([loadDocs(), loadFolderTree()]);
    } catch (err) { toast(err.message, 'error'); }
    clearTimeout(timer); el.remove();
  });
}

async function pgMoveTo(op) {
  const ids = pgSelectedIds();
  if (!ids.length) return;
  const t = await pgEnsureTree();
  if (!t) return;
  const dest = await pgPickFolder(op === 'copy' ? 'Copy to…' : 'Move to…', t.rootId, t.folders.slice());
  if (dest === null) return;
  await pgTransfer(op, ids, dest);
}

async function pgPaste(destFolder) {
  if (!state.clip) return;
  if (!pgTargetRoot()) { toast('Open a watched folder to paste into.', 'error'); return; }
  await pgTransfer(state.clip.mode === 'cut' ? 'move' : 'copy', state.clip.ids, destFolder === undefined ? (state.folderPath || '') : destFolder);
}

async function pgNewFolder(parent) {
  const rootId = pgTargetRoot();
  if (!rootId) return;
  const name = await askText('New folder', 'Folder name' + (parent ? ' inside ' + parent : ''), { placeholder: 'Invoices 2026' });
  if (!name) return;
  try {
    await api('/folders/create', { method: 'POST', body: { rootId, path: (parent ? parent + '/' : '') + name } });
    (state.folderOpen || (state.folderOpen = new Set())).add(parent || '');
    await loadFolderTree();
  } catch (err) { toast(err.message, 'error'); }
}

function pgMenu(x, y, items) {
  const old = $('#pgMenu'); if (old) old.remove();
  const m = document.createElement('div');
  m.id = 'pgMenu'; m.className = 'pg-menu';
  m.innerHTML = items.map((it, i) => '<button data-i="' + i + '"' + (it.off ? ' disabled' : '') + '>' + esc(it.label) + '</button>').join('');
  m.style.left = Math.min(x, window.innerWidth - 200) + 'px'; m.style.top = Math.min(y, window.innerHeight - 40 * items.length) + 'px';
  document.body.appendChild(m);
  const close = () => { m.remove(); document.removeEventListener('mousedown', away, true); };
  const away = (e) => { if (!m.contains(e.target)) close(); };
  document.addEventListener('mousedown', away, true);
  m.addEventListener('click', (e) => { const b = e.target.closest('button[data-i]'); if (!b) return; close(); items[Number(b.dataset.i)].run(); });
}

function bindTransfers() {
  // Buttons in the bulk bar and the paste chip. Capture phase so the generic bulk handler never sees them.
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-bulk]');
    const kind = b && b.dataset.bulk;
    if (kind === 'cut' || kind === 'copy') { e.stopPropagation(); e.preventDefault(); pgSetClip(kind); }
    else if (kind === 'moveto' || kind === 'copyto') { e.stopPropagation(); e.preventDefault(); pgMoveTo(kind === 'copyto' ? 'copy' : 'move'); }
    else if (e.target.closest('[data-paste]')) { e.stopPropagation(); e.preventDefault(); pgPaste(); }
    else if (e.target.closest('[data-clipclear]')) { e.stopPropagation(); e.preventDefault(); pgClearClip(); }
    else if (e.target.closest('[data-newfolder]')) { e.stopPropagation(); e.preventDefault(); pgNewFolder(state.folderPath || ''); }
    else if (e.target.closest('[data-treeall]')) { e.stopPropagation(); e.preventDefault(); const open = (state.folderOpen = new Set()); if (e.target.closest('[data-treeall]').dataset.treeall === 'expand') (state.folderTree || []).forEach((f) => open.add(f.path)); renderFolderTree(); }
  }, true);

  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    if ($('#modalRoot').children.length || pgEditing()) return;
    const k = e.key.toLowerCase();
    if ((k === 'x' || k === 'c') && pgSelectedIds().length && !String(window.getSelection()).length) { e.preventDefault(); pgSetClip(k === 'x' ? 'cut' : 'copy'); }
    else if (k === 'v' && state.clip) { e.preventDefault(); pgPaste(); }
  });

  // Drag selected rows onto a folder: move (hold Ctrl/Alt/Cmd to copy).
  document.addEventListener('dragstart', (e) => {
    const tr = e.target.closest && e.target.closest('tr[data-id]');
    if (!tr || !e.dataTransfer) return;
    const ids = state.selected.has(tr.dataset.id) ? pgSelectedIds() : [tr.dataset.id];
    e.dataTransfer.setData('application/x-papergrid-ids', JSON.stringify(ids));
    e.dataTransfer.setData('text/plain', ids.length + ' file(s)');
    e.dataTransfer.effectAllowed = 'copyMove';
    state.dragIds = ids;
  });
  const folderOf = (e) => e.target.closest && e.target.closest('#folderTree [data-folder]');
  document.addEventListener('dragover', (e) => {
    const f = folderOf(e);
    if (!f || !state.dragIds) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = (e.ctrlKey || e.altKey || e.metaKey) ? 'copy' : 'move';
    $$('#folderTree .drop-target').forEach((x) => { if (x !== f) x.classList.remove('drop-target'); });
    f.classList.add('drop-target');
  });
  document.addEventListener('dragleave', (e) => { const f = folderOf(e); if (f) f.classList.remove('drop-target'); });
  document.addEventListener('dragend', () => { state.dragIds = null; $$('#folderTree .drop-target').forEach((x) => x.classList.remove('drop-target')); });
  document.addEventListener('drop', (e) => {
    const f = folderOf(e);
    if (!f || !state.dragIds) return;
    e.preventDefault();
    f.classList.remove('drop-target');
    const ids = state.dragIds; state.dragIds = null;
    pgTransfer((e.ctrlKey || e.altKey || e.metaKey) ? 'copy' : 'move', ids, f.dataset.folder || '');
  });

  // Right-click a folder.
  document.addEventListener('contextmenu', (e) => {
    const f = e.target.closest && e.target.closest('#folderTree [data-folder]');
    if (!f) return;
    e.preventDefault();
    const path = f.dataset.folder || '';
    pgMenu(e.clientX, e.clientY, [
      { label: 'Open', run: () => { state.folderPath = path; renderFolderTree(); loadDocs(); } },
      { label: state.clip ? 'Paste ' + state.clip.ids.length + ' here' : 'Paste here', off: !state.clip, run: () => pgPaste(path) },
      { label: 'New folder inside…', run: () => pgNewFolder(path) },
    ]);
  });
}

// ---------------- index status line and the "needs OCR / AI" library filter ----------------

/** Reads the indexing status; polls slowly while work is pending and pauses while the window is hidden. */
async function refreshIndexStatus() {
  try { state.indexStatus = await api('/indexing/status'); } catch (e) { state.indexStatus = null; }
  renderStatus();
  renderNeedsNav();
}

function indexPollLoop() {
  const tick = async () => {
    if (!document.hidden) await refreshIndexStatus();
    const st = state.indexStatus;
    const busy = st && ((st.text && st.text.pending) || (st.embedding && st.embedding.pending) || st.modelJobsRunning);
    setTimeout(tick, busy ? 5000 : 60000);
  };
  tick();
}

/** One line for the status bar's right side: text index first, then the optional parts. */
function indexStatusHtml() {
  const st = state.indexStatus;
  if (!st) return null;
  const t = st.text || {}, e = st.embedding || {}, o = st.ocr || {}, a = st.ai || {};
  const total = (t.done || 0) + (t.pending || 0);
  const bits = [];
  bits.push('<span title="Words inside your files, searchable without any AI">Indexed ' + (t.done || 0) + ' / ' + total + '</span>');
  if (e.enabled) bits.push('<span title="Meaning search (embeddings)">Embedded ' + (e.done || 0) + (e.pending ? ' \u00b7 ' + e.pending + ' waiting' : '') + '</span>');
  if (o.mode !== 'off' && o.pending) bits.push('<span class="need-link" data-need="ocr" title="Files with no readable text. OCR is optional.">' + o.pending + ' need OCR</span>');
  if (a.mode !== 'off' && a.pending) bits.push('<span class="need-link" data-need="ai" title="AI summaries are optional.">' + a.pending + ' could use an AI summary</span>');
  return bits.join('');
}

function renderNeedsNav() {
  const host = $('#navPrimary');
  if (!host) return;
  const old = $('#needsNav'); if (old) old.remove();
  const st = state.indexStatus;
  if (!st) return;
  const items = [];
  if (st.ocr && st.ocr.mode !== 'off' && st.ocr.pending) items.push({ kind: 'ocr', label: 'Needs OCR', n: st.ocr.pending });
  if (st.ai && st.ai.mode !== 'off' && st.ai.pending) items.push({ kind: 'ai', label: 'Needs AI summary', n: st.ai.pending });
  if (!items.length) return;
  const wrap = document.createElement('div');
  wrap.id = 'needsNav';
  wrap.innerHTML = items.map((i) => '<button class="nav-item' + (state.needFilter && state.needFilter.kind === i.kind ? ' active' : '') + '" data-need="' + i.kind + '"><span class="label">' + esc(i.label) + '</span><span class="num">' + i.n + '</span></button>').join('');
  host.insertAdjacentElement('afterend', wrap);
}

/** Show only the files that need OCR or an AI summary. Null clears it. Text search keeps working on the rest. */
async function setNeedFilter(kind) {
  if (!kind || (state.needFilter && state.needFilter.kind === kind)) { state.needFilter = null; await loadDocs(); renderNeedsNav(); return; }
  try {
    const out = await api('/indexing/needs?kind=' + encodeURIComponent(kind) + '&limit=1000');
    state.needFilter = { kind, ids: new Set((out.items || []).map((i) => i.id)) };
  } catch (err) { toast(err.message, 'error'); return; }
  await loadDocs();
  renderNeedsNav();
}

function bindIndexUi() {
  document.addEventListener('click', (e) => {
    const n = e.target.closest('[data-need]');
    if (n) { e.preventDefault(); setNeedFilter(n.dataset.need); return; }
    if (e.target.closest('[data-needclear]')) { e.preventDefault(); setNeedFilter(null); }
  });
  indexPollLoop();
}
