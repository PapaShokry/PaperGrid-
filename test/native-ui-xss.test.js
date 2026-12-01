'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { skip, withUi, poll } = require('./helpers/ui-case');

const SHORT = '<img src=x onerror="window.__xss=4">';
const EVIL = '<img src=x onerror="window.__xss=1"> and <script>window.__xss=2</script> <b id="evil-b">bold</b> [Acme] <svg onload="window.__xss=3">';

test('Rust UI: extracted text, metadata and search results with HTML render as text, never as elements', { skip }, async () => {
  await withUi({ files: { 'evil.txt': 'Acme report ' + EVIL + ' [[ ]] ] [ end' } }, async (ui, page) => {
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length === 1", 15000);
    const id = (await ui.api('api/docs')).json.docs[0].id;
    // Metadata with markup, set through the API the way another client would.
    const patched = await ui.api('api/docs/' + id, { method: 'PATCH', body: { correspondent: SHORT, docType: SHORT, tags: ['<i id="evil-i">t</i>'], summary: EVIL } });
    assert.equal(patched.status, 200, patched.text);
    // The service extracts in the background; the search must find the content.
    assert.ok(await poll(async () => (await ui.api('api/docs?q=Acme')).json.total === 1, 20000), 'content search finds the file');
    const hit = (await ui.api('api/docs?q=Acme')).json.docs[0];
    if (hit.snippet) assert.ok(typeof hit.snippet === 'string', 'snippet is a plain string, not markup');
    await page.eval('location.reload()');
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length === 1", 15000);
    await page.eval("(() => { const i = document.getElementById('searchInput'); i.value = 'Acme'; i.dispatchEvent(new Event('input', { bubbles: true })); })()");
    await page.waitFor("document.querySelectorAll('#tablewrap tbody tr[data-id]').length === 1 && !!state.q", 10000);
    await page.sleep(600);
    // Open the drawer and look at every pane that shows text.
    await page.eval("document.querySelector('#tablewrap tbody td[data-field=name]').click()");
    await page.waitFor("!!document.querySelector('.dtab[data-tab=text]')");
    await page.eval("document.querySelector('.dtab[data-tab=text]').click()");
    await page.waitFor("(document.getElementById('fullText') || {}).textContent.includes('Acme report')", 10000);
    assert.ok((await page.eval("document.getElementById('fullText').textContent")).includes('<img src=x onerror='), 'the markup is shown literally in the text pane');
    await page.eval("document.querySelector('.dtab[data-tab=fields]').click()");
    await page.sleep(300);
    await page.eval("document.querySelector('.dtab[data-tab=preview]').click()");
    await page.waitFor("(document.getElementById('textPreview') || {}).textContent.includes('Acme report')", 10000);
    await page.sleep(500);
    assert.equal(await page.eval('typeof window.__xss'), 'undefined', 'no injected handler ran');
    for (const sel of ['img[src="x"]', '#evil-b', '#evil-i', 'svg[onload]', '[onerror]', '[onload]']) {
      assert.equal(await page.eval("document.querySelectorAll('" + sel + "').length"), 0, 'no injected element: ' + sel);
    }
    assert.equal(await page.eval("Array.from(document.scripts).filter((s) => s.textContent.includes('__xss')).length"), 0, 'no injected script');
    // The same markup is visible as text in the grid cells that show it.
    assert.ok((await page.eval("document.getElementById('tablewrap').innerText")).includes('<'), 'grid shows markup characters as text');
    assert.deepStrictEqual(page.errors, []);
  });
});
