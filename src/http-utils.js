'use strict';
/** Small HTTP helpers shared by the server and every route module. */
const util = require('./util');


function sendJson(res, code, body) {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

/** Content-Disposition value that keeps Arabic and other non-ASCII names intact (RFC 5987) with a plain fallback. */
function attachment(name) {
  const clean = String(name || 'file').replace(/[\r\n"]/g, '_');
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_').replace(/[\\/]/g, '_');
  return 'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(clean).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function sendError(res, err) {
  const code = err && err.status ? err.status : 500;
  sendJson(res, code, { error: (err && err.message) || 'Something went wrong' });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function contentTypeFor(file) {
  return util.mimeFor(file) || 'application/octet-stream';
}
module.exports = { attachment, sendJson, sendError, readBody, contentTypeFor };
