'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('fs');const os=require('os');const path=require('path');const crypto=require('crypto');const {spawn,spawnSync}=require('child_process');
const bin=path.join(__dirname,'..','core','target','release',process.platform==='win32'?'pgcore.exe':'pgcore');
test('Rust SQLite HTTP service defaults read-only; explicit edits preserve revisions and search current metadata',async()=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'pg-native-http-'));let child;
 try{
  const legacy=path.join(base,'legacy');fs.mkdirSync(legacy);fs.writeFileSync(path.join(legacy,'db.json'),JSON.stringify({version:1,documents:[{id:'a',name:'تقرير.txt',notes:'old',versions:[{n:1}]}]}));
  const data=path.join(base,'native');const imported=spawnSync(bin,['native-import','--source',legacy,'--output',data],{ encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' });assert.equal(imported.status,0,imported.stderr);
  const root=path.join(base,'watched');fs.mkdirSync(root);
  const token=crypto.randomBytes(32).toString('hex');const tokenFile=path.join(base,'token');fs.writeFileSync(tokenFile,token);
  const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
  const start=async write=>{
   child=spawn(bin,['native-serve','--data-dir',data,'--token-file',tokenFile,'--root',root,...(write?['--allow-write']:[])],{stdio:['ignore','pipe','pipe']});
   return new Promise((resolve,reject)=>{let out='';let err='';const timer=setTimeout(()=>reject(new Error('startup timed out '+err)),10000);child.stderr.on('data',d=>{err+=d;});child.once('error',e=>{clearTimeout(timer);reject(e);});child.once('exit',c=>{clearTimeout(timer);reject(new Error('exited '+c+' '+err));});child.stdout.on('data',d=>{out+=d;if(out.includes('\n')){clearTimeout(timer);resolve('http://'+JSON.parse(out.trim()).address);}});});
  };
  const stop=async()=>{const ended=new Promise(r=>child.once('exit',r));child.kill();await ended;child=null;};
  let url=await start(false);
  assert.equal((await fetch(url+'/api/status')).status,401);
  const wrongHost=await new Promise((resolve,reject)=>{const req=require('http').get(url+'/api/status',{headers:{...headers,Host:'attacker.invalid'}},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);});
  assert.equal(wrongHost,403);
  assert.equal((await fetch(url+'/api/status',{headers:{...headers,Origin:'https://bad.invalid'}})).status,403);
  const body=JSON.stringify({id:'a',revision:0,patch:{notes:'native edit'}});
  assert.equal((await fetch(url+'/api/doc',{method:'PATCH',headers,body})).status,403);
  await stop();url=await start(true);
  let r=await fetch(url+'/api/doc',{method:'PATCH',headers,body});assert.equal(r.status,200);const edited=await r.json();assert.equal(edited.revision,1);assert.equal(edited.document.notes,'native edit');
  assert.equal((await fetch(url+'/api/doc',{method:'PATCH',headers,body})).status,409);
  const search=await(await fetch(url+'/api/docs?q=native',{headers})).json();assert.equal(search.total,1);assert.equal(search.documents[0].revision,1);
  const old=await(await fetch(url+'/api/docs?q=old',{headers})).json();assert.equal(old.total,0);
  const hist=await(await fetch(url+'/api/history?id=a',{headers})).json();assert.equal(hist.history.length,1);
  // The parity surface serves settings now; it must answer with the redacted view.
  const settingsView=await(await fetch(url+'/api/settings',{headers})).json();assert.equal(settingsView.settings.port,8737);assert.equal(typeof settingsView.secretsSet,'object');
  const mcp=await(await fetch(url+'/mcp',{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_document',arguments:{id:'a'}}})})).json();
  assert.equal(JSON.parse(mcp.result.content[0].text).document.notes,'native edit');
  fs.writeFileSync(path.join(root,'added.txt'),'new file');
  let inventory;const deadline=Date.now()+15000;
  while(Date.now()<deadline){inventory=await(await fetch(url+'/api/inventory',{headers})).json();if(inventory.total===1)break;await new Promise(r=>setTimeout(r,100));}
  assert.equal(inventory.total,1,'watcher and HTTP share one native store');
  const watching=await(await fetch(url+'/api/watch',{headers})).json();assert.equal(watching.enabled,true);
  for(let i=0;i<10;i++)await fetch(url+'/api/status');
  assert.equal((await fetch(url+'/api/status')).status,429);
  assert.equal((await fetch(url+'/api/status',{headers})).status,200,'valid token still works during invalid-request rate limit');
  await stop();
  const log=fs.readFileSync(path.join(data,'native-logs','operations.jsonl'),'utf8');
  assert.ok(log.includes('metadata-edit'));assert.ok(log.includes('rate-limited'));
  assert.equal(log.includes(token),false);assert.equal(log.includes('native edit'),false);assert.equal(log.includes(root),false);
 }finally{if(child && child.exitCode===null){const ended=new Promise(r=>child.once('exit',r));child.kill();await ended;}fs.rmSync(base,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
});
