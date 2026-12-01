'use strict';
// The shared workflow insists on dist-desktop/latest.yml. A real one would be an update feed entry, and a
// preview must never be one. This writes a file that is not a valid feed (the 1.7.x updater cannot parse
// it) and says so. The release step removes it from the release.
const fs = require('fs'); const path = require('path');
const version = require('../package.json').version;
const out = path.join(__dirname, '..', 'dist-desktop'); fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'latest.yml'), '# PaperGrid ' + version + ' Rust preview.\n# This is NOT an update manifest. The preview has no auto-update and must not appear in the 1.7.x update feed.\n');
console.log('Wrote the preview placeholder (not an update feed).');
// The shared workflow self-tests dist-desktop/win-unpacked/PaperGrid.exe. Provide the native exe there (not released).
const portable = path.join(out, 'PaperGrid-Portable-Rust-' + version + '.exe');
if (fs.existsSync(portable)) {
  const un = path.join(out, 'win-unpacked'); fs.mkdirSync(un, { recursive: true });
  fs.copyFileSync(portable, path.join(un, 'PaperGrid.exe'));
  console.log('Copied the native exe to win-unpacked for the packaged self test.');
}
