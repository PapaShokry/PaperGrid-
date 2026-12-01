'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { skip, withUi } = require('./helpers/ui-case');

test('Rust UI: folder tree lists nested and Arabic folders and filters the grid', { skip }, async () => {
  const files = { 'root.txt': 'r', 'a/one.txt': '1', 'a/b/two.txt': '2', '\u062a\u0642\u0627\u0631\u064a\u0631/ar.txt': '3' };
  await withUi({ files }, async (ui, page) => {
    await page.waitFor("!!document.querySelector('#rootsList [data-root]')");
    await page.eval("document.querySelector('#rootsList [data-root]').click()");
    await page.waitFor("document.querySelectorAll('#folderTree [data-folder]').length >= 3");
    await page.eval("document.querySelector('#folderTree [data-toggle=\"a\"]').click()");
    await page.waitFor("!!document.querySelector('#folderTree [data-folder=\"a/b\"]')");
    await page.eval("document.querySelector('#folderTree [data-folder=\"a\"]').click()");
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr').length === 2");
    await page.eval("document.querySelector('#folderTree [data-folder=\"a/b\"]').click()");
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr').length === 1");
    await page.eval("document.querySelector('#folderTree [data-folder=\"\u062a\u0642\u0627\u0631\u064a\u0631\"]').click()");
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr').length === 1 && document.querySelector('#tablewrap tbody').innerText.includes('ar.txt')");
    await page.eval("document.querySelector('#folderTree [data-folder=\"\"]').click()");
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr').length === 4");
    assert.deepStrictEqual(page.errors, []);
  });
});
