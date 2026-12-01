'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { skip, withUi, poll } = require('./helpers/ui-case');

test('Rust UI: Settings has pages, lists Ollama models, saves a pick per task, and shows live requests', { skip }, async () => {
  const fake = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/version') return res.end('{"version":"0.9.9"}');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'qwen2.5:3b', size: 1 }, { name: 'mistral-abliterated:7b', size: 2 }] }));
    if (req.url === '/api/ps') return res.end('{"models":[]}');
    if (req.url === '/v1/chat/completions') { req.resume(); return res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] })); }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const fport = fake.address().port;
  try {
    await withUi({}, async (ui, page) => {
      const set = await ui.api('api/ollama/host', { method: 'POST', body: { host: 'http://127.0.0.1:' + fport } });
      assert.equal(set.status, 200, set.text);
      await page.waitFor("document.querySelectorAll('#sidebar [data-v15]').length > 0");
      await page.waitFor('!!(state.boot && state.boot.settings)');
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
      const st = await poll(async () => { const s = (await ui.api('api/settings')).json.settings; return s.ai.model === 'mistral-abliterated:7b' && s; });
      assert.ok(st, 'pick saved by the service');
      assert.strictEqual(st.ai.baseUrl, 'http://127.0.0.1:' + fport + '/v1');
      assert.strictEqual(st.ai.enabled, true);
      await ui.api('api/settings/test-ai', { method: 'POST' });
      await page.waitFor("!!document.querySelector('#reqLive .req-table') && document.querySelector('#reqLive').innerText.includes('mistral-abliterated')", 15000);
      assert.deepStrictEqual(page.errors, []);
    });
  } finally { fake.close(); }
});
