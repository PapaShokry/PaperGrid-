'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const pkg = require('../package.json');

test('Lite output name cannot match the Electron installer or the update manifest', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'build', 'build-lite.js'), 'utf8');
  assert.ok(src.includes("'PaperGrid-Portable-Lite-'"));
  // electron-updater only reads latest.yml, which electron-builder fills from the NSIS target.
  assert.strictEqual(pkg.build.win.artifactName, 'PaperGrid-Setup-${version}.${ext}');
  assert.strictEqual(pkg.build.nsis.oneClick, false);
  assert.ok(!JSON.stringify(pkg.build).toLowerCase().includes('lite'));
  assert.ok(pkg.scripts['postdist:desktop'].startsWith('node build/build-lite.js'));
  assert.ok(pkg.scripts['postdist:desktop'].includes('node build/build-native.js'));
  assert.ok(!JSON.stringify(pkg.build).toLowerCase().includes('native'));
});

test('the Lite shell keeps its safety steps', () => {
  const rs = fs.readFileSync(path.join(__dirname, '..', 'shell', 'src', 'main.rs'), 'utf8');
  assert.ok(rs.includes('--lite-prepare'));
  assert.ok(rs.includes('Attach, never start a second one'));
  assert.ok(rs.includes('/api/lite-quit'));
});
