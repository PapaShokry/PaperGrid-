'use strict';
// Builds PaperGrid Native (Rust core + WebView2 window, no Node at runtime) and its installer, then tests them.
// Outputs (names match the existing release upload glob PaperGrid-Portable-*.exe; NOT in latest.yml):
//   dist-desktop/PaperGrid-Portable-Native-<version>.exe        single-file app
//   dist-desktop/PaperGrid-Portable-Native-Setup-<version>.exe  per-user installer
const { spawnSync } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const root = path.join(__dirname, '..');
if (process.platform !== 'win32') { console.log('PaperGrid Native is built on Windows only, skipping.'); process.exit(0); }
const version = require('../package.json').version;
const run = (cmd, args, opts) => { const r = spawnSync(cmd, args, Object.assign({ stdio: 'inherit' }, opts)); if (r.status !== 0) { console.error('Failed: ' + cmd + ' ' + args.join(' ')); process.exit(r.status || 1); } };
const core = path.join(root, 'core', 'target', 'release', 'pgcore.exe');
if (!fs.existsSync(core)) run('cargo', ['build', '--release'], { cwd: path.join(root, 'core'), shell: true });
run('cargo', ['build', '--release'], { cwd: path.join(root, 'native'), shell: true, env: Object.assign({}, process.env, { PG_CORE_BIN: core }) });
const built = path.join(root, 'native', 'target', 'release', 'papergrid-native.exe');
const out = path.join(root, 'dist-desktop');
fs.mkdirSync(out, { recursive: true });
const portable = path.join(out, 'PaperGrid-Portable-Native-' + version + '.exe');
fs.copyFileSync(built, portable);
console.log('Built ' + portable + ' (' + (fs.statSync(portable).size / 1048576).toFixed(1) + ' MB)');

// A legacy library written the way the Node engine writes it.
function fixtureLegacy(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ version: 1, settings: { theme: 'ember' }, documents: [{ id: 'd1', name: 'تقرير مالي.pdf', path: 'C:\\placeholder\\تقرير.pdf', notes: 'ملاحظة', versions: [{ n: 1, sha256: 'ab' }] }, { id: 'd2', name: 'report.docx', versions: [] }] }));
}
function selftest(exe, label) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pgnative-'));
  const legacy = path.join(base, 'legacy الأرشيف'); const nat = path.join(base, 'native');
  fixtureLegacy(legacy);
  const before = fs.readFileSync(path.join(legacy, 'db.json'));
  const r = spawnSync(exe, ['--selftest', '--native-dir', nat, '--legacy-dir', legacy], { stdio: 'inherit', timeout: 180000 });
  const res = path.join(nat, 'native-selftest.json');
  if (r.status !== 0 || !fs.existsSync(res)) { const e = path.join(nat, 'native-error.txt'); console.error(label + ' self test failed (exit ' + r.status + '): ' + (fs.existsSync(e) ? fs.readFileSync(e, 'utf8') : 'no result')); process.exit(1); }
  const j = JSON.parse(fs.readFileSync(res, 'utf8'));
  if (!j.ok || !j.migration.migrated || j.migration.status.documents !== 2 || j.uiAssets < 5) { console.error(label + ' self test result wrong: ' + JSON.stringify(j)); process.exit(1); }
  if (!fs.readFileSync(path.join(legacy, 'db.json')).equals(before)) { console.error(label + ': the legacy db.json changed'); process.exit(1); }
  console.log(label + ' self test OK: ' + JSON.stringify({ documents: j.migration.status.documents, uiAssets: j.uiAssets, backup: j.migration.backup.snapshot }));
  // Rollback, then re-migrate, legacy untouched.
  run(exe, ['--rollback', '--native-dir', nat, '--legacy-dir', legacy]);
  if (fs.existsSync(path.join(nat, 'library'))) { console.error(label + ': rollback left the library in place'); process.exit(1); }
  if (!fs.readFileSync(path.join(legacy, 'db.json')).equals(before)) { console.error(label + ': rollback touched legacy'); process.exit(1); }
  console.log(label + ' rollback OK');
}
selftest(portable, 'Native portable');

// Installer
const cands = [process.env.MAKENSIS, 'C:\\Program Files (x86)\\NSIS\\makensis.exe', 'C:\\Program Files\\NSIS\\makensis.exe'].filter(Boolean);
const cache = path.join(process.env.LOCALAPPDATA || '', 'electron-builder', 'Cache', 'nsis');
try { for (const d of fs.readdirSync(cache)) { cands.push(path.join(cache, d, 'Bin', 'makensis.exe')); cands.push(path.join(cache, d, 'makensis.exe')); } } catch (e) { /* no cache */ }
let nsis = cands.find(p => fs.existsSync(p));
if (!nsis) { console.log('NSIS not found, installing with choco'); spawnSync('choco', ['install', 'nsis', '-y', '--no-progress'], { stdio: 'inherit', shell: true }); nsis = cands.find(p => fs.existsSync(p)); }
if (!nsis) { console.error('makensis not available; cannot build the Native installer'); process.exit(1); }
const setup = path.join(out, 'PaperGrid-Portable-Native-Setup-' + version + '.exe');
run(nsis, ['/V2', '-DVERSION=' + version, '-DEXE=' + built, '-DOUT=' + setup, path.join(__dirname, 'native.nsi')], { cwd: __dirname });
console.log('Built ' + setup + ' (' + (fs.statSync(setup).size / 1048576).toFixed(1) + ' MB)');
// Silent install into a temp folder, self test the installed app, uninstall, confirm files are gone.
const inst = fs.mkdtempSync(path.join(os.tmpdir(), 'pgnative-inst-')); fs.rmdirSync(inst);
run(setup, ['/S', '/D=' + inst]);
const installed = path.join(inst, 'PaperGrid Native.exe');
if (!fs.existsSync(installed) || !fs.existsSync(path.join(inst, 'Uninstall.exe'))) { console.error('Installer did not place the files in ' + inst); process.exit(1); }
selftest(installed, 'Native installed');
const un = spawnSync(path.join(inst, 'Uninstall.exe'), ['/S', '_?=' + inst], { stdio: 'inherit', timeout: 120000 });
if (un.status !== 0) { console.error('Uninstaller failed (exit ' + un.status + ')'); process.exit(1); }
if (fs.existsSync(installed)) { console.error('Uninstall left the app behind'); process.exit(1); }
console.log('Installer install, self test and uninstall OK');
