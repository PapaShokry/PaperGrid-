'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('fs');const path=require('path');const os=require('os');const {spawnSync}=require('child_process');
const bin=path.join(__dirname,'..','core','target','release',process.platform==='win32'?'pgcore.exe':'pgcore');
test('native SQLite stdio MCP initializes, searches Arabic metadata, reads versions and exposes no writes',()=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'pg-native-mcp-'));
 try{
  const source=path.join(base,'legacy');fs.mkdirSync(source);fs.writeFileSync(path.join(source,'db.json'),JSON.stringify({version:1,documents:[{id:'a',name:'تقرير سنوي.txt',versions:[{n:1}]}]}));
  const data=path.join(base,'native');const imported=spawnSync(bin,['native-import','--source',source,'--output',data],{ encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' });assert.equal(imported.status,0,imported.stderr);
  const messages=[
   {jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26'}},
   {jsonrpc:'2.0',method:'notifications/initialized'},
   {jsonrpc:'2.0',id:2,method:'tools/list'},
   {jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'search_documents',arguments:{query:'تَقْرِير'}}},
   {jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'get_document',arguments:{id:'a'}}},
   {jsonrpc:'2.0',id:5,method:'tools/call',params:{name:'delete_document',arguments:{id:'a'}}},
   {jsonrpc:'2.0',id:6,method:'tools/call',params:{name:'get_status',arguments:{}}}
  ];
  const input=messages.map(m=>JSON.stringify(m)).join('\n')+'\n{invalid\n';
  const r=spawnSync(bin,['native-mcp','--data-dir',data],{input,encoding:'utf8',timeout:10000});assert.equal(r.status,0,r.stderr);
  const replies=r.stdout.trim().split('\n').map(s=>JSON.parse(s));assert.equal(replies.length,7,'notifications and process exit print no extra stdout');
  assert.equal(replies[0].result.serverInfo.name,'papergrid-native');
  assert.deepEqual(replies[1].result.tools.map(t=>t.name),['search_documents','get_document','get_status']);
  assert.equal(JSON.parse(replies[2].result.content[0].text).documents[0].document.id,'a');
  assert.equal(JSON.parse(replies[3].result.content[0].text).document.versions.length,1);
  assert.equal(replies[4].error.code,-32602);assert.equal(JSON.parse(replies[5].result.content[0].text).engine,'rust');assert.equal(replies[6].error.code,-32700);
  const large=spawnSync(bin,['native-mcp','--data-dir',data],{input:'x'.repeat(1024*1024+1)+'\n',encoding:'utf8',timeout:10000});assert.equal(large.status,0);assert.equal(JSON.parse(large.stdout).error.code,-32600);
 }finally{fs.rmSync(base,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
});
