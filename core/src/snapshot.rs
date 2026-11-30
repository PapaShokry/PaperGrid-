//! Offline full library-directory snapshots. Never follows links or restores over an existing path.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs::{self, File, OpenOptions}, io::{Read, Write}, path::{Component, Path}};
type R<T> = Result<T, Box<dyn std::error::Error>>;
fn err(s: &str) -> Box<dyn std::error::Error> { std::io::Error::other(s).into() }
const SKIP: &[&str] = &["backups", "server.json", "lite.lock", "lite-migrated.json", "lite-restore-trash", "native.lock", "lite", "lite-webview"];
fn hash(p: &Path) -> R<String> {
    let mut f = File::open(p)?; let mut h = Sha256::new(); let mut buf = [0u8; 65536];
    loop { let n = f.read(&mut buf)?; if n == 0 { break; } h.update(&buf[..n]); }
    Ok(format!("{:x}",h.finalize()))
}
fn relative(s: &str) -> R<()> {
    if s.is_empty() || s.contains('\\') || s.contains(':') || s.starts_with('/') || s.split('/').any(|v| v.is_empty() || v == "." || v == "..") || Path::new(s).components().any(|c| !matches!(c, Component::Normal(_))) { return Err(err("unsafe manifest path")); }
    Ok(())
}
fn walk(dir: &Path, rel: &str, out: &mut Vec<Value>, skip: bool) -> R<()> {
    let mut entries = fs::read_dir(dir.join(rel))?.collect::<Result<Vec<_>,_>>()?;
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        let name = e.file_name().into_string().map_err(|_| err("non-unicode filename cannot be represented safely"))?;
        if rel.is_empty() && skip && SKIP.contains(&name.as_str()) { continue; }
        let r = if rel.is_empty() { name } else { format!("{rel}/{name}") }; relative(&r)?;
        let kind = e.file_type()?;
        if kind.is_symlink() { return Err(err("symbolic links/reparse links are not allowed in a library snapshot")); }
        let m = fs::symlink_metadata(e.path())?;
        #[cfg(windows)] {
            use std::os::windows::fs::MetadataExt;
            let flags = m.file_attributes();
            // Reject reparse points, offline, recall-on-open and recall-on-data-access.
            if flags & (0x400 | 0x1000 | 0x40000 | 0x400000) != 0 { return Err(err("online-only or reparse entry in data directory; snapshot will not hydrate it")); }
        }
        if kind.is_dir() { walk(dir, &r, out, false)?; }
        else if kind.is_file() { out.push(json!({"path":r,"bytes":m.len(),"sha256":hash(&e.path())?})); }
        else { return Err(err("unsupported filesystem entry")); }
    }
    Ok(())
}
fn inventory(dir: &Path, skip: bool) -> R<Vec<Value>> {
    let m = fs::symlink_metadata(dir)?;
    if !m.is_dir() || m.file_type().is_symlink() { return Err(err("library root must be a real directory")); }
    #[cfg(windows)] { use std::os::windows::fs::MetadataExt; if m.file_attributes() & 0x400 != 0 { return Err(err("reparse root refused")); } }
    let mut out=Vec::new();walk(dir,"",&mut out,skip)?;Ok(out)
}
fn assert_offline(dir: &Path) -> R<()> {
    if dir.join("server.json").exists() || dir.join("lite.lock").exists() { return Err(err("engine marker exists; close the legacy app and verify it is stopped")); } Ok(())
}
fn copy_files(source: &Path, target: &Path, files: &[Value]) -> R<()> {
    for f in files {
        let rel = f["path"].as_str().ok_or("missing manifest path")?; relative(rel)?;
        let src = source.join(rel); let dst = target.join(rel);
        if let Some(p) = dst.parent() { fs::create_dir_all(p)?; }
        // Do not follow a link swapped in after inventory.
        let m = fs::symlink_metadata(&src)?;
        if !m.is_file() || m.file_type().is_symlink() { return Err(err("source changed to a link or non-file")); }
        let mut input = File::open(&src)?;
        let mut output = OpenOptions::new().write(true).create_new(true).open(&dst)?;
        std::io::copy(&mut input, &mut output)?; output.sync_all()?;
        if output.metadata()?.len() != f["bytes"].as_u64().ok_or("missing size")? || hash(&dst)? != f["sha256"].as_str().ok_or("missing hash")? { return Err(err("copied file failed verification")); }
    } Ok(())
}
pub fn snapshot(source: &Path, output: &Path) -> R<Value> {
    assert_offline(source)?;
    let canonical = source.canonicalize()?;
    // Resolve the new destination's existing parent before copying, avoiding recursive snapshots.
    let parent = output.parent().ok_or("destination parent required")?.canonicalize()?;
    if parent.starts_with(&canonical) { return Err(err("snapshot destination must be outside the source library")); }
    crate::library::Library::open(source).map_err(|e| err(&e))?;
    let files = inventory(source, true)?;
    fs::create_dir(output)?;
    let library = output.join("library"); fs::create_dir(&library)?;
    copy_files(source, &library, &files)?;
    assert_offline(source)?;
    if inventory(source, true)? != files { return Err(err("source changed while snapshotting; snapshot not committed")); }
    let manifest = json!({"kind":"papergrid-library-snapshot-v1","files":files});
    let mut m = OpenOptions::new().write(true).create_new(true).open(output.join("manifest.json"))?;
    m.write_all(manifest.to_string().as_bytes())?;m.sync_all()?;
    verify(output)
}
pub fn verify(backup: &Path) -> R<Value> {
    let manifest: Value = serde_json::from_slice(&fs::read(backup.join("manifest.json"))?)?;
    if manifest["kind"] != "papergrid-library-snapshot-v1" { return Err(err("invalid snapshot kind")); }
    let files = manifest["files"].as_array().ok_or("missing files array")?;
    let mut seen = std::collections::HashSet::new();
    for f in files { let r = f["path"].as_str().ok_or("missing path")?; relative(r)?; if !seen.insert(r.to_lowercase()) { return Err(err("duplicate or case-colliding paths")); } }
    let actual = inventory(&backup.join("library"), false)?;
    if actual != *files { return Err(err("snapshot inventory or digest mismatch")); }
    crate::library::Library::open(&backup.join("library")).map_err(|e| err(&e))?;
    Ok(json!({"verified":true,"files":files.len(),"bytes":files.iter().filter_map(|f| f["bytes"].as_u64()).sum::<u64>()}))
}
pub fn restore(backup: &Path, output: &Path) -> R<Value> {
    let result = verify(backup)?;
    let manifest: Value = serde_json::from_slice(&fs::read(backup.join("manifest.json"))?)?;
    fs::create_dir(output)?;
    copy_files(&backup.join("library"), output, manifest["files"].as_array().unwrap())?;
    if inventory(output, false)? != manifest["files"].as_array().unwrap().to_vec() { return Err(err("restored library did not verify")); }
    Ok(result)
}
pub fn run(args: &[String]) -> R<Value> {
    let arg = |name: &str| -> R<std::path::PathBuf> { args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).map(std::path::PathBuf::from).ok_or_else(|| err(&format!("{name} required"))) };
    match args[0].as_str() {
        "snapshot-create" => snapshot(&arg("--source")?, &arg("--output")?),
        "snapshot-verify" => verify(&arg("--backup")?),
        "snapshot-restore" => restore(&arg("--backup")?, &arg("--output")?),
        _ => Err(err("unknown snapshot command"))
    }
}
