'use strict';
// End-to-end CLI check: real Arabic Office/PDF files on disk -> scan -> extract -> FTS5 search.
// Fixtures are built in-process (stored zip + minimal PDF), no external tools or network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');
const run = (...args) => spawnSync(bin, args, { encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' });
const ok = (...args) => { const r = run(...args); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = 0xFFFFFFFF;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
};

/** Builds an uncompressed zip from {name: utf8-content}. */
function storedZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.from(content, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 flag
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, nameBuf]));
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length, 8);
  end.writeUInt16LE(centrals.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function minimalPdf(text) {
  const stream = `BT /F1 18 Tf 72 700 Td (${text}) Tj ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ];
  let out = '%PDF-1.4\n';
  const offs = [];
  objs.forEach((o, i) => { offs.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offs) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

test('native extract indexes real Arabic docx/xlsx/pptx and text PDF through the CLI', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-rich-'));
  try {
    const root = path.join(base, 'files');
    fs.mkdirSync(root);
    const docx = storedZip([
      ['word/document.xml', '<?xml version="1.0"?><w:document xmlns:w="w"><w:body><w:p><w:r><w:t>عقد إيجار شقة</w:t></w:r><w:r><w:t xml:space="preserve"> Lease agreement</w:t></w:r></w:p><w:p><w:r><w:t>المادة الأولى</w:t></w:r></w:p></w:body></w:document>'],
      ['word/footer1.xml', '<w:ftr xmlns:w="w"><w:p><w:r><w:t>صفحة</w:t></w:r></w:p></w:ftr>']
    ]);
    const xlsx = storedZip([
      ['xl/workbook.xml', '<workbook xmlns="x"><sheets><sheet name="الرواتب" sheetId="1"/></sheets></workbook>'],
      ['xl/sharedStrings.xml', '<sst xmlns="x"><si><t>الموظف</t></si><si><r><t>Salary</t></r></si></sst>'],
      ['xl/worksheets/sheet1.xml', '<worksheet xmlns="x"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row></sheetData></worksheet>']
    ]);
    const pptx = storedZip([
      ['ppt/slides/slide2.xml', '<p:sld xmlns:p="p" xmlns:a="a"><a:p><a:r><a:t>الشريحة الثانية</a:t></a:r></a:p></p:sld>'],
      ['ppt/slides/slide1.xml', '<p:sld xmlns:p="p" xmlns:a="a"><a:p><a:r><a:t>العرض الأول</a:t></a:r></a:p></p:sld>']
    ]);
    const files = {
      'عقد.docx': docx,
      'رواتب.xlsx': xlsx,
      'عرض.pptx': pptx,
      'invoice.pdf': minimalPdf('Invoice number 12345 for November services')
    };
    for (const [name, buf] of Object.entries(files)) fs.writeFileSync(path.join(root, name), buf);

    const legacy = path.join(base, 'legacy');
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, documents: [] }));
    const data = path.join(base, 'native');
    ok('native-import', '--source', legacy, '--output', data);
    ok('native-scan', '--data-dir', data, '--root', root);

    for (const name of Object.keys(files)) {
      const r = ok('native-extract', '--data-dir', data, '--path', path.join(root, name));
      assert.ok(r.text.length > 0, `${name} produced text`);
      if (name.endsWith('.pptx')) {
        assert.ok(r.text.indexOf('العرض الأول') < r.text.indexOf('الشريحة الثانية'), 'pptx slides extracted in numeric order');
      }
      if (name.endsWith('.docx')) {
        assert.ok(r.text.includes('عقد إيجار شقة Lease agreement'), 'docx joins Arabic and English runs');
      }
    }

    const search = (q) => ok('native-text-search', '--data-dir', data, '--query', q).hits;
    assert.equal(search('إيجار').length, 1, 'docx Arabic term found');
    assert.equal(search('الماده').length, 1, 'docx ta-marbuta/alef folding matches');
    assert.equal(search('الموظف').length, 1, 'xlsx shared string found');
    assert.equal(search('الرواتب').length, 1, 'xlsx sheet name indexed');
    assert.equal(search('الشريحة').length, 1, 'pptx slide text found');
    assert.equal(search('Invoice 12345').length, 1, 'pdf text found');
    assert.equal(search('Lease agreement').length, 1, 'mixed English in Arabic docx found');
    assert.equal(search('صفحة').length, 1, 'docx footer indexed');
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
