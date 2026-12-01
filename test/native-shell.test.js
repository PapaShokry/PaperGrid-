'use strict';
// Runs the PaperGrid Native crate's Rust tests: embedded UI lookup and the old-to-new migration with
// verified backup, refusal while the old app is open, rollback, and an untouched legacy library.
const test = require('node:test'); const assert = require('node:assert/strict');
const path = require('path'); const { spawnSync } = require('child_process');
const win = process.platform === 'win32';
test('native shell: migration, backup, rollback and embedded UI tests pass', () => {
  const core = path.join(__dirname, '..', 'core', 'target', 'release', win ? 'pgcore.exe' : 'pgcore');
  const r = spawnSync('cargo', ['test', '--release'], { cwd: path.join(__dirname, '..', 'native'), encoding: 'utf8', shell: win, env: Object.assign({}, process.env, { PG_CORE_TEST_BIN: core }), timeout: 600000 });
  assert.equal(r.status, 0, (r.stdout || '') + (r.stderr || ''));
  assert.match(r.stdout, /migrates_backs_up_and_rolls_back_without_touching_legacy \.\.\. ok/);
});
