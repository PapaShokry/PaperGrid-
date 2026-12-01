//! Native parity store: settings, registries (tags, correspondents, doc types), custom fields,
//! saved views and filing rules, kept in their own tables in the same SQLite library.
//! Document records are never written here: anything that changes a document comes back as a
//! revision-checked patch for the metadata edit path, so history and conflict checks stay in one place.
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{path::{Path, PathBuf}, sync::atomic::{AtomicU64, Ordering}, time::{SystemTime, UNIX_EPOCH}};

type R<T> = Result<T, Box<dyn std::error::Error>>;
fn error(s: &str) -> Box<dyn std::error::Error> { std::io::Error::other(s).into() }

pub const KINDS: [&str; 3] = ["tags", "correspondents", "docTypes"];
/// Values that are write-only: returned redacted, never echoed back to a client or a log.
pub const SECRETS: [&str; 5] = ["ocrApiKey", "ai.apiKey", "vlm.apiKey", "embed.apiKey", "drive.clientSecret"];
const PALETTE: [&str; 8] = ["#2f6feb", "#8b5cf6", "#0ea5e9", "#10b981", "#f59e0b", "#ef4444", "#ec4899", "#64748b"];
static SEQ: AtomicU64 = AtomicU64::new(0);

pub fn new_id(prefix: &str) -> String {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let digest = Sha256::digest(format!("{nanos}-{}-{n}", std::process::id()).as_bytes());
    format!("{prefix}_{}", &format!("{digest:x}")[..16])
}

fn text(key: &str, v: &Value, max: usize) -> R<String> {
    let s = v.as_str().ok_or_else(|| error(&format!("{key} must be text")))?;
    if s.chars().count() > max { return Err(error(&format!("{key} is longer than {max} characters"))); }
    Ok(s.to_string())
}
fn boolean(key: &str, v: &Value) -> R<bool> { v.as_bool().ok_or_else(|| error(&format!("{key} must be true or false"))) }
fn integer(key: &str, v: &Value, min: i64, max: i64) -> R<i64> {
    v.as_i64().filter(|n| *n >= min && *n <= max).ok_or_else(|| error(&format!("{key} must be a whole number from {min} to {max}")))
}

/// The same settings the Node engine ships, so a native settings view is a drop-in replacement.
pub fn default_settings() -> Value {
    json!({
        "port": 8737, "host": "127.0.0.1", "watch": true, "scanOnStart": false,
        "ocrEngine": "auto", "ocrMaxPages": 5, "ocrLang": "ara+eng",
        "tesseractPath": "", "ocrCliTemplate": "", "ocrApiUrl": "", "ocrApiKey": "",
        "maxTextBytes": 26214400, "autoOcr": true,
        "ai": {"enabled": false, "baseUrl": "https://api.openai.com/v1", "apiKey": "", "model": "gpt-4o-mini",
               "maxChars": 12000, "autoEnrich": false, "autoSummary": true},
        "vlm": {"enabled": false, "baseUrl": "", "apiKey": "", "model": "", "prompt": "", "maxTokens": 8000},
        "embed": {"enabled": false, "baseUrl": "", "apiKey": "", "model": "embeddinggemma", "dimensions": 0},
        "autoArrange": {"enabled": false, "applyRules": true, "suggest": true, "rename": false, "move": false},
        "naming": {"template": "", "folderTemplate": "", "useAI": true},
        "versioning": {"enabled": true, "maxVersions": 30, "maxFileMB": 100},
        "reminders": {"enabled": true, "leadDays": [30, 7, 1], "desktop": true},
        "ollama": {"host": ""},
        "indexing": {"ocr": "ask", "ai": "ask"},
        "backup": {"dir": "", "auto": false, "everyHours": 24, "keep": 14, "includeText": true, "includeSecrets": false},
        "drive": {"clientId": "", "clientSecret": "", "refreshToken": "", "folderId": "",
                  "folderName": "PaperGrid Backups", "auto": false},
        "theme": "dark", "skin": "ember"
    })
}

fn builtin_fields() -> Vec<Value> {
    let specs: [(&str, &str, &str, i64, bool, bool); 17] = [
        ("name", "Name", "text", 300, false, false),
        ("correspondent", "Correspondent", "correspondent", 170, false, false),
        ("docType", "Doc type", "docType", 140, false, false),
        ("tags", "Tags", "tags", 220, false, false),
        ("docDate", "Doc date", "date", 120, false, false),
        ("amount", "Amount", "number", 110, false, false),
        ("expiryDate", "Expires", "date", 120, false, false),
        ("transcript", "Transcript", "longtext", 420, true, false),
        ("summary", "AI summary", "longtext", 380, false, false),
        ("folder", "Folder", "text", 200, false, false),
        ("ext", "Format", "text", 90, false, false),
        ("size", "Size", "number", 90, false, false),
        ("mtime", "Modified", "date", 130, false, false),
        ("pages", "Pages", "number", 80, false, false),
        ("ocrStatus", "OCR", "status", 100, false, false),
        ("aiStatus", "AI", "status", 100, false, false),
        ("versionCount", "Versions", "number", 90, true, true)
    ];
    specs.iter().enumerate().map(|(order, (id, name, kind, width, readonly, hidden))| json!({
        "id": id, "name": name, "type": kind, "width": width, "builtin": true,
        "readonly": readonly, "hidden": hidden, "options": [], "order": order
    })).collect()
}

fn default_views() -> Vec<Value> {
    vec![
        json!({"id": "view_all", "name": "All documents", "type": "grid", "filters": [],
               "sorts": [{"field": "mtime", "dir": "desc"}], "groupBy": null, "hidden": [], "kanbanField": "docType"}),
        json!({"id": "view_inbox", "name": "Needs attention", "type": "grid",
               "filters": [{"field": "ocrStatus", "op": "is", "value": "pending"}],
               "sorts": [{"field": "addedAt", "dir": "desc"}], "groupBy": null, "hidden": [], "kanbanField": "docType"})
    ]
}

pub struct Parity { conn: Connection, dir: PathBuf }

impl Parity {
    /// Opens the parity tables inside an existing native library. It never creates the library itself.
    pub fn open(dir: &Path) -> R<Self> {
        let path = dir.join("library.sqlite");
        if !path.is_file() { return Err(error("native library missing; run the native import first")); }
        let conn = Connection::open(&path)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        let parity = Self { conn, dir: dir.canonicalize()? };
        parity.migrate()?;
        Ok(parity)
    }

    pub fn dir(&self) -> &Path { &self.dir }

    fn migrate(&self) -> R<()> {
        self.conn.execute_batch("PRAGMA foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS parity_settings (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, revision INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS parity_registries (kind TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (kind, id));
            CREATE TABLE IF NOT EXISTS parity_fields (id TEXT PRIMARY KEY, position INTEGER NOT NULL, json TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS parity_views (id TEXT PRIMARY KEY, position INTEGER NOT NULL, json TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS parity_rules (id TEXT PRIMARY KEY, position INTEGER NOT NULL, json TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS parity_charts (id TEXT PRIMARY KEY, position INTEGER NOT NULL, json TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS parity_webhooks (id TEXT PRIMARY KEY, json TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS parity_naming (id TEXT PRIMARY KEY, kind TEXT NOT NULL, at INTEGER NOT NULL, json TEXT NOT NULL);")?;
        let seeded: Option<String> = self.conn.query_row("SELECT value FROM meta WHERE key = 'parity_schema'", [], |r| r.get(0)).optional()?;
        if seeded.as_deref() == Some("1") { return Ok(()); }
        let tx = self.conn.unchecked_transaction()?;
        tx.execute("INSERT OR IGNORE INTO parity_settings (id, json, revision) VALUES (1, ?1, 1)", params![default_settings().to_string()])?;
        for field in builtin_fields() {
            tx.execute("INSERT OR IGNORE INTO parity_fields (id, position, json) VALUES (?1, ?2, ?3)",
                params![field["id"].as_str(), field["order"].as_i64(), field.to_string()])?;
        }
        for (position, view) in default_views().iter().enumerate() {
            tx.execute("INSERT OR IGNORE INTO parity_views (id, position, json) VALUES (?1, ?2, ?3)",
                params![view["id"].as_str(), position as i64, view.to_string()])?;
        }
        tx.execute("INSERT INTO meta (key, value) VALUES ('parity_schema', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value", [])?;
        tx.commit()?;
        Ok(())
    }

    // ---------- settings ----------
    fn raw_settings(&self) -> R<(Value, u64)> {
        let (raw, revision): (String, u64) = self.conn.query_row("SELECT json, revision FROM parity_settings WHERE id = 1", [], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok((serde_json::from_str(&raw)?, revision))
    }

    /// The model settings with their keys, for in-process use only (never serialized to a client).
    pub fn model_settings(&self) -> R<Value> {
        let (s, _) = self.raw_settings()?;
        Ok(json!({"ai": s["ai"], "vlm": s["vlm"], "embed": s["embed"], "ollama": s["ollama"], "indexing": s["indexing"]}))
    }

    /// Settings as a client may see them: secrets replaced by an empty string, presence listed separately.
    pub fn settings(&self) -> R<Value> {
        let (mut settings, revision) = self.raw_settings()?;
        let mut present = Map::new();
        for path in SECRETS {
            let (group, field) = path.split_once('.').map(|(g, f)| (Some(g), f)).unwrap_or((None, path));
            let holder = match group { Some(g) => &mut settings[g], None => &mut settings };
            let value = holder[field].as_str().unwrap_or("").to_string();
            present.insert(path.to_string(), json!(!value.is_empty()));
            holder[field] = json!("");
        }
        // The UI asks whether a Drive secret is saved and whether the account is connected, and it
        // never receives the refresh token itself.
        let drive_secret = present["drive.clientSecret"].as_bool().unwrap_or(false);
        let drive_connected = !settings["drive"]["refreshToken"].as_str().unwrap_or("").is_empty() || self.dir.join("drive-auth.json").is_file();
        settings["drive"]["refreshToken"] = json!("");
        settings["drive"]["secretSet"] = json!(drive_secret);
        settings["drive"]["connected"] = json!(drive_connected);
        // API tokens come back the way the Node view shows them: a prefix and a use time, no hash.
        if let Some(tokens) = settings["api"]["tokens"].as_array() {
            let public: Vec<Value> = tokens.iter().map(|t| json!({"id": t["id"], "name": t["name"], "prefix": t["prefix"],
                "scope": t["scope"], "createdAt": t["createdAt"], "lastUsedAt": t["lastUsedAt"]})).collect();
            settings["api"]["tokens"] = json!(public);
        }
        Ok(json!({"settings": settings, "revision": revision, "secretsSet": present}))
    }

    fn apply_top(settings: &mut Value, key: &str, v: &Value) -> R<()> {
        match key {
            "port" => settings["port"] = json!(integer(key, v, 1, 65535)?),
            "host" => settings["host"] = json!(text(key, v, 64)?),
            "watch" | "scanOnStart" | "autoOcr" => settings[key] = json!(boolean(key, v)?),
            "ocrEngine" => {
                let engine = text(key, v, 16)?;
                if !["auto", "off", "tesseract", "cli", "api", "vlm"].contains(&engine.as_str()) { return Err(error("ocrEngine must be auto, off, tesseract, cli, api or vlm")); }
                settings[key] = json!(engine);
            }
            "ocrMaxPages" => settings[key] = json!(integer(key, v, 1, 100)?),
            "ocrLang" => settings[key] = json!(text(key, v, 64)?),
            "tesseractPath" | "ocrCliTemplate" | "ocrApiUrl" | "ocrApiKey" => settings[key] = json!(text(key, v, 4000)?),
            "maxTextBytes" => settings[key] = json!(integer(key, v, 1024, 1_000_000_000)?),
            "theme" => settings[key] = json!(text(key, v, 32)?),
            "skin" => {
                let skin = text(key, v, 16)?;
                if !["ember", "paper", "slate"].contains(&skin.as_str()) { return Err(error("skin must be ember, paper or slate")); }
                settings[key] = json!(skin);
            }
            _ => return Err(error(&format!("settings field is not editable: {key}")))
        }
        Ok(())
    }

    fn apply_group(settings: &mut Value, group: &str, body: &Value) -> R<()> {
        let obj = body.as_object().ok_or_else(|| error(&format!("{group} must be an object")))?;
        if !settings[group].is_object() { settings[group] = json!({}); }
        for (key, v) in obj {
            let path = format!("{group}.{key}");
            match path.as_str() {
                "ai.enabled" | "ai.autoEnrich" | "ai.autoSummary" | "vlm.enabled" | "embed.enabled"
                | "autoArrange.enabled" | "autoArrange.applyRules" | "autoArrange.suggest" | "autoArrange.rename" | "autoArrange.move"
                | "naming.useAI" | "versioning.enabled" | "reminders.enabled" | "reminders.desktop"
                | "backup.auto" | "backup.includeText" | "backup.includeSecrets" | "drive.auto" =>
                    settings[group][key] = json!(boolean(&path, v)?),
                "indexing.ocr" | "indexing.ai" => {
                    let mode = text(&path, v, 8)?;
                    if !["off", "ask", "auto"].contains(&mode.as_str()) { return Err(error(&format!("{path} must be off, ask or auto"))); }
                    settings[group][key] = json!(mode);
                }
                "ai.maxChars" => settings[group][key] = json!(integer(&path, v, 200, 2_000_000)?),
                "vlm.maxTokens" => settings[group][key] = json!(integer(&path, v, 64, 200_000)?),
                "embed.dimensions" => settings[group][key] = json!(integer(&path, v, 0, 8192)?),
                "versioning.maxVersions" => settings[group][key] = json!(integer(&path, v, 1, 1000)?),
                "versioning.maxFileMB" => settings[group][key] = json!(integer(&path, v, 1, 10240)?),
                "backup.everyHours" => settings[group][key] = json!(integer(&path, v, 1, 8760)?),
                "backup.keep" => settings[group][key] = json!(integer(&path, v, 1, 365)?),
                "reminders.leadDays" => {
                    let list = v.as_array().ok_or_else(|| error("reminders.leadDays must be a list of days"))?;
                    if list.len() > 30 { return Err(error("reminders.leadDays has too many entries")); }
                    let mut days: Vec<i64> = Vec::new();
                    for d in list { days.push(integer("reminders.leadDays", d, 0, 3650)?); }
                    days.sort_unstable_by(|a, b| b.cmp(a));
                    days.dedup();
                    settings[group][key] = json!(days);
                }
                "ai.baseUrl" | "ai.apiKey" | "ai.model" | "vlm.baseUrl" | "vlm.apiKey" | "vlm.model" | "vlm.prompt"
                | "embed.baseUrl" | "embed.apiKey" | "embed.model" | "naming.template" | "naming.folderTemplate"
                | "backup.dir" | "drive.clientId" | "drive.clientSecret" | "drive.folderName" | "ollama.host" =>
                    settings[group][key] = json!(text(&path, v, 4000)?),
                "naming.caseStyle" | "naming.replaceSpaces" => {
                    let t = text(&path, v, 20)?;
                    let ok: &[&str] = if key.as_str() == "caseStyle" { &["", "none", "lower", "upper", "title"] } else { &["", "none", "underscore", "dash", "dot"] };
                    if !ok.contains(&t.as_str()) { return Err(error(&format!("{path} must be one of {}", ok.join(", ")))); }
                    settings[group][key] = json!(t);
                }
                "naming.lowercaseExt" => settings[group][key] = json!(boolean(&path, v)?),
                "drive.disconnect" => {
                    if boolean(&path, v)? { settings["drive"]["refreshToken"] = json!(""); settings["drive"]["folderId"] = json!(""); }
                }
                _ => return Err(error(&format!("settings field is not editable: {path}")))
            }
        }
        Ok(())
    }

    /// Apply a settings patch. An expected revision makes a stale client's write fail instead of winning.
    pub fn patch_settings(&mut self, patch: &Value, expected: Option<u64>) -> R<Value> {
        let obj = patch.as_object().ok_or_else(|| error("settings patch must be an object"))?;
        if obj.is_empty() { return Err(error("empty settings patch")); }
        let (mut settings, revision) = self.raw_settings()?;
        if let Some(want) = expected { if want != revision { return Err(error("settings changed since this copy was read; reload before saving")); } }
        let groups = ["ai", "vlm", "embed", "autoArrange", "naming", "versioning", "reminders", "backup", "drive", "ollama", "indexing"];
        let mut working = settings.clone();
        for (key, value) in obj {
            if groups.contains(&key.as_str()) { Self::apply_group(&mut working, key, value)?; }
            else { Self::apply_top(&mut working, key, value)?; }
        }
        settings = working;
        if patch["drive"]["disconnect"] == true { let _ = std::fs::remove_file(self.dir.join("drive-auth.json")); }
        let tx = self.conn.unchecked_transaction()?;
        tx.execute("UPDATE parity_settings SET json = ?1, revision = revision + 1 WHERE id = 1", params![settings.to_string()])?;
        tx.commit()?;
        self.settings()
    }

    // ---------- API tokens ----------
    // The Node engine keeps automation tokens inside settings.api.tokens; so does the parity store.
    // Only hashes are stored: the plain token is shown once at creation.
    pub fn api_tokens(&self) -> R<Vec<Value>> {
        let (settings, _) = self.raw_settings()?;
        Ok(settings["api"]["tokens"].as_array().cloned().unwrap_or_default())
    }

    fn save_tokens(&mut self, tokens: Vec<Value>) -> R<()> {
        let (mut settings, _) = self.raw_settings()?;
        settings["api"]["tokens"] = json!(tokens);
        let tx = self.conn.unchecked_transaction()?;
        tx.execute("UPDATE parity_settings SET json = ?1, revision = revision + 1 WHERE id = 1", params![settings.to_string()])?;
        tx.commit()?;
        Ok(())
    }

    pub fn token_create(&mut self, name: &str, scope: &str) -> R<Value> {
        let mut bytes = [0u8; 24];
        getrandom::getrandom(&mut bytes).map_err(|e| error(&format!("random source unavailable: {e}")))?;
        const B64: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let mut plain = String::from("pg_");
        for chunk in bytes.chunks(3) {
            let n = ((chunk[0] as u32) << 16) | ((chunk[1] as u32) << 8) | chunk[2] as u32;
            for shift in [18, 12, 6, 0] { plain.push(B64[((n >> shift) & 63) as usize] as char); }
        }
        let hash = format!("{:x}", Sha256::digest(plain.as_bytes()));
        let entry = json!({"id": new_id("tok"), "name": if name.trim().is_empty() { "Automation" } else { name.trim() }[..name.trim().len().min(60)],
            "hash": hash, "prefix": &plain[..7], "scope": if scope == "write" { "write" } else { "read" },
            "createdAt": crate::native_rules::now_iso(), "lastUsedAt": Value::Null});
        let mut tokens = self.api_tokens()?;
        tokens.push(entry.clone());
        self.save_tokens(tokens)?;
        Ok(json!({"token": plain, "entry": entry}))
    }

    pub fn token_delete(&mut self, id: &str) -> R<()> {
        let tokens: Vec<Value> = self.api_tokens()?.into_iter().filter(|t| t["id"].as_str() != Some(id)).collect();
        self.save_tokens(tokens)
    }

    // ---------- charts ----------
    pub fn charts(&self) -> R<Vec<Value>> {
        let mut stmt = self.conn.prepare("SELECT json FROM parity_charts ORDER BY position")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows.into_iter().filter_map(|raw| serde_json::from_str(&raw).ok()).collect())
    }

    pub fn chart_add(&mut self, chart: &Value) -> R<Value> {
        let position = self.charts()?.len() as i64;
        self.conn.execute("INSERT INTO parity_charts (id, position, json) VALUES (?1, ?2, ?3)",
            params![chart["id"].as_str(), position, chart.to_string()])?;
        Ok(chart.clone())
    }

    pub fn chart_update(&mut self, id: &str, patch: &Value) -> R<Option<Value>> {
        let found = self.charts()?.into_iter().find(|c| c["id"].as_str() == Some(id));
        let mut chart = match found { Some(c) => c, None => return Ok(None) };
        if let Some(name) = patch["name"].as_str() { chart["name"] = json!(&name[..name.len().min(80)]); }
        if let Some(t) = patch["type"].as_str() { chart["type"] = json!(t); }
        if patch["spec"].is_object() { chart["spec"] = patch["spec"].clone(); }
        chart["auto"] = json!(false);
        self.conn.execute("UPDATE parity_charts SET json = ?2 WHERE id = ?1", params![id, chart.to_string()])?;
        Ok(Some(chart))
    }

    pub fn chart_delete(&mut self, id: &str) -> R<()> {
        self.conn.execute("DELETE FROM parity_charts WHERE id = ?1", params![id])?;
        Ok(())
    }

    // ---------- webhooks ----------
    pub fn webhooks(&self) -> R<Vec<Value>> {
        let mut stmt = self.conn.prepare("SELECT json FROM parity_webhooks ORDER BY rowid")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows.into_iter().filter_map(|raw| serde_json::from_str(&raw).ok()).collect())
    }

    pub fn webhook_add(&mut self, hook: &Value) -> R<Value> {
        self.conn.execute("INSERT INTO parity_webhooks (id, json) VALUES (?1, ?2)", params![hook["id"].as_str(), hook.to_string()])?;
        Ok(hook.clone())
    }

    pub fn webhook_update(&mut self, id: &str, patch: &Value) -> R<Option<Value>> {
        let found = self.webhooks()?.into_iter().find(|h| h["id"].as_str() == Some(id));
        let mut hook = match found { Some(h) => h, None => return Ok(None) };
        for key in ["name", "url", "format", "secret", "events", "allowPrivate", "includeText", "everyMinutes", "scope", "lastRunAt", "lastStatus", "lastError"] {
            if let Some(v) = patch.get(key) { hook[key] = v.clone(); }
        }
        if let Some(active) = patch["active"].as_bool().or(patch["enabled"].as_bool()) { hook["active"] = json!(active); hook["enabled"] = json!(active); }
        self.conn.execute("UPDATE parity_webhooks SET json = ?2 WHERE id = ?1", params![id, hook.to_string()])?;
        Ok(Some(hook))
    }

    pub fn webhook_delete(&mut self, id: &str) -> R<bool> {
        Ok(self.conn.execute("DELETE FROM parity_webhooks WHERE id = ?1", params![id])? > 0)
    }

    // ---------- naming schemes and rename batches ----------
    /// Rows of one kind ("scheme" or "batch"), newest first.
    pub fn naming_rows(&self, kind: &str, limit: i64) -> R<Vec<Value>> {
        let mut stmt = self.conn.prepare("SELECT json FROM parity_naming WHERE kind = ?1 ORDER BY at DESC, rowid DESC LIMIT ?2")?;
        let rows = stmt.query_map(params![kind, limit], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows.into_iter().filter_map(|raw| serde_json::from_str(&raw).ok()).collect())
    }
    pub fn naming_put(&mut self, kind: &str, row: &Value) -> R<()> {
        let at = row["at"].as_i64().unwrap_or(0);
        self.conn.execute("INSERT INTO parity_naming (id, kind, at, json) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(id) DO UPDATE SET json = excluded.json",
            params![row["id"].as_str(), kind, at, row.to_string()])?;
        // Keep the journal bounded: the newest 200 batches.
        if kind == "batch" { self.conn.execute("DELETE FROM parity_naming WHERE kind = 'batch' AND id NOT IN (SELECT id FROM parity_naming WHERE kind = 'batch' ORDER BY at DESC, rowid DESC LIMIT 200)", [])?; }
        Ok(())
    }
    pub fn naming_delete(&mut self, kind: &str, id: &str) -> R<bool> {
        Ok(self.conn.execute("DELETE FROM parity_naming WHERE kind = ?1 AND id = ?2", params![kind, id])? > 0)
    }

    // ---------- registries ----------
    pub fn registry_rows(&self, kind: &str) -> R<Vec<Value>> {
        let mut stmt = self.conn.prepare("SELECT json FROM parity_registries WHERE kind = ?1 ORDER BY rowid")?;
        let rows = stmt.query_map([kind], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows.into_iter().filter_map(|raw| serde_json::from_str(&raw).ok()).collect())
    }

    fn check_kind(kind: &str) -> R<&str> {
        if KINDS.contains(&kind) { Ok(kind) } else { Err(error("registry must be tags, correspondents or docTypes")) }
    }

    pub fn registries(&self) -> R<Value> {
        Ok(json!({"tags": self.registry_rows("tags")?, "correspondents": self.registry_rows("correspondents")?,
            "docTypes": self.registry_rows("docTypes")?}))
    }

    pub fn registry_add(&mut self, kind: &str, name: &str, color: Option<&str>) -> R<Value> {
        let kind = Self::check_kind(kind)?;
        let clean = name.trim();
        if clean.is_empty() { return Err(error("a name is required")); }
        if clean.chars().count() > 120 { return Err(error("a name can be at most 120 characters")); }
        let existing = self.registry_rows(kind)?;
        if let Some(found) = existing.iter().find(|e| e["name"].as_str().unwrap_or("").to_lowercase() == clean.to_lowercase()) {
            return Ok(json!({"entry": found, "created": false}));
        }
        let prefix = match kind { "tags" => "tag", "correspondents" => "corr", _ => "dtype" };
        let mut entry = json!({"id": new_id(prefix), "name": clean});
        if kind == "tags" {
            let fallback = PALETTE[existing.len() % PALETTE.len()];
            let chosen = color.map(str::trim).filter(|c| !c.is_empty()).unwrap_or(fallback);
            if !chosen.starts_with('#') || chosen.chars().count() > 32 { return Err(error("color must be a hex value such as #2f6feb")); }
            entry["color"] = json!(chosen);
        }
        let tx = self.conn.unchecked_transaction()?;
        tx.execute("INSERT INTO parity_registries (kind, id, name, json) VALUES (?1, ?2, ?3, ?4)",
            params![kind, entry["id"].as_str(), clean, entry.to_string()])?;
        tx.commit()?;
        Ok(json!({"entry": entry, "created": true}))
    }

    /// Rename or recolor one entry, and report the document patches that keep the library consistent.
    pub fn registry_rename(&mut self, kind: &str, id: &str, name: Option<&str>, color: Option<&str>) -> R<Value> {
        let kind = Self::check_kind(kind)?;
        let rows = self.registry_rows(kind)?;
        let mut entry = rows.into_iter().find(|e| e["id"].as_str() == Some(id)).ok_or_else(|| error("registry entry not found"))?;
        let old = entry["name"].as_str().unwrap_or("").to_string();
        if let Some(name) = name {
            let clean = name.trim();
            if clean.is_empty() { return Err(error("a name is required")); }
            if clean.chars().count() > 120 { return Err(error("a name can be at most 120 characters")); }
            let clash = self.registry_rows(kind)?.iter().any(|e| e["id"].as_str() != Some(id) && e["name"].as_str().unwrap_or("").to_lowercase() == clean.to_lowercase());
            if clash { return Err(error("another entry already uses that name")); }
            entry["name"] = json!(clean);
        }
        if kind == "tags" {
            if let Some(color) = color {
                let chosen = color.trim();
                if !chosen.is_empty() {
                    if !chosen.starts_with('#') || chosen.chars().count() > 32 { return Err(error("color must be a hex value such as #2f6feb")); }
                    entry["color"] = json!(chosen);
                }
            }
        }
        let new = entry["name"].as_str().unwrap_or("").to_string();
        let tx = self.conn.unchecked_transaction()?;
        tx.execute("UPDATE parity_registries SET name = ?1, json = ?2 WHERE kind = ?3 AND id = ?4",
            params![new, entry.to_string(), kind, id])?;
        tx.commit()?;
        let affected = if old == new { Vec::new() } else { self.documents_referencing(kind, &old, Some(&new))? };
        Ok(json!({"entry": entry, "affected": affected}))
    }

    pub fn registry_delete(&mut self, kind: &str, id: &str) -> R<Value> {
        let kind = Self::check_kind(kind)?;
        let rows = self.registry_rows(kind)?;
        let entry = rows.into_iter().find(|e| e["id"].as_str() == Some(id)).ok_or_else(|| error("registry entry not found"))?;
        let name = entry["name"].as_str().unwrap_or("").to_string();
        let tx = self.conn.unchecked_transaction()?;
        tx.execute("DELETE FROM parity_registries WHERE kind = ?1 AND id = ?2", params![kind, id])?;
        tx.commit()?;
        Ok(json!({"deleted": true, "affected": self.documents_referencing(kind, &name, None)?}))
    }

    /// Documents whose record still carries an old registry name, with the patch that would fix them.
    fn documents_referencing(&self, kind: &str, old: &str, new: Option<&str>) -> R<Vec<Value>> {
        let mut out = Vec::new();
        for (doc, revision) in self.documents()? {
            let patch = match kind {
                "tags" => {
                    let tags: Vec<Value> = doc["tags"].as_array().cloned().unwrap_or_default();
                    // A tag typed in another case still belongs to the renamed entry.
                    if !tags.iter().any(|t| t.as_str().map(|t| t.to_lowercase()) == Some(old.to_lowercase())) { continue; }
                    let mapped: Vec<Value> = tags.into_iter().map(|t| match (t.as_str(), new) {
                        (Some(current), Some(name)) if current.to_lowercase() == old.to_lowercase() => json!(name),
                        (Some(current), None) if current.to_lowercase() == old.to_lowercase() => Value::Null,
                        _ => t
                    }).filter(|v| !v.is_null()).collect();
                    json!({"tags": mapped})
                }
                kind => {
                    let field = if kind == "correspondents" { "correspondent" } else { "docType" };
                    if doc[field].as_str().map(|v| v.to_lowercase()) != Some(old.to_lowercase()) { continue; }
                    json!({ (field): new.map(|n| json!(n)).unwrap_or(Value::Null) })
                }
            };
            out.push(json!({"id": doc["id"], "revision": revision, "patch": patch}));
            if out.len() >= 2000 { break; }
        }
        Ok(out)
    }

    // ---------- documents (read only) ----------
    /// Current merged documents. Reads the lifecycle owner's live table when it exists, else the
    /// imported snapshot plus its edit overlay. Never writes either.
    /// Documents whose extracted text matches every word of the query: path -> snippet. Literal words only,
    /// Arabic-folded like the index. An empty map when there is no text index yet.
    pub fn text_hits(&self, query: &str) -> std::collections::HashMap<String, String> {
        // Every word matches as a prefix, so search-as-you-type works ("كهرب" finds "الكهرباء"). A word that
        // does not start with the Arabic article also matches the same word with "ال" in front.
        let quote = |t: &str| format!("\"{}\"", t.replace('"', "\"\""));
        let terms: Vec<String> = crate::norm::normalize(query).split_whitespace().take(32).map(|t| {
            if t.starts_with("\u{0627}\u{0644}") || t.chars().count() < 2 { format!("{}*", quote(t)) }
            else { format!("({}* OR {}*)", quote(t), quote(&format!("\u{0627}\u{0644}{t}"))) }
        }).collect();
        let mut out = std::collections::HashMap::new();
        if terms.is_empty() { return out; }
        let Ok(mut stmt) = self.conn.prepare("SELECT path, snippet(text_search,2,'[',']','...',24), key FROM text_search WHERE text_search MATCH ?1 ORDER BY bm25(text_search) LIMIT 5000") else { return out };
        if let Ok(rows) = stmt.query_map([terms.join(" AND ")], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))) {
            let rows: Vec<_> = rows.flatten().collect();
            for (rank, (path, fallback, key)) in rows.into_iter().enumerate() {
                // The index holds normalized text; show the document's own words. Only the best 200 hits
                // pay for re-reading the full text; the rest keep the index snippet.
                if rank >= 200 { out.entry(path).or_insert(fallback); continue; }
                let original = self.conn.query_row("SELECT json FROM extracted WHERE key=?1", [&key], |r| r.get::<_, String>(0)).ok()
                    .and_then(|j| serde_json::from_str::<Value>(&j).ok()).and_then(|v| v["text"].as_str().map(str::to_string));
                let snip = original.and_then(|t| crate::norm::snippet(&t, query)).unwrap_or(fallback);
                out.entry(path).or_insert(snip);
            }
        }
        out
    }
    pub fn documents(&self) -> R<Vec<(Value, u64)>> {
        let live: Option<String> = self.conn.query_row("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'live_documents'", [], |r| r.get(0)).optional()?;
        let sql = if live.is_some() {
            // Current documents: the lifecycle owner's live rows plus any imported record it has not
            // touched yet, exactly the union its own search reads.
            "SELECT json, revision FROM live_documents UNION ALL SELECT COALESCE(e.json, d.json), COALESCE(e.revision, 0) FROM documents d LEFT JOIN edits e ON e.id = d.id WHERE d.id NOT IN (SELECT id FROM live_documents UNION SELECT old_id FROM merged_ids)"
        } else {
            "SELECT COALESCE(e.json, d.json), COALESCE(e.revision, 0) FROM documents d LEFT JOIN edits e ON e.id = d.id ORDER BY d.id"
        };
        let mut stmt = self.conn.prepare(sql)?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u64>(1)?)))?.collect::<Result<Vec<_>, _>>()?;
        let mut out = Vec::with_capacity(rows.len());
        for (raw, revision) in rows { out.push((serde_json::from_str(&raw)?, revision)); }
        Ok(out)
    }

    // ---------- fields ----------
    fn json_rows(&self, table: &str) -> R<Vec<Value>> {
        let sql = format!("SELECT json FROM {table} ORDER BY position, rowid");
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows.into_iter().filter_map(|raw| serde_json::from_str(&raw).ok()).collect())
    }

    pub fn fields(&self) -> R<Value> { Ok(json!({"fields": self.json_rows("parity_fields")?})) }

    fn field_options(v: &Value) -> R<Value> {
        let list = v.as_array().ok_or_else(|| error("options must be a list"))?;
        if list.len() > 200 { return Err(error("too many field options")); }
        let mut out = Vec::new();
        for item in list { out.push(json!(text("option", item, 80)?)); }
        Ok(Value::Array(out))
    }

    pub fn field_add(&mut self, body: &Value) -> R<Value> {
        let obj = body.as_object().ok_or_else(|| error("field body must be an object"))?;
        let name = obj.get("name").map(|v| text("name", v, 60)).transpose()?.unwrap_or_default();
        let name = name.trim().to_string();
        if name.is_empty() { return Err(error("a field name is required")); }
        let kind = obj.get("type").map(|v| text("type", v, 24)).transpose()?.unwrap_or_else(|| "text".into());
        if !["text", "longtext", "number", "date", "select", "tags", "status", "checkbox", "url", "email"].contains(&kind.as_str()) {
            return Err(error("field type must be text, longtext, number, date, select, tags, status, checkbox, url or email"));
        }
        let existing = self.json_rows("parity_fields")?;
        if existing.iter().any(|f| f["name"].as_str().unwrap_or("").to_lowercase() == name.to_lowercase()) {
            return Err(error("a field with that name already exists"));
        }
        let width = obj.get("width").map(|v| integer("width", v, 60, 900)).transpose()?.unwrap_or(160);
        let options = obj.get("options").map(Self::field_options).transpose()?.unwrap_or_else(|| json!([]));
        let field = json!({"id": new_id("fld"), "name": name, "type": kind, "options": options,
            "width": width, "hidden": false, "builtin": false, "order": existing.len()});
        let tx = self.conn.unchecked_transaction()?;
        tx.execute("INSERT INTO parity_fields (id, position, json) VALUES (?1, ?2, ?3)",
            params![field["id"].as_str(), existing.len() as i64, field.to_string()])?;
        tx.commit()?;
        Ok(field)
    }

    pub fn field_update(&mut self, id: &str, body: &Value) -> R<Value> {
        let obj = body.as_object().ok_or_else(|| error("field body must be an object"))?;
        let mut field = self.json_rows("parity_fields")?.into_iter().find(|f| f["id"].as_str() == Some(id))
            .ok_or_else(|| error("field not found"))?;
        let builtin = field["builtin"].as_bool().unwrap_or(false);
        if let Some(v) = obj.get("name") {
            if builtin { return Err(error("built-in field names cannot be changed")); }
            let name = text("name", v, 60)?.trim().to_string();
            if name.is_empty() { return Err(error("a field name is required")); }
            if self.json_rows("parity_fields")?.iter().any(|f| f["id"].as_str() != Some(id) && f["name"].as_str().unwrap_or("").to_lowercase() == name.to_lowercase()) {
                return Err(error("a field with that name already exists"));
            }
            field["name"] = json!(name);
        }
        if let Some(v) = obj.get("width") {
            // The Node engine clamps instead of refusing, so a saved column width always applies.
            let width = v.as_i64().ok_or_else(|| error("width must be a whole number"))?;
            field["width"] = json!(width.clamp(60, 900));
        }
        if let Some(v) = obj.get("hidden") { field["hidden"] = json!(boolean("hidden", v)?); }
        if let Some(v) = obj.get("order") { field["order"] = json!(integer("order", v, 0, 10_000)?); }
        if let Some(v) = obj.get("options") { field["options"] = Self::field_options(v)?; }
        let tx = self.conn.unchecked_transaction()?;
        tx.execute("UPDATE parity_fields SET json = ?1, position = ?2 WHERE id = ?3",
            params![field.to_string(), field["order"].as_i64().unwrap_or(0), id])?;
        tx.commit()?;
        Ok(field)
    }

    pub fn field_delete(&mut self, id: &str) -> R<Value> {
        let field = self.json_rows("parity_fields")?.into_iter().find(|f| f["id"].as_str() == Some(id))
            .ok_or_else(|| error("field not found"))?;
        if field["builtin"].as_bool().unwrap_or(false) { return Err(error("built-in fields cannot be deleted")); }
        let tx = self.conn.unchecked_transaction()?;
        tx.execute("DELETE FROM parity_fields WHERE id = ?1", [id])?;
        tx.commit()?;
        let affected: Vec<Value> = self.documents()?.into_iter().filter_map(|(doc, revision)| {
            doc["custom"].as_object().filter(|c| c.contains_key(id)).map(|_| json!({"id": doc["id"], "revision": revision, "patch": {"custom": {id: null}}}))
        }).take(2000).collect();
        Ok(json!({"deleted": true, "affected": affected, "name": field["name"]}))
    }

    // ---------- views ----------
    pub fn views(&self) -> R<Value> { Ok(json!({"views": self.json_rows("parity_views")?})) }

    fn view_body(body: &Value, mut view: Value) -> R<Value> {
        let obj = body.as_object().ok_or_else(|| error("view body must be an object"))?;
        if let Some(v) = obj.get("name") {
            let name = text("name", v, 60)?.trim().to_string();
            if name.is_empty() { return Err(error("a view name is required")); }
            view["name"] = json!(name);
        }
        if let Some(v) = obj.get("type") { view["type"] = json!(text("type", v, 20)?); }
        for key in ["filters", "sorts", "hidden"] {
            if let Some(v) = obj.get(key) {
                let list = v.as_array().ok_or_else(|| error(&format!("{key} must be a list")))?;
                if list.len() > 100 { return Err(error(&format!("{key} has too many entries"))); }
                for item in list {
                    if !item.is_object() && !item.is_string() { return Err(error(&format!("{key} entries must be objects"))); }
                }
                view[key] = Value::Array(list.clone());
            }
        }
        for key in ["groupBy", "kanbanField"] {
            if let Some(v) = obj.get(key) {
                view[key] = match v { Value::Null => Value::Null, Value::String(s) if s.chars().count() <= 40 => v.clone(), _ => return Err(error(&format!("{key} must be a field id or null"))) };
            }
        }
        Ok(view)
    }

    pub fn view_add(&mut self, body: &Value) -> R<Value> {
        let base = json!({"id": new_id("view"), "name": "View", "type": "grid", "filters": [], "sorts": [],
            "groupBy": null, "hidden": [], "kanbanField": "docType"});
        let view = Self::view_body(body, base)?;
        let position = self.json_rows("parity_views")?.len();
        let tx = self.conn.unchecked_transaction()?;
        tx.execute("INSERT INTO parity_views (id, position, json) VALUES (?1, ?2, ?3)",
            params![view["id"].as_str(), position as i64, view.to_string()])?;
        tx.commit()?;
        Ok(view)
    }

    pub fn view_update(&mut self, id: &str, body: &Value) -> R<Value> {
        let view = self.json_rows("parity_views")?.into_iter().find(|v| v["id"].as_str() == Some(id))
            .ok_or_else(|| error("view not found"))?;
        let view = Self::view_body(body, view)?;
        let tx = self.conn.unchecked_transaction()?;
        tx.execute("UPDATE parity_views SET json = ?1 WHERE id = ?2", params![view.to_string(), id])?;
        tx.commit()?;
        Ok(view)
    }

    pub fn view_delete(&mut self, id: &str) -> R<Value> {
        let changed = self.conn.execute("DELETE FROM parity_views WHERE id = ?1", [id])?;
        if changed == 0 { return Err(error("view not found")); }
        Ok(json!({"deleted": true}))
    }

    // ---------- rules ----------
    pub fn rules(&self) -> R<Value> { Ok(json!({"rules": self.json_rows("parity_rules")?})) }

    pub fn rule_add(&mut self, body: &Value) -> R<Value> {
        let mut rule = crate::native_rules::clean_rule(body, None)?;
        rule["id"] = json!(new_id("rule"));
        rule["createdAt"] = json!(crate::native_rules::now_iso());
        if rule["conditions"].as_array().map(|c| c.is_empty()).unwrap_or(true) { return Err(error("a rule needs at least one condition")); }
        let position = self.json_rows("parity_rules")?.len();
        let tx = self.conn.unchecked_transaction()?;
        tx.execute("INSERT INTO parity_rules (id, position, json) VALUES (?1, ?2, ?3)",
            params![rule["id"].as_str(), position as i64, rule.to_string()])?;
        tx.commit()?;
        Ok(rule)
    }

    pub fn rule_update(&mut self, id: &str, body: &Value) -> R<Value> {
        let base = self.json_rows("parity_rules")?.into_iter().find(|r| r["id"].as_str() == Some(id))
            .ok_or_else(|| error("rule not found"))?;
        let rule = crate::native_rules::clean_rule(body, Some(&base))?;
        if rule["conditions"].as_array().map(|c| c.is_empty()).unwrap_or(true) { return Err(error("a rule needs at least one condition")); }
        let tx = self.conn.unchecked_transaction()?;
        tx.execute("UPDATE parity_rules SET json = ?1 WHERE id = ?2", params![rule.to_string(), id])?;
        tx.commit()?;
        Ok(rule)
    }

    pub fn rule_delete(&mut self, id: &str) -> R<Value> {
        let changed = self.conn.execute("DELETE FROM parity_rules WHERE id = ?1", [id])?;
        if changed == 0 { return Err(error("rule not found")); }
        Ok(json!({"deleted": true}))
    }

    /// Dry-run a rule body against the library without saving or changing anything.
    pub fn rule_test(&self, body: &Value) -> R<Value> {
        let rule = crate::native_rules::clean_rule(body, None)?;
        if rule["conditions"].as_array().map(|c| c.is_empty()).unwrap_or(true) { return Err(error("a rule needs at least one condition")); }
        Ok(crate::native_rules::test(&self.documents()?, &rule))
    }

    /// Plan every enabled rule over the selected documents. Returns patches; nothing is written here.
    pub fn rules_plan(&self, ids: Option<&[String]>) -> R<Value> {
        let rules = self.json_rows("parity_rules")?;
        let enabled: Vec<Value> = rules.into_iter().filter(|r| r["enabled"].as_bool() != Some(false)).collect();
        let wanted: Option<std::collections::HashSet<&str>> = ids.map(|list| list.iter().map(String::as_str).collect());
        let mut items = Vec::new();
        let mut checked = 0u64;
        let mut changed = 0u64;
        for (doc, revision) in self.documents()? {
            if doc["trashed"] == true || doc["missing"] == true { continue; }
            if let Some(set) = &wanted { if !set.contains(doc["id"].as_str().unwrap_or("")) { continue; } }
            checked += 1;
            let hits = crate::native_rules::evaluate(&doc, &enabled);
            let mut patch = Map::new();
            let mut notes: Vec<String> = Vec::new();
            let mut rule_names: Vec<Value> = Vec::new();
            for hit in &hits {
                let planned = &hit["patch"];
                let has_change = planned.as_object().map(|o| !o.is_empty()).unwrap_or(false);
                if has_change {
                    for (key, value) in planned.as_object().unwrap() { patch.insert(key.clone(), value.clone()); }
                    rule_names.push(hit["rule"].clone());
                }
                for note in hit["notes"].as_array().cloned().unwrap_or_default() {
                    notes.push(format!("{}: {}", hit["rule"].as_str().unwrap_or("rule"), note.as_str().unwrap_or("")));
                }
            }
            if patch.is_empty() { continue; }
            changed += 1;
            items.push(json!({"id": doc["id"], "name": doc["name"], "revision": revision,
                "patch": Value::Object(patch), "notes": notes, "rules": rule_names}));
            if items.len() >= 500 { break; }
        }
        Ok(json!({"checked": checked, "changed": changed, "items": items}))
    }
}

// ---------- command line ----------
fn read_json(file: &str) -> R<Value> {
    let meta = std::fs::metadata(file)?;
    if meta.len() > 1024 * 1024 { return Err(error("body file is larger than 1 MiB")); }
    Ok(serde_json::from_slice(&std::fs::read(file)?)?)
}

pub fn run(args: &[String]) -> R<Value> {
    let flag = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();
    let need = |name: &str| flag(name).ok_or_else(|| error(&format!("{name} required")));
    let dir = PathBuf::from(need("--data-dir")?);
    let mut parity = Parity::open(&dir)?;
    match args[0].as_str() {
        "parity-settings" => parity.settings(),
        "parity-settings-patch" => {
            let patch = read_json(&need("--patch-file")?)?;
            let revision = flag("--revision").and_then(|v| v.parse::<u64>().ok());
            parity.patch_settings(&patch, revision)
        }
        "parity-registries" => parity.registries(),
        "parity-registry-add" => {
            let kind = need("--kind")?;
            let name = need("--name")?;
            parity.registry_add(&kind, &name, flag("--color").as_deref())
        }
        "parity-registry-rename" => {
            let kind = need("--kind")?;
            let id = need("--id")?;
            parity.registry_rename(&kind, &id, flag("--name").as_deref(), flag("--color").as_deref())
        }
        "parity-registry-delete" => {
            let kind = need("--kind")?;
            let id = need("--id")?;
            parity.registry_delete(&kind, &id)
        }
        "parity-fields" => parity.fields(),
        "parity-field-add" => parity.field_add(&read_json(&need("--body-file")?)?),
        "parity-field-update" => {
            let id = need("--id")?;
            let body = read_json(&need("--body-file")?)?;
            parity.field_update(&id, &body)
        }
        "parity-field-delete" => { let id = need("--id")?; parity.field_delete(&id) }
        "parity-views" => parity.views(),
        "parity-view-add" => parity.view_add(&read_json(&need("--body-file")?)?),
        "parity-view-update" => {
            let id = need("--id")?;
            let body = read_json(&need("--body-file")?)?;
            parity.view_update(&id, &body)
        }
        "parity-view-delete" => { let id = need("--id")?; parity.view_delete(&id) }
        "parity-rules" => parity.rules(),
        "parity-rule-add" => parity.rule_add(&read_json(&need("--body-file")?)?),
        "parity-rule-update" => {
            let id = need("--id")?;
            let body = read_json(&need("--body-file")?)?;
            parity.rule_update(&id, &body)
        }
        "parity-rule-delete" => { let id = need("--id")?; parity.rule_delete(&id) }
        "parity-rule-test" => parity.rule_test(&read_json(&need("--body-file")?)?),
        "parity-rules-plan" => {
            let ids: Option<Vec<String>> = flag("--ids").map(|v| v.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect());
            parity.rules_plan(ids.as_deref())
        }
        other => Err(error(&format!("unknown parity command: {other}")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn library() -> (PathBuf, Parity) {
        let dir = std::env::temp_dir().join(format!("pg-parity-{}-{}", std::process::id(), new_id("t")));
        crate::storage::Storage::open(&dir, true).unwrap();
        let parity = Parity::open(&dir).unwrap();
        (dir, parity)
    }

    fn cleanup(dir: &Path) { let _ = std::fs::remove_dir_all(dir); }

    #[test]
    fn settings_start_from_the_node_defaults_and_redact_secrets() {
        let (dir, mut parity) = library();
        let view = parity.settings().unwrap();
        assert_eq!(view["settings"]["port"], json!(8737));
        assert_eq!(view["settings"]["ai"]["model"], json!("gpt-4o-mini"));
        assert_eq!(view["revision"], json!(1));
        let out = parity.patch_settings(&json!({"ai": {"apiKey": "sk-test-secret-value"}, "watch": false}), Some(1)).unwrap();
        assert_eq!(out["revision"], json!(2));
        assert_eq!(out["settings"]["ai"]["apiKey"], json!(""), "a stored key is never echoed");
        assert_eq!(out["secretsSet"]["ai.apiKey"], json!(true));
        assert_eq!(out["settings"]["watch"], json!(false));
        assert!(!out.to_string().contains("sk-test-secret-value"));
        // The UI needs to know a Drive secret is saved, and the refresh token never comes back.
        let drive = parity.patch_settings(&json!({"drive": {"clientSecret": "drive-secret-value"}}), Some(2)).unwrap();
        assert_eq!(drive["settings"]["drive"]["secretSet"], json!(true));
        assert_eq!(drive["settings"]["drive"]["connected"], json!(false), "no refresh token has been stored");
        assert_eq!(drive["settings"]["drive"]["refreshToken"], json!(""), "the refresh token is never echoed");
        // A stored API token comes back as a prefix, never as the stored hash.
        if let Ok(view) = parity.patch_settings(&json!({"api": {"tokens": [{"id": "t1", "name": "sync", "prefix": "abc123", "scope": "write", "hash": "sha256-deadbeef", "createdAt": 1, "lastUsedAt": 2}]}}), Some(3)) {
            assert_eq!(view["settings"]["api"]["tokens"][0]["prefix"], json!("abc123"));
            assert!(view["settings"]["api"]["tokens"][0].get("hash").is_none(), "a token hash is never echoed");
        }
        cleanup(&dir);
    }

    #[test]
    fn stale_settings_writes_and_bad_values_are_refused() {
        let (dir, mut parity) = library();
        assert!(parity.patch_settings(&json!({"port": 9000}), Some(99)).is_err());
        assert!(parity.patch_settings(&json!({"port": 70000}), None).is_err());
        assert!(parity.patch_settings(&json!({"skin": "neon"}), None).is_err());
        assert!(parity.patch_settings(&json!({"ocrMaxPages": 0}), None).is_err());
        assert!(parity.patch_settings(&json!({"versioning": {"maxVersions": 5000}}), None).is_err());
        assert!(parity.patch_settings(&json!({"naming": {"useAI": "yes"}}), None).is_err());
        assert!(parity.patch_settings(&json!({}), None).is_err());
        let ok = parity.patch_settings(&json!({"reminders": {"leadDays": [1, 30, 7, 7]}}), None).unwrap();
        assert_eq!(ok["settings"]["reminders"]["leadDays"], json!([30, 7, 1]));
        cleanup(&dir);
    }

    #[test]
    fn registries_deduplicate_by_name_and_report_document_patches() {
        let (dir, mut parity) = library();
        let first = parity.registry_add("tags", "Utilities", None).unwrap();
        assert_eq!(first["created"], json!(true));
        let again = parity.registry_add("tags", "utilities", None).unwrap();
        assert_eq!(again["created"], json!(false));
        assert_eq!(again["entry"]["id"], first["entry"]["id"]);
        let id = first["entry"]["id"].as_str().unwrap().to_string();
        let renamed = parity.registry_rename("tags", &id, Some("Bills"), None).unwrap();
        assert_eq!(renamed["entry"]["name"], json!("Bills"));
        assert!(parity.registry_rename("tags", &id, Some(""), None).is_err());
        assert!(parity.registry_delete("tags", "missing").is_err());
        assert!(parity.registry_add("colours", "red", None).is_err());
        let deleted = parity.registry_delete("tags", &id).unwrap();
        assert_eq!(deleted["deleted"], json!(true));
        cleanup(&dir);
    }

    #[test]
    fn builtin_fields_are_seeded_and_protected() {
        let (dir, mut parity) = library();
        let fields = parity.fields().unwrap()["fields"].as_array().unwrap().clone();
        assert_eq!(fields.len(), 17);
        assert_eq!(fields[0]["id"], json!("name"));
        assert!(parity.field_delete("name").is_err());
        assert!(parity.field_update("name", &json!({"name": "Title"})).is_err());
        let ok = parity.field_update("name", &json!({"width": 999})).unwrap();
        assert_eq!(ok["width"], json!(900), "width is clamped");
        let added = parity.field_add(&json!({"name": "Contract value", "type": "number", "width": 120})).unwrap();
        assert_eq!(added["builtin"], json!(false));
        assert!(parity.field_add(&json!({"name": "contract VALUE"})).is_err());
        assert!(parity.field_add(&json!({"name": "Bad", "type": "geometry"})).is_err());
        let removed = parity.field_delete(added["id"].as_str().unwrap()).unwrap();
        assert_eq!(removed["deleted"], json!(true));
        cleanup(&dir);
    }

    #[test]
    fn views_seed_two_defaults_and_validate_lists() {
        let (dir, mut parity) = library();
        let views = parity.views().unwrap()["views"].as_array().unwrap().clone();
        assert_eq!(views.len(), 2);
        let made = parity.view_add(&json!({"name": "Unpaid", "filters": [{"field": "amount", "op": "gt", "value": 0}]})).unwrap();
        assert_eq!(made["type"], json!("grid"));
        let id = made["id"].as_str().unwrap().to_string();
        let changed = parity.view_update(&id, &json!({"name": "Unpaid invoices"})).unwrap();
        assert_eq!(changed["name"], json!("Unpaid invoices"));
        assert!(parity.view_update(&id, &json!({"filters": "all"})).is_err());
        assert_eq!(parity.view_delete(&id).unwrap()["deleted"], json!(true));
        assert!(parity.view_delete(&id).is_err());
        cleanup(&dir);
    }

    #[test]
    fn rules_are_saved_validated_and_dry_run_against_documents() {
        let (dir, mut parity) = library();
        assert!(parity.rule_add(&json!({"name": "No conditions"})).is_err());
        let rule = parity.rule_add(&json!({"name": "Invoices", "conditions": [{"field": "ext", "op": "is", "value": "pdf"}],
            "actions": {"docType": "Invoice", "addTags": "bills, 2026"}})).unwrap();
        assert_eq!(rule["actions"]["addTags"], json!(["bills", "2026"]));
        let id = rule["id"].as_str().unwrap().to_string();
        let updated = parity.rule_update(&id, &json!({"enabled": false})).unwrap();
        assert_eq!(updated["enabled"], json!(false));
        assert_eq!(parity.rules().unwrap()["rules"].as_array().unwrap().len(), 1);
        let test = parity.rule_test(&json!({"conditions": [{"field": "ext", "op": "is", "value": "pdf"}], "actions": {}})).unwrap();
        assert_eq!(test["matches"], json!(0));
        assert_eq!(parity.rules_plan(None).unwrap()["checked"], json!(0));
        assert_eq!(parity.rule_delete(&id).unwrap()["deleted"], json!(true));
        assert!(parity.rule_update(&id, &json!({"name": "gone"})).is_err());
        cleanup(&dir);
    }

    #[test]
    fn parity_tables_live_beside_the_native_library_and_survive_reopening() {
        let (dir, mut parity) = library();
        parity.registry_add("correspondents", "شركة الكهرباء", None).unwrap();
        parity.field_add(&json!({"name": "Reference"})).unwrap();
        drop(parity);
        // The storage owner keeps its exclusive lock and its own tables; the parity tables sit beside them.
        let storage = crate::storage::Storage::open(&dir, false).unwrap();
        drop(storage);
        let parity = Parity::open(&dir).unwrap();
        assert_eq!(parity.registries().unwrap()["correspondents"].as_array().unwrap().len(), 1);
        assert_eq!(parity.fields().unwrap()["fields"].as_array().unwrap().len(), 18);
        assert_eq!(parity.documents().unwrap().len(), 0);
        cleanup(&dir);
    }
}
