//! Rust-only SQLite service. Loopback, mandatory auth, read-only unless explicitly enabled.
use serde_json::{json,Value};
use std::{fs,path::Path,io::Write};
use tiny_http::{Header,Method,Response,Server,StatusCode};
type R<T>=Result<T,Box<dyn std::error::Error>>;
/// Paths the parity router answers: the table's own API surface.
/// Only the five document file actions belong to the action route; any other sub-path stays an
/// unknown route instead of being answered as a bad action.
fn is_file_action(path:&str)->bool{
    matches!(path["/api/docs/".len()..].split_once('/').map(|(_, action)| action),
        Some("rename")|Some("move")|Some("copy")|Some("trash")|Some("restore")|Some("reveal"))
}

/// Percent-decode one path segment (reminder ids are ISO dates, colons and all).
fn url_segment(raw: &str) -> String {
    form_urlencoded::parse(raw.as_bytes()).into_owned().next().map(|(k, _)| k).unwrap_or_else(|| raw.to_string())
}

/// A request body that is present but not valid JSON is a client error, not an empty patch.
fn parse_json_body(bytes: &[u8]) -> Result<Value, (u16, Value)> {
    if bytes.iter().all(|b| b.is_ascii_whitespace()) { return Ok(json!({})); }
    serde_json::from_slice::<Value>(bytes).map_err(|_| (400, json!({"error": "invalid JSON body"})))
}

/// Split `/api/docs/<id>` and `/api/docs/<id>/<sub...>` into the id and the sub-route.
fn doc_route(path: &str) -> Option<(String, String)> {
    let rest = path.strip_prefix("/api/docs/")?;
    let (id, sub) = match rest.split_once('/') { Some((a, b)) => (a, b), None => (rest, "") };
    if id.is_empty() { None } else { Some((id.to_string(), sub.to_string())) }
}

fn is_parity_path(path:&str)->bool{
    matches!(path,"/api/settings"|"/api/registries"|"/api/fields"|"/api/views"|"/api/rules"|"/api/rules/test"|"/api/rules/plan"|"/api/schema"|"/api/folders"|"/api/stats"|"/api/export.csv"|"/api/docs")
        || path.starts_with("/api/registries/")||path.starts_with("/api/fields/")||path.starts_with("/api/views/")||path.starts_with("/api/rules/")
}

/// Apply the document changes a parity response planned, through the revision-checked edit path so
/// history, conflict checks and search stay in one place. A conflict is counted, never forced.
fn apply_record_changes(lib:&mut crate::storage::Storage,path:&str,method:&str,body:&mut Value){
    if method=="DELETE" && path.starts_with("/api/fields/") {
        // Values are stored under whichever key the client used: the field name or its id.
        let id=path.trim_start_matches("/api/fields/");
        let mut cleared=0usize;
        if let Some(name)=body["name"].as_str(){cleared+=lib.delete_custom_field(name).unwrap_or(0);}
        if !id.is_empty() { cleared+=lib.delete_custom_field(id).unwrap_or(0); }
        body["customValuesCleared"]=json!(cleared);
        return;
    }
    let list=if path=="/api/rules/apply" && body["dryRun"]!=true {
        body.get("items").and_then(Value::as_array).cloned().unwrap_or_default()
    } else if method=="PATCH" {
        body.get("affected").and_then(Value::as_array).cloned().unwrap_or_default()
    } else { Vec::new() };
    if list.is_empty(){return;}
    // One request never touches more than 1000 records: a rule that matches a whole library must
    // report what is left instead of holding the request open for minutes.
    const CAP:usize=1000;
    let (mut applied,mut conflicts,mut skipped)=(0u32,0u32,0u32);
    let remaining=list.len().saturating_sub(CAP);
    for item in list.into_iter().take(CAP) {
        let (Some(id),Some(revision),Some(patch))=(item["id"].as_str(),item["revision"].as_u64(),item.get("patch")) else {skipped+=1;continue;};
        match lib.edit(id,patch,revision){Ok(_)=>applied+=1,Err(_)=>conflicts+=1}
    }
    body["applied"]=json!(applied);body["conflicts"]=json!(conflicts);body["skipped"]=json!(skipped);
    body["remaining"]=json!(remaining);
    if remaining>0 { body["truncated"]=json!(true); body["note"]=json!(format!("{remaining} more records were left for the next request")); }
}

/// The document metadata a relocation may store, taken from a file action's result.
fn relocation_meta(file:&Value)->Value{
    let mut out=serde_json::Map::new();
    if let Some(obj)=file.as_object(){for key in ["path","name","relPath","folder"]{if let Some(v)=obj.get(key){out.insert(key.to_string(),v.clone());}}}
    Value::Object(out)
}

pub(crate) fn root_of(roots:&[std::path::PathBuf],path:&str)->Option<std::path::PathBuf>{
    // Canonicalize the deepest ancestor that exists, then re-attach the missing tail. A caller can
    // hand us a file that is not on disk yet (a rename target, a deleted file), and its path must
    // still land under the same root as the one that exists.
    let clean=|p:&Path|{
        let stripped=p.to_string_lossy().replace('\\',"/");
        let stripped=stripped.trim_start_matches("//?/");
        let mut probe=std::path::PathBuf::from(stripped);
        let mut tail:Vec<String>=Vec::new();
        let base=loop {
            if let Ok(resolved)=probe.canonicalize(){break resolved;}
            let Some(name)=probe.file_name().map(|n|n.to_string_lossy().to_string()) else {break probe.to_path_buf()};
            tail.push(name);
            if !probe.pop(){break probe.to_path_buf();}
        };
        let text=base.to_string_lossy().replace('\\',"/");
        let text=text.trim_start_matches("//?/");
        let mut text=text.trim_end_matches('/').to_string();
        for t in tail.iter().rev(){text.push('/');text.push_str(t);}
        if cfg!(windows){text.to_lowercase()}else{text}
    };
    let target=clean(Path::new(path));
    roots.iter().filter(|root|{let r=clean(root);target==r||target.starts_with(&(r.trim_end_matches('/').to_string()+"/"))}).max_by_key(|root|root.as_os_str().len()).cloned()
}

/// Rename, move, trash, restore and reveal one document: the disk action happens first, and the
/// record is updated with a revision check. If the record update fails, the file is put back.
pub(crate) fn doc_action(lib:&mut crate::storage::Storage,roots:&[std::path::PathBuf],id:&str,action:&str,body:&Value)->(u16,Value){
    let current=match lib.document(id){Ok(v)=>v,Err(_)=>return (404,json!({"error":"document not found"}))};
    let doc=current["document"].clone();
    let revision=current["revision"].as_u64().unwrap_or(0);
    let path=doc["path"].as_str().unwrap_or("").to_string();
    if path.is_empty(){return (409,json!({"error":"this document has no file path"}))}
    let file=std::path::PathBuf::from(&path);
    let root=match root_of(roots,&path){Some(r)=>r,None=>return (409,json!({"error":"this document is not inside a watched folder"}))};
    let name=doc["name"].as_str().unwrap_or("").to_string();
    match action {
        "reveal"=>match crate::native_files::reveal(&file){Ok(v)=>(200,v),Err(e)=>(404,json!({"error":e.to_string()}))},
        "rename"=>{
            let result=match crate::native_files::rename(&root,&file,body["name"].as_str().unwrap_or("")){Ok(v)=>v,Err(e)=>return (409,json!({"error":e.to_string()}))};
            let meta=relocation_meta(&result["file"]);
            match lib.relocate(id,&meta,revision){
                Ok(d)=>(200,json!({"document":d["document"],"revision":d["revision"],"file":result["file"]})),
                Err(e)=>{
                    let undo=crate::native_files::rename(&root,std::path::Path::new(result["file"]["path"].as_str().unwrap_or("")),&name);
                    rollback_reply(lib,e.to_string(),undo.map(|_|()))
                }
            }
        }
        "move"=>{
            if body["dryRun"]==true{return crate::native_files::transfer_action("move",&root,&file,body)}
            let result=match crate::native_files::move_to_opts(&root,&file,body["folder"].as_str().unwrap_or(""),body["name"].as_str(),body["onConflict"].as_str()==Some("rename")){Ok(v)=>v,Err(e)=>return (409,json!({"error":e.to_string()}))};
            let meta=relocation_meta(&result["file"]);
            match lib.relocate(id,&meta,revision){
                Ok(d)=>(200,json!({"document":d["document"],"revision":d["revision"],"file":result["file"]})),
                Err(e)=>{
                    let back=doc["relPath"].as_str().unwrap_or("").replace('\\',"/");
                    let back=back.rsplit_once('/').map(|(dir,_)|dir.to_string()).unwrap_or_default();
                    let undo=crate::native_files::move_to(&root,std::path::Path::new(result["file"]["path"].as_str().unwrap_or("")),&back,Some(&name));
                    rollback_reply(lib,e.to_string(),undo.map(|_|()))
                }
            }
        }
        "copy"=>crate::native_files::transfer_action("copy",&root,&file,body),
        "trash"=>{
            let result=match crate::native_files::trash(lib.dir(),&root,&file,id,&name){Ok(v)=>v,Err(e)=>return (409,json!({"error":e.to_string()}))};
            let meta=json!({"trashed":true,"trashPath":result["trashPath"]});
            match lib.relocate(id,&meta,revision){
                Ok(d)=>(200,json!({"document":d["document"],"revision":d["revision"]})),
                Err(e)=>{
                    let undo=crate::native_files::restore(std::path::Path::new(result["trashPath"].as_str().unwrap_or("")),&root,&file);
                    rollback_reply(lib,e.to_string(),undo.map(|_|()))
                }
            }
        }
        "restore"=>{
            if doc["trashed"]!=true{return (400,json!({"error":"this document is not in the trash"}))}
            let trash_path=doc["trashPath"].as_str().unwrap_or("").to_string();
            if trash_path.is_empty(){return (409,json!({"error":"this document has no stored trash path"}))}
            let result=match crate::native_files::restore(std::path::Path::new(&trash_path),&root,&file){Ok(v)=>v,Err(e)=>return (409,json!({"error":e.to_string()}))};
            let meta=json!({"trashed":false,"trashPath":Value::Null,"missing":false,"path":result["path"]});
            match lib.relocate(id,&meta,revision){
                Ok(d)=>(200,json!({"document":d["document"],"revision":d["revision"]})),
                Err(e)=>(409,json!({"error":format!("the file was restored but the record could not be updated: {e}")}))
            }
        }
        _=>(404,json!({"error":"unknown document action"}))
    }
}

fn rollback_reply(lib:&crate::storage::Storage,reason:String,undo:Result<(),Box<dyn std::error::Error>>)->(u16,Value){
    match undo {
        Ok(())=>{let _=lib.log("file-rollback",409);(409,json!({"error":format!("record update failed; the file action was undone: {reason}"),"rollbackOk":true}))},
        Err(_)=>{let _=lib.log("file-rollback-failed",500);(500,json!({"error":format!("record update AND file rollback failed; check the source and destination before retrying: {reason}"),"rollbackOk":false}))}
    }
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
    // Command-line folders join the persisted root list (imported roots are already there), and
    // the persisted list is what the watcher and every scan use from then on.
    for root in &roots{lib.add_root(root,None)?;}
    let mut watched:Vec<std::path::PathBuf>=lib.roots()?.iter().filter_map(|r|r["path"].as_str().map(std::path::PathBuf::from)).collect();
    let mut scan_status=Value::Null;
    // Background text extraction: kicked after every successful scan, one file per loop pass.
    let mut extractq=crate::extract_queue::Pending::new();
    // A saved folder that is not there right now (an unplugged drive, a moved OneDrive folder) must not
    // stop the service: its record stays, its documents are left alone, and it is simply not watched.
    for root in &watched{if let Err(e)=watcher.watch(root,RecursiveMode::Recursive){eprintln!("Not watching a saved folder: {e}");}}
    if !watched.is_empty(){scan_status=lib.scan_roots()?;if scan_status.get("error").is_none(){extractq.kick(lib.dir(),scan_status["files"].as_u64().unwrap_or(0));}}
    if let Err(e)=lib.log("service-start",200){eprintln!("Operational logging unavailable: {e}");}
    let mut rejected=0u32;let mut reject_window=std::time::Instant::now();
    let mut pending:Option<std::time::Instant>=None;
    let mut last_reconcile=std::time::Instant::now();
    let mut hooks=crate::native_webhooks::Hooks::new();
    let mut hooks_tick=std::time::Instant::now();
    // The parity store (settings, registries, fields, views, rules, the document query) lives in the
    // same library. The data directory is on the command line that started this service.
    let mut parity=crate::native_parity::Parity::open(lib.dir()).ok();
    // Live updates for the embedded UI: every open tab holds a channel on this hub.
    let hub=crate::native_boot::Hub::new();
    // Models, providers and AI routes. The queue worker runs on its own thread; failure to start it
    // (for example another process owns the queue) leaves the rest of the service working.
    let mut models=parity.as_ref().and_then(|p|match crate::native_models::Models::start(lib.dir(),p,hub.clone()){Ok(m)=>Some(m),Err(e)=>{eprintln!("Model queue unavailable: {e}");None}});
    let server=Server::http(("127.0.0.1",port)).map_err(|e|std::io::Error::other(e.to_string()))?;
    println!("{}",json!({"engine":"rust","storage":"sqlite","address":server.server_addr().to_string(),"readOnly":!allow_write}));std::io::stdout().flush()?;
    let mut remote:Option<crate::native_remote::Remote>=None;let mut remote_check=std::time::Instant::now()-std::time::Duration::from_secs(5);
    let bound_app_port=server.server_addr().to_ip().map(|a|a.port()).unwrap_or(0);
    let mut drive=crate::native_drive::Worker::new(lib.dir(),hub.clone());
    loop {
        for event in rx.try_iter(){
            let relevant=match event{Ok(e)=>!matches!(e.kind,notify::EventKind::Access(_)),Err(_)=>true};
            if relevant && pending.is_none(){pending=Some(std::time::Instant::now());}
        }
        if !watched.is_empty() && (pending.map(|t|t.elapsed()>=std::time::Duration::from_millis(250)).unwrap_or(false)||last_reconcile.elapsed()>=std::time::Duration::from_secs(60)){
            let want_added=parity.as_ref().map(|p|hooks.wants(p,"doc.added")).unwrap_or(false);
            let known=if want_added {crate::native_webhooks::doc_ids(&lib)} else {Default::default()};
            scan_status=match lib.scan_roots(){Ok(v)=>v,Err(_)=>json!({"error":"source enumeration failed; last committed inventory retained"})};
            if scan_status.get("error").is_none() {
                if let Some(p)=parity.as_mut() {
                    let changed=scan_status["added"].as_u64().unwrap_or(0)+scan_status["updated"].as_u64().unwrap_or(0);
                    if want_added { for d in crate::native_webhooks::docs_not_in(&lib,&known) { hooks.emit(&lib,p,"doc.added",Some(&d),None); } }
                    if changed>0 { hooks.emit(&lib,p,"scan.finished",None,Some(scan_status.clone())); }
                }
            }
            let _=lib.log(if scan_status.get("error").is_some(){"scan-failed"}else{"scan"},if scan_status.get("error").is_some(){500}else{200});
            if scan_status.get("error").is_none(){extractq.kick(lib.dir(),scan_status["files"].as_u64().unwrap_or(0));}
            pending=None;last_reconcile=std::time::Instant::now();
        }
        if let Some(p)=parity.as_mut() {
            hooks.drain(p);
            if hooks_tick.elapsed()>=std::time::Duration::from_secs(2) { hooks_tick=std::time::Instant::now(); hooks.tick(&lib,p); }
        }
        if allow_write { if let Some(m)=models.as_mut(){m.pump(&mut lib,parity.as_mut());} }
        if allow_write { extractq.step(&mut lib); }
        if allow_write { if let Some(p)=parity.as_mut(){ let mut ctx=crate::native_ops::Ctx{lib:&mut lib,parity:p,roots:&roots,port:bound_app_port}; drive.pump(&mut ctx); } }
        // Remote MCP follows the saved agent settings: off by default, started or stopped within two seconds of a change.
        if remote_check.elapsed()>=std::time::Duration::from_secs(2){
            remote_check=std::time::Instant::now();
            let want=crate::native_remote::wanted(lib.dir());
            let have=remote.as_ref().map(|r|(r.port,r.all));
            if want!=have{
                if let Some(r)=remote.take(){r.stop();}
                match want{
                    Some((p,all))=>match crate::native_remote::Remote::start(lib.dir(),p,all,bound_app_port){Ok(r)=>{remote=Some(r);},Err(e)=>crate::native_remote::failed(e)},
                    None=>crate::native_remote::off()
                }
            }
        }
        if let Some(r)=remote.as_ref(){r.pump(&lib);}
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
        let mut bytes_body:Option<Vec<u8>>=None;
        let mut disposition:Option<String>=None;
        let method_label=req.method().as_str().to_string();
        let mut event=match path.as_str(){"/api/health"=>"health","/api/status"=>"status","/api/docs"=>"documents","/api/doc"=>"document","/api/history"=>"history","/api/inventory"=>"inventory","/api/watch"=>"watch","/api/text-search"=>"text-search","/mcp"=>"mcp",_=>"unknown-route"};
        let authorized=crate::library::constant_eq(auth.as_bytes(),expected.as_bytes());
        // The event stream takes over the connection, so it is answered before the request/response
        // chain: the tab's own thread writes frames until the socket fails.
        if path=="/api/events" && req.method()==&Method::Get && host_ok && authorized && !origin {
            let socket=req.upgrade("sse",Response::from_string("").with_status_code(StatusCode(200))
                .with_header(Header::from_bytes("Content-Type","text/event-stream; charset=utf-8").unwrap())
                .with_header(Header::from_bytes("Cache-Control","no-store").unwrap())
                .with_header(Header::from_bytes("Connection","keep-alive").unwrap()));
            let rx=hub.subscribe();
            std::thread::spawn(move||crate::native_boot::stream(socket,rx));
            let _=lib.log("events",200);
            continue;
        }
        // Model routes answer from their own threads when slow, so they are handled before the
        // request/response chain and respond to the request themselves.
        if host_ok && authorized && !origin && models.is_some() && parity.is_some() && crate::native_models::claims(req.method().as_str(),&path) {
            let method=req.method().as_str().to_string();
            let ev=match (models.as_mut(),parity.as_mut()){
                (Some(m),Some(p))=>m.serve(req,&method,crate::native_models::Ctx{path:&path,params:&params,parity:p,lib:&mut lib,allow_write}),
                _=>"models-unavailable"
            };
            let _=lib.log(ev,200);
            continue;
        }
        // Google's redirect after sign-in is a plain browser navigation and cannot carry the service token: the one-time state is its credential. The Drive worker thread answers it.
        if req.method()==&Method::Get && path=="/api/drive/callback" && host_ok && !origin {
            if allow_write { drive.callback(req,params.clone()); } else { let _=req.respond(Response::from_string("Write access is disabled.").with_status_code(StatusCode(403))); }
            let _=lib.log("drive-callback",200);
            continue;
        }
        // Drive routes: local work here, every Google call on the worker thread, which answers the request itself.
        if host_ok && authorized && !origin && parity.is_some() && crate::native_drive::claims(req.method().as_str(),&path) {
            let method=req.method().as_str().to_string();
            let payload=if method=="GET"{Some(Vec::new())}else{read_bounded(&mut req,1024*1024)};
            let ev=match (payload,parity.as_mut()) {
                (Some(bytes),Some(p)) if allow_write||method=="GET" => {
                    let mut ctx=crate::native_ops::Ctx{lib:&mut lib,parity:p,roots:&roots,port:bound_app_port};
                    drive.serve(req,&method,&path,&bytes,&mut ctx)
                },
                _ => {let _=req.respond(Response::from_string("{\"error\":\"request refused\"}").with_status_code(StatusCode(403)));"drive-refused"}
            };
            let _=lib.log(ev,200);
            continue;
        }
        // PDF/Office extraction on request: the parse runs in a killable child and the reply goes out when it is
        // committed, so the loop is never held. Plain files fall through to the inline route below.
        if host_ok && authorized && !origin && allow_write && req.method()==&Method::Post && path.starts_with("/api/docs/") && path["/api/docs/".len()..].split_once('/').map(|(_,a)|a)==Some("extract") {
            let id=path["/api/docs/".len()..].split('/').next().unwrap_or("").to_string();
            let target=lib.document(&id).ok().map(|c|c["document"].clone()).filter(|d|d["missing"]!=true&&d["trashed"]!=true).and_then(|d|d["path"].as_str().map(str::to_string));
            if let Some(p)=target.filter(|p|extractq.can_defer(p)) {
                extractq.defer_on_demand(req,&lib,&id,&p);
                let _=lib.log("doc-extract",200);
                continue;
            }
        }
        let (code,body)=if !host_ok{event="origin-rejected";(403,json!({"error":"invalid host"}))}
        else if !authorized && rejected>=10 {event="rate-limited";(429,json!({"error":"too many unauthorized requests"}))}
        else if !crate::library::constant_eq(auth.as_bytes(),expected.as_bytes()) {rejected+=1;event="authentication-rejected";(401,json!({"error":"unauthorized"}))}
        else if matches!(req.method(),&Method::Post|&Method::Patch) && req.body_length().is_none(){(411,json!({"error":"Content-Length required"}))}
        else if origin {event="origin-rejected";(403,json!({"error":"browser origins disabled"}))}
        else if req.method()==&Method::Get && path=="/api/bootstrap" {
            event="bootstrap";
            match parity.as_mut().map(|p|crate::native_boot::bootstrap(p,&lib.roots().unwrap_or_default(),lib.dir())) {
                Some(Ok(v))=>(200,v),
                Some(Err(e))=>(500,json!({"error":e.to_string()})),
                None=>(503,json!({"error":"the parity store is unavailable"}))
            }
        }
        else if path=="/api/roots" && req.method()==&Method::Get {
            event="roots";
            match lib.roots(){Ok(list)=>(200,json!({"roots":list})),Err(e)=>(500,json!({"error":e.to_string()}))}
        }
        else if path=="/api/roots" && req.method()==&Method::Post {
            event="root-add";
            if !allow_write {(403,json!({"error":"write access disabled"}))}
            else { match read_bounded(&mut req,1024*1024) {
                None => (413,json!({"error":"known body size up to 1 MiB required"})),
                Some(bytes) => {
                    let body=serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_|json!({}));
                    let folder=body["path"].as_str().unwrap_or("");
                    if folder.is_empty() {(400,json!({"error":"a folder path is required"}))}
                    else { match lib.add_root(std::path::Path::new(folder),body["label"].as_str()) {
                        Ok(root)=>{
                            let pb=std::path::PathBuf::from(root["path"].as_str().unwrap_or(""));
                            if !watched.iter().any(|w|w==&pb) { let _=watcher.watch(&pb,RecursiveMode::Recursive); watched.push(pb); }
                            // Index the new folder now so the query and the counts see it.
                            if let Ok(v)=lib.scan_roots(){let job=crate::native_boot::scan_job("done",&v,None);hub.broadcast("job",&job);extractq.kick(lib.dir(),v["files"].as_u64().unwrap_or(0));}
                            (201,root)
                        }
                        Err(e)=>(400,json!({"error":e.to_string()}))
                    } }
                }
            } }
        }
        else if path.starts_with("/api/roots/") && req.method()==&Method::Delete {
            event="root-remove";
            if !allow_write {(403,json!({"error":"write access disabled"}))}
            else {
                let id=&path["/api/roots/".len()..];
                // Kept by default: only an explicit purge drops the documents with the folder.
                let purge=param("purge")==Some("1");
                let gone_path=lib.roots().ok().and_then(|list|list.into_iter().find(|r|r["id"].as_str()==Some(id))).and_then(|r|r["path"].as_str().map(str::to_string));
                match lib.remove_root(id,purge) {
                    Ok(true)=>{
                        if let Some(p)=gone_path { let pb=std::path::PathBuf::from(&p); let _=watcher.unwatch(std::path::Path::new(&p)); watched.retain(|w|w!=&pb); }
                        (200,json!({"ok":true}))
                    }
                    Ok(false)=>(404,json!({"ok":false})),
                    Err(e)=>(500,json!({"error":e.to_string()}))
                }
            }
        }
        else if req.method()==&Method::Post && path=="/api/scan" {
            event="scan-requested";
            if !allow_write {(403,json!({"error":"write access disabled"}))}
            else if watched.is_empty() {(409,json!({"error":"no watched folder is configured"}))}
            else {
                match lib.scan_roots() {
                    Ok(v)=>{
                        let job=crate::native_boot::scan_job("done",&v,None);
                        hub.broadcast("job",&job);
                        extractq.kick(lib.dir(),v["files"].as_u64().unwrap_or(0));
                        (202,json!({"jobId":job["id"],"started":true,"alreadyRunning":false,"scan":v}))
                    }
                    Err(e)=>{
                        let job=crate::native_boot::scan_job("failed",&Value::Null,Some(&e.to_string()));
                        hub.broadcast("job",&job);
                        (500,json!({"error":e.to_string()}))
                    }
                }
            }
        }
        // Planned, confirmed and undoable file operations (copy/move between folders, new folders).
        else if req.method()==&Method::Post && (path.starts_with("/api/files/") || path=="/api/folders/create") {
            event="file-action";
            if !allow_write {(403,json!({"error":"write access disabled"}))}
            else { match read_bounded(&mut req,1024*1024) {
                None => (413,json!({"error":"known body size up to 1 MiB required"})),
                Some(bytes) => match parse_json_body(&bytes) {
                    Err(e) => e,
                    Ok(body) => crate::native_fileops::route(&path,&body,&mut lib,&watched)
                }
            } }
        }
        // The bulk bar: one patch across the selected ids.
        else if path == "/api/docs/bulk" && req.method()==&Method::Post {
            event="doc-bulk";
            if !allow_write {(403,json!({"error":"write access disabled"}))}
            else { match read_bounded(&mut req,1024*1024) {
                None => (413,json!({"error":"known body size up to 1 MiB required"})),
                Some(bytes) => match parse_json_body(&bytes) {
                    Err(e) => e,
                    Ok(body) => match parity.as_mut() {
                        Some(p) => crate::native_docs::bulk(&mut lib, p, &body),
                        None => (503,json!({"error":"parity store unavailable"}))
                    }
                }
            } }
        }
        // On-demand extraction for one document. Background extraction (kick after each scan,
        // one file per pass) covers the common case; this route answers a UI click right away.
        else if req.method()==&Method::Post && path.starts_with("/api/docs/") && path["/api/docs/".len()..].split_once('/').map(|(_,a)|a)==Some("extract") {
            event="doc-extract";
            if !allow_write {(403,json!({"error":"write access disabled"}))}
            else {
                let id=path["/api/docs/".len()..].split('/').next().unwrap_or("");
                match lib.document(id) {
                    Err(_)=>(404,json!({"error":"document not found"})),
                    Ok(current)=>{
                        let doc=current["document"].clone();
                        let p=doc["path"].as_str().unwrap_or("").to_string();
                        if p.is_empty() {(409,json!({"error":"this document has no file path"}))}
                        else if doc["missing"]==true {(409,json!({"error":"the file is missing"}))}
                        else if doc["trashed"]==true {(409,json!({"error":"the file is in the trash"}))}
                        else { match lib.extract(std::path::Path::new(&p)) {
                            Ok(_)=>match lib.document(id) {
                                Ok(d)=>(200,json!({"ok":true,"document":d["document"],"revision":d["revision"],"textLen":d["document"]["textLen"],"textSource":d["document"]["textSource"]})),
                                Err(_)=>(200,json!({"ok":true}))
                            },
                            Err(e)=>(422,json!({"ok":false,"error":e.to_string()}))
                        } }
                    }
                }
            }
        }
        else if path.starts_with("/api/docs/") && req.method()==&Method::Post && is_file_action(&path) {
            event="file-action";
            if !allow_write {(403,json!({"error":"write access disabled"}))}
            else {
                let rest=&path["/api/docs/".len()..];
                let (id,action)=rest.split_once('/').unwrap_or((rest,""));
                match read_bounded(&mut req,1024*1024){
                    None => (413,json!({"error":"known body size up to 1 MiB required"})),
                    Some(bytes) => match parse_json_body(&bytes) {
                        Err(e) => e,
                        Ok(body) => doc_action(&mut lib,&watched,id,action,&body)
                    }
                }
            }
        }
        else if crate::native_ops::is_ops_path(&path) {
            event="parity";
            let method=method_label.clone();
            let payload=if method=="GET"{Some(Vec::new())}else{read_bounded(&mut req,crate::native_ops::body_limit(&path))};
            if !allow_write && method!="GET" && path!="/api/debug/client-error" {(403,json!({"error":"write access disabled"}))}
            else { match payload {
                None=>(413,json!({"error":"request body is too large or has no known size"})),
                Some(bytes)=>match parity.as_mut() {
                    Some(p)=>{
                        let port=server.server_addr().to_ip().map(|a|a.port()).unwrap_or(0);
                        let mut ctx=crate::native_ops::Ctx{lib:&mut lib,parity:p,roots:&roots,port};
                        let (code,out)=crate::native_ops::handle(&mut ctx,&method,&path,&params,&bytes);
                        match out {
                            crate::native_ops::Out::Json(v)=>(code,v),
                            crate::native_ops::Out::Text(ct,t)=>{content_type=ct;text_body=Some(t);(code,Value::Null)},
                            crate::native_ops::Out::Bytes(ct,b,d)=>{content_type=ct;bytes_body=Some(b);disposition=d;(code,Value::Null)}
                        }
                    },
                    None=>(503,json!({"error":"settings store unavailable"}))
                }
            } }
        }
        // Reminders, tokens, duplicates, naming, charts and webhooks.
        else if path=="/api/reminders" && req.method()==&Method::Get {
            event="reminders";
            let days=param("days").and_then(|s|s.parse().ok()).unwrap_or(60.0);
            match parity.as_ref() { Some(p)=>crate::native_apps::reminders_collect(&lib,p,days), None=>(503,json!({"error":"parity store unavailable"})) }
        }
        else if path=="/api/reminders/ack" && req.method()==&Method::Post {
            event="reminders";
            if !allow_write {(403,json!({"error":"write access disabled"}))}
            else { match read_bounded(&mut req,1024*1024) {
                None => (413,json!({"error":"known body size up to 1 MiB required"})),
                Some(bytes) => crate::native_apps::reminders_ack(&mut lib,&serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_|json!({})))
            } }
        }
        else if path=="/api/library/health" && req.method()==&Method::Get {
            event="library"; match parity.as_ref() { Some(p)=>crate::native_apps::library_health(&lib,p), None=>(503,json!({"error":"parity store unavailable"})) }
        }
        else if path=="/api/library/purge-missing" && req.method()==&Method::Post {
            event="library";
            if !allow_write {(403,json!({"error":"write access disabled"}))}
            else { match parity.as_ref() { Some(p)=>crate::native_apps::library_purge_missing(&mut lib,p), None=>(503,json!({"error":"parity store unavailable"})) } }
        }
        else if path=="/api/library/reset" && req.method()==&Method::Post {
            event="library";
            if !allow_write {(403,json!({"error":"write access disabled"}))}
            else { match read_bounded(&mut req,1024*1024) {
                None => (413,json!({"error":"known body size up to 1 MiB required"})),
                Some(bytes) => crate::native_apps::library_reset(&mut lib,&serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_|json!({})))
            } }
        }
        else if path=="/api/tokens" && req.method()==&Method::Get {
            event="tokens"; match parity.as_ref() { Some(p)=>crate::native_apps::tokens_list(p), None=>(503,json!({"error":"parity store unavailable"})) }
        }
        else if path=="/api/tokens" && req.method()==&Method::Post {
            event="tokens";
            if !allow_write {(403,json!({"error":"write access disabled"}))}
            else { match read_bounded(&mut req,1024*1024) {
                None => (413,json!({"error":"known body size up to 1 MiB required"})),
                Some(bytes) => match parity.as_mut() {
                    Some(p) => crate::native_apps::token_create(p,&serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_|json!({}))),
                    None => (503,json!({"error":"parity store unavailable"}))
                }
            } }
        }
        else if path.starts_with("/api/tokens/") && req.method()==&Method::Delete {
            event="tokens";
            if !allow_write {(403,json!({"error":"write access disabled"}))}
            else { match parity.as_mut() { Some(p)=>crate::native_apps::token_delete(p,&path["/api/tokens/".len()..]), None=>(503,json!({"error":"parity store unavailable"})) } }
        }
        else if path=="/api/duplicates" && req.method()==&Method::Get {
            event="duplicates";
            let min=param("minSize").and_then(|s|s.parse().ok()).unwrap_or(0.0);
            match parity.as_ref() { Some(p)=>crate::native_apps::duplicates_find(&lib,p,min), None=>(503,json!({"error":"parity store unavailable"})) }
        }
        else if path=="/api/duplicates/trash" && req.method()==&Method::Post {
            event="duplicates";
            if !allow_write {(403,json!({"error":"write access disabled"}))}
            else { match read_bounded(&mut req,1024*1024) {
                None => (413,json!({"error":"known body size up to 1 MiB required"})),
                Some(bytes) => {
                    let parsed=serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_|json!({}));
                    let ids:Vec<String>=parsed["ids"].as_array().map(|a|a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
                    match parity.as_ref() {
                        None => (503,json!({"error":"parity store unavailable"})),
                        Some(p) => {
                            let (ok,refused)=crate::native_apps::duplicates_check_trash(&lib,p,&ids);
                            let mut trashed=0u32; let mut failed=Vec::new();
                            for id in &ok {
                                let (code,out)=doc_action(&mut lib,&watched,id,"trash",&json!({}));
                                if code==200 { trashed+=1; } else { failed.push(json!({"id":id,"reason":out["error"]})); }
                            }
                            (200,json!({"trashed":trashed,"refused":refused,"failed":failed}))
                        }
                    }
                }
            } }
        }
        else if path=="/api/naming/preview" && req.method()==&Method::Post {
            event="naming";
            match read_bounded(&mut req,1024*1024) {
                None => (413,json!({"error":"known body size up to 1 MiB required"})),
                Some(bytes) => match parity.as_ref() {
                    Some(p) => crate::native_apps::naming_preview(&lib,p,&serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_|json!({}))),
                    None => (503,json!({"error":"parity store unavailable"}))
                }
            }
        }
        else if path.starts_with("/api/naming/") && path!="/api/naming/preview" {
            event="naming";
            match read_bounded(&mut req,1024*1024) {
                None => (413,json!({"error":"known body size up to 1 MiB required"})),
                Some(bytes) => match parity.as_mut() {
                    Some(p) => crate::native_naming::handle(req.method().as_str(),&path,&serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_|json!({})),&mut lib,&watched,p,allow_write).unwrap_or_else(||(404,json!({"error":"not found"}))),
                    None => (503,json!({"error":"parity store unavailable"}))
                }
            }
        }
        else if path=="/api/charts" && req.method()==&Method::Get {
            event="charts"; match parity.as_mut() { Some(p)=>crate::native_apps::charts_get(&lib,p), None=>(503,json!({"error":"parity store unavailable"})) }
        }
        else if path=="/api/charts" && req.method()==&Method::Post {
            event="charts";
            if !allow_write {(403,json!({"error":"write access disabled"}))}
            else { match read_bounded(&mut req,1024*1024) {
                None => (413,json!({"error":"known body size up to 1 MiB required"})),
                Some(bytes) => match parity.as_mut() {
                    Some(p) => crate::native_apps::chart_add(p,&serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_|json!({}))),
                    None => (503,json!({"error":"parity store unavailable"}))
                }
            } }
        }
        else if path=="/api/charts/data" && req.method()==&Method::Post {
            event="charts";
            match read_bounded(&mut req,1024*1024) {
                None => (413,json!({"error":"known body size up to 1 MiB required"})),
                Some(bytes) => match parity.as_ref() {
                    Some(p) => crate::native_apps::chart_compute(&lib,p,&serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_|json!({}))),
                    None => (503,json!({"error":"parity store unavailable"}))
                }
            }
        }
        else if path=="/api/charts/ai" && req.method()==&Method::Post {
            event="charts"; crate::native_apps::chart_ai()
        }
        else if path.starts_with("/api/charts/") && req.method()==&Method::Patch {
            event="charts";
            if !allow_write {(403,json!({"error":"write access disabled"}))}
            else { match read_bounded(&mut req,1024*1024) {
                None => (413,json!({"error":"known body size up to 1 MiB required"})),
                Some(bytes) => match parity.as_mut() {
                    Some(p) => crate::native_apps::chart_update(p,&path["/api/charts/".len()..],&serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_|json!({}))),
                    None => (503,json!({"error":"parity store unavailable"}))
                }
            } }
        }
        else if path.starts_with("/api/charts/") && req.method()==&Method::Delete {
            event="charts";
            if !allow_write {(403,json!({"error":"write access disabled"}))}
            else { match parity.as_mut() { Some(p)=>crate::native_apps::chart_delete(p,&path["/api/charts/".len()..]), None=>(503,json!({"error":"parity store unavailable"})) } }
        }
        else if path=="/api/webhooks" && req.method()==&Method::Get {
            event="webhooks"; match parity.as_ref() { Some(p)=>crate::native_apps::webhooks_get(p), None=>(503,json!({"error":"parity store unavailable"})) }
        }
        else if path=="/api/webhooks" && req.method()==&Method::Post {
            event="webhooks";
            if !allow_write {(403,json!({"error":"write access disabled"}))}
            else { match read_bounded(&mut req,1024*1024) {
                None => (413,json!({"error":"known body size up to 1 MiB required"})),
                Some(bytes) => match parity.as_mut() {
                    Some(p) => crate::native_apps::webhook_add(p,&serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_|json!({}))),
                    None => (503,json!({"error":"parity store unavailable"}))
                }
            } }
        }
        else if path.starts_with("/api/webhooks/") && req.method()==&Method::Post {
            event="webhooks";
            let rest=path.trim_start_matches("/api/webhooks/");
            match rest.split_once('/') {
                Some((id,act)) if act=="send"||act=="test" => {
                    if !allow_write {(403,json!({"error":"write access disabled"}))}
                    else { match parity.as_ref() {
                        Some(p)=>match crate::native_apps::webhook_prepare(&lib,p,id,act) {
                            Err(e)=>e,
                            Ok(_) if !crate::native_webhooks::has_room() => (503,json!({"error":"too many webhook deliveries in progress"})),
                            Ok(job)=>{
                                // The receiver may be slow: post on a worker thread and answer from there.
                                let respond:Box<dyn FnOnce(u16,Value)+Send>=Box::new(move|code,body|{
                                    let r=Response::from_string(body.to_string()).with_status_code(StatusCode(code))
                                        .with_header(Header::from_bytes("Content-Type","application/json; charset=utf-8").unwrap())
                                        .with_header(Header::from_bytes("Cache-Control","no-store").unwrap());
                                    let _=req.respond(r);
                                });
                                hooks.spawn(job,Some(respond)); let _=lib.log("webhook",202); continue;
                            }
                        },
                        None=>(503,json!({"error":"parity store unavailable"}))
                    } }
                },
                _=>(404,json!({"error":"not found"}))
            }
        }
        else if path.starts_with("/api/webhooks/") && req.method()==&Method::Patch {
            event="webhooks";
            if !allow_write {(403,json!({"error":"write access disabled"}))}
            else { match read_bounded(&mut req,1024*1024) {
                None => (413,json!({"error":"known body size up to 1 MiB required"})),
                Some(bytes) => match parity.as_mut() {
                    Some(p) => crate::native_apps::webhook_update(p,&path["/api/webhooks/".len()..],&serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_|json!({}))),
                    None => (503,json!({"error":"parity store unavailable"}))
                }
            } }
        }
        else if path.starts_with("/api/webhooks/") && req.method()==&Method::Delete {
            event="webhooks";
            if !allow_write {(403,json!({"error":"write access disabled"}))}
            else { match parity.as_mut() { Some(p)=>crate::native_apps::webhook_delete(p,&path["/api/webhooks/".len()..]), None=>(503,json!({"error":"parity store unavailable"})) } }
        }
        else if req.method()==&Method::Get && path=="/api/activity" {
            event="activity";
            crate::native_system::activity(lib.dir(), param("limit").and_then(|v|v.parse().ok()).unwrap_or(100))
        }
        else if req.method()==&Method::Get && path=="/api/jobs" { event="jobs"; crate::native_system::jobs(lib.dir()) }
        else if req.method()==&Method::Get && path=="/api/engines" {
            event="engines";
            match parity.as_ref().map(|p|p.settings()) { Some(Ok(st))=>crate::native_system::engines(&st), _=>(503,json!({"error":"settings store unavailable"})) }
        }
        else if req.method()==&Method::Get && path=="/api/embed/stats" {
            event="embed-stats";
            match parity.as_ref().map(|p|p.settings()) { Some(Ok(st))=>crate::native_system::embed_stats(lib.dir(), &st), _=>(503,json!({"error":"settings store unavailable"})) }
        }
        else if req.method()==&Method::Get && path=="/api/rules/suggest" {
            event="rules-suggest";
            let existing=parity.as_ref().and_then(|p|p.rules().ok()).and_then(|v|v["rules"].as_array().cloned()).unwrap_or_default();
            crate::native_system::suggest_rules(&lib,&existing)
        }
        // One document, its edits, versions and history.
        else if let Some((doc_id, sub)) = doc_route(&path) {
            if sub.is_empty() && req.method()==&Method::Get {
                event="doc-get";
                crate::native_docs::get(&lib, &doc_id)
            } else if sub.is_empty() && req.method()==&Method::Patch {
                event="doc-edit";
                if !allow_write {(403,json!({"error":"write access disabled"}))}
                else { match read_bounded(&mut req,1024*1024) {
                    None => (413,json!({"error":"known body size up to 1 MiB required"})),
                    Some(bytes) => match parse_json_body(&bytes) {
                        Err(e) => e,
                        Ok(body) => match parity.as_mut() {
                            Some(p) => {
                                let out=crate::native_docs::patch(&mut lib, p, &doc_id, &body);
                                if out.0==200 { hooks.emit(&lib,p,"doc.updated",Some(&out.1),None); }
                                out
                            },
                            None => (503,json!({"error":"parity store unavailable"}))
                        }
                    }
                } }
            } else if sub == "versions" && req.method()==&Method::Get {
                event="doc-versions";
                crate::native_docs::versions(&lib, &doc_id)
            } else if sub == "reminders" && req.method()==&Method::Post {
                event="reminders";
                if !allow_write {(403,json!({"error":"write access disabled"}))}
                else { match read_bounded(&mut req,1024*1024) {
                    None => (413,json!({"error":"known body size up to 1 MiB required"})),
                    Some(bytes) => crate::native_apps::reminder_add(&mut lib,&doc_id,&serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_|json!({})))
                } }
            } else if sub.starts_with("reminders/") && req.method()==&Method::Patch {
                event="reminders";
                if !allow_write {(403,json!({"error":"write access disabled"}))}
                else { match read_bounded(&mut req,1024*1024) {
                    None => (413,json!({"error":"known body size up to 1 MiB required"})),
                    Some(bytes) => crate::native_apps::reminder_update(&mut lib,&doc_id,&url_segment(&sub["reminders/".len()..]),&serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_|json!({})))
                } }
            } else if sub.starts_with("reminders/") && req.method()==&Method::Delete {
                event="reminders";
                if !allow_write {(403,json!({"error":"write access disabled"}))}
                else { crate::native_apps::reminder_remove(&mut lib,&doc_id,&url_segment(&sub["reminders/".len()..])) }
            } else if sub == "suggest" && req.method()==&Method::Get {
                event="suggest";
                crate::native_apps::suggest_get(&lib,&doc_id)
            } else if (sub == "suggest/accept" || sub == "suggest/dismiss") && req.method()==&Method::Post {
                event="suggest";
                if !allow_write {(403,json!({"error":"write access disabled"}))}
                else { match read_bounded(&mut req,1024*1024) {
                    None => (413,json!({"error":"known body size up to 1 MiB required"})),
                    Some(bytes) => match parity.as_mut() {
                        Some(p) => crate::native_apps::suggest_accept_dismiss(&mut lib,p,&doc_id,sub=="suggest/accept",&serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_|json!({}))),
                        None => (503,json!({"error":"parity store unavailable"}))
                    }
                } }
            } else if sub == "text" && req.method()==&Method::Get {
                event="doc-text";
                match lib.document(&doc_id) {
                    Err(_)=>(404,json!({"error":"Document not found"})),
                    Ok(_)=>{ content_type="text/plain; charset=utf-8".to_string(); text_body=Some(lib.read_text(&doc_id).ok().flatten().unwrap_or_default()); (200,Value::Null) }
                }
            } else if sub == "raw" && req.method()==&Method::Get {
                // The source file, only when it sits inside a watched folder. Whole file, no ranges.
                event="doc-raw";
                match lib.document(&doc_id) {
                    Err(_)=>(404,json!({"error":"Document not found"})),
                    Ok(found)=>{
                        let doc=&found["document"];
                        let file=doc["path"].as_str().unwrap_or("").to_string();
                        let name=doc["name"].as_str().unwrap_or("file").replace(['"','\r','\n','\\'],"_");
                        if file.is_empty() || root_of(&watched,&file).is_none() { (404,json!({"error":"The file is not on disk"})) }
                        else {
                            let size=std::fs::metadata(&file).map(|m|m.len()).unwrap_or(0);
                            if !std::path::Path::new(&file).is_file() { (404,json!({"error":"The file is not on disk"})) }
                            else {
                                // One byte range (bytes=a-b, a-, -n) reads only that slice, so large files stream in pieces.
                                let range=req.headers().iter().find(|h|h.field.equiv("Range")).map(|h|h.value.as_str().to_string());
                                let parsed=range.as_deref().and_then(|r|r.strip_prefix("bytes=")).and_then(|r|r.split_once('-')).and_then(|(a,b)|{
                                    if a.is_empty() { let n:u64=b.parse().ok()?; if n==0||size==0 {return None;} Some((size.saturating_sub(n),size-1)) }
                                    else { let start:u64=a.parse().ok()?; let end:u64=if b.is_empty(){size.saturating_sub(1)}else{b.parse().ok()?}; Some((start,end.min(size.saturating_sub(1)))) }
                                });
                                let ctype=doc["mime"].as_str().filter(|m|!m.is_empty()).unwrap_or("application/octet-stream").to_string();
                                let unsatisfiable=range.is_some() && match parsed { Some((a,b))=>a>b||a>=size, None=>true };
                                if unsatisfiable {
                                    let r=Response::from_data(Vec::new()).with_status_code(StatusCode(416))
                                        .with_header(Header::from_bytes("Content-Range".as_bytes(),format!("bytes */{size}").as_bytes()).unwrap());
                                    let _=lib.log("doc-raw",416); let _=req.respond(r); continue;
                                }
                                let (start,end)=parsed.unwrap_or((0,size.saturating_sub(1)));
                                let len=if size==0 {0} else {end-start+1};
                                if len>256*1024*1024 { (413,json!({"error":"Ask for a smaller range; the native engine serves up to 256 MB at a time"})) }
                                else {
                                    use std::io::{Read,Seek,SeekFrom};
                                    let bytes=std::fs::File::open(&file).and_then(|mut f|{f.seek(SeekFrom::Start(start))?;let mut buf=vec![0u8;len as usize];f.read_exact(&mut buf)?;Ok(buf)});
                                    match bytes {
                                        Ok(bytes)=>{
                                            if param("download")==Some("1") { disposition=Some(format!("attachment; filename=\"{name}\"")); }
                                            if parsed.is_some() {
                                                let mut r=Response::from_data(bytes).with_status_code(StatusCode(206))
                                                    .with_header(Header::from_bytes("Content-Type".as_bytes(),ctype.as_bytes()).unwrap())
                                                    .with_header(Header::from_bytes("Accept-Ranges".as_bytes(),"bytes".as_bytes()).unwrap())
                                                    .with_header(Header::from_bytes("Cache-Control".as_bytes(),"no-store".as_bytes()).unwrap())
                                                    .with_header(Header::from_bytes("Content-Range".as_bytes(),format!("bytes {start}-{end}/{size}").as_bytes()).unwrap());
                                                if let Some(d)=&disposition { r=r.with_header(Header::from_bytes("Content-Disposition".as_bytes(),d.as_bytes()).unwrap()); }
                                                let _=lib.log("doc-raw",206); let _=req.respond(r); continue;
                                            }
                                            content_type=ctype; bytes_body=Some(bytes); (200,Value::Null)
                                        },
                                        Err(_)=>(404,json!({"error":"The file is not on disk"}))
                                    }
                                }
                            }
                        }
                    }
                }
            } else if sub == "history" && req.method()==&Method::Get {
                event="doc-history";
                crate::native_docs::history(&lib, &doc_id)
            } else if sub.starts_with("versions/") && sub.ends_with("/restore") && req.method()==&Method::Post {
                event="version-restore";
                crate::native_docs::version_restore()
            } else if sub.starts_with("versions/") && sub.ends_with("/file") && req.method()==&Method::Get {
                let n:u64=sub.trim_start_matches("versions/").trim_end_matches("/file").trim_matches('/').parse().unwrap_or(0);
                let (status,bytes,mime)=crate::native_docs::version_file(&lib,&doc_id,n);
                let response=Response::from_data(bytes).with_status_code(StatusCode(status))
                    .with_header(Header::from_bytes("Content-Type".as_bytes(),mime.as_bytes()).unwrap())
                    .with_header(Header::from_bytes("Cache-Control","no-store").unwrap());
                let _=req.respond(response);
                if let Err(e)=lib.log("version-file",status){eprintln!("Operational logging unavailable: {e}");}
                continue;
            } else if req.method()==&Method::Get {
                (404,json!({"error":"route unavailable"}))
            } else {
                (405,json!({"error":"method unavailable"}))
            }
        }
        else if is_parity_path(&path) {
            event="parity";
            let method=req.method().as_str().to_string();
            // A GET carries no body, so it is never asked for a content length.
            let payload=if method=="GET"{Some(Vec::new())}else{read_bounded(&mut req,1024*1024)};
            if !allow_write && method!="GET" { (403,json!({"error":"write access disabled"})) }
            else { match payload {
                None => (413,json!({"error":"known body size up to 1 MiB required"})),
                Some(bytes) => match parity.as_mut().and_then(|p|crate::native_parity_http::handle(p,&method,&path,&params,&bytes)) {
                    Some(mut r) => {
                        if let Some((ct,text))=r.text { content_type=ct; text_body=Some(text); }
                        if allow_write { apply_record_changes(&mut lib,&path,&method,&mut r.body); }
                        if method!="GET" && path=="/api/settings" { if let (Some(m),Some(p))=(models.as_ref(),parity.as_ref()) { m.refresh(p); } }
                        (r.status,r.body)
                    }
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
        let mut response=match bytes_body{
            Some(b)=>Response::from_data(b).with_status_code(StatusCode(code)),
            None=>Response::from_string(text_body.unwrap_or_else(||body.to_string())).with_status_code(StatusCode(code)),
        }
            .with_header(Header::from_bytes("Content-Type".as_bytes(),content_type.as_bytes()).unwrap())
            .with_header(Header::from_bytes("Cache-Control","no-store").unwrap())
            .with_header(Header::from_bytes("X-Content-Type-Options","nosniff").unwrap());
        if let Some(d)=disposition{if let Ok(h)=Header::from_bytes("Content-Disposition".as_bytes(),d.as_bytes()){response=response.with_header(h);}}
        if method_label!="GET" && path.starts_with("/api/") && !path.starts_with("/api/debug/") {
            let masked:String=path.split('/').map(|seg| if seg.starts_with("doc_")||seg.starts_with("root_")||seg.starts_with("tag_")||seg.starts_with("view_")||seg.starts_with("rule_"){"*"}else{seg}).collect::<Vec<_>>().join("/");
            crate::native_ops::applog(lib.dir(),"audit","action",&format!("{} {} -> {}",method_label,masked,code),None);
        }
        let _=req.respond(response);
        if let Err(e)=lib.log(event,code){eprintln!("Operational logging unavailable: {e}");}
        // Shutdown touch: leave cleanly after the reply, so the remote listener and queue worker stop and the store closes.
        if crate::native_ops::shutdown_requested(){
            if let Some(r)=remote.take(){r.stop();}
            drop(models);
            let _=lib.log("shutdown",200);
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests{
 use super::*;
 use serde_json::json;
 fn store()->(std::path::PathBuf,crate::storage::Storage){
  let dir=std::env::temp_dir().join(format!("pg-service-{}-{}",std::process::id(),std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
  let lib=crate::storage::Storage::open(&dir,true).unwrap();(dir,lib)
 }

 #[test]
 fn a_bulk_edit_is_capped_and_reports_the_remainder(){
  let (dir,mut lib)=store();
  let items=(0..1500).map(|n|json!({"id":format!("missing-{n}"),"revision":1,"patch":{"notes":"x"}})).collect::<Vec<_>>();
  let mut body=json!({"affected":items});
  apply_record_changes(&mut lib,"/api/rules","PATCH",&mut body);
  assert_eq!(body["applied"],json!(0));
  assert_eq!(body["conflicts"],json!(1000),"at most a thousand records are touched in one request");
  assert_eq!(body["remaining"],json!(500));
  assert_eq!(body["truncated"],json!(true));
  let mut small=json!({"affected":[{"id":"a","revision":1,"patch":{}},{"name":"no id"}]});
  apply_record_changes(&mut lib,"/api/rules","PATCH",&mut small);
  assert_eq!(small["skipped"],json!(1),"an item without id, revision or patch is counted, not silently dropped");
  assert_eq!(small["remaining"],json!(0));
  assert!(small.get("truncated").is_none());
  let _=std::fs::remove_dir_all(dir);
 }

 #[test]
 fn a_path_belongs_to_the_longest_matching_root_under_any_separator(){
  let (dir,_lib)=store();
  let inner=dir.join("work");std::fs::create_dir_all(inner.join("sub")).unwrap();
  let roots=vec![dir.clone(),inner.clone()];
  // A file that exists resolves through its own canonical form; the missing-file cases below
  // exercise the ancestor fallback.
  std::fs::write(inner.join("sub").join("report.pdf"),"x").unwrap();
  let hit=root_of(&roots,inner.join("sub/report.pdf").to_str().unwrap()).expect("a root owns the file");
  assert_eq!(hit,inner,"the longest matching root wins");
  assert!(root_of(&roots,dir.join("elsewhere/report.pdf").to_str().unwrap()).is_some());
  assert!(root_of(&roots,"/tmp/not-a-watched-folder/report.pdf").is_none());
  assert!(root_of(&roots,dir.to_str().unwrap()).is_some(),"the root folder itself belongs to its root");
  let extended=format!("//?/{}",inner.join("sub/a.pdf").to_str().unwrap());
  assert_eq!(root_of(&roots,&extended),Some(inner.clone()),"an extended-length path resolves to the same root");
  // The Windows 8.3 case in miniature: a path that reaches the same folder through a different
  // spelling (here a symlinked ancestor) must still resolve to the root, even for a file that does
  // not exist yet, because the nearest existing ancestor canonicalizes to the root's own form.
  #[cfg(unix)]
  {
    let alias=dir.join("alias");
    std::os::unix::fs::symlink(&inner,&alias).unwrap();
    let through_alias=alias.join("sub").join("not-created-yet.pdf");
    assert_eq!(root_of(&roots,through_alias.to_str().unwrap()),Some(inner.clone()),
      "a differently spelled path still lands under its root");
    let missing_dir=alias.join("no-such-folder").join("x.pdf");
    assert!(root_of(&roots,missing_dir.to_str().unwrap()).is_some(),
      "a missing folder under an aliased root still resolves");
  }
  let _=std::fs::remove_dir_all(dir);
 }
}
