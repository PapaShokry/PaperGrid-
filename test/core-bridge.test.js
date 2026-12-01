'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const bridge = require('../src/core-bridge');

const bin = bridge.binaryPath();
// the Rust unit tests run here too, so CI on Windows covers them
test('rust core unit tests pass', { skip: require('child_process').spawnSync('cargo', ['--version'], { shell: process.platform === 'win32', timeout: 30000, killSignal: 'SIGKILL' }).status !== 0 && 'cargo missing' }, async () => {
  const r = await require('./helpers/cargo').cargoTest(path.join(__dirname, '..', 'core'));
  assert.ok(!r.error && !r.timedOut, 'cargo test did not finish: ' + (r.error || 'timed out'));
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
});

test('rust core indexes and finds Arabic names, ignoring diacritics', { skip: !bin && 'pgcore not built' }, () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pgcore-'));
  const docs = path.join(base, '\u0645\u0644\u0641\u0627\u062a');
  fs.mkdirSync(docs);
  fs.writeFileSync(path.join(docs, '\u0645\u0630\u0643\u0631\u0629_\u0627\u0644\u0634\u0631\u0627\u0621.txt'), 'hello');
  fs.writeFileSync(path.join(docs, '~$lock.docx'), 'x');
  const idx = path.join(base, 'i.jsonl');
  const s = JSON.parse(execFileSync(bin, ['scan', '--root', docs, '--index', idx], { encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' }));
  assert.strictEqual(s.files, 1);
  const hits = JSON.parse(execFileSync(bin, ['search', '--index', idx, '\u0645\u064f\u0630\u0643\u0651\u0631\u0647'], { encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' }));
  assert.strictEqual(hits.length, 1);
  const again = JSON.parse(execFileSync(bin, ['scan', '--root', docs, '--index', idx], { encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' }));
  assert.strictEqual(again.hashed, 0);
});

test('rust core speaks MCP over stdio', { skip: !bin && 'pgcore not built' }, () => {
  const out = execFileSync(bin, ['mcp', '--index', path.join(os.tmpdir(), 'none.jsonl')], {
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n', encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL'
  });
  assert.ok(JSON.parse(out.trim()).result.tools.some((t) => t.name === 'search_documents'));
});
