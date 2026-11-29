'use strict';
// Builds a standalone executable with @yao-pkg/pkg.
//   node build/build.js win     -> dist/PaperGrid.exe (Windows x64)
//   node build/build.js linux   -> dist/papergrid-linux
//   node build/build.js mac     -> dist/papergrid-macos
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const which = (process.argv[2] || 'win').toLowerCase();
const targets = {
  win: { target: 'node22-win-x64', out: 'dist/PaperGrid.exe' },
  linux: { target: 'node22-linux-x64', out: 'dist/papergrid-linux' },
  mac: { target: 'node22-macos-x64', out: 'dist/papergrid-macos' }
};
const chosen = targets[which];
if (!chosen) {
  console.error('Usage: node build/build.js [win|linux|mac]');
  process.exit(1);
}
const root = path.join(__dirname, '..');
require('./embed');
fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
// Run the installed packager directly. Going through npx breaks on Windows, where
// npx is a .cmd shim that execFileSync cannot start, and it needs the network on CI.
const pkgBin = require.resolve('@yao-pkg/pkg/lib-es5/bin.js');
const args = [pkgBin, 'src/main.js', '--target', chosen.target, '--output', chosen.out, '--compress', 'GZip'];
console.log('pkg ' + args.slice(1).join(' '));
execFileSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
const stat = fs.statSync(path.join(root, chosen.out));
console.log('Built ' + chosen.out + ' (' + (stat.size / 1024 / 1024).toFixed(1) + ' MB)');
