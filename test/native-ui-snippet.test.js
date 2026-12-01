'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { skip, withUi, poll } = require('./helpers/ui-case');

const AR_TEXT = '\u0647\u0630\u0627 \u062a\u0642\u0631\u064a\u0631 \u0627\u0644\u0645\u0628\u064a\u0639\u0627\u062a \u0627\u0644\u0633\u0646\u0648\u064a \u0644\u0634\u0631\u0643\u0629 \u0627\u0644\u0646\u0648\u0631 \u0648\u0641\u064a\u0647 \u0646\u0645\u0648 \u0643\u0628\u064a\u0631';
const EVIL = 'Acme note <img src=x onerror="window.__xss=1"> <script>window.__xss=2</script> <b id="evil-b">bold</b> end';
const LONG = 'Start of a very long paragraph about the Zebra project. '.repeat(1) + 'filler words '.repeat(40) + 'the Zebra appears again near the end of this long text.';

async function search(page, q, rows) {
  await page.eval("(() => { const i = document.getElementById('searchInput'); i.value = " + JSON.stringify(q) + "; i.dispatchEvent(new Event('input', { bubbles: true })); })()");
  await page.waitFor("state.q === " + JSON.stringify(q) + " && document.querySelectorAll('#tablewrap tbody tr[data-id]').length === " + rows, 15000);
  await page.waitFor("document.querySelectorAll('#tablewrap .doc-name .doc-snippet').length === " + rows, 10000);
}

test('Rust UI: content-match snippets show under the name with the hit marked, in English and Arabic, escaped', { skip }, async () => {
  const files = { 'report.txt': 'The quarterly Acme report shows steady growth in all regions.', 'arabic.txt': AR_TEXT, 'evil.txt': EVIL, 'long.txt': LONG };
  await withUi({ files, size: { width: 1440, height: 900 } }, async (ui, page) => {
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length === 4", 15000);
    assert.ok(await poll(async () => (await ui.api('api/docs?q=Acme')).json.total === 2 && (await ui.api('api/docs?q=Zebra')).json.total === 1 && (await ui.api('api/docs?q=' + encodeURIComponent('\u0644\u0634\u0631\u0643\u0629'))).json.total === 1, 30000), 'extraction finished');
    assert.equal(await page.eval("document.querySelectorAll('.doc-snippet').length"), 0, 'no snippet without a search');

    // English hit
    await search(page, 'Acme', 2);
    const marks = await page.eval("Array.from(document.querySelectorAll('#tablewrap .doc-name .doc-snippet mark')).map((m) => m.textContent.toLowerCase())");
    assert.ok(marks.length >= 2 && marks.every((m) => m === 'acme'), 'each snippet marks the hit: ' + marks);
    assert.ok(await page.eval("Array.from(document.querySelectorAll('.doc-snippet')).some((s) => s.textContent.includes('quarterly'))"), 'snippet shows context');

    // HTML-laden text: literal markup, no elements
    assert.equal(await page.eval("document.querySelectorAll('.doc-snippet img, .doc-snippet script, .doc-snippet b, .doc-snippet svg, .doc-snippet [onerror]').length"), 0, 'no element injected under .doc-snippet');
    assert.equal(await page.eval("document.querySelectorAll('#evil-b').length"), 0);
    assert.ok(await page.eval("Array.from(document.querySelectorAll('.doc-snippet')).some((s) => s.textContent.includes('<img'))"), 'literal <img shows as text');
    assert.equal(await page.eval('typeof window.__xss'), 'undefined');
    assert.ok(await page.eval("Array.from(document.querySelectorAll('.doc-snippet')).every((s) => !!s.querySelector('mark'))"));
    await page.screenshot(require('path').join(require('os').tmpdir(), 'snippets-before-toggle.png'));

    // Arabic hit with dir=auto
    await search(page, '\u0644\u0634\u0631\u0643\u0629', 1);
    assert.equal(await page.eval("document.querySelector('.doc-snippet').getAttribute('dir')"), 'auto');
    assert.match(await page.eval("document.querySelector('.doc-snippet mark').textContent"), /^\u0644\u0634\u0631\u0643[\u0629\u0647]$/, 'the hit is marked');
    assert.ok(await page.eval("/[\\u0600-\\u06ff]/.test(document.querySelector('.doc-snippet').textContent)"));
    assert.equal(await page.eval("getComputedStyle(document.querySelector('.doc-snippet')).unicodeBidi"), 'plaintext');
    await page.screenshot(require('path').join(require('os').tmpdir(), 'snippets-ar.png'));

    // Long text stays on one line with an ellipsis
    await search(page, 'Zebra', 1);
    const geo = await page.eval("(() => { const s = document.querySelector('.doc-snippet'); const c = getComputedStyle(s); const cell = s.closest('td'); return { ws: c.whiteSpace, ov: c.overflow, te: c.textOverflow, h: s.getBoundingClientRect().height, lh: parseFloat(c.lineHeight), w: s.getBoundingClientRect().width, cw: cell.getBoundingClientRect().width, sw: s.scrollWidth }; })()");
    assert.equal(geo.ws, 'nowrap'); assert.equal(geo.te, 'ellipsis'); assert.equal(geo.ov, 'hidden');
    assert.ok(geo.h <= geo.lh + 1, 'one line: ' + JSON.stringify(geo));
    assert.ok(geo.w <= geo.cw + 1, 'does not overflow its cell: ' + JSON.stringify(geo));

    // Toggle the theme and clear the search removes snippets
    await page.eval("document.getElementById('themeBtn').click()");
    await page.sleep(500);
    await search(page, 'Acme', 2);
    await page.screenshot(require('path').join(require('os').tmpdir(), 'snippets-after-toggle.png'));
    await page.eval("document.getElementById('searchClear').click()");
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length === 4 && document.querySelectorAll('.doc-snippet').length === 0", 10000);
    assert.deepStrictEqual(page.errors, []);
  });
});

// Known gap: snippets come from the normalized search index, so the line shows lowercased English and folded Arabic
// (the taa marbuta turns into ha) instead of the document's own spelling. todo: reports without failing CI.
test('Rust UI: snippets show the document text as written, not the normalized index text', { skip, todo: 'snippet is built from normalized text (lowercase, Arabic folding)' }, async () => {
  const files = { 'report.txt': 'The quarterly Acme report shows steady growth.', 'arabic.txt': AR_TEXT };
  await withUi({ files }, async (ui, page) => {
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length === 2", 15000);
    assert.ok(await poll(async () => (await ui.api('api/docs?q=Acme')).json.total === 1, 20000));
    await search(page, 'Acme', 1);
    assert.ok((await page.eval("document.querySelector('.doc-snippet').textContent")).includes('The quarterly Acme'), 'original case kept');
    await search(page, '\u0644\u0634\u0631\u0643\u0629', 1);
    assert.ok((await page.eval("document.querySelector('.doc-snippet').textContent")).includes('\u0644\u0634\u0631\u0643\u0629'), 'original Arabic spelling kept');
  });
});
