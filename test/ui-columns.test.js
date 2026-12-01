'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { startServer } = require('../src/main');
const { findChrome, openPage } = require('./helpers/chrome');

test('columns can be resized and reordered, and both are saved', { skip: !findChrome() && 'Chrome not installed' }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pgc-'));
  const docs = path.join(base, 'docs');
  fs.mkdirSync(docs);
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(docs, 'f' + i + '.txt'), 'content ' + i);
  const app = await startServer({ dataDir: path.join(base, 'data'), open: false, quiet: true, port: 35000 + Math.floor(Math.random() * 2000) });
  await fetch(app.url + 'api/roots', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: docs }) });
  await app.indexer.scan(null, {});
  const page = await openPage(app.url);
  try {
    await page.waitFor("document.querySelectorAll('#tablewrap thead th[data-field]').length >= 3");
    const cols = await page.eval("Array.from(document.querySelectorAll('#tablewrap thead th[data-field]')).map((t) => t.dataset.field)");
    const first = cols[0];
    const last = cols[cols.length - 1];
    // resize the first column by 80px with real pointer events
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
    // The save is a request fired after the drag ends: poll for it instead of reading once.
    let saved;
    for (let i = 0; i < 50; i++) {
      saved = (await (await fetch(app.url + 'api/bootstrap')).json()).fields.find((f) => f.id === first);
      if (saved.width >= Math.round(before) + 70) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(saved.width >= Math.round(before) + 70, 'width saved: ' + saved.width);
    // drag the first column after the last one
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
    let fields = [];
    for (let i = 0; i < 50; i++) {
      fields = (await (await fetch(app.url + 'api/bootstrap')).json()).fields.slice().sort((a, b) => a.order - b.order).map((f) => f.id);
      if (fields.indexOf(first) > fields.indexOf(last)) break;
      await page.sleep(200);
    }
    assert.ok(fields.indexOf(first) > fields.indexOf(last), 'order saved on the server');
    assert.deepStrictEqual(page.errors, []);
  } finally {
    await page.close();
    app.watcher.stop(); app.server.close(); if (app.server.closeAllConnections) app.server.closeAllConnections();
  }
});
