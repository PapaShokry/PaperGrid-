'use strict';
const { findChrome, openPage } = require('./chrome');
const { startUi } = require('./ui-host');

const skip = !findChrome() && 'Chrome not installed';

/** Starts the Rust service plus embedded UI host and a headless Chrome page, runs fn, and always cleans up. */
async function withUi(options, fn) {
  const ui = await startUi(options);
  let page;
  try {
    page = await openPage(ui.url, options && options.size);
    await fn(ui, page);
  } finally {
    if (page) await page.close();
    await ui.stop();
  }
}

/** Polls an async check until it returns truthy (saves happen after the UI event, so one read is not enough). */
async function poll(check, ms) {
  const until = Date.now() + (ms || 10000);
  let last;
  while (Date.now() < until) {
    last = await check();
    if (last) return last;
    await new Promise((r) => setTimeout(r, 200));
  }
  return last;
}

module.exports = { skip, withUi, poll };
