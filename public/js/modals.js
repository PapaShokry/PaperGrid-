'use strict';
/** Modal dialogs: settings, fields, rules and others. */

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

/** Asks for one line of text in an in-app dialog. The desktop shells do not support window.prompt(). Resolves to the text, or null when cancelled. */
function askText(title, label, opts) {
  const o = opts || {};
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (settled) return; settled = true; closeModal(); resolve(v); };
    const wrap = openModal({
      title,
      body: '<div class="form-row"><label>' + esc(label) + '</label><input id="askTextInput" autocomplete="off"' + (o.list ? ' list="' + esc(o.list) + '"' : '') + ' placeholder="' + esc(o.placeholder || '') + '"></div>',
      footer: '<button class="ghost-btn" data-close>Cancel</button><button class="primary-btn" id="askTextOk">OK</button>'
    });
    const input = $('#askTextInput', wrap);
    input.focus();
    $('#askTextOk', wrap).addEventListener('click', () => finish(input.value.trim() || null));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(input.value.trim() || null); }
      if (e.key === 'Escape') finish(null);
    });
    wrap.addEventListener('click', (e) => { if (e.target === wrap || e.target.hasAttribute('data-close')) finish(null); });
  });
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
      const res = window.papergridNative ? { path: await window.papergridNative.pickFolder() } : await api('/pick-folder', { method: 'POST' });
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

