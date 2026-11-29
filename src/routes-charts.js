'use strict';
/**
 * Chart routes: saved charts and their data.
 */
const util = require('./util');
const ai = require('./ai');
const charts = require('./charts');

function register(ctx) {
  const { route, sendJson, readBody, store, nf } = ctx;

  // ---------- charts ----------
  route('GET', /^\/api\/charts$/, async (req, res) => {
    if (!store.db.charts.length) { store.db.charts = charts.defaultCharts(); store.scheduleSave(); }
    sendJson(res, 200, { charts: store.db.charts, overview: charts.overview(store) });
  });
  route('POST', /^\/api\/charts$/, async (req, res) => {
    const b = await readBody(req);
    const c = { id: util.newId('chart'), name: String(b.name || 'Chart').slice(0, 80), type: b.type || 'bar', spec: b.spec || {} };
    store.db.charts.push(c);
    store.scheduleSave();
    sendJson(res, 201, c);
  });
  route('PATCH', /^\/api\/charts\/([\w-]+)$/, async (req, res, m) => {
    const c = store.db.charts.find((x) => x.id === m[1]);
    if (!c) throw nf('Chart not found');
    const b = await readBody(req);
    if (b.name !== undefined) c.name = String(b.name).slice(0, 80);
    if (b.type !== undefined) c.type = b.type;
    if (b.spec !== undefined) c.spec = b.spec;
    c.auto = false;
    store.scheduleSave();
    sendJson(res, 200, c);
  });
  route('DELETE', /^\/api\/charts\/([\w-]+)$/, async (req, res, m) => {
    store.db.charts = store.db.charts.filter((x) => x.id !== m[1]);
    store.scheduleSave();
    sendJson(res, 200, { ok: true });
  });
  route('POST', /^\/api\/charts\/data$/, async (req, res) => {
    const b = await readBody(req);
    sendJson(res, 200, charts.compute(store, b.spec || b));
  });
  route('POST', /^\/api\/charts\/ai$/, async (req, res) => {
    const b = await readBody(req);
    const settings = store.db.settings;
    if (!ai.isConfigured(settings)) throw nf('Turn on the AI model in Settings to describe charts in words', 422);
    const fields = store.db.fields.map((f) => f.id + ' (' + f.name + ', ' + f.type + ')').join('; ');
    const out = await ai.chat(settings, [
      { role: 'system', content: 'You turn a request into a chart definition for a document table. Reply with JSON only: {"name": string, "type": "bar"|"column"|"line"|"donut", "spec": {"groupBy": field id or "period" or "term" or "root", "bucket": "day"|"month"|"year" (only for dates and period), "metric": "count"|"sum"|"avg", "valueField": "amount"|"size"|"pages" (only for sum/avg), "limit": number}}. Fields: ' + fields + '. Use "period" for time series of the document date, "term" for the most common words inside document contents.' },
      { role: 'user', content: String(b.prompt || '') }
    ], { temperature: 0, maxTokens: 300, json: true });
    const j = ai.parseJsonLoose(out.text);
    const ok = new Set(store.db.fields.map((f) => f.id).concat(['period', 'term', 'root']));
    if (!j.spec || !ok.has(j.spec.groupBy)) throw nf('The AI could not map that to a chart. Try naming a field, like "documents per correspondent".', 422);
    sendJson(res, 200, { name: j.name || 'Chart', type: ['bar', 'column', 'line', 'donut'].includes(j.type) ? j.type : 'bar', spec: j.spec });
  });
}

module.exports = { register };
