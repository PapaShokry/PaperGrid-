'use strict';
// Kill a child and wait until it has exited and its stdio has closed, so Windows releases its file locks before cleanup.
async function stopChild(child) {
  if (!child) return;
  if (child.exitCode === null && child.signalCode === null) {
    const ended = new Promise((r) => child.once('close', r));
    try { child.kill('SIGKILL'); } catch (e) { /* already gone */ }
    await Promise.race([ended, new Promise((r) => setTimeout(r, 5000))]);
  }
  // Windows can keep a killed process's file handles for a moment after exit (antivirus, handle teardown).
  if (process.platform === 'win32') await new Promise((r) => setTimeout(r, 300));
}
module.exports = { stopChild };
