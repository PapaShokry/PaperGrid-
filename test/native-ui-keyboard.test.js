'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { skip, withUi } = require('./helpers/ui-case');

test('Rust UI: "/" and Ctrl+F focus the search box and select an Arabic query', { skip }, async () => {
  await withUi({}, async (ui, page) => {
    await page.waitFor("document.querySelectorAll('#sidebar [data-v15]').length > 0");
    await page.eval("document.getElementById('searchInput').blur()");
    await page.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }))");
    assert.equal(await page.eval('document.activeElement.id'), 'searchInput');
    await page.eval("document.getElementById('searchInput').value = '\u062a\u0642\u0631\u064a\u0631'; document.getElementById('searchInput').blur()");
    await page.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }))");
    assert.equal(await page.eval('document.activeElement.id'), 'searchInput');
    assert.equal(await page.eval("document.getElementById('searchInput').selectionStart"), 0);
    assert.equal(await page.eval("document.getElementById('searchInput').selectionEnd"), 5);
    await page.eval("document.getElementById('searchInput').blur()");
    await page.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', metaKey: true, bubbles: true }))");
    assert.equal(await page.eval('document.activeElement.id'), 'searchInput');
    assert.deepStrictEqual(page.errors, []);
  });
});
