//! Rust-only SQLite service. Loopback, mandatory auth, read-only unless explicitly enabled.
use serde_json::{json,Value};
use std::{fs,path::Path,io::Write};
use tiny_http::{Header,Method,Response,Server,StatusCode};
type R<T>=Result<T,Box<dyn std::error::Error>>;
/// Paths the parity router answers: the table's own API surface.
fn is_parity_path(path:&str)->bool{
    matches!(path,"/api/settings"|"/api/registries"|"/api/fields"|"/api/views"|"/api/rules"|"/api/rules/test"|"/api/rules/plan"|"/api/schema"|"/api/folders"|"/api/stats"|"/api/export.csv"|"/api/docs")
        || path.starts_with("/api/registries/")||path.starts_with("/api/fields/")||path.starts_with("/api/views/")||path.starts_with("/api/rules/")
}

/// Read a request body with a hard cap, so an oversized body is refused before it is buffered.
fn read_bounded(req:&mut tiny_http::Request,limit:usize)->Option<Vec<u8>>{
    use std::io::Read;
    // A request without a declared length (GET, DELETE) has no body to read.
    let len=match req.body_length(){Some(n)=>n as usize,None=>return Some(Vec::new())};
    if len>limit{return None;}
    let mut bytes=Vec::with_capacity(len);
    let mut limited=Read::take(req.as_reader(),(limit+1) as u64);
    match limited.read_to_end(&mut bytes){Ok(_) if bytes.len()<=limit=>Some(bytes),_=>None}
}

pub fn serve(mut lib:crate::storage::Storage,port:u16,token_file:&Path,allow_write:bool,roots:Vec<std::path::PathBuf>)->R<()> {
    let token=fs::read_to_string(token_file)?;let token=token.trim();
    if token.len()<32 || token.chars().any(char::is_whitespace){return Err("token must have at least 32 non-whitespace bytes".into());}
    let expected=format!("Bearer {token}");
    use notify::{Watcher,RecursiveMode};
    let (tx,rx)=std::sync::mpsc::channel();
    let mut watcher=notify::recommended_watcher(move |event:Result<notify::Event,notify::Error>|{let _=tx.send(event);})?;
    let mut scan_status=Value::Null;
    for root in &roots{watcher.watch(root,RecursiveMode::Recursive)?;}
    if !roots.is_empty(){scan_status=lib.scan(&roots)?;}
    if let Err(e)=lib.log("service-start",200){eprintln!("Operational logging unavailable: {e}");}
    let mut rejected=0u32;let mut reject_window=std::time::Instant::now();
    let mut pending:Option<std::time::Instant>=None;
    let mut last_reconcile=std::time::Instant::now();
    // The parity store (settings, registries, fields, views, rules, the document query) lives in the
    // same library. The data directory is on the command line that started this service.
    let mut parity=crate::native_parity::Parity::open(lib.dir()).ok();
    let server=Server::http(("127.0.0.1",port)).map_err(|e|std::io::Error::other(e.to_string()))?;
    println!("{}",json!({"engine":"rust","storage":"sqlite","address":server.server_addr().to_string(),"readOnly":!allow_write}));std::io::stdout().flush()?;
    loop {
        for event in rx.try_iter(){
            let relevant=match event{Ok(e)=>!matches!(e.kind,notify::EventKind::Access(_)),Err(_)=>true};
            if relevant && pending.is_none(){pending=Some(std::time::Instant::now());}
        }
        if !roots.is_empty() && (pending.map(|t|t.elapsed()>=std::time::Duration::from_millis(250)).unwrap_or(false)||last_reconcile.elapsed()>=std::time::Duration::from_secs(60)){
            scan_status=match lib.scan(&roots){Ok(v)=>v,Err(_)=>json!({"error":"source enumeration failed; last committed inventory retained"})};
            let _=lib.log(if scan_status.get("error").is_some(){"scan-failed"}else{"scan"},if scan_status.get("error").is_some(){500}else{200});
            pending=None;last_reconcile=std::time::Instant::now();
        }
        let mut req=match server.recv_timeout(std::time::Duration::from_millis(100)){Ok(Some(req))=>req,Ok(None)=>continue,Err(e)=>{eprintln!("HTTP accept failed: {e}");std::thread::sleep(std::time::Duration::from_millis(100));continue;}};
        let auth=req.headers().iter().find(|h|h.field.equiv("Authorization")).map(|h|h.value.as_str()).unwrap_or("");
        let host=req.headers().iter().find(|h|h.field.equiv("Host")).map(|h|h.value.as_str()).unwrap_or("");
        let bound_port=server.server_addr().to_ip().map(|a|a.port()).unwrap_or(0);
        let host_ok=host==format!("127.0.0.1:{bound_port}")||host==format!("localhost:{bound_port}");
        let origin=req.headers().iter().any(|h|h.field.equiv("Origin"));
        let (path,query)=req.url().split_once('?').unwrap_or((req.url(),""));let path=path.to_string();
        let params:Vec<_>=form_urlencoded::parse(query.as_bytes()).into_owned().collect();
        let param=|key:&str|params.iter().find(|(k,_)|k==key).map(|(_,v)|v.as_str());
        if reject_window.elapsed()>=std::time::Duration::from_secs(60){rejected=0;reject_window=std::time::Instant::now();}
        let mut content_type="application/json; charset=utf-8".to_string();
        let mut text_body:Option<String>=None;
        let mut event=match path.as_str(){"/api/health"=>"health","/api/status"=>"status","/api/docs"=>"documents","/api/doc"=>"document","/api/history"=>"history","/api/inventory"=>"inventory","/api/watch"=>"watch","/api/text-search"=>"text-search","/mcp"=>"mcp",_=>"unknown-route"};
        let authorized=crate::library::constant_eq(auth.as_bytes(),expected.as_bytes());
        let (code,body)=if !host_ok{event="origin-rejected";(403,json!({"error":"invalid host"}))}
        else if !authorized && rejected>=10 {event="rate-limited";(429,json!({"error":"too many unauthorized requests"}))}
        else if !crate::library::constant_eq(auth.as_bytes(),expected.as_bytes()) {rejected+=1;event="authentication-rejected";(401,json!({"error":"unauthorized"}))}
        else if origin {event="origin-rejected";(403,json!({"error":"browser origins disabled"}))}
        else if is_parity_path(&path) {
            event="parity";
            let method=req.method().as_str().to_string();
            // A GET carries no body, so it is never asked for a content length.
            let payload=if method=="GET"{Some(Vec::new())}else{read_bounded(&mut req,1024*1024)};
            if !allow_write && method!="GET" { (403,json!({"error":"write access disabled"})) }
            else { match payload {
                None => (413,json!({"error":"known body size up to 1 MiB required"})),
                Some(bytes) => match parity.as_mut().and_then(|p|crate::native_parity_http::handle(p,&method,&path,&params,&bytes)) {
                    Some(r) => { if let Some((ct,text))=r.text { content_type=ct; text_body=Some(text); } (r.status,r.body) }
                    None => (404,json!({"error":"route unavailable"}))
                }
            } }
        }
        else if req.method()==&Method::Get {
            let result=match path.as_str(){
                "/api/health"=>Ok(json!({"ok":true,"engine":"rust","storage":"sqlite","readOnly":!allow_write})),
                "/api/status"=>lib.status(),
                "/api/watch"=>Ok(json!({"enabled":!roots.is_empty(),"lastScan":scan_status})),
                "/api/inventory"=>lib.inventory_list(),
                "/api/text-search"=>lib.text_search(param("q").unwrap_or(""),param("limit").and_then(|s|s.parse().ok()).unwrap_or(50)),
                "/api/docs"=>lib.search(param("q").unwrap_or(""),param("offset").and_then(|s|s.parse().ok()).unwrap_or(0),param("limit").and_then(|s|s.parse().ok()).unwrap_or(50)),
                "/api/doc"=>lib.document(param("id").unwrap_or("")),
                "/api/history"=>lib.history(param("id").unwrap_or("")),
                _=>Err("route unavailable".into())
            };
            match result{Ok(v)=>(200,v),Err(_)=>(404,json!({"error":"resource unavailable"}))}
        }else if req.method()==&Method::Post && path=="/mcp" {
            if req.body_length().map(|n|n>1024*1024).unwrap_or(true){(413,json!({"error":"known body size up to 1 MiB required"}))}
            else {
                let mut bytes=Vec::new();use std::io::Read;
                match req.as_reader().take(1024*1024+1).read_to_end(&mut bytes){
                    Ok(_) if bytes.len()<=1024*1024=>match serde_json::from_slice::<Value>(&bytes){
                        Ok(msg)=>match crate::native_mcp::handle(&lib,&msg){Some(v)=>(200,v),None=>(202,Value::Null)},
                        Err(_)=>(400,json!({"error":"invalid JSON"}))
                    },
                    _=>(400,json!({"error":"invalid body"}))
                }
            }
        }else if req.method()==&Method::Patch && path=="/api/doc" {
            event="metadata-edit";
            if !allow_write {(403,json!({"error":"write access disabled"}))}
            else if req.body_length().map(|n|n>1024*1024).unwrap_or(true){(413,json!({"error":"known body size up to 1 MiB required"}))}
            else {
                let mut bytes=Vec::new();
                use std::io::Read;
                let read=req.as_reader().take(1024*1024+1).read_to_end(&mut bytes);
                if read.is_err()||bytes.len()>1024*1024{(400,json!({"error":"invalid body"}))}
                else {
                    let parsed=serde_json::from_slice::<Value>(&bytes);
                    match parsed {
                        Ok(v)=>match (v["id"].as_str(),v["revision"].as_u64(),v.get("patch")) {
                            (Some(id),Some(rev),Some(patch))=>match lib.edit(id,patch,rev){Ok(d)=>(200,d),Err(_)=>(409,json!({"error":"edit rejected; reload and check revision and allowed fields"}))},
                            _=>(400,json!({"error":"id, revision and patch required"}))
                        },
                        Err(_)=>(400,json!({"error":"invalid JSON"}))
                    }
                }
            }
        }else{event="method-rejected";(405,json!({"error":"method unavailable"}))};
        let payload=text_body.unwrap_or_else(||body.to_string());
        let response=Response::from_string(payload).with_status_code(StatusCode(code))
            .with_header(Header::from_bytes("Content-Type".as_bytes(),content_type.as_bytes()).unwrap())
            .with_header(Header::from_bytes("Cache-Control","no-store").unwrap())
            .with_header(Header::from_bytes("X-Content-Type-Options","nosniff").unwrap());
        let _=req.respond(response);
        if let Err(e)=lib.log(event,code){eprintln!("Operational logging unavailable: {e}");}
    }
}
