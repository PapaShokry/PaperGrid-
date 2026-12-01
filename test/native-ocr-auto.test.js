'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('fs');const os=require('os');const path=require('path');const crypto=require('crypto');const http=require('http');const {spawn,spawnSync}=require('child_process');
const bin=path.join(__dirname,'..','core','target','release',process.platform==='win32'?'pgcore.exe':'pgcore');
const PNG=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64');
const AR='فاتورة الكهرباء لشهر نوفمبر';
test('OCR runs only on request in ask mode, runs by itself in auto mode, and the Arabic text becomes searchable',async()=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'pg-ocr-auto-'));let child;let mock;let calls=0;
 try{
  mock=http.createServer((req,res)=>{let b='';req.on('data',d=>b+=d);req.on('end',()=>{calls++;res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{message:{content:AR}}]}));});});
  await new Promise(r=>mock.listen(0,'127.0.0.1',r));const mockUrl='http://127.0.0.1:'+mock.address().port+'/v1';
  const legacy=path.join(base,'legacy');fs.mkdirSync(legacy);fs.writeFileSync(path.join(legacy,'db.json'),JSON.stringify({version:1,documents:[]}));
  const data=path.join(base,'native');const imp=spawnSync(bin,['native-import','--source',legacy,'--output',data],{encoding:'utf8',timeout:120000,killSignal:'SIGKILL'});assert.equal(imp.status,0,imp.stderr);
  const root=path.join(base,'watched');fs.mkdirSync(root);fs.writeFileSync(path.join(root,'bill1.png'),PNG);
  const token=crypto.randomBytes(32).toString('hex');const tokenFile=path.join(base,'token');fs.writeFileSync(tokenFile,token);
  const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
  child=spawn(bin,['native-serve','--data-dir',data,'--token-file',tokenFile,'--root',root,'--allow-write'],{stdio:['ignore','pipe','pipe']});
  const url=await new Promise((resolve,reject)=>{let out='';let err='';const timer=setTimeout(()=>reject(new Error('startup timed out '+err)),45000);child.stderr.on('data',d=>{err+=d;});child.once('error',e=>{clearTimeout(timer);reject(e);});child.once('exit',c=>{clearTimeout(timer);reject(new Error('exited '+c+' '+err));});child.stdout.on('data',d=>{out+=d;if(out.includes('\n')){clearTimeout(timer);resolve('http://'+JSON.parse(out.trim()).address);}});});
  const get=async p=>(await fetch(url+p,{headers})).json();
  const until=async(fn,ms=30000)=>{const dl=Date.now()+ms;let v;while(Date.now()<dl){v=await fn();if(v)return v;await new Promise(r=>setTimeout(r,200));}return v;};
  const patch=async body=>{const cur=await get('/api/settings');const r=await fetch(url+'/api/settings',{method:'PATCH',headers,body:JSON.stringify({revision:cur.revision,...body})});assert.equal(r.status,200,await r.text());};
  assert.ok(await until(async()=>(await get('/api/docs')).documents.length===1));
  // Vision model on, mode "ask": nothing runs by itself.
  await patch({vlm:{enabled:true,baseUrl:mockUrl,model:'m'}});
  await new Promise(r=>setTimeout(r,12000));
  assert.equal(calls,0,'ask mode never calls the model without a click');
  const st=await get('/api/indexing/status');assert.equal(st.ocr.pending,1);assert.equal(st.ocr.available,true);
  const d1=(await get('/api/docs')).documents[0];
  const n=await get('/api/docs/'+d1.id+'/needs');assert.equal(n.prompts[0].available,true);assert.equal(n.prompts[0].action,'/api/batch/ocr');
  // A click runs OCR and the Arabic text is searchable; the needs flag clears.
  const run=await fetch(url+'/api/docs/'+d1.id+'/ocr',{method:'POST',headers,body:'{}'});assert.equal(run.status,200,await run.text());assert.equal(calls,1);
  assert.ok(await until(async()=>(await get('/api/text-search?q='+encodeURIComponent('الكهرباء'))).hits.length===1),'Arabic OCR text is searchable');
  assert.equal((await get('/api/docs/'+d1.id+'/needs')).needs.ocr,false);
  // Auto mode picks up a new image without a click.
  await patch({indexing:{ocr:'auto'}});
  fs.writeFileSync(path.join(root,'bill2.png'),Buffer.concat([PNG,Buffer.from([0])]));
  const scan=await fetch(url+'/api/scan',{method:'POST',headers,body:'{}'});assert.ok(scan.status<300);
  assert.ok(await until(async()=>calls>=2,40000),'auto mode runs OCR for the new image');
  assert.ok(await until(async()=>(await get('/api/indexing/status')).ocr.pending===0,40000));
  mock.close();
 }finally{if(mock)mock.close();if(child && child.exitCode===null){const ended=new Promise(r=>child.once('exit',r));child.kill();await ended;}fs.rmSync(base,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
});
