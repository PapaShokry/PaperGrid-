'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('fs');const path=require('path');const os=require('os');const {spawnSync}=require('child_process');
const bin=path.join(__dirname,'..','core','target','release',process.platform==='win32'?'pgcore.exe':'pgcore');
const ok=(...args)=>{const r=spawnSync(bin,args,{ encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' });assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);};
test('native lifecycle preserves legacy identity, creates stable new IDs, stores distinct content versions and retains edits across scans',()=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'pg-lifecycle-'));
 try{
  const root=path.join(base,'files');fs.mkdirSync(root);const a=path.join(root,'تقرير.txt');fs.writeFileSync(a,'version one');
  const legacy=path.join(base,'legacy');fs.mkdirSync(legacy);const original={version:1,documents:[{id:'legacy-a',path:a,name:'تقرير.txt',versions:[{n:1,sha256:'old-imported'}],notes:'legacy note',custom:{keep:true}}]};fs.writeFileSync(path.join(legacy,'db.json'),JSON.stringify(original));
  const data=path.join(base,'native');ok('native-import','--source',legacy,'--output',data);
  const scan=()=>ok('native-scan','--data-dir',data,'--root',root);
  const get=id=>ok('native-get','--data-dir',data,'--id',id);
  scan();assert.equal(get('legacy-a').document.notes,'legacy note');
  ok('native-extract','--data-dir',data,'--path',a);assert.equal(get('legacy-a').document.versions.length,2);
  ok('native-extract','--data-dir',data,'--path',a);assert.equal(get('legacy-a').document.versions.length,2,'unchanged content creates no version');
  const current=get('legacy-a');const patch=path.join(base,'patch');fs.writeFileSync(patch,JSON.stringify({notes:'native note'}));ok('native-edit','--data-dir',data,'--id','legacy-a','--revision',String(current.revision),'--patch-file',patch);
  fs.writeFileSync(a,'version two is changed');scan();assert.equal(get('legacy-a').document.notes,'native note');ok('native-extract','--data-dir',data,'--path',a);
  assert.equal(get('legacy-a').document.versions.length,3);const exported=path.join(base,'v2');ok('native-export-version','--data-dir',data,'--id','legacy-a','--version','2','--output',exported);assert.equal(fs.readFileSync(exported,'utf8'),'version one');
  const b=path.join(root,'new.txt');fs.writeFileSync(b,'new');scan();
  const search=()=>ok('native-text-search','--data-dir',data,'--query','changed');
  assert.equal(search().hits.length,1);
  const p=spawnSync(bin,['native-serve','--data-dir',data],{ encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' });assert.notEqual(p.status,0);
  fs.unlinkSync(a);scan();assert.equal(get('legacy-a').document.missing,true);assert.equal(search().hits.length,0);
  fs.writeFileSync(a,'version two is changed');scan();assert.equal(get('legacy-a').document.missing,false);assert.equal(get('legacy-a').document.notes,'native note');
  const backup=path.join(base,'backup');ok('native-backup','--data-dir',data,'--backup',backup);const restored=path.join(base,'restored');ok('native-restore','--backup',backup,'--output',restored);
  const out=path.join(base,'restored-version');ok('native-export-version','--data-dir',restored,'--id','legacy-a','--version','3','--output',out);assert.equal(fs.readFileSync(out,'utf8'),'version two is changed');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(legacy,'db.json'))),original);
 }finally{fs.rmSync(base,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
});
