'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { cmpVersion, isNewer } = require('../electron/versions');
const { Embedder } = require('../src/embed');

test('version compare handles v prefixes and patch/minor/major', () => {
  assert.strictEqual(isNewer('v1.4.0', '1.3.0'), true);
  assert.strictEqual(isNewer('1.3.0', '1.3.0'), false);
  assert.strictEqual(isNewer('1.10.0', '1.9.9'), true);
  assert.strictEqual(isNewer('1.2.9', '1.3.0'), false);
  assert.strictEqual(cmpVersion('2.0.0', '1.99.99'), 1);
});

test('embedder drops vectors from memory when idle and keeps them when busy', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-emb-'));
  const e = new Embedder({ dataDir: dir, db: { settings: {} } });
  e._load();
  e.mem.set('a', { hash: 'x', model: 'm', chunks: [] });
  const soon = Date.now() + 60 * 1000;
  assert.strictEqual(e.unloadIfIdle(soon), false);
  e.working = true;
  assert.strictEqual(e.unloadIfIdle(Date.now() + 3600 * 1000), false);
  e.working = false;
  assert.strictEqual(e.unloadIfIdle(Date.now() + 3600 * 1000), true);
  assert.strictEqual(e.mem.size, 0);
  assert.strictEqual(e.loaded, false);
  clearInterval(e._timer);
});
