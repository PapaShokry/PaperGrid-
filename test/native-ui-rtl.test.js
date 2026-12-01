'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { skip, withUi, poll } = require('./helpers/ui-case');

const AR = '\u0641\u0627\u062a\u0648\u0631\u0629 \u0627\u0644\u0646\u0648\u0631';

test('Rust UI Arabic: names and correspondents round-trip and render right-to-left where text is Arabic', { skip }, async () => {
  await withUi({ files: { [AR + '.txt']: 'x', 'plain.txt': 'y' } }, async (ui, page) => {
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length === 2", 15000);
    await page.eval("Array.from(document.querySelectorAll('#tablewrap tbody tr[data-id]')).find((r) => r.innerText.includes('" + AR + "')).querySelector('td[data-field=name]').click()");
    await page.waitFor("!!document.querySelector('.field-input[data-field=correspondent]')");
    const note = '\u0634\u0631\u0643\u0629 \u0627\u0644\u0646\u0648\u0631';
    await page.eval("(() => { const i = document.querySelector('.field-input[data-field=correspondent]'); i.value = '" + note + "'; i.dispatchEvent(new Event('change', { bubbles: true })); })()");
    const saved = await poll(async () => { const d = (await ui.api('api/docs')).json.docs.find((x) => x.name === AR + '.txt'); return d && d.correspondent === note; });
    assert.ok(saved, 'Arabic correspondent saved');
    // the drawer reload shows it back
    await page.eval('location.reload()');
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length === 2", 15000);
    const shown = await page.eval("Array.from(document.querySelectorAll('#tablewrap tbody td[data-field=name]')).map((t) => t.innerText.trim())");
    assert.ok(shown.some((n) => n.includes(AR)), 'name intact after reload: ' + shown);
    // text-bearing boxes use dir=auto so Arabic flows right to left
    await page.eval("document.getElementById('askBtn').click()");
    await page.waitFor("!!document.getElementById('askInput')");
    assert.equal(await page.eval("document.getElementById('askInput').getAttribute('dir')"), 'auto');
    await page.eval("(() => { const i = document.getElementById('askInput'); i.value = '\u0643\u0645 \u0627\u0644\u0642\u064a\u0645\u0629'; })()");
    assert.deepStrictEqual(page.errors, []);
  });
});

// Known app gap: the drawer's Notes box patches custom.notes because "notes" is missing from BUILTIN_IDS in public/js/core.js,
// so the real notes field never changes.
test('Rust UI: Notes typed in the drawer are saved as the document notes', { skip, todo: 'drawer sends {custom:{notes}} instead of {notes}' }, async () => {
  await withUi({ files: { 'plain.txt': 'y' } }, async (ui, page) => {
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length === 1", 15000);
    await page.eval("document.querySelector('#tablewrap tbody td[data-field=name]').click()");
    await page.waitFor("!!document.querySelector('.field-input[data-field=notes]')");
    await page.eval("(() => { const i = document.querySelector('.field-input[data-field=notes]'); i.value = '\u0645\u0644\u0627\u062d\u0638\u0629'; i.dispatchEvent(new Event('change', { bubbles: true })); })()");
    const ok = await poll(async () => (await ui.api('api/docs')).json.docs[0].notes === '\u0645\u0644\u0627\u062d\u0638\u0629', 5000);
    assert.ok(ok, 'notes saved');
  });
});
