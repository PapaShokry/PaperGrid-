//! PaperGrid core. Scans folders, keeps a compact on-disk index (one JSON line per file),
//! searches it with Arabic-aware normalisation by streaming the file (no big in-memory copy),
//! and serves the same data to AI agents over stdio MCP.
mod index;
mod mcp;
mod norm;
mod scan;

use std::path::PathBuf;

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

fn usage() -> ! {
    eprintln!("pgcore scan --root DIR [--root DIR...] --index FILE\npgcore search --index FILE [--limit N] QUERY...\npgcore dups --index FILE\npgcore status --index FILE\npgcore mcp --index FILE");
    std::process::exit(2);
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = match args.first() { Some(c) => c.as_str(), None => usage() };
    let index = match arg(&args, "--index") { Some(p) => PathBuf::from(p), None => usage() };
    match cmd {
        "scan" => {
            let roots: Vec<PathBuf> = args.iter().enumerate()
                .filter(|(i, a)| a.as_str() == "--root" && *i + 1 < args.len())
                .map(|(i, _)| PathBuf::from(&args[i + 1])).collect();
            if roots.is_empty() { usage(); }
            match scan::run(&roots, &index) {
                Ok(s) => println!("{}", s),
                Err(e) => { eprintln!("scan failed: {}", e); std::process::exit(1); }
            }
        }
        "search" => {
            let limit: usize = arg(&args, "--limit").and_then(|v| v.parse().ok()).unwrap_or(20);
            let mut words = Vec::new();
            let mut i = 1;
            while i < args.len() {
                if args[i] == "--index" || args[i] == "--limit" { i += 2; continue; }
                words.push(args[i].clone());
                i += 1;
            }
            let hits = index::search(&index, &words.join(" "), limit);
            println!("{}", serde_json::Value::Array(hits));
        }
        "dups" => println!("{}", index::duplicates(&index, 50)),
        "status" => println!("{}", index::status(&index)),
        "mcp" => mcp::serve(&index),
        _ => usage(),
    }
}
