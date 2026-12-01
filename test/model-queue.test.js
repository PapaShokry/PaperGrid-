'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('fs');const os=require('os');const path=require('path');const http=require('http');const {spawn,spawnSync}=require('child_process');
const bin=path.join(__dirname,'..','core','target','release',process.platform==='win32'?'pgcore.exe':'pgcore');
const ok=(...args)=>{const r=spawnSync(bin,args,{ encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' });assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);};
test('model queue CLI runs OCR, summary and embedding jobs one at a time against a local provider',async()=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'pg-queue-'));
 let active=0,maxActive=0;const seen=[];
 const server=http.createServer((req,res)=>{active++;maxActive=Math.max(maxActive,active);let b='';req.on('data',d=>b+=d);req.on('end',()=>{
  seen.push(req.url);const j=JSON.parse(b);
  setTimeout(()=>{active--;res.setHeader('Content-Type','application/json');
   if(req.url==='/api/embed')res.end(JSON.stringify({embeddings:[[1,2,3]]}));
   else res.end(JSON.stringify({message:{content:j.messages[0].images?'نص من الصورة':'ملخص'}}));},60);});});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 try{
  const png=Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,13,10,26,10]),Buffer.alloc(40)]);
  const img=path.join(base,'مسح.png');fs.writeFileSync(img,png);
  const data=path.join(base,'data');
  const put=(name,obj)=>{const f=path.join(base,name);fs.writeFileSync(f,JSON.stringify(obj));return f;};
  const cfg=put('providers.json',{ocr:'o',summary:'o',embedding:'o',providers:[{id:'o',kind:'ollama',baseUrl:`http://127.0.0.1:${server.address().port}`,model:'m'}]});
  const a=ok('queue-enqueue','--data-dir',data,'--kind','ocr','--input-file',put('a.json',{path:img})).id;
  const b=ok('queue-enqueue','--data-dir',data,'--kind','summary','--input-file',put('b.json',{text:'مستند'})).id;
  const c=ok('queue-enqueue','--data-dir',data,'--kind','embedding','--dedupe','e1','--input-file',put('c.json',{text:'hi'})).id;
  assert.equal(ok('queue-enqueue','--data-dir',data,'--kind','embedding','--dedupe','e1','--input-file',put('c.json',{text:'hi'})).id,c);
  const r=await runChild(['queue-run','--data-dir',data,'--providers',cfg]);
  assert.equal(r.code,0);assert.equal(JSON.parse(r.o).done,3);
  assert.equal(maxActive,1,'one provider call at a time');
  assert.equal(ok('queue-job','--data-dir',data,'--id',String(a)).result.text,'نص من الصورة');
  assert.equal(ok('queue-job','--data-dir',data,'--id',String(b)).result.summary,'ملخص');
  assert.deepEqual(ok('queue-job','--data-dir',data,'--id',String(c)).result.vector,[1,2,3]);
 }finally{server.close();if(server.closeAllConnections)server.closeAllConnections();fs.rmSync(base,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
});

const runChild=(args,ms=60000)=>new Promise((res,rej)=>{const p=spawn(bin,args,{timeout:120000,killSignal:'SIGKILL'});let o='',e='';const t=setTimeout(()=>{p.kill('SIGKILL');rej(new Error('child timed out: '+args[0]));},ms);p.stdout.on('data',d=>o+=d);p.stderr.on('data',d=>e+=d);p.on('error',err=>{clearTimeout(t);rej(err);});p.on('close',code=>{clearTimeout(t);res({code,o,e});});});
const okAsync=async(...args)=>{const r=await runChild(args);assert.equal(r.code,0,r.e);return JSON.parse(r.o);};
test('queue results are applied to the native library through Storage and refused after the document changes',async()=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'pg-queue-apply-'));
 const server=http.createServer((req,res)=>{let b='';req.on('data',d=>b+=d);req.on('end',()=>{res.setHeader('Content-Type','application/json');
  res.end(req.url==='/api/embed'?JSON.stringify({embeddings:[[0.25,0.5]]}):JSON.stringify({message:{content:'ملخص التقرير'}}));});});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 try{
  const root=path.join(base,'files');fs.mkdirSync(root);const a=path.join(root,'تقرير.txt');fs.writeFileSync(a,'النص الأول');
  const legacy=path.join(base,'legacy');fs.mkdirSync(legacy);fs.writeFileSync(path.join(legacy,'db.json'),JSON.stringify({version:1,documents:[{id:'doc-1',path:a,name:'تقرير.txt',versions:[{n:1,sha256:'old'}]}]}));
  const data=path.join(base,'native');ok('native-import','--source',legacy,'--output',data);
  ok('native-scan','--data-dir',data,'--root',root);ok('native-extract','--data-dir',data,'--path',a);
  const cfg=path.join(base,'p.json');fs.writeFileSync(cfg,JSON.stringify({summary:'o',embedding:'o',providers:[{id:'o',kind:'ollama',baseUrl:`http://127.0.0.1:${server.address().port}`,model:'m'}]}));
  const txt=path.join(base,'t.txt');fs.writeFileSync(txt,'النص الأول');
  const s1=ok('queue-enqueue-doc','--data-dir',data,'--id','doc-1','--kind','summary','--text-file',txt).id;
  assert.equal(ok('queue-enqueue-doc','--data-dir',data,'--id','doc-1','--kind','summary','--text-file',txt).id,s1,'same content, same job');
  ok('queue-enqueue-doc','--data-dir',data,'--id','doc-1','--kind','embedding','--text-file',txt);
  // the document changes after the jobs were queued: results must be refused, not applied to new content
  fs.writeFileSync(a,'نص مختلف تماما');ok('native-scan','--data-dir',data,'--root',root);ok('native-extract','--data-dir',data,'--path',a);
  const st=await okAsync('queue-pump','--data-dir',data,'--providers',cfg);assert.equal(st.done,2);
  const doc=ok('native-get','--data-dir',data,'--id','doc-1').document;
  assert.equal(doc.summary,undefined,'stale summary must not be applied');
  // fresh jobs for the new content apply
  ok('queue-enqueue-doc','--data-dir',data,'--id','doc-1','--kind','summary','--text-file',txt);
  await okAsync('queue-pump','--data-dir',data,'--providers',cfg);
  assert.equal(ok('native-get','--data-dir',data,'--id','doc-1').document.summary,'ملخص التقرير');
 }finally{server.close();if(server.closeAllConnections)server.closeAllConnections();fs.rmSync(base,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
});
