'use strict';
// Scale/perf gate for the native Rust core at colleague-library size (5,000 files).
// Budgets are generous (~25-50x above measured Linux timings) so CI only fails on real regressions.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');
const run = (...args) => spawnSync(bin, args, { encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' });
const ok = (...args) => { const r = run(...args); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
const timed = (...args) => { const s = Date.now(); const r = run(...args); return { r, ms: Date.now() - s }; };

const N = 5000;
const AR = ['تقرير', 'سنوي', 'مالي', 'مذكرة', 'اجتماع', 'عقد', 'فاتورة', 'مشروع', 'ميزانية', 'خطة'];
const EN = ['report', 'annual', 'finance', 'memo', 'meeting', 'contract', 'invoice', 'project', 'budget', 'plan'];

test('native core stays fast at 5,000-file scale', { timeout: 600000 }, () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-perf-'));
  try {
    const files = path.join(base, 'files');
    fs.mkdirSync(files);
    const docs = [];
    for (let i = 0; i < N; i++) {
      const name = `${AR[i % 10]}-${EN[(i * 7) % 10]}-${i}.txt`;
      let body = '';
      for (let l = 0; l < 20; l++) body += `${AR[(i + l) % 10]} ${EN[(i * 3 + l) % 10]} ${i} line ${l}\n`;
      fs.writeFileSync(path.join(files, name), body);
      docs.push({ id: 'd' + i, name, path: path.join(files, name), tags: [AR[i % 10]], versions: [{ n: 1, sha256: 'x' + i }] });
    }
    const legacy = path.join(base, 'legacy');
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, settings: { theme: 'ember' }, roots: [{ id: 'r', path: files }], documents: docs }));

    const timings = {};
    const step = (label, budgetMs, fn) => {
      const s = Date.now();
      const out = fn();
      const ms = Date.now() - s;
      timings[label] = ms;
      assert.ok(ms < budgetMs, `${label} took ${ms} ms, budget ${budgetMs} ms`);
      return out;
    };

    const data = path.join(base, 'native');
    const imp = step('import 5000 docs', 5000, () => ok('native-import', '--source', legacy, '--output', data));
    assert.equal(imp.documents, N);

    // Measured: ~100 ms on Linux. A Windows CI runner with Defender real-time scanning reads a
    // flat 5,000-entry directory far slower (measured 11 s under load), so the Windows gate is
    // wider while Linux keeps the tight budget.
    const scanBudget = process.platform === 'win32' ? 60000 : 5000;
    step('scan 5000 files', scanBudget, () => ok('native-scan', '--data-dir', data, '--root', files));
    const inv = ok('native-inventory', '--data-dir', data);
    assert.equal(inv.total, N);

    step('rescan unchanged', scanBudget, () => ok('native-scan', '--data-dir', data, '--root', files));

    // Extract a representative slice (per-file command; Windows process spawn dominates, keep small).
    const sample = fs.readdirSync(files).slice(0, 100).map((n) => path.join(files, n));
    const es = Date.now();
    for (const f of sample) ok('native-extract', '--data-dir', data, '--path', f);
    timings['extract 100 files'] = Date.now() - es;
    assert.ok(timings['extract 100 files'] < 120000, 'extraction of 100 files exceeded 120 s');

    const searchAr = step('arabic FTS search', 2000, () => timed('native-text-search', '--data-dir', data, '--query', 'ميزانية'));
    assert.equal(searchAr.r.status, 0, searchAr.r.stderr);
    assert.ok(JSON.parse(searchAr.r.stdout).hits.length > 0, 'arabic FTS search returned hits');

    const searchEn = step('english FTS search', 2000, () => timed('native-text-search', '--data-dir', data, '--query', 'budget plan'));
    assert.equal(searchEn.r.status, 0, searchEn.r.stderr);
    assert.ok(JSON.parse(searchEn.r.stdout).hits.length > 0, 'english FTS search returned hits');

    const doc0 = ok('native-get', '--data-dir', data, '--id', 'd0');
    const patch = path.join(base, 'patch.json');
    fs.writeFileSync(patch, JSON.stringify({ notes: 'ملاحظة' }));
    step('revision-checked edit', 2000, () => ok('native-edit', '--data-dir', data, '--id', 'd0', '--revision', String(doc0.revision), '--patch-file', patch));

    const hist = ok('native-history', '--data-dir', data, '--id', 'd0');
    assert.ok(Array.isArray(hist.history) && hist.history.length >= 1, 'edit recorded in history');

    step('backup at scale', 30000, () => ok('native-backup', '--data-dir', data, '--backup', path.join(base, 'backup')));

    console.log('native-perf timings (ms):', JSON.stringify(timings));
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
