'use strict';
/**
 * Source routes: scanning, batch jobs, watched folders (roots) and the native folder picker.
 */
const { spawn } = require('child_process');

/** The folder dialog prints the path as base64 of UTF-8 so Arabic and other non-ASCII names survive the Windows console. */
function decodePickedPath(out) {
  const text = String(out || '').trim();
  return text ? Buffer.from(text, 'base64').toString('utf8') : null;
}

function register(ctx) {
  const { route, sendJson, readBody, store, jobs, indexer, watcher } = ctx;

  route('POST', /^\/api\/scan$/, async (req, res) => {
    const body = await readBody(req);
    const running = jobs.running('scan');
    if (running) return sendJson(res, 202, { jobId: running.id, alreadyRunning: true });
    const scanPromise = indexer.scan(body.rootId || null, { ocr: !!body.ocr, ai: !!body.ai });
    const started = jobs.running('scan');
    scanPromise.catch(() => null);
    sendJson(res, 202, { jobId: started ? started.id : null, started: true });
  });

  route('POST', /^\/api\/batch\/(ocr|summary|enrich|embed)$/, async (req, res, m) => {
    const body = await readBody(req);
    const kind = m[1] === 'summary' ? 'summary' : m[1];
    const running = jobs.running(kind);
    if (running) return sendJson(res, 202, { jobId: running.id, alreadyRunning: true });
    indexer.batch(kind, { limit: body.limit }).catch(() => null);
    const started = jobs.running(kind);
    sendJson(res, 202, { jobId: started ? started.id : null, started: true });
  });

  // ---------- roots ----------
  route('GET', /^\/api\/roots$/, async (req, res) => sendJson(res, 200, { roots: store.db.roots }));
  route('POST', /^\/api\/roots$/, async (req, res) => {
    const body = await readBody(req);
    const root = store.addRoot(body.path, body.label);
    if (watcher) watcher.refresh();
    sendJson(res, 201, root);
  });
  route('DELETE', /^\/api\/roots\/([\w-]+)$/, async (req, res, m) => {
    const ok = store.removeRoot(m[1], { removeDocuments: req.query.get('keep') !== '1' });
    if (watcher) watcher.refresh();
    sendJson(res, ok ? 200 : 404, { ok });
  });
  route('POST', /^\/api\/pick-folder$/, async (req, res) => {
    if (process.platform !== 'win32') return sendJson(res, 200, { path: null, unsupported: true });
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
      '$f = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$f.Description = "Choose a folder to index in PaperGrid"',
      '$f.ShowNewFolderButton = $true',
      'if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($f.SelectedPath)) }'
    ].join('; ');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], { windowsHide: false });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.on('close', () => sendJson(res, 200, { path: decodePickedPath(out) }));
    child.on('error', () => sendJson(res, 200, { path: null, unsupported: true }));
  });

}

module.exports = { register, decodePickedPath };
