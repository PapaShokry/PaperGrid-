'use strict';
/** Document detail drawer. */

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
  body.innerHTML = '<div class="pane"><div id="needsBox"></div>' +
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

  loadNeeds(body, doc);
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

/** Shows "needs OCR" / "needs AI" prompts for the open file. Everything else works without them. */
async function loadNeeds(body, doc) {
  let info;
  try { info = await api('/docs/' + doc.id + '/needs'); } catch (err) { return; }
  const box = $('#needsBox', body);
  if (!box || !info || !info.prompts || !info.prompts.length) return;
  box.innerHTML = info.prompts.map((p) => '<div class="needs-prompt" data-kind="' + esc(p.kind) + '" style="border:1px solid var(--border);border-radius:8px;padding:10px;margin-bottom:10px">' +
    '<div>' + esc(p.message) + '</div>' +
    (p.available ? '<button class="primary-btn" data-run="' + esc(p.kind) + '" style="margin-top:8px">' + (p.kind === 'ocr' ? 'Run OCR' : 'Run AI') + '</button>'
      : '<div class="form-hint">' + esc(p.hint) + '</div><button class="ghost-btn" data-settings style="margin-top:8px">Open Settings</button>') +
    '</div>').join('');
  $$('[data-run]', box).forEach((btn) => btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      await api('/docs/' + doc.id + (btn.dataset.run === 'ocr' ? '/ocr' : '/summarize'), { method: 'POST' });
      toast(btn.dataset.run === 'ocr' ? 'OCR finished' : 'Summary written');
      state.openDoc = await api('/docs/' + doc.id);
      renderDrawer();
      await loadDocs();
    } catch (err) { toast(err.message, 'error'); btn.disabled = false; }
  }));
  $$('[data-settings]', box).forEach((btn) => btn.addEventListener('click', () => openSettingsModal()));
}
