//! Google Drive backup for the native service.
//!
//! Sign-in uses the installed-app flow with a loopback redirect to this service. The redirect is a plain browser
//! navigation, so it cannot carry the service token: it is authenticated by a one-time random `state` (and PKCE),
//! which only `POST /api/drive/auth-url` hands out. The refresh token is kept in `drive-auth.json` next to the
//! library, protected with Windows DPAPI, and is never put in settings responses, backup bundles or logs.
use crate::native_ops::{Ctx, Out};
use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use tiny_http::{Header, Request, Response, StatusCode};
use std::time::{Duration, Instant};

type E = (u16, String);
const STATE_TTL: Duration = Duration::from_secs(600);
const MAX_PENDING: usize = 8;
const SCOPE: &str = "https://www.googleapis.com/auth/drive.file";

struct Pending { state: String, verifier: String, redirect: String, at: Instant }
static PENDING: Mutex<Vec<Pending>> = Mutex::new(Vec::new());
static BAD: Mutex<Option<(Instant, u32)>> = Mutex::new(None);

fn env_or(name: &str, default: &str) -> String { std::env::var(name).ok().filter(|v| !v.is_empty()).unwrap_or_else(|| default.to_string()) }
fn auth_base() -> String { env_or("PAPERGRID_GOOGLE_AUTH", "https://accounts.google.com/o/oauth2/v2/auth") }
fn token_base() -> String { env_or("PAPERGRID_GOOGLE_TOKEN", "https://oauth2.googleapis.com/token") }
fn api_base() -> String { env_or("PAPERGRID_GOOGLE_API", "https://www.googleapis.com/drive/v3") }
fn upload_base() -> String { env_or("PAPERGRID_GOOGLE_UPLOAD", "https://www.googleapis.com/upload/drive/v3") }

fn rand_hex(n: usize) -> Result<String, String> {
    let mut b = vec![0u8; n];
    getrandom::getrandom(&mut b).map_err(|e| format!("no random source: {}", e))?;
    Ok(b.iter().map(|x| format!("{:02x}", x)).collect())
}
fn b64url(b: &[u8]) -> String { base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b) }
fn esc(s: &str) -> String { s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;") }
fn enc(s: &str) -> String { form_urlencoded::byte_serialize(s.as_bytes()).collect() }
fn short(s: &str) -> String { s.chars().take(200).collect() }
fn epoch_now() -> u64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) }
fn now_iso() -> String {
    // Same civil-time formatting the rest of the service uses, kept local to avoid widening its API.
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) as i64;
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    let z = days + 719468; let era = z.div_euclid(146097); let doe = z.rem_euclid(146097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365; let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1; let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.000Z", y, m, d, rem / 3600, (rem % 3600) / 60, rem % 60)
}

// ---------- stored credentials ----------
fn state_file(dir: &Path) -> PathBuf { dir.join("drive-auth.json") }

#[cfg(windows)]
mod dpapi {
    use std::ffi::c_void;
    #[repr(C)] struct Blob { cb: u32, pb: *mut u8 }
    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(pin: *const Blob, desc: *const u16, ent: *const Blob, res: *mut c_void, prompt: *mut c_void, flags: u32, pout: *mut Blob) -> i32;
        fn CryptUnprotectData(pin: *const Blob, desc: *mut *mut u16, ent: *const Blob, res: *mut c_void, prompt: *mut c_void, flags: u32, pout: *mut Blob) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" { fn LocalFree(h: *mut c_void) -> *mut c_void; }
    const UI_FORBIDDEN: u32 = 0x1;
    fn run(data: &[u8], protect: bool) -> Result<Vec<u8>, String> {
        let input = Blob { cb: data.len() as u32, pb: data.as_ptr() as *mut u8 };
        let mut out = Blob { cb: 0, pb: std::ptr::null_mut() };
        let ok = unsafe {
            if protect { CryptProtectData(&input, std::ptr::null(), std::ptr::null(), std::ptr::null_mut(), std::ptr::null_mut(), UI_FORBIDDEN, &mut out) }
            else { CryptUnprotectData(&input, std::ptr::null_mut(), std::ptr::null(), std::ptr::null_mut(), std::ptr::null_mut(), UI_FORBIDDEN, &mut out) }
        };
        if ok == 0 || out.pb.is_null() { return Err("Windows could not protect the Google sign-in".into()); }
        let v = unsafe { std::slice::from_raw_parts(out.pb, out.cb as usize).to_vec() };
        unsafe { LocalFree(out.pb as *mut c_void); }
        Ok(v)
    }
    pub fn protect(secret: &str) -> Result<String, String> { Ok(run(secret.as_bytes(), true)?.iter().map(|b| format!("{:02x}", b)).collect()) }
    pub fn unprotect(hex: &str) -> Result<String, String> {
        let bytes: Vec<u8> = (0..hex.len() / 2).filter_map(|i| u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).ok()).collect();
        String::from_utf8(run(&bytes, false)?).map_err(|_| "unreadable Google sign-in; connect Google Drive again".to_string())
    }
}

fn protect(secret: &str) -> Result<String, String> {
    #[cfg(windows)]
    { Ok(format!("dpapi:{}", dpapi::protect(secret)?)) }
    #[cfg(not(windows))]
    { Ok(format!("plain:{}", secret)) }
}

fn unprotect(stored: &str) -> Result<String, String> {
    if let Some(rest) = stored.strip_prefix("dpapi:") {
        #[cfg(windows)]
        { return dpapi::unprotect(rest); }
        #[cfg(not(windows))]
        { let _ = rest; return Err("this sign-in was saved on Windows for another user or computer; connect Google Drive again".into()); }
    }
    stored.strip_prefix("plain:").map(String::from).ok_or_else(|| "unreadable Google sign-in; connect Google Drive again".to_string())
}

fn load_state(dir: &Path) -> Value { fs::read_to_string(state_file(dir)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_else(|| json!({})) }

fn save_state(dir: &Path, v: &Value) -> Result<(), String> {
    let tmp = dir.join("drive-auth.json.part");
    fs::write(&tmp, v.to_string()).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    { use std::os::unix::fs::PermissionsExt; let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600)); }
    fs::rename(&tmp, state_file(dir)).map_err(|e| e.to_string())
}

fn refresh_token(dir: &Path) -> Result<String, E> {
    let st = load_state(dir);
    let stored = st["refresh"].as_str().unwrap_or("");
    if stored.is_empty() { return Err((400, "Google Drive is not connected yet".into())); }
    unprotect(stored).map_err(|e| (400, e))
}

/// Client id, client secret and folder name, read straight from the settings table (the settings API hides the secret).
fn creds(dir: &Path) -> Result<(String, String, String), E> {
    let conn = rusqlite::Connection::open_with_flags(dir.join("library.sqlite"), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| (500, e.to_string()))?;
    let _ = conn.busy_timeout(Duration::from_secs(5));
    let raw: String = conn.query_row("SELECT json FROM parity_settings WHERE id = 1", [], |r| r.get(0)).map_err(|e| (500, e.to_string()))?;
    let s: Value = serde_json::from_str(&raw).map_err(|e| (500, e.to_string()))?;
    let d = &s["drive"];
    let id = d["clientId"].as_str().unwrap_or("").trim().to_string();
    let sec = d["clientSecret"].as_str().unwrap_or("").trim().to_string();
    if id.is_empty() || sec.is_empty() { return Err((400, "Add your Google OAuth client ID and secret first".into())); }
    let folder = d["folderName"].as_str().filter(|n| !n.trim().is_empty()).unwrap_or("PaperGrid Backups").to_string();
    Ok((id, sec, folder))
}

// ---------- HTTP ----------
struct Resp { status: u16, body: Vec<u8> }

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new().timeout_connect(Duration::from_secs(10)).timeout(Duration::from_secs(180)).redirects(0).build()
}

fn finish(r: Result<ureq::Response, ureq::Error>, max: usize) -> Result<Resp, E> {
    match r {
        Ok(resp) => {
            let status = resp.status();
            let mut body = Vec::new();
            resp.into_reader().take(max as u64 + 1).read_to_end(&mut body).map_err(|e| (502, e.to_string()))?;
            if body.len() > max { return Err((502, "Google sent a response that is too large".into())); }
            Ok(Resp { status, body })
        }
        Err(ureq::Error::Status(code, resp)) => {
            let mut body = Vec::new();
            let _ = resp.into_reader().take(65536).read_to_end(&mut body);
            Ok(Resp { status: code, body })
        }
        Err(ureq::Error::Transport(t)) => Err((502, format!("Cannot reach Google: {}", t.kind()))),
    }
}

fn google_message(r: &Resp) -> String {
    let v: Value = serde_json::from_slice(&r.body).unwrap_or(Value::Null);
    let m = v["error_description"].as_str().or_else(|| v["error"]["message"].as_str()).or_else(|| v["error"].as_str()).map(String::from)
        .unwrap_or_else(|| String::from_utf8_lossy(&r.body).to_string());
    short(&m)
}

fn token_post(form: &[(&str, &str)]) -> Result<Value, E> {
    let r = finish(agent().post(&token_base()).send_form(form), 1024 * 1024)?;
    let v: Value = serde_json::from_slice(&r.body).unwrap_or(Value::Null);
    if r.status / 100 != 2 { return Err((502, format!("Google sign-in failed: {}", google_message(&r)))); }
    Ok(v)
}

fn access_token(dir: &Path) -> Result<String, E> {
    let (id, secret, _) = creds(dir)?;
    let refresh = refresh_token(dir)?;
    let v = token_post(&[("client_id", id.as_str()), ("client_secret", secret.as_str()), ("refresh_token", refresh.as_str()), ("grant_type", "refresh_token")])
        .map_err(|(c, m)| (c, format!("{}. Reconnect Google Drive in Settings.", m)))?;
    v["access_token"].as_str().map(String::from).ok_or((502, "Google did not return an access token. Reconnect Google Drive in Settings.".into()))
}

fn gcall(dir: &Path, method: &str, url: &str, ctype: Option<&str>, body: Option<&[u8]>, max: usize) -> Result<Resp, E> {
    let token = access_token(dir)?;
    let req = agent().request(method, url).set("Authorization", &format!("Bearer {}", token));
    let r = match (ctype, body) {
        (Some(ct), Some(b)) => finish(req.set("Content-Type", ct).send_bytes(b), max)?,
        _ => finish(req.call(), max)?,
    };
    if r.status / 100 != 2 { return Err((502, format!("Google Drive error {}: {}", r.status, google_message(&r)))); }
    Ok(r)
}

fn json_of(r: &Resp) -> Value { serde_json::from_slice(&r.body).unwrap_or(Value::Null) }

// ---------- Drive operations ----------
fn query(pairs: &[(&str, &str)]) -> String { pairs.iter().map(|(k, v)| format!("{}={}", k, enc(v))).collect::<Vec<_>>().join("&") }

fn ensure_folder(dir: &Path) -> Result<String, E> {
    let mut st = load_state(dir);
    if let Some(id) = st["folderId"].as_str().filter(|s| !s.is_empty()) { return Ok(id.to_string()); }
    let (_, _, name) = creds(dir)?;
    let q = format!("name='{}' and mimeType='application/vnd.google-apps.folder' and trashed=false", name.replace('\\', "\\\\").replace('\'', "\\'"));
    let found = json_of(&gcall(dir, "GET", &format!("{}/files?{}", api_base(), query(&[("q", q.as_str()), ("fields", "files(id,name)")])), None, None, 1 << 20)?);
    let id = match found["files"][0]["id"].as_str() {
        Some(i) => i.to_string(),
        None => {
            let body = json!({"name": name, "mimeType": "application/vnd.google-apps.folder"}).to_string();
            let c = json_of(&gcall(dir, "POST", &format!("{}/files?fields=id", api_base()), Some("application/json"), Some(body.as_bytes()), 1 << 20)?);
            c["id"].as_str().ok_or((502, "Google Drive did not create the backup folder".to_string()))?.to_string()
        }
    };
    st["folderId"] = json!(id);
    save_state(dir, &st).map_err(|e| (500, e))?;
    Ok(id)
}

fn list_files(dir: &Path) -> Result<Vec<Value>, E> {
    let folder = ensure_folder(dir)?;
    let q = format!("'{}' in parents and trashed=false", folder);
    let url = format!("{}/files?{}", api_base(), query(&[("q", q.as_str()), ("orderBy", "createdTime desc"), ("pageSize", "100"), ("fields", "files(id,name,size,createdTime)")]));
    let j = json_of(&gcall(dir, "GET", &url, None, None, 4 << 20)?);
    Ok(j["files"].as_array().cloned().unwrap_or_default().into_iter().filter(|f| f["name"].as_str().map(|n| n.starts_with("papergrid-backup-")).unwrap_or(false)).collect())
}

fn upload(dir: &Path, name: &str, data: &[u8], keep: usize) -> Result<Value, E> {
    let folder = ensure_folder(dir)?;
    let boundary = format!("pg{}", rand_hex(8).map_err(|e| (500, e))?);
    let meta = json!({"name": name, "parents": [folder], "mimeType": "application/gzip"}).to_string();
    let mut body = Vec::new();
    body.extend_from_slice(format!("--{b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{m}\r\n--{b}\r\nContent-Type: application/gzip\r\n\r\n", b = boundary, m = meta).as_bytes());
    body.extend_from_slice(data);
    body.extend_from_slice(format!("\r\n--{}--", boundary).as_bytes());
    let url = format!("{}/files?uploadType=multipart&fields=id,name,size", upload_base());
    let file = json_of(&gcall(dir, "POST", &url, Some(&format!("multipart/related; boundary={}", boundary)), Some(&body), 1 << 20)?);
    // Retention is best effort and only ever touches PaperGrid backup names inside the backup folder.
    if let Ok(all) = list_files(dir) {
        for f in all.iter().skip(keep.max(1)) {
            if let Some(id) = f["id"].as_str().filter(|i| valid_id(i)) { let _ = gcall(dir, "DELETE", &format!("{}/files/{}", api_base(), id), None, None, 1 << 16); }
        }
    }
    Ok(json!({"id": file["id"], "name": name, "bytes": data.len()}))
}

fn valid_id(s: &str) -> bool { (6..=200).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') }

fn set_status(dir: &Path, result: &Result<Value, E>) {
    let mut st = load_state(dir);
    // Only a connected account has a state file: a failed attempt must not make the app look connected.
    if st["refresh"].as_str().unwrap_or("").is_empty() { return; }
    match result {
        Ok(_) => { st["lastBackupAt"] = json!(now_iso()); st["lastBackupEpoch"] = json!(epoch_now()); st["lastError"] = Value::Null; }
        Err((_, m)) => { st["lastError"] = json!(short(m)); }
    }
    let _ = save_state(dir, &st);
}

// ---------- sign-in ----------
fn auth_url(dir: &Path, port: u16) -> Result<Value, E> {
    let (id, _, _) = creds(dir)?;
    let state = rand_hex(16).map_err(|e| (500, e))?;
    let verifier = b64url(&hex_bytes(&rand_hex(32).map_err(|e| (500, e))?));
    let challenge = b64url(&Sha256::digest(verifier.as_bytes()));
    let redirect = format!("http://127.0.0.1:{}/api/drive/callback", port);
    {
        let mut p = PENDING.lock().map_err(|_| (500, "internal error".to_string()))?;
        p.retain(|x| x.at.elapsed() < STATE_TTL);
        while p.len() >= MAX_PENDING { p.remove(0); }
        p.push(Pending { state: state.clone(), verifier, redirect: redirect.clone(), at: Instant::now() });
    }
    let q = query(&[("client_id", id.as_str()), ("redirect_uri", redirect.as_str()), ("response_type", "code"), ("scope", SCOPE), ("access_type", "offline"), ("prompt", "consent"),
        ("state", state.as_str()), ("code_challenge", challenge.as_str()), ("code_challenge_method", "S256")]);
    Ok(json!({"url": format!("{}?{}", auth_base(), q)}))
}

fn hex_bytes(h: &str) -> Vec<u8> { (0..h.len() / 2).filter_map(|i| u8::from_str_radix(&h[i * 2..i * 2 + 2], 16).ok()).collect() }

fn page(title: &str, msg: &str) -> String {
    format!("<!doctype html><meta charset=\"utf-8\"><title>PaperGrid</title><body style=\"font-family:system-ui;max-width:520px;margin:15vh auto;padding:0 20px\"><h2>{}</h2><p>{}</p>", esc(title), esc(msg))
}

/// The loopback redirect from Google. No service token: the one-time state is the credential.
pub fn callback(dir: &Path, params: &[(String, String)]) -> (u16, String) {
    let get = |k: &str| params.iter().find(|(a, _)| a == k).map(|(_, v)| v.as_str()).unwrap_or("");
    let fail = |code: u16, m: &str| (code, page("Google Drive was not connected", m));
    {
        let mut b = match BAD.lock() { Ok(b) => b, Err(_) => return fail(500, "Internal error.") };
        let fresh = b.map(|(t, _)| t.elapsed() < Duration::from_secs(60)).unwrap_or(false);
        if !fresh { *b = None; }
        if b.map(|(_, n)| n >= 10).unwrap_or(false) { return fail(429, "Too many attempts. Wait a minute and start again from Settings."); }
    }
    let state = get("state");
    let pending = {
        let mut p = match PENDING.lock() { Ok(p) => p, Err(_) => return fail(500, "Internal error.") };
        p.retain(|x| x.at.elapsed() < STATE_TTL);
        let hit = p.iter().position(|x| crate::library::constant_eq(x.state.as_bytes(), state.as_bytes()));
        hit.map(|i| p.remove(i))
    };
    let Some(pending) = pending else {
        if let Ok(mut b) = BAD.lock() { let n = b.map(|(t, n)| if t.elapsed() < Duration::from_secs(60) { n } else { 0 }).unwrap_or(0); *b = Some((b.map(|(t, _)| t).unwrap_or_else(Instant::now), n + 1)); }
        return fail(400, "This sign-in link expired or was already used. Start the connection again from Settings.");
    };
    if !get("error").is_empty() { return fail(200, "Google did not allow the connection."); }
    let code = get("code");
    if code.is_empty() { return fail(400, "Google sent no code. Start the connection again from Settings."); }
    let result = (|| -> Result<(), E> {
        let (id, secret, _) = creds(dir)?;
        let v = token_post(&[("code", code), ("client_id", id.as_str()), ("client_secret", secret.as_str()), ("redirect_uri", pending.redirect.as_str()), ("grant_type", "authorization_code"), ("code_verifier", pending.verifier.as_str())])?;
        let rt = v["refresh_token"].as_str().filter(|s| !s.is_empty()).ok_or((502, "Google did not return a refresh token. Try connecting again.".to_string()))?;
        let mut st = load_state(dir);
        st["refresh"] = json!(protect(rt).map_err(|e| (500, e))?);
        st["folderId"] = json!("");
        st["lastError"] = Value::Null;
        save_state(dir, &st).map_err(|e| (500, e))
    })();
    match result {
        Ok(()) => { crate::native_ops::applog(dir, "audit", "drive", "google drive connected", None); (200, page("Google Drive connected", "You can close this tab and go back to PaperGrid.")) }
        Err((c, m)) => { crate::native_ops::applog(dir, "warn", "drive", "google drive connection failed", None); fail(if c == 400 { 400 } else { 502 }, &m) }
    }
}

// ---------- routes ----------
fn out(r: Result<Value, E>) -> (u16, Out) {
    match r { Ok(v) => (200, Out::Json(v)), Err((c, m)) => (c, Out::Json(json!({"error": m}))) }
}

pub fn handle(c: &mut Ctx, method: &str, path: &str, body: &[u8]) -> Option<(u16, Out)> {
    let dir = c.lib.dir().to_path_buf();
    match (method, path) {
        ("POST", "/api/drive/auth-url") => Some(out(auth_url(&dir, c.port))),
        ("GET", "/api/backup/drive/list") => Some(out(list_files(&dir).map(|f| json!({"files": f})))),
        ("POST", "/api/backup/drive") => {
            let settings = c.parity.settings().ok();
            let keep = settings.as_ref().and_then(|s| s["settings"]["backup"]["keep"].as_u64()).unwrap_or(14).max(1) as usize;
            let include_text = settings.as_ref().map(|s| s["settings"]["backup"]["includeText"] != false).unwrap_or(true);
            let r = (|| -> Result<Value, E> {
                if refresh_token(&dir).is_err() { return Err((400, "Google Drive is not connected yet".into())); }
                let bundle = crate::native_ops::build_bundle(c, include_text).map_err(|e| (500, e))?;
                let gz = crate::native_ops::gzip(bundle.to_string().as_bytes()).map_err(|e| (500, e.to_string()))?;
                upload(&dir, &crate::native_ops::file_name(), &gz, keep)
            })();
            set_status(&dir, &r);
            crate::native_ops::applog(&dir, if r.is_ok() { "audit" } else { "warn" }, "drive", if r.is_ok() { "drive backup uploaded" } else { "drive backup failed" }, None);
            Some(out(r))
        }
        ("POST", "/api/backup/restore-drive") => {
            let b: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
            let id = b["fileId"].as_str().unwrap_or("");
            if !valid_id(id) { return Some(out(Err((400, "fileId required".into())))); }
            let mode = b["mode"].as_str().unwrap_or("all").to_string();
            let got = gcall(&dir, "GET", &format!("{}/files/{}?alt=media", api_base(), id), None, None, crate::native_ops::BACKUP_LIMIT);
            match got {
                Err(e) => Some(out(Err(e))),
                Ok(r) => Some(crate::native_ops::restore_buf(c, &dir, &r.body, &mode)),
            }
        }
        _ => None,
    }
}

// ---------- worker: Google calls never run on the service loop ----------
enum Job {
    Upload { req: Option<Request>, name: String, gz: Vec<u8>, keep: usize },
    List { req: Request },
    Download { req: Request, id: String, mode: String },
    Callback { req: Request, params: Vec<(String, String)> },
}
struct Done { req: Request, buf: Vec<u8>, mode: String }

fn reply(req: Request, code: u16, ctype: &str, body: Vec<u8>, extra: &[(&str, &str)]) {
    let mut r = Response::from_data(body).with_status_code(StatusCode(code));
    for (k, v) in [("Content-Type", ctype), ("Cache-Control", "no-store"), ("X-Content-Type-Options", "nosniff")].iter().chain(extra.iter()) {
        if let Ok(h) = Header::from_bytes(*k, *v) { r = r.with_header(h); }
    }
    let _ = req.respond(r);
}

fn reply_out(req: Request, r: (u16, Out)) {
    match r.1 {
        Out::Json(v) => reply(req, r.0, "application/json; charset=utf-8", v.to_string().into_bytes(), &[]),
        _ => reply(req, 500, "application/json; charset=utf-8", br#"{"error":"internal error"}"#.to_vec(), &[]),
    }
}

fn work(dir: PathBuf, rx: Receiver<Job>, done: Sender<Done>, hub: crate::native_boot::Hub, auto_inflight: Arc<AtomicBool>) {
    for job in rx {
        match job {
            Job::Upload { req, name, gz, keep } => {
                let r = upload(&dir, &name, &gz, keep);
                set_status(&dir, &r);
                crate::native_ops::applog(&dir, if r.is_ok() { "audit" } else { "warn" }, "drive", if r.is_ok() { "drive backup uploaded" } else { "drive backup failed" }, None);
                match req {
                    Some(req) => reply_out(req, out(r)),
                    None => auto_inflight.store(false, Ordering::SeqCst),
                }
            }
            Job::List { req } => reply_out(req, out(list_files(&dir).map(|f| json!({"files": f})))),
            Job::Download { req, id, mode } => {
                match gcall(&dir, "GET", &format!("{}/files/{}?alt=media", api_base(), id), None, None, crate::native_ops::BACKUP_LIMIT) {
                    Ok(r) => { let _ = done.send(Done { req, buf: r.body, mode }); }
                    Err(e) => reply_out(req, out(Err(e))),
                }
            }
            Job::Callback { req, params } => {
                let (code, html) = callback(&dir, &params);
                if code == 200 { hub.broadcast("drive", &json!({"connected": true})); }
                reply(req, code, "text/html; charset=utf-8", html.into_bytes(), &[("Referrer-Policy", "no-referrer"), ("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")]);
            }
        }
    }
}

pub struct Worker {
    tx: Sender<Job>,
    done: Receiver<Done>,
    pub auto_every: Duration,
    auto_retry: Duration,
    last_check: Instant,
    last_try: Option<Instant>,
    auto_inflight: Arc<AtomicBool>,
}

pub fn claims(method: &str, path: &str) -> bool {
    matches!((method, path), ("POST", "/api/drive/auth-url") | ("POST", "/api/backup/drive") | ("GET", "/api/backup/drive/list") | ("POST", "/api/backup/restore-drive"))
}

impl Worker {
    pub fn new(dir: &Path, hub: crate::native_boot::Hub) -> Worker {
        let (tx, rx) = channel();
        let (dtx, drx) = channel();
        let inflight = Arc::new(AtomicBool::new(false));
        let (d, f) = (dir.to_path_buf(), inflight.clone());
        std::thread::spawn(move || work(d, rx, dtx, hub, f));
        Worker { tx, done: drx, auto_every: Duration::from_secs(60), auto_retry: Duration::from_secs(900), last_check: Instant::now(), last_try: None, auto_inflight: inflight }
    }

    fn bundle(c: &Ctx) -> Result<(Vec<u8>, usize), E> {
        let settings = c.parity.settings().ok();
        let keep = settings.as_ref().and_then(|s| s["settings"]["backup"]["keep"].as_u64()).unwrap_or(14).max(1) as usize;
        let include_text = settings.as_ref().map(|s| s["settings"]["backup"]["includeText"] != false).unwrap_or(true);
        let bundle = crate::native_ops::build_bundle(c, include_text).map_err(|e| (500, e))?;
        let gz = crate::native_ops::gzip(bundle.to_string().as_bytes()).map_err(|e| (500, e.to_string()))?;
        Ok((gz, keep))
    }

    /// Answer a claimed Drive route. Local work happens here; every Google call is queued for the worker thread,
    /// which answers the request itself, so a slow Google never stalls the service.
    pub fn serve(&mut self, req: Request, method: &str, path: &str, body: &[u8], c: &mut Ctx) -> &'static str {
        let dir = c.lib.dir().to_path_buf();
        match (method, path) {
            ("POST", "/api/drive/auth-url") => reply_out(req, out(auth_url(&dir, c.port))),
            ("GET", "/api/backup/drive/list") => { let _ = self.tx.send(Job::List { req }); }
            ("POST", "/api/backup/drive") => {
                if refresh_token(&dir).is_err() { reply_out(req, out(Err((400, "Google Drive is not connected yet".into())))); return "drive"; }
                match Self::bundle(c) {
                    Ok((gz, keep)) => { let _ = self.tx.send(Job::Upload { req: Some(req), name: crate::native_ops::file_name(), gz, keep }); }
                    Err(e) => reply_out(req, out(Err(e))),
                }
            }
            ("POST", "/api/backup/restore-drive") => {
                let b: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
                let id = b["fileId"].as_str().unwrap_or("").to_string();
                if !valid_id(&id) { reply_out(req, out(Err((400, "fileId required".into())))); return "drive"; }
                let _ = self.tx.send(Job::Download { req, id, mode: b["mode"].as_str().unwrap_or("all").to_string() });
            }
            _ => reply_out(req, out(Err((404, "not found".into())))),
        }
        "drive"
    }

    /// Google's loopback redirect: no service token, the one-time state is the credential. Handled on the worker.
    pub fn callback(&mut self, req: Request, params: Vec<(String, String)>) { let _ = self.tx.send(Job::Callback { req, params }); }

    /// Called every loop turn: restores downloaded backups (they need the store) and starts the scheduled backup.
    pub fn pump(&mut self, c: &mut Ctx) {
        let dir = c.lib.dir().to_path_buf();
        while let Ok(d) = self.done.try_recv() {
            let r = crate::native_ops::restore_buf(c, &dir, &d.buf, &d.mode);
            reply_out(d.req, r);
        }
        if self.last_check.elapsed() < self.auto_every || self.auto_inflight.load(Ordering::SeqCst) { return; }
        self.last_check = Instant::now();
        if self.last_try.map(|t| t.elapsed() < self.auto_retry).unwrap_or(false) { return; }
        let Ok(s) = c.parity.settings() else { return };
        if s["settings"]["drive"]["auto"] != true || s["settings"]["drive"]["connected"] != true { return; }
        let every = s["settings"]["backup"]["everyHours"].as_u64().unwrap_or(24).max(1) * 3600;
        let last = load_state(&dir)["lastBackupEpoch"].as_u64().unwrap_or(0);
        if epoch_now().saturating_sub(last) < every { return; }
        self.last_try = Some(Instant::now());
        match Self::bundle(c) {
            Ok((gz, keep)) => { self.auto_inflight.store(true, Ordering::SeqCst); let _ = self.tx.send(Job::Upload { req: None, name: crate::native_ops::file_name(), gz, keep }); }
            Err((_, m)) => crate::native_ops::applog(&dir, "warn", "drive", "scheduled drive backup could not start", Some(json!({"error": short(&m)}))),
        }
    }
}

/// Used by the settings code: the connected flag, and the removal on disconnect.
#[allow(dead_code)]
pub fn disconnect(dir: &Path) { let _ = fs::remove_file(state_file(dir)); }

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_parity::Parity;
    use crate::storage::Storage;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    // The mock Google endpoints are process-wide environment variables, so the two flows take turns.
    static ENV: Mutex<()> = Mutex::new(());
    fn tmp(n: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pg-drive-{}-{}-{}", n, std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&d).unwrap(); d
    }

    #[derive(Default)]
    struct Mock { files: Vec<(String, String, Vec<u8>)>, seen: Vec<String>, deleted: Vec<String>, folders: u32 }

    fn form(body: &str) -> HashMap<String, String> { form_urlencoded::parse(body.as_bytes()).into_owned().collect() }

    fn serve_mock(m: Arc<Mutex<Mock>>) -> u16 {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        std::thread::spawn(move || {
            for mut req in server.incoming_requests() {
                let url = req.url().to_string();
                let method = req.method().as_str().to_string();
                let auth = req.headers().iter().find(|h| h.field.equiv("Authorization")).map(|h| h.value.as_str().to_string()).unwrap_or_default();
                let mut body = Vec::new();
                let _ = req.as_reader().read_to_end(&mut body);
                let (path, qs) = url.split_once('?').unwrap_or((url.as_str(), ""));
                let q: HashMap<String, String> = form(qs);
                let mut g = m.lock().unwrap();
                g.seen.push(format!("{} {}", method, path));
                let (code, resp): (u16, Vec<u8>) = if path == "/token" {
                    let f = form(&String::from_utf8_lossy(&body));
                    if f.get("grant_type").map(|s| s.as_str()) == Some("authorization_code") {
                        if f.get("code").map(|s| s.as_str()) == Some("good") && f.get("code_verifier").map(|v| v.len() >= 40).unwrap_or(false) && f.get("client_secret").map(|s| s.as_str()) == Some("CSEC-1") {
                            (200, br#"{"access_token":"AT1","refresh_token":"RT-SECRET-1"}"#.to_vec())
                        } else { (400, br#"{"error":"invalid_grant","error_description":"bad code"}"#.to_vec()) }
                    } else if f.get("refresh_token").map(|s| s.as_str()) == Some("RT-SECRET-1") {
                        (200, br#"{"access_token":"AT2"}"#.to_vec())
                    } else { (400, br#"{"error":"invalid_grant"}"#.to_vec()) }
                } else if auth != "Bearer AT2" {
                    (401, br#"{"error":{"message":"bad bearer"}}"#.to_vec())
                } else if method == "GET" && path == "/drive/files" {
                    if q.get("q").map(|s| s.contains("vnd.google-apps.folder")).unwrap_or(false) { (200, br#"{"files":[]}"#.to_vec()) }
                    else {
                        let list: Vec<Value> = g.files.iter().rev().map(|(id, n, d)| json!({"id": id, "name": n, "size": d.len().to_string(), "createdTime": "2026-01-01T00:00:00Z"})).collect();
                        (200, json!({"files": list}).to_string().into_bytes())
                    }
                } else if method == "POST" && path == "/drive/files" { g.folders += 1; (200, br#"{"id":"folder-1"}"#.to_vec()) }
                else if method == "POST" && path == "/upload/files" {
                    let text = String::from_utf8_lossy(&body).to_string();
                    let name = text.split("\"name\":\"").nth(1).and_then(|s| s.split('"').next()).unwrap_or("x").to_string();
                    let start = text.find("\r\n\r\n").and_then(|i| text[i + 4..].find("\r\n\r\n").map(|j| i + 4 + j + 4)).unwrap_or(0);
                    let marker = body.windows(6).rposition(|w| w == b"\r\n--pg").unwrap_or(body.len());
                    let id = format!("file-{}", g.files.len() + 1);
                    g.files.push((id.clone(), name.clone(), body[start..marker].to_vec()));
                    (200, json!({"id": id, "name": name}).to_string().into_bytes())
                } else if method == "GET" && path.starts_with("/drive/files/") {
                    let id = path.rsplit('/').next().unwrap_or("");
                    match g.files.iter().find(|(i, _, _)| i == id) { Some((_, _, d)) => (200, d.clone()), None => (404, b"{}".to_vec()) }
                } else if method == "DELETE" && path.starts_with("/drive/files/") {
                    let id = path.rsplit('/').next().unwrap_or("").to_string();
                    g.files.retain(|(i, _, _)| *i != id); g.deleted.push(id);
                    (204, Vec::new())
                } else { (404, b"{}".to_vec()) };
                drop(g);
                let _ = req.respond(tiny_http::Response::from_data(resp).with_status_code(tiny_http::StatusCode(code)));
            }
        });
        port
    }

    fn param(url: &str, key: &str) -> String {
        form(url.split_once('?').unwrap().1).get(key).cloned().unwrap_or_default()
    }

    #[test]
    fn drive_flow_against_a_mock_google() {
        let _env = ENV.lock().unwrap_or_else(|e| e.into_inner());
        let mock = Arc::new(Mutex::new(Mock::default()));
        let mp = serve_mock(mock.clone());
        std::env::set_var("PAPERGRID_GOOGLE_AUTH", format!("http://127.0.0.1:{}/auth", mp));
        std::env::set_var("PAPERGRID_GOOGLE_TOKEN", format!("http://127.0.0.1:{}/token", mp));
        std::env::set_var("PAPERGRID_GOOGLE_API", format!("http://127.0.0.1:{}/drive", mp));
        std::env::set_var("PAPERGRID_GOOGLE_UPLOAD", format!("http://127.0.0.1:{}/upload", mp));
        let dir = tmp("flow");
        let mut lib = Storage::open(&dir, true).unwrap();
        let mut parity = Parity::open(&dir).unwrap();
        let roots: Vec<PathBuf> = Vec::new();
        let mut c = Ctx { lib: &mut lib, parity: &mut parity, roots: &roots, port: 4321 };
        // Not configured, then not connected.
        assert_eq!(handle(&mut c, "POST", "/api/drive/auth-url", b"").unwrap().0, 400);
        c.parity.patch_settings(&json!({"drive": {"clientId": "cid-1", "clientSecret": "CSEC-1", "folderName": "PG Test"}}), None).unwrap();
        c.parity.patch_settings(&json!({"backup": {"keep": 1}}), None).unwrap();
        assert_eq!(handle(&mut c, "POST", "/api/backup/drive", b"").unwrap().0, 400);
        // Sign-in link carries a state, PKCE and the loopback redirect.
        let url = match handle(&mut c, "POST", "/api/drive/auth-url", b"").unwrap().1 { Out::Json(v) => v["url"].as_str().unwrap().to_string(), _ => panic!() };
        assert!(url.starts_with(&format!("http://127.0.0.1:{}/auth?", mp)));
        let state = param(&url, "state");
        assert_eq!(state.len(), 32);
        assert_eq!(param(&url, "code_challenge_method"), "S256");
        assert_eq!(param(&url, "redirect_uri"), "http://127.0.0.1:4321/api/drive/callback");
        // A callback with the wrong state is refused and stores nothing.
        let bad = callback(&dir, &[("code".into(), "good".into()), ("state".into(), "nope".into())]);
        assert_eq!(bad.0, 400);
        assert!(!state_file(&dir).exists());
        // The right state works once.
        let ok = callback(&dir, &[("code".into(), "good".into()), ("state".into(), state.clone())]);
        assert_eq!(ok.0, 200, "{}", ok.1);
        assert!(state_file(&dir).exists());
        assert_eq!(callback(&dir, &[("code".into(), "good".into()), ("state".into(), state)]).0, 400);
        let stored = fs::read_to_string(state_file(&dir)).unwrap();
        #[cfg(windows)]
        assert!(!stored.contains("RT-SECRET-1") && stored.contains("dpapi:"));
        let _ = stored;
        // Settings never show the token or the client secret.
        let shown = c.parity.settings().unwrap().to_string();
        assert!(!shown.contains("RT-SECRET-1") && !shown.contains("CSEC-1"));
        assert!(shown.contains("\"connected\":true"));
        // Backup uploads a bundle without secrets, twice, and keeps only the newest.
        let first = handle(&mut c, "POST", "/api/backup/drive", b"").unwrap();
        assert_eq!(first.0, 200);
        std::thread::sleep(Duration::from_millis(1100));
        let second = match handle(&mut c, "POST", "/api/backup/drive", b"").unwrap() { (200, Out::Json(v)) => v, other => panic!("{}", other.0) };
        assert!(second["name"].as_str().unwrap().starts_with("papergrid-backup-"));
        {
            let g = mock.lock().unwrap();
            assert_eq!(g.folders, 1);
            assert_eq!(g.files.len(), 1, "retention keeps one");
            assert_eq!(g.deleted.len(), 1);
            let raw = crate::native_ops::gunzip_or_raw(&g.files[0].2).unwrap();
            let text = String::from_utf8_lossy(&raw);
            assert!(text.contains("papergrid-backup") && !text.contains("RT-SECRET-1") && !text.contains("CSEC-1"));
        }
        let list = match handle(&mut c, "GET", "/api/backup/drive/list", b"").unwrap().1 { Out::Json(v) => v, _ => panic!() };
        assert_eq!(list["files"].as_array().unwrap().len(), 1);
        let id = list["files"][0]["id"].as_str().unwrap().to_string();
        let restored = handle(&mut c, "POST", "/api/backup/restore-drive", json!({"fileId": id, "mode": "schema"}).to_string().as_bytes()).unwrap();
        assert_eq!(restored.0, 200);
        assert_eq!(handle(&mut c, "POST", "/api/backup/restore-drive", br#"{"fileId":"../x"}"#).unwrap().0, 400);
        // Nothing sensitive reached the log.
        let log = fs::read_to_string(dir.join("logs").join("papergrid.log")).unwrap_or_default();
        assert!(!log.contains("RT-SECRET-1") && !log.contains("AT2") && !log.contains("CSEC-1"));
        // The refresh token is in no log, no response and no file other than the state file (which holds it protected).
        fn walk(d: &Path, out: &mut Vec<PathBuf>) { if let Ok(rd) = fs::read_dir(d) { for e in rd.flatten() { let p = e.path(); if p.is_dir() { walk(&p, out); } else { out.push(p); } } } }
        let mut files = Vec::new(); walk(&dir, &mut files);
        assert!(files.len() > 3);
        for f in files.iter().filter(|f| !f.ends_with("drive-auth.json")) {
            // Files the service holds locked on Windows (database, queue lock) cannot be read; the rest are all checked.
            let Ok(bytes) = fs::read(f) else { continue };
            assert!(!bytes.windows(11).any(|w| w == b"RT-SECRET-1"), "token found in {}", f.display());
        }
        for text in [&url, &ok.1, &bad.1, &shown] { assert!(!text.contains("RT-SECRET-1")); }
        for r in [&first, &restored] { if let Out::Json(v) = &r.1 { assert!(!v.to_string().contains("RT-SECRET-1")); } }
        assert!(!list.to_string().contains("RT-SECRET-1"));
        // Disconnect removes the stored sign-in.
        disconnect(&dir);
        assert_eq!(handle(&mut c, "POST", "/api/backup/drive", b"").unwrap().0, 400);
    }

    #[test]
    fn worker_answers_off_the_loop_and_runs_the_scheduled_backup() {
        let _env = ENV.lock().unwrap_or_else(|e| e.into_inner());
        let mock = Arc::new(Mutex::new(Mock::default()));
        let mp = serve_mock(mock.clone());
        std::env::set_var("PAPERGRID_GOOGLE_AUTH", format!("http://127.0.0.1:{}/auth", mp));
        std::env::set_var("PAPERGRID_GOOGLE_TOKEN", format!("http://127.0.0.1:{}/token", mp));
        std::env::set_var("PAPERGRID_GOOGLE_API", format!("http://127.0.0.1:{}/drive", mp));
        std::env::set_var("PAPERGRID_GOOGLE_UPLOAD", format!("http://127.0.0.1:{}/upload", mp));
        let dir = tmp("worker");
        let mut lib = Storage::open(&dir, true).unwrap();
        let mut parity = Parity::open(&dir).unwrap();
        let roots: Vec<PathBuf> = Vec::new();
        parity.patch_settings(&json!({"drive": {"clientId": "cid-1", "clientSecret": "CSEC-1", "folderName": "PG Test"}}), None).unwrap();
        // Connect through the same callback code the worker runs.
        let mut c = Ctx { lib: &mut lib, parity: &mut parity, roots: &roots, port: 4321 };
        let url = match handle(&mut c, "POST", "/api/drive/auth-url", b"").unwrap().1 { Out::Json(v) => v["url"].as_str().unwrap().to_string(), _ => panic!() };
        assert_eq!(callback(&dir, &[("code".into(), "good".into()), ("state".into(), param(&url, "state"))]).0, 200);
        let hub = crate::native_boot::Hub::new();
        let mut w = Worker::new(&dir, hub);
        w.auto_every = Duration::from_millis(50);
        // A slow Google must not stop the loop: the mock stalls nothing here, but the requests are answered by the worker.
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let sp = server.server_addr().to_ip().unwrap().port();
        let client = std::thread::spawn(move || {
            let base = format!("http://127.0.0.1:{}", sp);
            let a = ureq::get(&format!("{}/api/backup/drive/list", base)).call().unwrap().into_string().unwrap();
            let b = ureq::post(&format!("{}/api/backup/drive", base)).send_string("").unwrap().into_string().unwrap();
            (a, b)
        });
        let mut seen = 0;
        let t0 = Instant::now();
        while !client.is_finished() && t0.elapsed() < Duration::from_secs(30) {
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_millis(50)) {
                let (m, p) = (req.method().as_str().to_string(), req.url().to_string());
                assert!(claims(&m, &p));
                w.serve(req, &m, &p, b"", &mut c);
                seen += 1;
            }
            w.pump(&mut c);
        }
        assert_eq!(seen, 2);
        let (list, up) = client.join().unwrap();
        assert!(list.contains("files"));
        assert!(serde_json::from_str::<Value>(&up).unwrap()["name"].as_str().unwrap().starts_with("papergrid-backup-"));
        // Scheduled backup: auto on, never backed up before, so the pump queues one without any request.
        c.parity.patch_settings(&json!({"drive": {"auto": true}}), None).unwrap();
        let before = mock.lock().unwrap().seen.iter().filter(|x| x.starts_with("POST /upload")).count();
        // The manual backup above recorded a fresh time, so wipe it to make the scheduled one due.
        let mut st = load_state(&dir); st["lastBackupEpoch"] = json!(0); save_state(&dir, &st).unwrap();
        let t1 = Instant::now();
        loop {
            w.pump(&mut c);
            let now = mock.lock().unwrap().seen.iter().filter(|x| x.starts_with("POST /upload")).count();
            if now > before { break; }
            assert!(t1.elapsed() < Duration::from_secs(30), "no scheduled backup");
            std::thread::sleep(Duration::from_millis(50));
        }
        std::thread::sleep(Duration::from_millis(500));
        assert!(load_state(&dir)["lastBackupEpoch"].as_u64().unwrap() > 0);
        // Due again only after everyHours: no second upload now.
        let count = mock.lock().unwrap().seen.iter().filter(|x| x.starts_with("POST /upload")).count();
        for _ in 0..10 { w.pump(&mut c); std::thread::sleep(Duration::from_millis(60)); }
        assert_eq!(mock.lock().unwrap().seen.iter().filter(|x| x.starts_with("POST /upload")).count(), count);
    }

    #[test]
    fn stored_token_round_trips() {
        let s = protect("RT-ROUND").unwrap();
        assert!(!s.contains("RT-ROUND") || s.starts_with("plain:"));
        assert_eq!(unprotect(&s).unwrap(), "RT-ROUND");
    }
}
