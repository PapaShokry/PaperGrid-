//! Phase 1 of the independent Rust engine: strictly read-only legacy-library access.
//! No source file is changed, no watcher is started, and no external process is launched.
use serde_json::{json, Value};
use std::{fs, path::Path};
use crate::norm::normalize;

pub struct Library { db: Value }
impl Library {
    pub fn open(dir: &Path) -> Result<Self, String> {
        let bytes = fs::read(dir.join("db.json")).map_err(|e| format!("cannot read db.json: {e}"))?;
        Self::from_bytes(&bytes)
    }
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, String> {
        let db: Value = serde_json::from_slice(bytes).map_err(|e| format!("invalid db.json: {e}"))?;
        if !db.is_object() || !db["documents"].is_array() { return Err("expected a library object with a documents array".into()); }
        if db["version"].as_u64() != Some(1) { return Err("unsupported library schema version".into()); }
        let mut ids = std::collections::HashSet::new();
        for d in db["documents"].as_array().ok_or("documents array missing")? {
            let id = d["id"].as_str().filter(|s| !s.is_empty()).ok_or("document has no id")?;
            if !ids.insert(id) { return Err("duplicate document id; refusing ambiguous library".into()); }
        }
        Ok(Self { db })
    }
    pub fn status(&self) -> Value {
        let docs = self.db["documents"].as_array().map(Vec::as_slice).unwrap_or(&[]);
        json!({"engine":"rust", "phase":1, "readOnly":true, "schemaVersion":self.db["version"],
            "documents":docs.len(), "activeDocuments":docs.iter().filter(|d| d["trashed"] != true && d["missing"] != true).count(),
            "versions":docs.iter().map(|d| d["versions"].as_array().map_or(0, |v| v.len())).sum::<usize>(),
            "roots":self.db["roots"].as_array().map_or(0, |v| v.len())})
    }
    pub fn document(&self, id: &str) -> Option<Value> {
        self.db["documents"].as_array()?.iter().find(|d| d["id"].as_str() == Some(id)).cloned()
    }
    pub fn search(&self, query: &str, offset: usize, limit: usize) -> Value {
        let q = normalize(query);
        let terms: Vec<&str> = q.split_whitespace().collect();
        let mut total = 0;
        let mut result = Vec::new();
        for d in self.db["documents"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
            if d["trashed"] == true || d["missing"] == true { continue; }
            let hay = normalize(&["name", "path", "summary", "notes", "excerpt"].iter()
                .filter_map(|k| d[*k].as_str()).collect::<Vec<_>>().join(" "));
            if !terms.iter().all(|t| hay.contains(t)) { continue; }
            if total >= offset && result.len() < limit.min(200) { result.push(d.clone()); }
            total += 1;
        }
        json!({"documents":result, "total":total, "offset":offset, "readOnly":true})
    }
}

pub fn serve(lib: Library, port: u16, token_file: &Path) -> Result<(), String> {
    use tiny_http::{Header, Method, Response, Server, StatusCode};
    // Require a user-supplied secret file, never a token in a command-line argument or URL.
    let token = fs::read_to_string(token_file).map_err(|_| "cannot read token file")?;
    let token = token.trim();
    if token.len() < 32 || token.chars().any(char::is_whitespace) { return Err("token must contain at least 32 non-whitespace bytes".into()); }
    let expected = format!("Bearer {token}");
    let server = Server::http(("127.0.0.1", port)).map_err(|e| e.to_string())?;
    println!("{}", json!({"engine":"rust","readOnly":true,"address":server.server_addr().to_string()}));
    for request in server.incoming_requests() {
        let auth = request.headers().iter().find(|h| h.field.equiv("Authorization")).map(|h| h.value.as_str()).unwrap_or("");
        let origin = request.headers().iter().any(|h| h.field.equiv("Origin"));
        let (code, body) = if !constant_eq(auth.as_bytes(), expected.as_bytes()) {
            (401, json!({"error":"unauthorized"}))
        } else if origin { (403, json!({"error":"browser-origin requests disabled"}))
        } else if request.method() != &Method::Get { (405, json!({"error":"phase 1 is read-only"}))
        } else {
            let (path, query) = request.url().split_once('?').unwrap_or((request.url(), ""));
            let params: Vec<_> = form_urlencoded::parse(query.as_bytes()).into_owned().collect();
            let param = |key: &str| params.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str());
            match path {
                "/api/health" => (200, json!({"ok":true,"engine":"rust","readOnly":true})),
                "/api/status" => (200, lib.status()),
                "/api/docs" => (200, lib.search(param("q").unwrap_or(""), param("offset").and_then(|s| s.parse().ok()).unwrap_or(0), param("limit").and_then(|s| s.parse().ok()).unwrap_or(50))),
                "/api/doc" => match param("id").and_then(|id| lib.document(id)) { Some(d) => (200, d), None => (404, json!({"error":"document not found"})) },
                _ => (404, json!({"error":"route unavailable in phase 1"}))
            }
        };
        let response = Response::from_string(body.to_string()).with_status_code(StatusCode(code))
            .with_header(Header::from_bytes("Content-Type", "application/json; charset=utf-8").unwrap())
            .with_header(Header::from_bytes("Cache-Control", "no-store").unwrap())
            .with_header(Header::from_bytes("X-Content-Type-Options", "nosniff").unwrap());
        let _ = request.respond(response);
    }
    Ok(())
}
pub fn constant_eq(a: &[u8], b: &[u8]) -> bool {
    let mut diff = a.len() ^ b.len();
    for i in 0..a.len().max(b.len()) { diff |= (a.get(i).copied().unwrap_or(0) ^ b.get(i).copied().unwrap_or(0)) as usize; }
    diff == 0
}
