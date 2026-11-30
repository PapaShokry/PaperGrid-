//! The index is a text file with one JSON object per line. Reads stream it, so memory stays flat however big it grows.
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::Path;

use crate::norm::normalize;

pub fn for_each(path: &Path, mut f: impl FnMut(Value)) {
    let file = match File::open(path) { Ok(f) => f, Err(_) => return };
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        if line.is_empty() { continue; }
        if let Ok(v) = serde_json::from_str::<Value>(&line) { f(v); }
    }
}

pub fn write_all(path: &Path, docs: &[Value]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() { if !dir.as_os_str().is_empty() { fs::create_dir_all(dir)?; } }
    let tmp = path.with_extension("tmp");
    {
        let mut w = BufWriter::new(File::create(&tmp)?);
        for d in docs { writeln!(w, "{}", d)?; }
        w.flush()?;
    }
    fs::rename(&tmp, path)
}

pub fn search(path: &Path, query: &str, limit: usize) -> Vec<Value> {
    let q = normalize(query);
    let terms: Vec<&str> = q.split_whitespace().collect();
    if terms.is_empty() { return vec![]; }
    let mut hits: Vec<(i64, Value)> = Vec::new();
    for_each(path, |d| {
        if d["missing"].as_bool().unwrap_or(false) { return; }
        let name = d["nname"].as_str().unwrap_or("");
        let dir = d["ndir"].as_str().unwrap_or("");
        let text = d["ntext"].as_str().unwrap_or("");
        let mut score = 0i64;
        for t in &terms {
            let mut s = 0;
            if name.contains(t) { s += 10; if name.split_whitespace().any(|w| w == *t) { s += 5; } }
            if dir.contains(t) { s += 3; }
            if text.contains(t) { s += 2; }
            if s == 0 { return; }
            score += s;
        }
        hits.push((score, json!({ "path": d["path"], "name": d["name"], "size": d["size"], "score": score, "snippet": snippet(&d["text"], &terms) })));
    });
    hits.sort_by(|a, b| b.0.cmp(&a.0));
    hits.into_iter().take(limit).map(|h| h.1).collect()
}

fn snippet(text: &Value, terms: &[&str]) -> String {
    let t = match text.as_str() { Some(t) if !t.is_empty() => t, _ => return String::new() };
    let lower = normalize(t);
    // normalize() keeps char count except where it deletes marks, so fall back to the start when offsets disagree
    let pos = terms.iter().filter_map(|x| lower.find(x)).min().unwrap_or(0);
    let chars: Vec<char> = t.chars().collect();
    let start = lower[..pos].chars().count().saturating_sub(40).min(chars.len());
    chars[start..].iter().take(160).collect::<String>().replace('\n', " ")
}

pub fn duplicates(path: &Path, limit: usize) -> Value {
    let mut by: HashMap<String, Vec<(String, u64)>> = HashMap::new();
    for_each(path, |d| {
        if d["missing"].as_bool().unwrap_or(false) { return; }
        let size = d["size"].as_u64().unwrap_or(0);
        if let (Some(h), Some(p)) = (d["sha256"].as_str(), d["path"].as_str()) {
            if size > 0 { by.entry(h.to_string()).or_default().push((p.to_string(), size)); }
        }
    });
    let mut groups: Vec<(u64, Value)> = by.into_values().filter(|v| v.len() > 1).map(|v| {
        let size = v[0].1;
        let wasted = size * (v.len() as u64 - 1);
        (wasted, json!({ "copies": v.len(), "size": size, "wasted": wasted, "files": v.iter().map(|x| x.0.clone()).collect::<Vec<_>>() }))
    }).collect();
    groups.sort_by(|a, b| b.0.cmp(&a.0));
    let total: u64 = groups.iter().map(|g| g.0).sum();
    json!({ "groups": groups.len(), "wastedBytes": total, "top": groups.into_iter().take(limit).map(|g| g.1).collect::<Vec<_>>() })
}

pub fn status(path: &Path) -> Value {
    let (mut docs, mut missing, mut bytes) = (0u64, 0u64, 0u64);
    for_each(path, |d| {
        if d["missing"].as_bool().unwrap_or(false) { missing += 1; } else { docs += 1; bytes += d["size"].as_u64().unwrap_or(0); }
    });
    json!({ "documents": docs, "missing": missing, "totalBytes": bytes, "index": path.to_string_lossy() })
}

pub fn list(path: &Path, contains: &str, limit: usize) -> Vec<Value> {
    let q = normalize(contains);
    let mut out = Vec::new();
    for_each(path, |d| {
        if out.len() >= limit || d["missing"].as_bool().unwrap_or(false) { return; }
        let hay = format!("{} {}", d["nname"].as_str().unwrap_or(""), d["ndir"].as_str().unwrap_or(""));
        if q.is_empty() || hay.contains(&q) { out.push(json!({ "path": d["path"], "name": d["name"], "size": d["size"] })); }
    });
    out
}
