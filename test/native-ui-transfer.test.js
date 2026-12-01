'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { skip, withUi, poll } = require('./helpers/ui-case');

const F = '\u0641\u0648\u0627\u062a\u064a\u0631'; // فواتير
const M = '\u0645\u0644\u0641\u0627\u062a';       // ملفات

test('Rust UI: tree, cut/paste with confirm, undo, drag-drop with clash handling, keyboard', { skip }, async () => {
  const files = { 'a.txt': 'alpha', 'b.txt': 'bravo', 'c.txt': 'charlie', [F + '/x.txt']: 'x', [M + '/b.txt']: 'existing b', [F + '/deep/y.txt']: 'y' };
  await withUi({ files, size: { width: 1440, height: 900 } }, async (ui, page) => {
    const exists = (rel) => fs.existsSync(path.join(ui.docs, rel));
    const read = (rel) => fs.readFileSync(path.join(ui.docs, rel), 'utf8');
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length === 6", 15000);
    await page.waitFor("!!document.querySelector('#rootsList [data-root]')", 25000);
    await page.eval("document.querySelector('#rootsList [data-root]').click()");
    await page.waitFor("document.querySelectorAll('#folderTree [data-folder]').length >= 3", 25000);

    // Tree: counts, caret toggle, remembered open state
    assert.equal(await page.eval("document.querySelector('#folderTree [data-folder=\"" + F + "\"] .num').textContent"), '2');
    await page.eval("document.querySelector('#folderTree [data-toggle=\"" + F + "\"]').click()");
    await page.waitFor("!!document.querySelector('#folderTree [data-folder=\"" + F + "/deep\"]')", 25000);
    assert.ok(await page.eval("localStorage.getItem(folderOpenKey()).includes('" + F + "')"), 'open folders are remembered');
    // Arrow keys walk the tree
    await page.eval("document.querySelector('#folderTree [data-folder=\"\"]').focus()");
    await page.eval("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))");
    assert.ok(await page.eval("document.activeElement.dataset.folder !== ''"), 'ArrowDown moves to the next folder');

    // Several files share a name (b.txt also lives in the clash folder), so pick the one at the top of the watched folder.
    const rowOf = (name) => "Array.from(document.querySelectorAll('#tablewrap tbody tr[data-id]')).find((r) => r.querySelector('.doc-name .name').textContent === '" + name + "' && !/[\\\\/]/.test(String((state.docs.find((d) => d.id === r.dataset.id) || {}).relPath || '').replace(/^[\\\\/]+/, '').replace(name, '')))";
    const select = async (name) => { await page.eval(rowOf(name) + ".querySelector('.row-check').click()"); };
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length === 6", 25000);

    // Cut a.txt, open the folder, paste, confirm
    await select('a.txt');
    await page.waitFor("!!document.querySelector('[data-bulk=\"cut\"]')", 25000);
    await page.eval("document.querySelector('[data-bulk=\"cut\"]').click()");
    assert.equal(await page.eval("state.clip.mode + ':' + state.clip.ids.length"), 'cut:1');
    await page.waitFor("document.querySelector('[data-paste]')", 25000);
    await page.eval("document.querySelector('#folderTree [data-folder=\"" + F + "\"]').click()");
    await page.waitFor("state.folderPath === '" + F + "'", 25000);
    await page.eval("document.querySelector('[data-paste]').click()");
    await page.waitFor("!!document.querySelector('#xferGo') && document.querySelectorAll('.xfer-row').length === 1", 25000);
    assert.ok(exists('a.txt'), 'nothing moves before the user confirms');
    assert.match(await page.eval("document.querySelector('.xfer-row').textContent"), /a\.txt/);
    await page.screenshot(path.join(os.tmpdir(), 'transfer-confirm.png'));
    await page.eval("document.querySelector('#xferGo').click()");
    assert.ok(await poll(async () => exists(F + '/a.txt') && !exists('a.txt'), 10000), 'moved after confirm');
    await page.waitFor("state.clip === null", 25000);
    assert.equal(await page.eval("state.clip"), null, 'a cut is used up once pasted');

    // Undo from the toast
    await page.waitFor("!!document.querySelector('.toast-undo [data-undo]')", 25000);
    await page.eval("document.querySelector('.toast-undo [data-undo]').click()");
    assert.ok(await poll(async () => exists('a.txt') && !exists(F + '/a.txt'), 10000), 'undo puts it back');

    // Drag b.txt onto the folder that already has a b.txt: the clash is shown, nothing is overwritten
    await page.eval("document.querySelector('#folderTree [data-folder=\"\"]').click()");
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length === 6", 25000);
    await page.eval("(() => { const tr = " + rowOf('b.txt') + "; const dt = new DataTransfer();" +
      "tr.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));" +
      "const f = document.querySelector('#folderTree [data-folder=\"" + M + "\"]');" +
      "f.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));" +
      "f.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })); })()");
    await page.waitFor("!!document.querySelector('#xferGo') && document.querySelectorAll('.xfer-row.st-exists').length === 1", 25000);
    assert.equal(await page.eval("document.querySelector('#xferGo').disabled"), true, 'a clash with the skip policy leaves nothing to do');
    await page.eval("document.querySelector('input[name=xferPolicy][value=keepBoth]').click()");
    await page.waitFor("document.querySelector('#xferGo') && !document.querySelector('#xferGo').disabled && /\\(2\\)/.test(document.querySelector('.xfer-row').textContent)");
    await page.screenshot(path.join(os.tmpdir(), 'transfer-clash.png'));
    await page.eval("document.querySelector('[data-close]').click()");
    await page.sleep(300);
    assert.ok(exists('b.txt') && read(M + '/b.txt') === 'existing b' && !exists(M + '/b (2).txt'), 'cancel changes nothing');

    // Ctrl+C then Ctrl+V into a folder copies and keeps the original
    await select('c.txt');
    await page.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true }))");
    assert.equal(await page.eval("state.clip && state.clip.mode"), 'copy');
    await page.eval("state.folderPath = '" + M + "'; document.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true }))");
    await page.waitFor("!!document.querySelector('#xferGo') && !document.querySelector('#xferGo').disabled", 25000);
    await page.eval("document.querySelector('#xferGo').click()");
    assert.ok(await poll(async () => exists(M + '/c.txt') && exists('c.txt'), 10000), 'copy keeps the original');
    assert.deepStrictEqual(page.errors, []);
  });
});
