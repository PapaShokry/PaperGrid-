'use strict';
// Runs the PaperGrid Native crate's Rust tests: embedded UI lookup and the old-to-new migration with
// verified backup, refusal while the old app is open, rollback, and an untouched legacy library.
const test = require('node:test'); const assert = require('node:assert/strict');
const path = require('path'); const { spawnSync } = require('child_process');
const win = process.platform === 'win32';
test('native shell: migration, backup, rollback and embedded UI tests pass', async () => {
  const core = path.join(__dirname, '..', 'core', 'target', 'release', win ? 'pgcore.exe' : 'pgcore');
  const r = await require('./helpers/cargo').cargoTest(path.join(__dirname, '..', 'native'), Object.assign({}, process.env, { PG_CORE_TEST_BIN: core }));
  assert.ok(!r.error && !r.timedOut, 'cargo test did not finish: ' + (r.error || 'timed out'));
  assert.equal(r.status, 0, (r.stdout || '') + (r.stderr || ''));
  assert.match(r.stdout, /migrates_backs_up_and_rolls_back_without_touching_legacy \.\.\. ok/);
});
