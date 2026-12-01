//! Connects the model queue to the SQLite library: enqueue jobs for a document and apply finished
//! results through Storage::apply_model_result (never writing library tables directly).
//! Job input carries {"docId","sha256",...}; a result for a changed document is refused as stale.
use crate::model_queue::Queue;
use crate::storage::Storage;
use serde_json::{json, Value};
type R<T> = Result<T, Box<dyn std::error::Error>>;

/// Enqueue a model job for a live document, pinned to its current content hash.
/// ocr: reads the document's own file path. summary/embedding: pass the extracted `text`.
pub fn enqueue_for_document(q: &Queue, s: &Storage, doc_id: &str, kind: &str, text: Option<&str>) -> R<i64> {
    let cur = s.document(doc_id)?;
    let doc = &cur["document"];
    let sha = doc["sha256"].as_str().ok_or("document has no content hash")?;
    if doc["missing"] == true { return Err("document source is missing".into()); }
    let mut input = json!({"docId": doc_id, "sha256": sha});
    match kind {
        "ocr" => { input["path"] = json!(doc["path"].as_str().ok_or("document path missing")?); }
        "summary" | "embedding" => { input["text"] = json!(text.ok_or("text required for this job kind")?); }
        _ => return Err("kind must be ocr, summary or embedding".into()),
    }
    // The hash is part of the dedupe key, so an edited document gets fresh jobs and an unchanged one is never redone.
    q.enqueue(kind, Some(doc_id), Some(&format!("{kind}:{doc_id}:{sha}")), &input, if kind == "ocr" { 10 } else { 0 })
}

/// Apply every finished, unapplied job. Returns {applied, refused}.
pub fn apply_done(q: &Queue, s: &mut Storage) -> R<Value> {
    let (mut applied, mut refused) = (0, 0);
    for (id, kind, doc, input, result) in q.unapplied_done()? {
        let sha = input["sha256"].as_str().unwrap_or("");
        match s.apply_model_result(&doc, &kind, &result, sha) {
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
