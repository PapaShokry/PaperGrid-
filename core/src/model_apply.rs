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
        "summary" | "embedding" | "enrich" => { input["text"] = json!(text.ok_or("text required for this job kind")?); }
        _ => return Err("kind must be ocr, summary or embedding".into()),
    }
    // The hash is part of the dedupe key, so an edited document gets fresh jobs and an unchanged one is never redone.
    // Queue order: OCR first (it produces the text the other jobs read), then summaries and metadata, then embeddings.
    // A user pressing a button on one document (force) jumps ahead of batches and always runs again.
    let base = match kind { "ocr" => 20, "embedding" => 0, _ => 10 };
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
    if patch.is_empty() { return Err("the model returned no usable metadata".into()); }
    s.edit(id, &Value::Object(patch), cur["revision"].as_u64().ok_or("missing revision")?)
}

/// Apply every finished, unapplied job. Returns {applied, refused}.
pub fn apply_done(q: &Queue, s: &mut Storage) -> R<Value> {
    let (mut applied, mut refused) = (0, 0);
    for (id, kind, doc, input, result) in q.unapplied_done()? {
        let sha = input["sha256"].as_str().unwrap_or("");
        let outcome = if kind == "enrich" { apply_enrich(s, &doc, sha, &result) } else { s.apply_model_result(&doc, &kind, &result, sha) };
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
