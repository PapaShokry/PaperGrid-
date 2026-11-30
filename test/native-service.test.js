'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('fs');const os=require('os');const path=require('path');const crypto=require('crypto');const {spawn,spawnSync}=require('child_process');
const bin=path.join(__dirname,'..','core','target','release',process.platform==='win32'?'pgcore.exe':'pgcore');
test('Rust SQLite HTTP service defaults read-only; explicit edits preserve revisions and search current metadata',async()=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'pg-native-http-'));let child;
 try{
  const legacy=path.join(base,'legacy');fs.mkdirSync(legacy);fs.writeFileSync(path.join(legacy,'db.json'),JSON.stringify({version:1,documents:[{id:'a',name:'تقرير.txt',notes:'old',versions:[{n:1}]}]}));
  const data=path.join(base,'native');const imported=spawnSync(bin,['native-import','--source',legacy,'--output',data],{encoding:'utf8'});assert.equal(imported.status,0,imported.stderr);
  const token=crypto.randomBytes(32).toString('hex');const tokenFile=path.join(base,'token');fs.writeFileSync(tokenFile,token);
  const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
  const start=async write=>{
   child=spawn(bin,['native-serve','--data-dir',data,'--token-file',tokenFile,...(write?['--allow-write']:[])],{stdio:['ignore','pipe','pipe']});
   return new Promise((resolve,reject)=>{let out='';let err='';const timer=setTimeout(()=>reject(new Error('startup timed out '+err)),10000);child.stderr.on('data',d=>{err+=d;});child.once('error',e=>{clearTimeout(timer);reject(e);});child.once('exit',c=>{clearTimeout(timer);reject(new Error('exited '+c+' '+err));});child.stdout.on('data',d=>{out+=d;if(out.includes('\n')){clearTimeout(timer);resolve('http://'+JSON.parse(out.trim()).address);}});});
  };
  const stop=async()=>{const ended=new Promise(r=>child.once('exit',r));child.kill();await ended;child=null;};
  let url=await start(false);
  assert.equal((await fetch(url+'/api/status')).status,401);
  assert.equal((await fetch(url+'/api/status',{headers:{...headers,Origin:'https://bad.invalid'}})).status,403);
  const body=JSON.stringify({id:'a',revision:0,patch:{notes:'native edit'}});
  assert.equal((await fetch(url+'/api/doc',{method:'PATCH',headers,body})).status,403);
  await stop();url=await start(true);
  let r=await fetch(url+'/api/doc',{method:'PATCH',headers,body});assert.equal(r.status,200);const edited=await r.json();assert.equal(edited.revision,1);assert.equal(edited.document.notes,'native edit');
  assert.equal((await fetch(url+'/api/doc',{method:'PATCH',headers,body})).status,409);
  const search=await(await fetch(url+'/api/docs?q=native',{headers})).json();assert.equal(search.total,1);assert.equal(search.documents[0].revision,1);
  const old=await(await fetch(url+'/api/docs?q=old',{headers})).json();assert.equal(old.total,0);
  const hist=await(await fetch(url+'/api/history?id=a',{headers})).json();assert.equal(hist.history.length,1);
  assert.equal((await fetch(url+'/api/settings',{headers})).status,404);
  await stop();
 }finally{if(child && child.exitCode===null){const ended=new Promise(r=>child.once('exit',r));child.kill();await ended;}fs.rmSync(base,{recursive:true,force:true});}
});
