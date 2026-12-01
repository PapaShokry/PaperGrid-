'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('fs');const os=require('os');const path=require('path');const crypto=require('crypto');const {spawn,spawnSync}=require('child_process');
const {minimalPdf}=require('./helpers/office-fixtures');
const bin=path.join(__dirname,'..','core','target','release',process.platform==='win32'?'pgcore.exe':'pgcore');
const PNG=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64');
test('with no AI or OCR configured the app indexes and searches, and files that need OCR or AI say so',async()=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'pg-indexing-'));let child;
 try{
  const legacy=path.join(base,'legacy');fs.mkdirSync(legacy);fs.writeFileSync(path.join(legacy,'db.json'),JSON.stringify({version:1,documents:[]}));
  const data=path.join(base,'native');const imp=spawnSync(bin,['native-import','--source',legacy,'--output',data],{encoding:'utf8',timeout:120000,killSignal:'SIGKILL'});assert.equal(imp.status,0,imp.stderr);
  const root=path.join(base,'watched');fs.mkdirSync(root);
  fs.writeFileSync(path.join(root,'notes.txt'),'Quarterly budget review for the Cairo office with plenty of words in it.');
  fs.writeFileSync(path.join(root,'scan.png'),PNG);
  fs.writeFileSync(path.join(root,'invoice.pdf'),minimalPdf('Invoice number 12345 for November services rendered under the master agreement signed earlier this year '.repeat(2)));
  const token=crypto.randomBytes(32).toString('hex');const tokenFile=path.join(base,'token');fs.writeFileSync(tokenFile,token);
  const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
  child=spawn(bin,['native-serve','--data-dir',data,'--token-file',tokenFile,'--root',root,'--allow-write'],{stdio:['ignore','pipe','pipe']});
  const url=await new Promise((resolve,reject)=>{let out='';let err='';const timer=setTimeout(()=>reject(new Error('startup timed out '+err)),45000);child.stderr.on('data',d=>{err+=d;});child.once('error',e=>{clearTimeout(timer);reject(e);});child.once('exit',c=>{clearTimeout(timer);reject(new Error('exited '+c+' '+err));});child.stdout.on('data',d=>{out+=d;if(out.includes('\n')){clearTimeout(timer);resolve('http://'+JSON.parse(out.trim()).address);}});});
  const get=async p=>(await fetch(url+p,{headers})).json();
  const until=async(fn,ms=30000)=>{const dl=Date.now()+ms;let v;while(Date.now()<dl){v=await fn();if(v)return v;await new Promise(r=>setTimeout(r,200));}return v;};
  let st=await until(async()=>{const s=await get('/api/indexing/status');return s.text&&s.text.pending===0&&s.ocr&&s.ocr.pending>=1?s:null;});
  assert.ok(st,'status settles with text indexed and the image waiting for OCR');
  assert.equal(st.usableWithoutModels,true);assert.equal(st.ocr.mode,'ask');assert.equal(st.ocr.available,false);assert.equal(st.ai.available,false);assert.equal(st.embedding.pending,0,'no embeddings queue when the embedding model is off');
  const hits=await get('/api/text-search?q=Cairo');assert.equal(hits.hits.length,1,'text search works with no models');
  const docs=await get('/api/docs');const png=docs.documents.find(d=>d.name==='scan.png');const txt=docs.documents.find(d=>d.name==='notes.txt');const pdf=docs.documents.find(d=>d.name==='invoice.pdf');
  const n=await get('/api/docs/'+png.id+'/needs');assert.equal(n.needs.ocr,true);assert.equal(n.prompts[0].kind,'ocr');assert.equal(n.prompts[0].available,false);assert.match(n.prompts[0].message,/needs OCR/);
  const t=await get('/api/docs/'+txt.id+'/needs');assert.equal(t.needs.ocr,false);assert.equal(t.needs.ai,true);assert.match(t.prompts[0].message,/AI is needed to summarize/);
  const p=await get('/api/docs/'+pdf.id+'/needs');assert.equal(p.needs.ocr,false,'a PDF with a text layer does not need OCR');
  const list=await get('/api/indexing/needs?kind=ocr');assert.ok(list.items.some(i=>i.id===png.id)&&!list.items.some(i=>i.id===pdf.id));
  assert.equal((await fetch(url+'/api/docs/missing-id/needs',{headers})).status,404);
  // Asking for OCR with no provider fails with a clear message and nothing breaks.
  const run=await fetch(url+'/api/docs/'+png.id+'/ocr',{method:'POST',headers,body:'{}'});assert.ok(run.status>=400&&run.status<500);
  assert.equal((await fetch(url+'/api/health',{headers})).status,200);
  // Modes validate and "off" hides the prompt.
  let bad=await fetch(url+'/api/settings',{method:'PATCH',headers,body:JSON.stringify({indexing:{ocr:'always'}})});assert.equal(bad.status,400);
  const cur=await get('/api/settings');
  const ok=await fetch(url+'/api/settings',{method:'PATCH',headers,body:JSON.stringify({revision:cur.revision,indexing:{ocr:'off'}})});assert.equal(ok.status,200);
  const off=await get('/api/docs/'+png.id+'/needs');assert.equal(off.prompts.length,0);assert.equal((await get('/api/indexing/status')).ocr.mode,'off');
 }finally{if(child && child.exitCode===null){const ended=new Promise(r=>child.once('exit',r));child.kill();await ended;}fs.rmSync(base,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
});
