//! Connects the model queue to the SQLite library: enqueue jobs for a document and apply finished
//! results through Storage::apply_model_result (never writing library tables directly).
//! Job input carries {"docId","sha256",...}; a result for a changed document is refused as stale.
use crate::model_queue::Queue;
use crate::storage::Storage;
use serde_json::{json, Value};
type R<T> = Result<T, Box<dyn std::error::Error>>;

/// Enqueue a model job for a live document, pinned to its current content hash.
/// ocr: reads the document's own file path. summary/embedding: pass the extracted `text`.
pub fn enqueue_for_document(q: &Queue, s: &Storage, doc_id: &str, kind: &str, text: Option<&str>, force: bool) -> R<i64> {
    let cur = s.document(doc_id)?;
    let doc = &cur["document"];
    let sha = doc["sha256"].as_str().ok_or("document has no content hash")?;
    if doc["missing"] == true { return Err("document source is missing".into()); }
    let mut input = json!({"docId": doc_id, "sha256": sha});
    match kind {
        "ocr" => { input["path"] = json!(doc["path"].as_str().ok_or("document path missing")?); }
        "summary" | "enrich" => { input["text"] = json!(text.ok_or("text required for this job kind")?); }
        // Embedding jobs for a document are chunked: one vector per chunk, stored through apply_chunk_embeddings.
        "embedding" => { input["text"] = json!(text.ok_or("text required for this job kind")?); input["chunks"] = json!(true); }
        _ => return Err("kind must be ocr, summary or embedding".into()),
    }
    // The hash is part of the dedupe key, so an edited document gets fresh jobs and an unchanged one is never redone.
    // Queue order (preview 4): text indexing is the extraction queue and always comes first, then embeddings,
    // then OCR, then summaries and metadata. A model-free library never queues any of them.
    // A user pressing a button on one document (force) jumps ahead of batches and always runs again.
    let base = match kind { "embedding" => 30, "ocr" => 20, _ => 10 };
    let dedupe = if force { None } else { Some(format!("{kind}:{doc_id}:{sha}")) };
    q.enqueue(kind, Some(doc_id), dedupe.as_deref(), &input, base + if force { 50 } else { 0 })
}

fn valid_date(v: &str) -> bool {
    let b = v.as_bytes();
    b.len() == 10 && b[4] == b'-' && b[7] == b'-' && b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
        && matches!(v[5..7].parse::<u32>(), Ok(1..=12)) && matches!(v[8..10].parse::<u32>(), Ok(1..=31))
}

/// Metadata the model suggested, applied through the revision-checked edit path. Only known fields
/// with valid values are kept; a changed document is refused.
fn apply_enrich(s: &mut Storage, id: &str, sha: &str, result: &Value) -> R<Value> {
    let cur = s.document(id)?;
    if cur["document"]["sha256"].as_str() != Some(sha) { return Err("metadata result is stale: the document changed".into()); }
    let meta = &result["meta"];
    let mut patch = serde_json::Map::new();
    for key in ["correspondent", "docType"] {
        if let Some(v) = meta[key].as_str().map(str::trim).filter(|v| !v.is_empty() && v.chars().count() <= 120) { patch.insert(key.into(), json!(v)); }
    }
    for key in ["docDate", "expiryDate"] {
        if let Some(v) = meta[key].as_str().filter(|v| valid_date(v)) { patch.insert(key.into(), json!(v)); }
    }
    if let Some(a) = meta["amount"].as_f64().filter(|a| a.is_finite()) { patch.insert("amount".into(), json!(a)); }
    // Tags merge with what the document already carries, the way the Node indexer merges them: a tag the
    // document has is never dropped, and a name that only differs by case is not added twice.
    let mut tags: Vec<String> = cur["document"]["tags"].as_array().cloned().unwrap_or_default().into_iter().filter_map(|v| v.as_str().map(str::to_string)).collect();
    let before = tags.len();
    for name in tag_names(result) {
        if tags.len() >= 20 { break; }
        if tags.iter().any(|t| t.to_lowercase() == name.to_lowercase()) { continue; }
        tags.push(name);
    }
    if tags.len() != before { patch.insert("tags".into(), json!(tags)); }
    if patch.is_empty() { return Err("the model returned no usable metadata".into()); }
    s.edit(id, &Value::Object(patch), cur["revision"].as_u64().ok_or("missing revision")?)
}

/// Tag names the model suggested, trimmed, deduplicated and bounded the same way the other fields are.
fn tag_names(result: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for v in result["meta"]["tags"].as_array().cloned().unwrap_or_default() {
        let Some(name) = v.as_str().map(str::trim).filter(|n| !n.is_empty() && n.chars().count() <= 60) else { continue };
        if out.iter().any(|t| t.to_lowercase() == name.to_lowercase()) { continue; }
        out.push(name.to_string());
    }
    out
}

/// Register the tags a metadata result names so the tag list offers them, like the Node indexer does.
fn register_tags(parity: &mut crate::native_parity::Parity, result: &Value) {
    for name in tag_names(result) { let _ = parity.registry_add("tags", &name, None); }
}

/// Apply every finished, unapplied job. Returns {applied, refused}.
pub fn apply_done(q: &Queue, s: &mut Storage) -> R<Value> { apply_done_with(q, s, None) }

/// Same, and registers the tags an enrich result introduces in the parity registry when it is available.
pub fn apply_done_with(q: &Queue, s: &mut Storage, mut parity: Option<&mut crate::native_parity::Parity>) -> R<Value> {
    let (mut applied, mut refused) = (0, 0);
    for (id, kind, doc, input, result) in q.unapplied_done()? {
        let sha = input["sha256"].as_str().unwrap_or("");
        let outcome = if kind == "enrich" {
            if let Some(p) = parity.as_deref_mut() { register_tags(p, &result); }
            apply_enrich(s, &doc, sha, &result)
        } else if kind == "embedding" && result["chunks"].is_array() {
            // Chunk vectors first; the mean vector keeps the whole-document fallback current as well.
            let chunks = result["chunks"].as_array().cloned().unwrap_or_default();
            s.apply_chunk_embeddings(&doc, sha, result["model"].as_str().unwrap_or(""), &chunks)
                .and_then(|_| s.apply_model_result(&doc, &kind, &result, sha))
        } else { s.apply_model_result(&doc, &kind, &result, sha) };
        match outcome {
            Ok(_) => { q.mark_applied(id, None)?; applied += 1; }
            Err(e) => { q.mark_applied(id, Some(&e.to_string()))?; refused += 1; }
        }
    }
    Ok(json!({"applied": applied, "refused": refused}))
}

/// One step for a service loop: run one due job, then apply anything finished.
pub fn pump_once(q: &Queue, s: &mut Storage, config: &Value) -> R<bool> {
    let ran = q.run_next(config)?.is_some();
    apply_done(q, s)?;
    Ok(ran)
}

pub fn pump_until_idle(q: &Queue, s: &mut Storage, config: &Value) -> R<Value> {
    while pump_once(q, s, config)? {}
    apply_done(q, s)?;
    q.status()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (std::path::PathBuf, Storage) {
        let stamp = format!("{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos());
        let dir = std::env::temp_dir().join(format!("pg-apply-lib-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        let mut lib = Storage::open(&dir, true).unwrap();
        // A library starts from an imported snapshot; an empty one is enough here.
        let legacy = dir.parent().unwrap().join(format!("{}-legacy", dir.file_name().unwrap().to_string_lossy()));
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join("db.json"), r#"{"version":1,"documents":[]}"#).unwrap();
        lib.import(&legacy).unwrap();
        let _ = std::fs::remove_dir_all(&legacy);
        (dir, lib)
    }

    /// A watched folder outside the library directory, holding one file.
    fn root_with(dir: &std::path::Path, name: &str, bytes: &[u8]) -> std::path::PathBuf {
        let root = dir.parent().unwrap().join(format!("{}-docs", dir.file_name().unwrap().to_string_lossy()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join(name), bytes).unwrap();
        root
    }

    #[test]
    fn metadata_tags_merge_with_existing_ones_and_are_registered_once() {
        let (dir, mut lib) = setup();
        let root = root_with(&dir, "invoice.txt", "فاتورة شركة النور - total 1200".as_bytes());
        lib.add_root(&root, None).unwrap();
        lib.scan_roots().unwrap();
        lib.extract(&root.join("invoice.txt")).unwrap();
        let found = lib.search("", 0, 5).unwrap();
        let doc = found["documents"][0]["document"].clone();
        let id = doc["id"].as_str().unwrap().to_string();
        let sha = doc["sha256"].as_str().unwrap().to_string();
        let rev = lib.document(&id).unwrap()["revision"].as_u64().unwrap();
        lib.edit(&id, &json!({"tags": ["Work"]}), rev).unwrap();

        let result = json!({"meta": {"docType": "Invoice", "tags": ["work", "Utilities", "  ", "Utilities", "x".repeat(80)]}});
        let mut parity = crate::native_parity::Parity::open(&dir).unwrap();
        register_tags(&mut parity, &result);
        apply_enrich(&mut lib, &id, &sha, &result).unwrap();

        let after = lib.document(&id).unwrap();
        let tags: Vec<String> = after["document"]["tags"].as_array().unwrap().iter().map(|t| t.as_str().unwrap().to_string()).collect();
        assert_eq!(tags, vec!["Work".to_string(), "Utilities".to_string()], "existing tag kept, case duplicate dropped, new tag added, blanks and long names dropped");
        assert_eq!(after["document"]["docType"], json!("Invoice"));
        assert_eq!(parity.registry_rows("tags").unwrap().iter().filter(|e| e["name"] == json!("Utilities")).count(), 1, "the new tag is offered in the tag list");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_metadata_result_for_a_changed_document_is_refused() {
        let (dir, mut lib) = setup();
        let root = root_with(&dir, "scan.txt", b"scan text");
        lib.add_root(&root, None).unwrap();
        lib.scan_roots().unwrap();
        lib.extract(&root.join("scan.txt")).unwrap();
        let doc = lib.search("", 0, 5).unwrap()["documents"][0]["document"].clone();
        let id = doc["id"].as_str().unwrap().to_string();
        let err = apply_enrich(&mut lib, &id, "not-the-current-hash", &json!({"meta": {"docType": "Invoice"}})).unwrap_err();
        assert!(err.to_string().contains("stale"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
