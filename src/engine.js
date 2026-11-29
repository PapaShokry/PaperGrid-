'use strict';
// PaperGrid engine process. The desktop shell runs this in its own process so the
// heavy work (indexing, OCR calls, search index, embeddings) is separate from the
// window. Closing the window frees the window's memory while this keeps watching.
const { startServer } = require('./main');

const port = process.parentPort;
function send(msg) { try { if (port) port.postMessage(msg); } catch (e) { /* parent gone */ } }

let running = null;

async function boot(opts) {
  try {
    send({ type: 'status', text: 'Opening your library' });
    running = await startServer(Object.assign({ open: false, quiet: true }, opts || {}));
    send({
      type: 'ready',
      url: running.url,
      docs: running.store ? running.store.docs.size : 0,
      folders: running.store ? running.store.db.roots.length : 0
    });
  } catch (err) {
    send({ type: 'error', message: String((err && err.message) || err) });
  }
}

if (port) {
  port.on('message', (e) => {
    const m = (e && e.data) || {};
    if (m.type === 'start') boot(m.options);
    else if (m.type === 'quit') {
      try { if (running && running.shutdown) running.shutdown(0); else process.exit(0); } catch (err) { process.exit(0); }
    }
  });
  send({ type: 'alive' });
} else {
  boot({});
}
