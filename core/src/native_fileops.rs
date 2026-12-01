//! Real file operations for the UI: plan (dry run), apply (needs confirm:true) and undo for move and
//! copy, plus folder creation, all inside watched folders. Nothing is overwritten or deleted without a
//! record: a name clash is skipped or gets a " (2)" suffix, and every applied batch lands in a journal
//! (`fileops-journal.json`) so one undo covers it. Other writers (rename by rules) use the same journal.
use serde_json::{json, Value};
use std::{fs, path::{Path, PathBuf}};

type R<T> = Result<T, Box<dyn std::error::Error>>;
const JOURNAL: &str = "fileops-journal.json";
const KEEP: usize = 50;
const MAX_IDS: usize = 2000;

fn journal_path(dir: &Path) -> PathBuf { dir.join(JOURNAL) }

fn read_journal(dir: &Path) -> Vec<Value> {
    fs::read_to_string(journal_path(dir)).ok().and_then(|t| serde_json::from_str::<Vec<Value>>(&t).ok()).unwrap_or_default()
}

/// Records one batch. `kind` is move, copy or rename; items are `{id, from, to, fromRel, toRel, sha256}`
/// with absolute `from`/`to`. Returns the opId. The newest 50 batches are kept.
pub fn journal_append(dir: &Path, kind: &str, items: Vec<Value>) -> R<String> {
    let mut all = read_journal(dir);
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?;
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let op_id = format!("op_{:x}_{}", now.as_nanos(), SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
    all.push(json!({"opId": op_id, "kind": kind, "at": now.as_secs(), "items": items}));
    if all.len() > KEEP { let drop = all.len() - KEEP; all.drain(0..drop); }
    let tmp = dir.join(format!("{JOURNAL}.tmp"));
    fs::write(&tmp, serde_json::to_vec(&all)?)?;
    fs::rename(&tmp, journal_path(dir))?;
    Ok(op_id)
}

pub fn journal_get(dir: &Path, op_id: &str) -> Option<Value> {
    read_journal(dir).into_iter().find(|e| e["opId"] == op_id)
}

fn err(code: u16, msg: &str) -> (u16, Value) { (code, json!({"error": msg})) }

fn sha_of(path: &str) -> String { crate::native_files::sha256_hex(Path::new(path)).unwrap_or_default() }

fn parent_rel(rel: &str) -> String { rel.rsplit_once('/').map(|(d, _)| d.to_string()).unwrap_or_default() }
fn base_name(rel: &str) -> String { rel.rsplit('/').next().unwrap_or("").to_string() }

/// Dry run for one document: where it would land and why it might not.
fn plan_one(lib: &crate::storage::Storage, roots: &[PathBuf], id: &str, dest: &str, keep_both: bool) -> Value {
    let Ok(cur) = lib.document(id) else { return json!({"id": id, "status": "missing", "reason": "document not found"}) };
    let doc = &cur["document"];
    let name = doc["name"].as_str().unwrap_or("");
    let path = doc["path"].as_str().unwrap_or("");
    let from = doc["relPath"].as_str().unwrap_or(name);
    if path.is_empty() || doc["missing"] == true || doc["trashed"] == true {
        return json!({"id": id, "name": name, "from": from, "status": "missing", "reason": "the file is not on disk"});
    }
    let Some(root) = crate::native_service::root_of(roots, path) else {
        return json!({"id": id, "name": name, "from": from, "status": "outside-root", "reason": "not inside a watched folder"});
    };
    match crate::native_files::plan_transfer(&root, Path::new(path), dest, None, keep_both) {
        Ok(p) => {
            let status = if p["sameFile"] == true { "same" } else if p["exists"] == true && !keep_both { "exists" } else { "ok" };
            json!({"id": id, "name": name, "from": from, "to": p["relPath"], "status": status, "willRename": p["willRename"]})
        }
        Err(e) => json!({"id": id, "name": name, "from": from, "status": "outside-root", "reason": e.to_string()}),
    }
}

fn ids_of(body: &Value) -> Result<Vec<String>, (u16, Value)> {
    let ids: Vec<String> = body["ids"].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default();
    if ids.is_empty() { return Err(err(400, "ids is required")); }
    if ids.len() > MAX_IDS { return Err(err(413, "too many files in one operation")); }
    Ok(ids)
}

fn op_of(body: &Value) -> Result<&str, (u16, Value)> {
    match body["op"].as_str() { Some(o @ ("move" | "copy")) => Ok(o), _ => Err(err(400, "op must be move or copy")) }
}

pub fn plan(lib: &crate::storage::Storage, roots: &[PathBuf], body: &Value) -> (u16, Value) {
    let op = match op_of(body) { Ok(o) => o, Err(e) => return e };
    let ids = match ids_of(body) { Ok(i) => i, Err(e) => return e };
    let dest = body["destFolder"].as_str().unwrap_or("");
    let keep_both = body["onConflict"].as_str() == Some("keepBoth");
    let items: Vec<Value> = ids.iter().map(|id| plan_one(lib, roots, id, dest, keep_both)).collect();
    let count = |s: &str| items.iter().filter(|i| i["status"] == s).count();
    (200, json!({"op": op, "destFolder": dest, "items": items,
        "summary": {"ok": count("ok"), "exists": count("exists"), "same": count("same"), "missing": count("missing"), "outsideRoot": count("outside-root")}}))
}

pub fn apply(lib: &mut crate::storage::Storage, roots: &[PathBuf], body: &Value) -> (u16, Value) {
    if body["confirm"] != true { return err(400, "confirm:true is required to change files"); }
    let op = match op_of(body) { Ok(o) => o, Err(e) => return e };
    let ids = match ids_of(body) { Ok(i) => i, Err(e) => return e };
    let dest = body["destFolder"].as_str().unwrap_or("").to_string();
    let keep_both = match body["onConflict"].as_str() { Some("keepBoth") => true, Some("skip") | None => false, _ => return err(400, "onConflict must be skip or keepBoth") };
    let mut done = Vec::new();
    let mut skipped = Vec::new();
    for id in &ids {
        let p = plan_one(lib, roots, id, &dest, keep_both);
        let status = p["status"].as_str().unwrap_or("");
        if status != "ok" { skipped.push(json!({"id": id, "reason": status, "detail": p["reason"]})); continue; }
        let before = lib.document(id).ok().map(|c| (c["document"]["path"].as_str().unwrap_or("").to_string(), c["document"]["relPath"].as_str().unwrap_or("").to_string()));
        let (from_abs, from_rel) = before.unwrap_or_default();
        let sha = sha_of(&from_abs);
        let action_body = json!({"folder": dest, "onConflict": if keep_both { "rename" } else { "fail" }});
        let (code, out) = crate::native_service::doc_action(lib, roots, id, op, &action_body);
        if code != 200 { skipped.push(json!({"id": id, "reason": "failed", "detail": out["error"]})); continue; }
        let to_abs = out["file"]["path"].as_str().unwrap_or("").to_string();
        let to_rel = out["file"]["relPath"].as_str().unwrap_or("").to_string();
        done.push(json!({"id": id, "from": from_abs, "to": to_abs, "fromRel": from_rel, "toRel": to_rel, "sha256": sha}));
    }
    let op_id = if done.is_empty() { Value::Null } else { match journal_append(lib.dir(), op, done.clone()) { Ok(o) => json!(o), Err(e) => return err(500, &format!("files were changed but the journal could not be written: {e}")) } };
    (200, json!({"opId": op_id, "op": op, "done": done, "skipped": skipped}))
}

pub fn undo(lib: &mut crate::storage::Storage, roots: &[PathBuf], body: &Value) -> (u16, Value) {
    let Some(op_id) = body["opId"].as_str() else { return err(400, "opId is required") };
    let Some(entry) = journal_get(lib.dir(), op_id) else { return err(404, "no such operation in the journal") };
    let kind = entry["kind"].as_str().unwrap_or("");
    let mut undone = Vec::new();
    let mut skipped = Vec::new();
    for item in entry["items"].as_array().cloned().unwrap_or_default().iter().rev() {
        let id = item["id"].as_str().unwrap_or("");
        let to = item["to"].as_str().unwrap_or("");
        let skip = |why: &str| json!({"id": id, "reason": why});
        if !Path::new(to).is_file() { skipped.push(skip("the file is no longer where it was put")); continue; }
        let want = item["sha256"].as_str().unwrap_or("");
        if !want.is_empty() && sha_of(to) != want { skipped.push(skip("the file changed since the operation")); continue; }
        let Some(root) = crate::native_service::root_of(roots, to) else { skipped.push(skip("not inside a watched folder")); continue };
        if kind == "copy" {
            let name = base_name(item["toRel"].as_str().unwrap_or(to));
            match crate::native_files::trash(lib.dir(), &root, Path::new(to), &format!("undo-{op_id}"), &name) {
                Ok(_) => undone.push(json!({"id": id, "action": "copy moved to the PaperGrid trash"})),
                Err(e) => skipped.push(skip(&e.to_string())),
            }
        } else {
            let from_rel = item["fromRel"].as_str().unwrap_or("");
            let (code, out) = crate::native_service::doc_action(lib, roots, id, "move", &json!({"folder": parent_rel(from_rel), "name": base_name(from_rel)}));
            if code == 200 { undone.push(json!({"id": id, "action": "moved back"})); } else { skipped.push(skip(out["error"].as_str().unwrap_or("could not move back"))); }
        }
    }
    (200, json!({"opId": op_id, "undone": undone, "skipped": skipped}))
}

pub fn create_folder(lib: &crate::storage::Storage, body: &Value) -> (u16, Value) {
    let (Some(root_id), Some(path)) = (body["rootId"].as_str(), body["path"].as_str()) else { return err(400, "rootId and path are required") };
    let Ok(rows) = lib.roots() else { return err(500, "could not read the watched folders") };
    let Some(root) = rows.iter().find(|r| r["id"] == root_id).and_then(|r| r["path"].as_str()) else { return err(404, "unknown watched folder") };
    let rel = path.replace('\\', "/");
    let parts: Vec<&str> = rel.split('/').filter(|p| !p.is_empty()).collect();
    if parts.is_empty() { return err(400, "folder path is empty"); }
    if parts.iter().any(|p| crate::native_files::safe_name(p).is_none()) { return err(400, "that folder name cannot be used"); }
    let Ok(canonical) = Path::new(root).canonicalize() else { return err(409, "the watched folder is not reachable") };
    let target = parts.iter().fold(canonical.clone(), |p, part| p.join(part));
    let existed = target.is_dir();
    if let Err(e) = fs::create_dir_all(&target) { return err(409, &e.to_string()); }
    match target.canonicalize() {
        Ok(real) if real.starts_with(&canonical) => (200, json!({"created": !existed, "path": parts.join("/")})),
        _ => err(409, "the folder is outside the watched folder"),
    }
}

/// One entry point for the HTTP hook: `path` is the full request path.
pub fn route(path: &str, body: &Value, lib: &mut crate::storage::Storage, roots: &[PathBuf]) -> (u16, Value) {
    match path {
        "/api/files/plan" => plan(lib, roots, body),
        "/api/files/apply" => apply(lib, roots, body),
        "/api/files/undo" => undo(lib, roots, body),
        "/api/folders/create" => create_folder(lib, body),
        _ => err(404, "unknown file operation"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn journal_keeps_the_newest_fifty_and_finds_by_id() {
        let dir = std::env::temp_dir().join(format!("pg-journal-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&dir).unwrap();
        let mut first = String::new();
        for i in 0..55 {
            let id = journal_append(&dir, "move", vec![json!({"id": format!("d{i}")})]).unwrap();
            if i == 0 { first = id; }
        }
        assert_eq!(read_journal(&dir).len(), KEEP);
        assert!(journal_get(&dir, &first).is_none(), "the oldest batch was dropped");
        let last = read_journal(&dir).last().unwrap()["opId"].as_str().unwrap().to_string();
        assert_eq!(journal_get(&dir, &last).unwrap()["items"][0]["id"], json!("d54"));
        let _ = fs::remove_dir_all(dir);
    }
}
