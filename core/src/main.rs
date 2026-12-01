//! PaperGrid core. Scans folders, keeps a compact on-disk index (one JSON line per file),
//! searches it with Arabic-aware normalisation by streaming the file (no big in-memory copy),
//! and serves the same data to AI agents over stdio MCP.
mod index;
mod library;
mod storage;
mod snapshot;
mod native_scan;
mod native_parity;
mod native_ops;
mod native_drive;
mod native_rules;
mod native_parity_http;
mod native_query;
mod native_boot;
mod native_apps;
mod native_webhooks;
mod native_naming;
mod native_system;
mod native_docs;
mod native_files;
mod native_fileops;
mod native_extract;
mod extract_queue;
mod rich_extract;
mod model_queue;
mod model_apply;
mod native_models;
mod native_index;
mod native_service;
mod native_mcp;
mod native_remote;
mod native_log;
mod mcp;
mod norm;
mod scan;

use std::path::PathBuf;

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

fn usage() -> ! {
    eprintln!("pgcore scan --root DIR [--root DIR...] --index FILE\npgcore search --index FILE [--limit N] QUERY...\npgcore dups --index FILE\npgcore status --index FILE\npgcore mcp --index FILE\npgcore library-status --data-dir DIR\npgcore library-search --data-dir DIR --query TEXT\npgcore library-serve --data-dir DIR --token-file FILE [--port N]\npgcore parity-settings|parity-fields|parity-views|parity-rules|parity-registries --data-dir DIR\npgcore files-rename|files-move|files-trash|files-restore --root DIR --path FILE");
    std::process::exit(2);
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = match args.first() { Some(c) => c.as_str(), None => usage() };
    if cmd.starts_with("queue-") {
        match model_queue::run_cli(&args) {
            Ok(v) => println!("{}", v),
            Err(e) => { eprintln!("Model queue: {}", e); std::process::exit(1); }
        }
        return;
    }
    if cmd == "extract-rich" {
        // pgcore extract-rich --file PATH : builds an inventory-style record from the file and extracts PDF/Office text.
        let result = (|| -> Result<serde_json::Value, Box<dyn std::error::Error>> {
            let f = arg(&args, "--file").ok_or("--file required")?;
            // Test hook: lets the service tests prove a stuck parser is killed. Never set in production.
            if std::env::var("PAPERGRID_TEST_EXTRACT_HANG").as_deref() == Ok("1") { std::thread::sleep(std::time::Duration::from_secs(120)); }
            let md = std::fs::symlink_metadata(&f)?;
            let mtime = md.modified()?.duration_since(std::time::UNIX_EPOCH)?.as_millis() as u64;
            rich_extract::extract(&serde_json::json!({"path": f, "size": md.len(), "mtime": mtime}))
        })();
        match result { Ok(v) => println!("{}", v), Err(e) => { eprintln!("Rich extraction: {}", e); std::process::exit(1); } }
        return;
    }
    if cmd.starts_with("snapshot-") {
        match snapshot::run(&args) {
            Ok(v) => println!("{}", v),
            Err(e) => { eprintln!("Library snapshot: {}", e); std::process::exit(1); }
        }
        return;
    }
    if cmd.starts_with("parity-") {
        match native_parity::run(&args) {
            Ok(v) => println!("{}", v),
            Err(e) => { eprintln!("Parity store: {}", e); std::process::exit(1); }
        }
        return;
    }
    if cmd.starts_with("files-") {
        match native_files::run(&args) {
            Ok(v) => println!("{}", v),
            Err(e) => { eprintln!("File action: {}", e); std::process::exit(1); }
        }
        return;
    }
    if cmd.starts_with("native-") {
        match storage::run(&args) {
            Ok(v) => { if !v.is_null() { println!("{}", v); } },
            Err(e) => { eprintln!("Native storage: {}", e); std::process::exit(1); }
        }
        return;
    }
    if cmd == "library-status" || cmd == "library-search" || cmd == "library-serve" {
        let dir = match arg(&args, "--data-dir") { Some(d) => PathBuf::from(d), None => usage() };
        let result = (|| -> Result<(), String> {
            let lib = library::Library::open(&dir)?;
            match cmd {
                "library-status" => println!("{}", lib.status()),
                "library-search" => println!("{}", lib.search(&arg(&args, "--query").unwrap_or_default(), 0, 200)),
                _ => {
                    let token = arg(&args, "--token-file").ok_or("--token-file required")?;
                    let port = arg(&args, "--port").unwrap_or_else(|| "0".into()).parse::<u16>().map_err(|_| "invalid port")?;
                    library::serve(lib, port, &PathBuf::from(token))?;
                }
            }
            Ok(())
        })();
        if let Err(e) = result { eprintln!("Rust library: {}", e); std::process::exit(1); }
        return;
    }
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
