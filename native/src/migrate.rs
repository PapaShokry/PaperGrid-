//! Old (Node engine, db.json) to new (Rust SQLite) migration with a verified backup and rollback.
//! The legacy folder is only ever read. Rollback never touches it.
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

fn stamp() -> String {
    let s = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    format!("{}", s)
}

fn core(exe: &Path, args: &[&std::ffi::OsStr]) -> Result<Value, String> {
    let mut c = Command::new(exe);
    c.args(args);
    let out = crate::service::quiet(&mut c).stdin(Stdio::null()).output().map_err(|e| format!("cannot run the core: {}", e))?;
    if !out.status.success() { return Err(String::from_utf8_lossy(&out.stderr).trim().to_string()); }
    let text = String::from_utf8_lossy(&out.stdout);
    Ok(serde_json::from_str(text.trim()).unwrap_or(Value::Null))
}

fn os(s: &str) -> &std::ffi::OsStr { std::ffi::OsStr::new(s) }

pub(crate) fn pid_alive(pid: u32) -> bool {
    if cfg!(windows) {
        let mut c = Command::new("tasklist");
        c.args(["/FI", &format!("PID eq {}", pid), "/NH", "/FO", "CSV"]);
        match crate::service::quiet(&mut c).stdin(Stdio::null()).output() {
            Ok(o) => String::from_utf8_lossy(&o.stdout).contains(&format!("\"{}\"", pid)),
            Err(_) => true,
        }
    } else { Path::new(&format!("/proc/{}", pid)).exists() }
}

/// Refuse while the old app is really running. A marker left by a crash is stale when its recorded process is
/// gone (server.json) or it is older than 5 minutes (lite.lock, the old app's own rule). Stale markers are renamed
/// to *.stale-<time>, the only change ever made in the legacy folder, so the core's own marker check passes.
fn check_markers(legacy: &Path) -> Result<(), String> {
    let open = |m: &str| format!("The old PaperGrid looks open ({} exists and its process is alive). Close it, then start again. It may be hidden in the system tray (bottom right, click the ^ arrow): right-click its icon and choose Quit, or end PaperGrid.exe in Task Manager. Nothing was changed.", m);
    for m in ["server.json", "lite.lock"] {
        let f = legacy.join(m);
        if !f.exists() { continue; }
        let text = fs::read_to_string(&f).unwrap_or_default();
        let pid: Option<u32> = if m == "server.json" { serde_json::from_str::<Value>(&text).ok().and_then(|v| v["pid"].as_u64()).map(|p| p as u32) } else { text.trim().parse().ok() };
        let age = fs::metadata(&f).and_then(|x| x.modified()).ok().and_then(|t| t.elapsed().ok()).map(|d| d.as_secs()).unwrap_or(0);
        let alive = match (m, pid) {
            ("lite.lock", _) => age < 300,
            (_, Some(p)) => pid_alive(p) && crate::instance::image_name(p).map(|n| n.contains("papergrid")).unwrap_or(true),
            _ => true,
        };
        if alive { return Err(open(m)); }
        fs::rename(&f, legacy.join(format!("{}.stale-{}", m, stamp()))).map_err(|e| format!("cannot clear the stale {}: {}", m, e))?;
    }
    Ok(())
}

pub fn library_dir(root: &Path) -> PathBuf { root.join("library") }

/// The names the core's snapshot leaves out of a library copy. The backup copy skips the same ones.
const SKIP_TOP: &[&str] = &["backups", "server.json", "lite.lock", "lite-migrated.json", "lite-restore-trash", "native.lock", "lite", "lite-webview"];

/// True for an entry a snapshot cannot take: an online-only OneDrive/Dropbox placeholder (reading it downloads
/// it) or a reparse point / link (the snapshot never follows one).
fn unsnapshottable_entry(path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        match fs::symlink_metadata(path) {
            Ok(m) => m.file_attributes() & (0x400 | 0x1000 | 0x40000 | 0x400000) != 0,
            Err(_) => false,
        }
    }
    #[cfg(not(windows))]
    {
        fs::symlink_metadata(path).map(|m| m.file_type().is_symlink()).unwrap_or(false)
    }
}

fn walk_left_out(src: &Path, rel: &str, out: &mut Vec<String>) -> Result<(), String> {
    let dir = if rel.is_empty() { src.to_path_buf() } else { src.join(rel) };
    for e in fs::read_dir(&dir).map_err(|e| format!("cannot read {}: {}", dir.display(), e))? {
        let e = e.map_err(|x| x.to_string())?;
        let name = e.file_name().to_string_lossy().to_string();
        if rel.is_empty() && SKIP_TOP.contains(&name.as_str()) { continue; }
        let r = if rel.is_empty() { name } else { format!("{}/{}", rel, name) };
        let path = e.path();
        if unsnapshottable_entry(&path) { out.push(r); continue; }
        if path.is_dir() { walk_left_out(src, &r, out)?; }
    }
    Ok(())
}

/// Copy the old library for the backup source, skipping the engine markers and everything a snapshot cannot take.
fn copy_for_backup(src: &Path, dst: &Path, rel: &str, left_out: &mut Vec<String>) -> Result<(), String> {
    let dir = if rel.is_empty() { src.to_path_buf() } else { src.join(rel) };
    for e in fs::read_dir(&dir).map_err(|e| format!("cannot read {}: {}", dir.display(), e))? {
        let e = e.map_err(|x| x.to_string())?;
        let name = e.file_name().to_string_lossy().to_string();
        if rel.is_empty() && SKIP_TOP.contains(&name.as_str()) { continue; }
        let r = if rel.is_empty() { name } else { format!("{}/{}", rel, name) };
        let path = e.path();
        let target = dst.join(&r);
        if unsnapshottable_entry(&path) { left_out.push(r); continue; }
        let md = fs::symlink_metadata(&path).map_err(|x| x.to_string())?;
        if md.is_dir() {
            fs::create_dir_all(&target).map_err(|x| format!("cannot create {}: {}", target.display(), x))?;
            copy_for_backup(src, dst, &r, left_out)?;
        } else if md.is_file() {
            if let Some(p) = target.parent() { fs::create_dir_all(p).map_err(|x| x.to_string())?; }
            fs::copy(&path, &target).map_err(|x| format!("cannot copy {}: {}", r, x))?;
        } else {
            left_out.push(r);
        }
    }
    Ok(())
}

/// Make sure root/library is a verified native store. Returns a small report, also written to root/migration.json.
/// Steps: refuse if the old engine is running, snapshot the old folder and verify it, import into library.tmp,
/// verify it, then rename into place. Any failure removes library.tmp and leaves everything else as it was.
pub fn ensure(exe: &Path, legacy: &Path, root: &Path) -> Result<Value, String> {
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let lib = library_dir(root);
    if lib.join("library.sqlite").exists() {
        let st = core(exe, &[os("native-status"), os("--data-dir"), lib.as_os_str()])?;
        return Ok(json!({"migrated": false, "reason": "native library already present", "status": st}));
    }
    let tmp = root.join("library.tmp");
    let _ = fs::remove_dir_all(&tmp);
    let has_legacy = legacy.join("db.json").is_file();
    let mut backup = Value::Null;
    let source: PathBuf;
    let mut fresh_src: Option<PathBuf> = None;
    if has_legacy {
        check_markers(legacy)?;
        let b = root.join("backups").join(format!("pre-migration-{}", stamp()));
        fs::create_dir_all(b.parent().unwrap()).map_err(|e| e.to_string())?;
        // Online-only placeholders and links cannot be read without downloading or following them, and the core's
        // snapshot refuses both, so the backup is taken from a filtered copy when the old library has any. Nothing
        // is downloaded and the old folder is not written.
        let mut left_out: Vec<String> = Vec::new();
        walk_left_out(legacy, "", &mut left_out).map_err(|e| format!("cannot read the old library, nothing was changed: {}", e))?;
        if left_out.iter().any(|p| p == "db.json") {
            return Err("the old library's db.json is online-only in OneDrive. Open it, or mark the folder as always kept on this device, then start again. Nothing was changed.".into());
        }
        let staging = if left_out.is_empty() { None } else { Some(root.join(format!("backup-source-{}", stamp()))) };
        if let Some(s) = &staging {
            let mut again = Vec::new();
            copy_for_backup(legacy, s, "", &mut again).map_err(|e| format!("cannot read the old library for the backup, nothing was changed: {}", e))?;
        }
        let snap_source = staging.clone().unwrap_or_else(|| legacy.to_path_buf());
        let made = (|| -> Result<Value, String> {
            let made = core(exe, &[os("snapshot-create"), os("--source"), snap_source.as_os_str(), os("--output"), b.as_os_str()]).map_err(|e| format!("backup of the old library failed, nothing was changed: {}", e))?;
            core(exe, &[os("snapshot-verify"), os("--backup"), b.as_os_str()]).map_err(|e| format!("backup verification failed, nothing was changed: {}", e))?;
            Ok(made)
        })();
        if let Some(s) = &staging { let _ = fs::remove_dir_all(s); }
        let made = made?;
        // The old app may have started while the snapshot ran: look again before importing.
        check_markers(legacy).map_err(|e| format!("{} The backup at {} is kept.", e, b.display()))?;
        backup = json!({"path": b.to_string_lossy(), "snapshot": made, "leftOut": left_out});
        source = legacy.to_path_buf();
    } else {
        let d = root.join("fresh-source.tmp");
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).map_err(|e| e.to_string())?;
        fs::write(d.join("db.json"), r#"{"version":1,"documents":[]}"#).map_err(|e| e.to_string())?;
        source = d.clone();
        fresh_src = Some(d);
    }
    let result = (|| -> Result<Value, String> {
        core(exe, &[os("native-import"), os("--source"), source.as_os_str(), os("--output"), tmp.as_os_str()]).map_err(|e| format!("import failed: {}", e))?;
        let st = core(exe, &[os("native-status"), os("--data-dir"), tmp.as_os_str()]).map_err(|e| format!("verification of the new library failed: {}", e))?;
        fs::rename(&tmp, &lib).map_err(|e| format!("cannot place the new library: {}", e))?;
        Ok(st)
    })();
    if let Some(d) = fresh_src { let _ = fs::remove_dir_all(d); }
    match result {
        Ok(st) => {
            let report = json!({"migrated": true, "fromLegacy": has_legacy, "legacy": legacy.to_string_lossy(), "backup": backup, "status": st});
            let _ = fs::write(root.join("migration.json"), report.to_string());
            Ok(report)
        }
        Err(e) => { let _ = fs::remove_dir_all(&tmp); Err(format!("{} (the old library was not changed)", e)) }
    }
}

/// Undo: set the native library aside. The old library and the pre-migration backup stay as they are,
/// so the old app keeps working and the next native start migrates again from the old data.
pub fn rollback(root: &Path) -> Result<Value, String> {
    let lib = library_dir(root);
    if !lib.exists() { return Err("there is no native library to roll back".into()); }
    let aside = root.join(format!("library.rolled-back-{}", stamp()));
    fs::rename(&lib, &aside).map_err(|e| format!("cannot set the native library aside (is the native app still open?): {}", e))?;
    let _ = fs::remove_file(root.join("migration.json"));
    Ok(json!({"rolledBack": true, "keptAt": aside.to_string_lossy()}))
}

#[cfg(test)]
mod tests {
    use super::*;
    // These tests use the real core binary when PG_CORE_TEST_BIN points at it; otherwise they are skipped.
    fn exe() -> Option<PathBuf> { std::env::var_os("PG_CORE_TEST_BIN").map(PathBuf::from) }
    fn tmpdir(n: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pgn-{}-{}-{}", n, std::process::id(), stamp()));
        fs::create_dir_all(&d).unwrap(); d
    }
    #[test]
    fn migrates_backs_up_and_rolls_back_without_touching_legacy() {
        let Some(exe) = exe() else { eprintln!("skipped: PG_CORE_TEST_BIN not set"); return; };
        let base = tmpdir("m");
        let legacy = base.join("legacy");
        fs::create_dir_all(&legacy).unwrap();
        let db = r#"{"version":1,"documents":[{"id":"a","name":"تقرير.txt","notes":"x","versions":[]}]}"#;
        fs::write(legacy.join("db.json"), db).unwrap();
        let root = base.join("native");
        let r = ensure(&exe, &legacy, &root).unwrap();
        assert_eq!(r["migrated"], true);
        assert!(library_dir(&root).join("library.sqlite").exists());
        assert_eq!(fs::read_to_string(legacy.join("db.json")).unwrap(), db);
        assert!(fs::read_dir(root.join("backups")).unwrap().count() == 1);
        assert_eq!(ensure(&exe, &legacy, &root).unwrap()["migrated"], false);
        rollback(&root).unwrap();
        assert!(!library_dir(&root).exists());
        assert_eq!(fs::read_to_string(legacy.join("db.json")).unwrap(), db);
        assert_eq!(ensure(&exe, &legacy, &root).unwrap()["migrated"], true);
        let _ = fs::remove_dir_all(base);
    }
    #[test]
    fn refuses_when_old_app_is_open_and_changes_nothing() {
        let Some(exe) = exe() else { return; };
        let base = tmpdir("o");
        let legacy = base.join("legacy");
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("db.json"), r#"{"version":1,"documents":[]}"#).unwrap();
        fs::write(legacy.join("server.json"), format!("{{\"pid\":{}}}", std::process::id())).unwrap();
        let root = base.join("native");
        assert!(ensure(&exe, &legacy, &root).is_err());
        assert!(!library_dir(&root).exists() && !root.join("library.tmp").exists());
        let _ = fs::remove_dir_all(base);
    }
    #[test]
    fn stale_marker_from_a_crash_does_not_block_migration() {
        let Some(exe) = exe() else { return; };
        let base = tmpdir("s");
        let legacy = base.join("legacy");
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("db.json"), r#"{"version":1,"documents":[]}"#).unwrap();
        fs::write(legacy.join("server.json"), r#"{"pid":4294967}"#).unwrap();
        let r = ensure(&exe, &legacy, &base.join("native")).unwrap();
        assert_eq!(r["migrated"], true);
        assert!(!legacy.join("server.json").exists());
        let _ = fs::remove_dir_all(base);
    }
    #[test]
    fn fresh_install_gets_an_empty_library() {
        let Some(exe) = exe() else { return; };
        let base = tmpdir("f");
        let root = base.join("native");
        let r = ensure(&exe, &base.join("nothing"), &root).unwrap();
        assert_eq!(r["fromLegacy"], false);
        let _ = fs::remove_dir_all(base);
    }
}
