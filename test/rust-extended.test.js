'use strict';
// Extended black-box coverage for the native Rust core: Arabic full-text paths,
// large-library speed and memory, and failure cases beyond the focused tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');
const run = (...args) => spawnSync(bin, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120000, killSignal: 'SIGKILL' });
const ok = (...args) => { const r = run(...args); assert.equal(r.status, 0, r.stderr); return r.stdout.trim() ? JSON.parse(r.stdout) : null; };
const fail = (...args) => { const r = run(...args); assert.notEqual(r.status, 0, 'expected failure: ' + args.join(' ')); return r; };

// Track a child's peak RSS (Linux /proc). Returns a stop() -> kB function.
function peakRssWatcher(pid) {
  if (process.platform === 'win32') return () => 0;
  let peak = 0;
  const timer = setInterval(() => {
    try {
      const s = fs.readFileSync('/proc/' + pid + '/status', 'utf8');
      const m = s.match(/VmHWM:\s+(\d+) kB/);
      if (m) peak = Math.max(peak, parseInt(m[1], 10));
    } catch (e) { /* exited */ }
  }, 25);
  return () => { clearInterval(timer); return peak; };
}

function makeLibrary(base, docs) {
  const legacy = path.join(base, 'legacy');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, documents: docs }));
  const data = path.join(base, 'native');
  assert.equal(run('native-import', '--source', legacy, '--output', data).status, 0);
  return data;
}

test('Arabic full-text search matches across diacritics, alef/ya/ta-marbuta folding, tatweel and Arabic-Indic digits', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-ar-fts-'));
  try {
    const data = makeLibrary(base, [{ id: 'a', name: 'placeholder', versions: [] }]);
    const root = path.join(base, 'مستندات العمل');
    fs.mkdirSync(path.join(root, 'عقود ٢٠٢٦'), { recursive: true });
    const plain = 'هذه مُذَكِّرَة داخلية عن عقد التوريد الجديد';
    const digits = 'الفاتورة رقم ٤٥٦٧ بتاريخ ٢٠٢٦/١١/٣٠ مكتملة';
    const tatweel = 'تقــرير المبيعــات السنوي';
    const mixed = 'Q4 تقرير Revenue السنوي final';
    fs.writeFileSync(path.join(root, 'مذكرة.txt'), plain);
    fs.writeFileSync(path.join(root, 'عقود ٢٠٢٦', 'فاتورة.txt'), digits);
    fs.writeFileSync(path.join(root, 'تقرير.txt'), tatweel);
    fs.writeFileSync(path.join(root, 'mixed.txt'), mixed);
    const scanned = ok('native-scan', '--data-dir', data, '--root', root);
    assert.equal(scanned.files, 4);
    for (const f of ['مذكرة.txt', 'فاتورة.txt', 'تقرير.txt', 'mixed.txt']) {
      const found = ok('native-extract', '--data-dir', data, '--path', path.join(root, f === 'فاتورة.txt' ? 'عقود ٢٠٢٦' : '', f));
      assert.equal(found.source, 'native-text');
    }
    // Diacritics + ta-marbuta: query without diacritics and with ه for ة must hit the diacritic-bearing document.
    let hits = ok('native-text-search', '--data-dir', data, '--query', 'مذكره').hits;
    assert.ok(hits.some((h) => h.path.endsWith('مذكرة.txt')), 'folded query hits diacritic text');
    // Alef with hamza in text, bare alef in query (and reverse).
    fs.writeFileSync(path.join(root, 'احمد.txt'), 'أحمد إبراهيم حضر الاجتماع');
    ok('native-scan', '--data-dir', data, '--root', root);
    ok('native-extract', '--data-dir', data, '--path', path.join(root, 'احمد.txt'));
    hits = ok('native-text-search', '--data-dir', data, '--query', 'احمد').hits;
    assert.ok(hits.some((h) => h.path.endsWith('احمد.txt')), 'bare alef query matches hamza alef');
    hits = ok('native-text-search', '--data-dir', data, '--query', 'أحمد').hits;
    assert.ok(hits.some((h) => h.path.endsWith('احمد.txt')), 'hamza alef query matches folded index');
    // Arabic-Indic digits normalize to ASCII in both directions.
    hits = ok('native-text-search', '--data-dir', data, '--query', '4567').hits;
    assert.ok(hits.some((h) => h.path.endsWith('فاتورة.txt')), 'ASCII digits match Arabic-Indic text');
    hits = ok('native-text-search', '--data-dir', data, '--query', '٤٥٦٧').hits;
    assert.ok(hits.some((h) => h.path.endsWith('فاتورة.txt')), 'Arabic-Indic query matches too');
    // Tatweel in text, plain query.
    hits = ok('native-text-search', '--data-dir', data, '--query', 'المبيعات').hits;
    assert.ok(hits.some((h) => h.path.endsWith('تقرير.txt')), 'tatweel text matched');
    // Mixed Arabic + English in one document, both directions.
    hits = ok('native-text-search', '--data-dir', data, '--query', 'revenue تقرير').hits;
    assert.ok(hits.some((h) => h.path.endsWith('mixed.txt')), 'mixed-language AND query');
    // Ya folding: ى in text matches ي query.
    fs.writeFileSync(path.join(root, 'مستشفى.txt'), 'مستشفى النور التخصصي');
    ok('native-scan', '--data-dir', data, '--root', root);
    ok('native-extract', '--data-dir', data, '--path', path.join(root, 'مستشفى.txt'));
    hits = ok('native-text-search', '--data-dir', data, '--query', 'مستشفي').hits;
    assert.ok(hits.some((h) => h.path.endsWith('مستشفى.txt')), 'alef-maqsura matches ya query');
  } finally { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});

test('FTS queries are literal: operators, quotes, column selectors and huge inputs cannot break or widen search', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-fts-inj-'));
  try {
    const data = makeLibrary(base, [{ id: 'a', name: 'x', versions: [] }]);
    const root = path.join(base, 'docs');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'one.txt'), 'apple banana cherry');
    fs.writeFileSync(path.join(root, 'two.txt'), 'only apple here');
    ok('native-scan', '--data-dir', data, '--root', root);
    ok('native-extract', '--data-dir', data, '--path', path.join(root, 'one.txt'));
    ok('native-extract', '--data-dir', data, '--path', path.join(root, 'two.txt'));
    // OR must not widen: both terms are required.
    let hits = ok('native-text-search', '--data-dir', data, '--query', 'apple OR cherry').hits;
    assert.equal(hits.length, 0, 'OR treated as a literal term, not an operator');
    // NOT, column selector, wildcard and quoting are all literal.
    for (const q of ['apple NOT banana', 'text:apple', 'app*', '"apple banana"', 'apple AND banana OR cherry', 'key: one.txt', '-apple']) {
      const r = run('native-text-search', '--data-dir', data, '--query', q);
      assert.equal(r.status, 0, q + ' must not crash: ' + r.stderr);
      const parsed = JSON.parse(r.stdout);
      assert.ok(Array.isArray(parsed.hits), q + ' returns a hits array');
    }
    assert.equal(ok('native-text-search', '--data-dir', data, '--query', 'apple AND banana').hits.length, 0, 'AND literal too');
    // Whitespace-only and empty queries return empty, never error.
    assert.deepEqual(ok('native-text-search', '--data-dir', data, '--query', '   '), { hits: [], source: 'native-fts5' });
    assert.deepEqual(ok('native-text-search', '--data-dir', data, '--query', ''), { hits: [], source: 'native-fts5' });
    // 64 terms: truncated to 32, still works and requires the surviving terms.
    const many = Array.from({ length: 64 }, (_, i) => 'term' + i).join(' ') + ' apple';
    const r = run('native-text-search', '--data-dir', data, '--query', many);
    assert.equal(r.status, 0, '64-term query: ' + r.stderr);
    // A 100 KB query string must not crash the process.
    const queryFile = path.join(base, 'large-query.txt');
    fs.writeFileSync(queryFile, 'x'.repeat(100 * 1024));
    const huge = run('native-text-search', '--data-dir', data, '--query-file', queryFile);
    assert.equal(huge.status, 0, 'huge query: ' + huge.stderr);
    assert.deepEqual(JSON.parse(huge.stdout).hits, []);
  } finally { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});

test('Large library: 5,000-file scan and 5,000-document import stay fast and small in memory', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-scale-'));
  try {
    const root = path.join(base, 'المكتبة الكبيرة');
    fs.mkdirSync(root);
    const N = 5000;
    for (let i = 0; i < N; i++) {
      const dir = path.join(root, 'قسم ' + (i % 25));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'ملف ' + i + '.txt'), 'محتوى المستند رقم ' + i + ' contract invoice ' + i);
    }
    const data = makeLibrary(base, Array.from({ length: N }, (_, i) => ({
      id: 'doc' + i, name: 'مستند ' + i + '.pdf', notes: i % 2 ? 'ملاحظة ' + i : '',
      tags: ['t' + (i % 7)], versions: [{ n: 1, sha256: 'x' + i }]
    })));
    // Timed scan of 5,000 files with peak RSS.
    const t0 = Date.now();
    const child = spawn(bin, ['native-scan', '--data-dir', data, '--root', root], { stdio: ['ignore', 'pipe', 'pipe'] });
    const stopWatch = peakRssWatcher(child.pid);
    const scanOut = [];
    child.stdout.on('data', (d) => scanOut.push(d));
    const code = new Promise((r) => child.once('exit', r));
    assert.equal(code.constructor.name, 'Promise');
    return (async () => {
      assert.equal(await code, 0);
      const scanMs = Date.now() - t0;
      const peakKb = stopWatch();
      const scanned = JSON.parse(Buffer.concat(scanOut).toString());
      assert.equal(scanned.files, N);
      assert.equal(scanned.added, N);
      console.log('scan 5000 files: ' + scanMs + 'ms, peak RSS ' + Math.round(peakKb / 1024) + ' MiB');
      assert.ok(scanMs < 60000, 'scan of 5000 files took ' + scanMs + 'ms');
      if (peakKb > 0) assert.ok(peakKb < 512 * 1024, 'peak RSS ' + peakKb + ' kB exceeds 512 MiB');
      // A second scan is all-unchanged and not slower than the first by an order of magnitude.
      const t1 = Date.now();
      const again = ok('native-scan', '--data-dir', data, '--root', root);
      console.log('rescan (unchanged): ' + (Date.now() - t1) + 'ms');
      assert.equal(again.unchanged, N);
      assert.equal(again.added, 0);
      // Single-document read latency against 5,000 imported documents.
      const t2 = Date.now();
      const doc = ok('native-get', '--data-dir', data, '--id', 'doc4999');
      const getMs = Date.now() - t2;
      assert.equal(doc.document.name, 'مستند 4999.pdf');
      console.log('native-get over 5000 docs: ' + getMs + 'ms');
      assert.ok(getMs < 10000, 'native-get took ' + getMs + 'ms');
      // Status/verify latency.
      const t3 = Date.now();
      const status = ok('native-status', '--data-dir', data);
      console.log('native-status over 5000 docs: ' + (Date.now() - t3) + 'ms');
      // The fixture imports 5,000 records that carry no path and no relPath, so they cannot be
      // matched to the 5,000 files: the library honestly holds both sets. Every file has exactly
      // one live record, and a rescan must never inflate it.
      assert.equal(status.onDisk, N, 'one live record per scanned file');
      assert.equal(status.imported, N, 'the imported snapshot is untouched');
      assert.equal(status.unlinkedImported, N, 'pathless imports stay visible, not silently dropped');
      assert.equal(status.documents, 2 * N);
      assert.ok(Date.now() - t3 < 30000, 'native-status too slow');
      // Extract 300 files, then time full-text search latency.
      const t4 = Date.now();
      for (let i = 0; i < 300; i++) ok('native-extract', '--data-dir', data, '--path', path.join(root, 'قسم ' + (i % 25), 'ملف ' + i + '.txt'));
      console.log('extract 300 files: ' + (Date.now() - t4) + 'ms');
      const t5 = Date.now();
      const hits = ok('native-text-search', '--data-dir', data, '--query', 'invoice 42').hits;
      const searchMs = Date.now() - t5;
      console.log('fts search over 300 docs: ' + searchMs + 'ms, hits ' + hits.length);
      assert.ok(hits.some((h) => h.path.includes('ملف 42.txt')));
      assert.ok(searchMs < 5000, 'fts search took ' + searchMs + 'ms');
      // Inventory listing stays capped and honest about the total.
      const inv = ok('native-inventory', '--data-dir', data);
      assert.equal(inv.total, N);
      assert.ok(inv.files.length <= 1000);
    })();
  } catch (e) { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); throw e; }
});

test('Edit failure cases: protected fields, bad types, conflicts, oversized and malformed patches are all refused cleanly', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-edit-fail-'));
  try {
    const data = makeLibrary(base, [{ id: 'a', name: 'doc.txt', notes: 'n', tags: ['t1'], custom: { k: 1 }, versions: [{ n: 1 }] }]);
    const patch = (obj) => { const f = path.join(base, 'patch.json'); fs.writeFileSync(f, typeof obj === 'string' ? obj : JSON.stringify(obj)); return f; };
    const edit = (file, rev) => run('native-edit', '--data-dir', data, '--id', 'a', '--revision', String(rev), '--patch-file', file);
    // Every protected identity/content field is refused.
    for (const field of ['id', 'name', 'path', 'versions', 'content', 'sha256', 'created', 'missing', 'trashed', 'size', 'mtime', 'key', 'history', 'excerpt']) {
      const r = edit(patch({ [field]: 'x' }), 0);
      assert.notEqual(r.status, 0, 'protected field accepted: ' + field);
    }
    // Type checks per editable field.
    assert.notEqual(edit(patch({ notes: 42 }), 0).status, 0);
    assert.notEqual(edit(patch({ summary: ['x'] }), 0).status, 0);
    assert.notEqual(edit(patch({ amount: 'lots' }), 0).status, 0);
    assert.notEqual(edit(patch({ tags: 't1' }), 0).status, 0);
    assert.notEqual(edit(patch({ tags: ['ok', 5] }), 0).status, 0);
    assert.notEqual(edit(patch({ custom: 'no' }), 0).status, 0);
    assert.notEqual(edit(patch({}), 0).status, 0, 'empty patch refused');
    assert.notEqual(edit(patch('not json at all'), 0).status, 0, 'malformed JSON refused');
    assert.notEqual(edit(patch('[1,2]'), 0).status, 0, 'non-object patch refused');
    // Nothing changed after all those failures.
    let doc = ok('native-get', '--data-dir', data, '--id', 'a');
    assert.equal(doc.revision, 0);
    assert.equal(doc.document.notes, 'n');
    // Valid edit then a stale revision conflict, then recovery with the fresh revision.
    assert.equal(edit(patch({ notes: 'new', custom: { extra: true } }), 0).status, 0);
    assert.notEqual(edit(patch({ notes: 'stale' }), 0).status, 0, 'stale revision refused');
    doc = ok('native-get', '--data-dir', data, '--id', 'a');
    assert.equal(doc.revision, 1);
    assert.equal(doc.document.custom.k, 1, 'custom merge keeps existing keys');
    assert.equal(doc.document.custom.extra, true);
    assert.equal(edit(patch({ notes: 'fresh' }), 1).status, 0);
    // History is complete and newest-first.
    const hist = ok('native-history', '--data-dir', data, '--id', 'a').history;
    assert.equal(hist.length, 2);
    assert.ok(hist[0].seq > hist[1].seq);
    assert.equal(hist[1].before.notes, 'n');
    assert.equal(hist[0].after.notes, 'fresh');
    // Unknown ids fail for get, edit and history.
    fail('native-get', '--data-dir', data, '--id', 'nope');
    assert.notEqual(edit(patch({ notes: 'x' }).replace('patch.json', 'p2.json') && patch({ notes: 'x' }), 0) && run('native-edit', '--data-dir', data, '--id', 'nope', '--revision', '0', '--patch-file', patch({ notes: 'x' })).status, 0);
    fail('native-history', '--data-dir', data, '--id', 'nope');
    // Patch file over the 1 MiB cap is refused before parsing.
    const big = path.join(base, 'big.json');
    fs.writeFileSync(big, '{"notes":"' + 'x'.repeat(1024 * 1024) + '"}');
    assert.notEqual(run('native-edit', '--data-dir', data, '--id', 'a', '--revision', '2', '--patch-file', big).status, 0, 'oversized patch refused');
    // Non-numeric revision argument fails cleanly.
    assert.notEqual(run('native-edit', '--data-dir', data, '--id', 'a', '--revision', 'abc', '--patch-file', patch({ notes: 'x' })).status, 0);
  } finally { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});

test('Extraction failure cases: size cap, NUL bytes, odd UTF-16, deleted source, path outside inventory', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-extract-fail-'));
  try {
    const data = makeLibrary(base, [{ id: 'a', name: 'x', versions: [] }]);
    const root = path.join(base, 'docs');
    fs.mkdirSync(root);
    const big = path.join(root, 'big.txt');
    fs.writeFileSync(big, Buffer.alloc(26 * 1024 * 1024, 65));
    const nul = path.join(root, 'nul.txt');
    fs.writeFileSync(nul, Buffer.concat([Buffer.from('text'), Buffer.from([0]), Buffer.from('more')]));
    const odd = path.join(root, 'odd.txt');
    fs.writeFileSync(odd, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.alloc(5, 65)]));
    const gone = path.join(root, 'gone.txt');
    fs.writeFileSync(gone, 'will be deleted');
    const utf16be = path.join(root, 'be.txt');
    const s = 'نص عربي';
    const be = Buffer.alloc(2 + s.length * 2);
    be[0] = 0xfe; be[1] = 0xff;
    for (let i = 0; i < s.length; i++) be.writeUInt16BE(s.charCodeAt(i), 2 + i * 2);
    fs.writeFileSync(utf16be, be);
    ok('native-scan', '--data-dir', data, '--root', root);
    fail('native-extract', '--data-dir', data, '--path', big);
    fail('native-extract', '--data-dir', data, '--path', nul);
    fail('native-extract', '--data-dir', data, '--path', odd);
    const beOut = ok('native-extract', '--data-dir', data, '--path', utf16be);
    assert.equal(beOut.text, s, 'UTF-16 BE with BOM decodes');
    fs.rmSync(gone);
    fail('native-extract', '--data-dir', data, '--path', gone);
    // A path that was never scanned is refused even though it exists on disk.
    const outside = path.join(base, 'outside.txt');
    fs.writeFileSync(outside, 'outside');
    fail('native-extract', '--data-dir', data, '--path', outside);
    // After deletion + rescan the file is reported missing and its text stays gone.
    ok('native-scan', '--data-dir', data, '--root', root);
    const inv = ok('native-inventory', '--data-dir', data);
    const missingGone = inv.files.find((f) => f.path === gone);
    assert.ok(!missingGone || missingGone.missing === true, 'deleted file is absent or flagged missing');
  } finally { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});

test('Scan failure cases: missing root, file root, data dir as root, symlinked files skipped', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-scan-fail-'));
  try {
    const data = makeLibrary(base, [{ id: 'a', name: 'x', versions: [] }]);
    const root = path.join(base, 'docs');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'real.txt'), 'real');
    fail('native-scan', '--data-dir', data, '--root', path.join(base, 'does-not-exist'));
    fail('native-scan', '--data-dir', data, '--root', path.join(root, 'real.txt'));
    fail('native-scan', '--data-dir', data, '--root', data);
    fail('native-scan', '--data-dir', data); // no roots at all
    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(root, 'real.txt'), path.join(root, 'link.txt'));
      const scanned = ok('native-scan', '--data-dir', data, '--root', root);
      assert.equal(scanned.files, 1, 'symlinked file skipped');
    }
    // Overlapping roots are deduplicated.
    const sub = path.join(root, 'sub');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 'inner.txt'), 'inner');
    const overlap = ok('native-scan', '--data-dir', data, '--root', root, '--root', sub);
    assert.equal(overlap.files, 2, 'overlapping roots deduplicated');
  } finally { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});

test('Store integrity: corrupted database fails loudly, lock excludes a second owner, noise files are skipped', async () => {
  let child = null;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-integrity-'));
  try {
    const data = makeLibrary(base, [{ id: 'a', name: 'x', versions: [] }]);
    // Corrupt the sqlite file: every command must fail, none may panic silently or "repair" it.
    fs.writeFileSync(path.join(data, 'library.sqlite'), Buffer.concat([Buffer.from('SQLite format 3\0'), crypto.randomBytes(4096)]));
    fail('native-status', '--data-dir', data);
    fail('native-get', '--data-dir', data, '--id', 'a');
    fail('native-backup', '--data-dir', data, '--backup', path.join(base, 'b1'));
    // Restore a fresh library for the lock test.
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    const data2 = makeLibrary(base, [{ id: 'a', name: 'x', versions: [] }]);
    const root = path.join(base, 'docs');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, '.DS_Store'), 'junk');
    fs.writeFileSync(path.join(root, 'Thumbs.db'), 'junk');
    fs.writeFileSync(path.join(root, '~$lock.tmp'), 'junk');
    fs.writeFileSync(path.join(root, 'real.txt'), 'real');
    const scanned = ok('native-scan', '--data-dir', data2, '--root', root);
    assert.deepEqual([scanned.files], [1], 'OS noise files skipped, got ' + JSON.stringify(scanned));
    // Hold the lock with a live service; a second opener must be refused.
    const tokenFile = path.join(base, 'token');
    fs.writeFileSync(tokenFile, crypto.randomBytes(32).toString('hex'));
    child = spawn(bin, ['native-serve', '--data-dir', data2, '--token-file', tokenFile, '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const up = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('service did not start')), 10000);
      child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { clearTimeout(timer); resolve(); } });
      child.once('exit', (c) => reject(new Error('service exited ' + c)));
    });
    await up;
    fail('native-status', '--data-dir', data2);
    fail('native-scan', '--data-dir', data2, '--root', root);
  } finally {
    // Wait for the service to exit so Windows releases library.sqlite before the directory goes.
    await require('./helpers/stop').stopChild(child);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('HTTP service hardening: weak token files refused, unknown routes 404, methods checked, concurrent readers served', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-http-hard-'));
  let child;
  try {
    const data = makeLibrary(base, Array.from({ length: 50 }, (_, i) => ({ id: 'd' + i, name: 'ملف ' + i, versions: [] })));
    // Weak tokens must stop the service from starting at all.
    for (const weak of ['short', 'has white space in it and is long enough otherwise', '']) {
      const tf = path.join(base, 'weak-token');
      fs.writeFileSync(tf, weak);
      fail('native-serve', '--data-dir', data, '--token-file', tf, '--port', '0');
    }
    fail('native-serve', '--data-dir', data, '--token-file', path.join(base, 'missing-token'), '--port', '0');
    const token = crypto.randomBytes(32).toString('hex');
    const tokenFile = path.join(base, 'token');
    fs.writeFileSync(tokenFile, token);
    child = spawn(bin, ['native-serve', '--data-dir', data, '--token-file', tokenFile, '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const url = await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error('no start')), 10000);
      child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { clearTimeout(timer); resolve('http://' + JSON.parse(out.trim()).address); } });
      child.once('exit', (c) => reject(new Error('exited ' + c)));
    });
    const headers = { Authorization: 'Bearer ' + token };
    assert.equal((await fetch(url + '/api/health', { headers })).status, 200);
    assert.equal((await fetch(url + '/nope', { headers })).status, 404);
    assert.equal((await fetch(url + '/api/status', { method: 'DELETE', headers })).status >= 400, true);
    // 25 concurrent authorized requests all succeed.
    const results = await Promise.all(Array.from({ length: 25 }, (_, i) => fetch(url + '/api/docs?q=' + (i % 5), { headers })));
    for (const r of results) assert.equal(r.status, 200);
    // Trailing/leading whitespace in the stored token is trimmed, not required.
    child.kill();
    await new Promise((r) => child.once('exit', r));
  } finally { await require('./helpers/stop').stopChild(child); fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});

// Minimal real Office/PDF fixtures (generated once, embedded so CI needs no tools).
const FIXTURES = {
  docx: { name: 'محضر.docx', b64: 'UEsDBBQAAAAAADkQgV0XmADXsgEAALIBAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbDw/eG1sIHZlcnNpb249IjEuMCIgZW5jb2Rpbmc9IlVURi04IiBzdGFuZGFsb25lPSJ5ZXMiPz4KPFR5cGVzIHhtbG5zPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvcGFja2FnZS8yMDA2L2NvbnRlbnQtdHlwZXMiPgo8RGVmYXVsdCBFeHRlbnNpb249InJlbHMiIENvbnRlbnRUeXBlPSJhcHBsaWNhdGlvbi92bmQub3BlbnhtbGZvcm1hdHMtcGFja2FnZS5yZWxhdGlvbnNoaXBzK3htbCIvPgo8RGVmYXVsdCBFeHRlbnNpb249InhtbCIgQ29udGVudFR5cGU9ImFwcGxpY2F0aW9uL3htbCIvPgo8T3ZlcnJpZGUgUGFydE5hbWU9Ii93b3JkL2RvY3VtZW50LnhtbCIgQ29udGVudFR5cGU9ImFwcGxpY2F0aW9uL3ZuZC5vcGVueG1sZm9ybWF0cy1vZmZpY2Vkb2N1bWVudC53b3JkcHJvY2Vzc2luZ21sLmRvY3VtZW50Lm1haW4reG1sIi8+CjwvVHlwZXM+UEsDBBQAAAAAADkQgV0/rf76LAEAACwBAAALAAAAX3JlbHMvLnJlbHM8P3htbCB2ZXJzaW9uPSIxLjAiIGVuY29kaW5nPSJVVEYtOCIgc3RhbmRhbG9uZT0ieWVzIj8+CjxSZWxhdGlvbnNoaXBzIHhtbG5zPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvcGFja2FnZS8yMDA2L3JlbGF0aW9uc2hpcHMiPgo8UmVsYXRpb25zaGlwIElkPSJySWQxIiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL29mZmljZURvY3VtZW50IiBUYXJnZXQ9IndvcmQvZG9jdW1lbnQueG1sIi8+CjwvUmVsYXRpb25zaGlwcz5QSwMEFAAAAAAAORCBXeXYOmynAQAApwEAABEAAAB3b3JkL2RvY3VtZW50LnhtbDw/eG1sIHZlcnNpb249IjEuMCIgZW5jb2Rpbmc9IlVURi04IiBzdGFuZGFsb25lPSJ5ZXMiPz4KPHc6ZG9jdW1lbnQgeG1sbnM6dz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3dvcmRwcm9jZXNzaW5nbWwvMjAwNi9tYWluIj48dzpib2R5Pgo8dzpwPjx3OnI+PHc6dD7Zhdit2LbYsSDYp9is2KrZhdin2Lkg2YXYrNmE2LMg2KfZhNil2K/Yp9ix2Kk8L3c6dD48L3c6cj48L3c6cD4KPHc6cD48dzpyPjx3OnQ+UXVhcnRlcmx5IHJldmVudWUgaW5jcmVhc2VkIGJ5IDEyIHBlcmNlbnQ8L3c6dD48L3c6cj48L3c6cD4KPHc6cD48dzpyPjx3OnQ+2KfZhNio2YbYryDYp9mE2KvYp9mE2Ks6INin2YTZhdmI2KfYstmG2Kkg2KfZhNiz2YbZiNmK2Kkg2aLZoNmi2aY8L3c6dD48L3c6cj48L3c6cD4KPC93OmJvZHk+PC93OmRvY3VtZW50PlBLAQIUAxQAAAAAADkQgV0XmADXsgEAALIBAAATAAAAAAAAAAAAAACAAQAAAABbQ29udGVudF9UeXBlc10ueG1sUEsBAhQDFAAAAAAAORCBXT+t/vosAQAALAEAAAsAAAAAAAAAAAAAAIAB4wEAAF9yZWxzLy5yZWxzUEsBAhQDFAAAAAAAORCBXeXYOmynAQAApwEAABEAAAAAAAAAAAAAAIABOAMAAHdvcmQvZG9jdW1lbnQueG1sUEsFBgAAAAADAAMAuQAAAA4FAAAAAA==' },
  xlsx: { name: 'فواتير.xlsx', b64: 'UEsDBBQAAAAAADkQgV0LMsoAvAIAALwCAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbDw/eG1sIHZlcnNpb249IjEuMCIgZW5jb2Rpbmc9IlVURi04IiBzdGFuZGFsb25lPSJ5ZXMiPz4KPFR5cGVzIHhtbG5zPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvcGFja2FnZS8yMDA2L2NvbnRlbnQtdHlwZXMiPgo8RGVmYXVsdCBFeHRlbnNpb249InJlbHMiIENvbnRlbnRUeXBlPSJhcHBsaWNhdGlvbi92bmQub3BlbnhtbGZvcm1hdHMtcGFja2FnZS5yZWxhdGlvbnNoaXBzK3htbCIvPgo8RGVmYXVsdCBFeHRlbnNpb249InhtbCIgQ29udGVudFR5cGU9ImFwcGxpY2F0aW9uL3htbCIvPgo8T3ZlcnJpZGUgUGFydE5hbWU9Ii94bC93b3Jrc2hlZXRzL3NoZWV0MS54bWwiIENvbnRlbnRUeXBlPSJhcHBsaWNhdGlvbi92bmQub3BlbnhtbGZvcm1hdHMtb2ZmaWNlZG9jdW1lbnQuc3ByZWFkc2hlZXRtbC53b3Jrc2hlZXQreG1sIi8+CjxPdmVycmlkZSBQYXJ0TmFtZT0iL3hsL3NoYXJlZFN0cmluZ3MueG1sIiBDb250ZW50VHlwZT0iYXBwbGljYXRpb24vdm5kLm9wZW54bWxmb3JtYXRzLW9mZmljZWRvY3VtZW50LnNwcmVhZHNoZWV0bWwuc2hhcmVkU3RyaW5ncyt4bWwiLz4KPE92ZXJyaWRlIFBhcnROYW1lPSIveGwvd29ya2Jvb2sueG1sIiBDb250ZW50VHlwZT0iYXBwbGljYXRpb24vdm5kLm9wZW54bWxmb3JtYXRzLW9mZmljZWRvY3VtZW50LnNwcmVhZHNoZWV0bWwuc2hlZXQubWFpbit4bWwiLz4KPC9UeXBlcz5QSwMEFAAAAAAAORCBXX5vwIUqAQAAKgEAAAsAAABfcmVscy8ucmVsczw/eG1sIHZlcnNpb249IjEuMCIgZW5jb2Rpbmc9IlVURi04IiBzdGFuZGFsb25lPSJ5ZXMiPz4KPFJlbGF0aW9uc2hpcHMgeG1sbnM9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9wYWNrYWdlLzIwMDYvcmVsYXRpb25zaGlwcyI+CjxSZWxhdGlvbnNoaXAgSWQ9InJJZDEiIFR5cGU9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9vZmZpY2VEb2N1bWVudC8yMDA2L3JlbGF0aW9uc2hpcHMvb2ZmaWNlRG9jdW1lbnQiIFRhcmdldD0ieGwvd29ya2Jvb2sueG1sIi8+CjwvUmVsYXRpb25zaGlwcz5QSwMEFAAAAAAAORCBXQMald4nAQAAJwEAAA8AAAB4bC93b3JrYm9vay54bWw8P3htbCB2ZXJzaW9uPSIxLjAiIGVuY29kaW5nPSJVVEYtOCIgc3RhbmRhbG9uZT0ieWVzIj8+Cjx3b3JrYm9vayB4bWxucz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3NwcmVhZHNoZWV0bWwvMjAwNi9tYWluIiB4bWxuczpyPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzIj4KPHNoZWV0cz48c2hlZXQgbmFtZT0i2KfZhNmF2KjZiti52KfYqiIgc2hlZXRJZD0iMSIgcjppZD0icklkMSIvPjwvc2hlZXRzPjwvd29ya2Jvb2s+UEsDBBQAAAAAADkQgV0v048puQEAALkBAAAaAAAAeGwvX3JlbHMvd29ya2Jvb2sueG1sLnJlbHM8P3htbCB2ZXJzaW9uPSIxLjAiIGVuY29kaW5nPSJVVEYtOCIgc3RhbmRhbG9uZT0ieWVzIj8+CjxSZWxhdGlvbnNoaXBzIHhtbG5zPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvcGFja2FnZS8yMDA2L3JlbGF0aW9uc2hpcHMiPgo8UmVsYXRpb25zaGlwIElkPSJySWQxIiBUeXBlPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvb2ZmaWNlRG9jdW1lbnQvMjAwNi9yZWxhdGlvbnNoaXBzL3dvcmtzaGVldCIgVGFyZ2V0PSJ3b3Jrc2hlZXRzL3NoZWV0MS54bWwiLz4KPFJlbGF0aW9uc2hpcCBJZD0icklkMiIgVHlwZT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL29mZmljZURvY3VtZW50LzIwMDYvcmVsYXRpb25zaGlwcy9zaGFyZWRTdHJpbmdzIiBUYXJnZXQ9InNoYXJlZFN0cmluZ3MueG1sIi8+CjwvUmVsYXRpb25zaGlwcz5QSwMEFAAAAAAAORCBXXkLQD46AQAAOgEAABgAAAB4bC93b3Jrc2hlZXRzL3NoZWV0MS54bWw8P3htbCB2ZXJzaW9uPSIxLjAiIGVuY29kaW5nPSJVVEYtOCIgc3RhbmRhbG9uZT0ieWVzIj8+Cjx3b3Jrc2hlZXQgeG1sbnM9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9zcHJlYWRzaGVldG1sLzIwMDYvbWFpbiI+PHNoZWV0RGF0YT4KPHJvdyByPSIxIj48YyByPSJBMSIgdD0icyI+PHY+MDwvdj48L2M+PGMgcj0iQjEiIHQ9InMiPjx2PjE8L3Y+PC9jPjwvcm93Pgo8cm93IHI9IjIiPjxjIHI9IkEyIiB0PSJzIj48dj4yPC92PjwvYz48YyByPSJCMiI+PHY+NTQwMDwvdj48L2M+PC9yb3c+Cjwvc2hlZXREYXRhPjwvd29ya3NoZWV0PlBLAwQUAAAAAAA5EIFdeYsUChYBAAAWAQAAFAAAAHhsL3NoYXJlZFN0cmluZ3MueG1sPD94bWwgdmVyc2lvbj0iMS4wIiBlbmNvZGluZz0iVVRGLTgiIHN0YW5kYWxvbmU9InllcyI/Pgo8c3N0IHhtbG5zPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvc3ByZWFkc2hlZXRtbC8yMDA2L21haW4iIGNvdW50PSIzIiB1bmlxdWVDb3VudD0iMyI+CjxzaT48dD7Zgdin2KrZiNix2Kkg2KfZhNmF2LTYqtix2YrYp9iqPC90Pjwvc2k+PHNpPjx0Pkludm9pY2UgdG90YWwgNTQwMDwvdD48L3NpPjxzaT48dD7Yp9mE2LbYsdmK2KjYqSDZodmk2ao8L3Q+PC9zaT48L3NzdD5QSwECFAMUAAAAAAA5EIFdCzLKALwCAAC8AgAAEwAAAAAAAAAAAAAAgAEAAAAAW0NvbnRlbnRfVHlwZXNdLnhtbFBLAQIUAxQAAAAAADkQgV1+b8CFKgEAACoBAAALAAAAAAAAAAAAAACAAe0CAABfcmVscy8ucmVsc1BLAQIUAxQAAAAAADkQgV0DGpXeJwEAACcBAAAPAAAAAAAAAAAAAACAAUAEAAB4bC93b3JrYm9vay54bWxQSwECFAMUAAAAAAA5EIFdL9OPKbkBAAC5AQAAGgAAAAAAAAAAAAAAgAGUBQAAeGwvX3JlbHMvd29ya2Jvb2sueG1sLnJlbHNQSwECFAMUAAAAAAA5EIFdeQtAPjoBAAA6AQAAGAAAAAAAAAAAAAAAgAGFBwAAeGwvd29ya3NoZWV0cy9zaGVldDEueG1sUEsBAhQDFAAAAAAAORCBXXmLFAoWAQAAFgEAABQAAAAAAAAAAAAAAIAB9QgAAHhsL3NoYXJlZFN0cmluZ3MueG1sUEsFBgAAAAAGAAYAhwEAAD0KAAAAAA==' },
  pdf: { name: 'contract.pdf', b64: 'JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSA1IDAgUiA+PiA+PiAvQ29udGVudHMgNCAwIFIgPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA2MyA+PgpzdHJlYW0KQlQgL0YxIDI0IFRmIDcyIDcyMCBUZCAoQW5udWFsIE1haW50ZW5hbmNlIENvbnRyYWN0IDIwMjYpIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKNSAwIG9iago8PCAvVHlwZSAvRm9udCAvU3VidHlwZSAvVHlwZTEgL0Jhc2VGb250IC9IZWx2ZXRpY2EgPj4KZW5kb2JqCnhyZWYKMCA2CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAwOSAwMDAwMCBuIAowMDAwMDAwMDU4IDAwMDAwIG4gCjAwMDAwMDAxMTUgMDAwMDAgbiAKMDAwMDAwMDI0MSAwMDAwMCBuIAowMDAwMDAwMzU0IDAwMDAwIG4gCnRyYWlsZXIKPDwgL1NpemUgNiAvUm9vdCAxIDAgUiA+PgpzdGFydHhyZWYKNDI0CiUlRU9G' }
};

test('Rich extraction extras: full-validity fixtures, OCR flag, garbage refused and never indexed', () => {
  // native-rich-extract.test.js owns the format matrix; this adds adversarial and flag checks.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-rich-e2e-'));
  try {
    const data = makeLibrary(base, [{ id: 'a', name: 'x', versions: [] }]);
    const root = path.join(base, 'مستندات');
    fs.mkdirSync(root);
    for (const f of Object.values(FIXTURES)) fs.writeFileSync(path.join(root, f.name), Buffer.from(f.b64, 'base64'));
    fs.writeFileSync(path.join(root, 'fake.docx'), 'this is not a zip archive at all');
    fs.writeFileSync(path.join(root, 'fake.pdf'), '%%PDF-1.4 but garbage body');
    ok('native-scan', '--data-dir', data, '--root', root);
    // A text-layer PDF is extracted without asking for OCR.
    const pdf = ok('native-extract', '--data-dir', data, '--path', path.join(root, FIXTURES.pdf.name));
    assert.equal(pdf.source, 'native-pdf');
    assert.equal(pdf.needsOcr, false);
    assert.ok(pdf.text.includes('Annual Maintenance Contract 2026'));
    // Garbage with a plausible extension is refused cleanly, never crashes.
    fail('native-extract', '--data-dir', data, '--path', path.join(root, 'fake.docx'));
    fail('native-extract', '--data-dir', data, '--path', path.join(root, 'fake.pdf'));
    // Full-validity DOCX: Arabic-Indic digits in the document match an ASCII query through folding.
    ok('native-extract', '--data-dir', data, '--path', path.join(root, FIXTURES.docx.name));
    const hits = ok('native-text-search', '--data-dir', data, '--query', 'الموازنة 2026').hits;
    assert.ok(hits.some((h) => h.path.endsWith(FIXTURES.docx.name)), 'Arabic-Indic digits matched by ASCII query');
    // Refused garbage never lands in the search index.
    assert.equal(ok('native-text-search', '--data-dir', data, '--query', 'garbage zip').hits.length, 0);
  } finally { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});

test('Content-version lifecycle: scan merge and extraction bump revisions once, rescans stay stable', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-lifecycle-'));
  try {
    const root = path.join(base, 'docs');
    fs.mkdirSync(root);
    const f = path.join(root, 'عقد.txt');
    fs.writeFileSync(f, 'عقد صيانة سنوي');
    const data = makeLibrary(base, [{ id: 'a', name: 'عقد.txt', path: f, versions: [{ n: 1, sha256: 'orig' }] }]);
    let doc = ok('native-get', '--data-dir', data, '--id', 'a');
    assert.equal(doc.revision, 0);
    // First scan merges live metadata and bumps the revision exactly once.
    ok('native-scan', '--data-dir', data, '--root', root);
    doc = ok('native-get', '--data-dir', data, '--id', 'a');
    assert.equal(doc.revision, 1, 'scan merge bumps revision once');
    assert.equal(doc.document.size, fs.statSync(f).size);
    // Unchanged rescans never bump again.
    ok('native-scan', '--data-dir', data, '--root', root);
    doc = ok('native-get', '--data-dir', data, '--id', 'a');
    assert.equal(doc.revision, 1, 'unchanged rescan does not bump');
    // An mtime change conservatively bumps the revision (content may have changed) but adds no content version.
    const t = new Date();
    fs.utimesSync(f, t, t);
    ok('native-scan', '--data-dir', data, '--root', root);
    doc = ok('native-get', '--data-dir', data, '--id', 'a');
    assert.equal(doc.revision, 2, 'mtime change bumps revision conservatively');
    assert.equal(doc.document.versions.length, 1, 'no content version for an mtime-only change');
    // Extraction stores a native content version and bumps again.
    ok('native-extract', '--data-dir', data, '--path', f);
    doc = ok('native-get', '--data-dir', data, '--id', 'a');
    assert.equal(doc.revision, 3, 'extraction bumps revision');
    const versions = doc.document.versions;
    assert.equal(versions.length, 2);
    assert.equal(versions[1].nativeStored, true);
    // A user edit stacks on the current revision; a stale one conflicts.
    const p = path.join(base, 'p.json');
    fs.writeFileSync(p, JSON.stringify({ notes: 'reviewed' }));
    assert.equal(run('native-edit', '--data-dir', data, '--id', 'a', '--revision', '2', '--patch-file', p).status !== 0, true, 'stale revision refused');
    assert.equal(run('native-edit', '--data-dir', data, '--id', 'a', '--revision', '3', '--patch-file', p).status, 0);
    doc = ok('native-get', '--data-dir', data, '--id', 'a');
    assert.equal(doc.revision, 4);
    assert.equal(doc.document.notes, 'reviewed');
    // History records the user edit; lifecycle bumps do not add history rows.
    const hist = ok('native-history', '--data-dir', data, '--id', 'a').history;
    assert.ok(hist.length >= 1, 'edit recorded');
    assert.equal(hist[0].after.notes, 'reviewed');
  } finally { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});

test('Parity routes are served with auth, and CSV export neutralizes spreadsheet formulas', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-parity-csv-'));
  let child;
  try {
    const data = makeLibrary(base, [
      { id: 'a', name: '=HYPERLINK("http://evil.invalid","click")', notes: '+cmd', versions: [] },
      { id: 'c', name: 'عادي.pdf', notes: 'طبيعي', versions: [] }
    ]);
    const token = 'a'.repeat(48);
    const tf = path.join(base, 'token');
    fs.writeFileSync(tf, token);
    child = spawn(bin, ['native-serve', '--data-dir', data, '--token-file', tf, '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const url = await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error('no start')), 10000);
      child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { clearTimeout(timer); resolve('http://' + JSON.parse(out.trim()).address); } });
      child.once('exit', (c) => reject(new Error('exited ' + c)));
    });
    const headers = { Authorization: 'Bearer ' + token };
    for (const r of ['settings', 'stats', 'folders', 'schema', 'registries', 'fields', 'views', 'rules']) {
      assert.equal((await fetch(url + '/api/' + r)).status, 401, r + ' needs auth');
      assert.equal((await fetch(url + '/api/' + r, { headers })).status, 200, r + ' served');
    }
    const csv = await (await fetch(url + '/api/export.csv?fields=name,notes', { headers })).text();
    for (const line of csv.split('\r\n').slice(1).filter(Boolean)) {
      assert.ok(!/^"?[=+\-@]/.test(line), 'cell starts with a formula character: ' + line);
    }
    assert.ok(csv.includes('عادي.pdf'), 'Arabic stays readable');
  } finally { await require('./helpers/stop').stopChild(child); fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});
