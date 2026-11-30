'use strict';
/* PaperGrid 1.5: local models (Ollama), AI providers, duplicates, agent access. */
(function () {
  const fail = (err) => toast(err.message || String(err), 'error');
  const mb = (n) => (typeof fmtBytes === 'function' ? fmtBytes(n) : n + ' B');
  const row = (inner) => '<div class="source-row" style="cursor:default">' + inner + '</div>';

  const NAV = [['ollama', 'Local models (Ollama)'], ['providers', 'AI providers and free tiers'], ['dupes', 'Find duplicate files'], ['agent', 'Agent access (MCP)']];
  function renderNav() {
    let host = document.getElementById('v15Nav');
    if (!host) {
      const prev = document.getElementById('v12Nav');
      if (!prev) return;
      host = document.createElement('div');
      host.className = 'side-section';
      host.id = 'v15Nav';
      prev.after(host);
    }
    host.innerHTML = '<div class="side-head"><span>Models and agents</span></div><div class="side-list">' + NAV.map(([id, l]) => '<button class="side-item" data-v15="' + id + '"><span class="label">' + l + '</span></button>').join('') + '</div>';
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-v15]');
    if (!b) return;
    const id = b.dataset.v15;
    if (id === 'ollama') openOllama();
    else if (id === 'providers') openProviders();
    else if (id === 'dupes') openDupes();
    else if (id === 'agent') openAgent();
  }, true);
  setTimeout(renderNav, 300);
  setInterval(() => { if (!document.getElementById('v15Nav')) renderNav(); }, 2000);

  // ---------- Ollama ----------
  let ollamaTimer = null;
  async function openOllama() {
    let st;
    try { st = await api('/ollama/status'); } catch (err) { return fail(err); }
    const slotBtns = (m) => ['ai:Summaries', 'vlm:Vision OCR', 'embed:Search'].map((x) => { const [s, l] = x.split(':'); return '<button class="ghost-btn" data-use="' + esc(m) + '|' + s + '">Use for ' + l + '</button>'; }).join(' ');
    const installed = new Set(st.models.map((m) => m.name));
    const wrap = openModal({
      title: 'Local models (Ollama)', wide: true,
      body: (st.running
        ? '<div class="form-hint">Ollama ' + esc(st.version) + ' is running at ' + esc(st.host) + '. Models run on this PC and your files never leave it.</div>'
        : '<div class="answer-box">' + esc(st.error) + '<br><a href="https://ollama.com/download" target="_blank" rel="noopener">Download Ollama for Windows</a>. Install it, then press Refresh.</div>') +
        '<div class="section-title">Installed</div>' +
        (st.models.length ? st.models.map((m) => row('<b>' + esc(m.name) + ' <span style="font-weight:400;color:var(--muted)">' + mb(m.size) + (m.params ? ' · ' + esc(m.params) : '') + (st.loaded.includes(m.name) ? ' · loaded' : '') + '</span></b><div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap">' + slotBtns(m.name) + '<button class="ghost-btn" data-del="' + esc(m.name) + '">Delete</button></div>')).join('') : '<div class="side-empty">No models installed</div>') +
        '<div class="section-title">Download a model</div>' +
        '<div style="display:flex;gap:8px"><input id="olName" placeholder="Model name, e.g. qwen2.5:3b or llama3.2" style="flex:1" list="olCat"><datalist id="olCat">' + st.catalog.map((c) => '<option value="' + esc(c.model) + '">').join('') + '</datalist><button class="primary-btn" id="olPull">Download</button></div>' +
        '<div id="olProg" style="margin-top:8px"></div>' +
        st.catalog.map((c) => row('<b>' + esc(c.model) + (installed.has(c.model) ? ' <span style="color:var(--muted);font-weight:400">installed</span>' : '') + '</b><span>' + esc(c.note) + '</span>' + (installed.has(c.model) ? '' : '<div style="margin-top:6px"><button class="ghost-btn" data-pull="' + esc(c.model) + '">Download</button></div>'))).join('') +
        '<div class="section-title">Ollama address</div><div style="display:flex;gap:8px"><input id="olHost" value="' + esc(st.host) + '" style="flex:1"><button class="ghost-btn" id="olHostSave">Save</button></div><div class="form-hint">Change this only if Ollama runs on another port or machine. Models are ordinary files managed by Ollama.</div>',
      footer: '<button class="ghost-btn" id="olRefresh">Refresh</button><button class="ghost-btn" data-close>Close</button>'
    });
    const paint = (list) => {
      const box = wrap.querySelector('#olProg');
      if (!box) return;
      box.innerHTML = list.filter((p) => !p.done || p.error).map((p) => '<div class="form-hint">' + esc(p.model) + ': ' + (p.error ? '<b style="color:#c0392b">' + esc(p.error) + '</b>' : esc(p.status) + (p.percent !== null ? ' ' + p.percent + '% (' + mb(p.completed) + ' of ' + mb(p.total) + ')' : '')) + (p.done ? '' : ' <button class="ghost-btn" data-cancel="' + esc(p.model) + '">Cancel</button>') + '</div>').join('');
    };
    paint(st.pulls);
    const poll = async () => {
      if (!document.body.contains(wrap)) { clearInterval(ollamaTimer); return; }
      try {
        const s = await api('/ollama/status');
        paint(s.pulls);
        if (s.pulls.some((p) => p.done && !p.error && !installed.has(p.model))) { clearInterval(ollamaTimer); openOllama(); }
      } catch (e) { /* ignore */ }
    };
    clearInterval(ollamaTimer);
    ollamaTimer = setInterval(poll, 1500);
    const pull = async (model) => { try { await api('/ollama/pull', { method: 'POST', body: { model } }); toast('Download started'); poll(); } catch (err) { fail(err); } };
    wrap.querySelector('#olPull').addEventListener('click', () => pull(wrap.querySelector('#olName').value.trim()));
    wrap.querySelector('#olRefresh').addEventListener('click', openOllama);
    wrap.querySelector('#olHostSave').addEventListener('click', async () => { try { await api('/ollama/host', { method: 'POST', body: { host: wrap.querySelector('#olHost').value.trim() } }); openOllama(); } catch (err) { fail(err); } });
    wrap.addEventListener('click', async (e) => {
      const t = e.target;
      if (t.dataset.pull) pull(t.dataset.pull);
      else if (t.dataset.cancel) { await api('/ollama/cancel', { method: 'POST', body: { model: t.dataset.cancel } }).catch(fail); }
      else if (t.dataset.use) { const [model, as] = t.dataset.use.split('|'); try { await api('/ollama/use', { method: 'POST', body: { model, as } }); toast(model + ' is now used for ' + as + '. Press Test in Settings to check.'); } catch (err) { fail(err); } }
      else if (t.dataset.del) { if (confirm('Delete ' + t.dataset.del + ' from this PC? You can download it again later.')) { try { await api('/ollama/delete', { method: 'POST', body: { model: t.dataset.del } }); openOllama(); } catch (err) { fail(err); } } }
    });
  }

  // ---------- providers ----------
  async function openProviders() {
    let data;
    try { data = await api('/providers'); } catch (err) { return fail(err); }
    const wrap = openModal({
      title: 'AI providers and free tiers', wide: true,
      body: '<div class="form-hint">Pick a provider, paste its API key, choose what to use it for. Free-tier limits change, so check the provider page before relying on them. Source: <a href="' + esc(data.source.url) + '" target="_blank" rel="noopener">' + esc(data.source.name) + '</a>. Any other OpenAI-compatible server also works: enter its URL in Settings.</div>' +
        data.providers.map((p) => row('<b>' + esc(p.name) + ' <span style="font-weight:400;color:var(--muted)">' + esc(p.free) + '</span></b><span>' + esc(p.note || '') + (p.caution ? ' <b>Privacy caution.</b>' : '') + '</span><div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap;align-items:center">' +
          (p.keyRequired === false ? '' : '<input class="pvKey" data-pid="' + p.id + '" type="password" placeholder="API key" style="width:200px">') +
          '<input class="pvModel" data-pid="' + p.id + '" value="' + esc(p.model) + '" placeholder="model" style="width:200px">' +
          '<button class="ghost-btn" data-pmodels="' + p.id + '">List models</button>' +
          ['ai:Summaries', 'vlm:Vision OCR', 'embed:Search'].map((x) => { const [s, l] = x.split(':'); return '<button class="ghost-btn" data-puse="' + p.id + '|' + s + '">Use for ' + l + '</button>'; }).join('') +
          (p.keyUrl ? '<a href="' + esc(p.keyUrl) + '" target="_blank" rel="noopener">Get a key</a>' : '') + '</div><div class="form-hint pvOut" data-pid="' + p.id + '"></div>')).join('') +
        '<div class="form-hint">Not offered: ' + data.retired.map((r) => esc(r.name) + ' (' + esc(r.note) + ')').join('; ') + '</div>',
      footer: '<button class="ghost-btn" data-close>Close</button>'
    });
    const byId = Object.fromEntries(data.providers.map((p) => [p.id, p]));
    wrap.addEventListener('click', async (e) => {
      const t = e.target;
      if (t.dataset.pmodels) {
        const p = byId[t.dataset.pmodels];
        const out = wrap.querySelector('.pvOut[data-pid="' + p.id + '"]');
        const key = (wrap.querySelector('.pvKey[data-pid="' + p.id + '"]') || {}).value || '';
        out.textContent = 'Asking the provider…';
        const r = await api('/providers/models', { method: 'POST', body: { baseUrl: p.baseUrl, apiKey: key } }).catch(fail);
        if (r) out.textContent = r.ok ? r.models.length + ' models: ' + r.models.slice(0, 40).join(', ') + (r.models.length > 40 ? ', …' : '') : r.error;
      } else if (t.dataset.puse) {
        const [id, slot] = t.dataset.puse.split('|');
        const p = byId[id];
        if (p.needsEdit) { toast('Edit the URL in Settings: replace YOUR_ACCOUNT_ID first.', 'error'); }
        const key = (wrap.querySelector('.pvKey[data-pid="' + id + '"]') || {}).value || '';
        const model = wrap.querySelector('.pvModel[data-pid="' + id + '"]').value.trim();
        const patch = { enabled: true, baseUrl: p.baseUrl, model };
        if (key) patch.apiKey = key;
        try { await api('/settings', { method: 'PATCH', body: { [slot]: patch } }); await refreshBoot(); toast(p.name + ' saved for ' + slot + '. Press Test in Settings to check it.'); } catch (err) { fail(err); }
      }
    });
  }

  // ---------- duplicates ----------
  async function openDupes() {
    const wrap = openModal({ title: 'Duplicate files', wide: true, body: '<div class="form-hint">Scanning your index…</div>', footer: '<button class="ghost-btn" data-close>Close</button>' });
    let d;
    try { d = await api('/duplicates'); } catch (err) { closeModal(); return fail(err); }
    const s = d.summary;
    wrap.querySelector('.modal-body').innerHTML =
      '<div class="form-hint"><b>' + s.groups + '</b> groups of identical files, <b>' + s.extraCopies + '</b> extra copies, <b>' + mb(s.wastedBytes) + '</b> of repeated data. Files are matched by their exact content, not by name. Nothing is deleted: "Trash checked copies" moves them to the PaperGrid trash, where you can restore them, and one copy of each file always stays.</div>' +
      (d.causes.length ? '<div class="answer-box" style="margin:8px 0"><b>Why you may be seeing duplicates:</b><br>' + d.causes.map(esc).join('<br>') + '</div>' : '<div class="form-hint">No folder overlap or data-folder problem found. The duplicates below are real copies on your disk.</div>') +
      d.groups.slice(0, 200).map((g, gi) => row('<b>' + g.count + ' copies · ' + mb(g.size) + ' each <span style="font-weight:400;color:var(--muted)">' + esc(g.reason) + '</span></b>' + g.files.map((f) => '<label class="check-row" style="word-break:break-all"><input type="checkbox" class="dpPick" value="' + f.id + '"' + (f.keep ? '' : ' checked') + (f.keep ? ' disabled' : '') + '> ' + esc(f.path) + (f.keep ? ' <span style="color:var(--muted)">(kept)</span>' : '') + '</label>').join(''))).join('') +
      (d.groups.length > 200 ? '<div class="form-hint">Showing the 200 biggest groups.</div>' : '') +
      (d.groups.length ? '<div style="margin-top:10px"><button class="primary-btn" id="dpGo">Trash checked copies</button></div>' : '');
    const go = wrap.querySelector('#dpGo');
    if (go) go.addEventListener('click', async () => {
      const ids = Array.from(wrap.querySelectorAll('.dpPick:checked')).map((x) => x.value);
      if (!ids.length) return toast('Nothing checked');
      if (!confirm('Move ' + ids.length + ' files to the PaperGrid trash? You can restore them from the trash.')) return;
      try { const r = await api('/duplicates/trash', { method: 'POST', body: { ids } }); toast(r.trashed + ' files moved to the trash' + (r.refused.length ? ', ' + r.refused.length + ' refused' : '')); await refreshBoot(); loadDocs(); openDupes(); } catch (err) { fail(err); }
    });
  }

  // ---------- agent access ----------
  async function openAgent(newToken) {
    let st; let log;
    try { [st, log] = await Promise.all([api('/agent/status'), api('/agent/log')]); } catch (err) { return fail(err); }
    const cfg = newToken ? JSON.stringify({ mcpServers: { papergrid: { type: 'http', url: st.endpoint, headers: { Authorization: 'Bearer ' + newToken } } } }, null, 2) : null;
    const wrap = openModal({
      title: 'Agent access (MCP)', wide: true,
      body: '<div class="form-hint">Lets an AI agent running on this PC (Claude, Cursor, a script) look at PaperGrid settings and diagnostics. It is <b>off by default</b>, needs its own token, only works from this PC, and starts <b>read-only</b>. API keys are never shown to the agent. It can never reset, delete or trash anything. Every call is logged below.</div>' +
        (st.stdio ? '<div class="section-title">Easiest: local program (no token, read-only)</div><div class="form-hint">Paste this into the MCP settings of Claude Desktop, Cursor or any agent that can start a local program. It connects instantly and only reads.</div><pre class="answer-box" style="user-select:all;overflow:auto">' + esc(JSON.stringify({ mcpServers: { papergrid: st.stdio } }, null, 2)) + '</pre>' : '') +
        '<div class="section-title">Switch</div>' +
        '<label class="check-row"><input type="checkbox" id="agOn"' + (st.enabled ? ' checked' : '') + (st.hasToken ? '' : ' disabled') + '> Allow agents to connect (read-only)</label>' +
        '<label class="check-row"><input type="checkbox" id="agWrite"' + (st.allowWrite ? ' checked' : '') + (st.enabled ? '' : ' disabled') + '> Also allow changing safe settings and starting scans</label>' +
        '<div class="section-title">Token</div>' +
        (newToken ? '<div class="answer-box" style="margin-bottom:8px">New token, shown once. Copy it now:<br><b style="user-select:all;word-break:break-all">' + esc(newToken) + '</b></div><div class="form-hint">MCP client config:</div><pre class="answer-box" style="user-select:all;overflow:auto">' + esc(cfg) + '</pre>' : (st.hasToken ? '<div class="form-hint">Token ' + esc(st.tokenPrefix) + '… created ' + esc(st.createdAt || '') + '. Last used ' + esc(st.lastUsedAt || 'never') + '.</div>' : '<div class="form-hint">No token yet.</div>')) +
        '<div style="display:flex;gap:8px;margin-top:6px"><button class="primary-btn" id="agNew">' + (st.hasToken ? 'Replace token' : 'Create token') + '</button>' + (st.hasToken ? '<button class="ghost-btn" id="agRevoke">Revoke and turn off</button>' : '') + '</div>' +
        '<div class="form-hint">Endpoint: ' + esc(st.endpoint || '') + '</div>' +
        '<div class="section-title">Remote access (off by default)</div>' +
        '<div class="form-hint">Lets an agent on another device reach PaperGrid on its own port. Only the MCP address is served on that port, never the app screens. It needs the token above on every request, blocks an address after 10 wrong tokens, and every call is logged below. It is plain HTTP, so use it inside a VPN or SSH tunnel (Tailscale is the easy way) and never open the port to the internet.</div>' +
        '<label class="check-row"><input type="checkbox" id="rmOn"' + (st.remote.enabled ? ' checked' : '') + (st.enabled ? '' : ' disabled') + '> Allow remote agents</label>' +
        '<div class="form-grid"><div class="form-row"><label>Port</label><input id="rmPort" type="number" min="1024" max="65535" value="' + esc(st.remote.port) + '"></div>' +
        '<div class="form-row"><label>Reachable from</label><select id="rmBind"><option value="local"' + (st.remote.bind === 'local' ? ' selected' : '') + '>This PC only (for a tunnel such as SSH)</option><option value="all"' + (st.remote.bind === 'all' ? ' selected' : '') + '>Other devices on my network or VPN</option></select></div></div>' +
        '<div style="display:flex;gap:8px"><button class="ghost-btn" id="rmSave">Save remote settings</button></div>' +
        (st.remote.enabled ? '<div class="form-hint">' + (st.remote.listening ? 'Listening on port ' + esc(st.remote.port) + ' (' + (st.remote.bind === 'all' ? 'all network addresses' : 'this PC only') + '). Address for the client: http://YOUR-DEVICE-ADDRESS:' + esc(st.remote.port) + '/mcp' : (st.remote.error ? esc(st.remote.error) : 'Starting...')) + '</div>' : '') +
        '<div class="section-title">What the agent did</div>' +
        (log.entries.length ? log.entries.slice(0, 40).map((x) => '<div class="form-hint" style="margin:2px 0">' + esc(x.at) + ' · ' + esc(x.by) + ' · <b>' + esc(x.tool) + '</b>' + (x.write ? ' (change)' : '') + (x.ok === false ? ' · refused: ' + esc(x.error || 'bad token') : '') + '</div>').join('') : '<div class="side-empty">No calls yet</div>'),
      footer: '<button class="ghost-btn" data-close>Close</button>'
    });
    const cfgPost = (body) => api('/agent/config', { method: 'POST', body }).then(() => openAgent()).catch(fail);
    wrap.querySelector('#agOn').addEventListener('change', (e) => cfgPost({ enabled: e.target.checked }));
    wrap.querySelector('#agWrite').addEventListener('change', (e) => {
      if (e.target.checked && !confirm('Let connected agents change safe settings and start scans? They still cannot touch API keys, folders, resets, or your files.')) { e.target.checked = false; return; }
      cfgPost({ allowWrite: e.target.checked });
    });
    wrap.querySelector('#rmSave').addEventListener('click', () => {
      const on = wrap.querySelector('#rmOn').checked;
      const bind = wrap.querySelector('#rmBind').value;
      if (on && bind === 'all' && !confirm('Let other devices on your network reach PaperGrid agent access on this port? Anyone who has the token can read your document index. Use a VPN such as Tailscale, never the open internet.')) return;
      cfgPost({ remotePort: Number(wrap.querySelector('#rmPort').value), remoteBind: bind, remoteEnabled: on });
    });
    wrap.querySelector('#agNew').addEventListener('click', async () => { try { const r = await api('/agent/token', { method: 'POST', body: {} }); openAgent(r.token); } catch (err) { fail(err); } });
    const rv = wrap.querySelector('#agRevoke');
    if (rv) rv.addEventListener('click', async () => { try { await api('/agent/token', { method: 'DELETE' }); openAgent(); } catch (err) { fail(err); } });
  }
})();
