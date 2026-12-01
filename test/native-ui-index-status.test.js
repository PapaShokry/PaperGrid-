'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { skip, withUi, poll } = require('./helpers/ui-case');

test('Rust UI: index status line and the needs-OCR filter; the app works with OCR and AI off', { skip }, async () => {
  // A tiny PNG has no text, so it needs OCR; the text files are fully usable at once.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64').toString('latin1');
  const files = { 'a.txt': 'alpha text', 'b.txt': 'bravo text', 'scan.png': png };
  await withUi({ files, size: { width: 1440, height: 900 } }, async (ui, page) => {
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length === 3", 15000);
    let last; assert.ok(await poll(async () => { const s = (await ui.api('api/indexing/status')).json; last = s; return s && s.text && s.text.pending === 0 && s.ocr.pending === 1; }, 20000), 'status shows one file needing OCR: ' + JSON.stringify(last));
    await page.eval('refreshIndexStatus()');
    await page.waitFor("/Indexed 3 \\/ 3/.test(document.getElementById('statusRight').textContent)");
    assert.match(await page.eval("document.getElementById('statusRight').textContent"), /1 need OCR/);
    await page.waitFor("!!document.querySelector('#needsNav [data-need=\"ocr\"]')", 25000);
    await page.eval("document.querySelector('#needsNav [data-need=\"ocr\"]').click()");
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length === 1", 25000);
    assert.equal(await page.eval("document.querySelector('#tablewrap tbody tr[data-id] .doc-name .name').textContent"), 'scan.png');
    assert.ok(await page.eval("!!document.querySelector('[data-needclear]')"));
    await page.screenshot(require('path').join(require('os').tmpdir(), 'needs-ocr.png'));
    await page.eval("document.querySelector('[data-needclear]').click()");
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length === 3", 25000);
    // Search works without any model.
    assert.equal((await ui.api('api/docs?q=bravo')).json.total, 1);
    assert.deepStrictEqual(page.errors, []);
  });
});
