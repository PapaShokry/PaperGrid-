// PaperGrid native: a WebView2 window over the embedded Rust core. No Node at runtime.
#![cfg_attr(windows, windows_subsystem = "windows")]
mod assets;
mod diag;
mod instance;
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
    diag::log(root, &format!("FAILED: {}", msg));
    diag::show_error(&format!("{}\n\nMore detail: {}", msg, root.join("native-startup.log").display()));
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
    let mut v = res?;
    // One window, one watcher: the guard answers the old app's probe, refuses a second window and clears its markers.
    let guard = instance::Guard::acquire(root, legacy)?;
    if !instance::probe(guard.port)?.contains("\"ok\":true") { return Err("the old app's health probe did not answer ok".into()); }
    if instance::Guard::acquire(root, legacy).is_ok() { return Err("a second native window was allowed to start".into()); }
    let port = guard.port;
    drop(guard);
    if root.join("native.lock").exists() { return Err("the native lock was left behind".into()); }
    if legacy.join("native.lock").exists() || legacy.join("server.json").exists() { return Err("the old app's markers were left behind".into()); }
    if instance::probe(port).map(|t| t.contains("\"ok\":true")).unwrap_or(false) { return Err("the health endpoint outlived the window".into()); }
    v["watcher"] = serde_json::json!({"healthProbe": true, "secondRefused": true, "markersCleared": true});
    Ok(v)
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let root = arg_value(&args, "--native-dir").map(PathBuf::from).unwrap_or_else(|| local_app_data().join("PaperGrid-Native"));
    let legacy = arg_value(&args, "--legacy-dir").map(PathBuf::from).unwrap_or_else(|| local_app_data().join("PaperGrid"));
    let quiet = args.iter().any(|a| a == "--selftest" || a == "--rollback" || a == "--instance");
    diag::init(&root, !quiet);
    diag::log(&root, &format!("start: PaperGrid native {} exe {:?} data {}", VERSION, std::env::current_exe().ok(), root.display()));
    if let Some(msg) = instance::already_open(&root) { fail(&root, &msg); }
    if args.iter().any(|a| a == "--rollback") {
        match migrate::rollback(&root) { Ok(v) => { let _ = fs::write(root.join("native-rollback.json"), v.to_string()); return; } Err(e) => fail(&root, &e) }
    }
    if args.iter().any(|a| a == "--selftest") {
        match selftest(&root, &legacy) {
            Ok(v) => { let _ = fs::create_dir_all(&root); let _ = fs::write(root.join("native-selftest.json"), v.to_string()); return; }
            Err(e) => fail(&root, &format!("selftest failed: {}", e)),
        }
    }
    // Test hook: hold the window's locks and health endpoint for a few seconds, so a proof run can check that a second
    // window is refused and that the old app attaches instead of starting a second watcher.
    if let Some(secs) = arg_value(&args, "--instance") {
        let secs: u64 = secs.parse().unwrap_or(5);
        let guard = match instance::Guard::acquire(&root, &legacy) { Ok(g) => g, Err(e) => fail(&root, &e) };
        let info = serde_json::json!({"ok": true, "port": guard.port, "pid": std::process::id(), "legacy": legacy.to_string_lossy()});
        let _ = fs::write(root.join("instance.json"), info.to_string());
        { use std::io::Write as _; let _ = writeln!(std::io::stdout(), "{}", info); }
        std::thread::sleep(std::time::Duration::from_secs(secs));
        drop(guard);
        return;
    }
    let exe = service::extract_core(&root).unwrap_or_else(|e| fail(&root, &e));
    diag::log(&root, &format!("core extracted: {}", exe.display()));
    if let Err(e) = migrate::ensure(&exe, &legacy, &root) { fail(&root, &e); }
    diag::log(&root, "library ready");
    let roots: Vec<PathBuf> = args.iter().enumerate().filter(|(i, a)| a.as_str() == "--root" && i + 1 < args.len()).map(|(i, _)| PathBuf::from(&args[i + 1])).collect();
    let lib = migrate::library_dir(&root);
    let svc = match service::start(&exe, &lib, &root, &roots) {
        Err(e) if e.contains("already owned") => {
            // A core from an earlier window was left running and holds the library lock. No live window owns it
            // (that was checked above), so end the orphans and try once more.
            let n = service::kill_orphan_cores();
            diag::log(&root, &format!("library lock held; ended {} orphaned core process(es), retrying", n));
            std::thread::sleep(std::time::Duration::from_millis(1500));
            service::start(&exe, &lib, &root, &roots).unwrap_or_else(|e| fail(&root, &e))
        }
        Err(e) => fail(&root, &e),
        Ok(s) => s,
    };
    diag::log(&root, &format!("core service started at {}", svc.addr));
    // One window, one watcher, and the old 1.7.x app hands off to this one instead of starting a second watcher.
    let mut svc = svc;
    let guard = match instance::Guard::acquire(&root, &legacy) { Ok(g) => g, Err(e) => { svc.stop(); fail(&root, &e) } };
    #[cfg(windows)]
    { gui::run(svc, &root, guard); }
    #[cfg(not(windows))]
    { let _ = (&svc, &guard); fail(&root, "the window is Windows only"); }
}
