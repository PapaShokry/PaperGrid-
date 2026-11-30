'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { startServer } = require('../src/main');
const { findChrome, openPage } = require('./helpers/chrome');

test('Settings has pages, lists Ollama models, saves a pick per task, and shows live requests', { skip: !findChrome() && 'Chrome not installed' }, async () => {
  const fake = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/version') return res.end('{"version":"0.9.9"}');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'qwen2.5:3b', size: 1 }, { name: 'mistral-abliterated:7b', size: 2 }] }));
    if (req.url === '/api/ps') return res.end('{"models":[]}');
    if (req.url === '/v1/chat/completions') return res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
    res.statusCode = 404; res.end('{}');
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const fport = fake.address().port;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pgs-'));
  const app = await startServer({ dataDir: path.join(base, 'data'), open: false, quiet: true, port: 39000 + Math.floor(Math.random() * 900) });
  await fetch(app.url + 'api/ollama/host', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ host: 'http://127.0.0.1:' + fport }) });
  const page = await openPage(app.url);
  try {
    await page.sleep(1500);
    await page.eval('openSettingsModal()');
    await page.waitFor("document.querySelectorAll('#ollamaPick-ai option').length >= 3");
    const tabs = await page.eval("Array.from(document.querySelectorAll('.set-tab')).map((t) => t.textContent).join(',')");
    assert.strictEqual(tabs, 'Models,OCR,Library,About');
    await page.eval("document.querySelector('.set-tab[data-page=ocr]').click()");
    assert.strictEqual(await page.eval("document.querySelector('.set-page[data-page=models]').hidden"), true);
    assert.strictEqual(await page.eval("document.querySelector('.set-page[data-page=ocr]').hidden"), false);
    await page.eval("document.querySelector('.set-tab[data-page=models]').click()");
    await page.eval("(() => { const s = document.querySelector('#ollamaPick-ai'); s.value = 'mistral-abliterated:7b'; document.querySelector('[data-use=ai]').click(); })()");
    await page.waitFor("document.querySelector('#ollamaCur-ai').textContent.includes('mistral-abliterated')");
    const st = (await (await fetch(app.url + 'api/bootstrap')).json()).settings;
    assert.strictEqual(st.ai.model, 'mistral-abliterated:7b');
    assert.strictEqual(st.ai.baseUrl, 'http://127.0.0.1:' + fport + '/v1');
    assert.strictEqual(st.ai.enabled, true);
    // a model request shows up in the live list
    await fetch(app.url + 'api/settings/test-ai', { method: 'POST' });
    await page.waitFor("!!document.querySelector('#reqLive .req-table') && document.querySelector('#reqLive').innerText.includes('mistral-abliterated')");
    assert.deepStrictEqual(page.errors, []);
  } finally {
    await page.close();
    app.watcher.stop(); app.server.close(); if (app.server.closeAllConnections) app.server.closeAllConnections();
    fake.close();
  }
});
