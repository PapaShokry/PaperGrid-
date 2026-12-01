//! Rename by naming rules: safe batch apply (dry run, no overwrite, journal), undo, and saved schemes.
//! Preview lives in native_apps.rs; file moves go through the same file actions as a single rename.

use crate::native_parity::Parity;
use crate::storage::Storage;
use serde_json::{json, Value};
use std::path::PathBuf;

fn now_ms() -> i64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0) }
fn dir_of(rel: &str) -> String { rel.replace('\\', "/").rsplit_once('/').map(|(d, _)| d.to_string()).unwrap_or_default() }
fn err(code: u16, m: &str) -> (u16, Value) { (code, json!({"error": m})) }

/// Names inside {braces} that the engine does not know; they would be silently dropped when rendering.
pub fn unknown_tokens(template: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        let after = &rest[open + 1..];
        let Some(close) = after.find('}') else { break };
        let inner = &after[..close];
        let name = inner.split_once(':').map(|(a, _)| a).unwrap_or(inner);
        if !crate::native_apps::VARS.contains(&name) && !out.contains(&name.to_string()) { out.push(name.to_string()); }
        rest = &after[close + 1..];
    }
    out
}

/// What applying one item would do right now, without touching anything.
fn check(lib: &Storage, watched: &[PathBuf], item: &Value) -> (&'static str, String) {
    let id = item["id"].as_str().unwrap_or("");
    let to = item["to"].as_str().unwrap_or("");
    if id.is_empty() || to.is_empty() { return ("invalid", "the item needs an id and a target name".into()); }
    if crate::native_files::safe_name(to).is_none() { return ("invalid", "that file name cannot be used".into()); }
    let Ok(cur) = lib.document(id) else { return ("missing", "document not found".into()) };
    let doc = &cur["document"];
    if doc["trashed"].as_bool().unwrap_or(false) { return ("invalid", "the document is in the trash".into()); }
    let path = doc["path"].as_str().unwrap_or("");
    let Some(root) = crate::native_service::root_of(watched, path) else { return ("invalid", "this document is not inside a watched folder".into()) };
    let from_folder = dir_of(doc["relPath"].as_str().unwrap_or(""));
    let to_folder = item["toFolder"].as_str().map(|f| f.replace('\\', "/").trim_matches('/').to_string()).unwrap_or(from_folder.clone());
    if to_folder.split('/').any(|p| p == "..") { return ("invalid", "the target folder is outside the watched folder".into()); }
    if to == doc["name"].as_str().unwrap_or("") && to_folder == from_folder { return ("unchanged", String::new()); }
    let target = root.join(&to_folder).join(to);
    if target.exists() && !same_file(&target, path) { return ("conflict", "a file with that name already exists there".into()); }
    ("ok", String::new())
}

fn same_file(a: &std::path::Path, b: &str) -> bool {
    match (a.canonicalize(), std::path::Path::new(b).canonicalize()) { (Ok(x), Ok(y)) => x == y, _ => false }
}

/// POST /api/naming/apply {items, dryRun?}. Every item is checked again against the disk at apply
/// time; a clash is skipped and reported, never overwritten. A journaled batch makes it undoable.
pub fn apply(lib: &mut Storage, watched: &[PathBuf], parity: &mut Parity, body: &Value) -> (u16, Value) {
    let items = body["items"].as_array().cloned().unwrap_or_default();
    if items.is_empty() { return err(400, "Select at least one document"); }
    if items.len() > 500 { return err(400, "At most 500 documents per batch"); }
    let dry = body["dryRun"].as_bool().unwrap_or(false);
    if !dry && body["confirm"].as_bool() != Some(true) { return err(400, "confirm:true is required to rename files; preview or dryRun first"); }
    let (mut renamed, mut failed, mut skipped, mut entries, mut plan) = (0u32, Vec::new(), Vec::new(), Vec::new(), Vec::new());
    let mut claimed: std::collections::HashSet<String> = Default::default();
    for item in &items {
        let id = item["id"].as_str().unwrap_or("");
        let (state, why) = check(lib, watched, item);
        // Two items in one batch may not aim at the same target.
        let key = format!("{}|{}", item["toFolder"].as_str().unwrap_or("").to_lowercase(), item["to"].as_str().unwrap_or("").to_lowercase());
        let state = if state == "ok" && !claimed.insert(key) { "conflict" } else { state };
        let why = if state == "conflict" && why.is_empty() { "another item in this batch has the same target".to_string() } else { why };
        match state {
            "ok" => {}
            "unchanged" => { skipped.push(json!({"id": id, "reason": "unchanged"})); plan.push(json!({"id": id, "status": "unchanged"})); continue; }
            "conflict" => { skipped.push(json!({"id": id, "reason": why})); plan.push(json!({"id": id, "status": "conflict", "reason": why})); continue; }
            _ => { failed.push(json!({"id": id, "error": why})); plan.push(json!({"id": id, "status": "invalid", "reason": why})); continue; }
        }
        plan.push(json!({"id": id, "status": "ok", "from": item["from"], "to": item["to"], "toFolder": item["toFolder"]}));
        if dry { continue; }
        let before = lib.document(id).map(|d| d["document"].clone()).unwrap_or(Value::Null);
        let (from_path, from_rel) = (before["path"].as_str().unwrap_or("").to_string(), before["relPath"].as_str().unwrap_or("").replace('\\', "/"));
        let to = item["to"].as_str().unwrap_or("");
        let (code, out) = match item.get("toFolder").and_then(Value::as_str) {
            Some(f) => crate::native_service::doc_action(lib, watched, id, "move", &json!({"folder": f, "name": to})),
            None => crate::native_service::doc_action(lib, watched, id, "rename", &json!({"name": to})),
        };
        if code == 200 {
            let now = &out["document"];
            let to_path = now["path"].as_str().unwrap_or("").to_string();
            if to_path == from_path { skipped.push(json!({"id": id, "reason": "unchanged"})); continue; }
            renamed += 1;
            entries.push(json!({"id": id, "from": from_path, "to": to_path, "fromRel": from_rel, "toRel": now["relPath"].as_str().unwrap_or("").replace('\\', "/"),
                "sha256": crate::native_files::sha256_hex(std::path::Path::new(&to_path)).unwrap_or_default()}));
        } else { failed.push(json!({"id": id, "error": out["error"]})); }
    }
    if dry { return (200, json!({"dryRun": true, "plan": plan, "renamed": 0, "failed": failed, "skipped": skipped})); }
    // One shared journal covers every real file operation, so /api/files/undo works on this batch too.
    let batch_id = if entries.is_empty() { Value::Null } else { crate::native_fileops::journal_append(lib.dir(), "rename", entries).map(Value::from).unwrap_or(Value::Null) };
    (200, json!({"batchId": batch_id, "opId": batch_id, "renamed": renamed, "failed": failed, "skipped": skipped}))
}

/// POST /api/naming/undo {batchId, dryRun?}: put files back in reverse order. A file that was changed
/// since the rename (moved again, content changed) or whose old name is taken is left alone and reported.
pub fn undo(lib: &mut Storage, watched: &[PathBuf], parity: &mut Parity, body: &Value) -> (u16, Value) {
    let id = body["batchId"].as_str().or(body["opId"].as_str()).unwrap_or("");
    let Some(entry) = crate::native_fileops::journal_get(lib.dir(), id).filter(|e| e["kind"] == "rename") else { return err(404, "rename batch not found") };
    if parity.naming_rows("undone", 500).unwrap_or_default().iter().any(|u| u["id"].as_str() == Some(id)) { return err(409, "this batch was already undone"); }
    if body["dryRun"].as_bool().unwrap_or(false) {
        let mut plan = Vec::new();
        for e in entry["items"].as_array().cloned().unwrap_or_default().iter().rev() {
            let (to, from) = (e["to"].as_str().unwrap_or(""), e["from"].as_str().unwrap_or(""));
            let status = if !std::path::Path::new(to).is_file() { "changed" }
                else if e["sha256"].as_str().map(|h| !h.is_empty() && crate::native_files::sha256_hex(std::path::Path::new(to)).unwrap_or_default() != h).unwrap_or(false) { "changed" }
                else if std::path::Path::new(from).exists() { "conflict" } else { "ok" };
            plan.push(json!({"id": e["id"], "status": status, "to": e["fromRel"]}));
        }
        return (200, json!({"dryRun": true, "plan": plan, "restored": 0, "left": []}));
    }
    let (code, out) = crate::native_fileops::undo(lib, watched, &json!({"opId": id}));
    if code != 200 { return (code, out); }
    let (restored, left) = (out["undone"].as_array().map(|a| a.len()).unwrap_or(0), out["skipped"].clone());
    if left.as_array().map(|a| a.is_empty()).unwrap_or(true) { let _ = parity.naming_put("undone", &json!({"id": id, "at": now_ms()})); }
    (200, json!({"restored": restored, "left": left}))
}

fn scheme_view(s: &Value) -> Value { s.clone() }

fn scheme_add(parity: &mut Parity, body: &Value) -> (u16, Value) {
    let name = body["name"].as_str().unwrap_or("").trim().chars().take(60).collect::<String>();
    let template = body["template"].as_str().unwrap_or("").trim().to_string();
    let folder = body["folderTemplate"].as_str().unwrap_or("").trim().to_string();
    if name.is_empty() { return err(400, "A scheme needs a name"); }
    if template.is_empty() && folder.is_empty() { return err(400, "A scheme needs a file name template or a folder template"); }
    if template.len() > 300 || folder.len() > 300 { return err(400, "Templates are limited to 300 characters"); }
    let mut warnings = unknown_tokens(&template); for t in unknown_tokens(&folder) { if !warnings.contains(&t) { warnings.push(t); } }
    if parity.naming_rows("scheme", 500).unwrap_or_default().iter().any(|s| s["name"].as_str().map(|n| n.eq_ignore_ascii_case(&name)).unwrap_or(false)) { return err(409, "A scheme with that name already exists"); }
    let row = json!({"id": crate::native_parity::new_id("ns"), "at": now_ms(), "name": name, "template": template, "folderTemplate": folder});
    match parity.naming_put("scheme", &row) { Ok(()) => (201, json!({"scheme": row, "warnings": warnings.iter().map(|t| format!("unknown token {{{t}}} is ignored")).collect::<Vec<_>>()})), Err(e) => err(500, &e.to_string()) }
}

/// Everything under /api/naming/ except preview. None means the path is not one of these routes.
pub fn handle(method: &str, path: &str, body: &Value, lib: &mut Storage, watched: &[PathBuf], parity: &mut Parity, allow_write: bool) -> Option<(u16, Value)> {
    let rest = path.strip_prefix("/api/naming/")?;
    let write_gate = |f: &mut dyn FnMut() -> (u16, Value)| if allow_write { f() } else { err(403, "write access disabled") };
    Some(match (method, rest) {
        ("POST", "apply") => write_gate(&mut || apply(lib, watched, parity, body)),
        ("POST", "undo") => write_gate(&mut || undo(lib, watched, parity, body)),
        ("GET", "batches") => {
            let all: Vec<Value> = std::fs::read_to_string(lib.dir().join("fileops-journal.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
            let undone: Vec<String> = parity.naming_rows("undone", 500).unwrap_or_default().iter().filter_map(|u| u["id"].as_str().map(str::to_string)).collect();
            (200, json!({"batches": all.iter().rev().filter(|b| b["kind"] == "rename").take(30).map(|b| json!({"id": b["opId"], "at": b["at"], "count": b["items"].as_array().map(|a| a.len()),
                "undone": undone.iter().any(|u| Some(u.as_str()) == b["opId"].as_str()),
                "sample": b["items"].as_array().map(|a| a.iter().take(3).map(|e| json!({"from": e["fromRel"], "to": e["toRel"]})).collect::<Vec<_>>())})).collect::<Vec<_>>()}))
        }
        ("GET", "schemes") => (200, json!({"schemes": parity.naming_rows("scheme", 500).unwrap_or_default().iter().map(scheme_view).collect::<Vec<_>>(),
            "current": parity.settings().map(|s| s["settings"]["naming"].clone()).unwrap_or(Value::Null), "variables": crate::native_apps::VARS})),
        ("POST", "schemes") => write_gate(&mut || scheme_add(parity, body)),
        ("DELETE", r) if r.starts_with("schemes/") => write_gate(&mut || match parity.naming_delete("scheme", &r["schemes/".len()..]) { Ok(true) => (200, json!({"ok": true})), Ok(false) => err(404, "scheme not found"), Err(e) => err(500, &e.to_string()) }),
        ("POST", r) if r.starts_with("schemes/") && r.ends_with("/default") => write_gate(&mut || {
            let id = &r["schemes/".len()..r.len() - "/default".len()];
            let Some(s) = parity.naming_rows("scheme", 500).unwrap_or_default().into_iter().find(|s| s["id"].as_str() == Some(id)) else { return err(404, "scheme not found") };
            match parity.patch_settings(&json!({"naming": {"template": s["template"], "folderTemplate": s["folderTemplate"]}}), None) {
                Ok(_) => (200, json!({"ok": true, "naming": {"template": s["template"], "folderTemplate": s["folderTemplate"]}})), Err(e) => err(400, &e.to_string()) }
        }),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn unknown_tokens_are_listed_once() {
        assert_eq!(super::unknown_tokens("{date}_{nope}_{title}_{nope}_{seq:4}"), vec!["nope".to_string()]);
        assert!(super::unknown_tokens("{date:YYYY}/{docType}").is_empty());
    }
}
