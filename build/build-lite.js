'use strict';
// Builds PaperGrid Lite: the Node engine exe (pkg) embedded in a small Rust WebView2 shell.
// Output: dist-desktop/PaperGrid-Portable-Lite-<version>.exe. The name matches the release
// upload pattern for portable files, and it is NOT in latest.yml, so the Electron updater never sees it.
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const root = path.join(__dirname, '..');
// While shell/STRICT is absent, a Lite failure is reported but does not fail the Electron build.
const STRICT = fs.existsSync(path.join(root, 'shell', 'STRICT'));
const origExit = process.exit;
process.exit = (code) => { if (code && !STRICT) { console.warn('LITE BUILD PROBLEM (non-fatal until shell/STRICT exists), code ' + code); return origExit(0); } return origExit(code); };
if (process.platform !== 'win32') { console.log('PaperGrid Lite is built on Windows only, skipping.'); process.exit(0); }
const run = (cmd, args, opts) => { const r = spawnSync(cmd, args, Object.assign({ stdio: 'inherit', shell: true }, opts)); if (r.status !== 0) { console.error('Failed: ' + cmd + ' ' + args.join(' ')); process.exit(r.status || 1); } };
const version = require('../package.json').version;
const engine = path.join(root, 'dist', 'PaperGrid.exe');
if (!fs.existsSync(engine)) run(process.execPath, [path.join(__dirname, 'build.js'), 'win'], { shell: false });
run('cargo', ['build', '--release'], { cwd: path.join(root, 'shell'), env: Object.assign({}, process.env, { PG_ENGINE_BIN: engine }) });
const out = path.join(root, 'dist-desktop', 'PaperGrid-Portable-Lite-' + version + '.exe');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.copyFileSync(path.join(root, 'shell', 'target', 'release', 'papergrid-lite.exe'), out);
console.log('Built ' + out + ' (' + (fs.statSync(out).size / 1048576).toFixed(1) + ' MB)');
// Update-feed isolation: the Electron updater reads latest.yml only. Lite must not be listed there.
const yml = path.join(root, 'dist-desktop', 'latest.yml');
if (!fs.existsSync(yml)) { console.error('latest.yml is missing'); process.exit(1); }
const ymlText = fs.readFileSync(yml, 'utf8');
if (/lite/i.test(ymlText)) { console.error('latest.yml mentions Lite, the update feed would offer it'); process.exit(1); }
if (!ymlText.includes('PaperGrid-Setup-' + version + '.exe')) { console.error('latest.yml does not list the Electron installer'); process.exit(1); }
console.log('Update feed check: latest.yml lists only PaperGrid-Setup-' + version + '.exe, no Lite entry.');
// Startup self test of the packaged Lite exe on a throwaway data folder: backup, engine start, health check, clean stop.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pglite-selftest-'));
const r = spawnSync(out, ['--selftest', '--data-dir', data], { stdio: 'inherit', timeout: 180000 });
const resFile = path.join(data, 'lite-selftest.json');
if (r.status !== 0 || !fs.existsSync(resFile)) {
  const errFile = path.join(data, 'lite-error.txt');
  console.error('Lite self test failed (exit ' + r.status + '): ' + (fs.existsSync(errFile) ? fs.readFileSync(errFile, 'utf8') : 'no result'));
  process.exit(1);
}
console.log('Lite self test: ' + fs.readFileSync(resFile, 'utf8'));
