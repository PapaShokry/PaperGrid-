'use strict';
/** Settings dialog: one small function per section, then the bindings for each panel. */

/** OCR engine and options. */
function settingsOcrSection(s, engines) {
  const engineOptions = ['auto'].concat(Object.keys(engines)).map((key) => {
    const label = key === 'auto' ? 'Automatic (best available)' : engines[key].label + (engines[key].available ? '' : ' — not available');
    return '<option value="' + key + '"' + (s.ocrEngine === key ? ' selected' : '') + '>' + esc(label) + '</option>';
  }).join('');
  return '<div class="section-title">OCR</div>' +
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
      '</div>'
}

/** Vision-language model OCR. */
function settingsVisionSection(s) {
  return '<div class="section-title">Vision model OCR (Arabic + English)</div>' +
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
      '<div class="form-hint">Page images are sent to this endpoint, so the cloud presets share your scans with that provider. The Ollama preset keeps everything on your computer. If the vision model fails, PaperGrid falls back to Tesseract on Automatic.</div>'
}

/** Embeddings for semantic search and Ask. */
function settingsEmbedSection(s) {
  return '<div class="section-title">Semantic search and Ask (embeddings)</div>' +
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
      '<div class="form-hint" id="embStatus">' + esc(embedStatusText(state.boot.embedStats)) + '</div>'
}

/** AI summaries and metadata. */
function settingsAiSection(s) {
  return '<div class="section-title">AI summaries</div>' +
      '<label class="check-row"><input type="checkbox" id="setAutoSum" ' + (s.ai.autoSummary ? 'checked' : '') + '> Write the summary automatically after each file is read</label>' +
      '<label class="check-row"><input type="checkbox" id="setAiOn" ' + (s.ai.enabled ? 'checked' : '') + '> Use an AI model for summaries and metadata</label>' +
      '<div class="form-grid">' +
      '<div class="form-row"><label>Base URL</label><input id="setAiUrl" value="' + esc(s.ai.baseUrl) + '" placeholder="https://api.openai.com/v1"></div>' +
      '<div class="form-row"><label>Model</label><input id="setAiModel" value="' + esc(s.ai.model) + '" placeholder="gpt-4o-mini"></div>' +
      '</div>' +
      '<div class="form-row"><label>API key</label><input id="setAiKey" type="password" value="' + esc(s.ai.apiKey) + '" placeholder="sk-…">' +
      '<div class="form-hint">Stored only in this computer\'s PaperGrid data folder. Works with OpenAI, OpenRouter, Gemini, LM Studio or a local Ollama server.</div></div>' +
      '<div class="form-row"><label>Characters of text sent per document</label><input id="setAiChars" type="number" min="1000" max="60000" value="' + esc(s.ai.maxChars) + '"></div>'
}

/** Indexing options. */
function settingsIndexingSection(s) {
  return '<div class="section-title">Indexing</div>' +
      '<label class="check-row"><input type="checkbox" id="setWatch" ' + (s.watch ? 'checked' : '') + '> Watch folders and re-index when files change</label>' +
      '<label class="check-row"><input type="checkbox" id="setScanOnStart" ' + (s.scanOnStart ? 'checked' : '') + '> Scan every folder when PaperGrid starts</label>'
}

/** Library health and reset. */
function settingsLibrarySection() {
  return '<div class="section-title">Library and reset</div>' +
      '<div id="libBox" class="form-hint">Checking the library…</div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap;margin:8px 0"><button class="ghost-btn" id="libCheck">Count files on disk</button><button class="ghost-btn" id="libPurge">Remove missing entries</button><button class="ghost-btn" id="libRebuild">Rebuild index</button><button class="ghost-btn" id="libReset" style="color:#c0392b">Reset everything</button></div>' +
      '<div id="libConfirm"></div>'
}

/** Version, update box and data folder. */
function settingsAboutSection() {
  return '<div class="section-title">About</div>' +
      '<div id="updBox" class="upd-box"></div>' +
      '<dl class="meta-list"><dt>Version</dt><dd>' + esc(state.boot.version) + '</dd><dt>Data folder</dt><dd>' + esc(state.boot.dataDir) + '</dd><dt>Platform</dt><dd>' + esc(state.boot.platform) + '</dd></dl>'
}

/** Opens the Settings dialog. */
function openSettingsModal() {
  const s = state.boot.settings;
  const engines = state.boot.engines || {};
  const wrap = openModal({
    title: 'Settings',
    wide: true,
    body: [
      settingsOcrSection(s, engines),
      settingsVisionSection(s),
      settingsEmbedSection(s),
      settingsAiSection(s),
      settingsIndexingSection(s),
      settingsLibrarySection(),
      settingsAboutSection()
    ].join(''),
    footer: '<button class="ghost-btn" id="testVlm">Test vision</button><button class="ghost-btn" id="testEmb">Test embeddings</button><button class="ghost-btn" id="buildIndex">Build semantic index</button><button class="ghost-btn" id="testAi">Test AI</button><button class="ghost-btn" data-close>Cancel</button><button class="primary-btn" id="saveSettings">Save</button>'
  });
  bindLibraryHealth(wrap);
  bindLibraryReset(wrap);
  bindAiTest(wrap);
  bindPresets(wrap);
  bindModelTests(wrap);
  bindSaveSettings(wrap);
}

/** Shows library health and wires the count and purge buttons. */
function bindLibraryHealth(wrap) {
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
}

/** Wires the rebuild-index and reset-everything buttons (each asks for confirmation). */
function bindLibraryReset(wrap) {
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
}

/** Wires the Test AI button. */
function bindAiTest(wrap) {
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
}

/** Fills the vision and embedding fields from a chosen preset. */
function bindPresets(wrap) {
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
  $('#embPreset', wrap).addEventListener('change', (e) => {
    const p = presets.emb[e.target.value];
    if (!p) return;
    $('#setEmbUrl', wrap).value = p.baseUrl; $('#setEmbModel', wrap).value = p.model; $('#setEmbOn', wrap).checked = true;
    toast('Preset filled in. Add an API key if it is a cloud model, then press Test embeddings.');
  });
  $('#vlmPreset', wrap).addEventListener('change', (e) => {
    const p = presets.vlm[e.target.value];
    if (!p) return;
    $('#setVlmUrl', wrap).value = p.baseUrl; $('#setVlmModel', wrap).value = p.model; $('#setVlmOn', wrap).checked = true;
    toast('Preset filled in. Add an API key if it is a cloud model, then press Test vision.');
  });
}

/** Reads the vision and embedding fields of the open settings dialog. */
function modelBody(wrap) {
  return {
    vlm: { enabled: $('#setVlmOn', wrap).checked, baseUrl: $('#setVlmUrl', wrap).value.trim(), apiKey: $('#setVlmKey', wrap).value, model: $('#setVlmModel', wrap).value.trim() },
    embed: { enabled: $('#setEmbOn', wrap).checked, baseUrl: $('#setEmbUrl', wrap).value.trim(), apiKey: $('#setEmbKey', wrap).value, model: $('#setEmbModel', wrap).value.trim() }
  };
}
/** Wires the Test vision, Test embeddings and Build semantic index buttons. */
function bindModelTests(wrap) {
  $('#testVlm', wrap).addEventListener('click', async () => {
    try {
      await api('/settings', { method: 'PATCH', body: Object.assign(modelBody(wrap), { ai: { baseUrl: $('#setAiUrl', wrap).value.trim(), apiKey: $('#setAiKey', wrap).value } }) });
      const res = await api('/settings/test-vlm', { method: 'POST' });
      toast('Vision model works (' + res.model + ')');
    } catch (err) { toast(err.message, 'error'); }
  });
  $('#testEmb', wrap).addEventListener('click', async () => {
    try {
      await api('/settings', { method: 'PATCH', body: Object.assign(modelBody(wrap), { ai: { baseUrl: $('#setAiUrl', wrap).value.trim(), apiKey: $('#setAiKey', wrap).value } }) });
      const res = await api('/settings/test-embed', { method: 'POST' });
      toast('Embeddings work (' + res.model + ', ' + res.dimensions + ' dimensions)');
    } catch (err) { toast(err.message, 'error'); }
  });
  $('#buildIndex', wrap).addEventListener('click', async () => {
    try {
      await api('/settings', { method: 'PATCH', body: Object.assign(modelBody(wrap), { ai: { baseUrl: $('#setAiUrl', wrap).value.trim(), apiKey: $('#setAiKey', wrap).value } }) });
      await api('/batch/embed', { method: 'POST', body: {} });
      toast('Building the semantic index. Progress shows in the status bar.');
    } catch (err) { toast(err.message, 'error'); }
  });
}

/** Saves every field of the settings dialog. */
function bindSaveSettings(wrap) {
  $('#saveSettings', wrap).addEventListener('click', async () => {
    const body = {
      vlm: modelBody(wrap).vlm,
      embed: modelBody(wrap).embed,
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
