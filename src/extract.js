'use strict';
/** Extracts text from PDFs, Office files, HTML and plain text. */
const fs = require('fs');
const path = require('path');
const util = require('./util');
const unzip = require('./unzip');

const MAX_TEXT_CHARS = 400000;

// PDF text extraction runs on PDFium (WebAssembly), the same engine used to
// rasterise pages for OCR. No native modules, no bundled JavaScript PDF viewer.
async function extractPdf(filePath) {
  const pdf = require('./pdf');
  const doc = await pdf.openPdf(filePath);
  let pages = 0;
  const parts = [];
  let chars = 0;
  try {
    pages = doc.getPageCount();
    for (let i = 0; i < pages; i++) {
      if (chars >= MAX_TEXT_CHARS) break;
      const page = doc.getPage(i);
      let raw = '';
      try { raw = page.getText() || ''; } catch (e) { raw = ''; }
      const line = String(raw)
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      if (line) {
        parts.push(line);
        chars += line.length;
      }
    }
  } finally {
    try { doc.destroy(); } catch (e) { /* ignore */ }
  }
  const text = parts.join('\n\n');
  return { text: text.slice(0, MAX_TEXT_CHARS), pages, source: text ? 'pdf' : 'none' };
}

function xmlToText(xml) {
  return String(xml)
    .replace(/<w:p[ >]/g, '\n<w:p ')
    .replace(/<a:p>/g, '\n<a:p>')
    .replace(/<text:p[ >]/g, '\n<text:p ')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/a:p>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractDocx(filePath) {
  const buf = fs.readFileSync(filePath);
  const main = unzip.readFile(buf, 'word/document.xml');
  if (!main) throw new Error('word/document.xml not found in docx');
  return { text: xmlToText(main.toString('utf8')).slice(0, MAX_TEXT_CHARS), pages: null, source: 'docx' };
}

function extractXlsx(filePath) {
  const buf = fs.readFileSync(filePath);
  const entries = unzip.listEntries(buf);
  const shared = [];
  const sharedEntry = entries.find((e) => e.name === 'xl/sharedStrings.xml');
  if (sharedEntry) {
    const xml = unzip.readEntry(buf, sharedEntry).toString('utf8');
    const re = /<si>([\s\S]*?)<\/si>/g;
    let m;
    while ((m = re.exec(xml))) shared.push(xmlToText(m[1]));
  }
  const sheets = entries.filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name)).sort((a, b) => a.name.localeCompare(b.name));
  const out = [];
  for (const sheet of sheets) {
    const xml = unzip.readEntry(buf, sheet).toString('utf8');
    const rows = xml.match(/<row[\s\S]*?<\/row>/g) || [];
    out.push('# ' + sheet.name);
    for (const row of rows) {
      const cells = row.match(/<c[^>]*>[\s\S]*?<\/c>/g) || [];
      const values = cells.map((cell) => {
        const isShared = /t="s"/.test(cell);
        const v = cell.match(/<v>([\s\S]*?)<\/v>/);
        const inline = cell.match(/<is>([\s\S]*?)<\/is>/);
        if (inline) return xmlToText(inline[1]);
        if (!v) return '';
        if (isShared) return shared[Number(v[1])] || '';
        return v[1];
      }).filter((v) => v !== '');
      if (values.length) out.push(values.join(' | '));
    }
  }
  return { text: out.join('\n').slice(0, MAX_TEXT_CHARS), pages: null, source: 'xlsx' };
}

function extractPptx(filePath) {
  const buf = fs.readFileSync(filePath);
  const entries = unzip.listEntries(buf).filter((e) => /^ppt\/slides\/slide\d+\.xml$/.test(e.name))
    .sort((a, b) => Number(a.name.match(/\d+/)[0]) - Number(b.name.match(/\d+/)[0]));
  const parts = [];
  entries.forEach((entry, idx) => {
    parts.push('--- Slide ' + (idx + 1) + ' ---');
    parts.push(xmlToText(unzip.readEntry(buf, entry).toString('utf8')));
  });
  return { text: parts.join('\n').slice(0, MAX_TEXT_CHARS), pages: entries.length, source: 'pptx' };
}

function htmlToText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractEml(raw) {
  const split = raw.split(/\r?\n\r?\n/);
  const headers = split.shift() || '';
  let body = split.join('\n\n');
  const subject = (headers.match(/^Subject:\s*(.*)$/im) || [])[1] || '';
  const from = (headers.match(/^From:\s*(.*)$/im) || [])[1] || '';
  const to = (headers.match(/^To:\s*(.*)$/im) || [])[1] || '';
  const date = (headers.match(/^Date:\s*(.*)$/im) || [])[1] || '';
  if (/content-type:\s*text\/html/i.test(headers)) body = htmlToText(body);
  return { text: [subject, 'From: ' + from, 'To: ' + to, 'Date: ' + date, '', body].join('\n').trim().slice(0, MAX_TEXT_CHARS), pages: null, source: 'eml' };
}

function rtfToText(raw) {
  return String(raw)
    .replace(/\\'[0-9a-f]{2}/gi, ' ')
    .replace(/\\[a-z]+-?\d*\s?/gi, ' ')
    .replace(/[{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function extractText(filePath, opts) {
  const options = opts || {};
  const ext = util.extOf(filePath);
  const maxBytes = options.maxTextBytes || 25 * 1024 * 1024;
  try {
    const st = fs.statSync(filePath);
    if (st.size > maxBytes) return { text: '', pages: null, source: 'skipped', note: 'File larger than the text limit' };
  } catch (err) {
    return { text: '', pages: null, source: 'none', error: 'File not readable: ' + err.message };
  }
  try {
    if (ext === '.pdf') return await extractPdf(filePath);
    if (ext === '.docx') return extractDocx(filePath);
    if (ext === '.xlsx') return extractXlsx(filePath);
    if (ext === '.pptx') return extractPptx(filePath);
    if (ext === '.eml') return extractEml(fs.readFileSync(filePath, 'utf8'));
    if (ext === '.rtf') return { text: rtfToText(fs.readFileSync(filePath, 'utf8')), pages: null, source: 'rtf' };
    if (ext === '.html' || ext === '.htm') return { text: htmlToText(fs.readFileSync(filePath, 'utf8')).slice(0, MAX_TEXT_CHARS), pages: null, source: 'html' };
    if (util.isTextExt(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf8');
      return { text: raw.replace(/\u0000/g, '').slice(0, MAX_TEXT_CHARS), pages: null, source: 'text' };
    }
    if (util.kindFor(filePath) === 'image') return { text: '', pages: 1, source: 'none' };
    return { text: '', pages: null, source: 'none' };
  } catch (err) {
    return { text: '', pages: null, source: 'none', error: err.message };
  }
}

module.exports = { extractText, extractPdf, xmlToText, htmlToText };
