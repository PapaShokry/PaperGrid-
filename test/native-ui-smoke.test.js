'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { skip, withUi } = require('./helpers/ui-case');

test('Rust UI: every sidebar screen and the settings dialog open without script errors', { skip }, async () => {
  await withUi({ files: { 'a.txt': 'one' } }, async (ui, page) => {
    await page.waitFor("document.querySelectorAll('#sidebar [data-v15]').length > 0");
    const sel = '#sidebar [data-nav], #sidebar [data-v12], #sidebar [data-v15]';
    const n = await page.eval("document.querySelectorAll('" + sel + "').length");
    assert.ok(n >= 3, 'sidebar has entries');
    for (let i = 0; i < n; i++) {
      await page.eval("document.querySelectorAll('" + sel + "')[" + i + "].click()");
      await page.sleep(250);
    }
    await page.eval("document.getElementById('settingsBtn').click()");
    await page.waitFor("!!document.querySelector('.modal, [role=dialog], .modal-backdrop')");
    await page.eval("(() => { const sel = document.getElementById('vlmPreset'); sel.value = 'gemini'; sel.dispatchEvent(new Event('change')); })()");
    assert.match(await page.eval("document.getElementById('setVlmModel').value"), /gemini/);
    await page.eval("document.getElementById('libCheck').click()");
    await page.waitFor("!/Checking|Counting/.test(document.getElementById('libBox').textContent)");
    assert.deepStrictEqual(page.errors, []);
  });
});
