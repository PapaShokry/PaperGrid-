//! Phase 2: isolated SQLite storage. Never overwrite or migrate a working legacy library in place.
use fs2::FileExt;
use rusqlite::{params, Connection, DatabaseName};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs::{self, File, OpenOptions}, path::{Path, PathBuf}, time::Duration};

type R<T> = Result<T, Box<dyn std::error::Error>>;
fn error(s: &str) -> Box<dyn std::error::Error> { std::io::Error::other(s).into() }
fn digest(bytes: &[u8]) -> String { format!("{:x}", Sha256::digest(bytes)) }
pub struct Storage { conn: Connection, _lock: File, dir: PathBuf }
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
            CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, json TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS extracted (key TEXT PRIMARY KEY, json TEXT NOT NULL);
            CREATE VIRTUAL TABLE IF NOT EXISTS text_search USING fts5(key UNINDEXED, path UNINDEXED, text);
            CREATE TABLE IF NOT EXISTS inventory (key TEXT PRIMARY KEY, json TEXT NOT NULL, missing INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE IF NOT EXISTS edits (id TEXT PRIMARY KEY, json TEXT NOT NULL, revision INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS edit_history (seq INTEGER PRIMARY KEY, id TEXT NOT NULL, before_json TEXT NOT NULL, after_json TEXT NOT NULL, at TEXT NOT NULL);")?;
        Ok(Self { conn, _lock: lock, dir: dir.canonicalize()? })
    }
    pub fn log(&self,event:&str,code:u16)->R<()> {crate::native_log::write(&self.dir,event,code)?;Ok(())}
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
    pub fn scan(&mut self, roots: &[PathBuf]) -> R<Value> {
        if roots.is_empty() { return Err(error("at least one --root required")); }
        // Each successful scan replaces the entire inventory root set. Legacy docs stay immutable.
        let files = crate::native_scan::inventory(roots, &self.dir)?;
        let tx = self.conn.transaction()?;
        let mut added=0;let mut updated=0;let mut unchanged=0;
        for file in &files {
            let key=file["key"].as_str().ok_or("missing key")?;
            let old=tx.query_row("SELECT json FROM inventory WHERE key=?1",[key],|r|r.get::<_,String>(0));
            match old {
                Ok(raw) if serde_json::from_str::<Value>(&raw)? == *file => unchanged+=1,
                Ok(_) => updated+=1,
                Err(rusqlite::Error::QueryReturnedNoRows) => added+=1,
                Err(e) => return Err(e.into())
            }
        }
        tx.execute("UPDATE inventory SET missing=1",[])?;
        for file in &files {tx.execute("INSERT INTO inventory(key,json,missing) VALUES (?1,?2,0) ON CONFLICT(key) DO UPDATE SET json=excluded.json,missing=0",params![file["key"].as_str(),file.to_string()])?;}
        let missing:u64=tx.query_row("SELECT count(*) FROM inventory WHERE missing=1",[],|r|r.get(0))?;
        // Cached extracted text is valid only for unchanged, present inventory metadata.
        let stale:Vec<String>={
            let mut stmt=tx.prepare("SELECT e.key FROM extracted e LEFT JOIN inventory i ON i.key=e.key WHERE i.key IS NULL OR i.missing=1 OR json_extract(e.json,'$.size')!=json_extract(i.json,'$.size') OR json_extract(e.json,'$.mtime')!=json_extract(i.json,'$.mtime')")?;
            let keys=stmt.query_map([],|r|r.get(0))?.collect::<Result<Vec<_>,_>>()?;keys
        };
        for key in stale {tx.execute("DELETE FROM extracted WHERE key=?1",[&key])?;tx.execute("DELETE FROM text_search WHERE key=?1",[&key])?;}
        tx.commit()?;
        Ok(json!({"engine":"rust","files":files.len(),"added":added,"updated":updated,"unchanged":unchanged,"missing":missing,"sourceFilesOpened":0}))
    }
    pub fn extract(&mut self, path: &Path) -> R<Value> {
        let mut stmt=self.conn.prepare("SELECT key,json FROM inventory WHERE missing=0")?;
        let rows=stmt.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))?.collect::<Result<Vec<_>,_>>()?;
        drop(stmt);
        let canonical=path.canonicalize()?;
        let found=rows.into_iter().find_map(|(key,raw)|{
            let value=serde_json::from_str::<Value>(&raw).ok()?;
            let p=Path::new(value["path"].as_str()?);
            let same = if cfg!(windows) {
                let clean=|p:&Path| p.to_string_lossy().trim_start_matches(r"\\?\").to_lowercase();
                clean(p)==clean(&canonical)
            } else { p==canonical };
            if same {Some((key,value))}else{None}
        }).ok_or("file is not present in current inventory")?;
        let extracted=crate::native_extract::extract(&found.1)?;
        let tx=self.conn.transaction()?;
        tx.execute("INSERT INTO extracted(key,json) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET json=excluded.json",params![found.0,extracted.to_string()])?;
        tx.execute("DELETE FROM text_search WHERE key=?1",[&found.0])?;
        tx.execute("INSERT INTO text_search(key,path,text) VALUES (?1,?2,?3)",params![found.0,found.1["path"].as_str(),crate::norm::normalize(extracted["text"].as_str().unwrap_or(""))])?;
        tx.commit()?;
        Ok(extracted)
    }
    pub fn text_search(&self,query:&str,limit:usize)->R<Value>{
        let normalized=crate::norm::normalize(query);
        // Literal terms only. Never interpret a caller's FTS operators or column selectors.
        let terms:Vec<String>=normalized.split_whitespace().take(32).map(|t|format!("\"{}\"",t.replace('"',"\"\""))).collect();
        if terms.is_empty(){return Ok(json!({"hits":[],"source":"native-fts5"}));}
        let mut stmt=self.conn.prepare("SELECT key,path,snippet(text_search,2,'[',']','...',24),bm25(text_search) FROM text_search WHERE text_search MATCH ?1 ORDER BY bm25(text_search) LIMIT ?2")?;
        let rows=stmt.query_map(params![terms.join(" AND "),limit.clamp(1,200) as u64],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,f64>(3)?)))?.collect::<Result<Vec<_>,_>>()?;
        Ok(json!({"hits":rows.into_iter().map(|(key,path,snippet,rank)|json!({"key":key,"path":path,"snippet":snippet,"rank":rank})).collect::<Vec<_>>(),"source":"native-fts5"}))
    }
    pub fn inventory_list(&self) -> R<Value> {
        let mut stmt=self.conn.prepare("SELECT json,missing FROM inventory ORDER BY key LIMIT 1000")?;
        let rows=stmt.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,bool>(1)?)))?.collect::<Result<Vec<_>,_>>()?;
        let mut files=Vec::new();for (raw,missing) in rows {let mut f:Value=serde_json::from_str(&raw)?;f["missing"]=json!(missing);files.push(f);}
        let total:u64=self.conn.query_row("SELECT count(*) FROM inventory",[],|r|r.get(0))?;
        Ok(json!({"files":files,"total":total,"limit":1000}))
    }
    pub fn search(&self, query: &str, offset: usize, limit: usize) -> R<Value> {
        let q=crate::norm::normalize(query);let terms:Vec<&str>=q.split_whitespace().collect();
        let mut stmt=self.conn.prepare("SELECT COALESCE(e.json,d.json),COALESCE(e.revision,0) FROM documents d LEFT JOIN edits e ON e.id=d.id ORDER BY d.id")?;
        let mut rows=stmt.query([])?;let mut total=0;let mut documents=Vec::new();
        while let Some(row)=rows.next()? {
            let doc:Value=serde_json::from_str(&row.get::<_,String>(0)?)?;
            if doc["missing"]==true || doc["trashed"]==true {continue;}
            let hay=crate::norm::normalize(&["name","path","summary","notes","excerpt"].iter().filter_map(|k|doc[*k].as_str()).collect::<Vec<_>>().join(" "));
            if !terms.iter().all(|t|hay.contains(t)){continue;}
            if total>=offset && documents.len()<limit.min(200){documents.push(json!({"document":doc,"revision":row.get::<_,u64>(1)?}));}
            total+=1;
        }
        Ok(json!({"documents":documents,"total":total,"offset":offset}))
    }
    pub fn document(&self, id: &str) -> R<Value> {
        self.verify()?;
        let original: String = self.conn.query_row("SELECT json FROM documents WHERE id=?1", [id], |r| r.get(0))?;
        let mut doc: Value = serde_json::from_str(&original)?;
        let mut revision = 0u64;
        match self.conn.query_row("SELECT json,revision FROM edits WHERE id=?1", [id], |r| Ok((r.get::<_,String>(0)?, r.get::<_,u64>(1)?))) {
            Ok((text,rev))=>{doc=serde_json::from_str(&text)?;revision=rev;},
            Err(rusqlite::Error::QueryReturnedNoRows)=>{},
            Err(e)=>return Err(e.into())
        }
        Ok(json!({"document":doc,"revision":revision}))
    }
    pub fn edit(&mut self, id: &str, patch: &Value, expected: u64) -> R<Value> {
        let fields = patch.as_object().ok_or("patch must be an object")?;
        if fields.is_empty() { return Err(error("empty patch")); }
        for (key, value) in fields {
            match key.as_str() {
                "notes" | "summary" => { if !value.is_string() { return Err(error("notes and summary must be strings")); } },
                "correspondent" | "docType" | "docDate" | "expiryDate" => { if !value.is_string() && !value.is_null() { return Err(error("expected string or null")); } },
                "amount" => { if !value.is_number() && !value.is_null() { return Err(error("amount must be a number or null")); } },
                "tags" => { if !value.as_array().map(|v| v.iter().all(Value::is_string)).unwrap_or(false) { return Err(error("tags must be an array of string IDs")); } },
                "custom" => { if !value.is_object() { return Err(error("custom must be an object")); } },
                _ => return Err(error("field is not editable; file identity, content versions and paths are protected"))
            }
        }
        let current = self.document(id)?;
        if current["revision"].as_u64() != Some(expected) { return Err(error("revision conflict; reload the document before editing")); }
        let before = current["document"].clone(); let mut after = before.clone();
        for (key, value) in fields {
            if key == "custom" {
                if !after["custom"].is_object() { after["custom"] = json!({}); }
                for (k,v) in value.as_object().unwrap() { after["custom"][k] = v.clone(); }
            } else { after[key] = value.clone(); }
        }
        let tx = self.conn.transaction()?;
        tx.execute("INSERT INTO edits (id,json,revision) VALUES (?1,?2,?3) ON CONFLICT(id) DO UPDATE SET json=excluded.json,revision=excluded.revision", params![id,after.to_string(),expected+1])?;
        tx.execute("INSERT INTO edit_history (id,before_json,after_json,at) VALUES (?1,?2,?3,strftime('%Y-%m-%dT%H:%M:%fZ','now'))",params![id,before.to_string(),after.to_string()])?;
        tx.commit()?;
        self.document(id)
    }
    pub fn history(&self, id: &str) -> R<Value> {
        self.document(id)?;
        let mut stmt = self.conn.prepare("SELECT seq,before_json,after_json,at FROM edit_history WHERE id=?1 ORDER BY seq DESC LIMIT 100")?;
        let rows = stmt.query_map([id], |r| Ok((r.get::<_,u64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?)))?.collect::<Result<Vec<_>,_>>()?;
        let mut result = Vec::new();
        for (seq,before,after,at) in rows { result.push(json!({"seq":seq,"before":serde_json::from_str::<Value>(&before)?,"after":serde_json::from_str::<Value>(&after)?,"at":at})); }
        Ok(json!({"history":result}))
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
        "native-mcp" => { crate::native_mcp::serve(Storage::open(&arg("--data-dir")?,false)?)?; Ok(Value::Null) },
        "native-serve" => {
            let lib=Storage::open(&arg("--data-dir")?,false)?;
            let token=arg("--token-file")?;
            let port=args.iter().position(|a|a=="--port").and_then(|i|args.get(i+1)).map(|s|s.parse::<u16>()).transpose()?.unwrap_or(0);
            let roots:Vec<PathBuf>=args.iter().enumerate().filter(|(i,a)|a.as_str()=="--root" && i+1<args.len()).map(|(i,_)|PathBuf::from(&args[i+1])).collect();
            crate::native_service::serve(lib,port,&token,args.iter().any(|a|a=="--allow-write"),roots)?;
            Ok(json!({"stopped":true}))
        },
        "native-text-search" => {
            let query=args.iter().position(|a|a=="--query").and_then(|i|args.get(i+1)).ok_or("--query required")?;
            Storage::open(&arg("--data-dir")?,false)?.text_search(query,50)
        },
        "native-extract" => Storage::open(&arg("--data-dir")?,false)?.extract(&arg("--path")?),
        "native-scan" | "native-inventory" | "native-watch" => {
            let mut lib=Storage::open(&arg("--data-dir")?,false)?;
            if args[0]=="native-inventory" { lib.inventory_list() } else {
                let roots:Vec<PathBuf>=args.iter().enumerate().filter(|(i,a)|a.as_str()=="--root" && i+1<args.len()).map(|(i,_)|PathBuf::from(&args[i+1])).collect();
                if args[0]=="native-watch" { crate::native_scan::watch(&mut lib,&roots)?; Ok(json!({"stopped":true})) } else { lib.scan(&roots) }
            }
        },
        "native-get" | "native-history" | "native-edit" => {
            let id = args.iter().position(|a| a == "--id").and_then(|i| args.get(i+1)).ok_or("--id required")?;
            let mut lib = Storage::open(&arg("--data-dir")?, false)?;
            match args[0].as_str() {
                "native-get" => lib.document(id),
                "native-history" => lib.history(id),
                _ => {
                    let rev = args.iter().position(|a| a == "--revision").and_then(|i| args.get(i+1)).ok_or("--revision required")?.parse::<u64>()?;
                    let file = arg("--patch-file")?;
                    if fs::metadata(&file)?.len() > 1024*1024 { return Err(error("patch exceeds 1 MiB")); }
                    let patch: Value = serde_json::from_slice(&fs::read(file)?)?;
                    lib.edit(id, &patch, rev)
                }
            }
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
