'use strict';
// Kill a child and wait until it has exited, so Windows releases its file locks before cleanup.
async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise((r) => child.once('exit', r));
  try { child.kill('SIGKILL'); } catch (e) { /* already gone */ }
  await Promise.race([ended, new Promise((r) => setTimeout(r, 5000))]);
}
module.exports = { stopChild };
