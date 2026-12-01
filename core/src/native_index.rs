//! Indexing status and per-file "needs" for the native service. Text indexing never needs a model.
//! OCR and AI are optional: a file that needs one reports it with a plain prompt, and the model
//! queue only runs those jobs when the user asks (mode "ask") or turned them on (mode "auto").
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::{collections::HashMap, path::Path, time::Duration};

type R<T> = Result<T, Box<dyn std::error::Error>>;

const OCR_EXTS: [&str; 5] = ["png", "jpg", "jpeg", "webp", "pdf"];

pub fn ro(dir: &Path) -> R<Connection> {
    let c = Connection::open_with_flags(dir.join("library.sqlite"), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    c.busy_timeout(Duration::from_secs(3))?;
    Ok(c)
}

/// "off" | "ask" | "auto"; anything else (including a library saved before this setting) is "ask".
pub fn mode(cfg: &Value, key: &str) -> &'static str {
    match cfg["indexing"][key].as_str() { Some("off") => "off", Some("auto") => "auto", _ => "ask" }
}

/// What one document still lacks. `text` is the extracted text ("" when none).
pub struct State { pub id: String, pub ocr: bool, pub ai: bool, pub text_pending: bool, pub has_text: bool, pub embedded: bool, pub ocr_done: bool, pub summarized: bool }

pub fn doc_state(doc: &Value, text: &str, embedded_sha: Option<&String>) -> State {
    let ext = Path::new(doc["path"].as_str().unwrap_or("")).extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    let has_text = !text.trim().is_empty();
    let ocr_done = doc["ocr"]["status"] == "done";
    let summarized = !doc["summary"].as_str().unwrap_or("").trim().is_empty();
    let pending = doc["textSource"].as_str() == Some("pending");
    // An image never gets text from the plain extractor, so it needs OCR as soon as it exists. A PDF needs
    // OCR once extraction ran and found nothing (a scan).
    let is_image = ["png", "jpg", "jpeg", "webp"].contains(&ext.as_str());
    let ocr = OCR_EXTS.contains(&ext.as_str()) && !has_text && !ocr_done && (is_image || !pending);
    let ai = has_text && !summarized;
    let embedded = doc["sha256"].as_str().map(|s| embedded_sha.map(|e| e == s).unwrap_or(false)).unwrap_or(false);
    State { id: doc["id"].as_str().unwrap_or("").to_string(), ocr, ai, text_pending: pending && !is_image, has_text, embedded, ocr_done, summarized }
}

pub fn states(dir: &Path) -> R<Vec<State>> {
    // Reads only the document rows: `textLen` says whether text exists, so the extracted text itself
    // (megabytes on a big library) is never loaded for a status call.
    let c = ro(dir)?;
    let mut stmt = c.prepare("SELECT id,json FROM live_documents \
        WHERE COALESCE(json_extract(json,'$.missing'),0)!=1 AND COALESCE(json_extract(json,'$.trashed'),0)!=1")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?.collect::<Result<Vec<_>, _>>()?;
    let embedded: HashMap<String, String> = c.prepare("SELECT DISTINCT id,sha256 FROM embedding_chunks").ok()
        .map(|mut s| s.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).map(|r| r.flatten().collect()).unwrap_or_default()).unwrap_or_default();
    let mut out = Vec::new();
    for (id, raw) in rows {
        let Ok(mut doc) = serde_json::from_str::<Value>(&raw) else { continue };
        doc["id"] = json!(id);
        let text = if doc["textLen"].as_u64().unwrap_or(0) > 0 { "x" } else { "" };
        out.push(doc_state(&doc, text, embedded.get(&id)));
    }
    Ok(out)
}

/// How many documents still wait for each kind of model work: (embedding, ocr, summary).
pub fn pending_counts(dir: &Path) -> (usize, usize, usize) {
    let Ok(st) = states(dir) else { return (0, 0, 0) };
    (st.iter().filter(|s| s.has_text && !s.embedded).count(), st.iter().filter(|s| s.ocr).count(), st.iter().filter(|s| s.ai).count())
}

/// GET /api/indexing/status
pub fn status(dir: &Path, cfg: &Value, queue_running: u64) -> R<Value> {
    let st = states(dir)?;
    let text_done = st.iter().filter(|s| !s.text_pending).count();
    let text_pending = st.iter().filter(|s| s.text_pending).count();
    let emb_enabled = cfg["embed"]["enabled"] == true;
    let emb_pending = if emb_enabled { st.iter().filter(|s| s.has_text && !s.embedded).count() } else { 0 };
    let ocr_enabled = cfg["vlm"]["enabled"] == true;
    let ai_enabled = cfg["ai"]["enabled"] == true;
    Ok(json!({
        "text": {"done": text_done, "pending": text_pending},
        "embedding": {"done": st.iter().filter(|s| s.embedded).count(), "pending": emb_pending, "enabled": emb_enabled},
        "ocr": {"done": st.iter().filter(|s| s.ocr_done).count(), "pending": st.iter().filter(|s| s.ocr).count(), "mode": mode(cfg, "ocr"), "available": ocr_enabled},
        "ai": {"done": st.iter().filter(|s| s.summarized).count(), "pending": st.iter().filter(|s| s.ai).count(), "mode": mode(cfg, "ai"), "available": ai_enabled},
        "modelJobsRunning": queue_running,
        "usableWithoutModels": true,
    }))
}

/// Per-file prompts. Empty `prompts` when the file needs nothing.
pub fn needs_for(s: &State, cfg: &Value) -> Value {
    let mut prompts = Vec::new();
    if s.ocr && mode(cfg, "ocr") != "off" {
        let available = cfg["vlm"]["enabled"] == true;
        prompts.push(json!({"kind": "ocr", "message": "This file needs OCR to read its text. Run OCR?", "available": available,
            "action": if available { "/api/batch/ocr" } else { "settings" },
            "hint": if available { "" } else { "Turn on a vision model in Settings to run OCR. Everything else works without it." }}));
    }
    if s.ai && mode(cfg, "ai") != "off" {
        let available = cfg["ai"]["enabled"] == true;
        prompts.push(json!({"kind": "summary", "message": "AI is needed to summarize this file. Run AI?", "available": available,
            "action": if available { "/api/batch/summary" } else { "settings" },
            "hint": if available { "" } else { "Turn on an AI model in Settings to get summaries. Search and everything else works without it." }}));
    }
    json!({"id": s.id, "needs": {"ocr": s.ocr, "ai": s.ai}, "textIndexed": !s.text_pending, "prompts": prompts})
}

/// GET /api/indexing/needs?kind=ocr|ai&limit=
pub fn needs_list(dir: &Path, cfg: &Value, kind: Option<&str>, limit: usize) -> R<Value> {
    let st = states(dir)?;
    let items: Vec<Value> = st.iter().filter(|s| match kind { Some("ocr") => s.ocr, Some("ai") => s.ai, _ => s.ocr || s.ai }).take(limit.clamp(1, 1000)).map(|s| needs_for(s, cfg)).collect();
    Ok(json!({"items": items}))
}

pub fn needs_one(dir: &Path, cfg: &Value, id: &str) -> R<Option<Value>> {
    Ok(states(dir)?.iter().find(|s| s.id == id).map(|s| needs_for(s, cfg)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn needs_follow_the_file_and_the_mode() {
        let img = json!({"path": "/x/a.png", "textSource": "pending", "sha256": "h"});
        assert!(doc_state(&img, "", None).ocr, "an image with no text needs OCR at once");
        let scanned = json!({"path": "/x/a.pdf", "textSource": "native-pdf", "sha256": "h"});
        assert!(doc_state(&scanned, "", None).ocr);
        assert!(!doc_state(&scanned, "words", None).ocr, "a PDF with text does not");
        let fresh = json!({"path": "/x/a.pdf", "textSource": "pending"});
        assert!(!doc_state(&fresh, "", None).ocr, "a PDF not yet extracted is not judged yet");
        assert!(doc_state(&fresh, "", None).text_pending);
        let done = json!({"path": "/x/a.png", "textSource": "native-ocr", "ocr": {"status": "done"}});
        assert!(!doc_state(&done, "", None).ocr);
        let txt = json!({"path": "/x/a.txt", "textSource": "native-text", "sha256": "h"});
        let h = "h".to_string();
        let s = doc_state(&txt, "hello", Some(&h));
        assert!(s.ai && s.embedded);
        assert!(!doc_state(&json!({"path": "/x/a.txt", "summary": "s"}), "hello", None).ai);
        assert_eq!(mode(&json!({}), "ocr"), "ask");
        assert_eq!(mode(&json!({"indexing": {"ai": "auto"}}), "ai"), "auto");
        assert_eq!(mode(&json!({"indexing": {"ai": "weird"}}), "ai"), "ask");
    }
}
