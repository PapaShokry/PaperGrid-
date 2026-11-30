'use strict';
/** Bulk selection and bulk actions. */

// ---------------- bulk ----------------
async function bulkAction(kind) {
  const ids = Array.from(state.selected);
  if (!ids.length) return;
  try {
    if (kind === 'clear') {
      state.selected.clear();
      renderFilterbar();
      renderTable();
      return;
    }
    if (kind === 'rename') return window.v12Rename(ids);
    if (kind === 'rules') return window.v12ApplyRules(ids);
    if (kind === 'tag') {
      const value = await askText('Add a tag', 'Tag for ' + ids.length + ' document(s)', { placeholder: 'invoice' });
      if (!value) return;
      await api('/docs/bulk', { method: 'POST', body: { ids, addTags: [value] } });
      toast('Tag added');
    } else if (kind === 'correspondent') {
      const value = await askText('Set correspondent', 'Correspondent for ' + ids.length + ' document(s)', { list: 'dl-corr' });
      if (!value) return;
      await api('/docs/bulk', { method: 'POST', body: { ids, patch: { correspondent: value } } });
      toast('Correspondent set');
    } else if (kind === 'type') {
      const value = await askText('Set doc type', 'Doc type for ' + ids.length + ' document(s)', { list: 'dl-type' });
      if (!value) return;
      await api('/docs/bulk', { method: 'POST', body: { ids, patch: { docType: value } } });
      toast('Doc type set');
    } else if (kind === 'ocr') {
      toast('Running OCR on ' + ids.length + ' document(s)…');
      for (const id of ids) {
        try { await api('/docs/' + id + '/ocr', { method: 'POST' }); } catch (err) { /* keep going */ }
      }
      toast('OCR finished');
    } else if (kind === 'summarize') {
      toast('Summarising ' + ids.length + ' document(s)…');
      for (const id of ids) {
        try { await api('/docs/' + id + '/summarize', { method: 'POST' }); } catch (err) { /* keep going */ }
      }
      toast('Summaries finished');
    } else if (kind === 'trash') {
      if (!confirm('Move ' + ids.length + ' file(s) to the PaperGrid trash?')) return;
      for (const id of ids) {
        try { await api('/docs/' + id + '/trash', { method: 'POST' }); } catch (err) { /* keep going */ }
      }
      toast('Moved to trash');
    }
    state.selected.clear();
    await loadDocs();
    await refreshBoot();
  } catch (err) { toast(err.message, 'error'); }
}
