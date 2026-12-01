//! HTTP routes for the parity store: settings, registries, fields, views and rules.
//! Pure routing over a Parity handle, so the service owns authentication and the router stays testable.
use crate::native_parity::Parity;
use serde_json::{json, Value};

pub struct Reply { pub status: u16, pub body: Value, pub text: Option<(String, String)> }

fn reply(status: u16, body: Value) -> Option<Reply> { Some(Reply { status, body, text: None }) }
fn plain(status: u16, content_type: &str, text: String) -> Option<Reply> {
    Some(Reply { status, body: Value::Null, text: Some((content_type.to_string(), text)) })
}

/// A refusal is reported with the status its message describes, so clients can tell a conflict
/// (reload and retry) from a bad request.
fn refused(message: &str) -> Option<Reply> {
    let status = if message.contains("not found") { 404 }
        else if message.contains("already exists") || message.contains("already uses") || message.contains("changed since") { 409 }
        else if message.contains("missing") { 404 }
        else { 400 };
    reply(status, json!({"error": message}))
}

fn parse(body: &[u8]) -> Result<Value, String> {
    if body.is_empty() { return Ok(json!({})); }
    serde_json::from_slice::<Value>(body).map_err(|_| "request body must be JSON".to_string())
}

fn created(v: Value) -> Option<Reply> { reply(201, v) }

/// Handle one parity request. Returns None when the path is not a parity route.
pub fn handle(parity: &mut Parity, method: &str, path: &str, query: &[(String, String)], body: &[u8]) -> Option<Reply> {
    let seg: Vec<&str> = path.trim_matches('/').split('/').collect();
    let param = |key: &str| query.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str());
    let id = |i: usize| seg.get(i).copied().unwrap_or("");
    let body = || parse(body);
    match (method, seg.as_slice()) {
        ("GET", ["api", "settings"]) => match parity.settings() { Ok(v) => reply(200, v), Err(e) => refused(&e.to_string()) },
        ("PATCH", ["api", "settings"]) => {
            let parsed = match body() { Ok(v) => v, Err(e) => return refused(&e) };
            let revision = parsed.get("revision").and_then(Value::as_u64);
            // The revision is the caller's concurrency token, not a setting, so it never reaches the patch.
            let patch = match parsed.get("patch") {
                Some(patch) => patch.clone(),
                None => {
                    let mut body = parsed.clone();
                    if let Some(obj) = body.as_object_mut() { obj.remove("revision"); }
                    body
                }
            };
            match parity.patch_settings(&patch, revision) { Ok(v) => reply(200, v), Err(e) => refused(&e.to_string()) }
        }
        ("GET", ["api", "registries"]) => match parity.registries() { Ok(v) => reply(200, v), Err(e) => refused(&e.to_string()) },
        // One kind on its own, the way the UI's registry screens ask for it.
        ("GET", ["api", "registries", kind]) => match parity.registry_rows(kind) { Ok(v) => reply(200, json!({"entries": v})), Err(e) => refused(&e.to_string()) },
        ("POST", ["api", "registries", kind]) => {
            let parsed = match body() { Ok(v) => v, Err(e) => return refused(&e) };
            let name = parsed["name"].as_str().unwrap_or("");
            match parity.registry_add(kind, name, parsed["color"].as_str()) { Ok(v) => created(v), Err(e) => refused(&e.to_string()) }
        }
        ("PATCH", ["api", "registries", kind, entry]) => {
            let parsed = match body() { Ok(v) => v, Err(e) => return refused(&e) };
            match parity.registry_rename(kind, entry, parsed["name"].as_str(), parsed["color"].as_str()) {
                Ok(v) => reply(200, v), Err(e) => refused(&e.to_string())
            }
        }
        ("DELETE", ["api", "registries", kind, entry]) => match parity.registry_delete(kind, entry) {
            Ok(v) => reply(200, v), Err(e) => refused(&e.to_string())
        },
        ("GET", ["api", "fields"]) => match parity.fields() { Ok(v) => reply(200, v), Err(e) => refused(&e.to_string()) },
        ("POST", ["api", "fields"]) => {
            let parsed = match body() { Ok(v) => v, Err(e) => return refused(&e) };
            match parity.field_add(&parsed) { Ok(v) => created(v), Err(e) => refused(&e.to_string()) }
        }
        ("PATCH", ["api", "fields", field]) => {
            let parsed = match body() { Ok(v) => v, Err(e) => return refused(&e) };
            match parity.field_update(field, &parsed) { Ok(v) => reply(200, v), Err(e) => refused(&e.to_string()) }
        }
        ("DELETE", ["api", "fields", field]) => match parity.field_delete(field) {
            Ok(v) => reply(200, v), Err(e) => refused(&e.to_string())
        },
        ("GET", ["api", "views"]) => match parity.views() { Ok(v) => reply(200, v), Err(e) => refused(&e.to_string()) },
        ("POST", ["api", "views"]) => {
            let parsed = match body() { Ok(v) => v, Err(e) => return refused(&e) };
            match parity.view_add(&parsed) { Ok(v) => created(v), Err(e) => refused(&e.to_string()) }
        }
        ("PATCH", ["api", "views", view]) => {
            let parsed = match body() { Ok(v) => v, Err(e) => return refused(&e) };
            match parity.view_update(view, &parsed) { Ok(v) => reply(200, v), Err(e) => refused(&e.to_string()) }
        }
        ("DELETE", ["api", "views", view]) => match parity.view_delete(view) {
            Ok(v) => reply(200, v), Err(e) => refused(&e.to_string())
        },
        ("GET", ["api", "rules"]) => match parity.rules() { Ok(v) => reply(200, v), Err(e) => refused(&e.to_string()) },
        ("POST", ["api", "rules"]) => {
            let parsed = match body() { Ok(v) => v, Err(e) => return refused(&e) };
            match parity.rule_add(&parsed) { Ok(v) => created(v), Err(e) => refused(&e.to_string()) }
        }
        ("POST", ["api", "rules", "test"]) => {
            let parsed = match body() { Ok(v) => v, Err(e) => return refused(&e) };
            match parity.rule_test(&parsed) { Ok(v) => reply(200, v), Err(e) => refused(&e.to_string()) }
        }
        ("POST", ["api", "rules", "plan"]) => {
            let parsed = match body() { Ok(v) => v, Err(e) => return refused(&e) };
            let ids: Option<Vec<String>> = parsed["ids"].as_array().map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect());
            match parity.rules_plan(ids.as_deref()) { Ok(v) => reply(200, v), Err(e) => refused(&e.to_string()) }
        }
        ("POST", ["api", "rules", "apply"]) => {
            // Plan first; the service applies each item through the revision-checked edit path.
            let parsed = match body() { Ok(v) => v, Err(e) => return refused(&e) };
            let ids: Option<Vec<String>> = parsed["ids"].as_array().map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect());
            match parity.rules_plan(ids.as_deref()) {
                Ok(mut plan) => { plan["dryRun"] = json!(parsed["dryRun"] == true); reply(200, plan) }
                Err(e) => refused(&e.to_string())
            }
        }
        ("PATCH", ["api", "rules", rule]) => {
            let parsed = match body() { Ok(v) => v, Err(e) => return refused(&e) };
            match parity.rule_update(rule, &parsed) { Ok(v) => reply(200, v), Err(e) => refused(&e.to_string()) }
        }
        ("DELETE", ["api", "rules", rule]) => match parity.rule_delete(rule) {
            Ok(v) => reply(200, v), Err(e) => refused(&e.to_string())
        },
        ("GET", ["api", "docs"]) => {
            // The table's own query: keyword search, filters, sorts, a saved view, paging.
            let json_param = |key: &str| param(key).and_then(|raw| serde_json::from_str::<Value>(raw).ok());
            let mut opts = json!({});
            let mut view: Option<Value> = None;
            if let Some(id) = param("view") {
                if let Ok(views) = parity.views() {
                    view = views["views"].as_array().and_then(|list| list.iter().find(|v| v["id"].as_str() == Some(id)).cloned());
                }
            }
            for key in ["q", "rootId", "folder", "groupBy"] {
                if let Some(v) = param(key) { opts[key] = json!(v); }
            }
            if param("trashed") == Some("1") { opts["includeTrashed"] = json!(true); }
            if param("missing") == Some("1") { opts["missing"] = json!(true); }
            for key in ["limit", "offset"] {
                if let Some(v) = param(key).and_then(|raw| raw.parse::<u64>().ok()) { opts[key] = json!(v); }
            }
            if let Some(filters) = json_param("filters") { opts["filters"] = filters; }
            if let Some(sorts) = json_param("sorts") { opts["sorts"] = sorts; }
            if let Some(view) = &view {
                if opts["filters"].is_null() && view["filters"].is_array() { opts["filters"] = view["filters"].clone(); }
                if opts["sorts"].is_null() && view["sorts"].is_array() { opts["sorts"] = view["sorts"].clone(); }
                if opts["groupBy"].is_null() && view["groupBy"].is_string() { opts["groupBy"] = view["groupBy"].clone(); }
            }
            match parity.documents() {
                Ok(docs) => {
                    // Keyword search also reads the extracted text, like the Node engine did.
                    let q = opts["q"].as_str().unwrap_or("").to_string();
                    if !q.trim().is_empty() {
                        let hits = parity.text_hits(&q);
                        if !hits.is_empty() { opts["textHits"] = json!(hits); }
                    }
                    let mut page = crate::native_query::query(&docs, &opts);
                    if param("mode").map(|m| m != "keyword").unwrap_or(false) {
                        page["note"] = json!("Semantic search is not available in the native engine yet; showing keyword results.");
                    }
                    reply(200, page)
                }
                Err(e) => refused(&e.to_string())
            }
        }
        ("GET", ["api", "folders"]) => match parity.documents() {
            Ok(docs) => reply(200, crate::native_query::folders(&docs, param("rootId").unwrap_or(""))),
            Err(e) => refused(&e.to_string())
        },
        ("GET", ["api", "stats"]) => match parity.documents() {
            Ok(docs) => reply(200, crate::native_query::stats(&docs)),
            Err(e) => refused(&e.to_string())
        },
        ("GET", ["api", "export.csv"]) => match parity.documents() {
            Ok(docs) => {
                // Requested column ids become the same labels the table shows.
                let known = parity.fields().ok().and_then(|f| f["fields"].as_array().cloned()).unwrap_or_default();
                let fields: Vec<Value> = param("fields").map(|list| list.split(',').filter(|f| !f.trim().is_empty())
                    .map(|f| {
                        let id = f.trim();
                        let label = known.iter().find(|field| field["id"].as_str() == Some(id))
                            .and_then(|field| field["name"].as_str().map(str::to_string)).unwrap_or_else(|| id.to_string());
                        json!({"id": id, "label": label})
                    }).collect()).unwrap_or_default();
                let opts = json!({"q": param("q").unwrap_or(""), "includeTrashed": param("trashed") == Some("1"),
                    "rootId": param("rootId").unwrap_or(""), "folder": param("folder").unwrap_or("")});
                let filtered: Vec<(Value, u64)> = {
                    let ids: std::collections::HashSet<String> = crate::native_query::query(&docs, &opts)["docs"].as_array()
                        .map(|rows| rows.iter().filter_map(|r| r["id"].as_str().map(str::to_string)).collect()).unwrap_or_default();
                    docs.into_iter().filter(|(d, _)| ids.contains(d["id"].as_str().unwrap_or(""))).collect()
                };
                plain(200, "text/csv; charset=utf-8", crate::native_query::csv(&filtered, &fields))
            }
            Err(e) => refused(&e.to_string())
        },
        ("GET", ["api", "schema"]) => {
            // One call for everything the table needs to render itself.
            match (parity.fields(), parity.views(), parity.registries()) {
                (Ok(fields), Ok(views), Ok(registries)) => reply(200, json!({"fields": fields["fields"], "views": views["views"], "registries": registries})),
                _ => refused("the schema could not be read")
            }
        }
        _ => {
            let _ = (param, id);
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};

    fn library() -> (PathBuf, Parity) {
        let dir = std::env::temp_dir().join(format!("pg-parity-http-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        crate::storage::Storage::open(&dir, true).unwrap();
        let parity = Parity::open(&dir).unwrap();
        (dir, parity)
    }
    fn cleanup(dir: &Path) { let _ = std::fs::remove_dir_all(dir); }
    fn call(parity: &mut Parity, method: &str, path: &str, body: &str) -> (u16, Value) {
        let r = handle(parity, method, path, &[], body.as_bytes()).expect("a parity route");
        (r.status, r.body)
    }

    #[test]
    fn unknown_paths_fall_through_to_the_service() {
        let (dir, mut parity) = library();
        assert!(handle(&mut parity, "GET", "/api/status", &[], b"").is_none());
        assert!(handle(&mut parity, "GET", "/api/settings/extra", &[], b"").is_none());
        cleanup(&dir);
    }

    fn imported_library() -> (PathBuf, Parity) {
        let base = std::env::temp_dir().join(format!("pg-parity-docs-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let source = base.join("source");
        std::fs::create_dir_all(&source).unwrap();
        let docs = json!({"version": 1, "documents": [
            {"id": "a", "name": "فاتورة الكهرباء.pdf", "relPath": "فواتير/2026/فاتورة الكهرباء.pdf", "rootId": "r1",
             "ext": ".pdf", "kind": "pdf", "size": 100, "mtime": 1767225600, "docDate": "2026-01-31",
             "amount": 250, "docType": "Invoice", "tags": ["Utilities"], "correspondent": "شركة الكهرباء",
             "summary": "", "notes": "", "excerpt": "كهرباء يناير", "versions": [{"n": 1}]},
            {"id": "b", "name": "عقد.docx", "relPath": "عقود/عقد.docx", "rootId": "r1", "ext": ".docx", "kind": "doc",
             "size": 20, "mtime": 1767312000, "docType": "Contract", "tags": [], "summary": "", "notes": "", "excerpt": "", "versions": []}
        ]});
        std::fs::write(source.join("db.json"), docs.to_string()).unwrap();
        let data = base.join("native");
        crate::storage::Storage::open(&data, true).unwrap().import(&source).unwrap();
        let parity = Parity::open(&data).unwrap();
        (base, parity)
    }

    #[test]
    fn document_query_folder_stats_and_csv_routes_serve_the_table() {
        let (dir, mut parity) = imported_library();
        let call_q = |parity: &mut Parity, path: &str, query: &[(String, String)]| {
            let r = handle(parity, "GET", path, query, b"").expect("a parity route");
            (r.status, r.body, r.text)
        };
        let q = |k: &str, v: &str| (k.to_string(), v.to_string());
        let (status, page, _) = call_q(&mut parity, "/api/docs", &[]);
        assert_eq!(status, 200);
        assert_eq!(page["total"], json!(2));
        assert_eq!(page["docs"][0]["revision"], json!(0));
        let (_, searched, _) = call_q(&mut parity, "/api/docs", &[q("q", "فاتوره")]);
        assert_eq!(searched["total"], json!(1));
        assert_eq!(searched["docs"][0]["id"], json!("a"));
        let filters = serde_json::to_string(&json!([{"field": "docType", "op": "is", "value": "contract"}])).unwrap();
        let (_, filtered, _) = call_q(&mut parity, "/api/docs", &[q("filters", &filters)]);
        assert_eq!(filtered["docs"][0]["id"], json!("b"));
        let (_, tree, _) = call_q(&mut parity, "/api/folders", &[q("rootId", "r1")]);
        assert_eq!(tree["folders"].as_array().unwrap().len(), 3, "nested folders each get their own row");
        let (_, stats, _) = call_q(&mut parity, "/api/stats", &[]);
        assert_eq!(stats["documents"], json!(2));
        assert_eq!(stats["byKind"]["pdf"], json!(1));
        let (status, _, text) = call_q(&mut parity, "/api/export.csv", &[q("fields", "name,amount")]);
        assert_eq!(status, 200);
        let (content_type, body) = text.expect("CSV is returned as text");
        assert!(content_type.starts_with("text/csv"));
        assert!(body.starts_with('\u{feff}'));
        assert!(body.contains("Name,Amount"), "requested column ids become the table labels: {body}");
        assert!(body.contains("فاتورة الكهرباء.pdf"));
        assert!(handle(&mut parity, "GET", "/api/docs", &[], b"").is_some());
        cleanup(&dir);
    }

    fn library_with_store() -> (PathBuf, Parity, crate::storage::Storage) {
        let dir = std::env::temp_dir().join(format!("pg-parity-secret-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let source = dir.join("source");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::write(source.join("db.json"), json!({"version": 1, "documents": [
            {"id": "a", "name": "عقد.docx", "relPath": "عقود/عقد.docx", "rootId": "r1", "ext": ".docx",
             "kind": "doc", "size": 20, "mtime": 1767312000, "tags": [], "versions": []}
        ]}).to_string()).unwrap();
        let mut store = crate::storage::Storage::open(&dir, true).unwrap();
        store.import(&source).unwrap();
        let parity = Parity::open(&dir).unwrap();
        (dir, parity, store)
    }

    #[test]
    fn a_stored_api_key_never_leaves_through_settings_status_mcp_or_the_log() {
        let (dir, mut parity, store) = library_with_store();
        let secret = "sk-live-should-never-be-echoed";
        let (status, saved) = call(&mut parity, "PATCH", "/api/settings", &format!(r#"{{"revision":1,"ai":{{"apiKey":"{secret}"}}}}"#));
        assert_eq!(status, 200);
        assert!(!saved.to_string().contains(secret), "the write reply must not echo the key");
        assert_eq!(saved["secretsSet"]["ai.apiKey"], json!(true));
        let (status, view) = call(&mut parity, "GET", "/api/settings", "");
        assert_eq!(status, 200);
        assert!(!view.to_string().contains(secret), "GET settings must not return the key");
        assert_eq!(view["secretsSet"]["ai.apiKey"], json!(true), "the client still learns a key is set");
        let status_view = store.status().unwrap();
        assert!(!status_view.to_string().contains(secret), "the status route must not carry the key");
        let mcp = crate::native_mcp::handle(&store, &json!({"jsonrpc":"2.0","id":1,"method":"tools/call",
            "params":{"name":"get_status","arguments":{}}})).expect("get_status answers");
        assert!(!mcp.to_string().contains(secret), "MCP get_status must not carry the key");
        let listed = crate::native_mcp::handle(&store, &json!({"jsonrpc":"2.0","id":2,"method":"tools/list"})).unwrap();
        assert!(!listed.to_string().contains(secret), "the MCP tool list must not carry the key");
        store.log("parity", 200).unwrap();
        store.log(secret, 200).unwrap();
        let logs = std::fs::read_dir(dir.join("native-logs")).unwrap()
            .map(|e| std::fs::read_to_string(e.unwrap().path()).unwrap()).collect::<String>();
        assert!(!logs.contains(secret), "no log line may contain the key, even as a label: {logs}");
        assert!(logs.contains("unknown-route"), "an unrecognized label is collapsed, not written through");
        cleanup(&dir);
    }

    #[test]
    fn settings_routes_return_a_redacted_view_and_refuse_stale_writes() {
        let (dir, mut parity) = library();
        let (status, view) = call(&mut parity, "GET", "/api/settings", "");
        assert_eq!(status, 200);
        assert_eq!(view["settings"]["port"], json!(8737));
        let (status, saved) = call(&mut parity, "PATCH", "/api/settings", r##"{"revision":1,"watch":false,"ai":{"apiKey":"sk-hidden"}}"##);
        assert_eq!(status, 200);
        assert_eq!(saved["revision"], json!(2));
        assert_eq!(saved["settings"]["watch"], json!(false));
        assert!(!saved.to_string().contains("sk-hidden"));
        let (status, _) = call(&mut parity, "PATCH", "/api/settings", r##"{"revision":1,"watch":true}"##);
        assert_eq!(status, 409);
        let (status, _) = call(&mut parity, "PATCH", "/api/settings", r##"{"port":0}"##);
        assert_eq!(status, 400);
        let (status, _) = call(&mut parity, "PATCH", "/api/settings", "not json");
        assert_eq!(status, 400);
        cleanup(&dir);
    }

    #[test]
    fn registry_field_view_and_rule_routes_cover_the_crud_surface() {
        let (dir, mut parity) = library();
        let (status, made) = call(&mut parity, "POST", "/api/registries/tags", r##"{"name":"Bills","color":"#10b981"}"##);
        assert_eq!(status, 201);
        let id = made["entry"]["id"].as_str().unwrap().to_string();
        assert_eq!(call(&mut parity, "PATCH", &format!("/api/registries/tags/{id}"), r##"{"name":"Utilities"}"##).0, 200);
        assert_eq!(call(&mut parity, "DELETE", &format!("/api/registries/tags/{id}"), "").0, 200);
        assert_eq!(call(&mut parity, "DELETE", &format!("/api/registries/tags/{id}"), "").0, 404);
        assert_eq!(call(&mut parity, "POST", "/api/registries/colours", r##"{"name":"red"}"##).0, 400);

        assert_eq!(call(&mut parity, "GET", "/api/fields", "").1["fields"].as_array().unwrap().len(), 17);
        let (status, field) = call(&mut parity, "POST", "/api/fields", r##"{"name":"Reference","type":"text"}"##);
        assert_eq!(status, 201);
        let fid = field["id"].as_str().unwrap().to_string();
        assert_eq!(call(&mut parity, "PATCH", &format!("/api/fields/{fid}"), r##"{"hidden":true}"##).1["hidden"], json!(true));
        assert_eq!(call(&mut parity, "DELETE", &format!("/api/fields/{fid}"), "").0, 200);
        assert_eq!(call(&mut parity, "DELETE", "/api/fields/name", "").0, 400, "built-in fields stay");

        assert_eq!(call(&mut parity, "GET", "/api/views", "").1["views"].as_array().unwrap().len(), 2);
        let (status, view) = call(&mut parity, "POST", "/api/views", r##"{"name":"Unpaid"}"##);
        assert_eq!(status, 201);
        let vid = view["id"].as_str().unwrap().to_string();
        assert_eq!(call(&mut parity, "PATCH", &format!("/api/views/{vid}"), r##"{"name":"Unpaid invoices"}"##).1["name"], json!("Unpaid invoices"));
        assert_eq!(call(&mut parity, "DELETE", &format!("/api/views/{vid}"), "").0, 200);

        let (status, rule) = call(&mut parity, "POST", "/api/rules", r##"{"name":"Invoices","conditions":[{"field":"ext","op":"is","value":"pdf"}],"actions":{"docType":"Invoice"}}"##);
        assert_eq!(status, 201);
        let rid = rule["id"].as_str().unwrap().to_string();
        assert_eq!(call(&mut parity, "GET", "/api/rules", "").1["rules"].as_array().unwrap().len(), 1);
        assert_eq!(call(&mut parity, "POST", "/api/rules/test", r##"{"conditions":[{"field":"ext","op":"is","value":"pdf"}]}"##).1["matches"], json!(0));
        assert_eq!(call(&mut parity, "POST", "/api/rules/plan", "{}").1["checked"], json!(0));
        assert_eq!(call(&mut parity, "PATCH", &format!("/api/rules/{rid}"), r##"{"enabled":false}"##).1["enabled"], json!(false));
        assert_eq!(call(&mut parity, "DELETE", &format!("/api/rules/{rid}"), "").0, 200);
        assert_eq!(call(&mut parity, "POST", "/api/rules", r##"{"name":"Empty"}"##).0, 400);

        let (status, schema) = call(&mut parity, "GET", "/api/schema", "");
        assert_eq!(status, 200);
        assert_eq!(schema["fields"].as_array().unwrap().len(), 17);
        assert_eq!(schema["registries"]["tags"].as_array().unwrap().len(), 0);
        cleanup(&dir);
    }
}
