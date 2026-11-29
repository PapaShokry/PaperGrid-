'use strict';
/**
 * CSV export route used by the UI.
 */

function register(ctx) {
  const { route, store, runDocsQuery, automation } = ctx;

  // ---------- CSV export for the UI ----------
  route('GET', /^\/api\/export\.csv$/, async (req, res) => {
    const docs = await runDocsQuery(req.query, { raw: true });
    const includeText = req.query.get('text') === '1';
    const cols = automation.columnsFor(store, (req.query.get('fields') || '').split(',').filter(Boolean), includeText);
    const body = automation.toCsv(docs.map((d) => automation.rowFor(store, d, cols)), cols, { bom: true });
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="papergrid-export.csv"', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  });
}

module.exports = { register };
