'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { skip, withUi, poll } = require('./helpers/ui-case');

test('Rust UI: add tag, bulk tag and bulk correspondent work without window.prompt', { skip }, async () => {
  await withUi({ files: { 'a.txt': 'one', 'b.txt': 'two' } }, async (ui, page) => {
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr').length >= 2");
    await page.eval("window.prompt = () => { throw new Error('prompt() is not supported.'); }");
    const cols = await page.eval("Array.from(document.querySelectorAll('#tablewrap thead th[data-field]')).map((t) => t.dataset.field)");
    assert.ok(cols.includes('tags') && cols.includes('correspondent'), 'columns: ' + cols);
    await page.eval("document.querySelector('#addTagBtn').click()");
    await page.waitFor("!!document.querySelector('#askTextInput')");
    await page.eval("(() => { const i = document.querySelector('#askTextInput'); i.value = 'urgent'; document.querySelector('#askTextOk').click(); })()");
    await page.waitFor("document.querySelector('#tagsList').innerText.includes('urgent')");
    await page.eval("document.querySelector('#checkAll').click()");
    await page.waitFor("!!document.querySelector('[data-bulk=\"tag\"]')");
    for (const [kind, value] of [['tag', 'alpha'], ['correspondent', 'Bob']]) {
      await page.eval("(() => { if (!document.querySelector('[data-bulk=\"" + kind + "\"]')) { const c = document.querySelector('#checkAll'); if (c && !c.checked) c.click(); } })()");
      await page.waitFor("!!document.querySelector('[data-bulk=\"" + kind + "\"]')");
      await page.eval("document.querySelector('[data-bulk=\"" + kind + "\"]').click()");
      await page.waitFor("!!document.querySelector('#askTextInput')");
      await page.eval("(() => { const i = document.querySelector('#askTextInput'); i.value = '" + value + "'; document.querySelector('#askTextOk').click(); })()");
      await page.waitFor("!document.querySelector('#askTextInput')");
      await page.sleep(600);
    }
    const done = await poll(async () => (await ui.api('api/docs')).json.docs.every((d) => (d.tags || []).includes('alpha') && d.correspondent === 'Bob'));
    assert.ok(done, 'bulk tag and correspondent applied by the service');
    assert.deepStrictEqual(page.errors.filter((e) => /prompt/.test(e)), []);
  });
});
