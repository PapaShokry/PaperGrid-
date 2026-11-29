'use strict';
/** Chart data and the insights overview computed from the library. */
const path = require('path');
const util = require('./util');
const { tokens } = require('./text');

// spec: { groupBy, bucket: 'day'|'month'|'year', metric: 'count'|'sum'|'avg', valueField, limit, filters, sort: 'value'|'label' }
// groupBy is any field id (builtin or custom), or one of: period (doc date, else modified), term (words in the transcripts), root, month
const DATE_FIELDS = new Set(['docDate', 'mtime', 'addedAt', 'updatedAt', 'expiryDate', 'period']);

function bucketLabel(iso, bucket) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  if (bucket === 'year') return String(y);
  if (bucket === 'day') return y + '-' + m + '-' + String(d.getUTCDate()).padStart(2, '0');
  return y + '-' + m;
}

function keysFor(store, doc, spec) {
  const g = spec.groupBy;
  if (g === 'term') return Array.from(new Set(tokens((store.readText(doc.id) || doc.excerpt || '').slice(0, 20000))));
  if (g === 'root') { const r = store.getRoot(doc.rootId); return [r ? r.label : 'Unknown']; }
  if (DATE_FIELDS.has(g)) {
    const v = g === 'period' ? (doc.docDate || (doc.mtime ? new Date(doc.mtime).toISOString() : null)) : (g === 'mtime' && typeof doc.mtime === 'number' ? new Date(doc.mtime).toISOString() : store.fieldValue(doc, g));
    const k = v ? bucketLabel(v, spec.bucket || 'month') : null;
    return [k || '(none)'];
  }
  const v = store.fieldValue(doc, g);
  if (Array.isArray(v)) return v.length ? v.map(String) : ['(none)'];
  if (v === null || v === undefined || v === '') return ['(none)'];
  if (g === 'ext') return [String(v).replace('.', '')];
  if (g === 'size') return [sizeBucket(Number(v))];
  return [String(v).slice(0, 80)];
}

function sizeBucket(n) {
  if (n < 100 * 1024) return '< 100 KB';
  if (n < 1024 * 1024) return '100 KB - 1 MB';
  if (n < 10 * 1024 * 1024) return '1 - 10 MB';
  return '> 10 MB';
}

function compute(store, spec, extraDocs) {
  const s = Object.assign({ metric: 'count', limit: 12, sort: null, bucket: 'month' }, spec || {});
  if (!s.groupBy) { const e = new Error('Choose what to group by'); e.status = 400; throw e; }
  const docs = extraDocs || store.query({ filters: s.filters || [], q: s.q || '', raw: true });
  const groups = new Map();
  let valueTotal = 0;
  for (const doc of docs) {
    if (!doc) continue;
    let val = 1;
    if (s.metric !== 'count') {
      val = Number(s.valueField === 'size' ? doc.size : s.valueField === 'pages' ? doc.pages : (s.valueField && s.valueField !== 'amount' ? (store.fieldValue(doc, s.valueField)) : doc.amount));
      if (!Number.isFinite(val)) val = null;
    }
    for (const key of keysFor(store, doc, s)) {
      let g = groups.get(key);
      if (!g) { g = { key, label: key, count: 0, sum: 0, n: 0 }; groups.set(key, g); }
      g.count++;
      if (val !== null) { g.sum += (s.metric === 'count' ? 1 : val); g.n++; }
    }
    valueTotal += 1;
  }
  let rows = Array.from(groups.values()).map((g) => ({
    key: g.key, label: g.label, count: g.count,
    value: s.metric === 'avg' ? (g.n ? +(g.sum / g.n).toFixed(2) : 0) : (s.metric === 'sum' ? +g.sum.toFixed(2) : g.count)
  }));
  const timeLike = DATE_FIELDS.has(s.groupBy);
  const sortBy = s.sort || (timeLike ? 'label' : 'value');
  if (sortBy === 'label') rows.sort((a, b) => String(a.label).localeCompare(String(b.label)));
  else rows.sort((a, b) => b.value - a.value || String(a.label).localeCompare(String(b.label)));
  const limit = Math.max(1, Math.min(Number(s.limit) || 12, 60));
  let other = 0;
  if (rows.length > limit && !timeLike) {
    other = rows.slice(limit).reduce((acc, r) => acc + r.value, 0);
    rows = rows.slice(0, limit);
    if (other > 0 && s.metric !== 'avg') rows.push({ key: '__other', label: 'Other', value: +other.toFixed(2), count: 0 });
  } else if (rows.length > limit) {
    rows = rows.slice(-limit);
  }
  return { spec: s, rows, documents: docs.length };
}

function defaultCharts() {
  const c = (name, type, spec) => ({ id: util.newId('chart'), name, type, spec, auto: true });
  return [
    c('Documents by type', 'donut', { groupBy: 'docType', metric: 'count', limit: 8 }),
    c('Documents per month', 'column', { groupBy: 'period', bucket: 'month', metric: 'count', limit: 18 }),
    c('Top correspondents', 'bar', { groupBy: 'correspondent', metric: 'count', limit: 10 }),
    c('Amounts per month', 'line', { groupBy: 'period', bucket: 'month', metric: 'sum', valueField: 'amount', limit: 18 }),
    c('Storage by format', 'donut', { groupBy: 'ext', metric: 'sum', valueField: 'size', limit: 8 }),
    c('Most common words in contents', 'bar', { groupBy: 'term', metric: 'count', limit: 15 })
  ];
}

function overview(store) {
  const now = Date.now();
  let docs = 0, size = 0, amount = 0, pending = 0, failed = 0, noSummary = 0, expiring = 0, versions = 0;
  for (const d of store.docs.values()) {
    if (d.trashed) continue;
    docs++; size += d.size || 0; amount += d.amount || 0; versions += (d.versions || []).length;
    if (d.ocr && d.ocr.status === 'pending') pending++;
    if (d.ocr && d.ocr.status === 'failed') failed++;
    if (!d.summary) noSummary++;
    if (d.expiryDate) { const t = new Date(d.expiryDate).getTime(); if (t - now < 30 * 86400000) expiring++; }
  }
  return { documents: docs, size, amountTotal: +amount.toFixed(2), ocrPending: pending, ocrFailed: failed, withoutSummary: noSummary, expiringSoon: expiring, versions };
}

module.exports = { compute, defaultCharts, overview };
