'use strict';
/* PaperGrid 1.2 additions: insights, versions, history, alarms, rules, naming, automation, backup. */
(function () {
  const fmtWhen = (iso) => { try { return new Date(iso).toLocaleString(); } catch (e) { return iso || ''; } };
  const bytes = (n) => (typeof fmtBytes === 'function' ? fmtBytes(n) : n + ' B');
  const ok = (msg) => toast(msg);
  const fail = (err) => toast(err.message || String(err), 'error');
  const btn = (id, label, cls) => '<button class="' + (cls || 'ghost-btn') + '" id="' + id + '">' + label + '</button>';

  // ---------- sidebar entries ----------
  const NAV = [
    ['insights', 'Insights and charts'],
    ['alarms', 'Alarms and expiry'],
    ['rules', 'Rules, naming, auto-arrange'],
    ['automation', 'Automation and API'],
    ['backup', 'Backup and restore'],
    ['models', 'Model guide (local or cloud)']
  ];
  function renderNav() {
    const host = document.getElementById('v12Nav');
    if (!host) return;
    host.innerHTML = '<div class="side-head"><span>Tools</span></div><div class="side-list">' +
      NAV.map(([id, label]) => '<button class="side-item' + (state.insights && id === 'insights' ? ' active' : '') + '" data-v12="' + id + '"><span class="label">' + label + '</span>' + (id === 'alarms' && state.alarmCount ? '<span class="num">' + state.alarmCount + '</span>' : '') + '</button>').join('') + '</div>';
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-v12]');
    if (b) {
      const id = b.dataset.v12;
      if (id === 'insights') { state.insights = true; renderNav(); renderInsights(); }
      else if (id === 'alarms') openAlarms();
      else if (id === 'rules') openRules();
      else if (id === 'automation') openAutomation();
      else if (id === 'backup') openBackup();
      else if (id === 'models') openModels();
      return;
    }
    if (state.insights && e.target.closest('#sidebar button:not([data-v12]), #sidebar [data-nav]')) {
      state.insights = false; renderNav();
    }
  }, true);

  const origRenderBody = window.renderBody;
  if (typeof origRenderBody === 'function') {
    window.renderBody = function () { if (state.insights) return renderInsights(); return origRenderBody(); };
  }

  // ---------- svg charts ----------
  const PAL = ['#2f6feb', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#0ea5e9', '#ec4899', '#64748b', '#84cc16', '#f97316', '#14b8a6', '#a855f7'];
  const nf = (n) => (Math.abs(n) >= 1000 ? Math.round(n).toLocaleString() : (Math.round(n * 100) / 100).toString());
  function chartSvg(type, rows, spec) {
    if (!rows.length) return '<div class="side-empty" style="padding:30px 0">No data for this chart yet</div>';
    const unit = spec.metric !== 'count' && spec.valueField === 'size' ? 'size' : '';
    const fmt = (v) => (unit === 'size' ? bytes(v) : nf(v));
    const max = Math.max(...rows.map((r) => r.value), 1);
    const W = 420;
    if (type === 'donut') {
      const total = rows.reduce((a, r) => a + r.value, 0) || 1;
      let a0 = -Math.PI / 2;
      const arcs = rows.map((r, i) => {
        const a1 = a0 + (r.value / total) * Math.PI * 2;
        const large = a1 - a0 > Math.PI ? 1 : 0;
        const p = (a, R) => (110 + R * Math.cos(a)).toFixed(1) + ' ' + (110 + R * Math.sin(a)).toFixed(1);
        const d = r.value / total > 0.9999 ? 'M110 20 A90 90 0 1 1 109.9 20 L109.9 60 A50 50 0 1 0 110 60Z' : 'M' + p(a0, 90) + ' A90 90 0 ' + large + ' 1 ' + p(a1, 90) + ' L' + p(a1, 50) + ' A50 50 0 ' + large + ' 0 ' + p(a0, 50) + 'Z';
        a0 = a1;
        return '<path d="' + d + '" fill="' + PAL[i % PAL.length] + '" data-key="' + esc(r.key) + '" style="cursor:pointer"><title>' + esc(r.label) + ': ' + fmt(r.value) + '</title></path>';
      }).join('');
      const legend = rows.map((r, i) => '<div style="display:flex;gap:6px;align-items:center;font-size:11.5px;cursor:pointer" data-key="' + esc(r.key) + '"><span style="width:9px;height:9px;border-radius:2px;background:' + PAL[i % PAL.length] + '"></span><span style="max-width:130px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" dir="auto">' + esc(r.label) + '</span><b>' + fmt(r.value) + '</b></div>').join('');
      return '<div style="display:flex;gap:14px;align-items:center"><svg viewBox="0 0 220 220" width="170" height="170">' + arcs + '</svg><div style="display:grid;gap:3px">' + legend + '</div></div>';
    }
    if (type === 'bar') {
      const h = rows.length * 24 + 6;
      const lines = rows.map((r, i) => {
        const w = Math.max(2, (r.value / max) * (W - 190));
        return '<g data-key="' + esc(r.key) + '" style="cursor:pointer"><text x="0" y="' + (i * 24 + 15) + '" font-size="11" fill="currentColor" dir="auto">' + esc(String(r.label).slice(0, 24)) + '</text><rect x="150" y="' + (i * 24 + 4) + '" width="' + w.toFixed(1) + '" height="16" rx="3" fill="' + PAL[0] + '"/><text x="' + (156 + w).toFixed(1) + '" y="' + (i * 24 + 16) + '" font-size="11" fill="currentColor">' + fmt(r.value) + '</text></g>';
      }).join('');
      return '<svg viewBox="0 0 ' + W + ' ' + h + '" width="100%">' + lines + '</svg>';
    }
    const H = 170; const L = 34; const B = 26; const n = rows.length; const step = (W - L) / n;
    const grid = [0, 0.5, 1].map((f) => '<line x1="' + L + '" x2="' + W + '" y1="' + (H - f * (H - 10)) + '" y2="' + (H - f * (H - 10)) + '" stroke="currentColor" opacity=".12"/><text x="0" y="' + (H - f * (H - 10) + 3) + '" font-size="9" fill="currentColor" opacity=".7">' + fmt(max * f) + '</text>').join('');
    const labels = rows.map((r, i) => (n <= 12 || i % Math.ceil(n / 12) === 0 ? '<text x="' + (L + i * step + step / 2) + '" y="' + (H + 14) + '" font-size="9" text-anchor="middle" fill="currentColor" opacity=".75">' + esc(String(r.label).slice(0, 7)) + '</text>' : '')).join('');
    let body;
    if (type === 'line') {
      const pts = rows.map((r, i) => [L + i * step + step / 2, H - (r.value / max) * (H - 10)]);
      body = '<polyline fill="none" stroke="' + PAL[0] + '" stroke-width="2" points="' + pts.map((p) => p.join(',')).join(' ') + '"/>' + pts.map((p, i) => '<circle cx="' + p[0] + '" cy="' + p[1] + '" r="3.5" fill="' + PAL[0] + '" data-key="' + esc(rows[i].key) + '" style="cursor:pointer"><title>' + esc(rows[i].label) + ': ' + fmt(rows[i].value) + '</title></circle>').join('');
    } else {
      body = rows.map((r, i) => { const h = (r.value / max) * (H - 10); return '<rect x="' + (L + i * step + step * 0.15) + '" y="' + (H - h) + '" width="' + step * 0.7 + '" height="' + Math.max(1, h) + '" rx="2" fill="' + PAL[0] + '" data-key="' + esc(r.key) + '" style="cursor:pointer"><title>' + esc(r.label) + ': ' + fmt(r.value) + '</title></rect>'; }).join('');
    }
    return '<svg viewBox="0 0 ' + W + ' ' + (H + B) + '" width="100%">' + grid + body + labels + '</svg>';
  }
  const FILTERABLE = { docType: 'docType', correspondent: 'correspondent', ext: 'ext', kind: 'kind', tags: 'tags' };
  function drillDown(spec, key) {
    const f = FILTERABLE[spec.groupBy];
    if (!f || key === '__other') { toast('Drill-down works for type, correspondent, tags and format charts'); return; }
    state.insights = false; renderNav();
    state.filters = key === '(none)' ? [{ field: f, op: 'empty', value: '' }] : [{ field: f, op: f === 'tags' ? 'any' : 'is', value: key }];
    state.viewId = 'view_all'; state.nav = 'all'; state.q = '';
    renderSidebar(); renderFilterbar(); loadDocs();
  }

  async function renderInsights() {
    const wrap = document.getElementById('tablewrap');
    wrap.innerHTML = '<div class="pane" style="padding:18px"><div class="side-empty">Loading charts...</div></div>';
    try {
      const { charts, overview } = await api('/charts');
      const results = await Promise.all(charts.map((c) => api('/charts/data', { method: 'POST', body: { spec: c.spec } }).catch((e) => ({ rows: [], error: e.message }))));
      const tile = (label, v) => '<div style="border:1px solid var(--border);border-radius:10px;padding:10px 14px;background:var(--panel);min-width:120px"><div style="font-size:11px;color:var(--muted)">' + label + '</div><div style="font-size:20px;font-weight:600">' + v + '</div></div>';
      wrap.innerHTML = '<div style="padding:16px 20px;overflow:auto;height:100%">' +
        '<div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px">' +
        tile('Documents', overview.documents) + tile('Storage', bytes(overview.size)) + tile('Total amount', nf(overview.amountTotal)) +
        tile('Saved versions', overview.versions) + tile('Expiring in 30 days', overview.expiringSoon) + tile('OCR waiting', overview.ocrPending) + tile('Without summary', overview.withoutSummary) + '</div>' +
        '<div style="display:flex;gap:8px;margin-bottom:12px">' + btn('chNew', '+ New chart', 'primary-btn') + btn('chCsv', 'Export table as CSV') + '</div>' +
        '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(440px,1fr));gap:14px">' +
        charts.map((c, i) => '<div class="chart-card" data-chart="' + c.id + '" style="border:1px solid var(--border);border-radius:12px;padding:12px 14px;background:var(--panel)"><div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px"><b style="font-size:13px">' + esc(c.name) + '</b><span><button class="icon-btn tiny" data-edit="' + c.id + '" title="Edit">&#9998;</button><button class="icon-btn tiny" data-del="' + c.id + '" title="Delete">&times;</button></span></div>' + chartSvg(c.type, results[i].rows || [], c.spec) + '<div class="form-hint" style="margin-top:4px">' + (results[i].documents || 0) + ' documents</div></div>').join('') +
        '</div></div>';
      wrap.querySelectorAll('.chart-card').forEach((card) => {
        const c = charts.find((x) => x.id === card.dataset.chart);
        card.addEventListener('click', (e) => {
          const k = e.target.closest('[data-key]');
          if (k) drillDown(c.spec, k.getAttribute('data-key'));
        });
        card.querySelector('[data-edit]').addEventListener('click', () => chartEditor(c));
        card.querySelector('[data-del]').addEventListener('click', async () => { if (confirm('Delete chart "' + c.name + '"?')) { await api('/charts/' + c.id, { method: 'DELETE' }); renderInsights(); } });
      });
      document.getElementById('chNew').addEventListener('click', () => chartEditor(null));
      document.getElementById('chCsv').addEventListener('click', () => { window.location = '/api/export.csv?' + new URLSearchParams(state.filters.length ? { filters: JSON.stringify(state.filters) } : {}); });
    } catch (err) { fail(err); }
  }

  function chartEditor(chart) {
    const fields = state.boot.fields.filter((f) => f.id !== 'transcript');
    const groupOpts = fields.map((f) => [f.id, f.name]).concat([['period', 'Date (doc date, else modified)'], ['term', 'Words inside the contents'], ['root', 'Watched folder']]);
    const c = chart || { name: 'New chart', type: 'bar', spec: { groupBy: 'docType', metric: 'count', limit: 10 } };
    const sel = (id, opts, cur) => '<select id="' + id + '">' + opts.map(([v, l]) => '<option value="' + v + '"' + (v === cur ? ' selected' : '') + '>' + esc(l) + '</option>').join('') + '</select>';
    const wrap = openModal({
      title: chart ? 'Edit chart' : 'New chart', wide: true,
      body: '<div class="form-row"><label>Describe it in words (needs the AI model)</label><div style="display:flex;gap:8px"><input id="chAiText" style="flex:1" placeholder="amount per correspondent, top 10"><button class="ghost-btn" id="chAiGo">Fill in</button></div></div>' +
        '<div class="form-grid"><div class="form-row"><label>Name</label><input id="chName" value="' + esc(c.name) + '"></div><div class="form-row"><label>Chart type</label>' + sel('chType', [['bar', 'Bars'], ['column', 'Columns'], ['line', 'Line'], ['donut', 'Donut']], c.type) + '</div>' +
        '<div class="form-row"><label>Group by</label>' + sel('chGroup', groupOpts, c.spec.groupBy) + '</div><div class="form-row"><label>Date grouping</label>' + sel('chBucket', [['month', 'Month'], ['year', 'Year'], ['day', 'Day']], c.spec.bucket || 'month') + '</div>' +
        '<div class="form-row"><label>Measure</label>' + sel('chMetric', [['count', 'Number of files'], ['sum', 'Sum of'], ['avg', 'Average of']], c.spec.metric) + '</div><div class="form-row"><label>Of field</label>' + sel('chValue', [['amount', 'Amount'], ['size', 'File size'], ['pages', 'Pages']], c.spec.valueField || 'amount') + '</div>' +
        '<div class="form-row"><label>Show top</label><input id="chLimit" type="number" min="3" max="60" value="' + esc(c.spec.limit || 10) + '"></div><div class="form-row"><label>Filters</label><label class="check-row"><input type="checkbox" id="chUseFilters" ' + ((c.spec.filters || []).length ? 'checked' : '') + '> Only files matching the filters now on the table (' + state.filters.length + ')</label></div></div>' +
        '<div class="section-title">Preview</div><div id="chPrev"></div>',
      footer: '<button class="ghost-btn" data-close>Cancel</button><button class="primary-btn" id="chSave">Save chart</button>'
    });
    const read = () => ({ name: $('#chName', wrap).value.trim() || 'Chart', type: $('#chType', wrap).value, spec: { groupBy: $('#chGroup', wrap).value, bucket: $('#chBucket', wrap).value, metric: $('#chMetric', wrap).value, valueField: $('#chValue', wrap).value, limit: Number($('#chLimit', wrap).value) || 10, filters: $('#chUseFilters', wrap).checked ? state.filters : [] } });
    const prev = async () => { const v = read(); try { const r = await api('/charts/data', { method: 'POST', body: { spec: v.spec } }); $('#chPrev', wrap).innerHTML = chartSvg(v.type, r.rows, v.spec); } catch (e) { $('#chPrev', wrap).textContent = e.message; } };
    wrap.querySelectorAll('select,input').forEach((el) => el.addEventListener('change', prev));
    prev();
    $('#chAiGo', wrap).addEventListener('click', async () => {
      try {
        const r = await api('/charts/ai', { method: 'POST', body: { prompt: $('#chAiText', wrap).value } });
        $('#chName', wrap).value = r.name; $('#chType', wrap).value = r.type; $('#chGroup', wrap).value = r.spec.groupBy; $('#chMetric', wrap).value = r.spec.metric || 'count';
        if (r.spec.bucket) $('#chBucket', wrap).value = r.spec.bucket;
        if (r.spec.valueField) $('#chValue', wrap).value = r.spec.valueField;
        if (r.spec.limit) $('#chLimit', wrap).value = r.spec.limit;
        prev();
      } catch (e) { fail(e); }
    });
    $('#chSave', wrap).addEventListener('click', async () => {
      try { const v = read(); if (chart) await api('/charts/' + chart.id, { method: 'PATCH', body: v }); else await api('/charts', { method: 'POST', body: v }); closeModal(); renderInsights(); } catch (e) { fail(e); }
    });
  }

  // ---------- drawer panes ----------
  window.renderV12Pane = async function (tab, body, doc) {
    body.innerHTML = '<div class="pane"><div class="side-empty">Loading...</div></div>';
    try {
      if (tab === 'versions') {
        const r = await api('/docs/' + doc.id + '/versions');
        body.innerHTML = '<div class="pane"><div class="form-hint" style="margin-bottom:8px">Every time the file changes on disk (or is added), PaperGrid keeps a copy. Restoring saves the current file as a version first.</div>' +
          (r.versions.length ? r.versions.map((v) => '<div class="source-row" style="cursor:default"><b>Version ' + v.n + ' <span style="font-weight:400;color:var(--muted)">' + esc(v.reason) + ' &middot; ' + esc(fmtWhen(v.at)) + '</span></b><span>' + bytes(v.size) + (v.summary ? ' &middot; ' + esc(v.summary.slice(0, 120)) : '') + (v.error ? ' &middot; ' + esc(v.error) : '') + '</span><div style="margin-top:6px;display:flex;gap:6px">' +
            (v.available ? '<a class="ghost-btn" href="/api/docs/' + doc.id + '/versions/' + v.n + '/file">Download</a><button class="ghost-btn" data-restore="' + v.n + '">Restore this version</button>' : '<span class="form-hint">File copy not kept</span>') + '</div></div>').join('') : '<div class="side-empty">No versions yet</div>') + '</div>';
        body.querySelectorAll('[data-restore]').forEach((b) => b.addEventListener('click', async () => {
          if (!confirm('Replace the file on disk with version ' + b.dataset.restore + '? The current file is kept as a new version.')) return;
          try { await api('/docs/' + doc.id + '/versions/' + b.dataset.restore + '/restore', { method: 'POST' }); ok('Version restored'); state.openDoc = await api('/docs/' + doc.id); renderDrawer(); loadDocs(); } catch (e) { fail(e); }
        }));
      } else if (tab === 'history') {
        const r = await api('/docs/' + doc.id + '/history');
        body.innerHTML = '<div class="pane">' + (r.history.length ? r.history.map((h) => '<div style="padding:6px 0;border-bottom:1px solid var(--border);font-size:12px"><b>' + esc(h.type) + '</b> <span style="color:var(--muted)">' + esc(fmtWhen(h.at)) + ' &middot; ' + esc(h.by) + '</span><div dir="auto">' + esc(h.detail) + '</div></div>').join('') : '<div class="side-empty">Nothing recorded yet</div>') + '</div>';
      } else {
        const fresh = await api('/docs/' + doc.id);
        const rem = fresh.reminders || [];
        body.innerHTML = '<div class="pane"><div class="section-title">Expiry</div><div class="form-hint">' + (fresh.expiryDate ? 'Expires ' + esc(String(fresh.expiryDate).slice(0, 10)) + '. You are alerted ' + esc(((state.boot.settings.reminders || {}).leadDays || [30, 7, 1]).join(', ')) + ' days ahead.' : 'Set the Expires date on the Fields tab to get renewal alerts.') + '</div>' +
          '<div class="section-title">Alarms</div>' + (rem.length ? rem.map((r) => '<div class="source-row" style="cursor:default"><b>' + esc(r.label || 'Reminder') + '</b><span>' + esc(fmtWhen(r.at)) + (r.done ? ' &middot; done' : '') + '</span><div style="margin-top:6px;display:flex;gap:6px"><button class="ghost-btn" data-rdone="' + r.id + '">' + (r.done ? 'Reopen' : 'Done') + '</button><button class="ghost-btn" data-rdel="' + r.id + '">Delete</button></div></div>').join('') : '<div class="side-empty">No alarms on this file</div>') +
          '<div class="section-title">New alarm</div><div class="form-row"><label>When</label><input type="datetime-local" id="remAt"></div><div class="form-row"><label>Note</label><input id="remLabel" placeholder="Renew the lease"></div>' + btn('remAdd', 'Add alarm', 'primary-btn') + '</div>';
        body.querySelector('#remAdd').addEventListener('click', async () => {
          try { await api('/docs/' + doc.id + '/reminders', { method: 'POST', body: { at: body.querySelector('#remAt').value, label: body.querySelector('#remLabel').value } }); refreshAlarmCount(); window.renderV12Pane('remind', body, doc); } catch (e) { fail(e); }
        });
        body.querySelectorAll('[data-rdone]').forEach((b) => b.addEventListener('click', async () => { const r = rem.find((x) => x.id === b.dataset.rdone); await api('/docs/' + doc.id + '/reminders/' + r.id, { method: 'PATCH', body: { done: !r.done } }); refreshAlarmCount(); window.renderV12Pane('remind', body, doc); }));
        body.querySelectorAll('[data-rdel]').forEach((b) => b.addEventListener('click', async () => { await api('/docs/' + doc.id + '/reminders/' + b.dataset.rdel, { method: 'DELETE' }); refreshAlarmCount(); window.renderV12Pane('remind', body, doc); }));
      }
    } catch (err) { body.innerHTML = '<div class="pane"><div class="side-empty">' + esc(err.message) + '</div></div>'; }
  };

  // suggestion banner on the Fields tab
  const origFields = window.renderFieldsPane;
  if (typeof origFields === 'function') {
    window.renderFieldsPane = function (body, doc) {
      origFields(body, doc);
      const s = doc.suggest;
      if (!s) return;
      const bits = [s.docType && 'type "' + s.docType + '"', s.correspondent && 'from "' + s.correspondent + '"', s.tags && s.tags.length && 'tags ' + s.tags.join(', ')].filter(Boolean);
      if (!bits.length) return;
      const box = document.createElement('div');
      box.className = 'answer-box'; box.style.margin = '10px 16px 0';
      box.innerHTML = '<b>Suggested from similar files</b> (' + esc((s.basis || []).join(', ')) + ')<br>' + esc(bits.join(' | ')) + '<div style="margin-top:8px;display:flex;gap:6px"><button class="primary-btn" id="sugOk">Apply</button><button class="ghost-btn" id="sugNo">Dismiss</button></div>';
      body.prepend(box);
      box.querySelector('#sugOk').addEventListener('click', async () => { try { await api('/docs/' + doc.id + '/suggest/accept', { method: 'POST', body: {} }); state.openDoc = await api('/docs/' + doc.id); renderDrawer(); loadDocs(); refreshBoot(); } catch (e) { fail(e); } });
      box.querySelector('#sugNo').addEventListener('click', async () => { await api('/docs/' + doc.id + '/suggest/dismiss', { method: 'POST', body: {} }); state.openDoc = await api('/docs/' + doc.id); renderDrawer(); });
    };
  }

  // ---------- alarms ----------
  async function refreshAlarmCount() {
    try { const r = await api('/reminders?days=0'); state.alarmCount = r.items.length; renderNav(); } catch (e) { /* ignore */ }
  }
  async function openAlarms() {
    try {
      const r = await api('/reminders?days=90');
      const rs = state.boot.settings.reminders || {};
      const wrap = openModal({
        title: 'Alarms and expiry', wide: true,
        body: (r.items.length ? r.items.map((i) => '<div class="source-row" style="cursor:default"><b>' + esc(i.name) + ' &middot; ' + esc(i.label) + '</b><span style="color:' + (i.overdue ? 'var(--red)' : 'inherit') + '">' + esc(fmtWhen(i.at)) + ' &middot; ' + (i.overdue ? 'overdue by ' + Math.abs(i.daysLeft) + ' day(s)' : i.daysLeft + ' day(s) left') + '</span><div style="margin-top:6px;display:flex;gap:6px"><button class="ghost-btn" data-open="' + i.docId + '">Open file</button>' +
          (i.kind === 'custom' ? '<button class="ghost-btn" data-snooze="' + i.docId + '|' + i.reminderId + '">Snooze 1 day</button><button class="ghost-btn" data-done="' + i.docId + '|' + i.reminderId + '">Done</button>' : '<button class="ghost-btn" data-ack="' + i.docId + '|' + i.key + '|7">Snooze 7 days</button><button class="ghost-btn" data-ack="' + i.docId + '|' + i.key + '|0">Dismiss</button>') + '</div></div>').join('') : '<div class="side-empty">Nothing due in the next 90 days.</div>') +
          '<div class="section-title">Settings</div><label class="check-row"><input type="checkbox" id="remOn" ' + (rs.enabled !== false ? 'checked' : '') + '> Alarms on</label><label class="check-row"><input type="checkbox" id="remDesk" ' + (rs.desktop !== false ? 'checked' : '') + '> Show a Windows notification (PaperGrid must be running)</label><div class="form-row"><label>Alert this many days before an expiry date</label><input id="remLead" value="' + esc((rs.leadDays || [30, 7, 1]).join(', ')) + '"></div>',
        footer: '<button class="ghost-btn" data-close>Close</button><button class="primary-btn" id="remSave">Save settings</button>'
      });
      const pair = (v) => v.split('|');
      wrap.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', async () => { state.openDoc = await api('/docs/' + b.dataset.open); closeModal(); renderDrawer(); }));
      wrap.querySelectorAll('[data-snooze]').forEach((b) => b.addEventListener('click', async () => { const [d, id] = pair(b.dataset.snooze); await api('/docs/' + d + '/reminders/' + id, { method: 'PATCH', body: { snoozeMinutes: 1440 } }); closeModal(); refreshAlarmCount(); openAlarms(); }));
      wrap.querySelectorAll('[data-done]').forEach((b) => b.addEventListener('click', async () => { const [d, id] = pair(b.dataset.done); await api('/docs/' + d + '/reminders/' + id, { method: 'PATCH', body: { done: true } }); closeModal(); refreshAlarmCount(); openAlarms(); }));
      wrap.querySelectorAll('[data-ack]').forEach((b) => b.addEventListener('click', async () => { const [d, key, days] = pair(b.dataset.ack); await api('/reminders/ack', { method: 'POST', body: { docId: d, key, days: Number(days) } }); closeModal(); refreshAlarmCount(); openAlarms(); }));
      wrap.querySelector('#remSave').addEventListener('click', async () => {
        await api('/settings', { method: 'PATCH', body: { reminders: { enabled: wrap.querySelector('#remOn').checked, desktop: wrap.querySelector('#remDesk').checked, leadDays: wrap.querySelector('#remLead').value.split(',').map((x) => Number(x.trim())).filter((x) => x > 0) } } });
        await refreshBoot(); ok('Saved'); closeModal();
      });
    } catch (e) { fail(e); }
  }
  function listenAlarms() {
    try {
      const es = new EventSource('/api/events');
      es.addEventListener('reminder', (ev) => {
        const i = JSON.parse(ev.data);
        const msg = i.label + ': ' + i.name;
        toast(msg);
        refreshAlarmCount();
        try { if ('Notification' in window && Notification.permission === 'granted') new Notification('PaperGrid', { body: msg }); else if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission(); } catch (e) { /* ignore */ }
      });
    } catch (e) { /* ignore */ }
  }

  // ---------- rules, naming, auto-arrange ----------
  const FIELD_LABELS = { text: 'Contents (transcript + summary)', name: 'File name', folder: 'Folder path', ext: 'Format', kind: 'Kind', correspondent: 'Correspondent', docType: 'Doc type', tags: 'Tags', amount: 'Amount', size: 'Size' };
  const OPS = [['contains', 'contains'], ['notcontains', 'does not contain'], ['is', 'is'], ['startswith', 'starts with'], ['regex', 'matches regex'], ['gt', 'greater than'], ['lt', 'less than'], ['empty', 'is empty'], ['notempty', 'is not empty']];
  function ruleSummary(r) {
    const a = r.actions || {};
    const acts = [a.docType && 'type ' + a.docType, a.correspondent && 'from ' + a.correspondent, (a.addTags || []).length && 'tags ' + a.addTags.join(', '), a.expiryDays && 'expires +' + a.expiryDays + 'd', a.rename && 'rename', a.move && 'move'].filter(Boolean).join('; ');
    return (r.conditions || []).map((c) => (FIELD_LABELS[c.field] || c.field) + ' ' + c.op + ' "' + c.value + '"').join(r.match === 'any' ? ' OR ' : ' AND ') + '  =>  ' + acts;
  }
  function ruleEditor(rule, after) {
    const r = rule || { name: '', enabled: true, match: 'all', conditions: [{ field: 'text', op: 'contains', value: '' }], actions: {} };
    const a = r.actions || {};
    const condRow = (c) => '<div class="cond" style="display:flex;gap:6px;margin-bottom:6px"><select class="cf">' + Object.entries(FIELD_LABELS).map(([k, l]) => '<option value="' + k + '"' + (c.field === k ? ' selected' : '') + '>' + l + '</option>').join('') + '</select><select class="co">' + OPS.map(([k, l]) => '<option value="' + k + '"' + (c.op === k ? ' selected' : '') + '>' + l + '</option>').join('') + '</select><input class="cv" style="flex:1" dir="auto" value="' + esc(c.value) + '"><button class="icon-btn tiny cx">&times;</button></div>';
    const wrap = openModal({
      title: rule ? 'Edit rule' : 'New rule', wide: true,
      body: '<div class="form-grid"><div class="form-row"><label>Name</label><input id="rName" value="' + esc(r.name) + '"></div><div class="form-row"><label>Match</label><select id="rMatch"><option value="all"' + (r.match === 'all' ? ' selected' : '') + '>All conditions</option><option value="any"' + (r.match === 'any' ? ' selected' : '') + '>Any condition</option></select></div></div>' +
        '<div class="section-title">When a file</div><div id="rConds">' + r.conditions.map(condRow).join('') + '</div>' + btn('rAddCond', '+ Condition') +
        '<div class="section-title">Then</div><div class="form-grid"><div class="form-row"><label>Add tags (comma separated)</label><input id="rTags" value="' + esc((a.addTags || []).join(', ')) + '"></div><div class="form-row"><label>Set doc type</label><input id="rType" value="' + esc(a.docType || '') + '"></div><div class="form-row"><label>Set correspondent</label><input id="rCorr" value="' + esc(a.correspondent || '') + '"></div><div class="form-row"><label>Expires after (days from doc date)</label><input id="rExp" type="number" value="' + esc(a.expiryDays || '') + '"></div></div>' +
        '<label class="check-row"><input type="checkbox" id="rOver" ' + (a.overwrite ? 'checked' : '') + '> Replace existing type and correspondent (otherwise only fill blanks)</label><label class="check-row"><input type="checkbox" id="rRename" ' + (a.rename ? 'checked' : '') + '> Rename using the naming schema</label><label class="check-row"><input type="checkbox" id="rMove" ' + (a.move ? 'checked' : '') + '> Also move into the schema folder</label>' +
        '<div class="form-hint" id="rTest" style="margin-top:8px"></div>',
      footer: '<button class="ghost-btn" data-close>Cancel</button><button class="ghost-btn" id="rTestBtn">Test on my files</button><button class="primary-btn" id="rSave">Save rule</button>'
    });
    const bindRow = (row) => row.querySelector('.cx').addEventListener('click', () => row.remove());
    wrap.querySelectorAll('.cond').forEach(bindRow);
    wrap.querySelector('#rAddCond').addEventListener('click', () => { const d = document.createElement('div'); d.innerHTML = condRow({ field: 'text', op: 'contains', value: '' }); const row = d.firstChild; wrap.querySelector('#rConds').appendChild(row); bindRow(row); });
    const read = () => ({
      name: wrap.querySelector('#rName').value.trim() || 'Rule', match: wrap.querySelector('#rMatch').value, enabled: r.enabled !== false,
      conditions: Array.from(wrap.querySelectorAll('.cond')).map((row) => ({ field: row.querySelector('.cf').value, op: row.querySelector('.co').value, value: row.querySelector('.cv').value })),
      actions: { addTags: wrap.querySelector('#rTags').value.split(',').map((x) => x.trim()).filter(Boolean), docType: wrap.querySelector('#rType').value.trim(), correspondent: wrap.querySelector('#rCorr').value.trim(), expiryDays: Number(wrap.querySelector('#rExp').value) || 0, overwrite: wrap.querySelector('#rOver').checked, rename: wrap.querySelector('#rRename').checked, move: wrap.querySelector('#rMove').checked }
    });
    wrap.querySelector('#rTestBtn').addEventListener('click', async () => {
      try { const t = await api('/rules/test', { method: 'POST', body: read() }); wrap.querySelector('#rTest').textContent = t.matches + ' file(s) match. ' + (t.sample || []).map((s) => s.name).join(', '); } catch (e) { fail(e); }
    });
    wrap.querySelector('#rSave').addEventListener('click', async () => {
      try { if (rule && rule.id) await api('/rules/' + rule.id, { method: 'PATCH', body: read() }); else await api('/rules', { method: 'POST', body: read() }); await refreshBoot(); closeModal(); after(); } catch (e) { fail(e); }
    });
  }
  async function openRules() {
    const s = state.boot.settings;
    const aa = s.autoArrange || {}; const nm = s.naming || {};
    const rules = state.boot.rules || [];
    const wrap = openModal({
      title: 'Rules, naming and auto-arrange', wide: true,
      body: '<div class="section-title">New files</div>' +
        '<label class="check-row"><input type="checkbox" id="aoOcr" ' + (s.autoOcr !== false ? 'checked' : '') + '> Read new and changed scans automatically (transcript + summary)</label>' +
        '<label class="check-row"><input type="checkbox" id="aaOn" ' + (aa.enabled ? 'checked' : '') + '> Auto-arrange new and changed files (off by default)</label>' +
        '<div style="margin-left:22px;display:grid;gap:4px"><label class="check-row"><input type="checkbox" id="aaRules" ' + (aa.applyRules !== false ? 'checked' : '') + '> Apply my rules</label><label class="check-row"><input type="checkbox" id="aaSug" ' + (aa.suggest !== false ? 'checked' : '') + '> Suggest type, correspondent and tags from similar files (you confirm)</label><label class="check-row"><input type="checkbox" id="aaRen" ' + (aa.rename ? 'checked' : '') + '> Rename with the naming schema below</label><label class="check-row"><input type="checkbox" id="aaMove" ' + (aa.move ? 'checked' : '') + '> Move into the schema folder below</label></div>' +
        '<div class="form-hint">Renaming and moving change files on disk inside your watched folders. Every change is logged in the file History tab.</div>' +
        '<div class="section-title">Naming schema</div><div class="form-grid"><div class="form-row"><label>File name</label><input id="nmT" dir="auto" value="' + esc(nm.template || '') + '" placeholder="{date:YYYY-MM-DD}_{correspondent}_{docType}_{title}"></div><div class="form-row"><label>Folder (inside the watched folder, optional)</label><input id="nmF" dir="auto" value="' + esc(nm.folderTemplate || '') + '" placeholder="{year}/{docType}"></div></div>' +
        '<div class="form-hint">Variables: {date} {date:YYYY-MM} {year} {month} {day} {correspondent} {docType} {tags} {tag1} {amount} {title} {name} {ext} {folder} {seq:3}. Empty values drop out cleanly.</div>' +
        '<label class="check-row"><input type="checkbox" id="nmAI" ' + (nm.useAI !== false ? 'checked' : '') + '> Let the AI fill {title} and any missing type, correspondent or date (needs AI on)</label>' +
        '<div class="section-title">Rules</div><div id="ruleList">' + (rules.length ? rules.map((r) => '<div class="source-row" style="cursor:default"><b>' + esc(r.name) + (r.enabled ? '' : ' (off)') + ' <span style="font-weight:400;color:var(--muted)">applied ' + ((r.stats || {}).applied || 0) + ' times</span></b><span dir="auto">' + esc(ruleSummary(r)) + '</span><div style="margin-top:6px;display:flex;gap:6px"><button class="ghost-btn" data-toggle="' + r.id + '">' + (r.enabled ? 'Turn off' : 'Turn on') + '</button><button class="ghost-btn" data-edit="' + r.id + '">Edit</button><button class="ghost-btn" data-del="' + r.id + '">Delete</button></div></div>').join('') : '<div class="side-empty">No rules yet</div>') + '</div>' +
        '<div style="display:flex;gap:8px;margin-top:8px">' + btn('ruleNew', '+ New rule') + btn('ruleLearn', 'Learn rules from my labelled files') + btn('ruleDry', 'Preview applying rules to all files') + '</div><div id="ruleOut" style="margin-top:10px"></div>' +
        '<div class="section-title">Versions</div><label class="check-row"><input type="checkbox" id="vsOn" ' + ((s.versioning || {}).enabled !== false ? 'checked' : '') + '> Keep a copy of every version of a file</label><div class="form-grid"><div class="form-row"><label>Versions kept per file</label><input id="vsMax" type="number" value="' + esc((s.versioning || {}).maxVersions || 30) + '"></div><div class="form-row"><label>Skip copying files bigger than (MB)</label><input id="vsMB" type="number" value="' + esc((s.versioning || {}).maxFileMB || 100) + '"></div></div>',
      footer: '<button class="ghost-btn" data-close>Close</button><button class="primary-btn" id="rlSave">Save settings</button>'
    });
    const again = () => { closeModal(); openRules(); };
    wrap.querySelector('#ruleNew').addEventListener('click', () => { closeModal(); ruleEditor(null, openRules); });
    wrap.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => { closeModal(); ruleEditor(rules.find((r) => r.id === b.dataset.edit), openRules); }));
    wrap.querySelectorAll('[data-toggle]').forEach((b) => b.addEventListener('click', async () => { const r = rules.find((x) => x.id === b.dataset.toggle); await api('/rules/' + r.id, { method: 'PATCH', body: { enabled: !r.enabled } }); await refreshBoot(); again(); }));
    wrap.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => { if (!confirm('Delete this rule?')) return; await api('/rules/' + b.dataset.del, { method: 'DELETE' }); await refreshBoot(); again(); }));
    wrap.querySelector('#ruleLearn').addEventListener('click', async () => {
      const out = wrap.querySelector('#ruleOut'); out.textContent = 'Looking for patterns in your labelled files...';
      try {
        const { suggestions } = await api('/rules/suggest');
        out.innerHTML = suggestions.length ? '<div class="form-hint">PaperGrid found words that almost always go with a label you already use. Add the ones that make sense.</div>' + suggestions.map((sg, i) => '<div class="source-row" style="cursor:default"><b>' + esc(sg.name) + '</b><span dir="auto">' + esc(ruleSummary(sg)) + '<br>Would match ' + sg.evidence.wouldMatch + ' files, ' + Math.round(sg.evidence.precision * 100) + '% already carry this label.</span><div style="margin-top:6px"><button class="ghost-btn" data-add="' + i + '">Add rule</button></div></div>').join('') : '<div class="side-empty">Not enough labelled files yet. Label a few files by type, correspondent or tag, then try again.</div>';
        out.querySelectorAll('[data-add]').forEach((b) => b.addEventListener('click', async () => { await api('/rules', { method: 'POST', body: suggestions[Number(b.dataset.add)] }); await refreshBoot(); again(); }));
      } catch (e) { fail(e); }
    });
    wrap.querySelector('#ruleDry').addEventListener('click', async () => {
      const out = wrap.querySelector('#ruleOut'); out.textContent = 'Checking...';
      try {
        const r = await api('/rules/apply', { method: 'POST', body: { dryRun: true } });
        out.innerHTML = '<div class="form-hint">' + r.changed + ' of ' + r.checked + ' files would change.</div>' + (r.items || []).slice(0, 15).map((i) => '<div style="font-size:12px;padding:3px 0" dir="auto"><b>' + esc(i.name) + '</b>: ' + esc((i.rules || []).join(' | ')) + '</div>').join('') + (r.changed ? '<div style="margin-top:8px">' + btn('ruleGo', 'Apply to ' + r.changed + ' files', 'primary-btn') + '</div>' : '');
        const go = out.querySelector('#ruleGo');
        if (go) go.addEventListener('click', async () => { const x = await api('/rules/apply', { method: 'POST', body: {} }); ok(x.changed + ' files updated'); loadDocs(); refreshBoot(); });
      } catch (e) { fail(e); }
    });
    wrap.querySelector('#rlSave').addEventListener('click', async () => {
      const g = (id) => wrap.querySelector(id);
      try {
        await api('/settings', { method: 'PATCH', body: { autoOcr: g('#aoOcr').checked, autoArrange: { enabled: g('#aaOn').checked, applyRules: g('#aaRules').checked, suggest: g('#aaSug').checked, rename: g('#aaRen').checked, move: g('#aaMove').checked }, naming: { template: g('#nmT').value.trim(), folderTemplate: g('#nmF').value.trim(), useAI: g('#nmAI').checked }, versioning: { enabled: g('#vsOn').checked, maxVersions: Number(g('#vsMax').value) || 30, maxFileMB: Number(g('#vsMB').value) || 100 } } });
        await refreshBoot(); ok('Saved'); closeModal();
      } catch (e) { fail(e); }
    });
  }

  window.v12ApplyRules = async function (ids) {
    try {
      const r = await api('/rules/apply', { method: 'POST', body: { ids } });
      ok(r.changed + ' of ' + r.checked + ' files changed by rules'); state.selected.clear(); loadDocs(); refreshBoot();
    } catch (e) { fail(e); }
  };

  window.v12Rename = async function (ids) {
    const nm = state.boot.settings.naming || {};
    const sel = (id, opts, cur) => '<select id="' + id + '">' + opts.map((o) => '<option value="' + o[0] + '"' + ((cur || '') === o[0] ? ' selected' : '') + '>' + o[1] + '</option>').join('') + '</select>';
    const tokens = ['date', 'year', 'month', 'day', 'correspondent', 'docType', 'tags', 'tag1', 'amount', 'title', 'original', 'folder', 'counter'];
    const wrap = openModal({
      title: 'Rename by naming rules (' + ids.length + ' files)', wide: true,
      body: '<div class="form-row"><label>Saved rules</label><div style="display:flex;gap:6px"><select id="rnSch" style="flex:1"><option value="">Choose a saved rule...</option></select><button class="ghost-btn" id="rnSave" type="button">Save as...</button><button class="ghost-btn" id="rnDel" type="button" disabled>Delete</button></div></div>' +
        '<div class="form-grid"><div class="form-row"><label>File name</label><input id="rnT" dir="auto" value="' + esc(nm.template || '') + '" placeholder="{date:YYYY-MM-DD}_{correspondent}_{docType}_{title}"></div><div class="form-row"><label>Folder (optional)</label><input id="rnF" dir="auto" value="' + esc(nm.folderTemplate || '') + '" placeholder="{year}/{docType}"></div></div>' +
        '<div id="rnChips" style="display:flex;flex-wrap:wrap;gap:4px;margin:6px 0">' + tokens.map((t) => '<button type="button" class="filter-add" data-tok="' + t + '">{' + t + '}</button>').join('') + '</div>' +
        '<div class="form-grid"><div class="form-row"><label>Letters</label>' + sel('rnCase', [['', 'Keep as is'], ['lower', 'lower case'], ['upper', 'UPPER CASE'], ['title', 'Title Case']], nm.caseStyle) + '</div><div class="form-row"><label>Spaces</label>' + sel('rnSp', [['', 'Keep spaces'], ['underscore', 'Underscore _'], ['dash', 'Dash -'], ['dot', 'Dot .']], nm.replaceSpaces) + '</div></div>' +
        '<label class="check-row"><input type="checkbox" id="rnExt" ' + (nm.lowercaseExt ? 'checked' : '') + '> Lower-case the file extension</label>' +
        '<label class="check-row"><input type="checkbox" id="rnAI" ' + (nm.useAI === true ? 'checked' : '') + '> Use the AI for {title} and missing fields (optional)</label><div id="rnOut" style="margin-top:10px" class="form-hint">Press Preview. Nothing is renamed until you confirm. You can undo a rename afterwards.</div>',
      footer: '<button class="ghost-btn" data-close>Close</button><button class="ghost-btn" id="rnPrev">Preview</button><button class="primary-btn" id="rnGo" disabled>Rename</button>'
    });
    const q = (s) => wrap.querySelector(s);
    let items = []; let schemes = [];
    const loadSchemes = async () => {
      try { schemes = (await api('/naming/schemes')).schemes || []; } catch (e) { schemes = []; }
      q('#rnSch').innerHTML = '<option value="">Choose a saved rule...</option>' + schemes.map((s) => '<option value="' + esc(s.id) + '">' + esc(s.name) + '</option>').join('');
    };
    loadSchemes();
    q('#rnSch').addEventListener('change', () => {
      const s = schemes.find((x) => x.id === q('#rnSch').value);
      q('#rnDel').disabled = !s;
      if (s) { q('#rnT').value = s.template || ''; q('#rnF').value = s.folderTemplate || ''; }
    });
    q('#rnSave').addEventListener('click', async () => {
      const name = prompt('Name for this rule:'); if (!name) return;
      try { const r = await api('/naming/schemes', { method: 'POST', body: { name, template: q('#rnT').value.trim(), folderTemplate: q('#rnF').value.trim() } }); if ((r.warnings || []).length) ok(r.warnings[0]); await loadSchemes(); q('#rnSch').value = r.scheme.id; q('#rnDel').disabled = false; } catch (e) { fail(e); }
    });
    q('#rnDel').addEventListener('click', async () => {
      const id = q('#rnSch').value; if (!id || !confirm('Delete this saved rule? Files are not touched.')) return;
      try { await api('/naming/schemes/' + id, { method: 'DELETE' }); await loadSchemes(); q('#rnDel').disabled = true; } catch (e) { fail(e); }
    });
    q('#rnChips').addEventListener('click', (e) => {
      const t = e.target.closest('[data-tok]'); if (!t) return;
      const input = q('#rnT'); const at = input.selectionStart == null ? input.value.length : input.selectionStart;
      input.value = input.value.slice(0, at) + '{' + t.dataset.tok + '}' + input.value.slice(input.selectionEnd == null ? at : input.selectionEnd); input.focus();
    });
    const styleBody = () => ({ caseStyle: q('#rnCase').value, replaceSpaces: q('#rnSp').value, lowercaseExt: q('#rnExt').checked });
    q('#rnPrev').addEventListener('click', async () => {
      const out = q('#rnOut'); out.textContent = 'Working out names...';
      try {
        await api('/settings', { method: 'PATCH', body: { naming: styleBody() } });
        const r = await api('/naming/preview', { method: 'POST', body: { ids, template: q('#rnT').value.trim(), folderTemplate: q('#rnF').value.trim(), useAI: q('#rnAI').checked } });
        items = r.items.filter((i) => i.changed);
        const plan = items.length ? (await api('/naming/apply', { method: 'POST', body: { items, dryRun: true } })).plan : [];
        const state1 = {}; plan.forEach((p) => { state1[p.id] = p; });
        items = items.filter((i) => (state1[i.id] || {}).status === 'ok');
        out.innerHTML = r.items.filter((i) => i.changed).slice(0, 200).map((i) => { const p = state1[i.id] || {}; const bad = p.status && p.status !== 'ok';
          return '<div style="padding:4px 0;border-bottom:1px solid var(--border);font-size:12px" dir="auto"><span style="color:var(--muted)">' + esc((i.fromFolder ? i.fromFolder + '/' : '') + i.from) + '</span><br><b>' + esc((i.toFolder ? i.toFolder + '/' : '') + i.to) + '</b>' + (bad ? ' <span style="color:var(--danger,#c33)">will be skipped: ' + esc(p.reason || p.status) + '</span>' : '') + (i.note ? ' <span class="form-hint">' + esc(i.note) + '</span>' : '') + '</div>'; }).join('') || 'Nothing would change.';
        q('#rnGo').disabled = !items.length;
      } catch (e) { out.textContent = e.message; }
    });
    q('#rnGo').addEventListener('click', async () => {
      if (!confirm('Rename ' + items.length + ' file' + (items.length === 1 ? '' : 's') + ' on disk? Existing files are never overwritten, and you can undo this.')) return;
      try {
        const r = await api('/naming/apply', { method: 'POST', body: { items, confirm: true } });
        const msg = r.renamed + ' renamed' + ((r.skipped || []).length ? ', ' + r.skipped.length + ' skipped' : '') + ((r.failed || []).length ? ', ' + r.failed.length + ' failed: ' + r.failed[0].error : '');
        state.selected.clear(); loadDocs();
        if (r.batchId) {
          q('#rnOut').innerHTML = '<div>' + esc(msg) + '</div>';
          const undo = document.createElement('button'); undo.className = 'primary-btn'; undo.textContent = 'Undo this rename'; q('#rnOut').appendChild(undo);
          q('#rnGo').disabled = true;
          undo.addEventListener('click', async () => { try { const u = await api('/naming/undo', { method: 'POST', body: { batchId: r.batchId } }); ok(u.restored + ' restored' + ((u.left || []).length ? ', ' + u.left.length + ' left alone' : '')); closeModal(); loadDocs(); } catch (e) { fail(e); } });
        } else { ok(msg); closeModal(); }
      } catch (e) { fail(e); }
    });
  };

  // ---------- automation ----------
  function snippets(base, token) {
    const T = token || 'YOUR_TOKEN';
    return {
      'Apps Script: pull search into a Sheet': "function importFromPaperGrid() {\n  const base = '" + base + "'; // must be reachable from Google, e.g. a tunnel URL\n  const res = UrlFetchApp.fetch(base + '/api/v1/docs?format=csv&q=' + encodeURIComponent('invoice'), {\n    headers: { Authorization: 'Bearer " + T + "' }\n  });\n  const rows = Utilities.parseCsv(res.getContentText());\n  const sh = SpreadsheetApp.getActiveSheet();\n  sh.clear();\n  sh.getRange(1, 1, rows.length, rows[0].length).setValues(rows);\n}",
      'Apps Script: receive PaperGrid pushes': "// Deploy as a web app (Execute as: me, Access: anyone). Put its URL in a PaperGrid webhook.\nfunction doPost(e) {\n  const type = e.postData.type;\n  const sh = SpreadsheetApp.getActiveSheet();\n  if (type.indexOf('text/csv') === 0) {\n    const rows = Utilities.parseCsv(e.postData.contents);\n    sh.getRange(sh.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);\n  } else {\n    const m = JSON.parse(e.postData.contents);\n    sh.appendRow([new Date(), m.event, m.doc && m.doc.name, m.doc && m.doc.docType]);\n  }\n  return ContentService.createTextOutput('ok');\n}",
      'curl': "curl -H \"Authorization: Bearer " + T + "\" \"" + base + "/api/v1/docs?q=contract&format=csv\" -o results.csv\ncurl -X POST -H \"Authorization: Bearer " + T + "\" -H \"Content-Type: application/json\" -d '{\"question\":\"What is the notice period?\"}' " + base + "/api/v1/ask",
      'Python': "import requests\nH = {'Authorization': 'Bearer " + T + "'}\nr = requests.get('" + base + "/api/v1/docs', headers=H, params={'q': 'invoice', 'mode': 'hybrid', 'limit': 50})\nfor d in r.json()['docs']:\n    print(d['name'], d['docType'], d['amount'])\nprint(requests.post('" + base + "/api/v1/ask', headers=H, json={'question': 'total of March invoices?'}).json()['answer'])"
    };
  }
  async function openAutomation(newToken) {
    try {
      const [tk, wh] = await Promise.all([api('/tokens'), api('/webhooks')]);
      const base = location.origin;
      const sn = snippets(base, newToken);
      const wrap = openModal({
        title: 'Automation and API', wide: true,
        body: '<div class="form-hint">Send files and search results to Google Sheets, Apps Script, Zapier or your own code, or pull them from PaperGrid. The API listens on this computer only. To reach it from the internet use a tunnel such as Cloudflare Tunnel or ngrok: tunnelled requests can only use the token-protected /api/v1 API, never the app itself.</div>' +
          '<div class="section-title">API tokens</div>' + (newToken ? '<div class="answer-box" style="margin-bottom:8px">New token (shown once, copy it now):<br><b style="user-select:all">' + esc(newToken) + '</b></div>' : '') +
          (tk.tokens.length ? tk.tokens.map((t) => '<div class="source-row" style="cursor:default"><b>' + esc(t.name) + ' <span style="font-weight:400;color:var(--muted)">' + esc(t.prefix) + '... ' + esc(t.scope) + '</span></b><span>Last used ' + (t.lastUsedAt ? esc(fmtWhen(t.lastUsedAt)) : 'never') + '</span><div style="margin-top:6px"><button class="ghost-btn" data-deltok="' + t.id + '">Revoke</button></div></div>').join('') : '<div class="side-empty">No tokens yet</div>') +
          '<div style="display:flex;gap:8px;margin-top:8px"><input id="tkName" placeholder="Name, e.g. Google Sheets" style="flex:1"><select id="tkScope"><option value="read">Read only</option><option value="write">Read and edit</option></select>' + btn('tkNew', 'Create token', 'primary-btn') + '</div>' +
          '<div class="section-title">Push to a URL (webhooks)</div>' + (wh.webhooks.length ? wh.webhooks.map((h) => '<div class="source-row" style="cursor:default"><b>' + esc(h.name) + ' <span style="font-weight:400;color:var(--muted)">' + esc(h.format.toUpperCase()) + (h.enabled ? '' : ', off') + '</span></b><span style="word-break:break-all">' + esc(h.url) + '<br>Events: ' + esc((h.events || []).join(', ') || 'none') + (h.everyMinutes ? ' &middot; every ' + h.everyMinutes + ' min' : '') + ' &middot; Last: ' + esc(h.lastStatus || 'never') + (h.lastError ? ' (' + esc(h.lastError) + ')' : '') + '</span><div style="margin-top:6px;display:flex;gap:6px"><button class="ghost-btn" data-hsend="' + h.id + '">Send results now</button><button class="ghost-btn" data-htest="' + h.id + '">Test</button><button class="ghost-btn" data-hoff="' + h.id + '">' + (h.enabled ? 'Turn off' : 'Turn on') + '</button><button class="ghost-btn" data-hdel="' + h.id + '">Delete</button></div></div>').join('') : '<div class="side-empty">No webhooks yet</div>') +
          '<div class="form-grid" style="margin-top:8px"><div class="form-row"><label>Name</label><input id="whName" placeholder="Invoices to Sheets"></div><div class="form-row"><label>URL (Apps Script web app, Zapier, ...)</label><input id="whUrl" placeholder="https://script.google.com/macros/s/.../exec"></div><div class="form-row"><label>Format</label><select id="whFmt"><option value="csv">CSV</option><option value="json">JSON</option></select></div><div class="form-row"><label>Secret (optional, signs each post)</label><input id="whSec"></div><div class="form-row"><label>Send when</label><div style="display:grid;gap:2px"><label class="check-row"><input type="checkbox" class="whEv" value="doc.added" checked> a file is added</label><label class="check-row"><input type="checkbox" class="whEv" value="doc.updated" checked> a file changes</label><label class="check-row"><input type="checkbox" class="whEv" value="doc.deleted"> a file disappears</label><label class="check-row"><input type="checkbox" class="whEv" value="reminder.due"> an alarm or expiry is due</label><label class="check-row"><input type="checkbox" class="whEv" value="scan.finished"> a scan finishes</label></div></div><div class="form-row"><label>Or push the current search every N minutes (0 = off)</label><input id="whEvery" type="number" value="0"><label class="check-row"><input type="checkbox" id="whText"> include full transcripts</label></div></div>' +
          '<div class="form-hint">Scheduled pushes and "Send results now" use: <b id="whScope"></b></div>' + btn('whAdd', 'Add webhook', 'primary-btn') +
          ((wh.recent || []).length ? '<div class="section-title">Recent deliveries</div>' + wh.recent.slice(0, 8).map((r) => '<div style="font-size:11.5px">' + esc(fmtWhen(r.at)) + ' &middot; ' + esc(r.hook) + ' &middot; ' + esc(r.event) + ' &middot; ' + (r.ok ? 'ok' : 'failed ' + esc(r.error || '')) + '</div>').join('') : '') +
          '<div class="section-title">Code to copy</div>' + Object.entries(sn).map(([k, v]) => '<details style="margin-bottom:6px"><summary style="cursor:pointer;font-size:12.5px">' + esc(k) + '</summary><pre class="answer-box" style="user-select:all;font-size:11.5px;overflow:auto;direction:ltr;text-align:left">' + esc(v) + '</pre></details>').join('') +
          '<div class="form-hint">Endpoints: GET /api/v1/docs (q, mode=keyword|hybrid|semantic, filters, format=json|csv, fields, include=transcript, limit, offset), GET /api/v1/docs/:id, GET /api/v1/docs/:id/file, POST /api/v1/ask, PATCH /api/v1/docs/:id and POST /api/v1/scan (edit tokens), GET /api/v1/stats. Export the current table: <a href="/api/export.csv">CSV</a>.</div>'
      });
      const scope = state.q ? 'the search "' + state.q + '"' : (state.viewId ? 'the current saved view' : 'the current filters') + (state.filters.length ? ' (' + state.filters.length + ' filter(s))' : ' (everything)');
      wrap.querySelector('#whScope').textContent = scope;
      wrap.querySelector('#tkNew').addEventListener('click', async () => { try { const r = await api('/tokens', { method: 'POST', body: { name: wrap.querySelector('#tkName').value || 'Automation', scope: wrap.querySelector('#tkScope').value } }); closeModal(); openAutomation(r.token); } catch (e) { fail(e); } });
      wrap.querySelectorAll('[data-deltok]').forEach((b) => b.addEventListener('click', async () => { if (confirm('Revoke this token? Anything using it stops working.')) { await api('/tokens/' + b.dataset.deltok, { method: 'DELETE' }); closeModal(); openAutomation(); } }));
      wrap.querySelector('#whAdd').addEventListener('click', async () => {
        try {
          await api('/webhooks', { method: 'POST', body: { name: wrap.querySelector('#whName').value || 'Webhook', url: wrap.querySelector('#whUrl').value.trim(), format: wrap.querySelector('#whFmt').value, secret: wrap.querySelector('#whSec').value, events: Array.from(wrap.querySelectorAll('.whEv:checked')).map((x) => x.value), everyMinutes: Number(wrap.querySelector('#whEvery').value) || 0, includeText: wrap.querySelector('#whText').checked, scope: { viewId: state.viewId || undefined, q: state.q || undefined, mode: state.q ? state.mode : undefined, filters: state.viewId ? undefined : state.filters } } });
          await refreshBoot(); closeModal(); openAutomation();
        } catch (e) { fail(e); }
      });
      const act = (attr, fn) => wrap.querySelectorAll('[' + attr + ']').forEach((b) => b.addEventListener('click', async () => { try { await fn(b.getAttribute(attr), b); } catch (e) { fail(e); } }));
      act('data-hsend', async (id) => { const r = await api('/webhooks/' + id + '/send', { method: 'POST' }); ok('Sent ' + r.count + ' rows'); });
      act('data-htest', async (id) => { await api('/webhooks/' + id + '/test', { method: 'POST' }); ok('Test delivered'); });
      act('data-hoff', async (id) => { const h = wh.webhooks.find((x) => x.id === id); await api('/webhooks/' + id, { method: 'PATCH', body: { enabled: !h.enabled } }); closeModal(); openAutomation(); });
      act('data-hdel', async (id) => { if (confirm('Delete this webhook?')) { await api('/webhooks/' + id, { method: 'DELETE' }); closeModal(); openAutomation(); } });
    } catch (e) { fail(e); }
  }

  // ---------- backup ----------
  async function openBackup() {
    const s = state.boot.settings; const bk = s.backup || {}; const dr = s.drive || {};
    const wrap = openModal({
      title: 'Backup and restore', wide: true,
      body: '<div class="form-hint">A backup holds your settings, fields, views, tags, rules, charts, webhooks, every file\'s labels, notes, history, alarms and transcripts, and your Ask history. It does not hold the original files, saved file versions or search vectors (rebuild those with Build semantic index). API keys and tokens are left out.</div>' +
        '<div class="section-title">This computer or Google Drive for desktop</div><div class="form-grid"><div class="form-row"><label>Backup folder</label><input id="bkDir" value="' + esc(bk.dir || '') + '" placeholder="G:\\My Drive\\PaperGrid backups"></div><div class="form-row"><label>Keep newest</label><input id="bkKeep" type="number" value="' + esc(bk.keep || 14) + '"></div></div>' +
        '<label class="check-row"><input type="checkbox" id="bkAuto" ' + (bk.auto ? 'checked' : '') + '> Back up automatically every <input id="bkHours" type="number" style="width:70px" value="' + esc(bk.everyHours || 24) + '"> hours</label><label class="check-row"><input type="checkbox" id="bkText" ' + (bk.includeText !== false ? 'checked' : '') + '> Include transcripts (larger, saves re-reading every scan)</label>' +
        '<div class="form-hint">Last: ' + (bk.lastBackupAt ? esc(fmtWhen(bk.lastBackupAt)) : 'never') + (bk.lastError ? ' (error: ' + esc(bk.lastError) + ')' : '') + '</div><div style="display:flex;gap:8px;flex-wrap:wrap">' + btn('bkNow', 'Back up now to the folder', 'primary-btn') + btn('bkDl', 'Download a backup file') + btn('bkLocalRestore', 'Restore latest from the folder') + '</div>' +
        '<div class="section-title">Google Drive (direct)</div><div class="form-hint">One-time setup: in Google Cloud Console create an OAuth client of type "Desktop app", turn on the Drive API, and paste its client ID and secret here. PaperGrid only sees the files it creates (drive.file access). If the consent screen is left in Testing mode Google expires the sign-in after 7 days, so publish it or reconnect.</div>' +
        '<div class="form-grid"><div class="form-row"><label>Client ID</label><input id="drId" value="' + esc(dr.clientId || '') + '"></div><div class="form-row"><label>Client secret' + (dr.secretSet ? ' (saved)' : '') + '</label><input id="drSec" type="password" placeholder="' + (dr.secretSet ? 'leave empty to keep' : '') + '"></div><div class="form-row"><label>Drive folder name</label><input id="drFolder" value="' + esc(dr.folderName || 'PaperGrid Backups') + '"></div></div>' +
        '<label class="check-row"><input type="checkbox" id="drAuto" ' + (dr.auto ? 'checked' : '') + '> Also upload automatically on the same schedule</label><div class="form-hint">Status: ' + (dr.connected ? 'connected' : 'not connected') + '. Last upload: ' + (dr.lastBackupAt ? esc(fmtWhen(dr.lastBackupAt)) : 'never') + (dr.lastError ? ' (error: ' + esc(dr.lastError) + ')' : '') + '</div>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap">' + btn('drSave', 'Save Drive settings') + btn('drConnect', dr.connected ? 'Reconnect' : 'Connect Google Drive') + btn('drNow', 'Back up to Drive now', 'primary-btn') + btn('drList', 'Show Drive backups') + (dr.connected ? btn('drOff', 'Disconnect') : '') + '</div><div id="drOut" style="margin-top:8px"></div>' +
        '<div class="section-title">Restore from a file</div><div class="form-row"><label>Backup file (.json.gz)</label><input type="file" id="rsFile" accept=".gz,.json"></div><label class="check-row"><input type="checkbox" id="rsSchemaOnly"> Only settings and schema (skip file labels, notes and transcripts)</label><div class="form-hint">Restoring merges: it never deletes your files or overwrites labels you have already set. File data is matched by content or path.</div>' + btn('rsGo', 'Restore from file'),
      footer: '<button class="ghost-btn" data-close>Close</button><button class="primary-btn" id="bkSave">Save backup settings</button>'
    });
    const g = (id) => wrap.querySelector(id);
    const saveSettings = async () => {
      await api('/settings', { method: 'PATCH', body: { backup: { dir: g('#bkDir').value.trim(), keep: Number(g('#bkKeep').value) || 14, auto: g('#bkAuto').checked, everyHours: Number(g('#bkHours').value) || 24, includeText: g('#bkText').checked }, drive: { clientId: g('#drId').value.trim(), clientSecret: g('#drSec').value, folderName: g('#drFolder').value.trim(), auto: g('#drAuto').checked } } });
      await refreshBoot();
    };
    g('#bkSave').addEventListener('click', async () => { try { await saveSettings(); ok('Saved'); closeModal(); } catch (e) { fail(e); } });
    g('#drSave').addEventListener('click', async () => { try { await saveSettings(); ok('Saved'); } catch (e) { fail(e); } });
    g('#bkNow').addEventListener('click', async () => { try { await saveSettings(); const r = await api('/backup/local', { method: 'POST' }); ok('Backup written: ' + r.file); } catch (e) { fail(e); } });
    g('#bkDl').addEventListener('click', () => { window.location = '/api/backup/download?text=' + (g('#bkText').checked ? '1' : '0'); });
    g('#bkLocalRestore').addEventListener('click', async () => { if (!confirm('Merge the newest backup in the folder into this library?')) return; try { const r = await api('/backup/restore-local', { method: 'POST', body: { mode: g('#rsSchemaOnly').checked ? 'schema' : 'all' } }); await refreshBoot(); loadDocs(); ok('Restored: ' + r.documentsMatched + ' files matched'); } catch (e) { fail(e); } });
    g('#drConnect').addEventListener('click', async () => { try { await saveSettings(); const r = await api('/drive/auth-url', { method: 'POST' }); window.open(r.url, '_blank'); ok('Finish signing in in the new tab'); } catch (e) { fail(e); } });
    g('#drNow').addEventListener('click', async () => { try { await saveSettings(); g('#drOut').textContent = 'Uploading...'; const r = await api('/backup/drive', { method: 'POST' }); g('#drOut').textContent = 'Uploaded ' + r.name + ' (' + bytes(r.bytes) + ')'; refreshBoot(); } catch (e) { g('#drOut').textContent = e.message; } });
    const off = g('#drOff'); if (off) off.addEventListener('click', async () => { await api('/settings', { method: 'PATCH', body: { drive: { disconnect: true } } }); await refreshBoot(); closeModal(); openBackup(); });
    g('#drList').addEventListener('click', async () => {
      try {
        const r = await api('/backup/drive/list');
        g('#drOut').innerHTML = r.files.length ? r.files.map((f) => '<div class="source-row" style="cursor:default"><b>' + esc(f.name) + '</b><span>' + esc(fmtWhen(f.createdTime)) + ' &middot; ' + bytes(Number(f.size) || 0) + '</span><div style="margin-top:6px"><button class="ghost-btn" data-rd="' + f.id + '">Restore this backup</button></div></div>').join('') : 'No backups in Drive yet';
        g('#drOut').querySelectorAll('[data-rd]').forEach((b) => b.addEventListener('click', async () => { if (!confirm('Merge this backup into the library?')) return; try { const x = await api('/backup/restore-drive', { method: 'POST', body: { fileId: b.dataset.rd, mode: g('#rsSchemaOnly').checked ? 'schema' : 'all' } }); await refreshBoot(); loadDocs(); ok('Restored: ' + x.documentsMatched + ' files matched'); } catch (e) { fail(e); } }));
      } catch (e) { g('#drOut').textContent = e.message; }
    });
    g('#rsGo').addEventListener('click', async () => {
      const f = g('#rsFile').files[0]; if (!f) return toast('Choose a backup file first', 'error');
      try { const res = await fetch('/api/backup/restore?mode=' + (g('#rsSchemaOnly').checked ? 'schema' : 'all'), { method: 'POST', body: f }); const j = await res.json(); if (!res.ok) throw new Error(j.error); await refreshBoot(); loadDocs(); ok('Restored: ' + j.documentsMatched + ' files matched, ' + j.documentsUnmatched + ' not found on this computer'); } catch (e) { fail(e); }
    });
  }

  // ---------- model guide ----------
  function openModels() {
    const row = (title, size, note, kind, patch) => '<div class="source-row" style="cursor:default"><b>' + esc(title) + ' <span style="font-weight:400;color:var(--muted)">' + esc(size) + '</span></b><span>' + esc(note) + '</span>' + (patch ? '<div style="margin-top:6px"><button class="ghost-btn" data-apply="' + esc(JSON.stringify({ kind, patch })) + '">Use this</button></div>' : '') + '</div>';
    const G = 'https://generativelanguage.googleapis.com/v1beta/openai';
    const O = 'http://127.0.0.1:11434/v1';
    const wrap = openModal({
      title: 'Model guide: local up to about 3 GB, or cloud', wide: true,
      body: '<div class="form-hint">Sizes are download sizes from the Ollama model pages. A model needs a bit more GPU memory than its file size once context is added; Ollama spills the rest to normal RAM and CPU, which is slower but works.</div>' +
        '<div class="section-title">Reading scans and photos (Arabic + English vision OCR)</div>' +
        row('Tesseract (ara+eng)', 'CPU only, tiny', 'No GPU needed, the always-available fallback. Fine for clean printed pages, weak on tashkeel, photos and handwriting.', null, null) +
        row('Qwen2.5-VL 3B (Ollama)', '3.2 GB', 'Best local choice near 3 GB. Multilingual, reads Arabic. Expect partial CPU offload on a 3 GB GPU.', 'vlm', { enabled: true, baseUrl: O, model: 'qwen2.5vl:3b' }) +
        row('Qari-OCR v0.3 2B (Arabic specialist, manual setup)', '2B parameters', 'A Qwen2-VL-2B model tuned for Arabic OCR, from NAMAA-Space. Not in the Ollama library as far as I verified: run a quantised GGUF in LM Studio or llama.cpp and use the Other local server preset.', 'vlm', { enabled: true, baseUrl: 'http://127.0.0.1:1234/v1', model: '' }) +
        row('Gemini 3.8 Flash (cloud)', 'free tier', 'Strongest all-round option here. Sends page images to Google. Free tier limits apply.', 'vlm', { enabled: true, baseUrl: G, model: 'gemini-3.8-flash' }) +
        row('Gemini 3.5 Flash-Lite (cloud)', 'free tier', 'Cheaper and faster, a bit less accurate on messy mixed Arabic and English.', 'vlm', { enabled: true, baseUrl: G, model: 'gemini-3.5-flash-lite' }) +
        '<div class="section-title">Search by meaning (embeddings)</div>' +
        row('EmbeddingGemma 300M (Ollama)', '622 MB', 'Small, fast, multilingual.', 'embed', { enabled: true, baseUrl: O, model: 'embeddinggemma' }) +
        row('BGE-M3 (Ollama)', '567M parameters', 'Strong multilingual retrieval including Arabic, a good default for 5,000 files.', 'embed', { enabled: true, baseUrl: O, model: 'bge-m3' }) +
        row('Qwen3-Embedding 0.6B (Ollama)', '639 MB', 'Multilingual, long inputs.', 'embed', { enabled: true, baseUrl: O, model: 'qwen3-embedding:0.6b' }) +
        row('Gemini Embedding 2 (cloud)', 'free tier', 'No local install. Sends text to Google.', 'embed', { enabled: true, baseUrl: G, model: 'gemini-embedding-2' }) +
        '<div class="section-title">Summaries and the Ask box</div>' +
        row('Qwen2.5 3B (Ollama)', '1.9 GB', 'Local summaries and answers. About 3.4 GB of GPU memory at an 8K context, so it may share with CPU on a 3 GB card.', 'ai', { enabled: true, baseUrl: O, model: 'qwen2.5:3b' }) +
        row('Gemini 3.8 Flash (cloud)', 'free tier', 'Much better Arabic summaries and grounded answers.', 'ai', { enabled: true, baseUrl: G, model: 'gemini-3.8-flash' }) +
        '<div class="form-hint">Cloud models need an API key from Google AI Studio: add it in Settings after pressing Use this. Local models need Ollama installed and the model pulled, for example: ollama pull bge-m3.</div>',
      footer: '<button class="ghost-btn" data-close>Close</button><button class="ghost-btn" id="mdSettings">Open Settings</button>'
    });
    wrap.querySelectorAll('[data-apply]').forEach((b) => b.addEventListener('click', async () => {
      const { kind, patch } = JSON.parse(b.dataset.apply);
      try { await api('/settings', { method: 'PATCH', body: { [kind]: patch } }); await refreshBoot(); ok('Saved. Open Settings to add a key if needed, then press Test.'); } catch (e) { fail(e); }
    }));
    wrap.querySelector('#mdSettings').addEventListener('click', () => { closeModal(); openSettingsModal(); });
  }

  // ---------- start ----------
  function start() {
    if (typeof state === 'undefined' || !state.boot) { setTimeout(start, 200); return; }
    renderNav(); refreshAlarmCount(); listenAlarms();
    setInterval(refreshAlarmCount, 120000);
  }
  start();
})();

// ---------- app updates (desktop app only) ----------
(function () {
  const U = window.papergridUpdate;
  if (!U) return; // plain browser or server build: no updater
  let st = null;
  const subs = [];
  function describe(s) {
    if (!s) return { text: '', btn: null };
    const v = s.version ? ' ' + s.version : '';
    switch (s.status) {
      case 'checking': return { text: 'Checking for updates...', btn: null };
      case 'downloading': return { text: 'Downloading PaperGrid' + v + (s.percent ? ' (' + s.percent + '%)' : '...'), btn: null, pct: s.percent || 0 };
      case 'ready': return { text: 'PaperGrid' + v + ' is ready. Restart to install it.', btn: { label: 'Restart and update', act: 'install' }, kind: 'ready' };
      case 'available': return { text: 'PaperGrid' + v + ' is available (you have ' + s.current + ').', btn: { label: 'Download', act: 'download' }, kind: 'new' };
      case 'current': return { text: 'You are on the latest version (' + s.current + ').', btn: { label: 'Check again', act: 'check' } };
      case 'error': return { text: 'Could not check for updates: ' + (s.error || 'unknown error'), btn: { label: 'Try again', act: 'check' }, kind: 'error' };
      default: return { text: 'Version ' + (s.current || '') + '.', btn: { label: 'Check for updates', act: 'check' } };
    }
  }
  async function act(a) {
    if (a === 'install') return U.install();
    if (a === 'download') return U.openDownload();
    st = await U.check(); render();
  }
  function render() {
    const d = describe(st);
    const banner = document.getElementById('updBanner');
    if (banner) {
      const show = st && ['downloading', 'ready', 'available'].includes(st.status);
      banner.hidden = !show;
      banner.className = 'upd-banner ' + (d.kind || '');
      banner.innerHTML = '<span class="upd-msg"></span>' + (d.pct !== undefined ? '<span class="upd-bar"><i style="width:' + d.pct + '%"></i></span>' : '') + (d.btn && show ? '<button class="primary-btn" data-act="' + d.btn.act + '">' + d.btn.label + '</button>' : '');
      banner.querySelector('.upd-msg').textContent = d.text;
    }
    const vb = document.getElementById('verBtn');
    if (vb && st) {
      vb.hidden = false;
      document.getElementById('verNum').textContent = st.current;
      document.getElementById('verDot').hidden = !['available', 'downloading', 'ready'].includes(st.status);
    }
    subs.forEach((f) => f());
  }
  window.pgUpdateBind = function (box) {
    if (!box) return;
    const draw = () => {
      const d = describe(st);
      box.innerHTML = '<span class="upd-line"></span>' + (d.btn ? '<button class="ghost-btn" data-act="' + d.btn.act + '">' + d.btn.label + '</button>' : '');
      box.querySelector('.upd-line').textContent = d.text + (st && st.portable ? ' (Portable build: updates are downloaded manually.)' : '');
    };
    box.addEventListener('click', (e) => { const b = e.target.closest('[data-act]'); if (b) act(b.dataset.act); });
    subs.push(() => { if (box.isConnected) draw(); });
    draw();
  };
  function mount() {
    const main = document.querySelector('.main');
    if (main && !document.getElementById('updBanner')) {
      const b = document.createElement('div'); b.id = 'updBanner'; b.hidden = true;
      b.addEventListener('click', (e) => { const x = e.target.closest('[data-act]'); if (x) act(x.dataset.act); });
      main.insertBefore(b, main.firstChild);
    }
    const vb = document.getElementById('verBtn');
    if (vb) vb.addEventListener('click', () => { if (typeof openSettingsModal === 'function') openSettingsModal(); });
    U.onState((s) => { st = s; render(); });
    U.getState().then((s) => { st = s; render(); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
})();
