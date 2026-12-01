'use strict';
// Run `cargo test` with a hard time limit. On Windows (shell:true) killing cargo leaves the test
// binaries running, so the whole process tree is killed with taskkill.
const { spawn } = require('child_process');
const win = process.platform === 'win32';
function cargoTest(cwd, env, limitMs) {
  return new Promise((resolve) => {
    const p = spawn('cargo', ['test', '--release'], { cwd, env: env || process.env, shell: win, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = ''; let timedOut = false;
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    const kill = () => {
      if (win) { try { require('child_process').spawnSync('taskkill', ['/T', '/F', '/PID', String(p.pid)]); } catch (e) { /* gone */ } }
      else { try { p.kill('SIGKILL'); } catch (e) { /* gone */ } }
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, limitMs || 900000);
    p.once('error', (error) => { clearTimeout(timer); resolve({ status: null, error, stdout, stderr, timedOut }); });
    p.once('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr, timedOut }); });
  });
}
module.exports = { cargoTest };
