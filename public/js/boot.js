'use strict';
/** Loads bootstrap data and starts live updates. */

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

// Report script errors to the PaperGrid activity log (message and place only).
window.addEventListener('error', (e) => {
  try { fetch('/api/debug/client-error', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: e.message, where: (e.filename || '').split('/').pop() + ':' + e.lineno }) }); } catch (x) { /* ignore */ }
});
window.addEventListener('unhandledrejection', (e) => {
  try { fetch('/api/debug/client-error', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: String((e.reason && e.reason.message) || e.reason), where: 'promise' }) }); } catch (x) { /* ignore */ }
});
