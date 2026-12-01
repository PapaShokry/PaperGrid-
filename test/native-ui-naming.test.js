'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { skip, withUi, poll } = require('./helpers/ui-case');

test('Rust UI: rename modal previews, confirms, renames on disk and undoes', { skip }, async () => {
  await withUi({ files: { 'Alpha Report.txt': 'alpha', 'beta.txt': 'beta' }, size: { width: 1280, height: 900 } }, async (ui, page) => {
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length === 2", 15000);
    const root = ui.docs || ui.root;
    const ids = await page.eval("JSON.stringify(Array.from(document.querySelectorAll('#tablewrap tbody tr[data-id]')).map((r) => r.dataset.id))");
    await page.eval("window.confirm = () => true; window.prompt = () => 'My rule'; window.v12Rename(" + ids + "); 1");
    await page.waitFor("!!document.getElementById('rnT')", 5000);
    // Token chip inserts, then preview shows the new names with nothing renamed yet.
    await page.eval("(() => { document.getElementById('rnT').value = ''; document.querySelector('[data-tok=\"original\"]').click(); document.getElementById('rnCase').value = 'upper'; document.getElementById('rnPrev').click(); })()");
    await page.waitFor("document.getElementById('rnOut').textContent.includes('BETA.txt') || document.getElementById('rnOut').textContent.includes('BETA')", 10000);
    assert.ok(fs.existsSync(path.join(root, 'beta.txt')), 'preview left the file alone');
    assert.equal(await page.eval("document.getElementById('rnGo').disabled"), false);
    // Save as a named rule.
    await page.eval("document.getElementById('rnSave').click()");
    assert.ok(await poll(async () => (await ui.api('api/naming/schemes')).json.schemes.length === 1, 8000), 'rule saved');
    // Apply, then undo.
    await page.eval("document.getElementById('rnGo').click()");
    assert.ok(await poll(async () => fs.existsSync(path.join(root, 'BETA.txt')) || fs.readdirSync(root).includes('BETA.txt'), 10000), 'renamed on disk: ' + fs.readdirSync(root));
    assert.equal(fs.existsSync(path.join(root, 'beta.txt')) && !fs.readdirSync(root).includes('BETA.txt'), false);
    await page.waitFor("Array.from(document.querySelectorAll('#rnOut button')).some((b) => /Undo/.test(b.textContent))", 5000);
    await page.screenshot(path.join(require('os').tmpdir(), 'naming-modal.png'));
    await page.eval("Array.from(document.querySelectorAll('#rnOut button')).find((b) => /Undo/.test(b.textContent)).click()");
    assert.ok(await poll(async () => fs.readdirSync(root).includes('beta.txt'), 10000), 'undone: ' + fs.readdirSync(root));
  });
});
