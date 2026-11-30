'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('fs');const os=require('os');const path=require('path');const crypto=require('crypto');const {spawnSync}=require('child_process');
const bin=path.join(__dirname,'..','core','target','release',process.platform==='win32'?'pgcore.exe':'pgcore');
const run=(...args)=>spawnSync(bin,args,{encoding:'utf8'});
const ok=(...args)=>{const r=run(...args);assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);};
test('Rust extracts bounded UTF-8 and UTF-16 Arabic text, hashes it and rejects stale/binary/unsupported files',()=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'pg-extract-'));
 try{
  const legacy=path.join(base,'legacy');fs.mkdirSync(legacy);fs.writeFileSync(path.join(legacy,'db.json'),JSON.stringify({version:1,documents:[]}));
  const data=path.join(base,'native');ok('native-import','--source',legacy,'--output',data);
  const root=path.join(base,'files');fs.mkdirSync(root);
  const text='تقرير سنوي\nAnnual report';const a=path.join(root,'تقرير.txt');fs.writeFileSync(a,text);
  const b=path.join(root,'utf16.txt');fs.writeFileSync(b,Buffer.concat([Buffer.from([255,254]),Buffer.from(text,'utf16le')]));
  const bad=path.join(root,'binary.txt');fs.writeFileSync(bad,Buffer.from([0,1,0,255]));
  const pdf=path.join(root,'unsupported.pdf');fs.writeFileSync(pdf,'not a real PDF');
  const big=path.join(root,'large.txt');fs.writeFileSync(big,Buffer.alloc(25*1024*1024+1,65));
  ok('native-scan','--data-dir',data,'--root',root);
  const extract=p=>ok('native-extract','--data-dir',data,'--path',p);
  assert.equal(extract(a).text,text);assert.equal(extract(a).sha256,crypto.createHash('sha256').update(text).digest('hex'));
  assert.equal(extract(b).text,text);
  for(const p of [bad,pdf,big])assert.notEqual(run('native-extract','--data-dir',data,'--path',p).status,0);
  fs.writeFileSync(a,'changed bytes after inventory');assert.notEqual(run('native-extract','--data-dir',data,'--path',a).status,0);
  ok('native-scan','--data-dir',data,'--root',root);assert.equal(extract(a).text,'changed bytes after inventory');
  assert.equal(fs.readFileSync(b).subarray(0,2).toString('hex'),'fffe');
 }finally{fs.rmSync(base,{recursive:true,force:true});}
});
