'use strict';
/**
 * Minimal headless Chrome driver over the DevTools protocol (no dependencies).
 * Used by the UI smoke test and for taking screenshots. Needs Node 22 (global WebSocket).
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser'
];

/** Returns the path of an installed Chrome/Edge, or null. */
function findChrome() {
  return CANDIDATES.find((p) => p && fs.existsSync(p)) || null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForDebugger(port) {
  for (let i = 0; i < 300; i++) {
    try {
      const list = await (await fetch('http://127.0.0.1:' + port + '/json')).json();
      const page = list.find((t) => t.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch (e) { /* not ready */ }
    await sleep(100);
  }
  throw new Error('Chrome did not start');
}

/** Opens `url` in a headless Chrome window. Returns { eval, screenshot, errors, close }. */
async function openPage(url, size) {
  const port = 9300 + Math.floor(Math.random() * 500);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-chrome-'));
  const w = (size && size.width) || 1440;
  const h = (size && size.height) || 900;
  const proc = spawn(findChrome(), ['--headless=new', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + port,
    '--user-data-dir=' + profile, '--window-size=' + w + ',' + h, 'about:blank'], { stdio: 'ignore' });
  const ws = new WebSocket(await waitForDebugger(port));
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const errors = [];
  const pending = new Map();
  let nextId = 1;
  ws.onmessage = (msg) => {
    const data = JSON.parse(msg.data);
    if (data.id && pending.has(data.id)) { pending.get(data.id)(data); pending.delete(data.id); return; }
    if (data.method === 'Runtime.exceptionThrown') errors.push(data.params.exceptionDetails.exception ? data.params.exceptionDetails.exception.description : data.params.exceptionDetails.text);
  };
  const send = (method, params) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params: params || {} }));
  });
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url });

  async function evaluate(expression) {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception.description);
    return r.result.result.value;
  }
  async function screenshot(file) {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(file, Buffer.from(r.result.data, 'base64'));
  }
  async function waitFor(expression, ms) {
    const until = Date.now() + (ms || 8000);
    while (Date.now() < until) {
      if (await evaluate(expression).catch(() => false)) return true;
      await sleep(100);
    }
    throw new Error('Timed out waiting for: ' + expression);
  }
  async function close() {
    try { ws.close(); } catch (e) { /* ignore */ }
    proc.kill();
    await sleep(200);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
  return { eval: evaluate, screenshot, waitFor, errors, close, sleep };
}

module.exports = { findChrome, openPage };
