//! Starts the embedded Rust core service and forwards UI requests to it with the bearer token.
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

pub fn quiet(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    { cmd.creation_flags(0x0800_0000); }
    cmd
}

/// Writes the embedded core next to the library the first time, named by size so upgrades replace it.
pub fn extract_core(root: &Path) -> Result<PathBuf, String> {
    if crate::assets::CORE.is_empty() { return Err("this build has no embedded core".into()); }
    let dir = root.join("bin");
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create {}: {}", dir.display(), e))?;
    let name = format!("pgcore-{}.exe", crate::assets::CORE.len());
    let target = dir.join(&name);
    if fs::metadata(&target).map(|m| m.len()).unwrap_or(0) == crate::assets::CORE.len() as u64 { return Ok(target); }
    let tmp = dir.join(format!("{}.part", name));
    fs::write(&tmp, crate::assets::CORE).map_err(|e| format!("cannot write the core: {}", e))?;
    #[cfg(unix)]
    { use std::os::unix::fs::PermissionsExt; let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o755)); }
    fs::rename(&tmp, &target).map_err(|e| format!("cannot place the core: {}", e))?;
    Ok(target)
}

pub struct Service { pub child: Child, pub addr: String, token: String, _stdin: Option<std::process::ChildStdin> }

fn make_token(root: &Path) -> Result<(String, PathBuf), String> {
    let mut b = [0u8; 32];
    getrandom::getrandom(&mut b).map_err(|e| format!("no random source: {}", e))?;
    let token: String = b.iter().map(|x| format!("{:02x}", x)).collect();
    let dir = root.join("run");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let file = dir.join("token");
    fs::write(&file, &token).map_err(|e| e.to_string())?;
    Ok((token, file))
}

pub fn start(core: &Path, library: &Path, root: &Path, roots: &[PathBuf]) -> Result<Service, String> {
    let (token, tfile) = make_token(root)?;
    let mut cmd = Command::new(core);
    cmd.arg("native-serve").arg("--data-dir").arg(library).arg("--token-file").arg(&tfile).arg("--port").arg("0").arg("--allow-write").arg("--exit-when-stdin-closes");
    for r in roots { cmd.arg("--root").arg(r); }
    // The core's own error output goes to a file, so a core that dies on start can be explained.
    let errlog = root.join("native-core.log");
    if fs::metadata(&errlog).map(|m| m.len() > 256 * 1024).unwrap_or(false) { let _ = fs::remove_file(&errlog); }
    let stderr = match fs::OpenOptions::new().create(true).append(true).open(&errlog) { Ok(f) => Stdio::from(f), Err(_) => Stdio::null() };
    let mut child = quiet(&mut cmd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(stderr)
        .spawn().map_err(|e| format!("cannot start the core: {}", e))?;
    let stdin = child.stdin.take();
    let out = child.stdout.take().ok_or("no core output")?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let _ = BufReader::new(out).read_line(&mut line);
        let _ = tx.send(line);
    });
    let line = match rx.recv_timeout(Duration::from_secs(60)) {
        Ok(l) => l,
        Err(_) => { let _ = child.kill(); return Err(format!("the core did not report an address within 60 seconds. {}", crate::diag::tail(&errlog, 600))); }
    };
    let v: serde_json::Value = match serde_json::from_str(line.trim()) {
        Ok(v) => v,
        Err(_) => { let _ = child.kill(); let _ = child.wait(); return Err(format!("the core exited early (antivirus blocking pgcore.exe, or another PaperGrid window open?). {}", crate::diag::tail(&errlog, 600))); }
    };
    let addr = v.get("address").and_then(|a| a.as_str()).ok_or("core gave no address")?.to_string();
    Ok(Service { child, addr, token, _stdin: stdin })
}

#[allow(dead_code)]
pub struct Reply { pub status: u16, pub content_type: String, pub body: Vec<u8> }

impl Service {
    /// Forward one request. The UI never sees the token, and no Origin header is sent.
    pub fn forward(&self, method: &str, target: &str, content_type: Option<&str>, body: &[u8]) -> Result<Reply, String> {
        if !(target.starts_with("/api/") || target == "/mcp") { return Err("path not forwarded".into()); }
        if method.is_empty() || !method.bytes().all(|b| b.is_ascii_uppercase()) { return Err("bad method".into()); }
        if target.bytes().any(|b| b <= 32 || b == 127) { return Err("bad path".into()); }
        let mut s = TcpStream::connect(&self.addr).map_err(|e| e.to_string())?;
        let _ = s.set_read_timeout(Some(Duration::from_secs(30)));
        let ct = content_type.filter(|c| !c.contains(['\r', '\n'])).unwrap_or("application/json");
        let head = format!("{} {} HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", method, target, self.addr, self.token, ct, body.len());
        s.write_all(head.as_bytes()).and_then(|_| s.write_all(body)).map_err(|e| e.to_string())?;
        let mut raw = Vec::new();
        s.read_to_end(&mut raw).map_err(|e| e.to_string())?;
        let split = raw.windows(4).position(|w| w == b"\r\n\r\n").ok_or("bad response")?;
        let head = String::from_utf8_lossy(&raw[..split]).to_string();
        let status = head.lines().next().and_then(|l| l.split_whitespace().nth(1)).and_then(|c| c.parse().ok()).ok_or("bad status")?;
        let content_type = head.lines().skip(1).find_map(|l| { let (k, v) = l.split_once(':')?; if k.eq_ignore_ascii_case("content-type") { Some(v.trim().to_string()) } else { None } }).unwrap_or_else(|| "application/json".into());
        Ok(Reply { status, content_type, body: raw[split + 4..].to_vec() })
    }

    pub fn stop(&mut self) {
        let t = Instant::now();
        // The core has no quit route; it holds only a SQLite store with transactional writes.
        let _ = self.child.kill();
        while t.elapsed() < Duration::from_secs(5) { if let Ok(Some(_)) = self.child.try_wait() { return; } std::thread::sleep(Duration::from_millis(50)); }
        let _ = self.child.wait();
    }
}

/// Ends cores left running by an earlier window (named pgcore-<size>.exe, started from this app's own folder). An
/// orphan holds the library lock, so the next start says "already owned by another process". Returns how many it ended.
pub fn kill_orphan_cores() -> usize {
    if !cfg!(windows) { return 0; }
    let mut c = Command::new("tasklist");
    c.args(["/FO", "CSV", "/NH"]);
    let out = match quiet(&mut c).stdin(Stdio::null()).output() { Ok(o) => o, Err(_) => return 0 };
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    let mut n = 0;
    for line in text.lines() {
        let mut f = line.split("\",\"");
        let name = f.next().unwrap_or("").trim_start_matches('"').to_lowercase();
        let pid = f.next().unwrap_or("");
        if name.starts_with("pgcore-") && name.ends_with(".exe") && pid.chars().all(|c| c.is_ascii_digit()) && !pid.is_empty() {
            let mut k = Command::new("taskkill");
            k.args(["/F", "/PID", pid]);
            if quiet(&mut k).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().map(|s| s.success()).unwrap_or(false) { n += 1; }
        }
    }
    n
}
