'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');

test('GET /api/docs?q= finds words inside extracted text, with a snippet, Arabic folding, filters and paging', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-docs-content-'));
  let child;
  try {
    const legacy = path.join(base, 'legacy'); fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, documents: [] }));
    const data = path.join(base, 'native');
    const run = (...a) => { const r = spawnSync(bin, a, { encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' }); assert.equal(r.status, 0, r.stderr); return r; };
    run('native-import', '--source', legacy, '--output', data);
    const root = path.join(base, 'files'); fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'one.txt'), 'The quarterly Acme contract was signed in March.');
    fs.writeFileSync(path.join(root, 'two.txt'), 'Acme invoice for services.');
    fs.writeFileSync(path.join(root, 'three.txt'), 'Nothing relevant here at all.');
    fs.writeFileSync(path.join(root, 'عربي.txt'), 'تقرير سنوي عن الكهرباء');
    fs.writeFileSync(path.join(root, 'mixed.txt'), 'وقعت الشركة العقد مع Globex Holdings في يناير.');
    run('native-scan', '--data-dir', data, '--root', root);
    for (const f of fs.readdirSync(root)) run('native-extract', '--data-dir', data, '--path', path.join(root, f));
    const token = crypto.randomBytes(32).toString('hex');
    const tokenFile = path.join(base, 'token'); fs.writeFileSync(tokenFile, token);
    const headers = { Authorization: 'Bearer ' + token };
    child = spawn(bin, ['native-serve', '--data-dir', data, '--token-file', tokenFile, '--root', root], { stdio: ['ignore', 'pipe', 'pipe'] });
    const url = await new Promise((resolve, reject) => {
      let out = ''; const t = setTimeout(() => reject(new Error('startup timed out')), 10000);
      child.once('exit', (c) => { clearTimeout(t); reject(new Error('exited ' + c)); });
      child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { clearTimeout(t); resolve('http://' + JSON.parse(out.trim()).address); } });
    });
    const get = async (q) => (await fetch(url + '/api/docs?' + q, { headers })).json();
    const hit = await get('q=Acme');
    assert.equal(hit.total, 2, JSON.stringify(hit));
    assert.ok(hit.docs.every((d) => /\[Acme\]/.test(d.snippet)), 'each hit carries a snippet');
    assert.equal((await get('q=Acme&limit=1')).docs.length, 1);
    assert.equal((await get('q=Acme&limit=1')).total, 2, 'paging keeps the full total');
    assert.equal((await get('q=Acme&limit=1&offset=1')).docs.length, 1);
    assert.equal((await get('q=quarterly+Acme')).total, 1);
    assert.equal((await get('q=nonexistentword')).total, 0);
    assert.equal((await get('q=' + encodeURIComponent('تَقْرِير'))).total, 1, 'Arabic folding');
    assert.equal((await get('q=Acme&folder=nowhere')).total, 0, 'filters still apply');
    assert.equal((await get('')).total, 5);
    const mixed = await get('q=' + encodeURIComponent('الشركه globex'));
    assert.equal(mixed.total, 1);
    assert.match(mixed.docs[0].snippet, /\[الشركة\]/, 'Arabic keeps its taa marbuta');
    assert.match(mixed.docs[0].snippet, /\[Globex\] Holdings/, 'English keeps its case');
    const ts = await (await fetch(url + '/api/text-search?q=globex', { headers })).json();
    assert.match(ts.hits[0].snippet, /\[Globex\]/);
  } finally {
    if (child) { child.kill(); await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r))); }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
