'use strict';
/**
 * System routes: health, bootstrap, stats, engines, jobs, live event stream (SSE) and shutdown.
 */
const ocr = require('./ocr');

function register(ctx) {
  const { route, sendJson, store, jobs, opts, bootstrap, events } = ctx;

  // Lets PaperGrid Lite close the engine cleanly (flushes the database). The custom header keeps web pages from calling it.
  route('POST', /^\/api\/lite-quit$/, async (req, res) => {
    if (req.headers['x-pg-lite'] !== '1' || !opts.quit) return sendJson(res, 403, { ok: false });
    sendJson(res, 200, { ok: true });
    setTimeout(() => opts.quit(), 50);
  });
  route('GET', /^\/api\/health$/, async (req, res) => sendJson(res, 200, { ok: true, version: opts.version || '1.0.0', uptime: process.uptime() }));
  route('GET', /^\/api\/bootstrap$/, async (req, res) => sendJson(res, 200, bootstrap()));
  route('GET', /^\/api\/stats$/, async (req, res) => sendJson(res, 200, store.stats()));
  route('GET', /^\/api\/engines$/, async (req, res) => sendJson(res, 200, { engines: ocr.engineStatus(store.db.settings) }));
  route('GET', /^\/api\/jobs$/, async (req, res) => sendJson(res, 200, { jobs: jobs.list() }));

  route('GET', /^\/api\/events$/, async (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    });
    res.write('event: hello\ndata: {}\n\n');
    events.add(res);
    const keepAlive = setInterval(() => {
      try { res.write(': ping\n\n'); } catch (e) { /* ignore */ }
    }, 25000);
    if (keepAlive.unref) keepAlive.unref();
    req.on('close', () => {
      clearInterval(keepAlive);
      events.remove(res);
    });
  });

  route('POST', /^\/api\/shutdown$/, async (req, res) => {
    sendJson(res, 200, { ok: true });
    setTimeout(() => {
      try { store.saveNow(); } catch (e) { /* ignore */ }
      process.exit(0);
    }, 150);
  });
}

module.exports = { register };
