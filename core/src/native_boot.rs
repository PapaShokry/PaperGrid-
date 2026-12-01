//! The payload the UI loads on start, the watched-folder list and the live event stream.
//!
//! The Node engine assembles these from its store; here they come from the same parity store the
//! other routes use, so the embedded UI sees the same shapes whichever engine answers it.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::native_parity::Parity;

/// A watched folder the service was started with. Folder identity is the path itself until the
/// storage layer owns the root list.
pub fn root_key(path: &Path) -> String {
    let resolved = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let raw = resolved.to_string_lossy().replace('\\', "/");
    let raw = raw.trim_start_matches("//?/");
    if cfg!(windows) { raw.to_lowercase() } else { raw.to_string() }
}

pub fn root_id(path: &Path) -> String {
    format!("root_{:x}", Sha256::digest(root_key(path).as_bytes()))
}

pub fn roots(paths: &[PathBuf]) -> Vec<Value> {
    paths.iter().map(|path| {
        let text = path.to_string_lossy().to_string();
        let label = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| text.clone());
        json!({"id": root_id(path), "path": text, "label": label, "addedAt": Value::Null,
            "lastScanAt": Value::Null, "fileCount": 0, "source": "command-line"})
    }).collect()
}

/// The start-up payload: settings without secrets, the schema, registries, rules, the current
/// counts and the watched folders. Fields the native engine does not implement yet are present
/// with honest empty values so the UI can render without special cases.
pub fn bootstrap(parity: &mut Parity, roots: &[Value], data_dir: &Path) -> Result<Value, Box<dyn std::error::Error>> {
    let view = parity.settings()?;
    let settings = view["settings"].clone();
    let docs = parity.documents()?;
    let stats = crate::native_query::stats(&docs);
    let fields = parity.fields()?["fields"].clone();
    let views = parity.views()?["views"].clone();
    let registries = parity.registries()?;
    let rules = parity.rules()?["rules"].clone();
    let ai_configured = settings["ai"]["enabled"].as_bool().unwrap_or(false)
        && view["secretsSet"]["ai.apiKey"].as_bool().unwrap_or(false);
    let platform = match std::env::consts::OS { "windows" => "win32", "macos" => "darwin", other => other };
    Ok(json!({
        "version": env!("CARGO_PKG_VERSION"),
        "engine": "rust",
        "dataDir": data_dir.to_string_lossy(),
        "platform": platform,
        "settings": settings,
        "roots": roots,
        "fields": fields,
        "views": views,
        "tags": registries["tags"],
        "correspondents": registries["correspondents"],
        "docTypes": registries["docTypes"],
        "stats": stats,
        "rules": rules,
        "charts": [],
        "webhooks": [],
        "reminderCount": 0,
        "engines": {},
        "aiConfigured": ai_configured,
        "embedStats": {"enabled": false, "model": Value::Null, "documents": 0, "chunks": 0, "pending": 0, "queued": 0},
        "jobs": []
    }))
}

/// The live event stream. Each browser tab holds a channel; a failed write or a dropped reader
/// ends that tab's thread, so a closed tab never keeps a slot.
#[derive(Clone)]
pub struct Hub {
    clients: Arc<Mutex<Vec<mpsc::Sender<String>>>>,
}

impl Hub {
    pub fn new() -> Self { Hub { clients: Arc::new(Mutex::new(Vec::new())) } }

    pub fn subscribe(&self) -> mpsc::Receiver<String> {
        let (tx, rx) = mpsc::channel();
        if let Ok(mut list) = self.clients.lock() { list.push(tx); }
        rx
    }

    /// Send one event to every open tab, dropping the ones whose reader has gone.
    pub fn broadcast(&self, event: &str, data: &Value) {
        let frame = format!("event: {event}\ndata: {data}\n\n");
        let mut list = match self.clients.lock() { Ok(list) => list, Err(_) => return };
        list.retain(|client| client.send(frame.clone()).is_ok());
    }
}

/// Write frames to one subscribed tab until its socket fails or it stops answering.
pub fn stream(mut socket: Box<dyn tiny_http::ReadWrite + Send>, rx: mpsc::Receiver<String>) {
    if socket.write_all(b": connected\n\n").and_then(|_| socket.flush()).is_err() { return; }
    loop {
        match rx.recv_timeout(std::time::Duration::from_secs(15)) {
            Ok(frame) => {
                if socket.write_all(frame.as_bytes()).and_then(|_| socket.flush()).is_err() { return; }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if socket.write_all(b": keep-alive\n\n").and_then(|_| socket.flush()).is_err() { return; }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => return,
        }
    }
}

/// The job record the UI shows in its status bar. A scan is the only job the native service runs.
pub fn scan_job(status: &str, scan: &Value, error: Option<&str>) -> Value {
    let done = scan["files"].as_u64().unwrap_or(0);
    json!({
        "id": format!("job_{:x}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)),
        "type": "scan",
        "label": "Scan",
        "status": status,
        "done": done,
        "total": done,
        "error": error.map(|e| json!(e)).unwrap_or(Value::Null),
        "result": scan
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roots_carry_stable_ids_and_a_label() {
        let dir = std::env::temp_dir().join(format!("pg-boot-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("Documents")).unwrap();
        let paths = vec![dir.join("Documents")];
        let first = roots(&paths);
        let second = roots(&paths);
        assert_eq!(first, second, "the same folder keeps its id");
        assert_eq!(first[0]["label"], json!("Documents"));
        assert_eq!(first[0]["id"], json!(root_id(&paths[0])));
        assert!(first[0]["id"].as_str().unwrap().starts_with("root_"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_broadcast_reaches_every_subscriber_and_drops_closed_ones() {
        let hub = Hub::new();
        let first = hub.subscribe();
        let second = hub.subscribe();
        hub.broadcast("job", &json!({"id": "job_1", "status": "done"}));
        assert!(first.recv().unwrap().contains("event: job"));
        assert!(second.recv().unwrap().contains("event: job"));
        drop(first);
        hub.broadcast("job", &json!({"id": "job_2"}));
        assert!(second.recv().unwrap().contains("job_2"));
        assert_eq!(hub.clients.lock().unwrap().len(), 1, "the closed tab is forgotten");
    }
}
