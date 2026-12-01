// PaperGrid native: a WebView2 window over the embedded Rust core. No Node at runtime.
#![cfg_attr(windows, windows_subsystem = "windows")]
mod assets;
mod migrate;
mod pick;
mod service;
#[cfg(windows)]
mod gui;

use std::fs;
use std::path::{Path, PathBuf};

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn arg_value(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned()
}
fn local_app_data() -> PathBuf {
    if let Some(l) = std::env::var_os("LOCALAPPDATA") { return PathBuf::from(l); }
    if let Some(h) = std::env::var_os("HOME") { return PathBuf::from(h).join(".local").join("share"); }
    PathBuf::from(".")
}
pub fn fail(root: &Path, msg: &str) -> ! {
    let _ = fs::create_dir_all(root);
    let _ = fs::write(root.join("native-error.txt"), msg);
    std::process::exit(1);
}

/// Startup self test: extract core, migrate (or create) the library, start the service, read status through
/// the same forwarder the window uses, check the UI is embedded, stop. Writes native-selftest.json.
fn selftest(root: &Path, legacy: &Path) -> Result<serde_json::Value, String> {
    let exe = service::extract_core(root)?;
    let mig = migrate::ensure(&exe, legacy, root)?;
    let mut svc = service::start(&exe, &migrate::library_dir(root), root, &[])?;
    let res = (|| {
        let h = svc.forward("GET", "/api/health", None, b"")?;
        if h.status != 200 { return Err(format!("health returned {}", h.status)); }
        let s = svc.forward("GET", "/api/status", None, b"")?;
        if s.status != 200 { return Err(format!("status returned {}", s.status)); }
        let d = svc.forward("GET", "/api/docs?limit=1", None, b"")?;
        if d.status != 200 { return Err(format!("docs returned {}", d.status)); }
        if assets::find("/").is_none() { return Err("embedded UI missing".into()); }
        Ok(serde_json::json!({"ok": true, "native": VERSION, "migration": mig, "health": String::from_utf8_lossy(&h.body), "uiAssets": assets::ASSETS.len()}))
    })();
    svc.stop();
    res
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let root = arg_value(&args, "--native-dir").map(PathBuf::from).unwrap_or_else(|| local_app_data().join("PaperGrid-Native"));
    let legacy = arg_value(&args, "--legacy-dir").map(PathBuf::from).unwrap_or_else(|| local_app_data().join("PaperGrid"));
    if args.iter().any(|a| a == "--rollback") {
        match migrate::rollback(&root) { Ok(v) => { let _ = fs::write(root.join("native-rollback.json"), v.to_string()); return; } Err(e) => fail(&root, &e) }
    }
    if args.iter().any(|a| a == "--selftest") {
        match selftest(&root, &legacy) {
            Ok(v) => { let _ = fs::create_dir_all(&root); let _ = fs::write(root.join("native-selftest.json"), v.to_string()); return; }
            Err(e) => fail(&root, &format!("selftest failed: {}", e)),
        }
    }
    let exe = service::extract_core(&root).unwrap_or_else(|e| fail(&root, &e));
    if let Err(e) = migrate::ensure(&exe, &legacy, &root) { fail(&root, &e); }
    let roots: Vec<PathBuf> = args.iter().enumerate().filter(|(i, a)| a.as_str() == "--root" && i + 1 < args.len()).map(|(i, _)| PathBuf::from(&args[i + 1])).collect();
    let svc = service::start(&exe, &migrate::library_dir(&root), &root, &roots).unwrap_or_else(|e| fail(&root, &e));
    #[cfg(windows)]
    gui::run(svc, &root);
    #[cfg(not(windows))]
    { let _ = svc; fail(&root, "the window is Windows only"); }
}
