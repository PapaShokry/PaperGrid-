//! Phase 2: isolated SQLite storage. Never overwrite or migrate a working legacy library in place.
use fs2::FileExt;
use rusqlite::{params, Connection, DatabaseName, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs::{self, File, OpenOptions}, path::{Path, PathBuf}, time::Duration};

type R<T> = Result<T, Box<dyn std::error::Error>>;
fn error(s: &str) -> Box<dyn std::error::Error> { std::io::Error::other(s).into() }
/// Remove the Windows extended-length prefix (`\\?\` and `\\?\UNC\`) so a path is shown and stored
/// the way a user writes it. Identity comparisons use `path_key`, which strips it as well.
pub fn strip_extended(text:&str)->String {
    match text.strip_prefix(r"\\?\UNC\") {
        Some(rest)=>format!(r"\\{rest}"),
        None=>text.strip_prefix(r"\\?\").or_else(||text.strip_prefix("//?/")).unwrap_or(text).to_string()
    }
}

/// Drive roots and operating-system folders are never a library: scanning them would index the
/// whole machine. `key` is a `path_key`, so it is already lowercase on Windows with `/` separators.
fn is_protected_folder(key:&str)->bool{
    let k=key.trim_end_matches('/').to_lowercase();
    if k.is_empty()||k=="/"{return true;}
    let bytes=k.as_bytes();
    if bytes.len()>=2&&bytes[1]==b':'&&bytes[0].is_ascii_alphabetic(){
        let rest=k[2..].trim_start_matches('/');
        if rest.is_empty(){return true;}
        let first=rest.split('/').next().unwrap_or("");
        if rest=="users"{return true;}
        if ["windows","program files","program files (x86)","programdata","system volume information","$recycle.bin"].contains(&first){return true;}
    }
    if cfg!(windows){
        for var in ["SystemRoot","windir","ProgramFiles","ProgramFiles(x86)","ProgramData"]{
            if let Ok(v)=std::env::var(var){let f=path_key_lexical(Path::new(&v));if k==f||k.starts_with(&format!("{f}/")){return true;}}
        }
    }
    let nested=["/etc","/usr","/bin","/sbin","/boot","/sys","/proc","/dev","/system","/lib","/lib64"];
    let exact=["/var","/home","/root","/users","/library","/applications","/opt"];
    nested.iter().any(|f|k==*f||k.starts_with(&format!("{f}/")))||exact.contains(&k.as_str())
}

/// The one identity a file has, whatever path the caller or the OS handed us: resolved when the
/// path exists, separators normalised, the Windows extended prefix removed and case folded there.
/// How much a legacy record carries that the user typed: tags, notes, custom fields, a summary, versions.
fn legacy_weight(d:&Value)->usize{
    d["tags"].as_array().map(|a|a.len()).unwrap_or(0)*3
    +usize::from(d["notes"].as_str().map(|n|!n.trim().is_empty()).unwrap_or(false))*5
    +d["custom"].as_object().map(|o|o.len()).unwrap_or(0)*3
    +usize::from(d["summary"].as_str().map(|n|!n.trim().is_empty()).unwrap_or(false))*2
    +d["versions"].as_array().map(|a|a.len()).unwrap_or(0)
}
/// Several legacy records for one file become one: the record with the most user work wins, tags and
/// versions are unioned, notes and custom fields from the others fill gaps or are appended. Returns
/// the merged record and the ids that were folded into it.
fn merge_legacy_records(docs:&[Value])->(Value,Vec<String>){
    if docs.len()==1{return (docs[0].clone(),vec![]);}
    let mut order:Vec<usize>=(0..docs.len()).collect();
    let sid=|i:usize|docs[i]["id"].as_str().unwrap_or("").to_string();
    order.sort_by(|a,b|legacy_weight(&docs[*b]).cmp(&legacy_weight(&docs[*a])).then(sid(*a).cmp(&sid(*b))));
    let mut out=docs[order[0]].clone();let mut absorbed=Vec::new();
    for &i in &order[1..]{
        let o=&docs[i];absorbed.push(o["id"].as_str().unwrap_or("").to_string());
        if let Some(tags)=o["tags"].as_array(){
            let mine=out["tags"].as_array().cloned().unwrap_or_default();let mut all=mine.clone();
            for t in tags{if !all.contains(t){all.push(t.clone());}}
            if all.len()!=mine.len(){out["tags"]=json!(all);}
        }
        let (a,b)=(out["notes"].as_str().unwrap_or("").trim().to_string(),o["notes"].as_str().unwrap_or("").trim().to_string());
        if a.is_empty()&&!b.is_empty(){out["notes"]=json!(b);}else if !b.is_empty()&&a!=b&&!a.contains(&b){out["notes"]=json!(format!("{a}\n\n{b}"));}
        if let Some(c)=o["custom"].as_object(){
            if !out["custom"].is_object(){out["custom"]=json!({});}
            for (k,v) in c{if out["custom"].get(k).is_none(){out["custom"][k]=v.clone();}}
        }
        if let Some(vs)=o["versions"].as_array(){
            let mut all=out["versions"].as_array().cloned().unwrap_or_default();
            for v in vs{if !all.contains(v){all.push(v.clone());}}
            let stamp=|v:&Value|v["at"].as_str().or_else(||v["createdAt"].as_str()).unwrap_or("").to_string();
            all.sort_by_key(|v|stamp(v));
            out["versions"]=json!(all);
        }
    }
    // Single-value fields are decided by recency, never by input order: the newest `updatedAt` wins,
    // then the record with more user work, then the lower id. An empty value never beats a filled one.
    let mut newest:Vec<usize>=(0..docs.len()).collect();
    newest.sort_by(|a,b|{
        let ta=docs[*a]["updatedAt"].as_str().unwrap_or("");let tb=docs[*b]["updatedAt"].as_str().unwrap_or("");
        tb.cmp(ta).then(legacy_weight(&docs[*b]).cmp(&legacy_weight(&docs[*a]))).then(sid(*a).cmp(&sid(*b)))
    });
    for field in ["summary","title","correspondent","docType","docDate","expiryDate"]{
        let filled=|v:&Value|match v{Value::Null=>false,Value::String(t)=>!t.trim().is_empty(),_=>true};
        if let Some(&i)=newest.iter().find(|&&i|filled(&docs[i][field])){
            if out[field]!=docs[i][field]{
                out[field]=docs[i][field].clone();
                if field=="summary"&&docs[i]["ai"].is_object(){out["ai"]=docs[i]["ai"].clone();}
            }
        }
    }
    (out,absorbed)
}

pub fn path_key(path:&Path)->String {
    let resolved=path.canonicalize().unwrap_or_else(|_|path.to_path_buf());
    path_key_lexical(&resolved)
}

/// The same identity without touching the filesystem, for paths the scanner built from an already
/// canonical root. Cheap enough for a 5,000-file walk.
pub fn path_key_lexical(path:&Path)->String {
    let mut parts:Vec<String>=Vec::new();
    for part in strip_extended(&path.to_string_lossy()).replace('\\',"/").split('/') {
        match part {
            "" | "." => {},
            ".." => { parts.pop(); },
            // "//?/C:/..." and "//?/UNC/server/share/..." keep their drive or server segment.
            other => parts.push(other.to_string()),
        }
    }
    let raw=parts.join("/");
    if cfg!(windows){raw.to_lowercase()}else{raw}
}
fn digest(bytes: &[u8]) -> String { format!("{:x}", Sha256::digest(bytes)) }
/// A parsed file waiting to be committed. Holds no database handle.
pub struct PreparedExtraction { key: String, inventory: Value, extracted: Value, source_bytes: Vec<u8> }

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
            CREATE TABLE IF NOT EXISTS merged_ids (old_id TEXT PRIMARY KEY, kept_id TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS embedding_chunks (id TEXT NOT NULL, n INTEGER NOT NULL, sha256 TEXT NOT NULL, model TEXT NOT NULL, start_char INTEGER NOT NULL, end_char INTEGER NOT NULL, vector TEXT NOT NULL, PRIMARY KEY(id,n));
            CREATE TABLE IF NOT EXISTS embeddings (id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, json TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS roots (seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, path_key TEXT UNIQUE NOT NULL, json TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS live_documents (id TEXT PRIMARY KEY, path_key TEXT UNIQUE NOT NULL, json TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE IF NOT EXISTS applied_model_results (dedupe TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS content_versions (id TEXT NOT NULL, n INTEGER NOT NULL, sha256 TEXT NOT NULL, bytes BLOB NOT NULL, at TEXT NOT NULL, PRIMARY KEY(id,n));
            CREATE TABLE IF NOT EXISTS extracted (key TEXT PRIMARY KEY, json TEXT NOT NULL);
            CREATE VIRTUAL TABLE IF NOT EXISTS text_search USING fts5(key UNINDEXED, path UNINDEXED, text);
            CREATE TABLE IF NOT EXISTS inventory (key TEXT PRIMARY KEY, json TEXT NOT NULL, missing INTEGER NOT NULL DEFAULT 0);
            CREATE INDEX IF NOT EXISTS inventory_path ON inventory(json_extract(json,'$.path'));
            CREATE TABLE IF NOT EXISTS edits (id TEXT PRIMARY KEY, json TEXT NOT NULL, revision INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS edit_history (seq INTEGER PRIMARY KEY, id TEXT NOT NULL, before_json TEXT NOT NULL, after_json TEXT NOT NULL, at TEXT NOT NULL);")?;
        let mut store = Self { conn, _lock: lock, dir: dir.canonicalize()? };
        // Search text is stored normalized. When the normalization rules change, re-index once from the stored text.
        let have: i64 = store.conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if have != crate::norm::NORM_VERSION {
            if store.conn.query_row("SELECT count(*) FROM extracted", [], |r| r.get::<_, i64>(0)).unwrap_or(0) > 0 { store.rebuild_index()?; }
            store.conn.execute_batch(&format!("PRAGMA user_version={}", crate::norm::NORM_VERSION))?;
        }
        Ok(store)
    }
    pub fn roots(&self)->R<Vec<Value>>{
        let mut stmt=self.conn.prepare("SELECT json FROM roots ORDER BY seq")?;
        let raws=stmt.query_map([],|r|r.get::<_,String>(0))?.collect::<Result<Vec<_>,_>>()?;
        raws.into_iter().map(|s|serde_json::from_str(&s).map_err(Into::into)).collect()
    }
    /// The path to show a caller: absolute, in the spelling the user gave, without the Windows
    /// extended-length prefix. Canonicalization is for identity, not for what the UI displays.
    fn display_path(path:&Path)->String{
        let resolved=if path.is_absolute(){path.to_path_buf()}else{
            std::env::current_dir().map(|cwd|cwd.join(path)).unwrap_or_else(|_|path.to_path_buf())
        };
        let text=resolved.to_string_lossy().to_string();
        strip_extended(&text)
    }
    pub fn add_root(&mut self,path:&Path,label:Option<&str>)->R<Value>{
        let canonical=path.canonicalize()?;if !canonical.is_dir(){return Err(error("root must be an existing directory"));}
        let key=path_key(&canonical);
        if is_protected_folder(&key){return Err(error("this folder is a drive root or a system folder and cannot be watched"));}
        if key==path_key(&self.dir)||key.starts_with(&(path_key(&self.dir)+"/"))||path_key(&self.dir).starts_with(&(key.clone()+"/")){return Err(error("root overlaps native data directory"));}
        for root in self.roots()?{let old=path_key(Path::new(root["path"].as_str().ok_or("root path missing")?));
            if key==old{return Ok(root);}
            if key.starts_with(&(old.clone()+"/"))||old.starts_with(&(key.clone()+"/")){return Err(error("root overlaps an existing root"));}
        }
        let id=format!("root_{:x}",Sha256::digest(key.as_bytes()));
        let at:String=self.conn.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')",[],|r|r.get(0))?;
        let shown=Self::display_path(path);
        let root=json!({"id":id,"path":shown,"label":label.map(str::to_string).unwrap_or_else(||canonical.file_name().unwrap_or_default().to_string_lossy().to_string()),"addedAt":at,"lastScanAt":null,"fileCount":0});
        self.conn.execute("INSERT INTO roots(id,path_key,json) VALUES (?1,?2,?3)",params![id,key,root.to_string()])?;Ok(root)
    }
    pub fn remove_root(&mut self,id:&str,remove_documents:bool)->R<bool>{
        let tx=self.conn.transaction()?;
        if remove_documents{
            let ids:Vec<(String,String)>={let mut st=tx.prepare("SELECT id,json FROM live_documents WHERE json_extract(json,'$.rootId')=?1")?;let rows=st.query_map([id],|r|Ok((r.get(0)?,r.get(1)?)))?.collect::<Result<Vec<_>,_>>()?;rows};
            for (doc_id,raw) in ids{let d:Value=serde_json::from_str(&raw)?;let key=path_key(Path::new(d["path"].as_str().unwrap_or("")));
                tx.execute("DELETE FROM extracted WHERE key IN (SELECT key FROM inventory WHERE json_extract(json,'$.path')=?1)",[d["path"].as_str()])?;
                tx.execute("DELETE FROM text_search WHERE key IN (SELECT key FROM inventory WHERE json_extract(json,'$.path')=?1)",[d["path"].as_str()])?;
                tx.execute("DELETE FROM inventory WHERE json_extract(json,'$.path')=?1",[d["path"].as_str()])?;
                tx.execute("DELETE FROM live_documents WHERE path_key=?1",[key])?;
                // Keep imported snapshot immutable; tombstone suppresses fallback reads.
                tx.execute("INSERT INTO edits(id,json,revision) VALUES (?1,?2,1) ON CONFLICT(id) DO UPDATE SET json=excluded.json,revision=edits.revision+1",params![doc_id,json!({"id":doc_id,"trashed":true,"missing":true,"removedRoot":true}).to_string()])?;
            }
        }
        let count=tx.execute("DELETE FROM roots WHERE id=?1",[id])?;tx.commit()?;Ok(count>0)
    }
    pub fn scan_roots(&mut self)->R<Value>{
        let roots=self.roots()?;let paths:Vec<PathBuf>=roots.iter().filter_map(|r|r["path"].as_str().map(PathBuf::from)).filter(|p|p.is_dir()).collect();
        // Folders that are not reachable are left out of the scan, so their documents are never marked missing by it.
        if paths.is_empty(){return Ok(json!({"engine":"rust","files":0,"added":0,"updated":0,"unchanged":0,"missing":0,"sourceFilesOpened":0}));}
        let result=self.scan(&paths)?;
        let at:String=self.conn.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')",[],|r|r.get(0))?;
        for mut root in roots{let id=root["id"].as_str().ok_or("root id missing")?.to_string();
            if !root["path"].as_str().map(|p|Path::new(p).is_dir()).unwrap_or(false){continue;}
            let count:u64=self.conn.query_row("SELECT count(*) FROM live_documents WHERE json_extract(json,'$.rootId')=?1 AND COALESCE(json_extract(json,'$.missing'),0)=0",[&id],|r|r.get(0))?;
            root["fileCount"]=json!(count);root["lastScanAt"]=json!(at);self.conn.execute("UPDATE roots SET json=?2 WHERE id=?1",params![id,root.to_string()])?;
        }Ok(result)
    }
    pub fn edit_current(&mut self,id:&str,patch:&Value)->R<Value>{
        let revision=self.document(id)?["revision"].as_u64().ok_or("missing revision")?;
        // Storage owns the OS exclusive lease, so no concurrent writer can intervene.
        self.edit(id,patch,revision)
    }
    pub fn version_list(&self,id:&str)->R<Value>{Ok(json!({"versions":self.document(id)?["document"]["versions"]}))}
    pub fn version_read(&self,id:&str,n:u64)->R<Vec<u8>>{
        let (bytes,sha):(Vec<u8>,String)=self.conn.query_row("SELECT bytes,sha256 FROM content_versions WHERE id=?1 AND n=?2",params![id,n],|r|Ok((r.get(0)?,r.get(1)?)))?;
        if digest(&bytes)!=sha{return Err(error("stored version hash mismatch"));}Ok(bytes)
    }
    /// The extracted text of one document, when extraction has run for its file. Missing files,
    /// documents never extracted and cloud placeholders all return None; a caller never gets an error.
    pub fn read_text(&self,id:&str)->R<Option<String>>{
        let Ok(doc)=self.document(id) else {return Ok(None)};
        let Some(path)=doc["document"]["path"].as_str().filter(|p|!p.is_empty()) else {return Ok(None)};
        let key=path_key_lexical(Path::new(path));
        let raw:Option<String>=self.conn.query_row("SELECT json FROM extracted WHERE key=?1",[&key],|r|r.get(0)).ok();
        Ok(raw.and_then(|raw|serde_json::from_str::<Value>(&raw).ok()).and_then(|j|j["text"].as_str().map(str::to_string)))
    }
    /// Forget every record whose file has left the watched folders, matching the old engine's
    /// purge: live row, edits, versions, history and the leftover inventory, extraction and search
    /// rows go; an imported record for the same document goes too, and the imported snapshot is
    /// amended and re-digested so the integrity check reflects the purge the user asked for.
    pub fn purge_missing(&mut self)->R<Value>{
        let tx=self.conn.transaction()?;
        let ids:Vec<String>={
            let mut stmt=tx.prepare("SELECT id,json,revision FROM live_documents WHERE json_extract(json,'$.missing')=1 AND COALESCE(json_extract(json,'$.trashed'),0)!=1")?;
            let rows=stmt.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,u64>(2)?)))?.collect::<Result<Vec<_>,_>>()?;
            drop(stmt);
            let mut out=Vec::new();
            for (id,raw,rev) in rows {
                // Re-verify against the disk with the OS itself, so a path written in another form
                // (separators, case, short names) can never get a present file forgotten.
                let mut doc:Value=serde_json::from_str(&raw)?;
                if doc["path"].as_str().map(|p|Path::new(p).exists()).unwrap_or(false) {
                    doc["missing"]=json!(false);
                    tx.execute("UPDATE live_documents SET json=?2,revision=?3 WHERE id=?1",params![id,doc.to_string(),rev+1])?;
                } else { out.push(id); }
            }
            out
        };
        let removed=ids.len() as u64;
        let stale_inventory:u64=tx.query_row("SELECT count(*) FROM inventory WHERE missing=1",[],|r|r.get(0))?;
        for id in &ids {
            tx.execute("DELETE FROM edit_history WHERE id=?1",[id])?;
            tx.execute("DELETE FROM edits WHERE id=?1",[id])?;
            tx.execute("DELETE FROM content_versions WHERE id=?1",[id])?;
            tx.execute("DELETE FROM embedding_chunks WHERE id=?1",[id])?;
            tx.execute("DELETE FROM embeddings WHERE id=?1",[id])?;
            tx.execute("DELETE FROM live_documents WHERE id=?1",[id])?;
            tx.execute("DELETE FROM documents WHERE id=?1",[id])?;
        }
        tx.execute("DELETE FROM extracted WHERE key IN (SELECT key FROM inventory WHERE missing=1)",[])?;
        tx.execute("DELETE FROM text_search WHERE key IN (SELECT key FROM inventory WHERE missing=1)",[])?;
        tx.execute("DELETE FROM inventory WHERE missing=1",[])?;
        let legacy:Option<String>=tx.query_row("SELECT value FROM meta WHERE key='legacy_json'",[],|r|r.get(0)).ok();
        if let Some(raw)=legacy {
            if let Ok(mut db)=serde_json::from_str::<Value>(&raw) {
                if let Some(docs)=db["documents"].as_array_mut() {
                    docs.retain(|d| !ids.contains(&d["id"].as_str().unwrap_or("").to_string()));
                    let raw=db.to_string();
                    tx.execute("UPDATE meta SET value=?1 WHERE key='legacy_json'",[&raw])?;
                    tx.execute("UPDATE meta SET value=?1 WHERE key='source_sha256'",[digest(raw.as_bytes())])?;
                }
            }
        }
        tx.commit()?;
        self.verify()?;
        Ok(json!({"removed":removed,"inventoryRemoved":stale_inventory,"verified":true}))
    }
    /// Rebuild the full-text index from the extracted text already on disk. Cheap enough to run
    /// after a repair: it never re-reads a source file.
    pub fn rebuild_index(&mut self)->R<Value>{
        let tx=self.conn.transaction()?;
        tx.execute("DELETE FROM text_search",[])?;
        let rows:Vec<(String,String,String)>={
            let mut stmt=tx.prepare("SELECT e.key, json_extract(i.json,'$.path'), json_extract(e.json,'$.text') FROM extracted e JOIN inventory i ON i.key=e.key WHERE i.missing=0")?;
            let mut mapped=stmt.query_map([],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
            let mut out=Vec::new();
            for row in &mut mapped { out.push(row?); }
            out
        };
        for (key,path,text) in &rows {
            tx.execute("INSERT INTO text_search(key,path,text) VALUES (?1,?2,?3)",params![key,path,crate::norm::normalize(text)])?;
        }
        let reindexed=rows.len();
        tx.commit()?;
        self.verify()?;
        Ok(json!({"reindexed":reindexed,"verified":true}))
    }
    pub fn dir(&self)->&Path{&self.dir}
    pub fn relocate(&mut self,id:&str,meta:&Value,expected_revision:u64)->R<Value>{
        let current=self.document(id)?;
        if current["revision"].as_u64()!=Some(expected_revision){return Err(error("revision conflict"));}
        let mut after=current["document"].clone();
        let fields=meta.as_object().ok_or("relocation metadata must be an object")?;
        for (k,v) in fields {
            if !["path","name","relPath","folder","missing","trashed","trashPath"].contains(&k.as_str()){return Err(error("unsupported relocation field"));}
            if ["missing","trashed"].contains(&k.as_str()){if !v.is_boolean(){return Err(error("expected boolean"));}}
            else if !v.is_string() && !v.is_null(){return Err(error("expected string or null"));}
            after[k]=v.clone();
        }
        let path=after["path"].as_str().filter(|s|!s.is_empty()).ok_or("relocation path missing")?;
        let key=path_key(Path::new(path));let tx=self.conn.transaction()?;
        tx.execute("UPDATE live_documents SET path_key=?2,json=?3,revision=?4 WHERE id=?1",params![id,key,after.to_string(),expected_revision+1])?;
        tx.execute("DELETE FROM text_search WHERE key IN (SELECT key FROM inventory WHERE json_extract(json,'$.path')=?1)",[current["document"]["path"].as_str()])?;
        tx.execute("INSERT INTO edit_history(id,before_json,after_json,at) VALUES (?1,?2,?3,strftime('%Y-%m-%dT%H:%M:%fZ','now'))",params![id,current["document"].to_string(),after.to_string()])?;
        tx.commit()?;self.document(id)
    }
    pub fn delete_custom_field(&mut self,field:&str)->R<usize>{
        let mut stmt=self.conn.prepare("SELECT id,json,revision FROM live_documents")?;
        let rows=stmt.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,u64>(2)?)))?.collect::<Result<Vec<_>,_>>()?;drop(stmt);
        let tx=self.conn.transaction()?;let mut changed=0;
        for (id,raw,rev) in rows {let mut doc:Value=serde_json::from_str(&raw)?;let before=doc.clone();if let Some(custom)=doc["custom"].as_object_mut(){if custom.remove(field).is_some(){
            tx.execute("UPDATE live_documents SET json=?2,revision=?3 WHERE id=?1",params![id,doc.to_string(),rev+1])?;
            tx.execute("INSERT INTO edit_history(id,before_json,after_json,at) VALUES (?1,?2,?3,strftime('%Y-%m-%dT%H:%M:%fZ','now'))",params![id,before.to_string(),doc.to_string()])?;changed+=1;
        }}}
        tx.commit()?;Ok(changed)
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
        // Every legacy record is kept byte for byte in `documents` (the verified snapshot, and the way
        // back). The live table holds one record per file: records that resolve to the same path are
        // merged, never dropped and never fatal.
        let mut seen_ids=std::collections::HashSet::new();
        let mut groups:Vec<(String,Vec<Value>)>=Vec::new();
        let mut index:std::collections::HashMap<String,usize>=std::collections::HashMap::new();
        for d in db["documents"].as_array().ok_or("missing documents")? {
            let id=d["id"].as_str().ok_or("a legacy record has no id")?;
            if !seen_ids.insert(id.to_string()){return Err(error(&format!("the old library lists the id {id} twice; open the old app, let it repair the library, then migrate again")));}
            tx.execute("INSERT INTO documents VALUES (?1,?2)", params![id, d.to_string()])?;
            if let Some(path)=d["path"].as_str().filter(|p|!p.is_empty()) {
                let key=path_key(Path::new(path));
                match index.get(&key){Some(i)=>groups[*i].1.push(d.clone()),None=>{index.insert(key.clone(),groups.len());groups.push((key,vec![d.clone()]));}}
            }
        }
        let mut merged_records=0u64;let mut merge_report:Vec<Value>=Vec::new();
        for (key,docs) in &groups {
            let (doc,absorbed)=merge_legacy_records(docs);
            for old in &absorbed{tx.execute("INSERT OR IGNORE INTO merged_ids(old_id,kept_id) VALUES (?1,?2)",params![old,doc["id"].as_str()])?;}
            if !absorbed.is_empty(){merged_records+=absorbed.len() as u64;if merge_report.len()<200{merge_report.push(json!({"kept":doc["id"],"merged":absorbed}));}}
            tx.execute("INSERT INTO live_documents(id,path_key,json,revision) VALUES (?1,?2,?3,0)",params![doc["id"].as_str(),key,doc.to_string()])?;
        }
        tx.execute("INSERT INTO meta VALUES ('import_merge',?1)", [json!({"merged":merged_records,"groups":merge_report}).to_string()])?;
        // Re-read the source before committing. The old engine must stay closed during import.
        if fs::read(source.join("db.json"))? != bytes { return Err(error("source changed during import; transaction rolled back")); }
        if let Some(roots)=db["roots"].as_array(){for root in roots{
            if let (Some(id),Some(path))=(root["id"].as_str(),root["path"].as_str()){
                let mut shown=root.clone();shown["path"]=json!(strip_extended(path));
                tx.execute("INSERT OR IGNORE INTO roots(id,path_key,json) VALUES (?1,?2,?3)",params![id,path_key(Path::new(path)),shown.to_string()])?;
            }
        }}
        tx.commit()?;
        self.verify()?;
        let mut st=self.status()?;if merged_records>0{st["mergedDuplicates"]=json!(merged_records);}Ok(st)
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
        let expected: std::collections::HashMap<&str, &Value> = db["documents"].as_array().ok_or("documents array missing")?.iter().map(|d| (d["id"].as_str().unwrap_or(""), d)).collect();
        for (id, text) in actual {
            let d: Value = serde_json::from_str(&text)?;
            if expected.get(id.as_str()).copied() != Some(&d) { return Err(error("document metadata differs from imported snapshot")); }
        }
        Ok(())
    }
    pub fn status(&self) -> R<Value> {
        self.verify()?;
        let mut stmt=self.conn.prepare("SELECT json FROM live_documents UNION ALL SELECT json FROM documents WHERE id NOT IN (SELECT id FROM live_documents UNION SELECT old_id FROM merged_ids)")?;
        let mut rows=stmt.query([])?;let mut documents=0usize;let mut versions=0usize;
        while let Some(row)=rows.next()?{let d:Value=serde_json::from_str(&row.get::<_,String>(0)?)?;documents+=1;versions+=d["versions"].as_array().map_or(0,Vec::len);}
        let imported:u64=self.conn.query_row("SELECT count(*) FROM documents",[],|r|r.get(0))?;
        let on_disk:u64=self.conn.query_row("SELECT count(*) FROM live_documents",[],|r|r.get(0))?;
        let unlinked:u64=self.conn.query_row("SELECT count(*) FROM documents WHERE id NOT IN (SELECT id FROM live_documents UNION SELECT old_id FROM merged_ids)",[],|r|r.get(0))?;
        Ok(json!({"engine":"rust","phase":2,"storage":"sqlite","documents":documents,
            "imported":imported,"onDisk":on_disk,"unlinkedImported":unlinked,
            "versions":versions,"verified":true}))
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
        let persisted_roots=self.roots()?;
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
        // Merge inventory into live document identities, never rewriting the imported snapshot.
        let mut present=std::collections::HashSet::new();
        let imported:Option<String>=tx.query_row("SELECT value FROM meta WHERE key='legacy_json'",[],|r|r.get(0)).ok();
        let imported:Value=imported.and_then(|raw|serde_json::from_str(&raw).ok()).unwrap_or(Value::Null);
        let canonical_roots:Vec<PathBuf>=roots.iter().filter_map(|r|r.canonicalize().ok()).map(|r|PathBuf::from(strip_extended(&r.to_string_lossy()))).collect();
        // Imported records that carry a relative path but no absolute one can still be the same
        // document as a scanned file: adopt them instead of creating a second record for it.
        let mut adoptable:std::collections::HashMap<(String,String),Vec<String>>=std::collections::HashMap::new();
        for d in imported["documents"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
            if d["path"].as_str().map(|p|!p.is_empty()).unwrap_or(false) {continue;}
            let (Some(id),Some(rel))=(d["id"].as_str(),d["relPath"].as_str()) else {continue};
            let rel=rel.replace('\\',"/").trim_start_matches("./").to_string();
            if rel.is_empty() {continue;}
            let root_id=d["rootId"].as_str().unwrap_or("").to_string();
            adoptable.entry((root_id,rel)).or_default().push(id.to_string());
        }
        for file in &files {
            let path=file["path"].as_str().ok_or("missing inventory path")?;
            // The walker built this path from a canonical root, so the key needs no syscall.
            let key=file["key"].as_str().ok_or("missing inventory key")?.to_string();
            let owning_root=canonical_roots.iter().filter(|r|Path::new(path).starts_with(r)).max_by_key(|r|r.components().count()).cloned();
            let mut owning_root_id=String::new();
            let mut rel_path=String::new();
            if let Some(root)=&owning_root {
                let root_key=path_key(root);
                let persisted=&persisted_roots;
                owning_root_id=persisted.iter().chain(imported["roots"].as_array().map(Vec::as_slice).unwrap_or(&[]).iter()).find(|r|r["path"].as_str().map(|p|path_key(Path::new(p))==root_key).unwrap_or(false)).and_then(|r|r["id"].as_str()).map(str::to_string).unwrap_or_else(||format!("root_{:x}",Sha256::digest(root_key.as_bytes())));
                rel_path=Path::new(path).strip_prefix(root).unwrap_or(Path::new(path)).to_string_lossy().replace('\\',"/");
            }
            let existing=tx.query_row("SELECT id,json,revision FROM live_documents WHERE path_key=?1",[&key],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,u64>(2)?)));
            let (id,mut doc,rev)=match existing {
                Ok((id,raw,rev))=>(id,serde_json::from_str::<Value>(&raw)?,rev),
                Err(rusqlite::Error::QueryReturnedNoRows)=>{
                    let adopted=if rel_path.is_empty() {None} else {
                        match adoptable.get(&(owning_root_id.clone(),rel_path.clone())).filter(|c|c.len()==1).map(|c|c[0].clone()) {
                            Some(candidate)=>{
                                let taken:u64=tx.query_row("SELECT count(*) FROM live_documents WHERE id=?1",[&candidate],|r|r.get(0)).unwrap_or(0);
                                let raw:Option<String>=tx.query_row("SELECT json FROM documents WHERE id=?1",[&candidate],|r|r.get(0)).ok();
                                match raw {
                                    Some(raw) if taken==0 && !present.contains(&candidate)=>Some((candidate,serde_json::from_str::<Value>(&raw)?)),
                                    _=>None
                                }
                            },
                            None=>None
                        }
                    };
                    match adopted {
                        Some((id,doc))=>(id,doc,0),
                        None=>{
                            let id=format!("doc_{:x}",Sha256::digest(key.as_bytes()));
                            // A folder that was purged and then added again starts clean: drop the
                            // removal tombstone left under this identity.
                            tx.execute("DELETE FROM edits WHERE id=?1 AND json_extract(json,'$.removedRoot')=1",[&id])?;
                            (id.clone(),json!({"id":id,"versions":[],"custom":{},"tags":[],"notes":"","summary":"","native":true}),0)
                        }
                    }
                },
                Err(e)=>return Err(e.into())
            };
            present.insert(id.clone());
            let before=doc.clone();
            for field in ["path","name","size","mtime","cloudOnly"] {doc[field]=file[field].clone();}
            doc["missing"]=json!(false);
            if owning_root.is_some() {
                doc["rootId"]=json!(owning_root_id);
                doc["relPath"]=json!(rel_path);
                doc["folder"]=json!(Path::new(doc["relPath"].as_str().unwrap_or("")).parent().map(|p|p.to_string_lossy().replace('\\',"/")).unwrap_or_default());
            }
            let ext=Path::new(path).extension().and_then(|s|s.to_str()).unwrap_or("").to_lowercase();
            doc["ext"]=json!(ext);
            let (kind,mime)=match ext.as_str(){"pdf"=>("pdf","application/pdf"),"docx"=>("word","application/vnd.openxmlformats-officedocument.wordprocessingml.document"),"xlsx"=>("sheet","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),"pptx"=>("slides","application/vnd.openxmlformats-officedocument.presentationml.presentation"),"png"=>("image","image/png"),"jpg"|"jpeg"=>("image","image/jpeg"),"txt"|"md"|"csv"|"json"|"xml"|"log"=>("text","text/plain"),_=>("other","application/octet-stream")};
            doc["kind"]=json!(kind);doc["mime"]=json!(mime);
            let content_changed=before["size"]!=doc["size"]||before["mtime"]!=doc["mtime"]||before["cloudOnly"]!=doc["cloudOnly"];
            if content_changed {doc["sha256"]=Value::Null;doc["textLen"]=json!(0);doc["textSource"]=json!("pending");}
            let changed=before!=doc;
            tx.execute("INSERT INTO live_documents(id,path_key,json,revision) VALUES (?1,?2,?3,?4) ON CONFLICT(id) DO UPDATE SET json=excluded.json,revision=excluded.revision",params![id,key,doc.to_string(),rev+u64::from(changed)])?;
        }
        let old:Vec<(String,String,u64)>={let mut s=tx.prepare("SELECT id,json,revision FROM live_documents")?;let rows=s.query_map([],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?.collect::<Result<Vec<_>,_>>()?;rows};
        for (id,raw,rev) in old {
            if present.contains(&id){continue;}
            let mut doc:Value=serde_json::from_str(&raw)?;
            // Root-set scans only mark files under this scan's roots as missing.
            let under=doc["path"].as_str().map(|p|roots.iter().any(|r|{let root=path_key(r);let p=path_key(Path::new(p));p==root||p.starts_with(&(root.trim_end_matches('/').to_string()+"/"))})).unwrap_or(false);
            // A document in the PaperGrid trash is not missing: its file moved on purpose and restore needs it.
            let on_disk=doc["path"].as_str().map(|p|Path::new(p).exists()).unwrap_or(false);
            if under && !on_disk && doc["missing"]!=true && doc["trashed"]!=true {doc["missing"]=json!(true);tx.execute("UPDATE live_documents SET json=?2,revision=?3 WHERE id=?1",params![id,doc.to_string(),rev+1])?;}
        }
        // Cached extracted text is valid only for unchanged, present inventory metadata.
        let stale:Vec<String>={
            let mut stmt=tx.prepare("SELECT e.key FROM extracted e LEFT JOIN inventory i ON i.key=e.key WHERE i.key IS NULL OR i.missing=1 OR json_extract(e.json,'$.size')!=json_extract(i.json,'$.size') OR json_extract(e.json,'$.mtime')!=json_extract(i.json,'$.mtime')")?;
            let keys=stmt.query_map([],|r|r.get(0))?.collect::<Result<Vec<_>,_>>()?;keys
        };
        for key in stale {tx.execute("DELETE FROM extracted WHERE key=?1",[&key])?;tx.execute("DELETE FROM text_search WHERE key=?1",[&key])?;}
        tx.commit()?;
        Ok(json!({"engine":"rust","files":files.len(),"added":added,"updated":updated,"unchanged":unchanged,"missing":missing,"sourceFilesOpened":0}))
    }
    /// Looks the file up in the current inventory. Cheap read; holds the connection only for the query.
    pub fn find_inventory(&self, path: &Path) -> R<(String,Value)> {
        // Fast path: exact stored path through the expression index. Falls back to the full scan
        // for differently spelled paths (case or \\?\ prefix on Windows).
        if let Some(ps)=path.to_str() {
            let hit=self.conn.query_row("SELECT key,json FROM inventory WHERE missing=0 AND json_extract(json,'$.path')=?1 LIMIT 1",[ps],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).optional()?;
            if let Some((key,raw))=hit { if let Ok(v)=serde_json::from_str::<Value>(&raw) { return Ok((key,v)); } }
        }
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
        Ok(found)
    }
    /// Reads and parses the file. Touches no database, so it can run on any thread while the
    /// service keeps its connection free. Hand the result to `commit_extraction`.
    pub fn prepare_extraction(found: (String,Value)) -> R<PreparedExtraction> {
        let path=PathBuf::from(found.1["path"].as_str().ok_or("inventory path missing")?);
        let ext=path.extension().and_then(|s|s.to_str()).unwrap_or("").to_lowercase();
        let extracted=if crate::rich_extract::supported(&ext){crate::rich_extract::extract(&found.1)?}else{crate::native_extract::extract(&found.1)?};
        let (source_bytes,_,_,_)=crate::native_extract::read_guarded(&found.1,&|_|true,crate::rich_extract::MAX_FILE)?;
        if digest(&source_bytes)!=extracted["sha256"].as_str().unwrap_or(""){return Err(error("source changed before version commit"));}
        Ok(PreparedExtraction{key:found.0,inventory:found.1,extracted,source_bytes})
    }
    /// Writes a prepared extraction in one transaction. Refuses if the inventory row changed or went
    /// missing since `find_inventory`, so a result for an old version of the file is never stored.
    pub fn commit_extraction(&mut self, prepared: PreparedExtraction) -> R<Value> {
        let PreparedExtraction{key,inventory,extracted,source_bytes}=prepared;
        let found=(key,inventory);
        let tx=self.conn.transaction()?;
        let current:Option<(String,bool)>=tx.query_row("SELECT json,missing FROM inventory WHERE key=?1",[&found.0],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        match current{
            Some((raw,false)) if serde_json::from_str::<Value>(&raw).ok().as_ref()==Some(&found.1) => {}
            _ => return Err(error("file changed during extraction")),
        }
        let doc_key=path_key(Path::new(found.1["path"].as_str().ok_or("inventory path missing")?));
        let (id,raw,rev):(String,String,u64)=tx.query_row("SELECT id,json,revision FROM live_documents WHERE path_key=?1",[&doc_key],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
        let mut doc:Value=serde_json::from_str(&raw)?;
        let sha=extracted["sha256"].as_str().ok_or("missing extracted hash")?;
        let last_sha=doc["versions"].as_array().and_then(|v|v.last()).and_then(|v|v["sha256"].as_str());
        if last_sha!=Some(sha){
            if !doc["versions"].is_array(){doc["versions"]=json!([]);}
            let n=doc["versions"].as_array().unwrap().iter().filter_map(|v|v["n"].as_u64()).max().unwrap_or(0)+1;
            tx.execute("INSERT INTO content_versions(id,n,sha256,bytes,at) VALUES (?1,?2,?3,?4,strftime('%Y-%m-%dT%H:%M:%fZ','now'))",params![id,n,sha,source_bytes])?;
            doc["versions"].as_array_mut().unwrap().push(json!({"n":n,"sha256":sha,"size":extracted["size"],"nativeStored":true}));
        }
        doc["sha256"]=json!(sha);doc["textLen"]=json!(extracted["text"].as_str().unwrap_or("").chars().count());doc["textSource"]=extracted["source"].clone();
        if let Some(pages)=extracted.get("pages"){doc["pages"]=pages.clone();}
        if extracted["needsOcr"]==true{doc["ocr"]=json!({"status":"pending","engine":null,"error":null});}
        tx.execute("UPDATE live_documents SET json=?2,revision=?3 WHERE id=?1",params![id,doc.to_string(),rev+1])?;
        tx.execute("INSERT INTO extracted(key,json) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET json=excluded.json",params![found.0,extracted.to_string()])?;
        tx.execute("DELETE FROM text_search WHERE key=?1",[&found.0])?;
        tx.execute("INSERT INTO text_search(key,path,text) VALUES (?1,?2,?3)",params![found.0,found.1["path"].as_str(),crate::norm::normalize(extracted["text"].as_str().unwrap_or(""))])?;
        tx.commit()?;
        Ok(extracted)
    }
    /// Finds, parses and commits in one call (the old single-step behavior).
    pub fn extract(&mut self, path: &Path) -> R<Value> {
        let found=self.find_inventory(path)?;
        let prepared=Self::prepare_extraction(found)?;
        self.commit_extraction(prepared)
    }
    pub fn apply_model_result(&mut self,id:&str,kind:&str,result:&Value,expected_sha:&str)->R<Value>{
        let current=self.document(id)?;let mut doc=current["document"].clone();
        if !doc.is_object() || doc["missing"]==true || doc["sha256"].as_str()!=Some(expected_sha){return Err(error("model result is stale or document unavailable"));}
        let rev=current["revision"].as_u64().ok_or("missing revision")?;
        let dedupe=format!("{id}:{kind}:{expected_sha}:{:x}",Sha256::digest(result.to_string().as_bytes()));
        let tx=self.conn.transaction()?;
        let applied:u64=tx.query_row("SELECT count(*) FROM applied_model_results WHERE dedupe=?1",[&dedupe],|r|r.get(0))?;
        if applied>0 {drop(tx);return self.document(id);}
        match kind {
            "summary"=>{doc["summary"]=json!(result["summary"].as_str().ok_or("summary missing")?);},
            "ocr"=>{
                let text=result["text"].as_str().ok_or("OCR text missing")?;
                let key=path_key(Path::new(doc["path"].as_str().ok_or("document path missing")?));
                let inv:String=tx.query_row("SELECT json FROM inventory WHERE key=?1 AND missing=0",[&key],|r|r.get(0))?;
                let inv:Value=serde_json::from_str(&inv)?;
                let extracted=json!({"text":text,"source":"native-ocr","sha256":expected_sha,"size":inv["size"],"mtime":inv["mtime"]});
                tx.execute("INSERT INTO extracted(key,json) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET json=excluded.json",params![key,extracted.to_string()])?;
                tx.execute("DELETE FROM text_search WHERE key=?1",[&key])?;
                tx.execute("INSERT INTO text_search(key,path,text) VALUES (?1,?2,?3)",params![key,doc["path"].as_str(),crate::norm::normalize(text)])?;
                doc["textLen"]=json!(text.chars().count());doc["textSource"]=json!("native-ocr");doc["ocr"]=json!({"status":"done","engine":"native-model","error":null});
            },
            "embedding"=>{
                let vector=result["vector"].as_array().ok_or("embedding vector missing")?;
                if vector.is_empty()||vector.len()>65536||!vector.iter().all(|v|v.as_f64().map(f64::is_finite).unwrap_or(false)){return Err(error("invalid embedding vector"));}
                tx.execute("CREATE TABLE IF NOT EXISTS embeddings (id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, json TEXT NOT NULL)",[])?;
                tx.execute("INSERT INTO embeddings(id,sha256,json) VALUES (?1,?2,?3) ON CONFLICT(id) DO UPDATE SET sha256=excluded.sha256,json=excluded.json",params![id,expected_sha,result.to_string()])?;
            },
            _=>return Err(error("unsupported model result kind"))
        }
        tx.execute("UPDATE live_documents SET json=?2,revision=?3 WHERE id=?1",params![id,doc.to_string(),rev+1])?;
        tx.execute("INSERT INTO edit_history(id,before_json,after_json,at) VALUES (?1,?2,?3,strftime('%Y-%m-%dT%H:%M:%fZ','now'))",params![id,current["document"].to_string(),doc.to_string()])?;
        tx.execute("INSERT INTO applied_model_results(dedupe) VALUES (?1)",[dedupe])?;
        tx.commit()?;self.document(id)
    }
    /// Replaces every embedding chunk of a document in one transaction. Refused when the document's
    /// content hash is no longer `expected_sha`, so a stale model answer never lands. Each chunk is
    /// `{n, start, end, vector}` with character offsets into the extracted text.
    pub fn apply_chunk_embeddings(&mut self,id:&str,expected_sha:&str,model:&str,chunks:&[Value])->R<u64>{
        let current=self.document(id)?;let doc=&current["document"];
        if !doc.is_object() || doc["missing"]==true || doc["sha256"].as_str()!=Some(expected_sha){return Err(error("chunk embeddings are stale or the document is unavailable"));}
        if chunks.is_empty()||chunks.len()>4096{return Err(error("chunk count out of range"));}
        let mut dim:Option<usize>=None;
        for (i,c) in chunks.iter().enumerate(){
            let v=c["vector"].as_array().ok_or("chunk vector missing")?;
            if v.is_empty()||v.len()>65536||!v.iter().all(|x|x.as_f64().map(f64::is_finite).unwrap_or(false)){return Err(error("invalid chunk vector"));}
            if *dim.get_or_insert(v.len())!=v.len(){return Err(error("chunk vectors differ in length"));}
            let (st,en)=(c["start"].as_u64().ok_or("chunk start missing")?,c["end"].as_u64().ok_or("chunk end missing")?);
            if en<st||c["n"].as_u64()!=Some(i as u64){return Err(error("chunks must be numbered 0.. in order with start <= end"));}
        }
        let tx=self.conn.transaction()?;
        tx.execute("DELETE FROM embedding_chunks WHERE id=?1",[id])?;
        for c in chunks{
            tx.execute("INSERT INTO embedding_chunks(id,n,sha256,model,start_char,end_char,vector) VALUES (?1,?2,?3,?4,?5,?6,?7)",params![id,c["n"].as_u64(),expected_sha,model,c["start"].as_u64(),c["end"].as_u64(),c["vector"].to_string()])?;
        }
        tx.commit()?;Ok(chunks.len() as u64)
    }
    /// Chunks that match the document's current content hash; stale chunks are never returned.
    pub fn chunk_embeddings(&self,id:&str)->R<Vec<Value>>{
        let current=self.document(id)?;let sha=current["document"]["sha256"].as_str().unwrap_or("").to_string();
        let mut stmt=self.conn.prepare("SELECT n,model,start_char,end_char,vector FROM embedding_chunks WHERE id=?1 AND sha256=?2 ORDER BY n")?;
        let rows=stmt.query_map(params![id,sha],|r|Ok((r.get::<_,u64>(0)?,r.get::<_,String>(1)?,r.get::<_,u64>(2)?,r.get::<_,u64>(3)?,r.get::<_,String>(4)?)))?.collect::<Result<Vec<_>,_>>()?;
        rows.into_iter().map(|(n,m,s,e,v)|Ok(json!({"n":n,"model":m,"start":s,"end":e,"vector":serde_json::from_str::<Value>(&v)?}))).collect()
    }
    /// True when the document has no chunks for its current content hash and should be embedded again.
    pub fn chunks_stale(&self,id:&str)->R<bool>{Ok(self.chunk_embeddings(id)?.is_empty())}
    /// Nearest chunks by cosine similarity over current, present documents. Linear, bounded by `limit`.
    pub fn chunk_search(&self,query:&[f64],limit:usize)->R<Vec<Value>>{
        let qn=query.iter().map(|x|x*x).sum::<f64>().sqrt();
        if query.is_empty()||qn==0.0{return Ok(vec![]);}
        let mut stmt=self.conn.prepare("SELECT c.id,c.n,c.start_char,c.end_char,c.vector FROM embedding_chunks c JOIN live_documents d ON d.id=c.id WHERE json_extract(d.json,'$.sha256')=c.sha256 AND COALESCE(json_extract(d.json,'$.missing'),0)!=1 AND COALESCE(json_extract(d.json,'$.trashed'),0)!=1")?;
        let rows=stmt.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,u64>(1)?,r.get::<_,u64>(2)?,r.get::<_,u64>(3)?,r.get::<_,String>(4)?)))?;
        let mut scored:Vec<(f64,String,u64,u64,u64)>=Vec::new();
        for row in rows{
            let (id,n,st,en,v)=row?;
            let Ok(vec)=serde_json::from_str::<Vec<f64>>(&v) else {continue};
            if vec.len()!=query.len(){continue;}
            let vn=vec.iter().map(|x|x*x).sum::<f64>().sqrt();if vn==0.0{continue;}
            let dot:f64=vec.iter().zip(query).map(|(a,b)|a*b).sum();
            scored.push((dot/(vn*qn),id,n,st,en));
        }
        scored.sort_by(|a,b|b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        Ok(scored.into_iter().take(limit.clamp(1,100)).map(|(sc,id,n,st,en)|json!({"id":id,"n":n,"start":st,"end":en,"score":sc})).collect())
    }
    pub fn text_search(&self,query:&str,limit:usize)->R<Value>{
        // Literal terms only (the last one as a prefix). Never interpret a caller's FTS operators or column selectors.
        let Some(fts)=crate::norm::fts_query(query) else{return Ok(json!({"hits":[],"source":"native-fts5"}));};
        let mut stmt=self.conn.prepare("SELECT key,path,snippet(text_search,2,'[',']','...',24),bm25(text_search) FROM text_search WHERE text_search MATCH ?1 ORDER BY bm25(text_search) LIMIT ?2")?;
        let rows=stmt.query_map(params![fts,limit.clamp(1,200) as u64],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,f64>(3)?)))?.collect::<Result<Vec<_>,_>>()?;
        let rows:Vec<_>=rows.into_iter().map(|(key,path,snippet,rank)|{
            // The index holds normalized text; show the document's own words.
            let original=self.conn.query_row("SELECT json FROM extracted WHERE key=?1",[&key],|r|r.get::<_,String>(0)).ok().and_then(|j|serde_json::from_str::<Value>(&j).ok()).and_then(|v|v["text"].as_str().map(str::to_string));
            let snippet=original.and_then(|t|crate::norm::snippet(&t,query)).unwrap_or(snippet);
            (key,path,snippet,rank)}).collect();
        Ok(json!({"hits":rows.into_iter().map(|(key,path,snippet,rank)|json!({"key":key,"path":path,"snippet":snippet,"rank":rank})).collect::<Vec<_>>(),"source":"native-fts5"}))
    }
    pub fn export_version(&self,id:&str,n:u64,file:&Path)->R<Value>{
        let (bytes,sha):(Vec<u8>,String)=self.conn.query_row("SELECT bytes,sha256 FROM content_versions WHERE id=?1 AND n=?2",params![id,n],|r|Ok((r.get(0)?,r.get(1)?)))?;
        if digest(&bytes)!=sha{return Err(error("stored version hash mismatch"));}
        use std::io::Write;
        let mut out=OpenOptions::new().write(true).create_new(true).open(file)?;out.write_all(&bytes)?;out.sync_all()?;
        Ok(json!({"exported":true,"sha256":sha,"bytes":bytes.len()}))
    }
    pub fn inventory_list(&self) -> R<Value> {
        let mut stmt=self.conn.prepare("SELECT json,missing FROM inventory ORDER BY key LIMIT 1000")?;
        let rows=stmt.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,bool>(1)?)))?.collect::<Result<Vec<_>,_>>()?;
        let mut files=Vec::new();for (raw,missing) in rows {let mut f:Value=serde_json::from_str(&raw)?;f["missing"]=json!(missing);files.push(f);}
        // `total` is what is on disk now: rows kept for missing files would inflate the count the
        // user sees after a rename or a delete.
        let present:u64=self.conn.query_row("SELECT count(*) FROM inventory WHERE missing=0",[],|r|r.get(0))?;
        let missing:u64=self.conn.query_row("SELECT count(*) FROM inventory WHERE missing=1",[],|r|r.get(0))?;
        Ok(json!({"files":files,"total":present,"missing":missing,"limit":1000}))
    }
    pub fn search(&self, query: &str, offset: usize, limit: usize) -> R<Value> {
        let q=crate::norm::normalize(query);let terms:Vec<&str>=q.split_whitespace().collect();
        let mut stmt=self.conn.prepare("SELECT json,revision FROM live_documents UNION ALL SELECT COALESCE(e.json,d.json),COALESCE(e.revision,0) FROM documents d LEFT JOIN edits e ON e.id=d.id WHERE d.id NOT IN (SELECT id FROM live_documents UNION SELECT old_id FROM merged_ids)")?;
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
        match self.conn.query_row("SELECT json,revision FROM live_documents WHERE id=?1",[id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,u64>(1)?))) {
            Ok((raw,rev))=>return Ok(json!({"document":serde_json::from_str::<Value>(&raw)?,"revision":rev})),
            Err(rusqlite::Error::QueryReturnedNoRows)=>{},Err(e)=>return Err(e.into())
        }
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
                // Reminder dates a user set on the document, and the ones they acknowledged.
                "reminders" => { if !value.as_array().map(|v| v.iter().all(Value::is_string)).unwrap_or(false) { return Err(error("reminders must be an array of ISO date strings")); } },
                "remindersAck" => { if !value.as_object().map(|o| o.values().all(Value::is_string)).unwrap_or(false) { return Err(error("remindersAck maps reminder keys to ISO date strings")); } },
                // A suggestion the model queued for this document; accepting or dismissing clears it.
                "suggest" => { if !value.is_object() && !value.is_null() { return Err(error("suggest must be an object or null")); } },
                _ => return Err(error("field is not editable; file identity, content versions and paths are protected"))
            }
        }
        let current = self.document(id)?;
        if current["revision"].as_u64() != Some(expected) { return Err(error("revision conflict; reload the document before editing")); }
        let before = current["document"].clone(); let mut after = before.clone();
        if !after.is_object(){return Err(error("stored document must be an object"));}
        for (key, value) in fields {
            if key == "custom" {
                if !after["custom"].is_object() { after["custom"] = json!({}); }
                for (k,v) in value.as_object().unwrap() { after["custom"][k] = v.clone(); }
            } else { after[key] = value.clone(); }
        }
        let tx = self.conn.transaction()?;
        tx.execute("INSERT INTO edits (id,json,revision) VALUES (?1,?2,?3) ON CONFLICT(id) DO UPDATE SET json=excluded.json,revision=excluded.revision", params![id,after.to_string(),expected+1])?;
        tx.execute("UPDATE live_documents SET json=?2,revision=?3 WHERE id=?1",params![id,after.to_string(),expected+1])?;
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
            Storage::open(&output, true)?.import(&source).map_err(|e|{
                let m=e.to_string();
                let plain=if m.contains("UNIQUE constraint"){"the old library has records that could not be reconciled (two entries claim the same identity). Nothing was changed. Keep the old app and send the diagnostics file."}
                    else if m.contains("No such file")||m.contains("os error 2"){"a file or folder the migration needs is missing. Nothing was changed."}
                    else if m.contains("os error 5")||m.contains("os error 32")||m.contains("Access is denied"){"a file is locked by another program. Close PaperGrid and OneDrive sync for that folder, then try again. Nothing was changed."}
                    else {return e;};
                error(&format!("{plain} (technical detail: {m})")).into()
            })
        },
        "native-mcp" => { crate::native_mcp::serve(Storage::open(&arg("--data-dir")?,false)?)?; Ok(Value::Null) },
        "native-serve" => {
            // The window keeps this process's stdin open. When the window dies for any reason the pipe closes, and the
            // core exits, so it can never be left running as an orphan that holds the library lock.
            if args.iter().any(|a| a=="--exit-when-stdin-closes") {
                std::thread::spawn(|| { let mut sink=[0u8;256]; let mut i=std::io::stdin(); while matches!(std::io::Read::read(&mut i,&mut sink),Ok(n) if n>0) {} std::process::exit(0); });
            }
            let lib=Storage::open(&arg("--data-dir")?,false)?;
            let token=arg("--token-file")?;
            let port=args.iter().position(|a|a=="--port").and_then(|i|args.get(i+1)).map(|s|s.parse::<u16>()).transpose()?.unwrap_or(0);
            let roots:Vec<PathBuf>=args.iter().enumerate().filter(|(i,a)|a.as_str()=="--root" && i+1<args.len()).map(|(i,_)|PathBuf::from(&args[i+1])).collect();
            crate::native_service::serve(lib,port,&token,args.iter().any(|a|a=="--allow-write"),roots)?;
            Ok(json!({"stopped":true}))
        },
        "native-export-version" => {
            let id=args.iter().position(|a|a=="--id").and_then(|i|args.get(i+1)).ok_or("--id required")?;
            let n=args.iter().position(|a|a=="--version").and_then(|i|args.get(i+1)).ok_or("--version required")?.parse::<u64>()?;
            Storage::open(&arg("--data-dir")?,false)?.export_version(id,n,&arg("--output")?)
        },
        "native-text-search" => {
            let from_file=if args.iter().any(|a|a=="--query-file"){Some(fs::read_to_string(arg("--query-file")?)?)}else{None};
            let query=from_file.as_deref().or_else(||args.iter().position(|a|a=="--query").and_then(|i|args.get(i+1)).map(String::as_str)).ok_or("--query or --query-file required")?;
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

#[cfg(test)]
mod root_tests {
    use super::*;
    #[test]
    fn persisted_roots_scan_and_cleanup_without_source_deletion() {
        let base=std::env::temp_dir().join(format!("pg-roots-{}-{}",std::process::id(),std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&base).unwrap();let source=base.join("legacy");fs::create_dir(&source).unwrap();fs::write(source.join("db.json"),r#"{"version":1,"documents":[]}"#).unwrap();
        let data=base.join("native");let mut store=Storage::open(&data,true).unwrap();store.import(&source).unwrap();
        let root=base.join("files");fs::create_dir(&root).unwrap();fs::write(root.join("report.txt"),"hello").unwrap();
        let r=store.add_root(&root,Some("Reports")).unwrap();assert_eq!(store.add_root(&root,None).unwrap(),r);
        let sub=root.join("sub");fs::create_dir(&sub).unwrap();assert!(store.add_root(&sub,None).is_err());
        assert_eq!(store.scan_roots().unwrap()["files"],1);
        assert_eq!(store.roots().unwrap()[0]["fileCount"],1);
        assert!(store.remove_root(r["id"].as_str().unwrap(),true).unwrap());assert!(store.roots().unwrap().is_empty());
        assert_eq!(store.search("",0,20).unwrap()["total"],0);assert!(root.join("report.txt").exists());
        drop(store);fs::remove_dir_all(base).unwrap();
    }
}

#[cfg(test)]
mod adoption_tests {
    use super::*;
    #[test]
    fn a_legacy_record_with_only_a_relative_path_keeps_its_identity_when_the_file_is_scanned() {
        let base=std::env::temp_dir().join(format!("pg-adopt-{}-{}",std::process::id(),std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&base).unwrap();
        let root=base.join("library");fs::create_dir_all(root.join("bills")).unwrap();
        fs::write(root.join("bills").join("invoice.txt"),"amount 250").unwrap();
        let source=base.join("legacy");fs::create_dir(&source).unwrap();
        fs::write(source.join("db.json"),serde_json::json!({"version":1,
            "roots":[{"id":"r1","path":root.to_string_lossy()}],
            "documents":[{"id":"legacy-1","name":"invoice.txt","relPath":"bills/invoice.txt","rootId":"r1",
                          "tags":["Utilities"],"notes":"kept from the old library","versions":[{"n":1}]}]}).to_string()).unwrap();
        let data=base.join("native");let mut store=Storage::open(&data,true).unwrap();store.import(&source).unwrap();
        let scanned=store.scan(&[root.clone()]).unwrap();
        assert_eq!(scanned["added"],serde_json::json!(1));
        let doc=store.document("legacy-1").expect("the legacy record now carries the scanned file");
        assert_eq!(doc["document"]["tags"],serde_json::json!(["Utilities"]),"the user's tags survive the scan");
        assert_eq!(doc["document"]["notes"],serde_json::json!("kept from the old library"));
        assert_eq!(doc["document"]["relPath"],serde_json::json!("bills/invoice.txt"));
        let status=store.status().unwrap();
        assert_eq!(status["documents"],serde_json::json!(1),"one document, not a duplicate");
        assert_eq!(status["unlinkedImported"],serde_json::json!(0));
        drop(store);fs::remove_dir_all(base).unwrap();
    }
}

#[cfg(test)]
mod library_ops_tests {
    use super::*;
    pub(super) fn seeded_library() -> (std::path::PathBuf,std::path::PathBuf,Storage,String) {
        let base=std::env::temp_dir().join(format!("pg-libops-{}-{}",std::process::id(),std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&base).unwrap();
        let root=base.join("files");fs::create_dir(&root).unwrap();
        fs::write(root.join("invoice.txt"),"invoice amount 250").unwrap();
        let source=base.join("legacy");fs::create_dir(&source).unwrap();
        fs::write(source.join("db.json"),serde_json::json!({"version":1,
            "roots":[{"id":"r1","path":root.to_string_lossy()}],
            "documents":[{"id":"d1","name":"invoice.txt","path":root.join("invoice.txt").to_string_lossy(),"rootId":"r1","versions":[]}]}).to_string()).unwrap();
        let data=base.join("native");let mut store=Storage::open(&data,true).unwrap();store.import(&source).unwrap();
        let scanned=store.scan(&[root.clone()]).unwrap();
        assert_eq!(scanned["added"],serde_json::json!(1));
        (base,root,store,"d1".to_string())
    }

    #[test]
    fn reminders_and_suggestions_are_editable_with_their_shapes_checked() {
        let (base,_root,mut store,id)=seeded_library();
        let doc=store.edit_current(&id,&serde_json::json!({"reminders":["2026-12-25"],"remindersAck":{"2026-12-25":"2026-12-20"},"suggest":{"docType":"Invoice"}})).unwrap();
        assert_eq!(doc["document"]["reminders"],serde_json::json!(["2026-12-25"]));
        assert_eq!(doc["document"]["suggest"]["docType"],serde_json::json!("Invoice"));
        assert!(store.edit_current(&id,&serde_json::json!({"reminders":"soon"})).is_err());
        assert!(store.edit_current(&id,&serde_json::json!({"remindersAck":["2026-12-25"]})).is_err());
        assert!(store.edit_current(&id,&serde_json::json!({"suggest":"dismiss"})).is_err());
        let doc=store.edit_current(&id,&serde_json::json!({"suggest":null})).unwrap();
        assert_eq!(doc["document"]["suggest"],serde_json::json!(null),"dismissing clears the suggestion");
        drop(store);fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn read_text_serves_only_what_extraction_stored() {
        let (base,root,mut store,id)=seeded_library();
        assert_eq!(store.read_text(&id).unwrap(),None,"nothing extracted yet");
        store.extract(&root.join("invoice.txt")).unwrap();
        assert_eq!(store.read_text(&id).unwrap().as_deref(),Some("invoice amount 250"));
        assert_eq!(store.read_text("ghost").unwrap(),None,"an unknown id answers None, not an error");
        drop(store);fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn purge_missing_forgets_left_files_and_rebuild_index_restores_search() {
        let (base,root,mut store,id)=seeded_library();
        store.extract(&root.join("invoice.txt")).unwrap();
        fs::remove_file(root.join("invoice.txt")).unwrap();
        store.scan(&[root.clone()]).unwrap();
        assert_eq!(store.document(&id).unwrap()["document"]["missing"],serde_json::json!(true));
        let purged=store.purge_missing().unwrap();
        assert_eq!(purged["removed"],serde_json::json!(1));
        assert_eq!(purged["inventoryRemoved"],serde_json::json!(1));
        assert!(store.document(&id).is_err(),"the left file's record is gone");
        assert_eq!(store.inventory_list().unwrap()["total"],serde_json::json!(0));
        assert_eq!(store.status().unwrap()["documents"],serde_json::json!(0));
        drop(store);fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn prepare_runs_off_the_connection_and_commit_refuses_a_changed_file() {
        let (base,root,mut store,_id)=seeded_library();
        let found=store.find_inventory(&root.join("invoice.txt")).unwrap();
        // Parsing needs no database handle, so it can run on another thread.
        let prepared=std::thread::spawn(move||Storage::prepare_extraction(found).map_err(|e|e.to_string())).join().unwrap().unwrap();
        let out=store.commit_extraction(prepared).unwrap();
        assert!(out["text"].as_str().unwrap().contains("invoice"));
        assert_eq!(store.text_search("invoice",10).unwrap()["hits"].as_array().unwrap().len(),1);
        // A result prepared for an older version of the file is refused.
        let found=store.find_inventory(&root.join("invoice.txt")).unwrap();
        let mut stale=Storage::prepare_extraction(found).unwrap();
        stale.inventory["mtime"]=serde_json::json!(1);
        assert!(store.commit_extraction(stale).is_err());
        drop(store);fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn arabic_presentation_forms_and_prefix_typing_find_the_document() {
        let (base,root,mut store,_id)=seeded_library();
        // PDF-style text: presentation forms for "الشركة" plus a hamza-on-waw word.
        fs::write(root.join("invoice.txt"),"\u{FE8D}\u{FEDD}\u{FEB5}\u{FEAD}\u{FED9}\u{FE93} \u{0645}\u{0633}\u{0624}\u{0648}\u{0644} amount 250").unwrap();
        store.scan(&[root.clone()]).unwrap();
        store.extract(&root.join("invoice.txt")).unwrap();
        let hits=|q:&str|store.text_search(q,10).unwrap()["hits"].as_array().unwrap().len();
        assert_eq!(hits("الشركة"),1,"plain letters find presentation-form text");
        assert_eq!(hits("الشر"),1,"a typed prefix finds the word");
        assert_eq!(hits("شرك"),1,"a word typed without the article finds it");
        assert_eq!(hits("مسوول"),1,"hamza on waw folds");
        assert_eq!(hits("amo"),1,"prefix works for Latin too");
        assert_eq!(hits("amo 250 zzz"),0,"earlier words stay exact");
        drop(store);fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn an_old_normalization_version_triggers_one_reindex_on_open() {
        let (base,root,mut store,_id)=seeded_library();
        store.extract(&root.join("invoice.txt")).unwrap();
        store.conn.execute_batch("PRAGMA user_version=1").unwrap();
        store.conn.execute("DELETE FROM text_search",[]).unwrap();
        let data=base.join("native");drop(store);
        let store=Storage::open(&data,false).unwrap();
        assert_eq!(store.text_search("invoice",10).unwrap()["hits"].as_array().unwrap().len(),1,"index rebuilt from stored text");
        let v:i64=store.conn.query_row("PRAGMA user_version",[],|r|r.get(0)).unwrap();
        assert_eq!(v,crate::norm::NORM_VERSION);
        drop(store);fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn rebuild_index_recovers_full_text_search_from_the_stored_text() {
        let (base,root,mut store,id)=seeded_library();
        store.extract(&root.join("invoice.txt")).unwrap();
        assert_eq!(store.text_search("invoice",10).unwrap()["hits"].as_array().unwrap().len(),1);
        let rebuilt=store.rebuild_index().unwrap();
        assert_eq!(rebuilt["reindexed"],serde_json::json!(1));
        assert_eq!(store.text_search("invoice",10).unwrap()["hits"].as_array().unwrap().len(),1,"search still works after the rebuild");
        assert_eq!(store.text_search("amount 250",10).unwrap()["hits"].as_array().unwrap().len(),1);
        drop(store);fs::remove_dir_all(base).unwrap();
    }
}

#[cfg(test)]
mod extended_prefix_tests {
    use super::*;
    #[test]
    fn extended_prefixes_are_stripped_for_display_and_identity_agrees() {
        assert_eq!(strip_extended(r"\\?\C:\Users\a\watched"),r"C:\Users\a\watched");
        assert_eq!(strip_extended(r"\\?\UNC\server\share\x"),r"\\server\share\x");
        assert_eq!(strip_extended("//?/C:/a"),"C:/a");
        assert_eq!(strip_extended("/plain/path"),"/plain/path");
        assert_eq!(path_key_lexical(Path::new(r"\\?\C:\Users\a")),path_key_lexical(Path::new(r"C:\Users\a")));
    }
    #[test]
    fn import_shows_a_prefixed_legacy_root_without_the_prefix() {
        let base=std::env::temp_dir().join(format!("pg-prefix-{}-{}",std::process::id(),std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&base).unwrap();
        let source=base.join("legacy");fs::create_dir(&source).unwrap();
        fs::write(source.join("db.json"),serde_json::json!({"version":1,"roots":[{"id":"r1","path":r"\\?\C:\Users\a\watched"}],"documents":[]}).to_string()).unwrap();
        let mut store=Storage::open(&base.join("native"),true).unwrap();store.import(&source).unwrap();
        assert_eq!(store.roots().unwrap()[0]["path"],serde_json::json!(r"C:\Users\a\watched"));
        drop(store);fs::remove_dir_all(base).unwrap();
    }
}

#[cfg(test)]
mod root_safety_tests {
    use super::*;
    #[test]
    fn drive_roots_and_system_folders_are_refused_but_ordinary_folders_are_not() {
        for k in ["c:","c:/","/","c:/windows","c:/windows/system32","c:/program files","c:/program files/app","d:/windows","c:/users","/etc","/usr/lib","/var"] {
            assert!(is_protected_folder(k),"{k} must be refused");
        }
        for k in ["c:/users/eslam/documents","d:/work/library","/home/eslam/docs","/tmp/pg-lib/x","/var/data/lib"] {
            assert!(!is_protected_folder(k),"{k} must be allowed");
        }
    }
    #[test]
    fn a_kept_root_leaves_records_and_a_purged_then_readded_folder_starts_clean() {
        let base=std::env::temp_dir().join(format!("pg-rootdel-{}-{}",std::process::id(),std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&base).unwrap();
        let source=base.join("legacy");fs::create_dir(&source).unwrap();
        fs::write(source.join("db.json"),r#"{"version":1,"documents":[]}"#).unwrap();
        let root=base.join("lib");fs::create_dir(&root).unwrap();fs::write(root.join("a.txt"),"alpha").unwrap();
        let mut store=Storage::open(&base.join("native"),true).unwrap();store.import(&source).unwrap();
        let r=store.add_root(&root,None).unwrap();store.scan_roots().unwrap();
        let id=store.search("",0,10).unwrap()["documents"][0]["document"]["id"].as_str().unwrap().to_string();
        store.edit_current(&id,&serde_json::json!({"notes":"my note"})).unwrap();
        // keep: the record, its note and history stay.
        assert!(store.remove_root(r["id"].as_str().unwrap(),false).unwrap());
        assert_eq!(store.document(&id).unwrap()["document"]["notes"],serde_json::json!("my note"));
        // re-adding the same folder reuses the same record, not a second one.
        store.add_root(&root,None).unwrap();store.scan_roots().unwrap();
        assert_eq!(store.search("",0,10).unwrap()["total"],serde_json::json!(1));
        assert_eq!(store.document(&id).unwrap()["document"]["notes"],serde_json::json!("my note"));
        // purge, then re-add: one fresh live record, not trashed, no leftover note.
        let r2=store.add_root(&root,None).unwrap();
        assert!(store.remove_root(r2["id"].as_str().unwrap(),true).unwrap());
        assert_eq!(store.search("",0,10).unwrap()["total"],serde_json::json!(0));
        store.add_root(&root,None).unwrap();store.scan_roots().unwrap();
        assert_eq!(store.search("",0,10).unwrap()["total"],serde_json::json!(1));
        let doc=store.document(&id).unwrap();
        assert_ne!(doc["document"]["trashed"],serde_json::json!(true),"the tombstone no longer hides the re-added file");
        assert_ne!(doc["document"]["notes"],serde_json::json!("my note"));
        drop(store);fs::remove_dir_all(base).unwrap();
    }
}

#[cfg(test)]
mod trash_survival_tests {
    use super::*;
    use super::library_ops_tests::seeded_library;
    #[test]
    fn a_trashed_document_is_not_marked_missing_by_a_scan_and_survives_purge_missing() {
        let base=std::env::temp_dir().join(format!("pg-trashsurv-{}-{}",std::process::id(),std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&base).unwrap();
        let source=base.join("legacy");fs::create_dir(&source).unwrap();
        fs::write(source.join("db.json"),r#"{"version":1,"documents":[]}"#).unwrap();
        let root=base.join("lib");fs::create_dir(&root).unwrap();fs::write(root.join("a.txt"),"alpha").unwrap();
        let mut store=Storage::open(&base.join("native"),true).unwrap();store.import(&source).unwrap();
        store.scan(&[root.clone()]).unwrap();
        let doc=store.search("",0,10).unwrap();
        let id=doc["documents"][0]["document"]["id"].as_str().unwrap().to_string();
        let rev=doc["documents"][0]["revision"].as_u64().unwrap();
        let path=doc["documents"][0]["document"]["path"].as_str().unwrap().to_string();
        // The file action moves the file away and records trashed=true while path still names the old place.
        fs::remove_file(&path).unwrap();
        store.relocate(&id,&serde_json::json!({"trashed":true,"trashPath":"x"}),rev).unwrap();
        store.scan(&[root.clone()]).unwrap();
        assert_ne!(store.document(&id).unwrap()["document"]["missing"],serde_json::json!(true),"a scan must not flag a trashed file as missing");
        assert_eq!(store.purge_missing().unwrap()["removed"],serde_json::json!(0));
        assert!(store.document(&id).is_ok(),"the trashed record is still there to restore");
        drop(store);fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn a_renamed_present_file_is_never_forgotten_even_if_flagged_missing_under_another_path_form() {
        let base=std::env::temp_dir().join(format!("pg-renamesurv-{}-{}",std::process::id(),std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&base).unwrap();
        let source=base.join("legacy");fs::create_dir(&source).unwrap();
        fs::write(source.join("db.json"),r#"{"version":1,"documents":[]}"#).unwrap();
        let root=base.join("lib");fs::create_dir(&root).unwrap();fs::write(root.join("a.txt"),"alpha").unwrap();
        let mut store=Storage::open(&base.join("native"),true).unwrap();store.import(&source).unwrap();
        store.scan(&[root.clone()]).unwrap();
        let doc=store.search("",0,10).unwrap();
        let id=doc["documents"][0]["document"]["id"].as_str().unwrap().to_string();
        let rev=doc["documents"][0]["revision"].as_u64().unwrap();
        fs::rename(root.join("a.txt"),root.join("B.txt")).unwrap();
        // The record is relocated with an odd path form: backslashes and a different case in the folder.
        let odd=format!("{}\\B.txt",root.to_string_lossy().to_uppercase());
        let odd=if cfg!(windows){odd}else{root.join("B.txt").to_string_lossy().to_string()};
        store.relocate(&id,&serde_json::json!({"path":odd,"name":"B.txt"}),rev).unwrap();
        store.scan(&[root.clone()]).unwrap();
        // Force the worst case: flag it missing, as a path-form mismatch would.
        let cur=store.document(&id).unwrap();
        store.relocate(&id,&serde_json::json!({"missing":true,"path":cur["document"]["path"]}),cur["revision"].as_u64().unwrap()).unwrap();
        let purged=store.purge_missing().unwrap();
        assert_eq!(purged["removed"],serde_json::json!(0),"a file that exists is never purged");
        assert!(store.document(&id).is_ok());
        assert_ne!(store.document(&id).unwrap()["document"]["missing"],serde_json::json!(true));
        drop(store);fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn chunk_embeddings_replace_atomically_refuse_stale_hashes_and_follow_the_document() {
        let (base,root,mut store,id)=seeded_library();
        store.extract(&root.join("invoice.txt")).unwrap();
        let sha=store.document(&id).unwrap()["document"]["sha256"].as_str().unwrap().to_string();
        let ch=vec![serde_json::json!({"n":0,"start":0,"end":5,"vector":[1.0,0.0]}),serde_json::json!({"n":1,"start":5,"end":9,"vector":[0.0,1.0]})];
        assert!(store.chunks_stale(&id).unwrap());
        assert!(store.apply_chunk_embeddings(&id,"deadbeef","m",&ch).is_err(),"stale hash refused");
        assert_eq!(store.apply_chunk_embeddings(&id,&sha,"m",&ch).unwrap(),2);
        assert!(!store.chunks_stale(&id).unwrap());
        let bad=vec![serde_json::json!({"n":0,"start":0,"end":5,"vector":[1.0,0.0]}),serde_json::json!({"n":1,"start":5,"end":9,"vector":[1.0]})];
        assert!(store.apply_chunk_embeddings(&id,&sha,"m",&bad).is_err(),"mixed lengths refused");
        assert_eq!(store.chunk_embeddings(&id).unwrap().len(),2,"a refused write leaves the old chunks");
        let hits=store.chunk_search(&[0.0,2.0],5).unwrap();
        assert_eq!(hits[0]["n"],serde_json::json!(1));
        // The file leaves: its chunks stop answering searches, and purge deletes them.
        fs::remove_file(root.join("invoice.txt")).unwrap();store.scan(&[root.clone()]).unwrap();
        assert!(store.chunk_search(&[0.0,2.0],5).unwrap().is_empty());
        store.purge_missing().unwrap();
        let n:u64=store.conn.query_row("SELECT count(*) FROM embedding_chunks",[],|r|r.get(0)).unwrap();
        assert_eq!(n,0);
        drop(store);fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn an_unreachable_saved_folder_keeps_its_documents_and_does_not_stop_scanning_the_others() {
        let base=std::env::temp_dir().join(format!("pg-unreach-{}-{}",std::process::id(),std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&base).unwrap();
        let legacy=base.join("legacy");fs::create_dir(&legacy).unwrap();
        fs::write(legacy.join("db.json"),r#"{"version":1,"documents":[]}"#).unwrap();
        let (a,b)=(base.join("a"),base.join("b"));fs::create_dir(&a).unwrap();fs::create_dir(&b).unwrap();
        fs::write(a.join("a.txt"),"a").unwrap();fs::write(b.join("b.txt"),"b").unwrap();
        let mut store=Storage::open(&base.join("native"),true).unwrap();store.import(&legacy).unwrap();
        store.add_root(&a,None).unwrap();store.add_root(&b,None).unwrap();
        assert_eq!(store.scan_roots().unwrap()["files"],2);
        // Folder b disappears (an unplugged drive). Its record and documents stay, and a still scans.
        let moved=base.join("b-away");fs::rename(&b,&moved).unwrap();
        fs::write(a.join("a2.txt"),"a2").unwrap();
        let r=store.scan_roots().unwrap();
        assert_eq!(r["files"],2,"only the reachable folder was scanned");
        let docs=store.search("",0,10).unwrap();
        let b_doc=docs["documents"].as_array().unwrap().iter().find(|d|d["document"]["name"]=="b.txt").unwrap();
        assert_ne!(b_doc["document"]["missing"],serde_json::json!(true),"a document in an unreachable folder is not marked missing");
        assert_eq!(store.roots().unwrap().len(),2);
        drop(store);fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn duplicate_legacy_records_for_one_file_are_merged_not_fatal() {
        let base=std::env::temp_dir().join(format!("pg-dupimport-{}-{}",std::process::id(),std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&base).unwrap();
        let src=base.join("legacy");fs::create_dir(&src).unwrap();
        let file=base.join("a.txt");fs::write(&file,"x").unwrap();
        let other=base.join("b.txt");fs::write(&other,"y").unwrap();
        let p=file.to_string_lossy().to_string();
        // The same file under three ids, one spelled with different separators and case on Windows.
        let spelled=if cfg!(windows){p.replace('\\',"/").to_uppercase()}else{format!("{}/./a.txt",base.to_string_lossy())};
        let db=serde_json::json!({"version":1,"documents":[
            {"id":"d1","name":"a.txt","path":p,"tags":[],"notes":"","versions":[]},
            {"id":"d2","name":"a.txt","path":spelled,"tags":["t1","t2"],"notes":"important","custom":{"k":"v"},"versions":[{"at":"2026-01-02","sha256":"s2"}]},
            {"id":"d3","name":"a.txt","path":p,"tags":["t2","t3"],"notes":"","versions":[{"at":"2026-01-01","sha256":"s1"},{"at":"2026-01-02","sha256":"s2"}]},
            {"id":"d4","name":"b.txt","path":other.to_string_lossy(),"tags":[],"notes":"","versions":[]}]});
        fs::write(src.join("db.json"),db.to_string()).unwrap();
        let mut store=Storage::open(&base.join("native"),true).unwrap();
        let st=store.import(&src).unwrap();
        assert_eq!(st["mergedDuplicates"],serde_json::json!(2));
        let docs=store.search("",0,10).unwrap();
        assert_eq!(docs["documents"].as_array().unwrap().len(),2,"one record per file");
        let kept=store.document("d2").unwrap();
        assert_eq!(kept["document"]["tags"],serde_json::json!(["t1","t2","t3"]),"tags are merged");
        assert_eq!(kept["document"]["notes"],serde_json::json!("important"));
        assert_eq!(kept["document"]["custom"]["k"],serde_json::json!("v"));
        let vs=kept["document"]["versions"].as_array().unwrap();
        assert_eq!(vs.len(),2,"versions from both are kept once");
        assert_eq!(vs[0]["sha256"],serde_json::json!("s1"));
        // Nothing is lost: all four legacy records stay in the verified snapshot.
        let n:u64=store.conn.query_row("SELECT count(*) FROM documents",[],|r|r.get(0)).unwrap();
        assert_eq!(n,4);
        drop(store);fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn merging_conflicting_single_value_fields_is_deterministic_and_newest_wins() {
        let a=serde_json::json!({"id":"a","updatedAt":"2026-03-01T00:00:00Z","summary":"old summary","title":"Old title","tags":["x"],"notes":"","versions":[]});
        let b=serde_json::json!({"id":"b","updatedAt":"2026-05-01T00:00:00Z","summary":"new summary","title":"","tags":["y","z"],"notes":"n","versions":[]});
        let c=serde_json::json!({"id":"c","updatedAt":"2026-04-01T00:00:00Z","summary":"","title":"Mid title","tags":[],"notes":"","versions":[]});
        let mut results=Vec::new();
        for order in [[0,1,2],[2,1,0],[1,0,2],[1,2,0]]{
            let docs:Vec<Value>=order.iter().map(|i|[a.clone(),b.clone(),c.clone()][*i].clone()).collect();
            let (m,ids)=merge_legacy_records(&docs);
            assert_eq!(m["summary"],serde_json::json!("new summary"),"newest summary wins");
            assert_eq!(m["title"],serde_json::json!("Mid title"),"an empty newest title does not beat a filled older one; the newest filled one wins");
            assert_eq!(ids.len(),2);
            results.push(m);
        }
        assert!(results.windows(2).all(|w|w[0]==w[1]),"the result does not depend on input order");
        // Equal timestamps fall back to the record with more user work, then the lower id.
        let x=serde_json::json!({"id":"x","updatedAt":"2026-01-01","summary":"from x","tags":[],"notes":"","versions":[]});
        let y=serde_json::json!({"id":"y","updatedAt":"2026-01-01","summary":"from y","tags":["t"],"notes":"","versions":[]});
        assert_eq!(merge_legacy_records(&[x.clone(),y.clone()]).0["summary"],serde_json::json!("from y"));
        assert_eq!(merge_legacy_records(&[y,x]).0["summary"],serde_json::json!("from y"));
    }
}
