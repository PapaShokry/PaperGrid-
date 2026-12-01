'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const { skip, withUi, poll } = require('./helpers/ui-case');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function openRow(page, name) {
  await page.eval("(() => { const d = state.docs.find((x) => x.name === " + JSON.stringify(name) + "); const tr = document.querySelector('#tablewrap tbody tr[data-id=\"' + d.id + '\"]'); tr.querySelector('td[data-field=name]').click(); })()");
  await page.waitFor("!!document.querySelector('#drawer .dtab[data-tab=fields]') && state.openDoc && state.openDoc.name === " + JSON.stringify(name), 10000);
}

test('Rust UI: files that need OCR or AI show a prompt, and the app works with both off', { skip }, async () => {
  const files = { 'scan.png': PNG, 'notes.txt': 'Quarterly budget review for the Cairo office, plain text.' };
  await withUi({ files, size: { width: 1440, height: 900 } }, async (ui, page) => {
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length === 2", 15000);
    assert.ok(await poll(async () => (await ui.api('api/indexing/status')).json.text.pending === 0), 'text indexing settles with no models');
    await openRow(page, 'scan.png');
    await page.waitFor("!!document.querySelector('#needsBox .needs-prompt[data-kind=ocr]')", 10000);
    assert.match(await page.eval("document.querySelector('#needsBox').textContent"), /This file needs OCR to read its text\. Run OCR\?/);
    assert.equal(await page.eval("document.querySelectorAll('#needsBox [data-run]').length"), 0, 'no Run button while the vision model is off');
    assert.equal(await page.eval("document.querySelectorAll('#needsBox [data-settings]').length"), 1);
    await page.screenshot(path.join(os.tmpdir(), 'needs-ocr.png'));
    await page.eval("document.querySelector('#needsBox [data-settings]').click()");
    await page.waitFor("!!document.getElementById('setIdxOcr') && document.getElementById('setIdxOcr').value === 'ask'", 10000);
    assert.equal(await page.eval("document.getElementById('setIdxAi').value"), 'ask');
    await page.eval("document.querySelector('[data-close]').click()");
    await openRow(page, 'notes.txt');
    await page.waitFor("!!document.querySelector('#needsBox .needs-prompt[data-kind=summary]')", 10000);
    assert.match(await page.eval("document.querySelector('#needsBox').textContent"), /AI is needed to summarize this file\. Run AI\?/);
    assert.equal(await page.eval("document.querySelectorAll('#needsBox .needs-prompt[data-kind=ocr]').length"), 0);
  });
});
