//! Durable one-at-a-time model queue: OCR, summaries and embeddings share one worker so a small
//! GPU or a free-tier API is never hit concurrently. Jobs live in `<data-dir>/model-queue.db`
//! (own SQLite file, own exclusive lock) and survive crashes: jobs left `running` return to `queued`.
//! Providers: Ollama, OpenAI-compatible, Gemini. API keys come only from an env var or key file
//! named in the provider config and are sent as headers; they are never stored, logged or returned.
use base64::Engine as _;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::{fs::{self, File}, io::Read, path::{Path, PathBuf}, time::{Duration, SystemTime, UNIX_EPOCH}};

type R<T> = Result<T, Box<dyn std::error::Error>>;
fn err(s: &str) -> Box<dyn std::error::Error> { std::io::Error::other(s.to_string()).into() }
fn now_ms() -> i64 { SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0) }

const MAX_IMAGE: u64 = 20 * 1024 * 1024;
const MAX_TEXT_IN: usize = 400_000;
const MAX_RESPONSE: u64 = 16 * 1024 * 1024;
const OCR_PROMPT: &str = "Transcribe all text in this image exactly as written. Preserve Arabic and English, reading order, line breaks and tables as plain text. Output only the transcription, no commentary.";
const ASK_PROMPT: &str = "You answer questions using only the document excerpts provided. Excerpts may be Arabic, English or mixed. Answer in the language of the question. Every statement must come from the excerpts and end with its source number in brackets, like [1]. If the excerpts do not contain the answer, say so.";
const ENRICH_PROMPT: &str = "Read the document and reply with one JSON object only, no prose. Keys (omit any you are not sure of): correspondent (string), docType (string), docDate (YYYY-MM-DD), expiryDate (YYYY-MM-DD), amount (number), tags (array of up to 5 short strings). Use only information in the document.";
const SUMMARY_PROMPT: &str = "Summarize the document below in 3 to 6 sentences, in the language the document is mostly written in. Use only information in the document. Output only the summary.";

// ---------------- one model call at a time, and a live request log ----------------
/// Every provider call (queue worker or a direct Settings test) holds this gate, so a small GPU or
/// a free-tier API never sees two requests at once.
pub static GATE: std::sync::Mutex<()> = std::sync::Mutex::new(());
static REQLOG: std::sync::Mutex<Vec<Value>> = std::sync::Mutex::new(Vec::new());
static REQSEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn clean_url(url: &str) -> String {
    let no_q = url.split(['?', '#']).next().unwrap_or("");
    no_q.chars().take(160).collect()
}
fn iso_now() -> String {
    let ms = now_ms();
    let (secs, milli) = (ms / 1000, ms % 1000);
    let days = secs.div_euclid(86400); let rem = secs.rem_euclid(86400);
    // civil-from-days
    let z = days + 719468; let era = z.div_euclid(146097); let doe = z.rem_euclid(146097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365; let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1; let m = if mp < 10 { mp + 3 } else { mp - 9 };
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z", if m <= 2 { y + 1 } else { y }, m, d, rem / 3600, rem % 3600 / 60, rem % 60, milli)
}
/// Live request entries in the shape Settings shows: no prompts, no keys, no document text.
pub fn request_list(after: u64) -> Vec<Value> {
    let log = REQLOG.lock().map(|l| l.clone()).unwrap_or_default();
    let v: Vec<Value> = log.into_iter().filter(|e| e["id"].as_u64().unwrap_or(0) > after).collect();
    let n = v.len(); v.into_iter().skip(n.saturating_sub(100)).collect()
}
fn log_start(kind: &str, model: &str, url: &str) -> u64 {
    let id = REQSEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    if let Ok(mut l) = REQLOG.lock() {
        l.push(json!({"id": id, "kind": kind, "model": model, "url": clean_url(url), "startedAt": iso_now(), "status": "running", "http": null, "ms": null, "error": null}));
        while l.len() > 200 { l.remove(0); }
    }
    id
}
fn log_end(id: u64, ok: bool, http: Option<u16>, ms: u128, error: Option<&str>) {
    if let Ok(mut l) = REQLOG.lock() {
        if let Some(e) = l.iter_mut().find(|e| e["id"] == id) {
            e["status"] = json!(if ok { "ok" } else { "error" }); e["http"] = json!(http); e["ms"] = json!(ms as u64);
            e["error"] = json!(error.map(|x| x.chars().take(200).collect::<String>()));
        }
    }
}
pub fn request_now() -> String { iso_now() }
/// Records a request that is not a provider call, such as releasing an Ollama model from memory.
pub fn log_event(kind: &str, model: &str, url: &str, ok: bool, ms: u128, error: Option<&str>) { let id = log_start(kind, model, url); log_end(id, ok, None, ms, error); }

// ---------------- provider config ----------------
#[derive(Clone, Debug)]
pub struct Provider { pub id: String, pub kind: String, pub base_url: String, pub model: String, pub key: Option<String>, pub timeout: u64 }

fn is_loopback(url: &str) -> bool {
    let rest = url.split("://").nth(1).unwrap_or("");
    let host = rest.split('/').next().unwrap_or("");
    let host = host.rsplit_once(':').map(|(h, _)| h).unwrap_or(host).trim_start_matches('[').trim_end_matches(']');
    host == "localhost" || host == "127.0.0.1" || host == "::1"
}

/// Config shape: {"ocr":"id","summary":"id","embedding":"id","providers":[{"id","kind":"ollama|openai|gemini","baseUrl","model","apiKeyEnv"?,"apiKeyFile"?,"timeoutSecs"?}]}
pub fn load_provider(config: &Value, job_kind: &str) -> R<Provider> {
    let want = config[job_kind].as_str().ok_or_else(|| err(&format!("no provider selected for {job_kind}")))?;
    let p = config["providers"].as_array().and_then(|a| a.iter().find(|p| p["id"] == want)).ok_or_else(|| err("selected provider is not defined"))?;
    let kind = p["kind"].as_str().unwrap_or("");
    if !["ollama", "openai", "gemini"].contains(&kind) { return Err(err("provider kind must be ollama, openai or gemini")); }
    let default_base = match kind { "ollama" => "http://127.0.0.1:11434", "openai" => "https://api.openai.com/v1", _ => "https://generativelanguage.googleapis.com/v1beta" };
    let base = p["baseUrl"].as_str().unwrap_or(default_base).trim_end_matches('/').to_string();
    if !(base.starts_with("https://") || (base.starts_with("http://") && is_loopback(&base))) { return Err(err("provider URL must be https, or http on this computer only")); }
    let model = p["model"].as_str().filter(|m| !m.is_empty()).ok_or_else(|| err("provider model missing"))?.to_string();
    // Keys may only come from a dedicated key variable or a small single-line file, so a config can never be
    // pointed at arbitrary environment values or arbitrary local files and sent to a remote host.
    let key = if let Some(env) = p["apiKeyEnv"].as_str() {
        let ok_name = env.len() <= 64 && env.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_') && (env.starts_with("PAPERGRID_") || env.ends_with("_API_KEY") || env.ends_with("_KEY") && env != "SSH_AUTH_KEY");
        if !ok_name { return Err(err("apiKeyEnv must be PAPERGRID_* or end in _API_KEY or _KEY")); }
        std::env::var(env).ok().filter(|k| !k.trim().is_empty())
    } else if let Some(f) = p["apiKeyFile"].as_str() {
        let md = fs::symlink_metadata(f).map_err(|_| err("API key file not readable"))?;
        if !md.is_file() || md.len() > 4096 { return Err(err("API key file must be a regular file under 4 KB")); }
        let raw = fs::read_to_string(f).map_err(|_| err("API key file not readable"))?;
        let t = raw.trim().to_string();
        if t.is_empty() || t.contains(char::is_whitespace) { return Err(err("API key file must hold a single-token key")); }
        Some(t)
    } else { None };
    if kind != "ollama" && key.is_none() { return Err(err("API key not available (set the key environment variable or key file)")); }
    Ok(Provider { id: want.to_string(), kind: kind.to_string(), base_url: base, model, key, timeout: p["timeoutSecs"].as_u64().unwrap_or(180).clamp(5, 900) })
}

/// Builds a provider from a Settings slot ({enabled,baseUrl,apiKey,model}). Every slot speaks the
/// OpenAI-compatible API. The key lives only in memory; remote hosts must use https.
pub fn provider_from_slot(slot: &Value, label: &str) -> R<Provider> {
    if slot["enabled"] != true { return Err(err(&format!("{label} is not turned on in Settings"))); }
    let base = slot["baseUrl"].as_str().unwrap_or("").trim().trim_end_matches('/').trim_end_matches("/chat/completions").trim_end_matches("/embeddings").to_string();
    if !(base.starts_with("https://") || (base.starts_with("http://") && is_loopback(&base))) { return Err(err("model URL must be https, or http on this computer only")); }
    let model = slot["model"].as_str().map(str::trim).filter(|m| !m.is_empty()).ok_or_else(|| err(&format!("{label} has no model name")))?.to_string();
    let key = slot["apiKey"].as_str().map(str::trim).filter(|k| !k.is_empty()).map(|k| k.to_string());
    Ok(Provider { id: label.to_string(), kind: "openai".into(), base_url: base, model, key, timeout: 240 })
}

// ---------------- provider requests (pure builders and parsers) ----------------
fn sniff_mime(b: &[u8]) -> &'static str {
    if b.starts_with(&[0x89, b'P', b'N', b'G']) { "image/png" } else if b.starts_with(&[0xff, 0xd8]) { "image/jpeg" }
    else if b.len() > 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" { "image/webp" } else { "" }
}

/// Returns (url, headers, body) for a text or image generation request.
pub fn build_generate(p: &Provider, prompt: &str, text: Option<&str>, image: Option<&[u8]>) -> R<(String, Vec<(String, String)>, Value)> {
    let b64 = |d: &[u8]| base64::engine::general_purpose::STANDARD.encode(d);
    let mime = image.map(sniff_mime);
    if let Some("") = mime { return Err(err("unsupported image type (need PNG, JPEG or WebP)")); }
    let user_text = match text { Some(t) => format!("{prompt}\n\n{t}"), None => prompt.to_string() };
    match p.kind.as_str() {
        "ollama" => {
            let mut m = json!({"role": "user", "content": user_text});
            if let Some(i) = image { m["images"] = json!([b64(i)]); }
            Ok((format!("{}/api/chat", p.base_url), vec![], json!({"model": p.model, "stream": false, "messages": [m], "options": {"temperature": 0}})))
        }
        "openai" => {
            let content = match image {
                Some(i) => json!([{"type": "text", "text": user_text}, {"type": "image_url", "image_url": {"url": format!("data:{};base64,{}", mime.unwrap(), b64(i))}}]),
                None => json!(user_text),
            };
            Ok((format!("{}/chat/completions", p.base_url), auth_headers(p),
                json!({"model": p.model, "temperature": 0, "messages": [{"role": "user", "content": content}]})))
        }
        _ => {
            let mut parts = vec![json!({"text": user_text})];
            if let Some(i) = image { parts.push(json!({"inline_data": {"mime_type": mime.unwrap(), "data": b64(i)}})); }
            Ok((format!("{}/models/{}:generateContent", p.base_url, p.model), vec![("x-goog-api-key".into(), p.key.clone().unwrap_or_default())],
                json!({"contents": [{"role": "user", "parts": parts}], "generationConfig": {"temperature": 0}})))
        }
    }
}

pub fn parse_generate(kind: &str, v: &Value) -> R<String> {
    let t = match kind {
        "ollama" => v["message"]["content"].as_str(),
        "openai" => v["choices"][0]["message"]["content"].as_str(),
        _ => v["candidates"][0]["content"]["parts"][0]["text"].as_str(),
    };
    t.map(|s| s.trim().to_string()).ok_or_else(|| err("provider returned no text"))
}

fn auth_headers(p: &Provider) -> Vec<(String, String)> {
    match &p.key { Some(k) => vec![("Authorization".into(), format!("Bearer {k}"))], None => vec![] }
}

pub fn build_embed(p: &Provider, text: &str) -> (String, Vec<(String, String)>, Value) {
    match p.kind.as_str() {
        "ollama" => (format!("{}/api/embed", p.base_url), vec![], json!({"model": p.model, "input": text})),
        "openai" => (format!("{}/embeddings", p.base_url), auth_headers(p), json!({"model": p.model, "input": text})),
        _ => (format!("{}/models/{}:embedContent", p.base_url, p.model), vec![("x-goog-api-key".into(), p.key.clone().unwrap_or_default())],
            json!({"model": format!("models/{}", p.model), "content": {"parts": [{"text": text}]}})),
    }
}

pub fn parse_embed(kind: &str, v: &Value) -> R<Vec<f64>> {
    let arr = match kind {
        "ollama" => v["embeddings"][0].as_array(),
        "openai" => v["data"][0]["embedding"].as_array(),
        _ => v["embedding"]["values"].as_array(),
    }.ok_or_else(|| err("provider returned no embedding"))?;
    let out: Vec<f64> = arr.iter().filter_map(|x| x.as_f64()).collect();
    if out.is_empty() || out.len() != arr.len() { return Err(err("provider returned an invalid embedding")); }
    Ok(out)
}

/// Error kinds decide retry: transient (network, 429, 5xx) vs permanent (4xx, bad input).
#[derive(Debug)] pub struct CallError { pub msg: String, pub transient: bool }
impl std::fmt::Display for CallError { fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { write!(f, "{}", self.msg) } }
impl std::error::Error for CallError {}

fn post(p: &Provider, url: &str, headers: &[(String, String)], body: &Value) -> Result<Value, CallError> {
    let agent = ureq::AgentBuilder::new().timeout_connect(Duration::from_secs(15)).timeout(Duration::from_secs(p.timeout)).redirects(0).build();
    let mut req = agent.post(url).set("Content-Type", "application/json");
    for (k, v) in headers { req = req.set(k, v); }
    match req.send_string(&body.to_string()) {
        Ok(r) => {
            let mut s = String::new();
            r.into_reader().take(MAX_RESPONSE).read_to_string(&mut s).map_err(|_| CallError { msg: "could not read provider response".into(), transient: true })?;
            serde_json::from_str(&s).map_err(|_| CallError { msg: "provider returned invalid JSON".into(), transient: false })
        }
        Err(ureq::Error::Status(code, r)) => {
            let mut s = String::new();
            let _ = r.into_reader().take(2000).read_to_string(&mut s);
            let detail: String = serde_json::from_str::<Value>(&s).ok().and_then(|v| v["error"]["message"].as_str().or(v["error"].as_str()).map(|x| x.to_string())).unwrap_or_default().chars().take(200).collect();
            Err(CallError { msg: format!("provider HTTP {code} {detail}").trim().to_string(), transient: code == 429 || code >= 500 || code == 408 })
        }
        Err(_) => Err(CallError { msg: "provider unreachable or timed out".into(), transient: true }),
    }
}

fn tracked_post(ui: &str, p: &Provider, u: &str, h: &[(String, String)], b: &Value) -> Result<Value, CallError> {
    let _gate = GATE.lock().unwrap_or_else(|e| e.into_inner());
    let id = log_start(ui, &p.model, u);
    let t0 = std::time::Instant::now();
    let r = post(p, u, h, b);
    match &r { Ok(_) => log_end(id, true, Some(200), t0.elapsed().as_millis(), None), Err(e) => log_end(id, false, None, t0.elapsed().as_millis(), Some(&e.msg)) }
    r
}
/// `ui` is the task label Settings shows: ai (summary, ask, enrich), vlm (OCR) or embed.
pub fn generate(ui: &str, p: &Provider, prompt: &str, text: Option<&str>, image: Option<&[u8]>) -> Result<String, CallError> {
    let (u, h, b) = build_generate(p, prompt, text, image).map_err(|e| CallError { msg: e.to_string(), transient: false })?;
    let v = tracked_post(ui, p, &u, &h, &b)?;
    parse_generate(&p.kind, &v).map_err(|e| CallError { msg: e.to_string(), transient: false })
}
pub fn embed(p: &Provider, text: &str) -> Result<Vec<f64>, CallError> {
    let (u, h, b) = build_embed(p, text);
    let v = tracked_post("embed", p, &u, &h, &b)?;
    parse_embed(&p.kind, &v).map_err(|e| CallError { msg: e.to_string(), transient: false })
}

// ---------------- chunking ----------------
pub const CHUNK_SIZE: usize = 1200;
pub const CHUNK_OVERLAP: usize = 200;
/// A document longer than this many chunks (about 240,000 characters) is refused rather than embedded in part.
pub const MAX_CHUNKS: usize = 200;

/// Character ranges `(start, end)` of overlapping chunks, preferring to break at whitespace. Blank ranges are skipped.
pub fn chunk_spans(text: &str, size: usize, overlap: usize) -> Vec<(usize, usize)> {
    let chars: Vec<char> = text.chars().collect();
    let blank = |a: usize, b: usize| chars[a..b].iter().all(|c| c.is_whitespace());
    if chars.len() <= size { return if blank(0, chars.len()) { vec![] } else { vec![(0, chars.len())] }; }
    let mut out = Vec::new();
    let mut start = 0;
    while start < chars.len() {
        let mut end = (start + size).min(chars.len());
        if end < chars.len() {
            if let Some(back) = chars[start + size / 2..end].iter().rposition(|c| c.is_whitespace()) { end = start + size / 2 + back + 1; }
        }
        if !blank(start, end) { out.push((start, end)); }
        if end >= chars.len() { break; }
        start = end.saturating_sub(overlap).max(start + 1);
    }
    out
}

// ---------------- job execution ----------------
fn read_image(path: &str) -> R<Vec<u8>> {
    let md = fs::symlink_metadata(path)?;
    if !md.is_file() || md.file_type().is_symlink() { return Err(err("image is not a regular file")); }
    if md.len() > MAX_IMAGE { return Err(err("image larger than 20 MiB")); }
    let mut v = Vec::new();
    File::open(path)?.take(MAX_IMAGE + 1).read_to_end(&mut v)?;
    Ok(v)
}

/// Which settings task a job kind uses.
pub fn config_key(kind: &str) -> &'static str { match kind { "ocr" => "ocr", "embedding" => "embedding", _ => "summary" } }

pub type Resolver<'a> = &'a dyn Fn(&str) -> R<Provider>;

fn run_job(kind: &str, input: &Value, resolve: Resolver) -> Result<Value, CallError> {
    let perm = |e: Box<dyn std::error::Error>| CallError { msg: e.to_string(), transient: false };
    let p = resolve(kind).map_err(perm)?;
    match kind {
        "ocr" => {
            let path = input["path"].as_str().ok_or_else(|| perm(err("ocr job needs path")))?;
            let ext = Path::new(path).extension().and_then(|s| s.to_str()).unwrap_or("").to_lowercase();
            let images: Vec<Vec<u8>> = if ext == "pdf" {
                let b = fs::read(path).map_err(|e| perm(e.into()))?;
                if b.len() as u64 > crate::rich_extract::MAX_FILE { return Err(perm(err("PDF larger than 50 MiB"))); }
                let v = crate::rich_extract::pdf_page_images(&b, input["maxPages"].as_u64().unwrap_or(40).min(200) as usize).map_err(perm)?;
                if v.is_empty() { return Err(perm(err("no scanned page images found in this PDF (a PDF page with only vector text or drawings cannot be rendered to an image natively yet)"))); }
                v
            } else { vec![read_image(path).map_err(perm)?] };
            let mut pages = Vec::new();
            for img in &images { pages.push(generate("vlm", &p, OCR_PROMPT, None, Some(img))?); }
            Ok(json!({"text": pages.join("\n\n"), "pages": pages.len(), "model": p.model, "provider": p.id}))
        }
        "summary" => {
            let t = input["text"].as_str().ok_or_else(|| perm(err("summary job needs text")))?;
            let t: String = t.chars().take(MAX_TEXT_IN).collect();
            Ok(json!({"summary": generate("ai", &p, SUMMARY_PROMPT, Some(&t), None)?, "model": p.model, "provider": p.id}))
        }
        "embedding" => {
            let t = input["text"].as_str().ok_or_else(|| perm(err("embedding job needs text")))?;
            if input["chunks"] == true {
                // One vector per chunk, with character offsets into `text`, plus their mean as the whole-document vector.
                let chars: Vec<char> = t.chars().collect();
                let spans = chunk_spans(t, CHUNK_SIZE, CHUNK_OVERLAP);
                if spans.is_empty() { return Err(perm(err("document has no text to embed"))); }
                if spans.len() > MAX_CHUNKS { return Err(perm(err("document is too long to embed in chunks"))); }
                let mut chunks = Vec::new();
                let mut mean: Vec<f64> = Vec::new();
                for (n, (start, end)) in spans.iter().enumerate() {
                    let piece: String = chars[*start..*end].iter().collect();
                    let v = embed(&p, &piece)?;
                    if mean.is_empty() { mean = vec![0.0; v.len()]; }
                    if v.len() != mean.len() { return Err(perm(err("provider returned vectors of different lengths"))); }
                    for (m, x) in mean.iter_mut().zip(&v) { *m += x / spans.len() as f64; }
                    chunks.push(json!({"n": n, "start": start, "end": end, "vector": v}));
                }
                return Ok(json!({"dims": mean.len(), "vector": mean, "chunks": chunks, "model": p.model, "provider": p.id}));
            }
            let t: String = t.chars().take(16_000).collect();
            let v = embed(&p, &t)?;
            Ok(json!({"dims": v.len(), "vector": v, "model": p.model, "provider": p.id}))
        }
        "ask" => {
            let q = input["question"].as_str().ok_or_else(|| perm(err("ask job needs question")))?;
            let ctx: String = input["context"].as_str().unwrap_or("").chars().take(60_000).collect();
            let text = format!("Excerpts:\n{ctx}\nQuestion: {q}");
            Ok(json!({"answer": generate("ai", &p, ASK_PROMPT, Some(&text), None)?, "model": p.model, "provider": p.id}))
        }
        "enrich" => {
            let t = input["text"].as_str().ok_or_else(|| perm(err("enrich job needs text")))?;
            let t: String = t.chars().take(12_000).collect();
            let raw = generate("ai", &p, ENRICH_PROMPT, Some(&t), None)?;
            let meta = parse_json_loose(&raw).ok_or_else(|| CallError { msg: "the model did not return JSON metadata".into(), transient: false })?;
            Ok(json!({"meta": meta, "model": p.model, "provider": p.id}))
        }
        _ => Err(perm(err("unknown job kind"))),
    }
}

/// Models often wrap JSON in prose or code fences: take the first balanced object.
pub fn parse_json_loose(raw: &str) -> Option<Value> {
    let start = raw.find('{')?;
    let mut depth = 0; let mut in_str = false; let mut esc = false;
    for (i, c) in raw[start..].char_indices() {
        if in_str { if esc { esc = false } else if c == '\\' { esc = true } else if c == '"' { in_str = false } continue; }
        match c { '"' => in_str = true, '{' => depth += 1, '}' => { depth -= 1; if depth == 0 { return serde_json::from_str::<Value>(&raw[start..start + i + 1]).ok().filter(|v| v.is_object()); } } _ => {} }
    }
    None
}

// ---------------- durable queue ----------------
pub struct Queue { conn: Connection, _lock: Option<File> }

impl Queue {
    pub fn open(dir: &Path) -> R<Self> {
        use fs2::FileExt;
        fs::create_dir_all(dir)?;
        let lock = fs::OpenOptions::new().create(true).write(true).truncate(false).open(dir.join("model-queue.lock"))?;
        lock.try_lock_exclusive().map_err(|_| err("another process owns the model queue"))?;
        let conn = Connection::open(dir.join("model-queue.db"))?;
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS jobs(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, doc_key TEXT, dedupe TEXT UNIQUE,
              input TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 4,
              priority INTEGER NOT NULL DEFAULT 0, not_before INTEGER NOT NULL DEFAULT 0, result TEXT, error TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS jobs_pick ON jobs(status, priority DESC, id);")?;
        // Migration: results are applied to the library by the owner of storage, exactly once.
        for ddl in ["ALTER TABLE jobs ADD COLUMN applied INTEGER NOT NULL DEFAULT 0", "ALTER TABLE jobs ADD COLUMN apply_error TEXT"] { let _ = conn.execute(ddl, []); }
        // Crash recovery: anything left running goes back to the queue (the attempt already counted).
        conn.execute("UPDATE jobs SET status='queued', updated=?1 WHERE status='running'", params![now_ms()])?;
        Ok(Queue { conn, _lock: Some(lock) })
    }

    /// Creates the tables if the worker has not yet (the service may start first).
    pub fn ensure_schema(&self) -> R<()> {
        self.conn.execute_batch("CREATE TABLE IF NOT EXISTS jobs(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, doc_key TEXT, dedupe TEXT UNIQUE,
              input TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 4,
              priority INTEGER NOT NULL DEFAULT 0, not_before INTEGER NOT NULL DEFAULT 0, result TEXT, error TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL);")?;
        for ddl in ["ALTER TABLE jobs ADD COLUMN applied INTEGER NOT NULL DEFAULT 0", "ALTER TABLE jobs ADD COLUMN apply_error TEXT"] { let _ = self.conn.execute(ddl, []); }
        Ok(())
    }

    /// A second connection to the same queue, without the worker lock: for enqueueing, status and applying
    /// results from the process that already owns the worker. It never recovers `running` jobs.
    pub fn attach(dir: &Path) -> R<Self> {
        let conn = Connection::open(dir.join("model-queue.db"))?;
        conn.busy_timeout(Duration::from_secs(5))?;
        Ok(Queue { conn, _lock: None })
    }

    /// Adds a job. With a `dedupe` key, a repeat of an identical job returns the existing id.
    pub fn enqueue(&self, kind: &str, doc_key: Option<&str>, dedupe: Option<&str>, input: &Value, priority: i64) -> R<i64> {
        if !["ocr", "summary", "embedding", "ask", "enrich"].contains(&kind) { return Err(err("unknown job kind")); }
        let text = input.to_string();
        if text.len() > 2 * 1024 * 1024 { return Err(err("job input too large")); }
        if let Some(d) = dedupe {
            if let Some(id) = self.conn.query_row("SELECT id FROM jobs WHERE dedupe=?1", params![d], |r| r.get::<_, i64>(0)).optional()? { return Ok(id); }
        }
        let t = now_ms();
        self.conn.execute("INSERT INTO jobs(kind,doc_key,dedupe,input,status,priority,created,updated) VALUES(?1,?2,?3,?4,'queued',?5,?6,?6)", params![kind, doc_key, dedupe, text, priority, t])?;
        Ok(self.conn.last_insert_rowid())
    }

    pub fn status(&self) -> R<Value> {
        let mut out = json!({"queued": 0, "running": 0, "done": 0, "failed": 0});
        let mut st = self.conn.prepare("SELECT status, count(*) FROM jobs GROUP BY status")?;
        let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
        for r in rows { let (s, n) = r?; out[s] = json!(n); }
        Ok(out)
    }

    pub fn job(&self, id: i64) -> R<Option<Value>> {
        Ok(self.conn.query_row("SELECT id,kind,doc_key,status,attempts,result,error,created,updated,applied,apply_error FROM jobs WHERE id=?1", params![id], |r| {
            Ok(json!({"id": r.get::<_, i64>(0)?, "kind": r.get::<_, String>(1)?, "docKey": r.get::<_, Option<String>>(2)?, "status": r.get::<_, String>(3)?, "attempts": r.get::<_, i64>(4)?,
                "result": r.get::<_, Option<String>>(5)?.and_then(|s| serde_json::from_str::<Value>(&s).ok()), "error": r.get::<_, Option<String>>(6)?, "created": r.get::<_, i64>(7)?, "updated": r.get::<_, i64>(8)?, "applied": r.get::<_, i64>(9)? == 1, "applyError": r.get::<_, Option<String>>(10)?}))
        }).optional()?)
    }

    /// Finished jobs whose result has not been applied to the library yet: (id, kind, doc_key, input, result).
    pub fn unapplied_done(&self) -> R<Vec<(i64, String, String, Value, Value)>> {
        let mut st = self.conn.prepare("SELECT id,kind,doc_key,input,result FROM jobs WHERE status='done' AND applied=0 AND doc_key IS NOT NULL ORDER BY id")?;
        let rows = st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?)))?;
        let mut out = Vec::new();
        for r in rows { let (id, k, d, i, res) = r?; out.push((id, k, d, serde_json::from_str(&i).unwrap_or(Value::Null), serde_json::from_str(&res).unwrap_or(Value::Null))); }
        Ok(out)
    }
    /// Marks a result as handled. `error` is set when the library refused it (for example, the document changed).
    pub fn mark_applied(&self, id: i64, error: Option<&str>) -> R<()> {
        self.conn.execute("UPDATE jobs SET applied=1, apply_error=?2, updated=?3 WHERE id=?1", params![id, error, now_ms()])?;
        Ok(())
    }

    /// Re-queue failed jobs (user pressed retry).
    pub fn retry_failed(&self) -> R<usize> {
        Ok(self.conn.execute("UPDATE jobs SET status='queued', attempts=0, not_before=0, error=NULL, updated=?1 WHERE status='failed'", params![now_ms()])?)
    }

    /// Runs the next due job to completion. Returns Some(job id) if a job ran, None if nothing is due.
    pub fn run_next(&self, config: &Value) -> R<Option<i64>> {
        self.run_next_with(&|kind: &str| load_provider(config, config_key(kind)))
    }

    pub fn run_next_with(&self, resolve: Resolver) -> R<Option<i64>> {
        let t = now_ms();
        let row: Option<(i64, String, String, i64, i64)> = self.conn.query_row(
            "SELECT id,kind,input,attempts,max_attempts FROM jobs WHERE status='queued' AND not_before<=?1 ORDER BY priority DESC, id LIMIT 1", params![t],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))).optional()?;
        let Some((id, kind, input, attempts, max)) = row else { return Ok(None) };
        self.conn.execute("UPDATE jobs SET status='running', attempts=attempts+1, updated=?2 WHERE id=?1", params![id, t])?;
        let input: Value = serde_json::from_str(&input).unwrap_or(Value::Null);
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run_job(&kind, &input, resolve)))
            .unwrap_or_else(|_| Err(CallError { msg: "job crashed".into(), transient: false }));
        let t2 = now_ms();
        match outcome {
            Ok(v) => { self.conn.execute("UPDATE jobs SET status='done', result=?2, error=NULL, updated=?3 WHERE id=?1", params![id, v.to_string(), t2])?; }
            Err(e) if e.transient && attempts + 1 < max => {
                let backoff = 5_000i64 * 4i64.pow(attempts as u32); // 5s, 20s, 80s
                self.conn.execute("UPDATE jobs SET status='queued', error=?2, not_before=?3, updated=?4 WHERE id=?1", params![id, e.msg, t2 + backoff.min(600_000), t2])?;
            }
            Err(e) => { self.conn.execute("UPDATE jobs SET status='failed', error=?2, updated=?3 WHERE id=?1", params![id, e.msg, t2])?; }
        }
        Ok(Some(id))
    }

    /// Worker loop. `until_empty` stops when nothing is queued (even if backoff jobs wait); otherwise runs until `stop` is set.
    pub fn run(&self, config: &Value, until_empty: bool, stop: &std::sync::atomic::AtomicBool) -> R<()> {
        while !stop.load(std::sync::atomic::Ordering::Relaxed) {
            if self.run_next(config)?.is_none() {
                if until_empty { let waiting: i64 = self.conn.query_row("SELECT count(*) FROM jobs WHERE status='queued'", [], |r| r.get(0))?; if waiting == 0 { break; } }
                std::thread::sleep(Duration::from_millis(500));
            }
        }
        Ok(())
    }
}

// ---------------- in-process worker for the service ----------------
/// Which Settings group a job kind uses, and the name shown in errors.
pub fn slot_for(kind: &str) -> (&'static str, &'static str) {
    match kind { "ocr" => ("vlm", "Vision OCR"), "embedding" => ("embed", "Embeddings"), _ => ("ai", "The AI model") }
}

/// Resolver over live Settings slots, shared with the service. Keys stay in memory.
pub fn slot_resolver(cfg: std::sync::Arc<std::sync::Mutex<Value>>) -> impl Fn(&str) -> R<Provider> {
    move |kind: &str| {
        let (group, label) = slot_for(kind);
        let slot = cfg.lock().map(|c| c[group].clone()).unwrap_or(Value::Null);
        provider_from_slot(&slot, label)
    }
}

fn unload_ollama(cfg: &Value, used: &mut std::collections::HashSet<(String, String, bool)>) {
    // Release local Ollama models from memory once the queue drains. keep_alive 0 asks Ollama to unload now.
    let host = cfg["ollama"]["host"].as_str().unwrap_or("").trim().trim_end_matches('/').to_string();
    for (base, model, is_embed) in used.drain() {
        let root = base.trim_end_matches('/').trim_end_matches("/v1").to_string();
        let local = is_loopback(&root) && (root.ends_with(":11434") || (!host.is_empty() && root == host));
        if !local { continue; }
        let (path, body) = if is_embed { ("/api/embed", json!({"model": model, "input": "x", "keep_alive": 0})) } else { ("/api/generate", json!({"model": model, "keep_alive": 0})) };
        let t0 = std::time::Instant::now();
        let r = ureq::AgentBuilder::new().timeout(Duration::from_secs(20)).redirects(0).build().post(&format!("{root}{path}")).set("Content-Type", "application/json").send_string(&body.to_string());
        log_event("unload", &model, &format!("{root}{path}"), r.is_ok(), t0.elapsed().as_millis(), r.err().map(|_| "could not release the model").as_deref());
    }
}

/// Starts the single worker thread. It owns the queue lock; the service uses `Queue::attach`.
pub fn spawn_worker(dir: PathBuf, cfg: std::sync::Arc<std::sync::Mutex<Value>>, stop: std::sync::Arc<std::sync::atomic::AtomicBool>) -> R<std::thread::JoinHandle<()>> {
    let q = Queue::open(&dir)?;
    Ok(std::thread::Builder::new().name("model-queue".into()).spawn(move || {
        let resolve = slot_resolver(cfg.clone());
        let mut used = std::collections::HashSet::new();
        while !stop.load(std::sync::atomic::Ordering::Relaxed) {
            match q.run_next_with(&resolve) {
                Ok(Some(id)) => {
                    // Remember the model this job used, so exactly the models that ran are released when the queue drains.
                    if let Ok(Some(j)) = q.job(id) {
                        let kind = j["kind"].as_str().unwrap_or("summary").to_string();
                        if let Ok(p) = resolve(&kind) { used.insert((p.base_url, p.model, kind == "embedding")); }
                    }
                }
                Ok(None) => {
                    let waiting: i64 = q.conn.query_row("SELECT count(*) FROM jobs WHERE status='queued'", [], |r| r.get(0)).unwrap_or(0);
                    if waiting == 0 && !used.is_empty() { let c = cfg.lock().map(|c| c.clone()).unwrap_or(Value::Null); unload_ollama(&c, &mut used); }
                    std::thread::sleep(Duration::from_millis(300));
                }
                Err(_) => std::thread::sleep(Duration::from_secs(2)),
            }
        }
    })?)
}

/// CLI: queue-enqueue | queue-status | queue-job | queue-run | queue-retry
pub fn run_cli(args: &[String]) -> R<Value> {
    let arg = |n: &str| args.iter().position(|a| a == n).and_then(|i| args.get(i + 1).cloned());
    let dir = PathBuf::from(arg("--data-dir").ok_or("--data-dir required")?);
    let q = Queue::open(&dir)?;
    match args[0].as_str() {
        "queue-enqueue" => {
            let input: Value = serde_json::from_str(&fs::read_to_string(arg("--input-file").ok_or("--input-file required")?)?)?;
            let id = q.enqueue(&arg("--kind").ok_or("--kind required")?, arg("--doc").as_deref(), arg("--dedupe").as_deref(), &input, arg("--priority").and_then(|p| p.parse().ok()).unwrap_or(0))?;
            Ok(json!({"id": id}))
        }
        "queue-status" => q.status(),
        "queue-job" => Ok(q.job(arg("--id").and_then(|i| i.parse().ok()).ok_or("--id required")?)?.unwrap_or(Value::Null)),
        "queue-enqueue-doc" => {
            let st = crate::storage::Storage::open(&dir, false)?;
            let text = match arg("--text-file") { Some(f) => Some(fs::read_to_string(f)?), None => None };
            let id = crate::model_apply::enqueue_for_document(&q, &st, &arg("--id").ok_or("--id required")?, &arg("--kind").ok_or("--kind required")?, text.as_deref(), args.iter().any(|a| a == "--force"))?;
            Ok(json!({"id": id}))
        }
        "queue-pump" => {
            let cfg: Value = serde_json::from_str(&fs::read_to_string(arg("--providers").ok_or("--providers required")?)?)?;
            let mut st = crate::storage::Storage::open(&dir, false)?;
            crate::model_apply::pump_until_idle(&q, &mut st, &cfg)
        }
        "queue-retry" => Ok(json!({"requeued": q.retry_failed()?})),
        "queue-run" => {
            let cfg: Value = serde_json::from_str(&fs::read_to_string(arg("--providers").ok_or("--providers required")?)?)?;
            let stop = std::sync::atomic::AtomicBool::new(false);
            q.run(&cfg, !args.iter().any(|a| a == "--forever"), &stop)?;
            q.status()
        }
        _ => Err(err("unknown queue command")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    /// Mock provider: answers by path, records (path, auth header, body). `fail_first` makes the first call return 503.
    fn mock(fail_first: bool) -> (String, Arc<Mutex<Vec<(String, String, Value)>>>) {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let addr = format!("http://{}", server.server_addr());
        let log: Arc<Mutex<Vec<(String, String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let l2 = log.clone();
        std::thread::spawn(move || {
            let mut n = 0;
            for mut req in server.incoming_requests() {
                n += 1;
                let mut body = String::new();
                req.as_reader().read_to_string(&mut body).unwrap();
                let auth = req.headers().iter().find(|h| h.field.equiv("Authorization") || h.field.equiv("x-goog-api-key")).map(|h| h.value.to_string()).unwrap_or_default();
                let url = req.url().to_string();
                l2.lock().unwrap().push((url.clone(), auth, serde_json::from_str(&body).unwrap_or(Value::Null)));
                let (code, out) = if fail_first && n == 1 { (503, json!({"error": {"message": "overloaded"}})) } else if url.ends_with("/api/chat") { (200, json!({"message": {"content": " نص مستخرج "}}))
                    } else if url.ends_with("/api/embed") { (200, json!({"embeddings": [[0.5, -1.0, 2.0]]}))
                    } else if url.ends_with("/chat/completions") { (200, json!({"choices": [{"message": {"content": "openai text"}}]}))
                    } else if url.ends_with("/embeddings") { (200, json!({"data": [{"embedding": [1.0, 2.0]}]}))
                    } else if url.contains(":generateContent") { (200, json!({"candidates": [{"content": {"parts": [{"text": "gemini text"}]}}]}))
                    } else if url.contains(":embedContent") { (200, json!({"embedding": {"values": [0.1, 0.2, 0.3, 0.4]}}))
                    } else { (404, json!({"error": "nope"})) };
                let _ = req.respond(tiny_http::Response::from_string(out.to_string()).with_status_code(code).with_header(tiny_http::Header::from_bytes("Content-Type", "application/json").unwrap()));
            }
        });
        (addr, log)
    }
    fn tmp(name: &str) -> PathBuf { let d = std::env::temp_dir().join(format!("pgq-{}-{}-{}", name, std::process::id(), now_ms())); fs::create_dir_all(&d).unwrap(); d }
    fn cfg(base: &str, kind: &str) -> Value {
        json!({"ocr": "p", "summary": "p", "embedding": "p", "providers": [{"id": "p", "kind": kind, "baseUrl": base, "model": "m1", "apiKeyEnv": "PAPERGRID_TEST_KEY", "timeoutSecs": 10}]})
    }
    fn png() -> Vec<u8> { let mut v = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]; v.extend_from_slice(&[0u8; 32]); v }

    #[test]
    fn all_three_providers_ocr_summary_embedding() {
        std::env::set_var("PAPERGRID_TEST_KEY", "secret-key-123");
        let dir = tmp("all");
        let img = dir.join("scan.png"); fs::write(&img, png()).unwrap();
        for (kind, ocr_text, emb_dims) in [("ollama", "نص مستخرج", 3usize), ("openai", "openai text", 2), ("gemini", "gemini text", 4)] {
            let (base, log) = mock(false);
            let q = Queue::open(&tmp(kind)).unwrap();
            let a = q.enqueue("ocr", Some("doc1"), None, &json!({"path": img.to_str().unwrap()}), 0).unwrap();
            let b = q.enqueue("summary", Some("doc1"), None, &json!({"text": "مستند عربي طويل"}), 0).unwrap();
            let c = q.enqueue("embedding", Some("doc1"), None, &json!({"text": "hello"}), 0).unwrap();
            let c1 = cfg(&base, kind);
            // strictly one at a time, in order
            assert_eq!(q.run_next(&c1).unwrap(), Some(a));
            assert_eq!(q.run_next(&c1).unwrap(), Some(b));
            assert_eq!(q.run_next(&c1).unwrap(), Some(c));
            assert_eq!(q.run_next(&c1).unwrap(), None);
            assert_eq!(q.job(a).unwrap().unwrap()["result"]["text"], ocr_text, "{kind}");
            assert_eq!(q.job(c).unwrap().unwrap()["result"]["dims"], emb_dims, "{kind}");
            let calls = log.lock().unwrap();
            assert_eq!(calls.len(), 3);
            // image reached the provider; key reached the header (not the URL)
            let s = calls[0].2.to_string();
            assert!(s.contains("iVBOR") , "{kind} image missing: {s}");
            assert!(calls[0].1.contains("secret-key-123") == (kind != "ollama"), "{kind} auth header");
            assert!(!calls[0].0.contains("secret-key-123"));
            drop(calls);
            assert!(!q.job(a).unwrap().unwrap().to_string().contains("secret-key-123"));
        }
    }

    #[test]
    fn transient_error_retries_with_backoff_then_succeeds_and_survives_restart() {
        let (base, _log) = mock(true);
        let dir = tmp("retry");
        let c = cfg(&base, "ollama");
        { let q = Queue::open(&dir).unwrap(); q.enqueue("summary", None, None, &json!({"text": "x"}), 0).unwrap();
          q.run_next(&c).unwrap();
          let j = q.job(1).unwrap().unwrap();
          assert_eq!(j["status"], "queued"); assert!(j["error"].as_str().unwrap().contains("503")); assert_eq!(j["attempts"], 1);
          // backoff: not due yet
          assert_eq!(q.run_next(&c).unwrap(), None);
          q.conn.execute("UPDATE jobs SET not_before=0", []).unwrap(); }
        let q = Queue::open(&dir).unwrap(); // reopen = restart
        assert_eq!(q.run_next(&c).unwrap(), Some(1));
        assert_eq!(q.job(1).unwrap().unwrap()["status"], "done");
    }

    #[test]
    fn crash_recovery_dedupe_and_single_owner() {
        let dir = tmp("crash");
        { let q = Queue::open(&dir).unwrap();
          let id = q.enqueue("embedding", Some("d"), Some("emb:d:abc"), &json!({"text": "t"}), 0).unwrap();
          assert_eq!(q.enqueue("embedding", Some("d"), Some("emb:d:abc"), &json!({"text": "t"}), 0).unwrap(), id);
          q.conn.execute("UPDATE jobs SET status='running'", []).unwrap();
          assert!(Queue::open(&dir).is_err(), "second owner must be refused"); }
        let q = Queue::open(&dir).unwrap();
        assert_eq!(q.job(1).unwrap().unwrap()["status"], "queued");
        assert_eq!(q.status().unwrap()["queued"], 1);
    }

    #[test]
    fn permanent_errors_fail_without_retry_and_bad_config_is_refused() {
        let dir = tmp("perm");
        let q = Queue::open(&dir).unwrap();
        let id = q.enqueue("ocr", None, None, &json!({"path": dir.join("missing.png").to_str().unwrap()}), 0).unwrap();
        std::env::set_var("PAPERGRID_TEST_KEY", "secret-key-123");
        q.run_next(&cfg("http://127.0.0.1:9", "ollama")).unwrap();
        let j = q.job(id).unwrap().unwrap();
        assert_eq!(j["status"], "failed"); assert_eq!(j["attempts"], 1);
        assert_eq!(q.retry_failed().unwrap(), 1);
        // cleartext to a remote host is refused so keys never travel unencrypted
        assert!(load_provider(&cfg("http://example.com", "openai"), "ocr").is_err());
        assert!(load_provider(&cfg("https://example.com/v1", "openai"), "ocr").is_ok());
        assert!(load_provider(&cfg("http://localhost:11434", "ollama"), "ocr").is_ok());
        let mut missing = cfg("https://example.com", "openai"); missing["providers"][0]["apiKeyEnv"] = json!("PAPERGRID_NO_SUCH_KEY");
        assert!(load_provider(&missing, "ocr").is_err());
        let mut sneaky = cfg("https://example.com", "openai"); sneaky["providers"][0]["apiKeyEnv"] = json!("HOME");
        assert!(load_provider(&sneaky, "ocr").is_err(), "arbitrary env vars are not allowed as keys");
        let mut passwd = cfg("https://example.com", "openai"); passwd["providers"][0].as_object_mut().unwrap().remove("apiKeyEnv"); passwd["providers"][0]["apiKeyFile"] = json!("/etc/passwd");
        assert!(load_provider(&passwd, "ocr").is_err(), "multi-token files are not keys");
        let kf = dir.join("k.txt"); fs::write(&kf, "abc123\n").unwrap();
        let mut good = passwd.clone(); good["providers"][0]["apiKeyFile"] = json!(kf.to_str().unwrap());
        assert_eq!(load_provider(&good, "ocr").unwrap().key.as_deref(), Some("abc123"));
        assert!(q.enqueue("shell", None, None, &json!({}), 0).is_err());
    }

    #[test]
    fn rejects_non_image_and_oversize_inputs() {
        let dir = tmp("img");
        let bad = dir.join("a.png"); fs::write(&bad, b"not an image").unwrap();
        let p = load_provider(&{ std::env::set_var("PAPERGRID_TEST_KEY", "secret-key-123"); cfg("http://127.0.0.1:9", "ollama") }, "ocr").unwrap();
        assert!(build_generate(&p, "x", None, Some(&fs::read(&bad).unwrap())).is_err());
    }

    #[test]
    fn a_scanned_pdf_with_flate_pages_reaches_the_ocr_model_as_png_and_the_arabic_text_comes_back() {
        use lopdf::Object;
        let dir = tmp("flatepdf");
        // A 16 x 8 one-bit page scan stored as Flate (no JPEG anywhere in the file).
        let pdf = crate::rich_extract::test_pdf_with_image(vec![("Width", 16.into()), ("Height", 8.into()), ("ColorSpace", Object::Name(b"DeviceGray".to_vec())),
            ("BitsPerComponent", 1.into()), ("Filter", Object::Name(b"FlateDecode".to_vec()))], crate::rich_extract::zlib(&[0x5au8; 16]));
        let path = dir.join("scan.pdf"); fs::write(&path, &pdf).unwrap();
        let (base, log) = mock(false);
        let q = Queue::open(&tmp("flatepdf-q")).unwrap();
        let id = q.enqueue("ocr", Some("doc1"), None, &json!({"path": path.to_str().unwrap()}), 0).unwrap();
        assert_eq!(q.run_next(&cfg(&base, "ollama")).unwrap(), Some(id));
        let job = q.job(id).unwrap().unwrap();
        assert_eq!(job["status"], "done", "{job}");
        assert_eq!(job["result"]["text"], "نص مستخرج");
        assert_eq!(job["result"]["pages"], 1);
        let sent = log.lock().unwrap()[0].2["messages"][0]["images"][0].as_str().unwrap().to_string();
        let raw = base64::engine::general_purpose::STANDARD.decode(sent).unwrap();
        let (w, h, depth, ct, rows) = crate::rich_extract::test_png_rows(&raw);
        assert_eq!((w, h, depth, ct), (16, 8, 1, 0), "the model received the page as a PNG of the right size");
        assert_eq!(rows.len(), 8 * 3);
        // An unsupported scan format fails the job with a permanent, named error instead of retrying.
        let ccitt = crate::rich_extract::test_pdf_with_image(vec![("Width", 8.into()), ("Height", 8.into()), ("ColorSpace", Object::Name(b"DeviceGray".to_vec())),
            ("BitsPerComponent", 1.into()), ("Filter", Object::Name(b"CCITTFaxDecode".to_vec()))], vec![0; 8]);
        let path2 = dir.join("fax.pdf"); fs::write(&path2, &ccitt).unwrap();
        let id2 = q.enqueue("ocr", Some("doc2"), None, &json!({"path": path2.to_str().unwrap()}), 0).unwrap();
        q.run_next(&cfg(&base, "ollama")).unwrap();
        let j2 = q.job(id2).unwrap().unwrap();
        assert_eq!(j2["status"], "failed");
        assert!(j2["error"].as_str().unwrap().contains("CCITTFaxDecode"), "{j2}");
        assert_eq!(log.lock().unwrap().len(), 1, "no model call is made for a format that cannot be read");
    }
}
