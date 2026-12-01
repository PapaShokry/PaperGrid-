//! Read-only stdio MCP over the native SQLite document store. No network listener.
use serde_json::{json,Value};
use std::io::{BufRead,Write};
type R<T>=Result<T,Box<dyn std::error::Error>>;
fn tools()->Value{json!([
 {"name":"search_documents","description":"Search documents by name, path, notes and summary (including native edits) and by extracted text. Words match as prefixes; Arabic is matched loosely. Content matches carry a snippet with [brackets] around the match.","inputSchema":{"type":"object","properties":{"query":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":200}},"required":["query"]}},
 {"name":"get_document","description":"Read a document metadata record and its native revision.","inputSchema":{"type":"object","properties":{"id":{"type":"string"}},"required":["id"]}},
 {"name":"get_status","description":"Read imported library counts and integrity status.","inputSchema":{"type":"object","properties":{}}}
])}
/// Metadata matches first, then documents whose extracted text matches; content matches carry a snippet.
fn search_with_content(lib:&crate::storage::Storage,q:&str,limit:usize)->R<Value>{
 let mut res=lib.search(q,0,limit)?;
 // Content search needs the parity connection; if it cannot open, metadata results still answer.
 let Ok(parity)=crate::native_parity::Parity::open(lib.dir()) else{return Ok(res)};
 let hits=parity.text_hits(q);
 if hits.is_empty(){return Ok(res);}
 let mut docs=res["documents"].as_array().cloned().unwrap_or_default();
 let mut total=res["total"].as_u64().unwrap_or(0);
 let mut seen:std::collections::HashSet<String>=docs.iter().filter_map(|d|d["document"]["path"].as_str().map(str::to_string)).collect();
 for d in docs.iter_mut(){ if let Some(sn)=d["document"]["path"].as_str().and_then(|p|hits.get(p)).map(|x|x.clone()){d["snippet"]=json!(sn);} }
 // Metadata matches beyond the page limit are not listed, so a path counted there may repeat: keep the count honest by only adding unseen paths.
 for (doc,rev) in parity.documents()?{
  if doc["missing"]==true||doc["trashed"]==true{continue;}
  let Some(path)=doc["path"].as_str() else{continue};
  let Some(sn)=hits.get(path) else{continue};
  if seen.contains(path){continue;}
  seen.insert(path.to_string());total+=1;
  if docs.len()<limit{docs.push(json!({"document":doc,"revision":rev,"snippet":sn}));}
 }
 res["documents"]=json!(docs);res["total"]=json!(total);
 Ok(res)
}
pub fn handle(lib:&crate::storage::Storage,msg:&Value)->Option<Value>{
 let id=msg.get("id")?.clone();
 let ok=|v:Value|Some(json!({"jsonrpc":"2.0","id":id,"result":v}));
 let err=|code:i64,message:&str|Some(json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}));
 if msg["jsonrpc"]!="2.0"{return err(-32600,"Invalid request");}
 match msg["method"].as_str().unwrap_or(""){
  "initialize"=>{
   let version=msg["params"]["protocolVersion"].as_str().unwrap_or("2025-03-26");
   let version=if ["2024-11-05","2025-03-26","2025-06-18"].contains(&version){version}else{"2025-03-26"};
   ok(json!({"protocolVersion":version,"capabilities":{"tools":{}},"serverInfo":{"name":"papergrid-native","version":env!("CARGO_PKG_VERSION")}}))
  },
  "ping"=>ok(json!({})),
  "tools/list"=>ok(json!({"tools":tools()})),
  "tools/call"=>{
   let a=&msg["params"]["arguments"];
   let result=match msg["params"]["name"].as_str().unwrap_or(""){
    "search_documents"=>match a["query"].as_str(){Some(q)=>search_with_content(lib,q,a["limit"].as_u64().unwrap_or(20).clamp(1,200) as usize),None=>return err(-32602,"query is required")},
    "get_document"=>match a["id"].as_str(){Some(id)=>lib.document(id),None=>return err(-32602,"id is required")},
    "get_status"=>lib.status(),
    _=>return err(-32602,"Unknown tool")
   };
   match result{
    Ok(v)=>ok(json!({"content":[{"type":"text","text":v.to_string()}]})),
    Err(_)=>ok(json!({"isError":true,"content":[{"type":"text","text":"resource unavailable"}]}))
   }
  },
  _=>err(-32601,"Method not found")
 }
}
pub fn serve(lib:crate::storage::Storage)->R<()> {
 let stdin=std::io::stdin();let mut input=stdin.lock();let mut out=std::io::stdout().lock();
 loop{
  // Bound input allocation even when a client sends no newline.
  let mut bytes=Vec::new();let mut oversized=false;
  loop{
   let buf=input.fill_buf()?;
   if buf.is_empty(){break;}
   let n=buf.iter().position(|b|*b==b'\n').map_or(buf.len(),|n|n+1);
   if bytes.len()+n>1024*1024{oversized=true;}else if !oversized{bytes.extend_from_slice(&buf[..n]);}
   let end=buf[n-1]==b'\n';input.consume(n);if end{break;}
  }
  if bytes.is_empty()&&!oversized{break;}
  let reply=if oversized{Some(json!({"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"message exceeds 1 MiB"}}))}
  else{match serde_json::from_slice::<Value>(&bytes){Ok(msg)=>handle(&lib,&msg),Err(_)=>Some(json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}))}};
  if let Some(reply)=reply{writeln!(out,"{reply}")?;out.flush()?;}
 }
 Ok(())
}
