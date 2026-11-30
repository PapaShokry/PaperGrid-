'use strict';
/** OCR engines (Tesseract, custom command, API, vision model) and PDF rasterizing. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const util = require('./util');
const vlm = require('./vlm');

function commandExists(cmd) {
  if (!cmd) return false;
  try {
    const probe = spawnSync(cmd, ['--version'], { stdio: 'ignore', timeout: 8000, windowsHide: true });
    return !probe.error;
  } catch (e) {
    return false;
  }
}

function run(cmd, args, opts) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true, timeout: (opts && opts.timeout) || 120000 });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: err.message });
      return;
    }
    if (child.stdout) child.stdout.on('data', (d) => { stdout += d.toString(); });
    if (child.stderr) child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: err.message }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const PS_OCR_SCRIPT = [
  'param([string]$ImagePath)',
  '$ErrorActionPreference = "Stop"',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  'Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null',
  '$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq "AsTask" -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq \'IAsyncOperation`1\' })[0]',
  'function Await($WinRtTask, $ResultType) {',
  '  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)',
  '  $netTask = $asTask.Invoke($null, @($WinRtTask))',
  '  $netTask.Wait(-1) | Out-Null',
  '  $netTask.Result',
  '}',
  '[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime] | Out-Null',
  '[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime] | Out-Null',
  '[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime] | Out-Null',
  '$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($ImagePath)) ([Windows.Storage.StorageFile])',
  '$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])',
  '$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])',
  '$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])',
  '$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()',
  'if ($null -eq $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language "en-US")) }',
  'if ($null -eq $engine) { throw "No Windows OCR language pack is installed" }',
  '$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])',
  'Write-Output $result.Text'
].join('\n');

async function ocrWindows(filePath) {
  const scriptPath = path.join(os.tmpdir(), 'papergrid-ocr-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.ps1');
  fs.writeFileSync(scriptPath, PS_OCR_SCRIPT, 'utf8');
  try {
    const res = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, filePath], { timeout: 180000 });
    if (res.code !== 0) throw new Error((res.stderr || 'Windows OCR failed').trim().split('\n')[0]);
    return { text: res.stdout.trim() };
  } finally {
    try { fs.unlinkSync(scriptPath); } catch (e) { /* ignore */ }
  }
}

async function ocrTesseract(filePath, opts) {
  const settings = (opts && opts.settings) || {};
  const bin = settings.tesseractPath || 'tesseract';
  const lang = settings.ocrLang || 'eng';
  const res = await run(bin, [filePath, 'stdout', '-l', lang], { timeout: 180000 });
  if (res.code !== 0) throw new Error((res.stderr || 'Tesseract failed').trim().split('\n')[0]);
  return { text: res.stdout.trim() };
}

async function ocrCli(filePath, opts) {
  const settings = (opts && opts.settings) || {};
  const template = String(settings.ocrCliTemplate || '').trim();
  if (!template) throw new Error('No OCR command template configured');
  const outFile = path.join(os.tmpdir(), 'papergrid-ocr-' + Date.now() + '.txt');
  const parts = template.split(/\s+/).map((tok) => tok.replace(/\{input\}/g, filePath).replace(/\{output\}/g, outFile));
  const bin = parts.shift();
  const res = await run(bin, parts, { timeout: 180000 });
  if (res.code !== 0) throw new Error((res.stderr || 'OCR command failed').trim().split('\n')[0]);
  let text = res.stdout.trim();
  if (!text && fs.existsSync(outFile)) {
    text = fs.readFileSync(outFile, 'utf8').trim();
    try { fs.unlinkSync(outFile); } catch (e) { /* ignore */ }
  }
  return { text };
}

async function ocrApi(filePath, opts) {
  const settings = (opts && opts.settings) || {};
  const url = String(settings.ocrApiUrl || '').trim();
  if (!url) throw new Error('No OCR API URL configured');
  const b64 = fs.readFileSync(filePath).toString('base64');
  const res = await fetch(url, {
    method: 'POST',
    headers: Object.assign(
      { 'Content-Type': 'application/json' },
      settings.ocrApiKey ? { Authorization: 'Bearer ' + settings.ocrApiKey } : {}
    ),
    body: JSON.stringify({ image: b64, lang: settings.ocrLang || 'eng', filename: path.basename(filePath) }),
    signal: AbortSignal.timeout(120000)
  });
  const bodyText = await res.text();
  if (!res.ok) throw new Error('OCR API returned ' + res.status + ': ' + bodyText.slice(0, 200));
  let text = bodyText;
  try {
    const parsed = JSON.parse(bodyText);
    text = parsed.text || parsed.Text ||
      (parsed.ParsedResults && parsed.ParsedResults.map((r) => r.ParsedText).join('\n')) ||
      (parsed.responses && parsed.responses[0] && parsed.responses[0].fullTextAnnotation && parsed.responses[0].fullTextAnnotation.text) ||
      '';
  } catch (e) { /* plain text response */ }
  return { text: String(text || '').trim() };
}

async function ocrVlm(filePath, opts) {
  const text = await vlm.transcribeFile((opts && opts.settings) || {}, filePath);
  return { text };
}

const ENGINES = {
  vlm: {
    label: 'Vision AI model (best for Arabic + English)',
    available: (s) => vlm.isConfigured(s),
    reason: 'Turn on the vision model in Settings and set its model name.',
    run: ocrVlm
  },
  windows: {
    label: 'Windows OCR (built in)',
    available: (s) => process.platform === 'win32',
    reason: 'Only available on Windows',
    run: ocrWindows
  },
  tesseract: {
    label: 'Tesseract',
    available: (s) => commandExists((s && s.tesseractPath) || 'tesseract'),
    reason: 'Tesseract not found. Install it (winget install UB-Mannheim.TesseractOCR) or set its full path in Settings.',
    run: ocrTesseract
  },
  cli: {
    label: 'Custom OCR command',
    available: (s) => !!(s && String(s.ocrCliTemplate || '').trim()),
    reason: 'No command template configured',
    run: ocrCli
  },
  api: {
    label: 'OCR API',
    available: (s) => !!(s && String(s.ocrApiUrl || '').trim()),
    reason: 'No OCR API URL configured',
    run: ocrApi
  }
};

function engineStatus(settings) {
  const out = {};
  for (const [name, engine] of Object.entries(ENGINES)) {
    let ok = false;
    try { ok = !!engine.available(settings); } catch (e) { ok = false; }
    out[name] = { label: engine.label, available: ok, reason: ok ? null : engine.reason };
  }
  return out;
}

function resolveEngine(settings) {
  const wanted = (settings && settings.ocrEngine) || 'auto';
  if (wanted && wanted !== 'auto') {
    if (ENGINES[wanted]) {
      const ok = (() => { try { return !!ENGINES[wanted].available(settings); } catch (e) { return false; } })();
      if (ok) return wanted;
      return { error: ENGINES[wanted].label + ' is not available. ' + (ENGINES[wanted].reason || '') };
    }
    return { error: 'Unknown OCR engine: ' + wanted };
  }
  const order = process.platform === 'win32' ? ['vlm', 'tesseract', 'windows', 'cli', 'api'] : ['vlm', 'tesseract', 'cli', 'api'];
  for (const name of order) {
    const ok = (() => { try { return !!ENGINES[name].available(settings); } catch (e) { return false; } })();
    if (ok) return name;
  }
  return { error: 'No OCR engine is available. Turn on the vision model, install Tesseract or configure an OCR API in Settings.' };
}

// ---- PDF rasterisation (pure WebAssembly PDFium, no native modules) ----
const pdfEngine = require('./pdf');
async function loadPdfium() {
  return pdfEngine.loadPdfium();
}

function crc32(buf) {
  let c;
  let crc = 0xFFFFFFFF;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xFF;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
}

function encodePng(width, height, rgba) {
  const zlib = require('zlib');
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  const src = Buffer.isBuffer(rgba) ? rgba : Buffer.from(rgba.buffer, rgba.byteOffset, rgba.length);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    src.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

const MAX_PDF_BYTES = 25 * 1024 * 1024;

async function rasterizePdf(filePath, opts) {
  const options = opts || {};
  const maxPages = Math.max(1, Math.min(Number(options.maxPages) || 3, 20));
  const scale = Number(options.scale) || 2;
  const bytes = fs.statSync(filePath).size;
  if (bytes > MAX_PDF_BYTES) throw new Error('PDF is larger than ' + Math.round(MAX_PDF_BYTES / 1048576) + ' MB, skipped for OCR');
  const lib = await loadPdfium();
  const doc = await lib.loadDocument(new Uint8Array(fs.readFileSync(filePath)));
  const pages = [];
  try {
    const count = Math.min(doc.getPageCount(), maxPages);
    for (let i = 0; i < count; i++) {
      const page = doc.getPage(i);
      const img = await page.render({ scale, render: 'bitmap' });
      pages.push({ page: i + 1, png: encodePng(img.width, img.height, img.data) });
    }
  } finally {
    try { doc.destroy(); } catch (e) { /* ignore */ }
  }
  return pages;
}

// In automatic mode a failing vision model falls back to the next local engine instead of failing the page.
async function runEngine(engine, file, settings) {
  try {
    return await ENGINES[engine].run(file, { settings });
  } catch (err) {
    if (engine === 'vlm' && (!settings.ocrEngine || settings.ocrEngine === 'auto')) {
      const rest = Object.assign({}, settings, { vlm: Object.assign({}, settings.vlm, { enabled: false }) });
      const next = resolveEngine(rest);
      if (typeof next === 'string') {
        const res = await ENGINES[next].run(file, { settings });
        res.fallback = next + ' (vision model failed: ' + err.message + ')';
        return res;
      }
    }
    throw err;
  }
}

// At most two OCR jobs at once, so a big library cannot start dozens of heavy processes.
let ocrActive = 0;
const ocrWaiting = [];
async function ocrSlot() {
  if (ocrActive >= 2) await new Promise((resolve) => ocrWaiting.push(resolve));
  ocrActive++;
  return () => { ocrActive--; const next = ocrWaiting.shift(); if (next) next(); };
}

async function ocrFile(filePath, opts) {
  const release = await ocrSlot();
  try { return await ocrFileNow(filePath, opts); } finally { release(); }
}

async function ocrFileNow(filePath, opts) {
  const options = opts || {};
  const settings = options.settings || {};
  const engine = resolveEngine(settings);
  if (typeof engine === 'object') return { text: '', engine: null, pages: 0, error: engine.error };

  const kind = util.kindFor(filePath);
  const tmpFiles = [];
  try {
    if (kind === 'image') {
      const res = await runEngine(engine, filePath, settings);
      return { text: (res.text || '').trim(), engine, pages: 1 };
    }
    if (kind === 'pdf') {
      let rendered;
      try {
        rendered = await rasterizePdf(filePath, { maxPages: options.maxPages || settings.ocrMaxPages || 3, scale: engine === 'vlm' ? 1.6 : 2 });
      } catch (err) {
        return { text: '', engine, pages: 0, error: 'Could not render PDF pages for OCR: ' + err.message };
      }
      const parts = [];
      for (const page of rendered) {
        const tmp = path.join(os.tmpdir(), 'papergrid-page-' + process.pid + '-' + page.page + '-' + Date.now() + '.png');
        fs.writeFileSync(tmp, page.png);
        tmpFiles.push(tmp);
        const res = await runEngine(engine, tmp, settings);
        const text = (res.text || '').trim();
        if (text) parts.push(rendered.length > 1 ? '--- page ' + page.page + ' ---\n' + text : text);
      }
      return { text: parts.join('\n\n'), engine, pages: rendered.length };
    }
    return { text: '', engine, pages: 0, error: 'OCR is only run on images and PDFs' };
  } catch (err) {
    return { text: '', engine, pages: 0, error: err.message };
  } finally {
    for (const tmp of tmpFiles) {
      try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
    }
  }
}

module.exports = { ocrFile, rasterizePdf, engineStatus, resolveEngine, encodePng, ENGINES };
