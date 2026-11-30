//! Phase 2: isolated SQLite storage. Never overwrite or migrate a working legacy library in place.
use fs2::FileExt;
use rusqlite::{params, Connection, DatabaseName};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs::{self, File, OpenOptions}, path::{Path, PathBuf}, time::Duration};

type R<T> = Result<T, Box<dyn std::error::Error>>;
fn error(s: &str) -> Box<dyn std::error::Error> { std::io::Error::other(s).into() }
fn digest(bytes: &[u8]) -> String { format!("{:x}", Sha256::digest(bytes)) }
pub struct Storage { conn: Connection, _lock: File }
impl Storage {
    pub fn open(dir: &Path, create: bool) -> R<Self> {
        if !create && !dir.join("library.sqlite").is_file() { return Err(error("native library missing")); }
        fs::create_dir_all(dir)?;
        let lock = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(dir.join("native.lock"))?;
        lock.try_lock_exclusive().map_err(|_| error("native library is already owned by another process"))?;
        let path = dir.join("library.sqlite");
        let conn = Connection::open(&path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.execute_batch("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, json TEXT NOT NULL);")?;
        Ok(Self { conn, _lock: lock })
    }
    pub fn import(&mut self, source: &Path) -> R<Value> {
        // This is an offline importer. Refuse even a stale engine marker rather than guessing.
        if source.join("server.json").exists() || source.join("lite.lock").exists() { return Err(error("legacy engine marker exists; close it and verify it has stopped before importing")); }
        let bytes = fs::read(source.join("db.json"))?;
        crate::library::Library::from_bytes(&bytes).map_err(|e| error(&e))?;
        let db: Value = serde_json::from_slice(&bytes)?;
        let tx = self.conn.transaction()?;
        let count: u64 = tx.query_row("SELECT count(*) FROM meta", [], |r| r.get(0))?;
        if count != 0 { return Err(error("destination is not empty; refusing to overwrite")); }
        tx.execute("INSERT INTO meta VALUES ('schema','1')", [])?;
        tx.execute("INSERT INTO meta VALUES ('legacy_json',?1)", [std::str::from_utf8(&bytes)?])?;
        tx.execute("INSERT INTO meta VALUES ('source_sha256',?1)", [digest(&bytes)])?;
        for d in db["documents"].as_array().ok_or("missing documents")? {
            tx.execute("INSERT INTO documents VALUES (?1,?2)", params![d["id"].as_str().ok_or("missing document id")?, d.to_string()])?;
        }
        // Re-read the source before committing. The old engine must stay closed during import.
        if fs::read(source.join("db.json"))? != bytes { return Err(error("source changed during import; transaction rolled back")); }
        tx.commit()?;
        self.verify()?;
        self.status()
    }
    pub fn verify(&self) -> R<()> {
        let check: String = self.conn.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
        if check != "ok" { return Err(error("SQLite integrity check failed")); }
        let raw: String = self.conn.query_row("SELECT value FROM meta WHERE key='legacy_json'", [], |r| r.get(0))?;
        let sha: String = self.conn.query_row("SELECT value FROM meta WHERE key='source_sha256'", [], |r| r.get(0))?;
        if digest(raw.as_bytes()) != sha { return Err(error("source snapshot digest mismatch")); }
        let db: Value = serde_json::from_str(&raw)?;
        let mut rows = self.conn.prepare("SELECT id,json FROM documents ORDER BY id")?;
        let actual = rows.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?.collect::<Result<Vec<_>,_>>()?;
        if actual.len() != db["documents"].as_array().ok_or("missing documents")?.len() { return Err(error("document count mismatch")); }
        let expected: std::collections::HashMap<&str, &Value> = db["documents"].as_array().unwrap().iter().map(|d| (d["id"].as_str().unwrap_or(""), d)).collect();
        for (id, text) in actual {
            let d: Value = serde_json::from_str(&text)?;
            if expected.get(id.as_str()).copied() != Some(&d) { return Err(error("document metadata differs from imported snapshot")); }
        }
        Ok(())
    }
    pub fn status(&self) -> R<Value> {
        self.verify()?;
        let raw: String = self.conn.query_row("SELECT value FROM meta WHERE key='legacy_json'", [], |r| r.get(0))?;
        let db: Value = serde_json::from_str(&raw)?;
        let docs = db["documents"].as_array().unwrap();
        Ok(json!({"engine":"rust","phase":2,"storage":"sqlite","documents":docs.len(),
            "versions":docs.iter().map(|d| d["versions"].as_array().map_or(0, |v| v.len())).sum::<usize>(),"verified":true}))
    }
    pub fn backup(&self, backup: &Path) -> R<Value> {
        self.verify()?;
        // Create a new private directory. Existing paths are never overwritten.
        fs::create_dir(backup)?;
        let target = backup.join("library.sqlite");
        self.conn.backup(DatabaseName::Main, &target, None)?;
        let copied = Connection::open_with_flags(&target, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let check: String = copied.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
        if check != "ok" { return Err(error("backup integrity check failed")); }
        drop(copied);
        OpenOptions::new().write(true).open(&target)?.sync_all()?;
        let bytes = fs::read(&target)?;
        let manifest = json!({"kind":"papergrid-native-backup-v1","bytes":bytes.len(),"sha256":digest(&bytes)});
        fs::write(backup.join("manifest.json"), manifest.to_string())?;
        OpenOptions::new().write(true).open(backup.join("manifest.json"))?.sync_all()?;
        verify_backup(backup)?;
        Ok(json!({"verified":true,"backup":backup.to_string_lossy(),"bytes":bytes.len()}))
    }
    pub fn export_snapshot(&self, file: &Path) -> R<()> {
        self.verify()?;
        let raw: String = self.conn.query_row("SELECT value FROM meta WHERE key='legacy_json'", [], |r| r.get(0))?;
        let mut f = OpenOptions::new().write(true).create_new(true).open(file)?;
        use std::io::Write;
        f.write_all(raw.as_bytes())?; f.sync_all()?; Ok(())
    }
}
fn verify_backup(backup: &Path) -> R<()> {
    let m: Value = serde_json::from_slice(&fs::read(backup.join("manifest.json"))?)?;
    let bytes = fs::read(backup.join("library.sqlite"))?;
    if m["kind"] != "papergrid-native-backup-v1" || m["bytes"].as_u64() != Some(bytes.len() as u64) || m["sha256"].as_str() != Some(&digest(&bytes)) { return Err(error("backup is damaged or has an invalid manifest")); }
    Ok(())
}
pub fn restore(backup: &Path, output: &Path) -> R<Value> {
    verify_backup(backup)?;
    // Restores only into a new directory, so neither an active library nor previous data can be replaced.
    fs::create_dir(output)?;
    fs::copy(backup.join("library.sqlite"), output.join("library.sqlite"))?;
    let lib = Storage::open(output, false)?;
    lib.status()
}

pub fn run(args: &[String]) -> R<Value> {
    let arg = |name: &str| -> R<PathBuf> { args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).map(PathBuf::from).ok_or_else(|| error(&format!("{name} required"))) };
    match args[0].as_str() {
        "native-import" => {
            let source = arg("--source")?; let output = arg("--output")?;
            // Separate new destination required. Never open a legacy directory as the native store.
            fs::create_dir(&output)?;
            Storage::open(&output, true)?.import(&source)
        },
        "native-status" => Storage::open(&arg("--data-dir")?, false)?.status(),
        "native-backup" => Storage::open(&arg("--data-dir")?, false)?.backup(&arg("--backup")?),
        "native-restore" => restore(&arg("--backup")?, &arg("--output")?),
        "native-export-snapshot" => { Storage::open(&arg("--data-dir")?, false)?.export_snapshot(&arg("--output")?)?; Ok(json!({"exported":true})) },
        _ => Err(error("unknown native-storage command"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exclusive_lock_releases_on_drop() {
        let dir = std::env::temp_dir().join(format!("pg-native-lock-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let a = Storage::open(&dir, true).unwrap();
        assert!(Storage::open(&dir, true).is_err());
        drop(a);
        assert!(Storage::open(&dir, true).is_ok());
        fs::remove_dir_all(dir).unwrap();
    }
}
