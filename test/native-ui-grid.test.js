'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { skip, withUi } = require('./helpers/ui-case');

test('Rust UI: grid draws a first page, adds rows on scroll, rows open the drawer, embedding preset fills', { skip }, async () => {
  const files = {}; for (let i = 0; i < 300; i++) files['file-' + String(i).padStart(3, '0') + '.txt'] = 'content ' + i;
  await withUi({ files }, async (ui, page) => {
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length > 0", 30000);
    assert.strictEqual(await page.eval("document.querySelectorAll('#tablewrap tbody tr[data-id]').length"), 80);
    await page.eval("(() => { const w = document.getElementById('tablewrap'); w.scrollTop = w.scrollHeight; })()");
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length >= 160");
    await page.eval("document.querySelector('#tablewrap tbody tr[data-id] td[data-field=name]').click()");
    await page.waitFor("!!document.querySelector('.drawer.open, #drawer.open, .drawer')");
    await page.eval("document.getElementById('settingsBtn').click()");
    await page.waitFor("!!document.getElementById('embPreset')");
    await page.eval("(() => { const sel = document.getElementById('embPreset'); sel.value = 'ollama-gemma'; sel.dispatchEvent(new Event('change')); })()");
    assert.match(await page.eval("document.getElementById('setEmbModel').value"), /embeddinggemma/);
    assert.deepStrictEqual(page.errors, []);
  });
});
