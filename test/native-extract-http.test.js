'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('fs');const os=require('os');const path=require('path');const crypto=require('crypto');const {spawn,spawnSync}=require('child_process');
const bin=path.join(__dirname,'..','core','target','release',process.platform==='win32'?'pgcore.exe':'pgcore');
test('service extracts scanned text files in the background and on demand',async()=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'pg-native-extract-http-'));let child;
 try{
  const legacy=path.join(base,'legacy');fs.mkdirSync(legacy);fs.writeFileSync(path.join(legacy,'db.json'),JSON.stringify({version:1,documents:[]}));
  const data=path.join(base,'native');const imported=spawnSync(bin,['native-import','--source',legacy,'--output',data],{encoding:'utf8',timeout:120000,killSignal:'SIGKILL'});assert.equal(imported.status,0,imported.stderr);
  const root=path.join(base,'watched');fs.mkdirSync(root);
  fs.writeFileSync(path.join(root,'meter.txt'),'عداد الكهرباء الذكي يقرأ شهريا');
  const token=crypto.randomBytes(32).toString('hex');const tokenFile=path.join(base,'token');fs.writeFileSync(tokenFile,token);
  const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
  child=spawn(bin,['native-serve','--data-dir',data,'--token-file',tokenFile,'--root',root,'--allow-write'],{stdio:['ignore','pipe','pipe']});
  const url=await new Promise((resolve,reject)=>{let out='';let err='';const timer=setTimeout(()=>reject(new Error('startup timed out '+err)),10000);child.stderr.on('data',d=>{err+=d;});child.once('error',e=>{clearTimeout(timer);reject(e);});child.once('exit',c=>{clearTimeout(timer);reject(new Error('exited '+c+' '+err));});child.stdout.on('data',d=>{out+=d;if(out.includes('\n')){clearTimeout(timer);resolve('http://'+JSON.parse(out.trim()).address);}});});
  // The startup scan leaves text pending; the background extractor then makes the file searchable.
  let hits;const deadline=Date.now()+20000;
  while(Date.now()<deadline){hits=await(await fetch(url+'/api/text-search?q='+encodeURIComponent('الكهرباء'),{headers})).json();if(hits.hits&&hits.hits.length===1)break;await new Promise(r=>setTimeout(r,150));}
  assert.equal(hits.hits.length,1,'background extraction after a scan makes a text file content-searchable');
  let docs=await(await fetch(url+'/api/docs?q=meter',{headers})).json();
  assert.equal(docs.documents[0].textSource,'native-text');
  assert.ok(docs.documents[0].textLen>0);
  // A file added later is picked up after a requested scan, and the on-demand route answers a click.
  fs.writeFileSync(path.join(root,'warranty.txt'),'شروط الضمان والاستبدال');
  const scan=await fetch(url+'/api/scan',{method:'POST',headers,body:'{}'});assert.equal(scan.status,202);
  let doc;const dl2=Date.now()+15000;
  while(Date.now()<dl2){const list=await(await fetch(url+'/api/docs?q=warranty',{headers})).json();doc=(list.documents||[]).find(d=>d.name==='warranty.txt');if(doc)break;await new Promise(r=>setTimeout(r,150));}
  assert.ok(doc,'the scanned file is listed');
  const r=await fetch(url+'/api/docs/'+doc.id+'/extract',{method:'POST',headers,body:'{}'});assert.equal(r.status,200);
  const body=await r.json();assert.equal(body.ok,true);assert.equal(body.document.textSource,'native-text');assert.ok(body.document.textLen>0);
  assert.equal((await fetch(url+'/api/docs/doc_nope/extract',{method:'POST',headers,body:'{}'})).status,404);
  const words=await(await fetch(url+'/api/text-search?q='+encodeURIComponent('الضمان'),{headers})).json();
  assert.equal(words.hits.length,1,'on-demand extraction populates the content index');
 }finally{if(child && child.exitCode===null){const ended=new Promise(r=>child.once('exit',r));child.kill();await ended;}fs.rmSync(base,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
});
