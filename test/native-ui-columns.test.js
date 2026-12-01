'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { skip, withUi, poll } = require('./helpers/ui-case');

test('Rust UI: columns can be resized and reordered, and both are saved by the service', { skip }, async () => {
  const files = {}; for (let i = 0; i < 5; i++) files['f' + i + '.txt'] = 'content ' + i;
  await withUi({ files }, async (ui, page) => {
    await page.waitFor("document.querySelectorAll('#tablewrap thead th[data-field]').length >= 3");
    const cols = await page.eval("Array.from(document.querySelectorAll('#tablewrap thead th[data-field]')).map((t) => t.dataset.field)");
    const first = cols[0]; const last = cols[cols.length - 1];
    const before = await page.eval("document.querySelector('#tablewrap thead th[data-field]').getBoundingClientRect().width");
    await page.eval(`(() => {
      const h = document.querySelector('#tablewrap thead .col-resize');
      const r = h.getBoundingClientRect();
      const x = r.left + 3, y = r.top + 5;
      h.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: x, clientY: y, pointerId: 1 }));
      h.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: x + 80, clientY: y, pointerId: 1 }));
      h.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: x + 80, clientY: y, pointerId: 1 }));
    })()`);
    const after = await page.eval("document.querySelector('#tablewrap thead th[data-field]').getBoundingClientRect().width");
    assert.ok(after >= before + 70, 'column got wider: ' + before + ' -> ' + after);
    const saved = await poll(async () => { const f = (await ui.api('api/bootstrap')).json.fields.find((x) => x.id === first); return f.width >= Math.round(before) + 70 && f; });
    assert.ok(saved, 'width saved by the service');
    await page.eval(`(() => {
      const ths = Array.from(document.querySelectorAll('#tablewrap thead th[data-field]'));
      const src = ths[0], dst = ths[ths.length - 1];
      const dt = new DataTransfer();
      src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
      const r = dst.getBoundingClientRect();
      dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.right - 2 }));
      dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.right - 2 }));
    })()`);
    const cols2 = await page.eval("Array.from(document.querySelectorAll('#tablewrap thead th[data-field]')).map((t) => t.dataset.field)");
    assert.strictEqual(cols2[cols2.length - 1], first);
    assert.strictEqual(cols2[0], cols[1]);
    const ok = await poll(async () => { const o = (await ui.api('api/bootstrap')).json.fields.slice().sort((a, b) => a.order - b.order).map((f) => f.id); return o.indexOf(first) > o.indexOf(last); });
    assert.ok(ok, 'order saved by the service');
    // A reload shows the saved layout.
    await page.eval('location.reload()');
    await page.waitFor("document.querySelectorAll('#tablewrap thead th[data-field]').length >= 3");
    const cols3 = await page.eval("Array.from(document.querySelectorAll('#tablewrap thead th[data-field]')).map((t) => t.dataset.field)");
    assert.deepStrictEqual(cols3, cols2, 'layout survives a reload');
    assert.deepStrictEqual(page.errors, []);
  });
});
