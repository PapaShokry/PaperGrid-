'use strict';
// The shared workflow runs `node build/build.js win` and then `dist\PaperGrid.exe --selftest`.
// On this branch that builds the Rust window app (no Node at runtime) and places it at dist/PaperGrid.exe.
const { spawnSync } = require('child_process'); const fs = require('fs'); const path = require('path');
const root = path.join(__dirname, '..');
if (process.platform !== 'win32') { console.log('The Rust app is built on Windows only, skipping.'); process.exit(0); }
const run = (args, cwd, env) => { const r = spawnSync('cargo', args, { cwd, stdio: 'inherit', shell: true, env: Object.assign({}, process.env, env || {}) }); if (r.status !== 0) process.exit(r.status || 1); };
const core = path.join(root, 'core', 'target', 'release', 'pgcore.exe');
if (!fs.existsSync(core)) run(['build', '--release'], path.join(root, 'core'));
run(['build', '--release'], path.join(root, 'native'), { PG_CORE_BIN: core });
fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
fs.copyFileSync(path.join(root, 'native', 'target', 'release', 'papergrid-native.exe'), path.join(root, 'dist', 'PaperGrid.exe'));
console.log('Built dist/PaperGrid.exe (Rust window app)');
