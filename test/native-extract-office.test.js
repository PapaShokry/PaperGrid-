'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('fs');const os=require('os');const path=require('path');const crypto=require('crypto');const {spawn,spawnSync}=require('child_process');
const {storedZip,minimalPdf}=require('./helpers/office-fixtures');
const bin=path.join(__dirname,'..','core','target','release',process.platform==='win32'?'pgcore.exe':'pgcore');
test('real PDF and docx are extracted through the child path, searchable, and on-demand extract does not block',async()=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'pg-extract-office-'));let child;
 try{
  const legacy=path.join(base,'legacy');fs.mkdirSync(legacy);fs.writeFileSync(path.join(legacy,'db.json'),JSON.stringify({version:1,documents:[]}));
  const data=path.join(base,'native');const imp=spawnSync(bin,['native-import','--source',legacy,'--output',data],{encoding:'utf8',timeout:120000,killSignal:'SIGKILL'});assert.equal(imp.status,0,imp.stderr);
  const root=path.join(base,'watched');fs.mkdirSync(root);
  fs.writeFileSync(path.join(root,'invoice.pdf'),minimalPdf('Invoice number 12345 for November services rendered under the master agreement signed earlier this year '.repeat(2)));
  fs.writeFileSync(path.join(root,'lease.docx'),storedZip([['word/document.xml','<?xml version="1.0"?><w:document xmlns:w="w"><w:body><w:p><w:r><w:t>عقد إيجار شقة</w:t></w:r><w:r><w:t xml:space="preserve"> Lease agreement</w:t></w:r></w:p></w:body></w:document>']]));
  const token=crypto.randomBytes(32).toString('hex');const tokenFile=path.join(base,'token');fs.writeFileSync(tokenFile,token);
  const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
  child=spawn(bin,['native-serve','--data-dir',data,'--token-file',tokenFile,'--root',root,'--allow-write'],{stdio:['ignore','pipe','pipe']});
  const url=await new Promise((resolve,reject)=>{let out='';let err='';const timer=setTimeout(()=>reject(new Error('startup timed out '+err)),45000);child.stderr.on('data',d=>{err+=d;});child.once('error',e=>{clearTimeout(timer);reject(e);});child.once('exit',c=>{clearTimeout(timer);reject(new Error('exited '+c+' '+err));});child.stdout.on('data',d=>{out+=d;if(out.includes('\n')){clearTimeout(timer);resolve('http://'+JSON.parse(out.trim()).address);}});});
  const find=async q=>{const dl=Date.now()+30000;let h;while(Date.now()<dl){h=await(await fetch(url+'/api/text-search?q='+encodeURIComponent(q),{headers})).json();if(h.hits&&h.hits.length===1)return h;await new Promise(r=>setTimeout(r,200));}return h;};
  assert.equal((await find('إيجار')).hits.length,1,'docx Arabic text is content-searchable after background extraction');
  assert.equal((await find('November')).hits.length,1,'text PDF is content-searchable after background extraction');
  const docs=await(await fetch(url+'/api/docs?q=invoice',{headers})).json();
  const pdf=docs.documents.find(d=>d.name==='invoice.pdf');
  assert.equal(pdf.textSource,'native-pdf');
  // On-demand extract of a PDF replies when the child result is committed, and the service answers meanwhile.
  const pending=fetch(url+'/api/docs/'+pdf.id+'/extract',{method:'POST',headers,body:'{}'});
  const health=await fetch(url+'/api/health',{headers});assert.equal(health.status,200);
  const r=await pending;assert.equal(r.status,200);
  const body=await r.json();assert.equal(body.ok,true);assert.equal(body.textSource,'native-pdf');
 }finally{if(child && child.exitCode===null){const ended=new Promise(r=>child.once('exit',r));child.kill();await ended;}fs.rmSync(base,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
});
