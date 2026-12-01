'use strict';
// Old-to-new migration on a synthetic library. Every name and path is generated here at test time.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { startServer } = require('../src/main');
const lm = require('../src/lite-migrate');

const AR = '\u0627\u0644\u0647\u0644\u0627\u0644 \u0627\u0644\u0623\u062d\u0645\u0631';
const post = (u, b) => fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });

async function buildOldLibrary() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pglite-'));
  const root = path.join(base, 'OneDrive - ' + AR);
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, '\u062a\u0642\u0631\u064a\u0631 \u0633\u0646\u0648\u064a.txt'), 'annual report v1');
  fs.writeFileSync(path.join(root, 'plain.txt'), 'plain');
  const dataDir = path.join(base, 'data');
  const app = await startServer({ dataDir, open: false, quiet: true, port: 31000 + Math.floor(Math.random() * 2000) });
  await post(app.url + 'api/roots', { path: root });
  await app.indexer.scan(null, {});
  fs.writeFileSync(path.join(root, 'plain.txt'), 'plain changed so there is a second version');
  await app.indexer.scan(null, {});
  // Online-only OneDrive file, modeled on the diagnostic pattern: listed, never read.
  const rootId = app.store.db.roots[0].id;
  app.store.upsertDoc({ rootId, path: path.join(root, 'cloud-only.pdf'), name: 'cloud-only.pdf', size: 9000000, cloudOnly: true, missing: false });
  app.store.db.settings.lite_test_setting = 'kept';
  app.store.saveNow();
  await new Promise((r) => setTimeout(r, 2500)); // let the background fast-index sync finish writing
  const docs = app.store.docs.size;
  const versions = [...app.store.docs.values()].reduce((n, d) => n + (d.versions ? d.versions.length : 0), 0);
  // stop without ending the test process
  app.watcher.stop();
  await new Promise((r) => app.server.close(r));
  try { fs.unlinkSync(path.join(dataDir, 'server.json')); } catch (e) { /* ok */ }
  return { base, dataDir, docs, versions };
}

const hashAll = (dir) => {
  const out = {}; const files = [];
  const skip = new Set(['backups', 'server.json', 'lite.lock', 'lite-migrated.json', 'lite-restore-trash']);
  const rec = (rel) => { for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? rel + '/' + e.name : e.name; if (!rel && skip.has(e.name)) continue;
    if (e.isDirectory()) rec(r); else files.push(r); } };
  rec('');
  for (const f of files) out[f] = lm.sha256File(path.join(dir, f));
  return out;
};

test('backup is verified, migration preserves docs, versions, settings and Arabic names, restore works', async () => {
  const lib = await buildOldLibrary();
  assert.ok(lib.docs >= 3);
  const before = hashAll(lib.dataDir);
  const r = await lm.prepare(lib.dataDir);
  assert.strictEqual(r.status, 'migrated');
  assert.deepStrictEqual(lm.verifyBackup(r.backup).ok, true);
  assert.deepStrictEqual(hashAll(lib.dataDir), before, 'prepare must not change the library');
  assert.strictEqual((await lm.prepare(lib.dataDir)).status, 'ok', 'second start does not back up again');

  // New engine opens the migrated library: same docs, versions, settings, Arabic names, cloud-only flag.
  const app = await startServer({ dataDir: lib.dataDir, open: false, quiet: true, port: 33000 + Math.floor(Math.random() * 2000) });
  assert.strictEqual(app.store.docs.size, lib.docs);
  const versions = [...app.store.docs.values()].reduce((n, d) => n + (d.versions ? d.versions.length : 0), 0);
  assert.strictEqual(versions, lib.versions);
  assert.strictEqual(app.store.db.settings.lite_test_setting, 'kept');
  const names = [...app.store.docs.values()].map((d) => d.name);
  assert.ok(names.includes('\u062a\u0642\u0631\u064a\u0631 \u0633\u0646\u0648\u064a.txt'));
  assert.ok([...app.store.docs.values()].some((d) => d.cloudOnly === true && d.name === 'cloud-only.pdf'));

  // Never two watchers: while the engine runs, prepare attaches and restore refuses.
  const second = await lm.prepare(lib.dataDir);
  assert.strictEqual(second.status, 'running');
  await assert.rejects(() => lm.restoreBackup(lib.dataDir, r.backup), /running/);
  const second2 = await startServer({ dataDir: lib.dataDir, open: false, quiet: true, port: 35000 });
  assert.strictEqual(second2.alreadyRunning, true);

  app.watcher.stop();
  await new Promise((rr) => app.server.close(rr));
  try { fs.unlinkSync(path.join(lib.dataDir, 'server.json')); } catch (e) { /* ok */ }

  // Damage the library, then restore from the verified backup.
  fs.writeFileSync(path.join(lib.dataDir, 'db.json'), '{"broken":true}');
  const res = await lm.restoreBackup(lib.dataDir, r.backup);
  assert.ok(res.restored >= 1);
  assert.deepStrictEqual(hashAll(lib.dataDir), before, 'restore returns every file to its original bytes');
  assert.ok(fs.existsSync(res.keptCopy), 'the replaced files are kept');
});

test('a damaged backup is rejected and never restored', async () => {
  const lib = await buildOldLibrary();
  const r = await lm.prepare(lib.dataDir);
  fs.appendFileSync(path.join(r.backup, 'library', 'db.json'), ' ');
  assert.strictEqual(lm.verifyBackup(r.backup).ok, false);
  await assert.rejects(() => lm.restoreBackup(lib.dataDir, r.backup), /damaged/);
});

test('--lite-prepare CLI works on a fresh data folder', () => {
  const d = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pglite2-')), 'x');
  const p = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'main.js'), '--lite-prepare', '--data-dir', d], { encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' });
  assert.strictEqual(p.status, 0, p.stderr);
  assert.strictEqual(JSON.parse(p.stdout).status, 'fresh');
});
