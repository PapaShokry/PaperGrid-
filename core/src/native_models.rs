//! Model and AI routes for the native service, in the response shapes the UI already uses:
//! providers, local Ollama models, Settings connection tests, live request list, batch jobs,
//! per-document OCR/summary/metadata, and Ask. All model work goes through the one durable queue
//! (OCR first, then summaries and metadata, then embeddings), one provider call at a time.
//! Slow routes answer from their own thread so the service keeps serving the UI meanwhile.
use crate::model_apply;
use crate::model_queue::{self, Queue};
use crate::native_boot::Hub;
use crate::native_parity::Parity;
use crate::storage::Storage;
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::{collections::HashMap, io::{BufRead, Read}, path::{Path, PathBuf}, sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex}, time::Duration};
use tiny_http::{Header, Request, Response, StatusCode};

type R<T> = Result<T, Box<dyn std::error::Error>>;
fn err(s: &str) -> Box<dyn std::error::Error> { std::io::Error::other(s.to_string()).into() }

const CATALOG: &str = r#"[
{"model":"qwen2.5:3b","use":"ai","note":"Summaries and the Ask box on modest hardware (about 1.9 GB)."},
{"model":"qwen2.5vl:3b","use":"vlm","note":"Reads scans and photos, including Arabic (about 3.2 GB)."},
{"model":"qwen2.5vl:7b","use":"vlm","note":"More accurate vision OCR, needs more memory."},
{"model":"embeddinggemma","use":"embed","note":"Small multilingual embeddings (about 622 MB)."},
{"model":"bge-m3","use":"embed","note":"Strong multilingual search including Arabic."},
{"model":"qwen3-embedding:0.6b","use":"embed","note":"Multilingual embeddings with long inputs (about 639 MB)."}]"#;
const TINY_PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

pub struct Batch { id: String, kind: String, label: String, jobs: Vec<i64>, last: (u64, bool) }

pub struct Models {
    dir: PathBuf,
    q: Queue,
    cfg: Arc<Mutex<Value>>,
    hub: Hub,
    pulls: Arc<Mutex<Vec<Value>>>,
    cancels: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    batches: Vec<Batch>,
    stop: Arc<AtomicBool>,
    pub worker_error: Option<String>,
    auto_last: Option<std::time::Instant>,
    auto_kind: HashMap<String, std::time::Instant>,
}

pub struct Ctx<'a> { pub path: &'a str, pub params: &'a [(String, String)], pub parity: &'a mut Parity, pub lib: &'a mut Storage, pub allow_write: bool }

// ---------------- plumbing ----------------
fn respond(req: Request, code: u16, body: Value) {
    let r = Response::from_string(body.to_string()).with_status_code(StatusCode(code))
        .with_header(Header::from_bytes("Content-Type", "application/json; charset=utf-8").unwrap())
        .with_header(Header::from_bytes("Cache-Control", "no-store").unwrap())
        .with_header(Header::from_bytes("X-Content-Type-Options", "nosniff").unwrap());
    let _ = req.respond(r);
}
fn defer<F: FnOnce() -> (u16, Value) + Send + 'static>(req: Request, f: F) {
    let _ = std::thread::Builder::new().name("model-route".into()).spawn(move || {
        let (code, body) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).unwrap_or_else(|_| (500, json!({"error": "model request failed"})));
        respond(req, code, body);
    });
}
fn read_body(req: &mut Request) -> Value {
    let len = match req.body_length() { Some(n) if n <= 1024 * 1024 => n, Some(_) => return Value::Null, None => return json!({}) };
    let mut bytes = Vec::with_capacity(len);
    if req.as_reader().take(1024 * 1024 + 1).read_to_end(&mut bytes).is_err() || bytes.len() > 1024 * 1024 { return Value::Null; }
    serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({}))
}
fn ro(dir: &Path) -> R<Connection> {
    let c = Connection::open_with_flags(dir.join("library.sqlite"), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    c.busy_timeout(Duration::from_secs(3))?;
    Ok(c)
}
fn doc_row(c: &Connection, id: &str) -> Option<(Value, u64)> {
    c.query_row("SELECT json,revision FROM live_documents WHERE id=?1", [id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u64>(1)?))).ok()
        .and_then(|(j, rev)| serde_json::from_str(&j).ok().map(|v| (v, rev)))
}
fn doc_text(c: &Connection, id: &str) -> Option<String> {
    let raw: String = c.query_row("SELECT e.json FROM live_documents d JOIN extracted e ON e.key=d.path_key WHERE d.id=?1", [id], |r| r.get(0)).ok()?;
    serde_json::from_str::<Value>(&raw).ok()?["text"].as_str().map(|s| s.to_string())
}
/// Splits text into the same overlapping chunks the embedding jobs use.
pub(crate) fn chunk_text(text: &str, size: usize, overlap: usize) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    model_queue::chunk_spans(text, size, overlap).into_iter().map(|(a, b)| chars[a..b].iter().collect::<String>().trim().to_string()).collect()
}

/// The `n` chunks of a document that share the most distinct question terms (Arabic spelling variants are
/// folded the same way search folds them), returned in reading order. Ties keep the earlier chunk.
pub(crate) fn best_chunks(text: &str, question: &str, n: usize) -> Vec<String> {
    let chunks = chunk_text(text, 1200, 200);
    let q = crate::norm::normalize(question);
    let mut terms: Vec<&str> = q.split_whitespace().filter(|t| t.chars().count() >= 2).collect();
    terms.sort(); terms.dedup();
    let mut scored: Vec<(usize, usize)> = chunks.iter().enumerate().map(|(i, c)| { let nc = crate::norm::normalize(c); (terms.iter().filter(|t| nc.contains(**t)).count(), i) }).collect();
    scored.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
    let mut keep: Vec<usize> = scored.into_iter().take(n).map(|(_, i)| i).collect();
    keep.sort();
    keep.into_iter().map(|i| chunks[i].clone()).collect()
}

fn valid_base(url: &str) -> bool {
    let rest = url.split("://").nth(1).unwrap_or("");
    let host = rest.split('/').next().unwrap_or("");
    let h = host.rsplit_once(':').map(|(h, _)| h).unwrap_or(host);
    url.starts_with("https://") || (url.starts_with("http://") && matches!(h, "localhost" | "127.0.0.1" | "[::1]"))
}
fn ollama_host(cfg: &Value) -> String {
    let h = cfg["ollama"]["host"].as_str().unwrap_or("").trim().trim_end_matches('/').to_string();
    if h.starts_with("http://") || h.starts_with("https://") { h } else { "http://127.0.0.1:11434".into() }
}
fn check_model_name(m: &str) -> R<String> {
    let m = m.trim();
    let ok = !m.is_empty() && m.len() <= 120 && m.chars().next().map(|c| c.is_ascii_alphanumeric()).unwrap_or(false)
        && m.chars().all(|c| c.is_ascii_alphanumeric() || "_.-/:".contains(c)) && m.matches(':').count() <= 1 && !m.contains("..") && !m.contains("//");
    if ok { Ok(m.to_string()) } else { Err(err("That is not a valid model name. Example: qwen2.5:3b")) }
}
fn http_get(url: &str, secs: u64) -> Result<Value, String> {
    let r = ureq::AgentBuilder::new().timeout(Duration::from_secs(secs)).redirects(0).build().get(url).call().map_err(|e| match e { ureq::Error::Status(c, _) => format!("HTTP {c}"), _ => "unreachable".into() })?;
    let mut s = String::new();
    r.into_reader().take(8 * 1024 * 1024).read_to_string(&mut s).map_err(|_| "unreadable".to_string())?;
    serde_json::from_str(&s).map_err(|_| "invalid JSON".to_string())
}
fn cosine(a: &[f64], b: &[f64]) -> f64 {
    if a.len() != b.len() || a.is_empty() { return 0.0; }
    let (mut d, mut x, mut y) = (0.0, 0.0, 0.0);
    for i in 0..a.len() { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; }
    if x == 0.0 || y == 0.0 { 0.0 } else { d / (x.sqrt() * y.sqrt()) }
}

/// Wait for a job to finish and be applied (or fail). Returns the job record.
fn wait_job(dir: &Path, id: i64, secs: u64, need_apply: bool) -> Result<Value, String> {
    let q = Queue::attach(dir).map_err(|e| e.to_string())?;
    let t0 = std::time::Instant::now();
    loop {
        if let Ok(Some(j)) = q.job(id) {
            match j["status"].as_str() {
                Some("failed") => return Err(j["error"].as_str().unwrap_or("the model request failed").to_string()),
                Some("done") if !need_apply || j["applied"] == true => {
                    if let Some(e) = j["applyError"].as_str() { return Err(e.to_string()); }
                    return Ok(j);
                }
                _ => {}
            }
        }
        if t0.elapsed() > Duration::from_secs(secs) { return Err("the model did not answer in time; it is still queued".into()); }
        std::thread::sleep(Duration::from_millis(250));
    }
}

pub fn claims(method: &str, path: &str) -> bool {
    match (method, path) {
        ("GET", "/api/indexing/status") | ("GET", "/api/indexing/needs") | ("GET", "/api/providers") | ("POST", "/api/providers/models") | ("GET", "/api/ollama/status") | ("GET", "/api/ai/requests") | ("GET", "/api/v1/docs") => true,
        ("POST", "/api/ollama/host") | ("POST", "/api/ollama/pull") | ("POST", "/api/ollama/use") | ("POST", "/api/ollama/cancel") | ("POST", "/api/ollama/delete") => true,
        ("POST", "/api/settings/test-ai") | ("POST", "/api/settings/test-vlm") | ("POST", "/api/settings/test-embed") => true,
        ("POST", "/api/ask") | ("POST", "/api/v1/ask") => true,
        ("GET", p) if p.starts_with("/api/docs/") && p.ends_with("/needs") => true,
        ("POST", p) if p.starts_with("/api/batch/") => matches!(&p["/api/batch/".len()..], "ocr" | "summary" | "enrich" | "embed"),
        ("POST", p) if p.starts_with("/api/docs/") => matches!(p["/api/docs/".len()..].split_once('/'), Some((_, "ocr")) | Some((_, "summarize")) | Some((_, "enrich"))),
        _ => false,
    }
}

impl Models {
    /// Opens the queue (this process becomes its only worker owner) and starts the worker thread.
    pub fn start(dir: &Path, parity: &Parity, hub: Hub) -> R<Self> {
        let cfg = Arc::new(Mutex::new(parity.model_settings()?));
        let stop = Arc::new(AtomicBool::new(false));
        let worker_error = match model_queue::spawn_worker(dir.to_path_buf(), cfg.clone(), stop.clone()) { Ok(_) => None, Err(e) => Some(e.to_string()) };
        // The worker holds the lock; the service uses its own connection to the same queue file.
        let q = Queue::attach(dir).or_else(|_| { std::thread::sleep(Duration::from_millis(200)); Queue::attach(dir) })?;
        q.ensure_schema()?;
        Ok(Models { dir: dir.to_path_buf(), q, cfg, hub, pulls: Arc::new(Mutex::new(Vec::new())), cancels: Arc::new(Mutex::new(HashMap::new())), batches: Vec::new(), stop, worker_error, auto_last: None, auto_kind: HashMap::new() })
    }
    pub fn refresh(&self, parity: &Parity) { if let Ok(v) = parity.model_settings() { if let Ok(mut c) = self.cfg.lock() { *c = v; } } }
    fn cfg(&self) -> Value { self.cfg.lock().map(|c| c.clone()).unwrap_or(Value::Null) }
    pub fn shutdown(&self) { self.stop.store(true, Ordering::Relaxed); }

    /// Called from the service loop: applies finished jobs to the library and reports batch progress.
    pub fn pump(&mut self, lib: &mut Storage, parity: Option<&mut crate::native_parity::Parity>) {
        if let Ok(v) = model_apply::apply_done_with(&self.q, lib, parity) { if v["applied"].as_u64().unwrap_or(0) + v["refused"].as_u64().unwrap_or(0) > 0 { self.hub.broadcast("library.changed", &json!({"models": true})); } }
        self.auto_queue(lib);
        let mut finished = Vec::new();
        for (i, b) in self.batches.iter_mut().enumerate() {
            let (mut done, mut failed) = (0u64, 0u64);
            for id in &b.jobs { if let Ok(Some(j)) = self.q.job(*id) { match j["status"].as_str() { Some("failed") => failed += 1, Some("done") if j["applied"] == true => done += 1, _ => {} } } }
            let all = done + failed >= b.jobs.len() as u64;
            if (done + failed, all) != b.last {
                b.last = (done + failed, all);
                self.hub.broadcast("job", &json!({"id": b.id, "type": b.kind, "label": b.label, "status": if all { "done" } else { "running" }, "done": done + failed, "total": b.jobs.len(),
                    "error": if failed > 0 { json!(format!("{failed} item(s) failed")) } else { Value::Null }, "result": {"done": done, "failed": failed}}));
            }
            if all { finished.push(i); }
        }
        for i in finished.into_iter().rev() { self.batches.remove(i); }
    }

    /// Background model work without a click, at most every 10 s and only for what is switched on:
    /// embeddings whenever the embedding model is enabled (they feed search), OCR and summaries only
    /// when their indexing mode is "auto". Mode "ask" or "off" never queues them by itself.
    fn auto_queue(&mut self, lib: &Storage) {
        if self.auto_last.map(|t| t.elapsed() < Duration::from_secs(10)).unwrap_or(false) { return; }
        self.auto_last = Some(std::time::Instant::now());
        let cfg = self.cfg();
        let want = [("embed", cfg["embed"]["enabled"] == true), ("ocr", cfg["vlm"]["enabled"] == true && crate::native_index::mode(&cfg, "ocr") == "auto"),
            ("summary", cfg["ai"]["enabled"] == true && crate::native_index::mode(&cfg, "ai") == "auto")];
        if !want.iter().any(|w| w.1) { return; }
        let (p_emb, p_ocr, p_sum) = crate::native_index::pending_counts(&self.dir);
        for (kind, on) in want {
            // Nothing waiting for this kind: skip the heavy scan entirely.
            let waiting = match kind { "embed" => p_emb, "ocr" => p_ocr, _ => p_sum };
            if !on || waiting == 0 || self.batches.iter().any(|b| b.kind == kind) { continue; }
            // A failing provider must not be retried (and toasted) every pass: one automatic batch per kind every 5 minutes.
            if self.auto_kind.get(kind).map(|t| t.elapsed() < Duration::from_secs(300)).unwrap_or(false) { continue; }
            self.auto_kind.insert(kind.to_string(), std::time::Instant::now());
            if let Ok(Some(batch)) = self.enqueue_batch(kind, 200, lib) { self.batches.push(batch); }
        }
    }

    /// Handles one claimed request and responds to it (now, or from a worker thread).
    pub fn serve(&mut self, mut req: Request, method: &str, ctx: Ctx) -> &'static str {
        self.refresh(ctx.parity);
        let path = ctx.path.to_string();
        let param = |k: &str| ctx.params.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone());
        let cfg = self.cfg();
        let mutating = |req: Request, allow: bool| -> Option<Request> { if allow { Some(req) } else { respond(req, 403, json!({"error": "write access disabled"})); None } };
        match (method, path.as_str()) {
            ("GET", "/api/indexing/status") => {
                let running = self.batches.len() as u64;
                match crate::native_index::status(&self.dir, &cfg, running) { Ok(v) => respond(req, 200, v), Err(e) => respond(req, 500, json!({"error": e.to_string()})) }
                "indexing-status"
            }
            ("GET", "/api/indexing/needs") => {
                let limit = param("limit").and_then(|a| a.parse().ok()).unwrap_or(200);
                match crate::native_index::needs_list(&self.dir, &cfg, param("kind").as_deref(), limit) { Ok(v) => respond(req, 200, v), Err(e) => respond(req, 500, json!({"error": e.to_string()})) }
                "indexing-needs"
            }
            ("GET", p) if p.starts_with("/api/docs/") && p.ends_with("/needs") => {
                let id = &p["/api/docs/".len()..p.len() - "/needs".len()];
                match crate::native_index::needs_one(&self.dir, &cfg, id) { Ok(Some(v)) => respond(req, 200, v), Ok(None) => respond(req, 404, json!({"error": "Document not found"})), Err(e) => respond(req, 500, json!({"error": e.to_string()})) }
                "doc-needs"
            }
            ("GET", "/api/providers") => { respond(req, 200, serde_json::from_str(include_str!("providers.json")).unwrap_or(Value::Null)); "providers" }
            ("GET", "/api/ai/requests") => { respond(req, 200, json!({"requests": model_queue::request_list(param("after").and_then(|a| a.parse().ok()).unwrap_or(0))})); "ai-requests" }
            ("POST", "/api/providers/models") => {
                let b = read_body(&mut req);
                let target = b["target"].as_str().filter(|t| ["ai", "vlm", "embed"].contains(t)).map(|t| t.to_string());
                let key = b["apiKey"].as_str().filter(|k| !k.is_empty()).map(|k| k.to_string()).or_else(|| target.as_ref().and_then(|t| cfg[t]["apiKey"].as_str().filter(|k| !k.is_empty()).map(|k| k.to_string()))).unwrap_or_default();
                let base = b["baseUrl"].as_str().unwrap_or("").trim().trim_end_matches('/').trim_end_matches("/chat/completions").to_string();
                defer(req, move || {
                    if !valid_base(&base) { return (200, json!({"ok": false, "models": [], "error": "Enter an https base URL (or http on this computer)."})); }
                    let mut rq = ureq::AgentBuilder::new().timeout(Duration::from_secs(15)).redirects(0).build().get(&format!("{base}/models"));
                    if !key.is_empty() { rq = rq.set("Authorization", &format!("Bearer {key}")); }
                    match rq.call() {
                        Ok(r) => {
                            let mut s = String::new(); let _ = r.into_reader().take(8 * 1024 * 1024).read_to_string(&mut s);
                            let j: Value = serde_json::from_str(&s).unwrap_or(Value::Null);
                            let arr = j["data"].as_array().or(j["models"].as_array()).cloned().unwrap_or_default();
                            let mut models: Vec<String> = arr.iter().filter_map(|m| m["id"].as_str().or(m["name"].as_str()).map(|s| s.to_string())).collect();
                            models.sort();
                            (200, json!({"ok": true, "models": models}))
                        }
                        Err(ureq::Error::Status(c, _)) if c == 401 || c == 403 => (200, json!({"ok": false, "models": [], "error": format!("The key was rejected ({c}).")})),
                        Err(ureq::Error::Status(c, _)) => (200, json!({"ok": false, "models": [], "error": format!("The server answered {c} for /models. Type the model name by hand.")})),
                        Err(_) => (200, json!({"ok": false, "models": [], "error": "Could not reach the server."})),
                    }
                });
                "providers-models"
            }
            ("GET", "/api/ollama/status") => {
                let host = ollama_host(&cfg);
                let pulls = self.pulls.lock().map(|p| p.clone()).unwrap_or_default();
                defer(req, move || {
                    let mut out = json!({"host": host, "running": false, "version": null, "models": [], "loaded": [], "error": null,
                        "catalog": serde_json::from_str::<Value>(CATALOG).unwrap_or(Value::Null), "pulls": pulls});
                    match http_get(&format!("{host}/api/version"), 3) {
                        Ok(v) => { out["version"] = v["version"].clone(); out["running"] = json!(true); }
                        Err(_) => { out["error"] = json!(format!("Ollama is not running at {host}. Install it from https://ollama.com/download and start it.")); return (200, out); }
                    }
                    match http_get(&format!("{host}/api/tags"), 5) {
                        Ok(t) => out["models"] = json!(t["models"].as_array().cloned().unwrap_or_default().iter().map(|m| json!({"name": m["name"].as_str().or(m["model"].as_str()), "size": m["size"].as_u64().unwrap_or(0), "modified": m["modified_at"], "family": m["details"]["family"], "params": m["details"]["parameter_size"]})).collect::<Vec<_>>()),
                        Err(e) => out["error"] = json!(format!("Could not list models: {e}")),
                    }
                    if let Ok(p) = http_get(&format!("{host}/api/ps"), 3) { out["loaded"] = json!(p["models"].as_array().cloned().unwrap_or_default().iter().filter_map(|m| m["name"].as_str().or(m["model"].as_str()).map(|s| s.to_string())).collect::<Vec<_>>()); }
                    (200, out)
                });
                "ollama-status"
            }
            ("POST", "/api/ollama/host") => {
                let Some(mut req) = mutating(req, ctx.allow_write) else { return "write-disabled" };
                let b = read_body(&mut req);
                let host = b["host"].as_str().unwrap_or("").trim().trim_end_matches('/').to_string();
                let ok = host.is_empty() || ((host.starts_with("http://") || host.starts_with("https://")) && !host["http://".len().min(host.len())..].contains(char::is_whitespace) && host.matches('/').count() == 2);
                if !ok { respond(req, 400, json!({"error": "Use a host like http://127.0.0.1:11434"})); return "ollama-host"; }
                match ctx.parity.patch_settings(&json!({"ollama": {"host": host}}), None) {
                    Ok(_) => { self.refresh(ctx.parity); respond(req, 200, json!({"host": ollama_host(&self.cfg())})); }
                    Err(e) => respond(req, 400, json!({"error": e.to_string()})),
                }
                "ollama-host"
            }
            ("POST", "/api/ollama/use") => {
                let Some(mut req) = mutating(req, ctx.allow_write) else { return "write-disabled" };
                let b = read_body(&mut req);
                let Some(slot) = b["as"].as_str().filter(|s| ["ai", "vlm", "embed"].contains(s)) else { respond(req, 400, json!({"error": "Choose ai, vlm or embed."})); return "ollama-use" };
                let model = match check_model_name(b["model"].as_str().unwrap_or("")) { Ok(m) => m, Err(e) => { respond(req, 400, json!({"error": e.to_string()})); return "ollama-use" } };
                let patch = json!({ slot: {"enabled": true, "baseUrl": format!("{}/v1", ollama_host(&cfg)), "model": model, "apiKey": ""} });
                match ctx.parity.patch_settings(&patch, None) {
                    Ok(_) => { self.refresh(ctx.parity); respond(req, 200, json!({"ok": true, "slot": slot, "model": model})); }
                    Err(e) => respond(req, 400, json!({"error": e.to_string()})),
                }
                "ollama-use"
            }
            ("POST", "/api/ollama/cancel") => {
                let Some(mut req) = mutating(req, ctx.allow_write) else { return "write-disabled" };
                let b = read_body(&mut req);
                let flag = self.cancels.lock().ok().and_then(|c| c.get(b["model"].as_str().unwrap_or("")).cloned());
                if let Some(f) = &flag { f.store(true, Ordering::Relaxed); }
                respond(req, 200, json!({"ok": flag.is_some()}));
                "ollama-cancel"
            }
            ("POST", "/api/ollama/delete") => {
                let Some(mut req) = mutating(req, ctx.allow_write) else { return "write-disabled" };
                let b = read_body(&mut req);
                let model = match check_model_name(b["model"].as_str().unwrap_or("")) { Ok(m) => m, Err(e) => { respond(req, 400, json!({"error": e.to_string()})); return "ollama-delete" } };
                let host = ollama_host(&cfg);
                defer(req, move || {
                    match ureq::AgentBuilder::new().timeout(Duration::from_secs(15)).redirects(0).build().request("DELETE", &format!("{host}/api/delete")).set("Content-Type", "application/json").send_string(&json!({"model": model}).to_string()) {
                        Ok(_) => (200, json!({"ok": true})),
                        Err(ureq::Error::Status(c, _)) => (502, json!({"error": format!("Ollama answered {c}")})),
                        Err(_) => (502, json!({"error": "Ollama is not reachable"})),
                    }
                });
                "ollama-delete"
            }
            ("POST", "/api/ollama/pull") => {
                let Some(mut req) = mutating(req, ctx.allow_write) else { return "write-disabled" };
                let b = read_body(&mut req);
                let model = match check_model_name(b["model"].as_str().unwrap_or("")) { Ok(m) => m, Err(e) => { respond(req, 400, json!({"error": e.to_string()})); return "ollama-pull" } };
                if let Some(cur) = self.pulls.lock().ok().and_then(|p| p.iter().find(|x| x["model"] == model.as_str() && x["done"] == false).cloned()) { respond(req, 200, cur); return "ollama-pull"; }
                let host = ollama_host(&cfg);
                let (pulls, cancels, hub) = (self.pulls.clone(), self.cancels.clone(), self.hub.clone());
                let flag = Arc::new(AtomicBool::new(false));
                if let Ok(mut c) = cancels.lock() { c.insert(model.clone(), flag.clone()); }
                let _ = std::thread::Builder::new().name("ollama-pull".into()).spawn(move || {
                    if http_get(&format!("{host}/api/version"), 3).is_err() {
                        respond(req, 409, json!({"error": format!("Ollama is not running at {host}. Install it from https://ollama.com/download and start it.")}));
                        return;
                    }
                    let started = model_queue_now();
                    let entry = json!({"model": model, "status": "starting", "percent": null, "completed": 0, "total": 0, "error": null, "done": false, "startedAt": started});
                    let set = |f: &dyn Fn(&mut Value)| { if let Ok(mut p) = pulls.lock() { p.retain(|x| !(x["model"] == model.as_str() && x["done"] == true)); if let Some(e) = p.iter_mut().find(|x| x["model"] == model.as_str()) { f(e); } else { let mut e = entry.clone(); f(&mut e); p.push(e); } } };
                    set(&|_| {});
                    respond(req, 202, entry.clone());
                    let mut last_sent = std::time::Instant::now() - Duration::from_secs(5);
                    let result: Result<(), String> = (|| {
                        let resp = ureq::AgentBuilder::new().timeout_connect(Duration::from_secs(10)).timeout_read(Duration::from_secs(120)).redirects(0).build()
                            .post(&format!("{host}/api/pull")).set("Content-Type", "application/json").send_string(&json!({"model": model, "stream": true}).to_string())
                            .map_err(|e| match e { ureq::Error::Status(c, _) => format!("Ollama answered {c}"), _ => "Ollama is not reachable".into() })?;
                        let mut ok = false;
                        for line in std::io::BufReader::new(resp.into_reader()).lines() {
                            if flag.load(Ordering::Relaxed) { return Err("Cancelled".into()); }
                            let line = line.map_err(|_| "the download connection dropped".to_string())?;
                            let Ok(j) = serde_json::from_str::<Value>(&line) else { continue };
                            if let Some(e) = j["error"].as_str() { return Err(e.chars().take(200).collect()); }
                            let (total, completed) = (j["total"].as_u64().unwrap_or(0), j["completed"].as_u64().unwrap_or(0));
                            ok = j["status"] == "success";
                            set(&|e| { e["status"] = j["status"].clone(); e["completed"] = json!(completed); e["total"] = json!(total); e["percent"] = if total > 0 { json!((completed * 100 / total).min(100)) } else { Value::Null }; });
                            if last_sent.elapsed() > Duration::from_millis(400) { last_sent = std::time::Instant::now(); if let Ok(p) = pulls.lock() { if let Some(e) = p.iter().find(|x| x["model"] == model.as_str()) { hub.broadcast("ollama.pull", e); } } }
                        }
                        if ok { Ok(()) } else { Err("The download ended before Ollama reported success.".into()) }
                    })();
                    set(&|e| { e["done"] = json!(true); match &result { Ok(_) => { e["status"] = json!("success"); e["percent"] = json!(100); } Err(m) => e["error"] = json!(m) } });
                    if let Ok(p) = pulls.lock() { if let Some(e) = p.iter().find(|x| x["model"] == model.as_str()) { hub.broadcast("ollama.pull", e); } }
                    if let Ok(mut c) = cancels.lock() { c.remove(&model); }
                });
                "ollama-pull"
            }
            ("POST", "/api/settings/test-ai") | ("POST", "/api/settings/test-vlm") | ("POST", "/api/settings/test-embed") => {
                let which = &path["/api/settings/test-".len()..];
                let (slot, label) = match which { "ai" => ("ai", "AI"), "vlm" => ("vlm", "Vision OCR"), _ => ("embed", "Embeddings") };
                let provider = model_queue::provider_from_slot(&cfg[slot], label).map_err(|e| e.to_string());
                let which = which.to_string();
                defer(req, move || {
                    let p = match provider { Ok(p) => p, Err(e) => return (422, json!({"ok": false, "error": e})) };
                    match which.as_str() {
                        "ai" => match model_queue::generate("ai", &p, "Reply with the single word: ready", Some("ping"), None) {
                            Ok(t) => (200, json!({"ok": true, "model": p.model, "reply": t.chars().take(80).collect::<String>()})),
                            Err(e) => (422, json!({"ok": false, "error": e.msg })),
                        },
                        "vlm" => {
                            use base64::Engine as _;
                            let img = base64::engine::general_purpose::STANDARD.decode(TINY_PNG).unwrap_or_default();
                            match model_queue::generate("vlm", &p, "Describe this image in one short sentence.", None, Some(&img)) {
                                Ok(_) => (200, json!({"ok": true, "model": p.model})),
                                Err(e) => (422, json!({"ok": false, "error": e.msg })),
                            }
                        }
                        _ => match model_queue::embed(&p, "test \u{0627}\u{062e}\u{062a}\u{0628}\u{0627}\u{0631}") {
                            Ok(v) => (200, json!({"ok": true, "dimensions": v.len(), "model": p.model})),
                            Err(e) => (422, json!({"ok": false, "error": e.msg })),
                        },
                    }
                });
                "settings-test"
            }
            ("POST", p) if p.starts_with("/api/batch/") => {
                let Some(mut req) = mutating(req, ctx.allow_write) else { return "write-disabled" };
                let b = read_body(&mut req);
                let kind = p["/api/batch/".len()..].to_string();
                if let Some(running) = self.batches.iter().find(|x| x.kind == kind) { respond(req, 202, json!({"jobId": running.id, "alreadyRunning": true})); return "batch"; }
                let limit = b["limit"].as_u64().filter(|n| *n > 0).unwrap_or(if kind == "embed" { 5000 } else { 25 }).min(5000) as usize;
                match self.enqueue_batch(&kind, limit, ctx.lib) {
                    Ok(Some(batch)) => { let id = batch.id.clone(); self.hub.broadcast("job", &json!({"id": id, "type": batch.kind, "label": batch.label, "status": "running", "done": 0, "total": batch.jobs.len(), "error": null, "result": null})); self.batches.push(batch); respond(req, 202, json!({"jobId": id, "started": true})); }
                    Ok(None) => respond(req, 202, json!({"jobId": null, "started": false, "nothingToDo": true})),
                    Err(e) => respond(req, 422, json!({"error": e.to_string()})),
                }
                "batch"
            }
            ("POST", p) if p.starts_with("/api/docs/") => {
                let Some(req) = mutating(req, ctx.allow_write) else { return "write-disabled" };
                let rest = &p["/api/docs/".len()..];
                let (id, action) = rest.split_once('/').unwrap_or((rest, ""));
                let kind = match action { "ocr" => "ocr", "summarize" => "summary", _ => "enrich" };
                let id = id.to_string();
                let Some((doc, _)) = ro(&self.dir).ok().and_then(|c| doc_row(&c, &id)) else { respond(req, 404, json!({"error": "Document not found"})); return "doc-ai" };
                let text = ro(&self.dir).ok().and_then(|c| doc_text(&c, &id));
                if kind == "ocr" {
                    let ext = Path::new(doc["path"].as_str().unwrap_or("")).extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
                    if !["png", "jpg", "jpeg", "webp", "pdf"].contains(&ext.as_str()) { respond(req, 422, json!({"ok": false, "error": "Native OCR reads images and scanned PDFs. This file type is read directly or is not supported yet."})); return "doc-ai"; }
                } else if text.as_deref().map(str::trim).unwrap_or("").is_empty() && doc["summary"].as_str().unwrap_or("").is_empty() {
                    respond(req, 422, json!({"ok": false, "error": "This file has no extracted text yet. Run OCR or extraction first."})); return "doc-ai";
                }
                let body_text = text.unwrap_or_else(|| doc["summary"].as_str().unwrap_or("").to_string());
                let job = model_apply::enqueue_for_document(&self.q, ctx.lib, &id, kind, if kind == "ocr" { None } else { Some(&body_text) }, true);
                let job = match job { Ok(j) => j, Err(e) => { respond(req, 422, json!({"ok": false, "error": e.to_string()})); return "doc-ai" } };
                let dir = self.dir.clone();
                defer(req, move || match wait_job(&dir, job, 900, true) {
                    Ok(j) => {
                        let doc = ro(&dir).ok().and_then(|c| doc_row(&c, &id)).map(|(d, _)| d).unwrap_or(Value::Null);
                        let chars = j["result"]["text"].as_str().map(|t| t.chars().count()).unwrap_or(0);
                        (200, json!({"ok": true, "doc": doc, "engine": "native-model", "chars": chars, "model": j["result"]["model"]}))
                    }
                    Err(e) => (422, json!({"ok": false, "error": e})),
                });
                "doc-ai"
            }
            ("POST", "/api/ask") | ("POST", "/api/v1/ask") => {
                let b = read_body(&mut req);
                let q = b["question"].as_str().unwrap_or("").trim().to_string();
                let max = b["maxChunks"].as_u64().unwrap_or(8).clamp(1, 20) as usize;
                if q.is_empty() { respond(req, 422, json!({"error": "Type a question first"})); return "ask"; }
                if model_queue::provider_from_slot(&cfg["ai"], "Asking questions needs an AI model. Turn it on in Settings. (AI)").is_err() { respond(req, 422, json!({"error": "Asking questions needs an AI model. Turn it on in Settings."})); return "ask"; }
                let hits = ctx.lib.text_search(&q, 8).ok().map(|v| v["hits"].as_array().cloned().unwrap_or_default()).unwrap_or_default();
                let embed_on = model_queue::provider_from_slot(&cfg["embed"], "Embeddings").is_ok();
                let (dir, qq) = (self.dir.clone(), Queue::attach(&self.dir).map_err(|e| e.to_string()));
                defer(req, move || match qq { Ok(queue) => ask(&dir, &queue, &q, max, hits, embed_on), Err(e) => (422, json!({"error": e})) });
                "ask"
            }
            ("GET", "/api/v1/docs") => {
                let limit = param("limit").and_then(|v| v.parse().ok()).unwrap_or(200usize).clamp(1, 200);
                let offset = param("offset").and_then(|v| v.parse().ok()).unwrap_or(0usize);
                match ctx.lib.search(&param("q").unwrap_or_default(), offset, limit) {
                    Ok(r) => respond(req, 200, json!({"total": r["total"], "offset": offset, "limit": limit, "docs": r["documents"].as_array().map(|a| a.iter().map(|d| d["document"].clone()).collect::<Vec<_>>()).unwrap_or_default()})),
                    Err(_) => respond(req, 500, json!({"error": "library unavailable"})),
                }
                "v1-docs"
            }
            _ => { respond(req, 404, json!({"error": "route unavailable"})); "unknown-route" }
        }
    }

    /// Queue one job per eligible document. Eligible means the work is not already done for the document's current content.
    fn enqueue_batch(&mut self, kind: &str, limit: usize, lib: &Storage) -> R<Option<Batch>> {
        let c = ro(&self.dir)?;
        let mut stmt = c.prepare("SELECT d.id,d.json,e.json FROM live_documents d LEFT JOIN extracted e ON e.key=d.path_key ORDER BY d.id")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?)))?.collect::<Result<Vec<_>, _>>()?;
        // A document is embedded when it has chunk vectors for its current content hash.
        let embedded: HashMap<String, String> = c.prepare("SELECT DISTINCT id,sha256 FROM embedding_chunks").ok().map(|mut s| s.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).map(|r| r.flatten().collect()).unwrap_or_default()).unwrap_or_default();
        let (model_kind, label) = match kind { "ocr" => ("ocr", "Running OCR"), "summary" => ("summary", "Writing AI summaries"), "embed" => ("embedding", "Building the semantic index"), _ => ("enrich", "Filling metadata with AI") };
        let mut jobs = Vec::new();
        for (id, raw, ext_json) in rows {
            if jobs.len() >= limit { break; }
            let Ok(doc) = serde_json::from_str::<Value>(&raw) else { continue };
            if doc["missing"] == true || doc["trashed"] == true { continue; }
            let Some(sha) = doc["sha256"].as_str() else { continue };
            let text = ext_json.as_deref().and_then(|j| serde_json::from_str::<Value>(j).ok()).and_then(|v| v["text"].as_str().map(|s| s.to_string())).unwrap_or_default();
            let ext = Path::new(doc["path"].as_str().unwrap_or("")).extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
            let job = match kind {
                "ocr" => { if !["png", "jpg", "jpeg", "webp", "pdf"].contains(&ext.as_str()) || !(text.trim().is_empty()) || doc["ocr"]["status"] == "done" { continue; } model_apply::enqueue_for_document(&self.q, lib, &id, "ocr", None, false) }
                "summary" => { if text.trim().is_empty() || !doc["summary"].as_str().unwrap_or("").is_empty() { continue; } model_apply::enqueue_for_document(&self.q, lib, &id, "summary", Some(&text), false) }
                "embed" => { if text.trim().is_empty() || embedded.get(&id).map(|s| s == sha).unwrap_or(false) { continue; } model_apply::enqueue_for_document(&self.q, lib, &id, "embedding", Some(&text), false) }
                _ => { if text.trim().is_empty() || doc["docType"].as_str().map(|s| !s.is_empty()).unwrap_or(false) { continue; } model_apply::enqueue_for_document(&self.q, lib, &id, "enrich", Some(&text), false) }
            };
            if let Ok(j) = job { jobs.push(j); }
        }
        if jobs.is_empty() { return Ok(None); }
        Ok(Some(Batch { id: format!("job_{:x}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)), kind: kind.to_string(), label: label.to_string(), jobs, last: (0, false) }))
    }
}
fn model_queue_now() -> String { model_queue::request_now() }

/// Every chunk vector that belongs to the document's current content, read-only. The filter is the one
/// `Storage::chunk_search` applies (current hash, not missing, not trashed); a test checks the two agree.
pub(crate) fn chunk_vectors(c: &Connection) -> Vec<(String, u64, u64, u64, Vec<f64>)> {
    let Ok(mut stmt) = c.prepare("SELECT c.id,c.n,c.start_char,c.end_char,c.vector FROM embedding_chunks c JOIN live_documents d ON d.id=c.id WHERE json_extract(d.json,'$.sha256')=c.sha256 AND COALESCE(json_extract(d.json,'$.missing'),0)!=1 AND COALESCE(json_extract(d.json,'$.trashed'),0)!=1") else { return vec![] };
    let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u64>(1)?, r.get::<_, u64>(2)?, r.get::<_, u64>(3)?, r.get::<_, String>(4)?))) else { return vec![] };
    rows.flatten().filter_map(|(id, n, s, e, v)| serde_json::from_str::<Vec<f64>>(&v).ok().map(|v| (id, n, s, e, v))).collect()
}

/// Nearest chunks by cosine similarity, best first; vectors of another length are ignored.
pub(crate) fn nearest_chunks(rows: &[(String, u64, u64, u64, Vec<f64>)], query: &[f64], limit: usize) -> Vec<(String, u64, u64, u64, f64)> {
    let mut scored: Vec<(String, u64, u64, u64, f64)> = rows.iter().filter(|r| r.4.len() == query.len()).map(|r| (r.0.clone(), r.1, r.2, r.3, cosine(query, &r.4))).collect();
    scored.sort_by(|a, b| b.4.partial_cmp(&a.4).unwrap_or(std::cmp::Ordering::Equal));
    scored.truncate(limit.clamp(1, 100));
    scored
}

/// Ask: semantic candidates (question embedding vs stored document vectors) plus keyword hits, then one answer job.
fn ask(dir: &Path, queue: &Queue, question: &str, max: usize, hits: Vec<Value>, embed_on: bool) -> (u16, Value) {
    let c = match ro(dir) { Ok(c) => c, Err(e) => return (422, json!({"error": e.to_string()})) };
    let mut picked: Vec<(String, String)> = Vec::new(); // (doc id, excerpt)
    if embed_on {
        let chunk_rows = chunk_vectors(&c);
        let chunked: std::collections::HashSet<String> = chunk_rows.iter().map(|r| r.0.clone()).collect();
        // Whole-document vectors only for documents that have no chunks yet.
        let vectors: Vec<(String, Vec<f64>)> = c.prepare("SELECT id,json FROM embeddings").ok().map(|mut s| s.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).map(|r| r.flatten().filter_map(|(id, j)| serde_json::from_str::<Value>(&j).ok().and_then(|v| v["vector"].as_array().map(|a| (id, a.iter().filter_map(|x| x.as_f64()).collect::<Vec<f64>>())))).filter(|(id, _)| !chunked.contains(id)).collect()).unwrap_or_default()).unwrap_or_default();
        if !vectors.is_empty() || !chunk_rows.is_empty() {
            if let Ok(job) = queue.enqueue("embedding", None, None, &json!({"text": question}), 100) {
                if let Ok(j) = wait_job(dir, job, 180, false) {
                    let qv: Vec<f64> = j["result"]["vector"].as_array().map(|a| a.iter().filter_map(|x| x.as_f64()).collect()).unwrap_or_default();
                    // Best chunks first: their own text, at most two per document.
                    let mut per_doc: Vec<(String, Vec<(u64, u64)>)> = Vec::new();
                    for (id, _n, start, end, score) in nearest_chunks(&chunk_rows, &qv, max * 3) {
                        if score <= 0.2 { continue; }
                        match per_doc.iter_mut().find(|d| d.0 == id) {
                            Some(d) => { if d.1.len() < 2 { d.1.push((start, end)); } }
                            None => { if per_doc.len() < max { per_doc.push((id, vec![(start, end)])); } }
                        }
                    }
                    for (id, mut spans) in per_doc {
                        spans.sort();
                        let text: Vec<char> = doc_text(&c, &id).unwrap_or_default().chars().collect();
                        let parts: Vec<String> = spans.iter().filter(|(s, e)| (*s as usize) < text.len() && s < e).map(|(s, e)| text[*s as usize..(*e as usize).min(text.len())].iter().collect::<String>().trim().to_string()).filter(|t| !t.is_empty()).collect();
                        if !parts.is_empty() { picked.push((id, parts.join("\n...\n"))); }
                    }
                    let mut scored: Vec<(f64, &String)> = vectors.iter().map(|(id, v)| (cosine(&qv, v), id)).collect();
                    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
                    for (_, id) in scored.into_iter().take(max).filter(|(s, _)| *s > 0.2) {
                        if picked.len() >= max { break; }
                        let text = doc_text(&c, id).unwrap_or_default();
                        let best = best_chunks(&text, question, 2).join("\n...\n");
                        if !best.is_empty() { picked.push((id.clone(), best)); }
                    }
                }
            }
        }
    }
    for h in hits {
        if picked.len() >= max { break; }
        let key = h["key"].as_str().unwrap_or("");
        let Ok(id) = c.query_row("SELECT id FROM live_documents WHERE path_key=?1", [key], |r| r.get::<_, String>(0)) else { continue };
        if picked.iter().any(|(p, _)| *p == id) { continue; }
        // The best-matching chunks of the whole document beat the short search snippet; keep the snippet when there is no text.
        let best = doc_text(&c, &id).map(|t| best_chunks(&t, question, 2).join("\n...\n")).unwrap_or_default();
        let snippet = if best.is_empty() { h["snippet"].as_str().unwrap_or("").replace(['[', ']'], "") } else { best };
        if !snippet.is_empty() { picked.push((id, snippet)); }
    }
    picked.retain(|(id, _)| doc_row(&c, id).map(|(d, _)| d["trashed"] != true && d["missing"] != true).unwrap_or(false));
    if picked.is_empty() { return (200, json!({"answer": "I could not find anything about that in your indexed documents.", "sources": []})); }
    let (mut sources, mut context) = (Vec::new(), String::new());
    for (i, (id, text)) in picked.iter().enumerate() {
        let doc = doc_row(&c, id).map(|(d, _)| d).unwrap_or(Value::Null);
        sources.push(json!({"n": i + 1, "id": id, "name": doc["name"], "relPath": doc["relPath"], "quote": text.chars().take(280).collect::<String>()}));
        context.push_str(&format!("[{}] {}\n{}\n\n", i + 1, doc["name"].as_str().unwrap_or(""), text));
    }
    let job = match queue.enqueue("ask", None, None, &json!({"question": question, "context": context}), 100) { Ok(j) => j, Err(e) => return (422, json!({"error": e.to_string()})) };
    match wait_job(dir, job, 300, false) {
        Ok(j) => (200, json!({"answer": j["result"]["answer"], "sources": sources})),
        Err(e) => (422, json!({"error": e})),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_names_are_checked_before_they_reach_a_command_line() {
        assert!(check_model_name("qwen2.5:3b").is_ok());
        assert!(check_model_name("library/model_1:latest").is_ok());
        assert!(check_model_name("").is_err());
        for bad in ["bad name", "a;rm", "../etc", "a&b", "a|b", "a$b"] {
            assert!(check_model_name(bad).is_err(), "{bad}");
        }
        assert!(check_model_name(&"a".repeat(201)).is_err());
    }

    #[test]
    fn cosine_ranks_parallel_vectors_and_ignores_mismatched_or_empty_ones() {
        assert!((cosine(&[1.0, 0.0], &[2.0, 0.0]) - 1.0).abs() < 1e-9);
        assert!(cosine(&[1.0, 0.0], &[0.0, 1.0]).abs() < 1e-9);
        assert_eq!(cosine(&[1.0, 0.0], &[1.0]), 0.0);
        assert_eq!(cosine(&[], &[]), 0.0);
        assert_eq!(cosine(&[0.0, 0.0], &[1.0, 1.0]), 0.0);
    }

    #[test]
    fn a_labelled_json_object_is_read_out_of_a_chatty_reply() {
        let v = model_queue::parse_json_loose("Sure, here it is:\n{\"docType\": \"Invoice\", \"amount\": 12.5}\nthanks").unwrap();
        assert_eq!(v["docType"], "Invoice");
        assert_eq!(v["amount"], 12.5);
        assert!(model_queue::parse_json_loose("no object here").is_none());
    }

    #[test]
    fn long_text_is_split_into_overlapping_chunks_and_ask_picks_the_matching_ones() {
        let filler = "lorem ipsum dolor sit amet ".repeat(120);
        let text = format!("{filler}فاتورة الكهرباء لشهر مارس المبلغ 1200 جنيه. {filler}warranty expires in June. {filler}");
        let chunks = chunk_text(&text, 1200, 200);
        assert!(chunks.len() >= 5, "{}", chunks.len());
        assert!(chunks.iter().all(|c| c.chars().count() <= 1200));
        // consecutive chunks overlap
        assert!(chunks.windows(2).all(|w| { let head: String = w[1].chars().take(20).collect(); w[0].contains(&head) }), "each chunk starts inside the end of the previous one");
        let arabic = best_chunks(&text, "كم مبلغ فاتورة الكهرباء", 1);
        assert_eq!(arabic.len(), 1);
        assert!(arabic[0].contains("1200 جنيه"), "{}", arabic[0]);
        let english = best_chunks(&text, "when does the warranty expire", 1);
        assert!(english[0].contains("warranty expires in June"));
        assert!(chunk_text("   ", 1200, 200).is_empty());
        assert_eq!(chunk_text("short", 1200, 200), vec!["short".to_string()]);
    }

    #[test]
    fn chunk_spans_cover_the_text_and_match_the_stored_offsets() {
        let text = "كلمة ".repeat(900);
        let spans = model_queue::chunk_spans(&text, 1200, 200);
        assert!(spans.len() >= 4);
        let n = text.chars().count();
        assert_eq!(spans[0].0, 0);
        assert_eq!(spans.last().unwrap().1, n, "the last chunk ends at the end of the text");
        assert!(spans.windows(2).all(|w| w[1].0 < w[0].1 && w[1].0 > w[0].0), "chunks overlap and move forward");
        assert!(spans.iter().all(|(a, b)| b - a <= 1200));
        assert!(model_queue::chunk_spans("  \n ", 1200, 200).is_empty());
    }

    #[test]
    fn ask_reads_the_same_current_chunks_that_storage_searches() {
        let stamp = format!("{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos());
        let dir = std::env::temp_dir().join(format!("pg-chunks-lib-{stamp}"));
        let root = std::env::temp_dir().join(format!("pg-chunks-lib-{stamp}-docs"));
        let legacy = std::env::temp_dir().join(format!("pg-chunks-lib-{stamp}-legacy"));
        for d in [&dir, &root, &legacy] { std::fs::create_dir_all(d).unwrap(); }
        std::fs::write(legacy.join("db.json"), r#"{"version":1,"documents":[]}"#).unwrap();
        std::fs::write(root.join("a.txt"), "first document about electricity bills").unwrap();
        std::fs::write(root.join("b.txt"), "second document about warranty terms").unwrap();
        let mut lib = Storage::open(&dir, true).unwrap();
        lib.import(&legacy).unwrap();
        lib.add_root(&root, None).unwrap();
        lib.scan_roots().unwrap();
        lib.extract(&root.join("a.txt")).unwrap();
        lib.extract(&root.join("b.txt")).unwrap();
        let docs = lib.search("", 0, 10).unwrap();
        let ids: Vec<(String, String)> = docs["documents"].as_array().unwrap().iter().map(|d| (d["document"]["id"].as_str().unwrap().to_string(), d["document"]["sha256"].as_str().unwrap().to_string())).collect();
        assert_eq!(ids.len(), 2);
        lib.apply_chunk_embeddings(&ids[0].0, &ids[0].1, "m", &[json!({"n": 0, "start": 0, "end": 5, "vector": [1.0, 0.0]}), json!({"n": 1, "start": 5, "end": 9, "vector": [0.6, 0.8]})]).unwrap();
        lib.apply_chunk_embeddings(&ids[1].0, &ids[1].1, "m", &[json!({"n": 0, "start": 0, "end": 9, "vector": [0.0, 1.0]})]).unwrap();
        let q = [0.1, 1.0];
        let theirs = lib.chunk_search(&q, 10).unwrap();
        let c = ro(&dir).unwrap();
        let mine = nearest_chunks(&chunk_vectors(&c), &q, 10);
        assert_eq!(theirs.len(), mine.len());
        for (t, m) in theirs.iter().zip(&mine) {
            assert_eq!((t["id"].as_str().unwrap(), t["n"].as_u64().unwrap(), t["start"].as_u64().unwrap(), t["end"].as_u64().unwrap()), (m.0.as_str(), m.1, m.2, m.3));
            assert!((t["score"].as_f64().unwrap() - m.4).abs() < 1e-9);
        }
        // A trashed file stops answering in both.
        std::fs::remove_file(root.join("b.txt")).unwrap();
        lib.scan_roots().unwrap();
        assert_eq!(lib.chunk_search(&q, 10).unwrap().len(), nearest_chunks(&chunk_vectors(&c), &q, 10).len());
        assert_eq!(nearest_chunks(&chunk_vectors(&c), &q, 10).iter().filter(|m| m.0 == ids[1].0).count(), 0);
        drop(c); drop(lib);
        for d in [&dir, &root, &legacy] { let _ = std::fs::remove_dir_all(d); }
    }
}
