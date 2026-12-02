//! Startup diagnostics. The app is a windowed program, so without this a failed start is invisible.
//! - `native-startup.log` in the data folder: one line per startup step, newest run appended, bounded.
//! - a message box with the reason when the app cannot start (never in --selftest / --rollback / --instance runs).
//! - a panic hook that writes the panic to the log and shows the same box.
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

static DIALOGS: AtomicBool = AtomicBool::new(false);
static ROOT: OnceLock<PathBuf> = OnceLock::new();

pub fn init(root: &Path, dialogs: bool) {
    let _ = ROOT.set(root.to_path_buf());
    DIALOGS.store(dialogs, Ordering::SeqCst);
    std::panic::set_hook(Box::new(|info| {
        let msg = format!("PaperGrid crashed: {}", info);
        if let Some(r) = ROOT.get() { log(r, &msg); }
        show_error(&format!("{}\n\nDetails are in native-startup.log in {}", msg, ROOT.get().map(|r| r.display().to_string()).unwrap_or_default()));
    }));
}

pub fn log(root: &Path, msg: &str) {
    let _ = fs::create_dir_all(root);
    let file = root.join("native-startup.log");
    if fs::metadata(&file).map(|m| m.len() > 256 * 1024).unwrap_or(false) { let _ = fs::rename(&file, root.join("native-startup.old.log")); }
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(file) { let _ = writeln!(f, "[{}] pid {} {}", t, std::process::id(), msg); }
}

/// Last lines of a text file, for adding the core's own error output to a message.
pub fn tail(file: &Path, max_bytes: usize) -> String {
    let b = fs::read(file).unwrap_or_default();
    let start = b.len().saturating_sub(max_bytes);
    String::from_utf8_lossy(&b[start..]).trim().to_string()
}

pub fn show_error(msg: &str) {
    if !DIALOGS.load(Ordering::SeqCst) { return; }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "user32")]
        extern "system" { fn MessageBoxW(h: *mut core::ffi::c_void, text: *const u16, caption: *const u16, kind: u32) -> i32; }
        let w = |s: &str| -> Vec<u16> { std::ffi::OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect() };
        let (t, c) = (w(msg), w("PaperGrid could not start"));
        unsafe { MessageBoxW(std::ptr::null_mut(), t.as_ptr(), c.as_ptr(), 0x10 | 0x1_0000); }
    }
    #[cfg(not(windows))]
    { eprintln!("{}", msg); }
}
