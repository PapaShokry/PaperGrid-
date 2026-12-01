'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');
const run = (...args) => spawnSync(bin, args, { encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' });
const ok = (...args) => { const r = run(...args); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
test('Rust inventory deduplicates overlapping roots, catches changes and deletions, rolls back enumeration errors', () => {
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'pg-inventory-'));
  try {
    const source=path.join(base,'legacy');fs.mkdirSync(source);fs.writeFileSync(path.join(source,'db.json'),JSON.stringify({version:1,documents:[]}));
    const data=path.join(base,'native');ok('native-import','--source',source,'--output',data);
    const root=path.join(base,'الهلال synthetic');const sub=path.join(root,'sub');fs.mkdirSync(sub,{recursive:true});
    const a=path.join(root,'تقرير.txt');const b=path.join(sub,'b.txt');fs.writeFileSync(a,'one');fs.writeFileSync(b,'two');
    fs.writeFileSync(path.join(root,'~$ignore.docx'),'noise');
    const args=['native-scan','--data-dir',data,'--root',root,'--root',sub];
    const first=ok(...args);assert.equal(first.files,2);assert.equal(first.added,2);assert.equal(first.sourceFilesOpened,0);
    const second=ok(...args);assert.equal(second.unchanged,2);assert.equal(second.added,0);
    fs.writeFileSync(a,'longer changed bytes');fs.unlinkSync(b);fs.writeFileSync(path.join(sub,'new.txt'),'new');
    const changed=ok(...args);assert.equal(changed.files,2);assert.equal(changed.updated,1);assert.equal(changed.added,1);assert.equal(changed.missing,1);
    const before=ok('native-inventory','--data-dir',data);
    // total counts what is on disk now, missing counts the rows kept for deleted files, and the
    // file list carries all three rows so the UI can still show the deleted one.
    assert.equal(before.total,2);assert.equal(before.missing,1);assert.equal(before.files.length,3);assert.equal(before.files.filter(f=>f.missing).length,1);
    assert.notEqual(run(...args,'--root',path.join(base,'nonexistent')).status,0);
    assert.deepEqual(ok('native-inventory','--data-dir',data),before);
    const backup=path.join(base,'backup');ok('native-backup','--data-dir',data,'--backup',backup);
    const restored=path.join(base,'restored');ok('native-restore','--backup',backup,'--output',restored);
    assert.deepEqual(ok('native-inventory','--data-dir',restored),before);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(source,'db.json'))),{version:1,documents:[]});
  } finally {fs.rmSync(base,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
});

test('Rust OS watcher catches a new file and excludes a second native owner', async () => {
  const { spawn }=require('child_process');
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'pg-watch-'));
  let child;
  try {
    const source=path.join(base,'legacy');fs.mkdirSync(source);fs.writeFileSync(path.join(source,'db.json'),JSON.stringify({version:1,documents:[]}));
    const data=path.join(base,'native');ok('native-import','--source',source,'--output',data);
    const root=path.join(base,'watched');fs.mkdirSync(root);
    child=spawn(bin,['native-watch','--data-dir',data,'--root',root],{stdio:['ignore','pipe','pipe']});
    let lines=[];let buffer='';let errors='';
    child.stderr.on('data',d=>{errors+=d;});
    child.stdout.on('data',d=>{buffer+=d;let i;while((i=buffer.indexOf('\n'))>=0){lines.push(JSON.parse(buffer.slice(0,i)));buffer=buffer.slice(i+1);}});
    const waitFor=async predicate=>{const deadline=Date.now()+15000;while(Date.now()<deadline){const found=lines.find(predicate);if(found)return found;if(child.exitCode!==null)throw new Error('watcher exited: '+errors);await new Promise(r=>setTimeout(r,50));}throw new Error('watch event timed out: '+JSON.stringify(lines)+errors);};
    await waitFor(l=>l.watching===true);
    assert.notEqual(run('native-status','--data-dir',data).status,0,'watcher holds native ownership lock');
    fs.writeFileSync(path.join(root,'تقرير جديد.txt'),'new file');
    const event=await waitFor(l=>l.event==='scan' && l.scan.files===1);
    assert.equal(event.scan.sourceFilesOpened,0);
    const exit=new Promise(r=>child.once('exit',r));child.kill();await exit;child=null;
    assert.equal(ok('native-inventory','--data-dir',data).total,1);
  } finally {
    if(child && child.exitCode===null){const exit=new Promise(r=>child.once('exit',r));child.kill();await exit;}
    fs.rmSync(base,{recursive:true,force:true,maxRetries:10,retryDelay:200});
  }
});
