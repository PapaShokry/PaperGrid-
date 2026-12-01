//! One window, one watcher.
//!
//! While the native app runs it holds `native.lock` (its pid) in its own data directory and, in the old 1.7.x
//! library folder, the two markers that app looks at: `native.lock` and a `server.json` that points at a small
//! health endpoint. The old app probes `/api/health` before it starts its engine; it gets `{"ok":true}`, attaches
//! to "the running engine" and opens that URL in a browser instead of starting a second watcher over the same
//! folders. Nothing in the old library is written except those two markers, and they are removed on exit.

use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

const PAGE: &str = "<!doctype html><meta charset=\"utf-8\"><title>PaperGrid</title>\
<body style=\"font-family:system-ui;margin:3rem;line-height:1.5\">\
<h1>PaperGrid is already open</h1>\
<p>The new PaperGrid window is running and owns the library. Close it before you open another window, so two \
watchers never run over the same folders.</p></body>";

fn marker(pid: u32) -> String {
    let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    format!("{{\"pid\":{},\"app\":\"papergrid-native\",\"at\":{}}}", pid, at)
}

fn read_pid(file: &Path) -> Option<u32> {
    let text = fs::read_to_string(file).ok()?;
    let t = text.trim();
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(t) { return v["pid"].as_u64().map(|p| p as u32); }
    t.parse().ok()
}

/// The pid recorded in `file`, when that process is still running.
pub fn live_owner(file: &Path) -> Option<u32> {
    let pid = read_pid(file)?;
    if crate::migrate::pid_alive(pid) { Some(pid) } else { None }
}

/// Refuse a second native window before anything else touches the library.
pub fn already_open(root: &Path) -> Option<String> {
    live_owner(&root.join("native.lock")).map(|pid| format!(
        "PaperGrid is already open (process {}). Close that window first: two watchers over the same folders are not allowed.",
        pid
    ))
}

/// One request to the health endpoint, the same probe the old app makes.
pub fn probe(port: u16) -> Result<String, String> {
    let mut s = TcpStream::connect(("127.0.0.1", port)).map_err(|e| e.to_string())?;
    let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
    s.write_all(b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&raw).to_string())
}

pub struct Guard {
    root_lock: PathBuf,
    legacy_lock: PathBuf,
    server_json: PathBuf,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
    pub port: u16,
}

impl Guard {
    /// Take the native lock, publish the old app's markers and answer its health probe until this is dropped.
    pub fn acquire(root: &Path, legacy: &Path) -> Result<Guard, String> {
        if let Some(msg) = already_open(root) { return Err(msg); }
        fs::create_dir_all(root).map_err(|e| format!("cannot prepare {}: {}", root.display(), e))?;
        let root_lock = root.join("native.lock");
        fs::write(&root_lock, marker(std::process::id())).map_err(|e| format!("cannot write {}: {}", root_lock.display(), e))?;
        let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| {
            let _ = fs::remove_file(&root_lock);
            format!("cannot listen for the old app's health probe: {}", e)
        })?;
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let thread = std::thread::spawn(move || {
            while !flag.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut s, _)) => {
                        let _ = s.set_read_timeout(Some(Duration::from_secs(2)));
                        let mut buf = [0u8; 2048];
                        let n = s.read(&mut buf).unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]).to_string();
                        let (kind, body) = if req.contains("/api/health") {
                            ("application/json", "{\"ok\":true,\"engine\":\"papergrid-native\",\"app\":\"papergrid-native\",\"readOnly\":true}".to_string())
                        } else {
                            ("text/html; charset=utf-8", PAGE.to_string())
                        };
                        let head = format!("HTTP/1.1 200 OK\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", kind, body.len());
                        let _ = s.write_all(head.as_bytes());
                        let _ = s.write_all(body.as_bytes());
                        let _ = s.flush();
                    }
                    Err(_) => std::thread::sleep(Duration::from_millis(100)),
                }
            }
        });
        // The old app's own markers. A 1.7.x window now attaches instead of starting a second watcher.
        let legacy_lock = legacy.join("native.lock");
        let server_json = legacy.join("server.json");
        if legacy.is_dir() {
            let _ = fs::write(&legacy_lock, marker(std::process::id()));
            let _ = fs::write(&server_json, format!("{{\"pid\":{},\"port\":{},\"app\":\"papergrid-native\"}}", std::process::id(), port));
        }
        Ok(Guard { root_lock, legacy_lock, server_json, stop, thread: Some(thread), port })
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() { let _ = t.join(); }
        let _ = fs::remove_file(&self.root_lock);
        let _ = fs::remove_file(&self.legacy_lock);
        // Only clear the old app's marker when it still points at this process.
        if read_pid(&self.server_json) == Some(std::process::id()) { let _ = fs::remove_file(&self.server_json); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn tmp(n: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pgi-{}-{}-{}", n, std::process::id(), std::process::id()));
        fs::create_dir_all(&d).unwrap();
        d
    }
    #[test]
    fn a_second_window_is_refused_and_the_markers_go_on_exit() {
        let base = tmp("guard");
        let root = base.join("native");
        let legacy = base.join("legacy");
        fs::create_dir_all(&legacy).unwrap();
        let g = Guard::acquire(&root, &legacy).unwrap();
        assert!(probe(g.port).unwrap().contains("\"ok\":true"));
        assert!(legacy.join("server.json").exists() && legacy.join("native.lock").exists());
        assert!(Guard::acquire(&root, &legacy).is_err());
        let port = g.port;
        drop(g);
        assert!(!root.join("native.lock").exists());
        assert!(!legacy.join("native.lock").exists());
        assert!(!legacy.join("server.json").exists());
        assert!(probe(port).is_err() || !probe(port).unwrap().contains("\"ok\":true"));
        let _ = fs::remove_dir_all(base);
    }
}
