'use strict';
// CI glue only. The app itself is Rust: build/ compiles the core and the window, and nothing here ships.
// The shared workflow calls `node src/main.js --selftest` before building, so this checks the Rust core
// by importing a tiny legacy library and reading it back.
const { spawnSync } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
if (!process.argv.includes('--selftest')) { console.error('PaperGrid 1.8 is a Rust application. Run the native app instead.'); process.exit(2); }
const core = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');
if (!fs.existsSync(core)) { console.error('Build the Rust core first: npm run build:core'); process.exit(1); }
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-selftest-'));
try {
  const legacy = path.join(base, 'legacy'); fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, documents: [{ id: 'a', name: 'تقرير.txt', notes: '', versions: [] }] }));
  const r = spawnSync(core, ['native-import', '--source', legacy, '--output', path.join(base, 'native')], { encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL' });
  if (r.status !== 0) { console.error('Rust core self test failed: ' + (r.stderr || r.stdout)); process.exit(1); }
  const out = JSON.parse(r.stdout);
  if (out.documents !== 1) { console.error('Rust core self test: wrong document count ' + out.documents); process.exit(1); }
  console.log('Rust core self test OK');
} finally { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
