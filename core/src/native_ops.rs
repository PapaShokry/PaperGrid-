//! Operations routes for the native service: local backup and restore, agent access settings,
//! the rotated debug log with diagnostics, and honest answers for what is not available (Google Drive).
//! Responses match the Node engine's shapes so the UI in public/ works unchanged.
use crate::native_parity::Parity;
use crate::storage::Storage;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

pub enum Out { Json(Value), Text(String, String), Bytes(String, Vec<u8>, Option<String>) }
pub struct Ctx<'a> { pub lib: &'a mut Storage, pub parity: &'a mut Parity, pub roots: &'a [PathBuf], pub port: u16 }

pub(crate) const BACKUP_LIMIT: usize = 300 * 1024 * 1024;
const FORMAT: &str = "papergrid-backup";

/// Set by /api/shutdown and /api/lite-quit; the service loop leaves when it sees it.
pub static SHUTDOWN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
pub fn shutdown_requested() -> bool { SHUTDOWN.load(std::sync::atomic::Ordering::SeqCst) }

pub fn is_ops_path(p: &str) -> bool {
    p.starts_with("/api/backup/") || p == "/api/drive/auth-url" || p == "/api/pick-folder"
        || p == "/api/library/check" || p == "/api/library/backup-data" || p == "/api/shutdown" || p == "/api/lite-quit"
        || p.starts_with("/api/agent/") || p.starts_with("/api/debug/")
}

/// Largest request body this module reads; restore uploads can be big, everything else is small.
pub fn body_limit(path: &str) -> usize { if path == "/api/backup/restore" { BACKUP_LIMIT } else { 1024 * 1024 } }

fn now_iso() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) as i64;
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    // civil-from-days (Howard Hinnant)
    let z = days + 719468; let era = z.div_euclid(146097); let doe = z.rem_euclid(146097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365; let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1; let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.000Z", y, m, d, rem / 3600, (rem % 3600) / 60, rem % 60)
}

fn err(status: u16, msg: &str) -> (u16, Out) { (status, Out::Json(json!({"error": msg}))) }
fn ok(v: Value) -> (u16, Out) { (200, Out::Json(v)) }

// ---------- debug log: one JSON line per step, 5 MB, 3 older files, secrets hidden ----------
const LOG_MAX: u64 = 5 * 1024 * 1024;
fn log_path(dir: &Path) -> PathBuf { dir.join("logs").join("papergrid.log") }

fn clean(data: &Value) -> Value {
    let Some(o) = data.as_object() else { return data.clone() };
    let mut out = Map::new();
    for (k, v) in o {
        let kl = k.to_lowercase();
        if ["key", "secret", "token", "password", "authorization"].iter().any(|s| kl.contains(s)) { out.insert(k.clone(), json!("[hidden]")); }
        else if let Some(s) = v.as_str() { out.insert(k.clone(), json!(if s.chars().count() > 300 { format!("{}...", s.chars().take(300).collect::<String>()) } else { s.to_string() })); }
        else { out.insert(k.clone(), v.clone()); }
    }
    Value::Object(out)
}

/// level: debug, info, warn, error, audit. Never records file contents, keys, tokens or request bodies.
pub fn applog(dir: &Path, level: &str, area: &str, msg: &str, data: Option<Value>) {
    let mut e = json!({"t": now_iso(), "level": level, "area": area, "msg": msg.chars().take(400).collect::<String>()});
    if let Some(d) = data { e["data"] = clean(&d); }
    let file = log_path(dir);
    let _ = (|| -> std::io::Result<()> {
        fs::create_dir_all(file.parent().unwrap())?;
        if fs::metadata(&file).map(|m| m.len() >= LOG_MAX).unwrap_or(false) {
            let name = |n: u32| PathBuf::from(format!("{}.{}", file.display(), n));
            let _ = fs::remove_file(name(3));
            for n in (1..3).rev() { if name(n).exists() { let _ = fs::rename(name(n), name(n + 1)); } }
            fs::rename(&file, name(1))?;
        }
        writeln!(OpenOptions::new().create(true).append(true).open(&file)?, "{}", e)
    })();
}

pub fn log_tail(dir: &Path, n: usize, level: Option<&str>) -> Vec<Value> {
    let want = n.clamp(1, 2000);
    let mut list: Vec<Value> = Vec::new();
    // Newest file last; fall back to the previous file when the current one has too few lines.
    let file = log_path(dir);
    for p in [PathBuf::from(format!("{}.1", file.display())), file] {
        if let Ok(t) = fs::read_to_string(&p) { list.extend(t.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok())); }
    }
    if let Some(l) = level { list.retain(|e| e["level"] == l); }
    let skip = list.len().saturating_sub(want);
    list.split_off(skip)
}

// ---------- agent access ----------
fn agent_file(dir: &Path) -> PathBuf { dir.join("agent.json") }
fn agent_cfg(dir: &Path) -> Value {
    let mut v = fs::read_to_string(agent_file(dir)).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).unwrap_or(json!({}));
    for (k, d) in [("enabled", json!(false)), ("allowWrite", json!(false)), ("tokenHash", json!("")), ("tokenPrefix", json!("")), ("createdAt", Value::Null), ("lastUsedAt", Value::Null)] {
        if v.get(k).is_none() { v[k] = d; }
    }
    if v.get("remote").is_none() { v["remote"] = json!({"enabled": false, "port": 8765, "bind": "local"}); }
    v
}
fn agent_save(dir: &Path, v: &Value) -> std::io::Result<()> {
    let tmp = dir.join("agent.json.part");
    fs::write(&tmp, v.to_string())?;
    fs::rename(tmp, agent_file(dir))
}
fn agent_audit(dir: &Path, by: &str, tool: &str, extra: Value) {
    let mut e = json!({"at": now_iso(), "by": by, "tool": tool});
    if let Some(o) = extra.as_object() { for (k, v) in o { e[k] = v.clone(); } }
    let _ = OpenOptions::new().create(true).append(true).open(dir.join("agent-audit.jsonl")).and_then(|mut f| writeln!(f, "{}", e));
}
fn agent_status(dir: &Path) -> Value {
    let a = agent_cfg(dir);
    let r = &a["remote"];
    let rs = crate::native_remote::current();
    let exe = std::env::current_exe().ok().map(|p| p.to_string_lossy().to_string());
    json!({
        "remote": {"enabled": r["enabled"].as_bool().unwrap_or(false), "port": r["port"].as_u64().unwrap_or(8765), "bind": r["bind"].as_str().unwrap_or("local"),
            "listening": rs.listening,
            "error": rs.error.clone().map(Value::from).unwrap_or(Value::Null),
            "warning": if r["bind"].as_str() == Some("all") {
                "The remote listener accepts connections from your whole network. Traffic is plain HTTP and is not encrypted, so anyone on the network can read it, including the agent token. Anyone who gets the token can read your document names, paths, notes and tags. Use a VPN or an SSH tunnel instead, keep the bind on this computer only if you can, and never open the port to the internet."
            } else {
                "Remote access is plain HTTP. Use it only inside a VPN or SSH tunnel (for example Tailscale), never open the port to the internet."
            }, "exposedToNetwork": r["bind"].as_str() == Some("all")},
        "enabled": a["enabled"].as_bool().unwrap_or(false), "allowWrite": a["allowWrite"].as_bool().unwrap_or(false),
        "hasToken": !a["tokenHash"].as_str().unwrap_or("").is_empty(), "tokenPrefix": a["tokenPrefix"], "createdAt": a["createdAt"], "lastUsedAt": a["lastUsedAt"],
        "endpoint": if rs.listening { json!(format!("http://127.0.0.1:{}/mcp", rs.port.unwrap_or(0))) } else { Value::Null },
        "stdio": exe.map(|e| json!({"command": e, "args": ["native-mcp", "--data-dir", dir.to_string_lossy()]}))
    })
}
fn read_audit(dir: &Path, limit: usize) -> Vec<Value> {
    let t = fs::read_to_string(dir.join("agent-audit.jsonl")).unwrap_or_default();
    let lines: Vec<&str> = t.lines().filter(|l| !l.is_empty()).collect();
    lines[lines.len().saturating_sub(limit)..].iter().rev().filter_map(|l| serde_json::from_str(l).ok()).collect()
}
fn new_token() -> Result<String, String> {
    let mut b = [0u8; 24];
    getrandom::getrandom(&mut b).map_err(|e| e.to_string())?;
    Ok(format!("pgagent_{}", b.iter().map(|x| format!("{:02x}", x)).collect::<String>()))
}

// ---------- backup bundle ----------
pub(crate) fn gzip(data: &[u8]) -> std::io::Result<Vec<u8>> {
    let mut e = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(6));
    e.write_all(data)?; e.finish()
}
pub(crate) fn gunzip_or_raw(buf: &[u8]) -> std::io::Result<Vec<u8>> {
    if buf.len() > 2 && buf[0] == 0x1f && buf[1] == 0x8b {
        let mut out = Vec::new();
        flate2::read::GzDecoder::new(buf).take(BACKUP_LIMIT as u64 * 4).read_to_end(&mut out)?;
        Ok(out)
    } else { Ok(buf.to_vec()) }
}
/// Files under a folder, never following links, stopping at a million like the Node check.
fn count_files(dir: &Path, n: &mut u64) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        if *n > 1_000_000 { return; }
        let Ok(t) = e.file_type() else { continue };
        if t.is_symlink() { continue; }
        if t.is_dir() { count_files(&e.path(), n); } else if t.is_file() { *n += 1; }
    }
}
pub(crate) fn file_name() -> String { format!("papergrid-backup-{}.json.gz", now_iso()[..19].replace(':', "-")) }

pub(crate) fn build_bundle(c: &Ctx, include_text: bool) -> Result<Value, String> {
    let s = c.parity.settings().map_err(|e| e.to_string())?;
    let reg = c.parity.registries().map_err(|e| e.to_string())?;
    let fields = c.parity.fields().map_err(|e| e.to_string())?;
    let views = c.parity.views().map_err(|e| e.to_string())?;
    let rules = c.parity.rules().map_err(|e| e.to_string())?;
    let docs: Vec<Value> = c.parity.documents().map_err(|e| e.to_string())?.into_iter().map(|(mut d, _)| {
        if !include_text { if let Some(o) = d.as_object_mut() { o.remove("transcript"); } }
        d
    }).collect();
    let roots: Vec<Value> = c.roots.iter().enumerate().map(|(i, p)| json!({"id": format!("root_{}", i + 1), "label": p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(), "path": p.to_string_lossy()})).collect();
    Ok(json!({
        "format": FORMAT, "version": 2, "createdAt": now_iso(), "app": "PaperGrid",
        "note": "Original files, saved file versions and search vectors are not in this backup. Secrets are never included.",
        "settings": s["settings"],
        "schema": {"fields": fields["fields"], "views": views["views"], "tags": reg["tags"], "correspondents": reg["correspondents"], "docTypes": reg["docTypes"], "rules": rules["rules"], "webhooks": []},
        "interactions": {"askHistory": []}, "roots": roots, "documents": docs
    }))
}

fn restore(c: &mut Ctx, bundle: &Value, mode: &str) -> Value {
    let schema_only = mode == "schema";
    let mut rep = json!({"mode": if schema_only { "schema" } else { "all" }, "settings": false, "fields": 0, "views": 0, "rules": 0, "charts": 0, "webhooks": 0, "labels": 0, "documentsMatched": 0, "documentsUnmatched": 0, "transcripts": 0});
    let bump = |rep: &mut Value, k: &str| { rep[k] = json!(rep[k].as_u64().unwrap_or(0) + 1); };
    // Settings: one key at a time so a value this build refuses never blocks the rest. Never restore
    // network exposure, secrets, the API token list or Drive credentials from a file.
    if let Some(s) = bundle["settings"].as_object() {
        for (k, v) in s {
            if ["host", "port", "api", "drive", "agent"].contains(&k.as_str()) { continue; }
            let mut v = v.clone();
            if let Some(o) = v.as_object_mut() { for secret in ["apiKey", "clientSecret", "refreshToken"] { o.remove(secret); } }
            if k == "ocrApiKey" { continue; }
            if v.as_object().map(|o| o.is_empty()).unwrap_or(false) { continue; }
            if c.parity.patch_settings(&json!({ (k.clone()): v }), None).is_ok() { rep["settings"] = json!(true); }
        }
    }
    let sch = &bundle["schema"];
    let cur_ids = |v: Value, key: &str| -> Vec<String> { v[key].as_array().map(|a| a.iter().filter_map(|x| x["id"].as_str().map(String::from)).collect()).unwrap_or_default() };
    if let Some(list) = sch["fields"].as_array() {
        let have = cur_ids(c.parity.fields().unwrap_or(json!({})), "fields");
        for f in list { if f["builtin"] != true && f["id"].as_str().map(|i| !have.contains(&i.to_string())).unwrap_or(false) && c.parity.field_add(f).is_ok() { bump(&mut rep, "fields"); } }
    }
    if let Some(list) = sch["views"].as_array() {
        let have = cur_ids(c.parity.views().unwrap_or(json!({})), "views");
        for v in list { if v["id"].as_str().map(|i| !have.contains(&i.to_string())).unwrap_or(false) && c.parity.view_add(v).is_ok() { bump(&mut rep, "views"); } }
    }
    if let Some(list) = sch["rules"].as_array() {
        let have = cur_ids(c.parity.rules().unwrap_or(json!({})), "rules");
        for r in list { if r["id"].as_str().map(|i| !have.contains(&i.to_string())).unwrap_or(false) && c.parity.rule_add(r).is_ok() { bump(&mut rep, "rules"); } }
    }
    for kind in ["tags", "correspondents", "docTypes"] {
        if let Some(list) = sch[kind].as_array() {
            for e in list {
                if let Some(name) = e["name"].as_str() {
                    if let Ok(r) = c.parity.registry_add(kind, name, e["color"].as_str()) { if r["created"] == json!(true) { bump(&mut rep, "labels"); } }
                }
            }
        }
    }
    if !schema_only {
        let current = c.parity.documents().unwrap_or_default();
        for b in bundle["documents"].as_array().cloned().unwrap_or_default() {
            let found = current.iter().find(|(d, _)| b["id"].is_string() && d["id"] == b["id"])
                .or_else(|| current.iter().find(|(d, _)| b["sha256"].as_str().map(|h| !h.is_empty() && d["sha256"].as_str() == Some(h)).unwrap_or(false)));
            let Some((cur, rev)) = found else { bump(&mut rep, "documentsUnmatched"); continue };
            bump(&mut rep, "documentsMatched");
            let mut patch = Map::new();
            for k in ["correspondent", "docType", "docDate", "expiryDate", "notes", "summary"] {
                let empty = cur[k].is_null() || cur[k].as_str() == Some("");
                if empty && b[k].as_str().map(|s| !s.is_empty()).unwrap_or(false) { patch.insert(k.into(), b[k].clone()); }
            }
            if cur["amount"].is_null() && b["amount"].is_number() { patch.insert("amount".into(), b["amount"].clone()); }
            if let Some(bc) = b["custom"].as_object() {
                let mut merged = bc.clone();
                if let Some(cc) = cur["custom"].as_object() { for (k, v) in cc { merged.insert(k.clone(), v.clone()); } }
                if merged != cur["custom"].as_object().cloned().unwrap_or_default() { patch.insert("custom".into(), Value::Object(merged)); }
            }
            if !patch.is_empty() { let _ = c.lib.edit(cur["id"].as_str().unwrap_or(""), &Value::Object(patch), *rev); }
        }
    }
    rep
}

fn backup_files(dir: &str) -> Vec<(String, PathBuf, u64)> {
    let mut list: Vec<(String, PathBuf, u64)> = fs::read_dir(dir).map(|rd| rd.flatten().filter_map(|e| {
        let n = e.file_name().to_string_lossy().to_string();
        (n.starts_with("papergrid-backup-") && n.ends_with(".json.gz")).then(|| (n, e.path(), e.metadata().map(|m| m.len()).unwrap_or(0)))
    }).collect()).unwrap_or_default();
    list.sort_by(|a, b| a.0.cmp(&b.0));
    list
}

fn diagnostics(c: &Ctx) -> String {
    let dir = c.lib.dir();
    let docs = c.parity.documents().map(|d| d.into_iter().map(|(d, _)| d).collect::<Vec<_>>()).unwrap_or_default();
    let count = |f: &dyn Fn(&Value) -> bool| docs.iter().filter(|d| f(d)).count();
    let mut ocr: Map<String, Value> = Map::new();
    for d in &docs { let k = d["ocr"]["status"].as_str().unwrap_or("none").to_string(); let n = ocr.get(&k).and_then(Value::as_u64).unwrap_or(0) + 1; ocr.insert(k, json!(n)); }
    let versions: usize = docs.iter().map(|d| d["versions"].as_array().map(|v| v.len()).unwrap_or(0)).sum();
    let mut paths: Vec<&str> = docs.iter().filter_map(|d| d["path"].as_str()).collect(); paths.sort(); paths.dedup();
    let mut l: Vec<String> = vec![
        "PaperGrid diagnostics (no file contents, keys and tokens are hidden)".into(),
        format!("Created: {}", now_iso()),
        format!("Engine: Rust native {}   {} {}", env!("CARGO_PKG_VERSION"), std::env::consts::OS, std::env::consts::ARCH),
        format!("Data folder: {}", dir.display()), String::new(),
        format!("Documents: {}   present: {}   missing: {}   trashed: {}   online-only: {}", docs.len(), count(&|d| d["missing"] != true && d["trashed"] != true), count(&|d| d["missing"] == true), count(&|d| d["trashed"] == true), count(&|d| d["cloudOnly"] == true)),
        format!("OCR status: {}", Value::Object(ocr)),
        format!("With summary: {}   Versions stored: {}", count(&|d| d["summary"].as_str().map(|s| !s.is_empty()).unwrap_or(false)), versions),
        format!("Duplicate paths: {}", docs.len().saturating_sub(paths.len())),
        format!("Folders: {}", c.roots.iter().map(|r| format!("{} ({})", r.display(), if r.exists() { "found" } else { "MISSING" })).collect::<Vec<_>>().join("; ")),
        String::new(),
    ];
    let mut s = c.parity.settings().map(|v| v["settings"].clone()).unwrap_or(Value::Null);
    fn redact(v: &mut Value) { match v { Value::Object(o) => { for (k, x) in o.iter_mut() { let kl = k.to_lowercase(); if ["apikey", "secret", "token", "password", "refresh"].iter().any(|p| kl.contains(p)) { *x = if x.as_str().map(|s| s.is_empty()).unwrap_or(false) { json!("") } else if x.is_array() { json!("[hidden]") } else { json!("[set]") }; } else { redact(x); } } } Value::Array(a) => a.iter_mut().for_each(redact), _ => {} } }
    redact(&mut s);
    l.push(format!("Settings: {}", s)); l.push(String::new());
    let all = log_tail(dir, 2000, None);
    let mut section = |title: &str, pick: &dyn Fn(&Value) -> bool, n: usize| {
        l.push(format!("== {} ==", title));
        let sel: Vec<&Value> = all.iter().filter(|e| pick(e)).collect();
        for e in &sel[sel.len().saturating_sub(n)..] {
            l.push(format!("{} {} {} {}{}", e["t"].as_str().unwrap_or(""), e["level"].as_str().unwrap_or(""), e["area"].as_str().unwrap_or(""), e["msg"].as_str().unwrap_or(""), if e.get("data").is_some() { format!(" {}", e["data"]) } else { String::new() }));
        }
        l.push(String::new());
    };
    section("Errors and warnings (last 60)", &|e| e["level"] == "error" || e["level"] == "warn", 60);
    section("Scans and watcher (last 40)", &|e| e["area"] == "scan" || e["area"] == "watch", 40);
    section("Model steps (last 40)", &|e| ["ocr", "ai", "model"].contains(&e["area"].as_str().unwrap_or("")), 40);
    section("Audit: actions taken (last 60)", &|e| e["level"] == "audit", 60);
    l.join("\n")
}

/// Handle one operations request. `body` was read by the service with `body_limit`.
pub fn handle(c: &mut Ctx, method: &str, path: &str, q: &[(String, String)], body: &[u8]) -> (u16, Out) {
    let param = |k: &str| q.iter().find(|(a, _)| a == k).map(|(_, v)| v.as_str());
    let json_body = || -> Value { serde_json::from_slice(body).unwrap_or_else(|_| json!({})) };
    let dir = c.lib.dir().to_path_buf();
    let backup_dir = || c.parity.settings().ok().and_then(|s| s["settings"]["backup"]["dir"].as_str().map(String::from)).unwrap_or_default();
    match (method, path) {
        ("GET", "/api/backup/download") => match build_bundle(c, param("text") != Some("0")).and_then(|b| gzip(b.to_string().as_bytes()).map_err(|e| e.to_string())) {
            Ok(buf) => (200, Out::Bytes("application/gzip".into(), buf, Some(format!("attachment; filename=\"{}\"", file_name())))),
            Err(e) => err(500, &e),
        },
        ("POST", "/api/backup/local") => {
            let target = backup_dir();
            if target.is_empty() { return err(400, "Choose a backup folder in Settings first"); }
            let keep = c.parity.settings().ok().and_then(|s| s["settings"]["backup"]["keep"].as_u64()).unwrap_or(14).max(1) as usize;
            let include_text = c.parity.settings().ok().map(|s| s["settings"]["backup"]["includeText"] != false).unwrap_or(true);
            let res = (|| -> Result<Value, String> {
                fs::create_dir_all(&target).map_err(|e| e.to_string())?;
                let buf = gzip(build_bundle(c, include_text)?.to_string().as_bytes()).map_err(|e| e.to_string())?;
                let file = Path::new(&target).join(file_name());
                let tmp = Path::new(&target).join(format!("{}.part", file_name()));
                fs::write(&tmp, &buf).map_err(|e| e.to_string())?;
                fs::rename(&tmp, &file).map_err(|e| e.to_string())?;
                let mut old = backup_files(&target);
                while old.len() > keep { let f = old.remove(0); if fs::remove_file(&f.1).is_err() { break; } }
                Ok(json!({"file": file.to_string_lossy(), "bytes": buf.len()}))
            })();
            match res { Ok(v) => { applog(&dir, "audit", "backup", "local backup written", Some(json!({"bytes": v["bytes"]}))); ok(v) } Err(e) => { applog(&dir, "error", "backup", "local backup failed", Some(json!({"error": e}))); err(500, &e) } }
        }
        ("GET", "/api/backup/local/list") => {
            let t = backup_dir();
            let files: Vec<Value> = if t.is_empty() { vec![] } else { backup_files(&t).into_iter().rev().map(|(n, p, s)| json!({"name": n, "path": p.to_string_lossy(), "size": s})).collect() };
            ok(json!({"files": files}))
        }
        ("POST", "/api/backup/restore-local") => {
            let b = json_body();
            let mut file = b["path"].as_str().unwrap_or("").to_string();
            if file.is_empty() { let t = backup_dir(); if !t.is_empty() { if let Some(last) = backup_files(&t).pop() { file = last.1.to_string_lossy().to_string(); } } }
            if file.is_empty() || !Path::new(&file).is_file() { return err(400, "No backup file found. Give a path or set a backup folder."); }
            // A path outside the configured folder must still be a papergrid backup by name and content.
            let name_ok = Path::new(&file).file_name().map(|n| { let n = n.to_string_lossy(); n.starts_with("papergrid-backup-") && n.ends_with(".json.gz") }).unwrap_or(false);
            if !name_ok { return err(400, "That file is not a PaperGrid backup"); }
            match fs::read(&file) { Ok(buf) => restore_buf(c, &dir, &buf, b["mode"].as_str().unwrap_or("all")), Err(e) => err(400, &e.to_string()) }
        }
        ("POST", "/api/backup/restore") => restore_buf(c, &dir, body, param("mode").unwrap_or("all")),
        ("POST", "/api/backup/drive") | ("GET", "/api/backup/drive/list") | ("POST", "/api/backup/restore-drive") | ("POST", "/api/drive/auth-url") =>
            crate::native_drive::handle(c, method, path, body).unwrap_or_else(|| err(404, "not found")),
        ("POST", "/api/shutdown") | ("POST", "/api/lite-quit") => {
            // A flag the service loop checks after it has sent this reply: it stops the remote listener and the model
            // queue, closes the store and returns. The watchdog only covers a loop stuck in a long request.
            SHUTDOWN.store(true, std::sync::atomic::Ordering::SeqCst);
            std::thread::spawn(|| { std::thread::sleep(std::time::Duration::from_secs(10)); std::process::exit(0); });
            ok(json!({"ok": true}))
        }
        ("POST", "/api/library/backup-data") => {
            static LAST: std::sync::Mutex<Option<(std::time::Instant, PathBuf)>> = std::sync::Mutex::new(None);
            // One backup per minute, as in the Node engine: repeated clicks return the one just made.
            if let Ok(g) = LAST.lock() { if let Some((t, p)) = g.as_ref() { if t.elapsed().as_secs() < 60 && p.exists() { return ok(json!({"ok": true, "folder": p.to_string_lossy()})); } } }
            let base = dir.parent().map(|p| p.join("backups")).unwrap_or_else(|| dir.join("backups"));
            let dest = base.join(format!("library-{}", now_iso().replace([':', '.'], "-")));
            if let Err(e) = fs::create_dir_all(&base) { return err(500, &format!("Backup failed: {}", e)); }
            match c.lib.backup(&dest) {
                Ok(_) => { if let Ok(mut g) = LAST.lock() { *g = Some((std::time::Instant::now(), dest.clone())); } applog(&dir, "audit", "library", "library data backup made", None); ok(json!({"ok": true, "folder": dest.to_string_lossy()})) }
                Err(e) => err(500, &format!("Backup failed: {}", e)),
            }
        }
        ("POST", "/api/library/check") => {
            let (code, mut h) = crate::native_apps::library_health(&*c.lib, &*c.parity);
            if code != 200 { return (code, Out::Json(h)); }
            if let Some(roots) = h["roots"].as_array_mut() {
                for r in roots.iter_mut() {
                    let p = r["path"].as_str().unwrap_or("").to_string();
                    let mut n = 0u64;
                    if r["exists"] == true { count_files(Path::new(&p), &mut n); }
                    r["onDisk"] = json!(n);
                }
            }
            (200, Out::Json(h))
        }
        ("POST", "/api/pick-folder") => ok(json!({"path": Value::Null, "unsupported": true})),
        ("GET", "/api/agent/status") => ok(agent_status(&dir)),
        ("GET", "/api/agent/log") => ok(json!({"entries": read_audit(&dir, 200)})),
        ("POST", "/api/agent/config") => {
            let b = json_body();
            let mut a = agent_cfg(&dir);
            if b.get("remoteEnabled").is_some() || b.get("remotePort").is_some() || b.get("remoteBind").is_some() {
                if let Some(p) = b.get("remotePort") {
                    let n = p.as_i64().unwrap_or(0);
                    if !(1024..=65535).contains(&n) { return err(400, "Pick a port between 1024 and 65535."); }
                    if n == c.port as i64 { return err(400, "That port is the PaperGrid app port. Pick another."); }
                    a["remote"]["port"] = json!(n);
                }
                if let Some(bind) = b.get("remoteBind") { a["remote"]["bind"] = json!(if bind == "all" { "all" } else { "local" }); }
                if let Some(en) = b.get("remoteEnabled") {
                    let on = en.as_bool().unwrap_or(false);
                    if on && !(a["enabled"] == true && !a["tokenHash"].as_str().unwrap_or("").is_empty()) { return err(400, "Turn on agent access and create a token first."); }
                    a["remote"]["enabled"] = json!(on);
                }
                agent_audit(&dir, "user", "remote-config", json!({"enabled": a["remote"]["enabled"], "port": a["remote"]["port"], "bind": a["remote"]["bind"]}));
            }
            if let Some(en) = b.get("enabled") {
                let on = en.as_bool().unwrap_or(false);
                if on && a["tokenHash"].as_str().unwrap_or("").is_empty() { return err(400, "Create a token first."); }
                a["enabled"] = json!(on);
                if !on { a["allowWrite"] = json!(false); }
            }
            if let Some(w) = b.get("allowWrite") { a["allowWrite"] = json!(w.as_bool().unwrap_or(false) && a["enabled"] == true); }
            if agent_save(&dir, &a).is_err() { return err(500, "Could not save agent settings"); }
            agent_audit(&dir, "user", "config", json!({"enabled": a["enabled"], "allowWrite": a["allowWrite"]}));
            ok(agent_status(&dir))
        }
        ("POST", "/api/agent/token") => {
            let plain = match new_token() { Ok(t) => t, Err(e) => return err(500, &e) };
            let mut a = agent_cfg(&dir);
            a["tokenHash"] = json!(format!("{:x}", Sha256::digest(plain.as_bytes())));
            a["tokenPrefix"] = json!(&plain[..12]);
            a["createdAt"] = json!(now_iso()); a["lastUsedAt"] = Value::Null;
            if agent_save(&dir, &a).is_err() { return err(500, "Could not save the token"); }
            agent_audit(&dir, "user", "token-created", json!({}));
            let mut s = agent_status(&dir); s["token"] = json!(plain);
            ok(s)
        }
        ("DELETE", "/api/agent/token") => {
            let mut a = agent_cfg(&dir);
            a["tokenHash"] = json!(""); a["tokenPrefix"] = json!(""); a["enabled"] = json!(false); a["allowWrite"] = json!(false); a["remote"]["enabled"] = json!(false);
            if agent_save(&dir, &a).is_err() { return err(500, "Could not save agent settings"); }
            agent_audit(&dir, "user", "token-revoked", json!({}));
            ok(agent_status(&dir))
        }
        ("GET", "/api/debug/log") => ok(json!({"entries": log_tail(&dir, param("n").and_then(|s| s.parse().ok()).unwrap_or(200), param("level").filter(|s| !s.is_empty()))})),
        ("POST", "/api/debug/client-error") => {
            let b = json_body();
            // Bounded: only the first 200 reports per run are kept.
            static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
            if N.fetch_add(1, std::sync::atomic::Ordering::Relaxed) < 200 {
                applog(&dir, "error", "ui", &b["message"].as_str().unwrap_or("error").chars().take(300).collect::<String>(), Some(json!({"where": b["where"].as_str().unwrap_or("").chars().take(200).collect::<String>()})));
            }
            ok(json!({"ok": true}))
        }
        ("GET", "/api/debug/diagnostics") => (200, Out::Text("text/plain; charset=utf-8".into(), diagnostics(c))),
        _ => err(404, "route unavailable"),
    }
}

pub(crate) fn restore_buf(c: &mut Ctx, dir: &Path, buf: &[u8], mode: &str) -> (u16, Out) {
    let raw = match gunzip_or_raw(buf) { Ok(r) => r, Err(_) => return err(400, "That file is not a PaperGrid backup") };
    let bundle: Value = match serde_json::from_slice(&raw) { Ok(v) => v, Err(_) => return err(400, "That file is not a PaperGrid backup") };
    if bundle["format"] != FORMAT { return err(400, "That file is not a PaperGrid backup"); }
    let rep = restore(c, &bundle, mode);
    applog(dir, "audit", "backup", "restore applied", Some(json!({"mode": rep["mode"], "matched": rep["documentsMatched"]})));
    ok(rep)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn tmp(n: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pg-ops-{}-{}-{}", n, std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&d).unwrap(); d
    }
    #[test]
    fn log_rotates_hides_secrets_and_tails() {
        let d = tmp("log");
        applog(&d, "info", "app", "hello", Some(json!({"apiKey": "sk-secret", "note": "x"})));
        let t = log_tail(&d, 10, None);
        assert_eq!(t.len(), 1);
        assert_eq!(t[0]["data"]["apiKey"], "[hidden]");
        assert!(!fs::read_to_string(log_path(&d)).unwrap().contains("sk-secret"));
        fs::write(log_path(&d), vec![b'x'; LOG_MAX as usize]).unwrap();
        applog(&d, "warn", "app", "after", None);
        assert!(PathBuf::from(format!("{}.1", log_path(&d).display())).exists());
        assert_eq!(log_tail(&d, 10, Some("warn")).len(), 1);
        fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn agent_token_flow_never_stores_plain_token() {
        let d = tmp("agent");
        assert_eq!(agent_status(&d)["hasToken"], false);
        let mut a = agent_cfg(&d);
        let plain = new_token().unwrap();
        assert!(plain.starts_with("pgagent_") && plain.len() == 56);
        a["tokenHash"] = json!(format!("{:x}", Sha256::digest(plain.as_bytes())));
        agent_save(&d, &a).unwrap();
        assert!(!fs::read_to_string(agent_file(&d)).unwrap().contains(&plain));
        assert_eq!(agent_status(&d)["hasToken"], true);
        fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn gzip_round_trips_and_now_is_iso() {
        let z = gzip(b"{\"a\":1}").unwrap();
        assert_eq!(gunzip_or_raw(&z).unwrap(), b"{\"a\":1}");
        assert_eq!(now_iso().len(), 24);
        assert!(file_name().ends_with(".json.gz"));
    }
}
