'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('fs');const os=require('os');const path=require('path');const http=require('http');const {spawn,spawnSync}=require('child_process');
const bin=path.join(__dirname,'..','core','target','release',process.platform==='win32'?'pgcore.exe':'pgcore');
const ok=(...args)=>{const r=spawnSync(bin,args,{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);};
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
  const r=await new Promise(res=>{const p=spawn(bin,['queue-run','--data-dir',data,'--providers',cfg],{encoding:'utf8'});let o='';p.stdout.on('data',d=>o+=d);p.on('close',code=>res({code,o}));});
  assert.equal(r.code,0);assert.equal(JSON.parse(r.o).done,3);
  assert.equal(maxActive,1,'one provider call at a time');
  assert.equal(ok('queue-job','--data-dir',data,'--id',String(a)).result.text,'نص من الصورة');
  assert.equal(ok('queue-job','--data-dir',data,'--id',String(b)).result.summary,'ملخص');
  assert.deepEqual(ok('queue-job','--data-dir',data,'--id',String(c)).result.vector,[1,2,3]);
 }finally{server.close();fs.rmSync(base,{recursive:true,force:true});}
});
