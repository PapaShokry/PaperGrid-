//! Native file actions: rename, move, trash, restore and reveal, always inside a watched folder.
//! Every action refuses to leave its root, refuses to overwrite anything and refuses symlinks,
//! so a crafted document path cannot reach outside the folder the user added.
use serde_json::{json, Value};
use std::{fs, path::{Path, PathBuf}, process::Command};

type R<T> = Result<T, Box<dyn std::error::Error>>;
fn error(s: &str) -> Box<dyn std::error::Error> { std::io::Error::other(s).into() }

const RESERVED: [&str; 22] = ["CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
    "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"];

/// A file name that is safe on Windows and on Linux, or None when the request is not a plain name.
pub fn safe_name(name: &str) -> Option<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 200 { return None; }
    if trimmed == "." || trimmed == ".." { return None; }
    if trimmed.chars().any(|c| c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')) { return None; }
    let stem = trimmed.split('.').next().unwrap_or("").trim_end().to_uppercase();
    if RESERVED.contains(&stem.as_str()) { return None; }
    if trimmed.ends_with('.') || trimmed.ends_with(' ') { return None; }
    Some(trimmed.to_string())
}

/// Canonical containment: the file is inside the root, and is not a symlink or a junction.
pub fn inside_root(root: &Path, file: &Path) -> R<PathBuf> {
    let meta = fs::symlink_metadata(file).map_err(|_| error("the file is not on disk"))?;
    if meta.file_type().is_symlink() { return Err(error("refusing to act on a symbolic link")); }
    let root = root.canonicalize().map_err(|_| error("the watched folder is not reachable"))?;
    let real = file.canonicalize().map_err(|_| error("the file is not reachable"))?;
    if real == root || !real.starts_with(&root) { return Err(error("the file is outside its watched folder; refusing to touch it")); }
    Ok(real)
}

fn free_target(target: &Path) -> R<()> {
    match fs::symlink_metadata(target) {
        Ok(_) => Err(error("a file already exists at that path")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into())
    }
}

fn cross_device(err: &std::io::Error) -> bool {
    // EXDEV is 18 on Unix. On Windows the same condition is ERROR_NOT_SAME_DEVICE (17); 17 is
    // EEXIST on Unix, so it must never be read as a cross-device move there.
    #[cfg(windows)]
    { matches!(err.raw_os_error(), Some(17) | Some(18)) }
    #[cfg(not(windows))]
    { matches!(err.raw_os_error(), Some(18)) }
}

fn sha256_file(path: &Path) -> R<String> {
    use sha2::{Digest, Sha256};
    let mut file = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut file, &mut hasher)?;
    Ok(format!("{:x}", hasher.finalize()))
}

/// Move without ever replacing a file that appeared after the caller checked the target.
fn move_file(from: &Path, to: &Path) -> R<()> {
    // std::fs::rename replaces an existing file on Windows, so the target is claimed with a
    // create-new handle first and only then handed to rename; a racing file is refused, not lost.
    match fs::OpenOptions::new().write(true).create_new(true).open(to) {
        Ok(handle) => { drop(handle); fs::remove_file(to)?; }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Err(error("a file already exists at that path")),
        Err(e) => return Err(e.into())
    }
    match fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(e) if cross_device(&e) => {
            let before = sha256_file(from)?;
            {
                // create_new again, so the copy itself can never overwrite a racing file.
                let mut source = fs::File::open(from)?;
                let mut target = fs::OpenOptions::new().write(true).create_new(true).open(to)?;
                std::io::copy(&mut source, &mut target)?;
                target.sync_all()?;
            }
            let after = sha256_file(to)?;
            if after != before {
                let _ = fs::remove_file(to);
                return Err(error("the copy did not match the original; the original is untouched"));
            }
            fs::remove_file(from)?;
            Ok(())
        }
        Err(e) => Err(e.into())
    }
}

pub fn ext_of(name: &str) -> String {
    Path::new(name).extension().map(|e| format!(".{}", e.to_string_lossy().to_lowercase())).unwrap_or_default()
}

/// The document metadata the lifecycle owner stores for a file at this path.
pub fn describe(root: &Path, path: &Path) -> Value {
    // The scanner stores paths without the Windows extended-length prefix, so file actions must
    // spell the stored path the same way; a \\?\-prefixed path would disagree with the record
    // the next scan writes for the same file.
    let shown = crate::storage::strip_extended(&path.to_string_lossy());
    let shown_root = crate::storage::strip_extended(&root.to_string_lossy());
    let path = Path::new(&shown);
    let root = Path::new(&shown_root);
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let ext = ext_of(&name);
    let kind = match ext.as_str() {
        ".pdf" => "pdf",
        ".png" | ".jpg" | ".jpeg" | ".gif" | ".webp" | ".bmp" | ".tif" | ".tiff" => "image",
        ".txt" | ".md" | ".csv" | ".json" | ".log" | ".html" | ".htm" | ".xml" => "text",
        ".doc" | ".docx" | ".rtf" | ".odt" => "doc",
        ".xls" | ".xlsx" => "sheet",
        ".ppt" | ".pptx" => "slides",
        ".eml" => "email",
        _ => "other"
    };
    let mime = match ext.as_str() {
        ".pdf" => "application/pdf",
        ".png" => "image/png",
        ".jpg" | ".jpeg" => "image/jpeg",
        ".gif" => "image/gif",
        ".webp" => "image/webp",
        ".txt" | ".log" => "text/plain",
        ".md" => "text/markdown",
        ".csv" => "text/csv",
        ".json" => "application/json",
        ".docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ".xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ".pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        _ => "application/octet-stream"
    };
    let rel = path.strip_prefix(root).map(|r| r.to_string_lossy().replace('\\', "/")).unwrap_or_else(|_| name.clone());
    json!({"path": path.to_string_lossy(), "name": name, "ext": ext, "kind": kind, "mime": mime, "relPath": rel})
}

/// Rename a file inside its folder. The name is cleaned, and an existing file is never replaced.
pub fn rename(root: &Path, current: &Path, new_name: &str) -> R<Value> {
    let real = inside_root(root, current)?;
    // Match move_to: describe against the canonical root, or the relative path is wrong when the
    // stored root and the canonical spelling differ (short names, 8.3, symlinks).
    let canonical_root = root.canonicalize().map_err(|_| error("the watched folder is not reachable"))?;
    let clean = safe_name(new_name).ok_or_else(|| error("that file name cannot be used"))?;
    let dir = real.parent().ok_or_else(|| error("the file has no folder"))?;
    let target = dir.join(&clean);
    if target == real { return Ok(json!({"changed": false, "file": describe(&canonical_root, &real)})); }
    free_target(&target)?;
    move_file(&real, &target)?;
    Ok(json!({"changed": true, "file": describe(&canonical_root, &target)}))
}

/// Move a file to another folder inside the same watched root, optionally renaming it.
pub fn move_to(root: &Path, current: &Path, rel_folder: &str, new_name: Option<&str>) -> R<Value> {
    let real = inside_root(root, current)?;
    let canonical_root = root.canonicalize()?;
    let folder = rel_folder.replace('\\', "/");
    let folder = folder.trim_matches('/');
    if folder.split('/').any(|part| part == "..") { return Err(error("the target folder is outside the watched folder")); }
    let dir = if folder.is_empty() { canonical_root.clone() } else { canonical_root.join(folder) };
    let name = match new_name { Some(n) => safe_name(n).ok_or_else(|| error("that file name cannot be used"))?, None => real.file_name().map(|n| n.to_string_lossy().to_string()).ok_or_else(|| error("the file has no name"))? };
    let target = dir.join(&name);
    if target == real { return Ok(json!({"changed": false, "file": describe(&canonical_root, &real)})); }
    if target.starts_with(&real) { return Err(error("cannot move a folder into itself")); }
    fs::create_dir_all(&dir)?;
    let inside = dir.canonicalize()?;
    if !inside.starts_with(&canonical_root) { return Err(error("the target folder is outside the watched folder")); }
    free_target(&target)?;
    move_file(&real, &target)?;
    Ok(json!({"changed": true, "file": describe(&canonical_root, &target)}))
}

fn trash_dir(data_dir: &Path) -> R<PathBuf> {
    let dir = data_dir.join("trash");
    fs::create_dir_all(&dir)?;
    Ok(dir)
}

/// Move a file into the PaperGrid trash folder, keeping its document id in the stored name.
pub fn trash(data_dir: &Path, root: &Path, current: &Path, id: &str, name: &str) -> R<Value> {
    let real = inside_root(root, current)?;
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') { return Err(error("invalid document id")); }
    let stored = safe_name(name).ok_or_else(|| error("that file name cannot be used"))?;
    let target = trash_dir(data_dir)?.join(format!("{id}__{stored}"));
    free_target(&target)?;
    move_file(&real, &target)?;
    Ok(json!({"trashed": true, "trashPath": target.to_string_lossy(), "originalPath": real.to_string_lossy()}))
}

/// Put a trashed file back into a watched folder. It never replaces an existing file and never
/// writes outside the roots the user added.
pub fn restore(trash_path: &Path, root: &Path, dest: &Path) -> R<Value> {
    let meta = fs::symlink_metadata(trash_path).map_err(|_| error("the file is not in the trash"))?;
    if meta.file_type().is_symlink() { return Err(error("refusing to restore a symbolic link")); }
    let canonical_root = root.canonicalize().map_err(|_| error("the watched folder is not reachable"))?;
    let parent = dest.parent().ok_or_else(|| error("the restore path has no folder"))?;
    fs::create_dir_all(parent)?;
    let real_parent = parent.canonicalize()?;
    if real_parent != canonical_root && !real_parent.starts_with(&canonical_root) {
        return Err(error("the restore path is outside its watched folder; refusing to write there"));
    }
    let target = real_parent.join(dest.file_name().ok_or_else(|| error("the restore path has no file name"))?);
    free_target(&target)?;
    move_file(trash_path, &target)?;
    Ok(json!({"restored": true, "path": crate::storage::strip_extended(&target.to_string_lossy())}))
}

/// Open the file's folder with the file selected, the way the Node engine does.
pub fn reveal(path: &Path) -> R<Value> {
    if !path.exists() { return Err(error("the file is not on disk")); }
    #[cfg(target_os = "windows")]
    let spawned = Command::new("explorer.exe").arg(format!("/select,{}", path.display())).spawn();
    #[cfg(target_os = "macos")]
    let spawned = Command::new("open").arg("-R").arg(path).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let spawned = Command::new("xdg-open").arg(path.parent().unwrap_or(path)).spawn();
    match spawned {
        Ok(_) => Ok(json!({"ok": true})),
        Err(_) => Ok(json!({"ok": false, "error": "no file manager available"}))
    }
}

pub fn run(args: &[String]) -> R<Value> {
    let flag = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();
    let need = |name: &str| flag(name).ok_or_else(|| error(&format!("{name} required")));
    match args[0].as_str() {
        "files-rename" => rename(Path::new(&need("--root")?), Path::new(&need("--path")?), &need("--name")?),
        "files-move" => move_to(Path::new(&need("--root")?), Path::new(&need("--path")?), &flag("--folder").unwrap_or_default(), flag("--name").as_deref()),
        "files-trash" => trash(Path::new(&need("--data-dir")?), Path::new(&need("--root")?), Path::new(&need("--path")?), &need("--id")?, &need("--name")?),
        "files-restore" => restore(Path::new(&need("--trash-path")?), Path::new(&need("--root")?), Path::new(&need("--dest")?)),
        "files-reveal" => reveal(Path::new(&need("--path")?)),
        other => Err(error(&format!("unknown files command: {other}")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn workspace() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pg-files-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(dir.join("root/فواتير")).unwrap();
        fs::write(dir.join("root/فاتورة.pdf"), b"one").unwrap();
        fs::create_dir_all(dir.join("data")).unwrap();
        dir
    }

    #[test]
    fn names_are_cleaned_and_windows_rules_apply() {
        assert_eq!(safe_name("  تقرير 2026.pdf ").unwrap(), "تقرير 2026.pdf");
        assert_eq!(safe_name("report (final).pdf").unwrap(), "report (final).pdf");
        assert!(safe_name("").is_none());
        assert!(safe_name("..").is_none());
        assert!(safe_name("../escape.pdf").is_none());
        assert!(safe_name("a/b.pdf").is_none());
        assert!(safe_name("a\\b.pdf").is_none());
        assert!(safe_name("CON.txt").is_none());
        assert!(safe_name("lpt1").is_none());
        assert!(safe_name("trailing.").is_none());
        assert!(safe_name("bad:name.pdf").is_none());
        assert!(safe_name(&"x".repeat(201)).is_none());
    }

    #[test]
    fn rename_stays_inside_the_folder_and_never_overwrites() {
        let dir = workspace();
        let root = dir.join("root");
        let file = root.join("فاتورة.pdf");
        let out = rename(&root, &file, "فاتورة الكهرباء.pdf").unwrap();
        assert_eq!(out["changed"], json!(true));
        assert_eq!(out["file"]["name"], json!("فاتورة الكهرباء.pdf"));
        assert_eq!(out["file"]["relPath"], json!("فاتورة الكهرباء.pdf"));
        assert_eq!(out["file"]["kind"], json!("pdf"));
        fs::write(root.join("other.pdf"), b"two").unwrap();
        assert!(rename(&root, &root.join("فاتورة الكهرباء.pdf"), "other.pdf").is_err());
        assert!(rename(&root, &root.join("فاتورة الكهرباء.pdf"), "../outside.pdf").is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_file_outside_its_root_or_a_symlink_is_refused() {
        let dir = workspace();
        let root = dir.join("root");
        let outside = dir.join("outside.pdf");
        fs::write(&outside, b"x").unwrap();
        assert!(rename(&root, &outside, "moved.pdf").is_err());
        assert!(trash(&dir.join("data"), &root, &outside, "doc_1", "outside.pdf").is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, root.join("link.pdf")).unwrap();
            assert!(rename(&root, &root.join("link.pdf"), "real.pdf").is_err());
        }
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn move_into_a_subfolder_and_back_without_traversal() {
        let dir = workspace();
        let root = dir.join("root");
        let file = root.join("فاتورة.pdf");
        let out = move_to(&root, &file, "فواتير/2026", None).unwrap();
        assert_eq!(out["file"]["relPath"], json!("فواتير/2026/فاتورة.pdf"));
        assert!(root.join("فواتير/2026/فاتورة.pdf").is_file());
        assert!(move_to(&root, &root.join("فواتير/2026/فاتورة.pdf"), "../..", None).is_err());
        let out = move_to(&root, &root.join("فواتير/2026/فاتورة.pdf"), "", Some("نهائي.pdf")).unwrap();
        assert_eq!(out["file"]["name"], json!("نهائي.pdf"));
        assert_eq!(out["file"]["relPath"], json!("نهائي.pdf"));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn trash_and_restore_round_trip_and_refuse_collisions() {
        let dir = workspace();
        let root = dir.join("root");
        let data = dir.join("data");
        let file = root.join("فاتورة.pdf");
        let out = trash(&data, &root, &file, "doc_abc", "فاتورة.pdf").unwrap();
        assert!(!file.exists());
        let stored = PathBuf::from(out["trashPath"].as_str().unwrap());
        assert!(stored.is_file());
        assert!(stored.file_name().unwrap().to_string_lossy().starts_with("doc_abc__"));
        assert!(restore(&stored, &root, &file).is_ok());
        assert!(file.is_file());
        assert!(restore(&stored, &root, &file).is_err(), "a file that is already gone cannot be restored twice");
        let out = trash(&data, &root, &file, "doc_abc", "فاتورة.pdf").unwrap();
        let stored = PathBuf::from(out["trashPath"].as_str().unwrap());
        fs::write(&file, b"new file").unwrap();
        assert!(restore(&stored, &root, &file).is_err(), "restore never replaces a file that came back");
        assert!(restore(&stored, &root, &dir.join("elsewhere/فاتورة.pdf")).is_err(), "restore stays inside a watched folder");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn describe_reports_the_metadata_the_document_record_needs() {
        let dir = workspace();
        let root = dir.join("root");
        let info = describe(&root, &root.join("فواتير/x.DOCX"));
        assert_eq!(info["name"], json!("x.DOCX"));
        assert_eq!(info["ext"], json!(".docx"));
        assert_eq!(info["kind"], json!("doc"));
        assert_eq!(info["relPath"], json!("فواتير/x.DOCX"));
        let _ = fs::remove_dir_all(dir);
    }
}
