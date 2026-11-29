'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { staticNameFor } = require('../src/static-files');

test('static files: UI paths map to public/ files and nothing else', () => {
  assert.strictEqual(staticNameFor('/'), 'index.html');
  assert.strictEqual(staticNameFor('/js/core.js'), 'js/core.js');
  assert.strictEqual(staticNameFor('/styles.css'), 'styles.css');
  assert.strictEqual(staticNameFor('/../package.json'), null);
  assert.strictEqual(staticNameFor('/js/../../src/store.js'), null);
  assert.strictEqual(staticNameFor('/data.json'), null);
});
