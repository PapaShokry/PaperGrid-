'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('fs');const os=require('os');const path=require('path');const crypto=require('crypto');const {spawn,spawnSync}=require('child_process');
const bin=path.join(__dirname,'..','core','target','release',process.platform==='win32'?'pgcore.exe':'pgcore');
test('a stuck PDF parser is killed within the limit and the service keeps answering',async()=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'pg-extract-hang-'));let child;
 try{
  const legacy=path.join(base,'legacy');fs.mkdirSync(legacy);fs.writeFileSync(path.join(legacy,'db.json'),JSON.stringify({version:1,documents:[]}));
  const data=path.join(base,'native');const imp=spawnSync(bin,['native-import','--source',legacy,'--output',data],{encoding:'utf8',timeout:120000,killSignal:'SIGKILL'});assert.equal(imp.status,0,imp.stderr);
  const root=path.join(base,'watched');fs.mkdirSync(root);
  fs.writeFileSync(path.join(root,'stuck.pdf'),'%PDF-1.4\nnot really');
  fs.writeFileSync(path.join(root,'plain.txt'),'ordinary searchable words');
  const token=crypto.randomBytes(32).toString('hex');const tokenFile=path.join(base,'token');fs.writeFileSync(tokenFile,token);
  const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
  child=spawn(bin,['native-serve','--data-dir',data,'--token-file',tokenFile,'--root',root,'--allow-write'],{stdio:['ignore','pipe','pipe'],env:{...process.env,PAPERGRID_TEST_EXTRACT_HANG:'1',PAPERGRID_AUTO_EXTRACT_WAIT_SECS:'2'}});
  const url=await new Promise((resolve,reject)=>{let out='';let err='';const timer=setTimeout(()=>reject(new Error('startup timed out '+err)),45000);child.stderr.on('data',d=>{err+=d;});child.once('error',e=>{clearTimeout(timer);reject(e);});child.once('exit',c=>{clearTimeout(timer);reject(new Error('exited '+c+' '+err));});child.stdout.on('data',d=>{out+=d;if(out.includes('\n')){clearTimeout(timer);resolve('http://'+JSON.parse(out.trim()).address);}});});
  // While the stuck parser runs, the service must keep answering quickly.
  let worst=0;const end=Date.now()+5000;
  while(Date.now()<end){const t=Date.now();const r=await fetch(url+'/api/health',{headers});assert.equal(r.status,200);worst=Math.max(worst,Date.now()-t);await new Promise(r=>setTimeout(r,100));}
  assert.ok(worst<1500,'service stayed responsive during the hung parse, worst '+worst+' ms');
  // The text file was extracted, the stuck PDF was parked unextracted.
  let hits;const dl=Date.now()+15000;
  while(Date.now()<dl){hits=await(await fetch(url+'/api/text-search?q=searchable',{headers})).json();if(hits.hits&&hits.hits.length===1)break;await new Promise(r=>setTimeout(r,150));}
  assert.equal(hits.hits.length,1);
  const docs=await(await fetch(url+'/api/docs?q=stuck',{headers})).json();
  assert.equal(docs.documents[0].textSource,'pending');
 }finally{if(child && child.exitCode===null){const ended=new Promise(r=>child.once('exit',r));child.kill();await ended;}fs.rmSync(base,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
});
