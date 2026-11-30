//! Rust-only SQLite service. Loopback, mandatory auth, read-only unless explicitly enabled.
use serde_json::{json,Value};
use std::{fs,path::Path,io::Write};
use tiny_http::{Header,Method,Response,Server,StatusCode};
type R<T>=Result<T,Box<dyn std::error::Error>>;
pub fn serve(mut lib:crate::storage::Storage,port:u16,token_file:&Path,allow_write:bool)->R<()> {
    let token=fs::read_to_string(token_file)?;let token=token.trim();
    if token.len()<32 || token.chars().any(char::is_whitespace){return Err("token must have at least 32 non-whitespace bytes".into());}
    let expected=format!("Bearer {token}");
    let server=Server::http(("127.0.0.1",port)).map_err(|e|std::io::Error::other(e.to_string()))?;
    println!("{}",json!({"engine":"rust","storage":"sqlite","address":server.server_addr().to_string(),"readOnly":!allow_write}));std::io::stdout().flush()?;
    for mut req in server.incoming_requests(){
        let auth=req.headers().iter().find(|h|h.field.equiv("Authorization")).map(|h|h.value.as_str()).unwrap_or("");
        let origin=req.headers().iter().any(|h|h.field.equiv("Origin"));
        let (path,query)=req.url().split_once('?').unwrap_or((req.url(),""));let path=path.to_string();
        let params:Vec<_>=form_urlencoded::parse(query.as_bytes()).into_owned().collect();
        let param=|key:&str|params.iter().find(|(k,_)|k==key).map(|(_,v)|v.as_str());
        let (code,body)=if !crate::library::constant_eq(auth.as_bytes(),expected.as_bytes()) {(401,json!({"error":"unauthorized"}))}
        else if origin {(403,json!({"error":"browser origins disabled"}))}
        else if req.method()==&Method::Get {
            let result=match path.as_str(){
                "/api/health"=>Ok(json!({"ok":true,"engine":"rust","storage":"sqlite","readOnly":!allow_write})),
                "/api/status"=>lib.status(),
                "/api/docs"=>lib.search(param("q").unwrap_or(""),param("offset").and_then(|s|s.parse().ok()).unwrap_or(0),param("limit").and_then(|s|s.parse().ok()).unwrap_or(50)),
                "/api/doc"=>lib.document(param("id").unwrap_or("")),
                "/api/history"=>lib.history(param("id").unwrap_or("")),
                _=>Err("route unavailable".into())
            };
            match result{Ok(v)=>(200,v),Err(_)=>(404,json!({"error":"resource unavailable"}))}
        }else if req.method()==&Method::Patch && path=="/api/doc" {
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
        }else{(405,json!({"error":"method unavailable"}))};
        let response=Response::from_string(body.to_string()).with_status_code(StatusCode(code))
            .with_header(Header::from_bytes("Content-Type","application/json; charset=utf-8").unwrap())
            .with_header(Header::from_bytes("Cache-Control","no-store").unwrap())
            .with_header(Header::from_bytes("X-Content-Type-Options","nosniff").unwrap());
        let _=req.respond(response);
    }
    Ok(())
}
