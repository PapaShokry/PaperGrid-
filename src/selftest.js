'use strict';
/** Built-in self test (node src/main.js --selftest) that runs the app end to end. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { Store } = require('./store');
const { Jobs, Indexer } = require('./indexer');
const { Watcher } = require('./watcher');
const { createApp } = require('./server');
const { extractText } = require('./extract');
const ocr = require('./ocr');
const PDF_FIXTURE_B64 = require('./selftest-fixture');

function crc32(buf) {
  let c;
  let crc = 0xFFFFFFFF;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xFF;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

// Minimal zip writer so the self test can build a .docx without extra tools.
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.from(entry.data, 'utf8');
    const deflated = zlib.deflateRawSync(raw);
    const useDeflate = deflated.length < raw.length;
    const data = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([Buffer.concat(locals), centralBuf, eocd]);
}

async function runSelftest(opts) {
  const options = opts || {};
  const checks = [];
  const check = (name, ok, detail) => {
    checks.push({ name, ok: !!ok, detail: detail === undefined ? null : detail });
    return ok;
  };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papergrid-selftest-'));
  const rootDir = path.join(dataDir, 'documents');
  fs.mkdirSync(rootDir, { recursive: true });
  let server = null;
  let store = null;
  let watcher = null;

  try {
    check('data folder is writable', fs.existsSync(dataDir));

    const pdfPath = path.join(rootDir, 'Invoice 2026-0042.pdf');
    fs.writeFileSync(pdfPath, Buffer.from(PDF_FIXTURE_B64, 'base64'));
    fs.writeFileSync(path.join(rootDir, 'notes.txt'), 'PaperGrid notes: renewal of the Cairo office lease ends 2026-12-31. Contact Mona at Acme.\n');
    const docx = makeZip([
      { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
      { name: 'word/document.xml', data: '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Quarterly statement from Nile Supplies</w:t></w:r></w:p><w:p><w:r><w:t>Balance EGP 12,400.00</w:t></w:r></w:p></w:body></w:document>' }
    ]);
    fs.writeFileSync(path.join(rootDir, 'Statement.docx'), docx);
    check('fixtures written', fs.existsSync(pdfPath) && fs.existsSync(path.join(rootDir, 'Statement.docx')));

    const pdfText = await extractText(pdfPath);
    check('PDF text extraction', pdfText.text.includes('Invoice number 2026-0042'), pdfText.source + ' / ' + pdfText.text.length + ' chars' + (pdfText.error ? ' / error: ' + pdfText.error : ''));
    const docxText = await extractText(path.join(rootDir, 'Statement.docx'));
    check('DOCX text extraction', docxText.text.includes('Nile Supplies'), docxText.text.slice(0, 60));
    const txtText = await extractText(path.join(rootDir, 'notes.txt'));
    check('Plain text extraction', txtText.text.includes('Cairo office lease'));

    store = new Store(dataDir).load();
    const root = store.addRoot(rootDir, 'Self test');
    check('folder added', !!root && store.db.roots.length === 1);

    const jobs = new Jobs();
    const indexer = new Indexer(store, jobs);
    watcher = new Watcher(store, indexer, () => {});
    const scan = await indexer.scan(null, {});
    check('scan indexed the folder', scan.files === 3 && store.docs.size === 3, JSON.stringify(scan));

    const byName = (n) => Array.from(store.docs.values()).find((d) => d.name === n);
    const invoice = byName('Invoice 2026-0042.pdf');
    check('PDF document is in the table', !!invoice);
    check('PDF text was indexed', !!invoice && store.readText(invoice.id).includes('4250'), invoice ? store.readText(invoice.id).slice(0, 50) : null);
    check('DOCX text was indexed', !!byName('Statement.docx') && store.readText(byName('Statement.docx').id).includes('12,400'));
    const hits = store.query({ q: 'invoice 2026' });
    check('full text search finds the invoice', hits.total >= 1 && hits.docs[0].name === 'Invoice 2026-0042.pdf', hits.total + ' hit(s)');
    const hits2 = store.query({ q: 'nile supplies' });
    check('search finds words inside the docx', hits2.total >= 1, hits2.total + ' hit(s)');

    let rasterOk = false;
    let rasterDetail = '';
    try {
      const pages = await ocr.rasterizePdf(pdfPath, { maxPages: 1 });
      rasterOk = pages.length === 1 && pages[0].png.length > 1000 && pages[0].png.slice(0, 4).toString('hex') === '89504e47';
      rasterDetail = pages.length + ' page rendered, ' + pages[0].png.length + ' bytes PNG';
    } catch (err) {
      rasterDetail = 'PDF rasterisation unavailable: ' + err.message;
    }
    check('PDF pages rasterise for OCR', rasterOk, rasterDetail);

    const engines = ocr.engineStatus(store.db.settings);
    const availableEngines = Object.keys(engines).filter((k) => engines[k].available);
    check('OCR engine detection runs', true, availableEngines.length ? 'available: ' + availableEngines.join(', ') : 'none installed (OCR needs Tesseract, Windows OCR or an API)');

    store.saveNow();
    const reloaded = new Store(dataDir).load();
    check('database survives a restart', reloaded.docs.size === 3 && reloaded.query({ q: 'lease' }).total >= 1);

    const app = createApp(store, jobs, indexer, watcher, { version: options.version || 'selftest' });
    const port = await new Promise((resolve, reject) => {
      app.once('error', reject);
      app.listen(0, '127.0.0.1', () => resolve(app.address().port));
    });
    server = app;
    const base = 'http://127.0.0.1:' + port;
    const health = await (await fetch(base + '/api/health')).json();
    check('HTTP health endpoint', health.ok === true);
    const boot = await (await fetch(base + '/api/bootstrap')).json();
    check('HTTP bootstrap returns the table schema', Array.isArray(boot.fields) && boot.fields.length > 5 && boot.stats.documents === 3, boot.stats.documents + ' docs');
    const list = await (await fetch(base + '/api/docs?q=statement')).json();
    check('HTTP document query', list.total >= 1);
    const patched = await (await fetch(base + '/api/docs/' + invoice.id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tags: ['invoice', 'self-test'], correspondent: 'Acme Cloud', amount: '4250.00', docDate: '2026-01-15' })
    })).json();
    check('HTTP field update', patched.correspondent === 'Acme Cloud' && patched.tags.includes('invoice') && patched.amount === 4250, JSON.stringify({ corr: patched.correspondent, tags: patched.tags, amount: patched.amount }));
    const raw = await fetch(base + '/api/docs/' + invoice.id + '/raw');
    const rawBuf = Buffer.from(await raw.arrayBuffer());
    check('HTTP file streaming', raw.ok && rawBuf.slice(0, 4).toString() === '%PDF', rawBuf.length + ' bytes');
    const range = await fetch(base + '/api/docs/' + invoice.id + '/raw', { headers: { Range: 'bytes=0-9' } });
    check('HTTP range requests', range.status === 206, 'status ' + range.status);
    const trashed = await (await fetch(base + '/api/docs/' + invoice.id + '/trash', { method: 'POST' })).json();
    check('trash moves the file out', trashed.trashed === true && !fs.existsSync(pdfPath));
    const restored = await (await fetch(base + '/api/docs/' + invoice.id + '/restore', { method: 'POST' })).json();
    check('restore puts the file back', restored.trashed === false && fs.existsSync(pdfPath));
    const field = await (await fetch(base + '/api/fields', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Project', type: 'text' })
    })).json();
    check('custom field can be added', !!field.id && field.name === 'Project');
    const view = await (await fetch(base + '/api/views', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Invoices', filters: [{ field: 'docType', op: 'is', value: 'Invoice' }] })
    })).json();
    check('saved view can be created', !!view.id && view.filters.length === 1);
    const settings = await (await fetch(base + '/api/settings', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ai: { model: 'test-model', enabled: false } })
    })).json();
    check('settings update', settings.ai.model === 'test-model');
  } catch (err) {
    check('unexpected failure', false, (err && (err.stack || err.message)));
  } finally {
    if (watcher) watcher.stop();
    if (server) await new Promise((resolve) => server.close(resolve));
    if (store) store.saveNow();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }

  const ok = checks.every((c) => c.ok);
  return {
    ok,
    version: options.version || null,
    platform: process.platform + ' ' + process.arch,
    node: process.version,
    passed: checks.filter((c) => c.ok).length,
    failed: checks.filter((c) => !c.ok).length,
    checks
  };
}

module.exports = { runSelftest, makeZip };
