//! Folder scanner. Walks folders, skips noise, and hashes only files that are new or changed.
//! Hashing runs on a few threads. Files whose size and modified time match the index are never read.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Instant, UNIX_EPOCH};

use crate::index;
use crate::norm::normalize;

const SKIP_DIRS: [&str; 11] = ["node_modules", ".git", ".svn", ".hg", "$RECYCLE.BIN", "System Volume Information", ".papergrid-trash", "AppData", ".cache", "__pycache__", "venv"];
const TEXT_EXT: [&str; 10] = ["txt", "md", "csv", "json", "xml", "html", "htm", "log", "tsv", "rtf"];
const MAX_TEXT: usize = 200_000;

pub fn is_noise(name: &str) -> bool {
    let l = name.to_lowercase();
    name.starts_with("~$") || name.starts_with(".~lock") || l == "desktop.ini" || l == "thumbs.db" || l == ".ds_store"
        || l.ends_with(".tmp") || l.ends_with(".crdownload") || l.ends_with(".part")
}

struct Found { path: PathBuf, size: u64, mtime: u64 }

fn walk(root: &Path, out: &mut Vec<Found>) {
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let rd = match fs::read_dir(&dir) { Ok(r) => r, Err(_) => continue };
        for ent in rd.flatten() {
            let name = ent.file_name().to_string_lossy().to_string();
            let ft = match ent.file_type() { Ok(t) => t, Err(_) => continue };
            if ft.is_dir() {
                if SKIP_DIRS.contains(&name.as_str()) || name.starts_with(".papergrid") { continue; }
                stack.push(ent.path());
            } else if ft.is_file() && !is_noise(&name) {
                if let Ok(md) = ent.metadata() {
                    let mtime = md.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
                    out.push(Found { path: ent.path(), size: md.len(), mtime });
                }
            }
        }
    }
}

fn hash_and_text(path: &Path) -> (Option<String>, String) {
    let mut f = match File::open(path) { Ok(f) => f, Err(_) => return (None, String::new()) };
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    let is_text = TEXT_EXT.contains(&ext.as_str());
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    let mut text: Vec<u8> = Vec::new();
    loop {
        let n = match f.read(&mut buf) { Ok(0) => break, Ok(n) => n, Err(_) => return (None, String::new()) };
        hasher.update(&buf[..n]);
        if is_text && text.len() < MAX_TEXT { let take = (MAX_TEXT - text.len()).min(n); text.extend_from_slice(&buf[..take]); }
    }
    (Some(format!("{:x}", hasher.finalize())), String::from_utf8_lossy(&text).to_string())
}

fn make_doc(f: &Found, sha: Option<String>, text: String) -> Value {
    let name = f.path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let dir = f.path.parent().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
    json!({
        "path": f.path.to_string_lossy(), "name": name, "size": f.size, "mtime": f.mtime, "sha256": sha,
        "nname": normalize(&name), "ndir": normalize(&dir), "ntext": normalize(&text), "text": text, "missing": false
    })
}

pub fn run(roots: &[PathBuf], index_path: &Path) -> Result<Value, String> {
    let started = Instant::now();
    let mut old: HashMap<String, Value> = HashMap::new();
    index::for_each(index_path, |d| { if let Some(p) = d["path"].as_str() { old.insert(p.to_string(), d); } });
    let mut found = Vec::new();
    for r in roots {
        if !r.exists() { return Err(format!("folder not found: {}", r.display())); }
        walk(r, &mut found);
    }
    let seen: HashSet<String> = found.iter().map(|f| f.path.to_string_lossy().to_string()).collect();
    let (mut kept, mut todo) = (Vec::new(), Vec::new());
    for f in found {
        let key = f.path.to_string_lossy().to_string();
        match old.get(&key) {
            Some(d) if d["size"].as_u64() == Some(f.size) && d["mtime"].as_u64() == Some(f.mtime) && !d["missing"].as_bool().unwrap_or(false) => kept.push(d.clone()),
            _ => todo.push(f),
        }
    }
    let total_todo = todo.len();
    let queue = Arc::new(Mutex::new(todo));
    let done: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2).clamp(1, 4);
    let handles: Vec<_> = (0..threads).map(|_| {
        let (q, d) = (Arc::clone(&queue), Arc::clone(&done));
        std::thread::spawn(move || loop {
            let next = q.lock().unwrap().pop();
            match next {
                Some(f) => { let (sha, text) = hash_and_text(&f.path); let doc = make_doc(&f, sha, text); d.lock().unwrap().push(doc); }
                None => break,
            }
        })
    }).collect();
    for h in handles { let _ = h.join(); }
    let new_docs = Arc::try_unwrap(done).map(|m| m.into_inner().unwrap()).unwrap_or_default();
    let mut all = kept;
    let (mut added, mut updated) = (0, 0);
    for d in new_docs { if old.contains_key(d["path"].as_str().unwrap_or("")) { updated += 1 } else { added += 1 } all.push(d); }
    // files that vanished stay in the index only when they were not under a scanned root
    let mut missing = 0;
    for (p, d) in old {
        if seen.contains(&p) { continue; }
        let under = roots.iter().any(|r| Path::new(&p).starts_with(r));
        if under { missing += 1; } else { all.push(d); }
    }
    all.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    index::write_all(index_path, &all).map_err(|e| e.to_string())?;
    Ok(json!({ "files": all.len(), "added": added, "updated": updated, "unchanged": all.len() - added - updated, "removed": missing, "hashed": total_todo, "ms": started.elapsed().as_millis() as u64 }))
}
