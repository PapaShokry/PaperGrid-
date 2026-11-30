'use strict';
// Single shared PDFium (WebAssembly) instance, used for both PDF text extraction
// and page rasterisation for OCR. No native modules: the engine is WASM that ships
// inside @hyzyla/pdfium.
//
// The package ships no "main" field (exports-map only), which the executable
// bundler cannot resolve, so the CommonJS entry is required by literal path. The
// wasm binary is read from ./assets/pdfium.wasm and handed to the engine directly
// so it also works inside the single-file executable.
const fs = require('fs');
const path = require('path');
const { PDFiumLibrary } = require('../node_modules/@hyzyla/pdfium/dist/index.cjs');

let pdfiumLib = null;

function wasmBinary() {
  const candidates = [
    path.join(__dirname, '..', 'assets', 'pdfium.wasm'),
    path.join(__dirname, '..', 'node_modules', '@hyzyla', 'pdfium', 'dist', 'pdfium.wasm')
  ];
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) return new Uint8Array(fs.readFileSync(file));
    } catch (e) { /* try next */ }
  }
  // Single-file executable: the wasm is carried inside the bundle.
  try {
    const map = require('./embedded-assets');
    if (map['assets/pdfium.wasm']) return new Uint8Array(Buffer.from(map['assets/pdfium.wasm'], 'base64'));
  } catch (e) { /* not bundled */ }
  return null;
}

async function loadPdfium() {
  if (pdfiumLib) return pdfiumLib;
  const binary = wasmBinary();
  pdfiumLib = binary
    ? await PDFiumLibrary.init({ wasmBinary: binary })
    : await PDFiumLibrary.init();
  return pdfiumLib;
}

async function openPdf(filePath) {
  const lib = await loadPdfium();
  if (fs.statSync(filePath).size > 25 * 1024 * 1024) throw new Error('PDF is larger than 25 MB, skipped');
  const bytes = new Uint8Array(fs.readFileSync(filePath));
  return lib.loadDocument(bytes);
}

module.exports = { loadPdfium, openPdf };
