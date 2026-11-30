'use strict';
// Builds the Rust core (core/target/release/pgcore[.exe]) so the desktop installer can bundle it.
const { spawnSync } = require('child_process');
const path = require('path');
const dir = path.join(__dirname, '..', 'core');
const tests = spawnSync('cargo', ['test', '--release'], { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32' });
if (tests.status !== 0) process.exit(tests.status || 1);
const r = spawnSync('cargo', ['build', '--release'], { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32' });
if (r.status !== 0) { console.error('Could not build the Rust core. Install Rust from https://rustup.rs'); process.exit(r.status || 1); }
