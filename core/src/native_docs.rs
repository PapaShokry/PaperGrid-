//! UI-shaped document routes: one document, edits, bulk edits, versions and history.
//!
//! The Node engine answers these from its store; here they go through the same parity store and
//! the revision-checked storage edits the rest of the native service uses, so the drawer, the
//! grid's inline edit and the bulk bar work against either engine.

use serde_json::{json, Map, Value};

use crate::native_parity::Parity;
use crate::storage::Storage;

fn ensure_entry(parity: &mut Parity, kind: &str, name: &str) -> Result<String, String> {
    let clean = name.trim();
    if clean.is_empty() { return Err("a name is required".into()); }
    let rows = parity.registry_rows(kind).map_err(|e| e.to_string())?;
    if let Some(found) = rows.iter().find(|r| r["name"].as_str().unwrap_or("").to_lowercase() == clean.to_lowercase()) {
        return Ok(found["name"].as_str().unwrap_or("").to_string());
    }
    let entry = parity.registry_add(kind, clean, None).map_err(|e| e.to_string())?;
    Ok(entry["entry"]["name"].as_str().unwrap_or(clean).to_string())
}

/// The Node engine's loose date reader: YYYY-MM-DD or DD-MM-YYYY (any of - / . as separators),
/// answered as an ISO midnight, or null for anything it cannot read.
fn date_loose(value: &Value) -> Value {
    let text = match value { Value::Null => return Value::Null, Value::String(s) => s.trim().to_string(), _ => return Value::Null };
    if text.is_empty() { return Value::Null; }
    let parts: Vec<&str> = text.split(['-', '/', '.']).collect();
    if parts.len() < 3 { return Value::Null; }
    let num = |s: &str| s.parse::<u32>().ok();
    let (y, m, d) = if parts[0].len() == 4 {
        match (num(parts[0]), num(parts[1]), num(parts[2])) { (Some(y), Some(m), Some(d)) => (y, m, d), _ => return Value::Null }
    } else {
        match (num(parts[2]), num(parts[1]), num(parts[0])) { (Some(y), Some(m), Some(d)) => (y, m, d), _ => return Value::Null }
    };
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) || y < 1000 { return Value::Null; }
    json!(format!("{y:04}-{m:02}-{d:02}T00:00:00.000Z"))
}

/// The piece of a string JavaScript's parseFloat would read: a sign, digits around at most one
/// dot, an optional exponent. None when there are no digits at all.
fn parse_float_prefix(text: &str) -> Option<f64> {
    let b = text.as_bytes();
    let mut i = 0;
    if i < b.len() && (b[i] == b'-' || b[i] == b'+') { i += 1; }
    let start_digits = i;
    while i < b.len() && b[i].is_ascii_digit() { i += 1; }
    let int_digits = i - start_digits;
    let mut frac_digits = 0;
    if i < b.len() && b[i] == b'.' {
        i += 1;
        let fs = i;
        while i < b.len() && b[i].is_ascii_digit() { i += 1; }
        frac_digits = i - fs;
    }
    if int_digits == 0 && frac_digits == 0 { return None; }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        let mut j = i + 1;
        if j < b.len() && (b[j] == b'-' || b[j] == b'+') { j += 1; }
        let ds = j;
        while j < b.len() && b[j].is_ascii_digit() { j += 1; }
        if j > ds { i = j; }
    }
    text[..i].parse::<f64>().ok()
}

/// The Node engine's amount reader: numbers pass, strings keep digits, separators and a sign.
fn amount_loose(value: &Value) -> Value {
    match value {
        Value::Null => Value::Null,
        Value::Number(_) => value.clone(),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() { return Value::Null; }
            let kept: String = t.chars().filter(|c| c.is_ascii_digit() || *c == '.' || *c == ',' || *c == '-').collect();
            // Thousands separators go first (a comma followed by exactly three digits), then one
            // remaining comma is the decimal mark, and parseFloat reads a numeric prefix.
            let mut out = String::new();
            let chars: Vec<char> = kept.chars().collect();
            for (i, c) in chars.iter().enumerate() {
                if *c == ',' {
                    let three = i + 3 < chars.len() && chars[i+1].is_ascii_digit() && chars[i+2].is_ascii_digit() && chars[i+3].is_ascii_digit();
                    let boundary = i + 4 >= chars.len() || !chars[i+4].is_ascii_digit();
                    if three && boundary { continue; }
                }
                out.push(*c);
            }
            let out = out.replacen(',', ".", 1);
            match parse_float_prefix(&out) { Some(n) if n.is_finite() => json!(n), _ => Value::Null }
        }
        _ => Value::Null,
    }
}

/// Turn a UI edit body into a storage patch, creating registry entries the way the Node engine
/// does. Unknown keys are ignored, like the Node applyDocPatch.
pub fn doc_patch_from(parity: &mut Parity, body: &Value) -> Result<Value, String> {
    let mut patch = Map::new();
    if let Some(v) = body.get("correspondent") {
        patch.insert("correspondent".into(), match v.as_str().map(str::trim) {
            None => Value::Null,
            Some("") => Value::Null,
            Some(name) => json!(ensure_entry(parity, "correspondents", name)?),
        });
    }
    if let Some(v) = body.get("docType") {
        patch.insert("docType".into(), match v.as_str().map(str::trim) {
            None => Value::Null,
            Some("") => Value::Null,
            Some(name) => json!(ensure_entry(parity, "docTypes", name)?),
        });
    }
    if let Some(v) = body.get("tags") {
        let raw: Vec<String> = match v {
            Value::Array(list) => list.iter().filter_map(Value::as_str).map(str::to_string).collect(),
            Value::String(s) => s.split(',').map(str::to_string).collect(),
            _ => Vec::new(),
        };
        let mut names: Vec<String> = Vec::new();
        for item in raw {
            let name = item.trim();
            if name.is_empty() { continue; }
            let chosen = ensure_entry(parity, "tags", name)?;
            if !names.contains(&chosen) { names.push(chosen); }
        }
        patch.insert("tags".into(), json!(names));
    }
    if let Some(v) = body.get("docDate") { patch.insert("docDate".into(), date_loose(v)); }
    if let Some(v) = body.get("expiryDate") { patch.insert("expiryDate".into(), date_loose(v)); }
    if let Some(v) = body.get("amount") { patch.insert("amount".into(), amount_loose(v)); }
    if let Some(v) = body.get("summary") { patch.insert("summary".into(), json!(v.as_str().unwrap_or(""))); }
    if let Some(v) = body.get("notes") { patch.insert("notes".into(), json!(v.as_str().unwrap_or(""))); }
    if let Some(v) = body.get("custom") { if v.is_object() { patch.insert("custom".into(), v.clone()); } }
    Ok(Value::Object(patch))
}

/// One document the way the UI reads it: the record plus its extracted text when there is any.
pub fn get(lib: &Storage, id: &str) -> (u16, Value) {
    match lib.document(id) {
        Ok(found) => {
            let mut doc = found["document"].clone();
            doc["revision"] = found["revision"].clone();
            let text = lib.read_text(id).ok().flatten();
            doc["text"] = text.as_ref().map(|t| json!(t)).unwrap_or(Value::Null);
            doc["textAvailable"] = json!(text.is_some());
            (200, doc)
        }
        Err(_) => (404, json!({"error": "Document not found"})),
    }
}

/// Apply a UI edit through the revision-checked path and answer the updated record.
pub fn patch(lib: &mut Storage, parity: &mut Parity, id: &str, body: &Value) -> (u16, Value) {
    if lib.document(id).is_err() { return (404, json!({"error": "Document not found"})); }
    let patch = match doc_patch_from(parity, body) { Ok(p) => p, Err(e) => return (400, json!({"error": e})) };
    if patch.as_object().map(|o| o.is_empty()).unwrap_or(true) {
        return get(lib, id);
    }
    match lib.edit_current(id, &patch) {
        Ok(updated) => {
            let mut doc = updated["document"].clone();
            doc["revision"] = updated["revision"].clone();
            (200, doc)
        }
        Err(e) => (409, json!({"error": e.to_string()})),
    }
}

/// The bulk bar: one patch and tag add/remove across a list of ids.
pub fn bulk(lib: &mut Storage, parity: &mut Parity, body: &Value) -> (u16, Value) {
    let ids: Vec<String> = body["ids"].as_array().map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
    if ids.is_empty() { return (400, json!({"error": "No documents selected"})); }
    let add: Vec<String> = body["addTags"].as_array().map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
    let remove: Vec<String> = body["removeTags"].as_array().map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
    let mut changed = 0u32;
    for id in &ids {
        let current = match lib.document(id) { Ok(d) => d, Err(_) => continue };
        let empty = json!({});
        let patch_body = if body["patch"].is_object() { &body["patch"] } else { &empty };
        let mut patch = match doc_patch_from(parity, patch_body) { Ok(p) => p, Err(_) => continue };
        if !add.is_empty() || !remove.is_empty() {
            let mut tags: Vec<String> = current["document"]["tags"].as_array().map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
            for name in &add {
                if let Ok(chosen) = ensure_entry(parity, "tags", name) { if !tags.contains(&chosen) { tags.push(chosen); } }
            }
            tags.retain(|t| !remove.iter().any(|r| r == t));
            patch["tags"] = json!(tags);
        }
        if patch.as_object().map(|o| o.is_empty()).unwrap_or(true) { changed += 1; continue; }
        if lib.edit_current(id, &patch).is_ok() { changed += 1; }
    }
    (200, json!({"changed": changed, "total": ids.len()}))
}

/// The version list: native-stored versions are readable, imported file versions are listed but
/// marked unavailable rather than simulated.
pub fn versions(lib: &Storage, id: &str) -> (u16, Value) {
    let doc = match lib.document(id) { Ok(d) => d, Err(_) => return (404, json!({"error": "Document not found"})) };
    let list = match lib.version_list(id) { Ok(v) => v, Err(e) => return (500, json!({"error": e.to_string()})) };
    let mut entries: Vec<Value> = list["versions"].as_array().cloned().unwrap_or_default();
    for entry in &mut entries {
        let available = entry["nativeStored"].as_bool().unwrap_or(false);
        entry["available"] = json!(available);
    }
    entries.reverse();
    (200, json!({
        "versions": entries,
        "current": {"size": doc["document"]["size"], "mtime": doc["document"]["mtime"], "sha256": doc["document"]["sha256"]}
    }))
}

/// One stored version's bytes, with the document's file type.
pub fn version_file(lib: &Storage, id: &str, n: u64) -> (u16, Vec<u8>, String) {
    let doc = match lib.document(id) { Ok(d) => d, Err(_) => return (404, br#"{"error":"Document not found"}"#.to_vec(), "application/json; charset=utf-8".into()) };
    match lib.version_read(id, n) {
        Ok(bytes) => {
            let name = doc["document"]["name"].as_str().unwrap_or("");
            let ext = name.rsplit_once('.').map(|(_, e)| e.to_lowercase()).unwrap_or_default();
            let mime = match ext.as_str() {
                "pdf" => "application/pdf",
                "png" => "image/png", "jpg" | "jpeg" => "image/jpeg", "gif" => "image/gif", "webp" => "image/webp",
                "txt" | "log" => "text/plain; charset=utf-8", "md" => "text/markdown; charset=utf-8",
                "csv" => "text/csv; charset=utf-8", "json" => "application/json",
                _ => "application/octet-stream",
            };
            (200, bytes, mime.into())
        }
        Err(_) => (404, br#"{"error":"That version file is not available"}"#.to_vec(), "application/json; charset=utf-8".into()),
    }
}

/// Restoring a version over the current file is a storage-owner feature; the native service says
/// so plainly instead of simulating it.
pub fn version_restore() -> (u16, Value) {
    (501, json!({"error": "restoring a version over the current file is not available in the native engine yet"}))
}

pub fn history(lib: &Storage, id: &str) -> (u16, Value) {
    match lib.history(id) {
        Ok(v) => (200, v),
        Err(_) => (404, json!({"error": "Document not found"})),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn library() -> (std::path::PathBuf, Storage, Parity) {
        let dir = std::env::temp_dir().join(format!("pg-docs-{}", std::process::id()));
        let storage = Storage::open(&dir, true).unwrap();
        let parity = Parity::open(&dir).unwrap();
        (dir, storage, parity)
    }

    #[test]
    fn loose_dates_and_amounts_match_the_node_readers() {
        assert_eq!(date_loose(&json!("2026-03-04")), json!("2026-03-04T00:00:00.000Z"));
        assert_eq!(date_loose(&json!("04/03/2026")), json!("2026-03-04T00:00:00.000Z"));
        assert_eq!(date_loose(&json!("not a date")), Value::Null);
        assert_eq!(date_loose(&json!("")), Value::Null);
        assert_eq!(amount_loose(&json!("1,250.50")), json!(1250.5));
        assert_eq!(amount_loose(&json!("1,234.50 EGP")), json!(1234.5));
        assert_eq!(amount_loose(&json!("10,5")), json!(10.5));
        assert_eq!(amount_loose(&json!("")), Value::Null);
        assert_eq!(amount_loose(&json!(42)), json!(42));
    }

    #[test]
    fn a_patch_creates_registry_entries_like_the_node_store() {
        let (dir, _storage, mut parity) = library();
        let patch = doc_patch_from(&mut parity, &json!({"correspondent": "Acme", "docType": "Invoice", "tags": "bills, 2026", "amount": "10.5", "unknown": "ignored"})).unwrap();
        assert_eq!(patch["correspondent"], json!("Acme"));
        assert_eq!(patch["docType"], json!("Invoice"));
        assert_eq!(patch["tags"], json!(["bills", "2026"]));
        assert_eq!(patch["amount"], json!(10.5));
        assert!(patch.get("unknown").is_none());
        // A second patch in another case reuses the entry and keeps its spelling.
        let again = doc_patch_from(&mut parity, &json!({"correspondent": "acme"})).unwrap();
        assert_eq!(again["correspondent"], json!("Acme"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
