'use strict';
// Search-as-you-type on extracted text (prefix words, Arabic article) and MCP content search.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');

test('prefix words and the Arabic article match in /api/docs and in the MCP search_documents tool', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-prefix-'));
  let child;
  try {
    const legacy = path.join(base, 'legacy'); fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'db.json'), JSON.stringify({ version: 1, documents: [] }));
    const data = path.join(base, 'native');
    const run = (...a) => { const r = spawnSync(bin, a, { encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' }); assert.equal(r.status, 0, r.stderr); return r; };
    run('native-import', '--source', legacy, '--output', data);
    const root = path.join(base, 'files'); fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'zebraquux.txt'), 'فاتورة الكهرباء لشهر مارس');
    fs.writeFileSync(path.join(root, 'b.txt'), 'The quarterly Acmecorp contract.');
    fs.writeFileSync(path.join(root, 'c.txt'), 'Nothing relevant.');
    run('native-scan', '--data-dir', data, '--root', root);
    for (const f of fs.readdirSync(root)) run('native-extract', '--data-dir', data, '--path', path.join(root, f));

    // MCP, run before the service owns the library.
    const mcp = (q) => {
      const input = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_documents', arguments: { query: q } } }].map((m) => JSON.stringify(m)).join('\n') + '\n';
      const r = spawnSync(bin, ['native-mcp', '--data-dir', data], { input, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL' });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(JSON.parse(r.stdout.trim().split('\n')[1]).result.content[0].text);
    };
    const full = mcp('الكهرباء');
    assert.equal(full.total, 1, JSON.stringify(full));
    assert.match(full.documents[0].snippet, /\[الكهرباء\]/);
    const part = mcp('كهرب');
    assert.equal(part.total, 1, 'a word prefix finds the word');
    assert.match(part.documents[0].snippet, /ال\[كهرب\]اء/);
    assert.equal(mcp('كهرباء').total, 1, 'a word without the article finds the word with it');
    assert.equal(mcp('acmec').documents[0].snippet.includes('[Acmec]orp'), true, 'English prefix keeps the original case');
    assert.equal(mcp('nonexistentword').total, 0);
    const meta = mcp('zebraquux');
    assert.equal(meta.total, 1, 'name matches still work');

    const token = crypto.randomBytes(32).toString('hex');
    const tokenFile = path.join(base, 'token'); fs.writeFileSync(tokenFile, token);
    const headers = { Authorization: 'Bearer ' + token };
    child = spawn(bin, ['native-serve', '--data-dir', data, '--token-file', tokenFile, '--root', root], { stdio: ['ignore', 'pipe', 'pipe'] });
    const url = await new Promise((resolve, reject) => {
      let out = ''; const t = setTimeout(() => reject(new Error('startup timed out')), 10000);
      child.once('exit', (c) => { clearTimeout(t); reject(new Error('exited ' + c)); });
      child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { clearTimeout(t); resolve('http://' + JSON.parse(out.trim()).address); } });
    });
    const get = async (q) => (await fetch(url + '/api/docs?q=' + encodeURIComponent(q), { headers })).json();
    assert.equal((await get('كهرب')).total, 1);
    assert.equal((await get('كهرباء')).total, 1);
    assert.equal((await get('quart')).total, 1);
    assert.equal((await get('quart acmec')).total, 1);
    assert.equal((await get('zzz')).total, 0);
  } finally {
    if (child) { child.kill(); await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r))); }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
