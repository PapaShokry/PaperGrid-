//! Read-only system and learning routes in the Node engine's shapes: activity feed, jobs, OCR
//! engines, embedding stats, and rule/document suggestions learned from the labelled library.
//! Everything reads through its own read-only connections, so the storage owner is untouched.

use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::{collections::{HashMap, HashSet}, path::Path, time::Duration};

use crate::storage::Storage;

fn ro(dir: &Path, file: &str) -> Result<Connection, Box<dyn std::error::Error>> {
    let c = Connection::open_with_flags(dir.join(file), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    c.busy_timeout(Duration::from_secs(3))?;
    Ok(c)
}

// ---------- activity ----------

/// GET /api/activity: newest edits across the library, each tagged with its document.
pub fn activity(dir: &Path, limit: usize) -> (u16, Value) {
    let limit = limit.clamp(1, 500);
    let run = || -> Result<Vec<Value>, Box<dyn std::error::Error>> {
        let c = ro(dir, "library.sqlite")?;
        let mut st = c.prepare("SELECT h.id, h.before_json, h.after_json, h.at, COALESCE(json_extract(d.json,'$.name'), json_extract(h.after_json,'$.name'), '') \
            FROM edit_history h LEFT JOIN live_documents d ON d.id = h.id ORDER BY h.seq DESC LIMIT ?1")?;
        let rows = st.query_map([limit as i64], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        let mut out = Vec::new();
        for (id, before, after, at, name) in rows {
            let (b, a): (Value, Value) = (serde_json::from_str(&before).unwrap_or(Value::Null), serde_json::from_str(&after).unwrap_or(Value::Null));
            let mut changed: Vec<String> = Vec::new();
            if let Some(obj) = a.as_object() {
                for (k, v) in obj { if b[k] != *v && !["revision", "mtime", "versions"].contains(&k.as_str()) { changed.push(k.clone()); } }
            }
            changed.sort();
            out.push(json!({"docId": id, "name": name, "at": at, "type": "edit", "detail": changed.join(", "), "by": "user"}));
        }
        Ok(out)
    };
    match run() { Ok(items) => (200, json!({"activity": items})), Err(e) => (500, json!({"error": e.to_string()})) }
}

// ---------- jobs ----------

fn iso_ms(ms: i64) -> String { crate::native_rules::iso_from_millis(ms) }

/// GET /api/jobs: the model queue, newest first, in the Node job shape.
pub fn jobs(dir: &Path) -> (u16, Value) {
    if !dir.join("model-queue.db").is_file() { return (200, json!({"jobs": []})); }
    let run = || -> Result<Vec<Value>, Box<dyn std::error::Error>> {
        let c = ro(dir, "model-queue.db")?;
        let mut st = c.prepare("SELECT id,kind,doc_key,status,error,created,updated,attempts FROM jobs ORDER BY id DESC LIMIT 60")?;
        let rows = st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, String>(3)?, r.get::<_, Option<String>>(4)?, r.get::<_, i64>(5)?, r.get::<_, i64>(6)?, r.get::<_, i64>(7)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows.into_iter().map(|(id, kind, key, status, error, created, updated, attempts)| {
            let finished = status == "done" || status == "failed";
            json!({"id": format!("job_{id}"), "type": kind, "label": match &key { Some(k) if !k.is_empty() => format!("{kind}: {k}"), _ => kind.clone() },
                "status": status, "done": if status == "done" { 1 } else { 0 }, "total": 1,
                "message": if attempts > 1 { format!("attempt {attempts}") } else { String::new() },
                "error": error, "startedAt": iso_ms(created), "finishedAt": if finished { json!(iso_ms(updated)) } else { Value::Null }})
        }).collect())
    };
    match run() { Ok(items) => (200, json!({"jobs": items})), Err(e) => (500, json!({"error": e.to_string()})) }
}

// ---------- engines ----------

/// GET /api/engines. Only the vision model reads scans natively; the others say so plainly.
pub fn engines(settings: &Value) -> (u16, Value) {
    let vlm_on = settings["vlm"]["enabled"].as_bool().unwrap_or(false) && settings["vlm"]["model"].as_str().map(|m| !m.trim().is_empty()).unwrap_or(false);
    let unavailable = "Not available in the native engine; use the vision model.";
    (200, json!({"engines": {
        "vlm": {"label": "Vision AI model (best for Arabic + English)", "available": vlm_on, "reason": if vlm_on { Value::Null } else { json!("Turn on the vision model in Settings and set its model name.") }},
        "windows": {"label": "Windows OCR (built in)", "available": false, "reason": unavailable},
        "tesseract": {"label": "Tesseract", "available": false, "reason": unavailable},
        "cli": {"label": "Custom OCR command", "available": false, "reason": unavailable},
        "api": {"label": "OCR API", "available": false, "reason": unavailable}
    }}))
}

// ---------- embed stats ----------

/// GET /api/embed/stats: documents and chunks with current embeddings, plus queue backlog.
pub fn embed_stats(dir: &Path, settings: &Value) -> (u16, Value) {
    let enabled = settings["embed"]["enabled"].as_bool().unwrap_or(false);
    let model = settings["embed"]["model"].as_str().filter(|m| !m.is_empty()).map(str::to_string);
    let counts = (|| -> Result<(i64, i64, i64), Box<dyn std::error::Error>> {
        let c = ro(dir, "library.sqlite")?;
        let (docs, chunks) = c.query_row("SELECT count(DISTINCT e.id), count(*) FROM embedding_chunks e JOIN live_documents d ON d.id=e.id AND json_extract(d.json,'$.sha256')=e.sha256", [], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?;
        let active: i64 = c.query_row("SELECT count(*) FROM live_documents WHERE COALESCE(json_extract(json,'$.missing'),0)!=1 AND COALESCE(json_extract(json,'$.trashed'),0)!=1 AND COALESCE(json_extract(json,'$.textLen'),0)>0", [], |r| r.get(0))?;
        Ok((docs, chunks, active))
    })().unwrap_or((0, 0, 0));
    let queued: i64 = if dir.join("model-queue.db").is_file() {
        ro(dir, "model-queue.db").and_then(|c| Ok(c.query_row("SELECT count(*) FROM jobs WHERE kind='embedding' AND status IN ('queued','running')", [], |r| r.get::<_, i64>(0))?)).unwrap_or(0)
    } else { 0 };
    (200, json!({"enabled": enabled, "model": if enabled { json!(model) } else { Value::Null }, "documents": counts.0, "chunks": counts.1,
        "pending": if enabled { (counts.2 - counts.0).max(0) } else { 0 }, "queued": queued, "lastError": Value::Null}))
}

// ---------- learning from the library ----------

const STOP: &str = "the and for with that this from are was were has have had not but you your our their its his her they them will would can could \
all any one two new per via out off into than then also more most such only over under about after before between page pages date total amount no tel fax www http https com pdf \
في من على الى الي عن هذا هذه ذلك تلك التي الذي الذين كان كانت هو هي هم ان انه انها ما لا لم لن قد بعد قبل كل بين عند حتى مع او وقد لكل له به بها لها منه منها كما اذا ثم اي الا";

fn tokens(text: &str, min: usize, stop: &HashSet<&str>) -> Vec<String> {
    let norm = crate::norm::normalize(text);
    norm.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty())
        .filter(|w| w.chars().count() >= min && !w.chars().all(|c| c.is_ascii_digit()) && !stop.contains(w))
        .map(str::to_string).collect()
}

fn token_set(lib: &Storage, doc: &Value, stop: &HashSet<&str>) -> HashSet<String> {
    let id = doc["id"].as_str().unwrap_or("");
    let text = lib.read_text(id).ok().flatten().unwrap_or_else(|| doc["excerpt"].as_str().unwrap_or("").to_string());
    let text: String = text.chars().take(4000).collect();
    let mut set: HashSet<String> = tokens(&format!("{} {}", doc["name"].as_str().unwrap_or(""), text), 3, stop).into_iter().collect();
    for t in tokens(&doc["relPath"].as_str().unwrap_or("").replace(['\\', '/'], " "), 3, stop) { set.insert(format!("folder:{t}")); }
    if let Some(ext) = doc["ext"].as_str().filter(|e| !e.is_empty()) { set.insert(format!("ext:{}", ext.replace('.', ""))); }
    set
}

fn live_docs(lib: &Storage) -> Vec<Value> {
    lib.search("", 0, 100_000).ok().and_then(|v| v["documents"].as_array().cloned()).unwrap_or_default()
        .into_iter().map(|d| d["document"].clone()).collect()
}

fn labels(doc: &Value) -> Vec<(String, String)> {
    let mut out = Vec::new();
    if let Some(t) = doc["docType"].as_str().filter(|s| !s.is_empty()) { out.push(("docType".to_string(), t.to_string())); }
    if let Some(t) = doc["correspondent"].as_str().filter(|s| !s.is_empty()) { out.push(("correspondent".to_string(), t.to_string())); }
    for t in doc["tags"].as_array().map(Vec::as_slice).unwrap_or(&[]) { if let Some(t) = t.as_str() { out.push(("tag".to_string(), t.to_string())); } }
    out
}

/// GET /api/rules/suggest: words that (almost) always go with a label the user already assigned.
pub fn suggest_rules(lib: &Storage, existing_rules: &[Value]) -> (u16, Value) {
    let stop: HashSet<&str> = STOP.split_whitespace().collect();
    let (min_support, min_precision) = (3usize, 0.85f64);
    let docs = live_docs(lib);
    let mut sets: HashMap<String, HashSet<String>> = HashMap::new();
    let mut df: HashMap<String, usize> = HashMap::new();
    for d in &docs {
        let s = token_set(lib, d, &stop);
        for t in &s { *df.entry(t.clone()).or_default() += 1; }
        sets.insert(d["id"].as_str().unwrap_or("").to_string(), s);
    }
    let mut by_label: Vec<((String, String), Vec<String>)> = Vec::new();
    let mut index: HashMap<(String, String), usize> = HashMap::new();
    for d in &docs {
        let id = d["id"].as_str().unwrap_or("").to_string();
        for l in labels(d) {
            let at = *index.entry(l.clone()).or_insert_with(|| { by_label.push((l.clone(), Vec::new())); by_label.len() - 1 });
            by_label[at].1.push(id.clone());
        }
    }
    let existing: HashSet<String> = existing_rules.iter().map(|r| json!([r["conditions"], r["actions"]]).to_string()).collect();
    let mut out: Vec<(usize, Value)> = Vec::new();
    for ((kind, value), ids) in &by_label {
        if ids.len() < min_support { continue; }
        if docs.len() > 10 && (ids.len() as f64) > docs.len() as f64 * 0.9 { continue; }
        let mut counts: HashMap<&String, usize> = HashMap::new();
        for id in ids { if let Some(s) = sets.get(id) { for t in s { *counts.entry(t).or_default() += 1; } } }
        let mut cands: Vec<(&String, usize, f64)> = Vec::new();
        for (t, c) in counts {
            let total = *df.get(t).unwrap_or(&c) as f64;
            let precision = c as f64 / total;
            let coverage = c as f64 / ids.len() as f64;
            if c < min_support || precision < min_precision || coverage < 0.4 { continue; }
            cands.push((t, c, precision * coverage));
        }
        cands.sort_by(|a, b| b.2.partial_cmp(&a.2).unwrap_or(std::cmp::Ordering::Equal).then(b.0.len().cmp(&a.0.len())).then(a.0.cmp(b.0)));
        cands.truncate(3);
        if cands.is_empty() { continue; }
        let conditions: Vec<Value> = cands.iter().map(|(t, _, _)| {
            if let Some(f) = t.strip_prefix("folder:") { json!({"field": "folder", "op": "contains", "value": f}) }
            else if let Some(e) = t.strip_prefix("ext:") { json!({"field": "ext", "op": "is", "value": e}) }
            else { json!({"field": "text", "op": "contains", "value": t}) }
        }).collect();
        let actions = match kind.as_str() { "tag" => json!({"addTags": [value]}), "docType" => json!({"docType": value}), _ => json!({"correspondent": value}) };
        if existing.contains(&json!([conditions, actions]).to_string()) { continue; }
        let probe = json!({"match": "any", "conditions": conditions});
        let matched: HashSet<String> = docs.iter().filter(|d| crate::native_rules::matches(d, &probe)).filter_map(|d| d["id"].as_str().map(str::to_string)).collect();
        let hits = ids.iter().filter(|id| matched.contains(*id)).count();
        let precision = if matched.is_empty() { 0.0 } else { ((hits as f64 / matched.len() as f64) * 100.0).round() / 100.0 };
        let prefix = match kind.as_str() { "tag" => "Tag ", "docType" => "Type ", _ => "From " };
        out.push((hits, json!({"name": format!("{prefix}{value}"), "match": "any", "enabled": true, "conditions": conditions, "actions": actions,
            "evidence": {"label": value, "kind": kind, "labelled": ids.len(), "wouldMatch": matched.len(), "correct": hits, "precision": precision}})));
    }
    out.sort_by(|a, b| b.0.cmp(&a.0));
    (200, json!({"suggestions": out.into_iter().take(25).map(|(_, v)| v).collect::<Vec<_>>()}))
}

/// Nearest labelled neighbours vote for a type, correspondent and tags. None when they disagree.
pub fn suggest_for_doc(lib: &Storage, doc: &Value) -> Option<Value> {
    let stop: HashSet<&str> = STOP.split_whitespace().collect();
    let mine = token_set(lib, doc, &stop);
    if mine.is_empty() { return None; }
    let mut scored: Vec<(Value, f64)> = Vec::new();
    for d in live_docs(lib) {
        if d["id"] == doc["id"] || labels(&d).is_empty() { continue; }
        let s = token_set(lib, &d, &stop);
        let inter = mine.iter().filter(|t| s.contains(*t)).count();
        if inter == 0 { continue; }
        let sim = inter as f64 / ((mine.len() * s.len()) as f64).sqrt();
        if sim >= 0.08 { scored.push((d, sim)); }
    }
    scored.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    scored.truncate(5);
    if scored.len() < 2 { return None; }
    let total: f64 = scored.iter().map(|(_, s)| s).sum();
    let vote = |get: &dyn Fn(&Value) -> Vec<String>| -> Vec<(String, f64)> {
        let mut m: Vec<(String, f64)> = Vec::new();
        for (d, sim) in &scored { for v in get(d) {
            match m.iter_mut().find(|(k, _)| *k == v) { Some(e) => e.1 += sim, None => m.push((v, *sim)) }
        } }
        m.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        m
    };
    let one = |k: &'static str| move |d: &Value| d[k].as_str().filter(|s| !s.is_empty()).map(|s| vec![s.to_string()]).unwrap_or_default();
    let mut out = json!({"basis": scored.iter().take(3).map(|(d, _)| d["name"].clone()).collect::<Vec<_>>()});
    let mut any = false;
    if doc["docType"].as_str().unwrap_or("").is_empty() {
        if let Some((v, w)) = vote(&one("docType")).first() { if w / total >= 0.55 { out["docType"] = json!(v); any = true; } }
    }
    if doc["correspondent"].as_str().unwrap_or("").is_empty() {
        if let Some((v, w)) = vote(&one("correspondent")).first() { if w / total >= 0.55 { out["correspondent"] = json!(v); any = true; } }
    }
    let mine_tags: Vec<String> = doc["tags"].as_array().map(|a| a.iter().filter_map(|t| t.as_str().map(str::to_string)).collect()).unwrap_or_default();
    let tags: Vec<String> = vote(&|d: &Value| d["tags"].as_array().map(|a| a.iter().filter_map(|t| t.as_str().map(str::to_string)).collect()).unwrap_or_default())
        .into_iter().filter(|(t, w)| w / total >= 0.5 && !mine_tags.contains(t)).map(|(t, _)| t).take(4).collect();
    if !tags.is_empty() { out["tags"] = json!(tags); any = true; }
    if any { Some(out) } else { None }
}
