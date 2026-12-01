//! Automatic background text extraction for the native service.
//!
//! A scan only records inventory: it marks new or changed files `textSource: "pending"` and moves
//! on, so the scan stays fast. This queue picks those files up afterwards and extracts them one
//! at a time through `Storage::extract`, throttled to one file per service pass, so even a large
//! folder never stalls the UI behind extraction work. Libraries past `AUTO_EXTRACT_MAX_FILES`
//! files are not extracted automatically; extraction there runs when the user asks for it
//! (POST /api/docs/<id>/extract).
//!
//! All writes go through `Storage::extract`: the native library lock admits exactly one writable
//! Storage per data directory, so a second writer thread cannot commit on its own. OCR and the
//! other model jobs still run through the model queue afterwards; extraction only prepares text.
use rusqlite::{Connection, OpenFlags};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::time::{Duration, Instant};

type R<T> = Result<T, Box<dyn std::error::Error>>;

/// Libraries larger than this are not extracted automatically: the scan must stay fast, and a
/// first pass over a huge folder would queue hours of extraction nobody asked for.
pub const AUTO_EXTRACT_MAX_FILES: u64 = 5000;
/// Bound on queued paths, so a freshly scanned library cannot grow memory without limit.
const MAX_QUEUE: usize = 1000;
/// Extractions are at least this far apart, keeping the service loop responsive between files.
const MIN_INTERVAL: Duration = Duration::from_millis(100);
/// A file that keeps failing (binary content, a transient lock) is retried at most this many
/// times per content version, then left alone until the file changes again.
const MAX_ATTEMPTS: u32 = 3;
/// Longest the loop waits on one PDF during automatic extraction.
const AUTO_PDF_WAIT_SECS: u64 = 15;

/// Child-process limit for one automatic extraction (PAPERGRID_AUTO_EXTRACT_WAIT_SECS overrides it for tests).
fn auto_wait_secs() -> u64 {
    std::env::var("PAPERGRID_AUTO_EXTRACT_WAIT_SECS").ok().and_then(|v| v.parse::<u64>().ok()).unwrap_or(AUTO_PDF_WAIT_SECS).clamp(1, 120)
}

fn child_exe() -> Option<std::path::PathBuf> {
    std::env::current_exe().ok().filter(|e| e.file_stem().and_then(|s| s.to_str()).map(|s| s.starts_with("pgcore")).unwrap_or(false))
}

struct OnDemand {
    req: tiny_http::Request,
    id: String,
    path: String,
    rx: std::sync::mpsc::Receiver<Result<serde_json::Value, String>>,
}

fn on_demand_reply(lib: &crate::storage::Storage, id: &str, outcome: Result<(), String>) -> (u16, serde_json::Value) {
    use serde_json::json;
    match outcome {
        Ok(()) => match lib.document(id) {
            Ok(d) => (200, json!({"ok":true,"document":d["document"],"revision":d["revision"],"textLen":d["document"]["textLen"],"textSource":d["document"]["textSource"]})),
            Err(_) => (200, json!({"ok":true})),
        },
        Err(e) => (422, json!({"ok":false,"error":e})),
    }
}

struct Item {
    path: String,
    size: u64,
    mtime: u64,
}

/// Extensions the native extractors (plain text plus rich PDF/Office) can read.
fn extractable(ext: &str) -> bool {
    crate::rich_extract::supported(ext)
        || ["txt", "md", "csv", "tsv", "json", "xml", "html", "htm", "log"].contains(&ext)
}

/// Documents the last scan left unextracted (new or changed content, still present, not trashed,
/// not online-only), in stable path order.
fn pending_extracts(dir: &Path) -> R<Vec<Item>> {
    let c = Connection::open_with_flags(dir.join("library.sqlite"), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    c.busy_timeout(Duration::from_secs(3))?;
    let mut s = c.prepare(
        "SELECT json_extract(json,'$.path'), json_extract(json,'$.size'), json_extract(json,'$.mtime'), json_extract(json,'$.ext') \
         FROM live_documents WHERE json_extract(json,'$.textSource')='pending' \
         AND COALESCE(json_extract(json,'$.missing'),0)!=1 AND COALESCE(json_extract(json,'$.trashed'),0)!=1 \
         AND COALESCE(json_extract(json,'$.cloudOnly'),0)!=1 ORDER BY path_key",
    )?;
    let rows = s
        .query_map([], |r| {
            Ok((
                r.get::<_, Option<String>>(0)?,
                r.get::<_, Option<u64>>(1)?,
                r.get::<_, Option<u64>>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows
        .into_iter()
        .filter_map(|(p, size, mtime, ext)| {
            let p = p.filter(|p| !p.is_empty())?;
            if !extractable(&ext.unwrap_or_default()) {
                return None;
            }
            Some(Item { path: p, size: size.unwrap_or(0), mtime: mtime.unwrap_or(0) })
        })
        .collect())
}

pub struct Pending {
    queue: VecDeque<Item>,
    queued: HashSet<String>,
    /// path -> ((size, mtime), attempts): failures parked until the content changes again.
    attempts: HashMap<String, ((u64, u64), u32)>,
    last: Option<Instant>,
    /// User-requested extractions of PDF/Office files: the HTTP request waits here while the child
    /// parses, so the loop stays free; the reply goes out when the result is committed.
    on_demand: Vec<OnDemand>,
    inflight: Option<(Item, std::sync::mpsc::Receiver<Result<serde_json::Value, String>>)>,
}

impl Pending {
    pub fn new() -> Self {
        Self { queue: VecDeque::new(), queued: HashSet::new(), attempts: HashMap::new(), last: None, on_demand: Vec::new(), inflight: None }
    }

    /// Call after every successful scan. `files` is the scan's total file count, which feeds the
    /// automatic-extraction size gate.
    pub fn kick(&mut self, dir: &Path, files: u64) {
        if files > AUTO_EXTRACT_MAX_FILES {
            return;
        }
        let Ok(rows) = pending_extracts(dir) else { return };
        for item in rows {
            if self.queue.len() >= MAX_QUEUE {
                break;
            }
            if self.queued.contains(&item.path) || self.inflight.as_ref().map(|(i, _)| i.path == item.path).unwrap_or(false) {
                continue;
            }
            let parked = self
                .attempts
                .get(&item.path)
                .map(|(sig, n)| *sig == (item.size, item.mtime) && *n >= MAX_ATTEMPTS)
                .unwrap_or(false);
            if parked {
                continue;
            }
            self.queued.insert(item.path.clone());
            self.queue.push_back(item);
        }
    }

    /// Advance extraction by at most one small step per loop pass. Plain text is read and committed
    /// directly. PDF and Office files are parsed in a killable child process on a helper thread; the
    /// loop only commits the finished result, so a bad file never blocks HTTP, the UI or the watcher.
    pub fn step(&mut self, lib: &mut crate::storage::Storage) {
        let mut i = 0;
        while i < self.on_demand.len() {
            let done = match self.on_demand[i].rx.try_recv() {
                Ok(r) => Some(r),
                Err(std::sync::mpsc::TryRecvError::Empty) => None,
                Err(_) => Some(Err("extraction helper stopped".to_string())),
            };
            let Some(result) = done else { i += 1; continue };
            let job = self.on_demand.remove(i);
            let outcome = match result {
                Ok(value) => {
                    crate::rich_extract::set_prepared(&job.path, value);
                    let o = lib.extract(Path::new(&job.path)).map(|_| ()).map_err(|e| e.to_string());
                    crate::rich_extract::clear_prepared();
                    o
                }
                Err(e) => Err(e),
            };
            let (code, body) = on_demand_reply(lib, &job.id, outcome);
            let _ = job.req.respond(tiny_http::Response::from_string(body.to_string()).with_status_code(tiny_http::StatusCode(code))
                .with_header(tiny_http::Header::from_bytes("Content-Type", "application/json; charset=utf-8").unwrap()));
        }
        if let Some((item, rx)) = self.inflight.take() {
            match rx.try_recv() {
                Ok(Ok(value)) => {
                    crate::rich_extract::set_prepared(&item.path, value);
                    let outcome = lib.extract(Path::new(&item.path));
                    crate::rich_extract::clear_prepared();
                    self.finish(lib, item, outcome.map(|_| ()));
                }
                Ok(Err(e)) => self.finish(lib, item, Err(e.into())),
                Err(std::sync::mpsc::TryRecvError::Empty) => self.inflight = Some((item, rx)),
                Err(_) => self.finish(lib, item, Err("extraction helper stopped".into())),
            }
            return;
        }
        if self.queue.is_empty() || self.last.map(|t| t.elapsed() < MIN_INTERVAL).unwrap_or(false) {
            return;
        }
        let Some(item) = self.queue.pop_front() else { return };
        self.queued.remove(&item.path);
        let ext = Path::new(&item.path).extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
        let exe = std::env::current_exe().ok().filter(|e| e.file_stem().and_then(|s| s.to_str()).map(|s| s.starts_with("pgcore")).unwrap_or(false));
        if let (true, Some(exe)) = (crate::rich_extract::supported(&ext), exe) {
            let (tx, rx) = std::sync::mpsc::channel();
            let (path, secs) = (item.path.clone(), auto_wait_secs());
            let spawned = std::thread::Builder::new().name("extract-child".into()).spawn(move || { let _ = tx.send(crate::rich_extract::extract_in_child(&exe, &path, secs).map_err(|e| e.to_string())); });
            match spawned {
                Ok(_) => self.inflight = Some((item, rx)),
                Err(e) => self.finish(lib, item, Err(e.into())),
            }
            return;
        }
        let outcome = lib.extract(Path::new(&item.path));
        self.finish(lib, item, outcome.map(|_| ()));
    }

    /// True when a user-requested extraction of this file should run in a killable child (PDF/Office,
    /// running as pgcore, room in the on-demand list). Everything else is extracted inline.
    pub fn can_defer(&self, path: &str) -> bool {
        let ext = Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
        crate::rich_extract::supported(&ext) && self.on_demand.len() < 8 && child_exe().is_some()
    }

    /// Hands the request to a child (90 s limit) and keeps it until the result is committed.
    pub fn defer_on_demand(&mut self, req: tiny_http::Request, id: &str, path: &str) {
        let Some(exe) = child_exe() else { let _ = req.respond(tiny_http::Response::from_string("{\"error\":\"extraction unavailable\"}").with_status_code(tiny_http::StatusCode(503))); return };
        let (tx, rx) = std::sync::mpsc::channel();
        let p = path.to_string();
        if std::thread::Builder::new().name("extract-child".into()).spawn(move || { let _ = tx.send(crate::rich_extract::extract_in_child(&exe, &p, 90).map_err(|e| e.to_string())); }).is_err() {
            let _ = req.respond(tiny_http::Response::from_string("{\"error\":\"extraction unavailable\"}").with_status_code(tiny_http::StatusCode(503)));
            return;
        }
        self.on_demand.push(OnDemand { req, id: id.to_string(), path: path.to_string(), rx });
    }

    fn finish(&mut self, lib: &mut crate::storage::Storage, item: Item, outcome: Result<(), Box<dyn std::error::Error>>) {
        self.last = Some(Instant::now());
        match outcome {
            Ok(()) => {
                self.attempts.remove(&item.path);
            }
            Err(e) => {
                let entry = self.attempts.entry(item.path.clone()).or_insert(((item.size, item.mtime), 0));
                if entry.0 == (item.size, item.mtime) {
                    entry.1 += 1;
                } else {
                    *entry = ((item.size, item.mtime), 1);
                }
                // A timed-out file is parked at once: retrying would only start another runaway parse.
                if e.to_string().contains("timed out") {
                    entry.1 = MAX_ATTEMPTS;
                }
                let _ = lib.log("extract-failed", 422);
                eprintln!("Text extraction failed for {}: {e}", item.path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::Storage;
    use std::path::PathBuf;

    fn stamp() -> String {
        format!("{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos())
    }

    fn library(tag: &str) -> (PathBuf, PathBuf, PathBuf) {
        let s = stamp();
        let dir = std::env::temp_dir().join(format!("pg-extractq-{tag}-{s}"));
        let root = std::env::temp_dir().join(format!("pg-extractq-{tag}-{s}-docs"));
        let legacy = std::env::temp_dir().join(format!("pg-extractq-{tag}-{s}-legacy"));
        for d in [&dir, &root, &legacy] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::fs::write(legacy.join("db.json"), r#"{"version":1,"documents":[]}"#).unwrap();
        (dir, root, legacy)
    }

    fn text_source(lib: &Storage, name: &str) -> String {
        let docs = lib.search("", 0, 50).unwrap();
        let d = docs["documents"].as_array().unwrap().iter().find(|d| d["document"]["name"].as_str() == Some(name)).unwrap();
        d["document"]["textSource"].as_str().unwrap_or("").to_string()
    }

    #[test]
    fn scanned_text_files_are_extracted_one_at_a_time_and_become_searchable() {
        let (dir, root, legacy) = library("basic");
        std::fs::write(root.join("meter.txt"), "عداد الكهرباء الذكي يقرأ شهريا").unwrap();
        std::fs::write(root.join("warranty.txt"), "warranty terms and conditions").unwrap();
        let mut lib = Storage::open(&dir, true).unwrap();
        lib.import(&legacy).unwrap();
        lib.add_root(&root, None).unwrap();
        let scan = lib.scan_roots().unwrap();
        assert_eq!(text_source(&lib, "meter.txt"), "pending", "a scan leaves new text pending");
        let mut q = Pending::new();
        q.kick(&dir, scan["files"].as_u64().unwrap());
        assert_eq!(q.queue.len(), 2);
        q.step(&mut lib);
        assert_eq!(q.queue.len(), 1, "one file per step");
        let left = q.queue.front().unwrap().path.clone();
        q.step(&mut lib);
        assert_eq!(q.queue.len(), 1, "steps are throttled");
        q.last = None;
        q.step(&mut lib);
        assert!(q.queue.is_empty(), "{left} extracted on the next pass");
        assert_eq!(text_source(&lib, "meter.txt"), "native-text");
        assert_eq!(text_source(&lib, "warranty.txt"), "native-text");
        let hits = lib.text_search("الكهرباء", 10).unwrap();
        assert_eq!(hits["hits"].as_array().unwrap().len(), 1, "extracted Arabic text is searchable");
        drop(lib);
        for d in [&dir, &root, &legacy] {
            let _ = std::fs::remove_dir_all(d);
        }
    }

    #[test]
    fn the_size_gate_skips_large_libraries_and_failures_are_parked() {
        let (dir, root, legacy) = library("gate");
        std::fs::write(root.join("note.txt"), "ordinary note text").unwrap();
        // A .txt with NUL bytes is extractable by extension but fails to decode.
        std::fs::write(root.join("bad.txt"), [0x61, 0x00, 0x62]).unwrap();
        let mut lib = Storage::open(&dir, true).unwrap();
        lib.import(&legacy).unwrap();
        lib.add_root(&root, None).unwrap();
        let scan = lib.scan_roots().unwrap();
        let mut q = Pending::new();
        q.kick(&dir, AUTO_EXTRACT_MAX_FILES + 1);
        assert!(q.queue.is_empty(), "libraries past the gate are not auto-extracted");
        q.kick(&dir, scan["files"].as_u64().unwrap());
        assert_eq!(q.queue.len(), 2);
        for _ in 0..MAX_ATTEMPTS {
            q.last = None;
            q.step(&mut lib);
            q.last = None;
            q.step(&mut lib);
            assert!(q.queue.is_empty());
            q.kick(&dir, scan["files"].as_u64().unwrap());
        }
        assert_eq!(text_source(&lib, "note.txt"), "native-text");
        assert_eq!(text_source(&lib, "bad.txt"), "pending");
        assert_eq!(q.queue.len(), 0, "after enough failures the file is parked until it changes");
        assert_eq!(q.attempts.values().map(|(_, n)| *n).max(), Some(MAX_ATTEMPTS));
        // The POST route path still works on demand for a parked file's sibling.
        lib.extract(&root.join("note.txt")).unwrap();
        drop(lib);
        for d in [&dir, &root, &legacy] {
            let _ = std::fs::remove_dir_all(d);
        }
    }
}
