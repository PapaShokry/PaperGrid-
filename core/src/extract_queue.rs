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
}

impl Pending {
    pub fn new() -> Self {
        Self { queue: VecDeque::new(), queued: HashSet::new(), attempts: HashMap::new(), last: None }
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
            if self.queued.contains(&item.path) {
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

    /// Extract at most one queued file, throttled to `MIN_INTERVAL` between files.
    pub fn step(&mut self, lib: &mut crate::storage::Storage) {
        if self.queue.is_empty() || self.last.map(|t| t.elapsed() < MIN_INTERVAL).unwrap_or(false) {
            return;
        }
        let Some(item) = self.queue.pop_front() else { return };
        self.queued.remove(&item.path);
        // Automatic extraction waits briefly on a PDF; a user-requested extract keeps the long limit.
        crate::rich_extract::set_pdf_wait_secs(AUTO_PDF_WAIT_SECS);
        let outcome = lib.extract(Path::new(&item.path));
        crate::rich_extract::set_pdf_wait_secs(90);
        // Spacing is measured from the end of one extraction to the start of the next, so a slow
        // file still leaves the loop quiet time before the next one begins.
        self.last = Some(Instant::now());
        match outcome {
            Ok(_) => {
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
                if e.to_string().contains("timed out") { if let Some(en) = self.attempts.get_mut(&item.path) { en.1 = MAX_ATTEMPTS; } }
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
