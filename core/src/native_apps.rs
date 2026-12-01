//! Reminders, API tokens, duplicates, naming schema, charts and webhooks, in the Node engine's
//! shapes. What the native engine cannot do yet says so plainly: reminder and suggestion writes
//! wait on a storage allowlist change.

use serde_json::{json, Value};

use crate::native_parity::{new_id, Parity};
use crate::storage::Storage;

const DAY_MS: f64 = 86_400_000.0;

fn parse_ms(iso: &str) -> Option<f64> {
    // Enough of ISO-8601 for the dates the engines write: YYYY-MM-DD[T HH:MM[:SS[.fff]]][Z|±HH:MM].
    let iso = iso.trim();
    if iso.len() < 10 { return None; }
    let y: i64 = iso.get(0..4)?.parse().ok()?;
    let m: i64 = iso.get(5..7)?.parse().ok()?;
    let d: i64 = iso.get(8..10)?.parse().ok()?;
    let mut h = 0; let mut mi = 0; let mut s = 0; let mut frac = 0.0;
    let rest = iso.get(10..).unwrap_or("");
    let mut off_min: i64 = 0;
    let mut time_part = "";
    if rest.starts_with('T') || rest.starts_with(' ') {
        let body = &rest[1..];
        let (clock, tz) = match body.find(['Z', '+', '-']) { Some(i) => (&body[..i], &body[i..]), None => (body, "Z") };
        time_part = clock;
        let mut it = clock.split(':');
        h = it.next().unwrap_or("0").parse().unwrap_or(0);
        mi = it.next().unwrap_or("0").parse().unwrap_or(0);
        let sec = it.next().unwrap_or("0");
        s = sec.split('.').next().unwrap_or("0").parse().unwrap_or(0);
        frac = sec.split_once('.').map(|(_, f)| format!("0.{f}").parse().unwrap_or(0.0)).unwrap_or(0.0);
        if tz != "Z" && !tz.is_empty() {
            let sign = if tz.starts_with('-') { -1 } else { 1 };
            let th: i64 = tz.get(1..3).unwrap_or("0").parse().unwrap_or(0);
            let tm: i64 = tz.get(4..6).unwrap_or("0").parse().unwrap_or(0);
            off_min = sign * (th * 60 + tm);
        }
    }
    let _ = time_part;
    // Days from civil (Howard Hinnant's algorithm), then milliseconds.
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = if y2 >= 0 { y2 } else { y2 - 399 } / 400;
    let yoe = y2 - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    Some((days * 86400 + h * 3600 + mi * 60 + s - off_min * 60) as f64 * 1000.0 + frac * 1000.0)
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

fn iso_from_ms(ms: f64) -> String {
    let secs = (ms / 1000.0).floor() as i64;
    let days = secs.div_euclid(86400);
    let tod = secs.rem_euclid(86400);
    // Civil from days (Hinnant).
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.000Z", tod / 3600, (tod % 3600) / 60, tod % 60)
}

// ---------- reminders ----------

/// Everything that needs attention: due custom alarms and expiry dates inside their lead time,
/// in the Node collect() shape. Read-only; reminder writes wait on the storage allowlist.
pub fn reminders_collect(lib: &Storage, parity: &Parity, horizon_days: f64) -> (u16, Value) {
    let docs = match parity.documents() { Ok(d) => d, Err(e) => return (500, json!({"error": e.to_string()})) };
    let lead_days: f64 = parity.settings().ok()
        .and_then(|s| s["settings"]["reminders"]["leadDays"].as_array().cloned())
        .map(|a| a.iter().filter_map(Value::as_f64).fold(0.0, f64::max))
        .unwrap_or(30.0);
    let now = now_ms();
    let horizon = horizon_days * DAY_MS;
    let lead = (lead_days * DAY_MS).max(0.0);
    let mut out = Vec::new();
    for (doc, _) in &docs {
        if doc["trashed"].as_bool().unwrap_or(false) { continue; }
        for r in doc["reminders"].as_array().cloned().unwrap_or_default() {
            // The native engine stores a reminder as its ISO date string; imported legacy
            // documents may still carry the Node object shape.
            let (id, at_raw, label) = if let Some(s) = r.as_str() { (s.to_string(), s.to_string(), "Reminder".to_string()) }
                else {
                    if r["done"].as_bool().unwrap_or(false) { continue; }
                    (r["id"].as_str().unwrap_or("").to_string(), r["at"].as_str().unwrap_or("").to_string(),
                     r["label"].as_str().filter(|s| !s.is_empty()).unwrap_or("Reminder").to_string())
                };
            let at = match parse_ms(&at_raw) { Some(a) => a, None => continue };
            if at - now > horizon { continue; }
            out.push(json!({
                "key": format!("rem:{id}"), "kind": "custom", "docId": doc["id"], "name": doc["name"],
                "label": label, "at": iso_from_ms(at), "reminderId": id, "overdue": at < now,
                "daysLeft": ((at - now) / DAY_MS).ceil() as i64, "notified": false, "snoozedUntil": Value::Null }));
        }
        if let Some(expiry) = doc["expiryDate"].as_str() {
            if let Some(at) = parse_ms(expiry) {
                if at - now <= lead && at - now <= horizon {
                    let key = format!("exp:{}:{}", doc["id"].as_str().unwrap_or(""), &expiry[..expiry.len().min(10)]);
                    let ack = &doc["remindersAck"][&key];
                    // The native ack is the ISO date the dismissal lasts until (a far date for good);
                    // imported legacy acknowledgements keep the Node object shape.
                    let until = ack.as_str().and_then(parse_ms)
                        .or_else(|| ack["until"].as_str().and_then(parse_ms))
                        .unwrap_or(f64::INFINITY);
                    let dismissed = if ack.is_object() { ack["dismissed"].as_bool().unwrap_or(false) } else { ack.is_string() };
                    if dismissed && until > now { continue; }
                    out.push(json!({
                        "key": key, "kind": "expiry", "docId": doc["id"], "name": doc["name"], "label": "Expires",
                        "at": iso_from_ms(at), "overdue": at < now, "daysLeft": ((at - now) / DAY_MS).ceil() as i64,
                        "notified": ack.is_string() || ack["notified"].as_bool().unwrap_or(false) }));
                }
            }
        }
    }
    out.sort_by(|a, b| a["at"].as_str().cmp(&b["at"].as_str()));
    (200, json!({"items": out}))
}

/// A reminder in the native engine is its ISO date string on the document. Labels and done flags
/// have no place to live: completing a reminder clears it.
fn reminder_strings(lib: &Storage, id: &str) -> Result<Vec<String>, (u16, Value)> {
    match lib.document(id) {
        Ok(found) => Ok(found["document"]["reminders"].as_array().map(|a| a.iter().filter_map(|r| r.as_str().map(str::to_string).or_else(|| r["at"].as_str().map(str::to_string))).collect()).unwrap_or_default()),
        Err(_) => Err((404, json!({"error": "Document not found"}))),
    }
}

pub fn reminder_add(lib: &mut Storage, id: &str, body: &Value) -> (u16, Value) {
    let at = match body["at"].as_str().and_then(parse_ms) { Some(a) => iso_from_ms(a), None => return (400, json!({"error": "Pick a valid date and time for the reminder"})) };
    let mut list = match reminder_strings(lib, id) { Ok(l) => l, Err(e) => return e };
    list.push(at.clone());
    match lib.edit_current(id, &json!({"reminders": list})) {
        Ok(_) => {
            let _ = lib.log("reminder", 201);
            (201, json!({"id": at, "at": at, "label": body["label"].as_str().unwrap_or(""), "done": false}))
        }
        Err(e) => (409, json!({"error": e.to_string()})),
    }
}

pub fn reminder_update(lib: &mut Storage, id: &str, reminder_id: &str, body: &Value) -> (u16, Value) {
    let mut list = match reminder_strings(lib, id) { Ok(l) => l, Err(e) => return e };
    let pos = match list.iter().position(|r| r == reminder_id) { Some(p) => p, None => return (404, json!({"error": "Reminder not found"})) };
    if body["done"].as_bool().unwrap_or(false) {
        list.remove(pos);
    } else {
        let new_at = body["at"].as_str().and_then(parse_ms)
            .or_else(|| body["snoozeMinutes"].as_f64().map(|m| now_ms() + m * 60_000.0));
        if let Some(ms) = new_at { list[pos] = iso_from_ms(ms); }
    }
    match lib.edit_current(id, &json!({"reminders": list})) {
        Ok(_) => crate::native_docs::get(lib, id),
        Err(e) => (409, json!({"error": e.to_string()})),
    }
}

pub fn reminder_remove(lib: &mut Storage, id: &str, reminder_id: &str) -> (u16, Value) {
    let mut list = match reminder_strings(lib, id) { Ok(l) => l, Err(e) => return e };
    list.retain(|r| r != reminder_id);
    match lib.edit_current(id, &json!({"reminders": list})) { Ok(_) => (200, json!({"ok": true})), Err(e) => (409, json!({"error": e.to_string()})) }
}

/// Dismiss an expiry alert until a date, or for good (a far-future until stands in for forever).
pub fn reminders_ack(lib: &mut Storage, body: &Value) -> (u16, Value) {
    let doc_id = match body["docId"].as_str() { Some(d) if !d.is_empty() => d, _ => return (400, json!({"error": "docId is required"})) };
    let key = body["key"].as_str().unwrap_or("");
    let until = body["days"].as_f64().filter(|d| *d > 0.0).map(|d| iso_from_ms(now_ms() + d * DAY_MS))
        .unwrap_or_else(|| "9999-12-31T00:00:00.000Z".to_string());
    let mut ack = match lib.document(doc_id) {
        Ok(found) => found["document"]["remindersAck"].as_object().cloned().unwrap_or_default(),
        Err(_) => return (404, json!({"error": "Document not found"})),
    };
    ack.insert(key.to_string(), json!(until));
    match lib.edit_current(doc_id, &json!({"remindersAck": ack})) { Ok(_) => (200, json!({"ok": true})), Err(e) => (409, json!({"error": e.to_string()})) }
}

// ---------- suggestions ----------

/// The queued suggestion for one document, or one learned from its nearest labelled neighbours.
pub fn suggest_get(lib: &Storage, id: &str) -> (u16, Value) {
    match lib.document(id) {
        Ok(found) => {
            let doc = &found["document"];
            let queued = if doc["suggest"].is_object() { doc["suggest"].clone() } else { crate::native_system::suggest_for_doc(lib, doc).unwrap_or(Value::Null) };
            (200, json!({"suggest": queued}))
        }
        Err(_) => (404, json!({"error": "Document not found"})),
    }
}

/// Accept applies the suggested fields (registry entries included) and clears the queue; dismiss
/// only clears it. Both answer the updated document like the Node route.
pub fn suggest_accept_dismiss(lib: &mut Storage, parity: &mut Parity, id: &str, accept: bool, body: &Value) -> (u16, Value) {
    let doc = match lib.document(id) { Ok(d) => d, Err(_) => return (404, json!({"error": "Document not found"})) };
    let mut patch = serde_json::Map::new();
    let learned = if accept && !doc["document"]["suggest"].is_object() { crate::native_system::suggest_for_doc(lib, &doc["document"]) } else { None };
    let queued = if doc["document"]["suggest"].is_object() { Some(doc["document"]["suggest"].clone()) } else { learned };
    if let (true, Some(sug)) = (accept, queued.as_ref()) {
        let only: Vec<String> = body["fields"].as_array().map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
            .unwrap_or_else(|| ["docType", "correspondent", "tags"].iter().map(|s| s.to_string()).collect());
        let mut fields = json!({});
        if only.iter().any(|f| f == "docType") && sug["docType"].is_string() { fields["docType"] = sug["docType"].clone(); }
        if only.iter().any(|f| f == "correspondent") && sug["correspondent"].is_string() { fields["correspondent"] = sug["correspondent"].clone(); }
        if only.iter().any(|f| f == "tags") && sug["tags"].is_array() {
            let mut tags: Vec<String> = doc["document"]["tags"].as_array().map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
            for t in sug["tags"].as_array().unwrap().iter().filter_map(Value::as_str) { if !tags.contains(&t.to_string()) { tags.push(t.to_string()); } }
            fields["tags"] = json!(tags);
        }
        match crate::native_docs::doc_patch_from(parity, &fields) {
            Ok(p) => { if let Some(o) = p.as_object() { for (k, v) in o { patch.insert(k.clone(), v.clone()); } } }
            Err(e) => return (400, json!({"error": e})),
        }
    }
    patch.insert("suggest".into(), Value::Null);
    match lib.edit_current(id, &Value::Object(patch)) {
        Ok(_) => crate::native_docs::get(lib, id),
        Err(e) => (409, json!({"error": e.to_string()})),
    }
}

// ---------- library health ----------

/// The Node health shape: document counts, orphaned records, overlapping roots and per-root facts.
pub fn library_health(lib: &Storage, parity: &Parity) -> (u16, Value) {
    let roots = lib.roots().unwrap_or_default();
    let docs = match parity.documents() { Ok(d) => d, Err(e) => return (500, json!({"error": e.to_string()})) };
    let (mut present, mut missing, mut trashed) = (0i64, 0i64, 0i64);
    let known: std::collections::HashSet<String> = roots.iter().filter_map(|r| r["id"].as_str().map(str::to_string)).collect();
    let mut orphans = 0i64;
    for (doc, _) in &docs {
        if doc["trashed"].as_bool().unwrap_or(false) { trashed += 1; continue; }
        present += 1;
        if doc["missing"].as_bool().unwrap_or(false) { missing += 1; }
        if !known.contains(doc["rootId"].as_str().unwrap_or("")) { orphans += 1; }
    }
    let mut overlaps = Vec::new();
    for a in &roots {
        for b in &roots {
            if a["id"] != b["id"] && under(b["path"].as_str().unwrap_or(""), a["path"].as_str().unwrap_or("")) {
                overlaps.push(json!({"outer": a["label"], "inner": b["label"]}));
            }
        }
    }
    let root_views: Vec<Value> = roots.iter().map(|r| {
        let path = r["path"].as_str().unwrap_or("");
        let indexed = docs.iter().filter(|(d, _)| d["rootId"].as_str() == r["id"].as_str() && !d["trashed"].as_bool().unwrap_or(false)).count() as i64;
        let missing_n = docs.iter().filter(|(d, _)| d["rootId"].as_str() == r["id"].as_str() && d["missing"].as_bool().unwrap_or(false) && !d["trashed"].as_bool().unwrap_or(false)).count() as i64;
        json!({"id": r["id"], "label": r["label"], "path": path, "exists": std::path::Path::new(path).is_dir(), "indexed": indexed, "missing": missing_n})
    }).collect();
    (200, json!({"present": present, "missing": missing, "trashed": trashed, "orphans": orphans, "overlaps": overlaps, "roots": root_views}))
}

pub fn library_purge_missing(lib: &mut Storage, parity: &Parity) -> (u16, Value) {
    match lib.purge_missing() {
        Ok(v) => {
            let (_, health) = library_health(lib, parity);
            (200, json!({"removed": v["removed"], "inventoryRemoved": v["inventoryRemoved"], "health": health}))
        }
        Err(e) => (500, json!({"error": e.to_string()})),
    }
}

/// mode 'index' rebuilds the full-text index from stored text. A factory reset ('everything') has
/// no storage support yet and says so.
pub fn library_reset(lib: &mut Storage, body: &Value) -> (u16, Value) {
    if body["confirm"].as_str() != Some("RESET") { return (400, json!({"error": "Type RESET to confirm."})); }
    let mode = if body["mode"].as_str() == Some("everything") { "everything" } else { "index" };
    if mode == "everything" {
        return (501, json!({"error": "a factory reset is not available in the native engine yet; only an index rebuild is"}));
    }
    match lib.rebuild_index() {
        Ok(v) => (200, json!({"ok": true, "mode": "index", "reindexed": v["reindexed"], "versionsKept": true})),
        Err(e) => (500, json!({"error": e.to_string()})),
    }
}

// ---------- API tokens ----------

fn public_token(t: &Value) -> Value {
    json!({"id": t["id"], "name": t["name"], "prefix": t["prefix"], "scope": t["scope"], "createdAt": t["createdAt"], "lastUsedAt": t["lastUsedAt"]})
}

pub fn tokens_list(parity: &Parity) -> (u16, Value) {
    match parity.api_tokens() { Ok(t) => (200, json!({"tokens": t.iter().map(public_token).collect::<Vec<_>>()})), Err(e) => (500, json!({"error": e.to_string()})) }
}

pub fn token_create(parity: &mut Parity, body: &Value) -> (u16, Value) {
    match parity.token_create(body["name"].as_str().unwrap_or(""), body["scope"].as_str().unwrap_or("read")) {
        Ok(v) => {
            let public = public_token(&v["entry"]);
            (201, json!({"token": v["token"], "entry": public}))
        }
        Err(e) => (500, json!({"error": e.to_string()})),
    }
}

pub fn token_delete(parity: &mut Parity, id: &str) -> (u16, Value) {
    match parity.token_delete(id) { Ok(()) => (200, json!({"ok": true})), Err(e) => (500, json!({"error": e.to_string()})) }
}

// ---------- duplicates ----------

fn lower_path(p: &str) -> String { p.replace('\\', "/").trim_end_matches('/').to_lowercase() }

fn under(child: &str, parent: &str) -> bool {
    let c = lower_path(child);
    let p = lower_path(parent);
    c == p || c.starts_with(&format!("{p}/"))
}

/// Live documents grouped by identical content hash, with the Node reasons and causes.
pub fn duplicates_find(lib: &Storage, parity: &Parity, min_size: f64) -> (u16, Value) {
    let docs = match parity.documents() { Ok(d) => d, Err(e) => return (500, json!({"error": e.to_string()})) };
    let roots = lib.roots().unwrap_or_default();
    let root_label = |id: &str| roots.iter().find(|r| r["id"].as_str() == Some(id)).and_then(|r| r["label"].as_str()).unwrap_or("").to_string();
    let mut by: Vec<(String, Vec<&Value>)> = Vec::new();
    for (doc, _) in &docs {
        if doc["trashed"].as_bool().unwrap_or(false) || doc["missing"].as_bool().unwrap_or(false) { continue; }
        let sha = match doc["sha256"].as_str() { Some(s) if !s.is_empty() => s.to_string(), _ => continue };
        if doc["size"].as_f64().unwrap_or(0.0) < min_size { continue; }
        match by.iter_mut().find(|(k, _)| *k == sha) { Some((_, v)) => v.push(doc), None => by.push((sha, vec![doc])) }
    }
    let mut groups = Vec::new();
    let mut extra = 0i64;
    let mut wasted = 0f64;
    for (sha, mut members) in by {
        if members.len() < 2 { continue; }
        members.sort_by(|a, b| a["addedAt"].as_str().unwrap_or("").cmp(b["addedAt"].as_str().unwrap_or(""))
            .then(a["path"].as_str().unwrap_or("").len().cmp(&b["path"].as_str().unwrap_or("").len())));
        let names: std::collections::HashSet<String> = members.iter().map(|d| d["name"].as_str().unwrap_or("").to_lowercase()).collect();
        let root_ids: std::collections::HashSet<String> = members.iter().map(|d| d["rootId"].as_str().unwrap_or("").to_string()).collect();
        let dirs: std::collections::HashSet<String> = members.iter().map(|d| {
            let p = d["path"].as_str().unwrap_or("").replace('\\', "/");
            p.rsplit_once('/').map(|(dir, _)| dir.to_lowercase()).unwrap_or_default()
        }).collect();
        let reason = if root_ids.len() > 1 { "Same file found in more than one indexed folder" }
            else if dirs.len() == 1 { "Same content in one folder under different names" }
            else if names.len() == 1 { "Same file name copied into several subfolders" }
            else { "Same content saved in different folders" };
        let size = members[0]["size"].as_f64().unwrap_or(0.0);
        extra += members.len() as i64 - 1;
        wasted += size * (members.len() as f64 - 1.0);
        let files: Vec<Value> = members.iter().enumerate().map(|(i, d)| json!({
            "id": d["id"], "name": d["name"], "path": d["path"], "relPath": d["relPath"],
            "root": root_label(d["rootId"].as_str().unwrap_or("")), "mtime": d["mtime"], "keep": i == 0 })).collect();
        groups.push(json!({"sha256": sha, "size": size, "count": members.len(), "reason": reason, "files": files}));
    }
    groups.sort_by(|a, b| (b["size"].as_f64().unwrap_or(0.0) * (b["count"].as_f64().unwrap_or(1.0) - 1.0))
        .partial_cmp(&(a["size"].as_f64().unwrap_or(0.0) * (a["count"].as_f64().unwrap_or(1.0) - 1.0))).unwrap_or(std::cmp::Ordering::Equal));
    let data_dir = parity.dir().to_string_lossy().to_string();
    let mut causes: Vec<String> = Vec::new();
    for r in &roots {
        let rp = r["path"].as_str().unwrap_or("");
        let label = r["label"].as_str().unwrap_or("");
        if under(&data_dir, rp) {
            causes.push(format!("PaperGrid own data folder ({data_dir}) is inside the indexed folder \"{label}\". Saved versions, trash and backups there are copies of your files."));
        }
        for r2 in &roots {
            if r2["id"] != r["id"] && under(r2["path"].as_str().unwrap_or(""), rp) {
                causes.push(format!("Folder \"{}\" is inside folder \"{label}\", so its files are listed twice.", r2["label"].as_str().unwrap_or("")));
            }
        }
    }
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut clones = 0i64;
    for (doc, _) in &docs {
        if doc["trashed"].as_bool().unwrap_or(false) { continue; }
        if let Some(p) = doc["path"].as_str() { if !seen.insert(lower_path(p)) { clones += 1; } }
    }
    if clones > 0 { causes.push(format!("{clones} entries point at a file path that already has an entry (clones from an old scan bug). Restart PaperGrid to merge them.")); }
    let in_data = groups.iter().flat_map(|g| g["files"].as_array().cloned().unwrap_or_default())
        .filter(|f| f["path"].as_str().map(|p| under(p, &data_dir)).unwrap_or(false)).count();
    if in_data > 0 { causes.push(format!("{in_data} duplicate entries are files inside the PaperGrid data folder.")); }
    let scanned: usize = by_sizes(&groups);
    (200, json!({"groups": groups, "summary": {"samePathClones": clones, "groups": groups.len(), "extraCopies": extra,
        "wastedBytes": wasted, "scanned": scanned}, "causes": causes}))
}

fn by_sizes(groups: &[Value]) -> usize { groups.iter().map(|g| g["count"].as_u64().unwrap_or(0) as usize).sum() }

/// The duplicate ids that may be trashed: each group keeps at least one live copy.
pub fn duplicates_check_trash(lib: &Storage, parity: &Parity, ids: &[String]) -> (Vec<String>, Vec<Value>) {
    let (status, found) = duplicates_find(lib, parity, 0.0);
    if status != 200 { return (Vec::new(), ids.iter().map(|id| json!({"id": id, "reason": "Duplicates could not be listed."})).collect()); }
    let groups = found["groups"].as_array().cloned().unwrap_or_default();
    let mut ok = Vec::new();
    let mut refused = Vec::new();
    for g in &groups {
        let files = g["files"].as_array().cloned().unwrap_or_default();
        let picked: Vec<&Value> = files.iter().filter(|f| f["id"].as_str().map(|id| ids.contains(&id.to_string())).unwrap_or(false)).collect();
        if picked.is_empty() { continue; }
        if picked.len() >= files.len() {
            for f in picked { refused.push(json!({"id": f["id"], "reason": "Keeping at least one copy of each file is required."})); }
        } else {
            for f in picked { ok.push(f["id"].as_str().unwrap_or("").to_string()); }
        }
    }
    let known: std::collections::HashSet<String> = groups.iter().flat_map(|g| g["files"].as_array().cloned().unwrap_or_default())
        .filter_map(|f| f["id"].as_str().map(str::to_string)).collect();
    for id in ids { if !known.contains(id) { refused.push(json!({"id": id, "reason": "Not part of a duplicate group."})); } }
    (ok, refused)
}

// ---------- charts ----------

const DATE_FIELDS: [&str; 6] = ["docDate", "mtime", "addedAt", "updatedAt", "expiryDate", "period"];

fn bucket_label(ms: f64, bucket: &str) -> String {
    let iso = iso_from_ms(ms);
    match bucket {
        "year" => iso[..4].to_string(),
        "day" => iso[..10].to_string(),
        _ => iso[..7].to_string(),
    }
}

fn field_value(doc: &Value, field: &str) -> Value {
    match doc.get(field) { Some(v) if !v.is_null() => v.clone(), _ => doc["custom"][field].clone() }
}

fn size_bucket(n: f64) -> &'static str {
    if n < 100.0 * 1024.0 { "< 100 KB" } else if n < 1024.0 * 1024.0 { "100 KB - 1 MB" }
    else if n < 10.0 * 1024.0 * 1024.0 { "1 - 10 MB" } else { "> 10 MB" }
}

fn keys_for(doc: &Value, roots: &[Value], spec: &Value) -> Vec<String> {
    let g = spec["groupBy"].as_str().unwrap_or("");
    if g == "term" {
        // Without per-document text access the native engine can only use excerpts; documents
        // without one land in (none), which is honest rather than invented words.
        let text = doc["excerpt"].as_str().unwrap_or("");
        let words: std::collections::HashSet<String> = text.split(|c: char| !c.is_alphanumeric())
            .map(str::to_lowercase).filter(|w| w.chars().count() >= 3).collect();
        return if words.is_empty() { vec!["(none)".into()] } else { words.into_iter().collect() };
    }
    if g == "root" {
        let id = doc["rootId"].as_str().unwrap_or("");
        return vec![roots.iter().find(|r| r["id"].as_str() == Some(id)).and_then(|r| r["label"].as_str()).unwrap_or("Unknown").to_string()];
    }
    if DATE_FIELDS.contains(&g) {
        let v = if g == "period" { doc["docDate"].as_str().map(str::to_string).or_else(|| doc["mtime"].as_f64().map(iso_from_ms)) }
            else if g == "mtime" { doc["mtime"].as_f64().map(iso_from_ms) }
            else { field_value(doc, g).as_str().map(str::to_string) };
        return vec![v.and_then(|s| parse_ms(&s)).map(|ms| bucket_label(ms, spec["bucket"].as_str().unwrap_or("month"))).unwrap_or_else(|| "(none)".into())];
    }
    let v = field_value(doc, g);
    if let Some(list) = v.as_array() { return if list.is_empty() { vec!["(none)".into()] } else { list.iter().map(|x| x.as_str().unwrap_or("").to_string()).collect() }; }
    if v.is_null() || v.as_str() == Some("") { return vec!["(none)".into()]; }
    if g == "ext" { return vec![v.as_str().unwrap_or("").trim_start_matches('.').to_string()]; }
    if g == "size" { return vec![size_bucket(v.as_f64().unwrap_or(0.0)).into()]; }
    vec![v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string())]
}

/// POST /api/charts/data: group live documents by a field and count, sum or average.
pub fn chart_compute(lib: &Storage, parity: &Parity, body: &Value) -> (u16, Value) {
    let spec = if body["spec"].is_object() { body["spec"].clone() } else { body.clone() };
    let group_by = spec["groupBy"].as_str().unwrap_or("");
    if group_by.is_empty() { return (400, json!({"error": "Choose what to group by"})); }
    let metric = spec["metric"].as_str().unwrap_or("count");
    let value_field = spec["valueField"].as_str().unwrap_or("amount");
    let docs = match parity.documents() { Ok(d) => d, Err(e) => return (500, json!({"error": e.to_string()})) };
    let roots = lib.roots().unwrap_or_default();
    let mut groups: Vec<(String, f64, f64, f64)> = Vec::new(); // key, count, sum, n
    let mut live = 0usize;
    for (doc, _) in &docs {
        if doc["trashed"].as_bool().unwrap_or(false) { continue; }
        live += 1;
        let val: Option<f64> = if metric == "count" { Some(1.0) } else {
            let raw = match value_field { "size" => doc["size"].clone(), "pages" => doc["pages"].clone(), "amount" => doc["amount"].clone(), other => field_value(doc, other) };
            raw.as_f64()
        };
        for key in keys_for(doc, &roots, &spec) {
            match groups.iter_mut().find(|(k, _, _, _)| *k == key) {
                Some((_, c, s, n)) => { *c += 1.0; if let Some(v) = val { *s += if metric == "count" { 1.0 } else { v }; *n += 1.0; } }
                None => groups.push((key, 1.0, val.map(|v| if metric == "count" { 1.0 } else { v }).unwrap_or(0.0), if val.is_some() { 1.0 } else { 0.0 })),
            }
        }
    }
    let mut rows: Vec<Value> = groups.into_iter().map(|(key, count, sum, n)| json!({
        "key": key, "label": key, "count": count as i64,
        "value": if metric == "avg" { if n > 0.0 { ((sum / n) * 100.0).round() / 100.0 } else { 0.0 } }
            else if metric == "sum" { (sum * 100.0).round() / 100.0 } else { count } })).collect();
    let time_like = DATE_FIELDS.contains(&group_by);
    let sort = spec["sort"].as_str().unwrap_or(if time_like { "label" } else { "value" });
    if sort == "label" { rows.sort_by(|a, b| a["label"].as_str().cmp(&b["label"].as_str())); }
    else { rows.sort_by(|a, b| b["value"].as_f64().partial_cmp(&a["value"].as_f64()).unwrap_or(std::cmp::Ordering::Equal).then(a["label"].as_str().cmp(&b["label"].as_str()))); }
    let limit = (spec["limit"].as_i64().unwrap_or(12)).clamp(1, 60) as usize;
    if rows.len() > limit && !time_like {
        let other: f64 = rows[limit..].iter().map(|r| r["value"].as_f64().unwrap_or(0.0)).sum();
        rows.truncate(limit);
        if other > 0.0 && metric != "avg" { rows.push(json!({"key": "__other", "label": "Other", "value": (other * 100.0).round() / 100.0, "count": 0})); }
    } else if rows.len() > limit {
        rows = rows.split_off(rows.len() - limit);
    }
    (200, json!({"spec": {"groupBy": group_by, "metric": metric, "limit": limit, "bucket": spec["bucket"].as_str().unwrap_or("month")}, "rows": rows, "documents": live}))
}

fn default_charts() -> Vec<Value> {
    let c = |name: &str, t: &str, spec: Value| json!({"id": new_id("chart"), "name": name, "type": t, "spec": spec, "auto": true});
    vec![
        c("Documents by type", "donut", json!({"groupBy": "docType", "metric": "count", "limit": 8})),
        c("Documents per month", "column", json!({"groupBy": "period", "bucket": "month", "metric": "count", "limit": 18})),
        c("Top correspondents", "bar", json!({"groupBy": "correspondent", "metric": "count", "limit": 10})),
        c("Amounts per month", "line", json!({"groupBy": "period", "bucket": "month", "metric": "sum", "valueField": "amount", "limit": 18})),
        c("Storage by format", "donut", json!({"groupBy": "ext", "metric": "sum", "valueField": "size", "limit": 8})),
        c("Most common words in contents", "bar", json!({"groupBy": "term", "metric": "count", "limit": 15})),
    ]
}

pub fn charts_get(lib: &Storage, parity: &mut Parity) -> (u16, Value) {
    let mut charts = match parity.charts() { Ok(c) => c, Err(e) => return (500, json!({"error": e.to_string()})) };
    if charts.is_empty() {
        for c in default_charts() { let _ = parity.chart_add(&c); }
        charts = parity.charts().unwrap_or_default();
    }
    let docs = parity.documents().unwrap_or_default();
    let now = now_ms();
    let (mut n, mut size, mut amount, mut versions, mut no_summary, mut expiring) = (0i64, 0f64, 0f64, 0i64, 0i64, 0i64);
    for (doc, _) in &docs {
        if doc["trashed"].as_bool().unwrap_or(false) { continue; }
        n += 1;
        size += doc["size"].as_f64().unwrap_or(0.0);
        amount += doc["amount"].as_f64().unwrap_or(0.0);
        versions += doc["versions"].as_array().map(|v| v.len() as i64).unwrap_or(0);
        if doc["summary"].as_str().unwrap_or("").is_empty() { no_summary += 1; }
        if let Some(t) = doc["expiryDate"].as_str().and_then(parse_ms) { if t - now < 30.0 * DAY_MS { expiring += 1; } }
    }
    (200, json!({"charts": charts, "overview": {"documents": n, "size": size, "amountTotal": (amount * 100.0).round() / 100.0,
        "ocrPending": 0, "ocrFailed": 0, "withoutSummary": no_summary, "expiringSoon": expiring, "versions": versions}}))
}

pub fn chart_add(parity: &mut Parity, body: &Value) -> (u16, Value) {
    let chart = json!({"id": new_id("chart"), "name": body["name"].as_str().unwrap_or("Chart"), "type": body["type"].as_str().unwrap_or("bar"), "spec": body["spec"]});
    match parity.chart_add(&chart) { Ok(c) => (201, c), Err(e) => (500, json!({"error": e.to_string()})) }
}

pub fn chart_update(parity: &mut Parity, id: &str, body: &Value) -> (u16, Value) {
    match parity.chart_update(id, body) { Ok(Some(c)) => (200, c), Ok(None) => (404, json!({"error": "Chart not found"})), Err(e) => (500, json!({"error": e.to_string()})) }
}

pub fn chart_delete(parity: &mut Parity, id: &str) -> (u16, Value) {
    match parity.chart_delete(id) { Ok(()) => (200, json!({"ok": true})), Err(e) => (500, json!({"error": e.to_string()})) }
}

/// Describing charts in words needs the AI model, which the native engine does not run.
pub fn chart_ai() -> (u16, Value) {
    (422, json!({"error": "describing charts in words needs the AI model, which is not available in the native engine"}))
}

// ---------- webhooks ----------

fn hook_view(h: &Value) -> Value {
    let mut v = h.clone();
    if h["secret"].as_str().map(|s| !s.is_empty()).unwrap_or(false) { v["secret"] = json!("********"); }
    v
}

pub fn webhooks_get(parity: &Parity) -> (u16, Value) {
    match parity.webhooks() {
        Ok(hooks) => (200, json!({"webhooks": hooks.iter().map(hook_view).collect::<Vec<_>>(), "recent": recent_runs(&hooks)})),
        Err(e) => (500, json!({"error": e.to_string()})),
    }
}

pub fn webhook_add(parity: &mut Parity, body: &Value) -> (u16, Value) {
    let url = body["url"].as_str().unwrap_or("");
    if url.is_empty() { return (400, json!({"error": "A webhook URL is required"})); }
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return (400, json!({"error": "Webhook URLs must be http or https"}));
    }
    let hook = json!({"id": new_id("hook"), "name": body["name"].as_str().unwrap_or(""), "url": body["url"],
        "format": body["format"].as_str().unwrap_or("json"), "secret": body["secret"].as_str().unwrap_or(""),
        "allowPrivate": body["allowPrivate"].as_bool().unwrap_or(false), "lastRunAt": Value::Null, "lastStatus": Value::Null, "lastError": Value::Null,
        "events": if body["events"].is_array() { body["events"].clone() } else { json!(["doc.added", "doc.updated"]) },
        "active": body["enabled"].as_bool().unwrap_or(true), "enabled": body["enabled"].as_bool().unwrap_or(true),
        "includeText": body["includeText"].as_bool().unwrap_or(false), "everyMinutes": body["everyMinutes"].as_f64().unwrap_or(0.0).max(0.0), "scope": body["scope"],
        "createdAt": crate::native_rules::now_iso()});
    match parity.webhook_add(&hook) { Ok(h) => (201, hook_view(&h)), Err(e) => (500, json!({"error": e.to_string()})) }
}

pub fn webhook_update(parity: &mut Parity, id: &str, body: &Value) -> (u16, Value) {
    let mut patch = body.clone();
    if patch["secret"].as_str() == Some("********") { patch.as_object_mut().map(|o| o.remove("secret")); }
    match parity.webhook_update(id, &patch) { Ok(Some(h)) => (200, hook_view(&h)), Ok(None) => (404, json!({"error": "Webhook not found"})), Err(e) => (500, json!({"error": e.to_string()})) }
}

pub fn webhook_delete(parity: &mut Parity, id: &str) -> (u16, Value) {
    match parity.webhook_delete(id) { Ok(ok) => (200, json!({"ok": ok})), Err(e) => (500, json!({"error": e.to_string()})) }
}

fn recent_runs(hooks: &[Value]) -> Vec<Value> {
    let mut runs: Vec<Value> = hooks.iter().filter(|h| h["lastRunAt"].is_string())
        .map(|h| json!({"at": h["lastRunAt"], "hook": h["name"], "ok": h["lastError"].is_null(), "error": h["lastError"]})).collect();
    runs.sort_by(|a, b| b["at"].as_str().cmp(&a["at"].as_str()));
    runs
}

/// POST /api/webhooks/<id>/test and /send: build the delivery now; the caller posts it off the
/// service loop. `send` exports the current library, `test` posts a small test message.
pub fn webhook_prepare(lib: &Storage, parity: &Parity, id: &str, action: &str) -> Result<crate::native_webhooks::Job, (u16, Value)> {
    let hook = match parity.webhooks() {
        Ok(h) => h.into_iter().find(|h| h["id"].as_str() == Some(id)),
        Err(e) => return Err((500, json!({"error": e.to_string()}))),
    };
    let Some(hook) = hook else { return Err((404, json!({"error": "Webhook not found"}))) };
    let at = crate::native_rules::now_iso();
    let (event, body, ctype, count) = if action == "test" {
        let (b, c) = crate::native_webhooks::test_payload(&hook, &at);
        ("test", b, c.to_string(), None)
    } else {
        match crate::native_webhooks::export_body(lib, &hook, &at) {
            Ok((b, c, n)) => ("export", b, c.to_string(), Some(n)),
            Err(e) => return Err((500, json!({"error": e}))),
        }
    };
    Ok(crate::native_webhooks::Job { hook_id: id.to_string(), hook, body, ctype, event: event.to_string(), at, count })
}

// ---------- naming schema ----------

pub const VARS: [&str; 17] = ["date", "year", "month", "day", "correspondent", "docType", "tags", "tag1", "amount", "title", "name", "ext", "folder", "seq", "counter", "type", "original"];

fn clean_part(s: &str) -> String {
    let mut out = String::new();
    let mut last_space = false;
    for c in s.chars() {
        if "<>:\"/\\|?*".contains(c) || c.is_control() {
            if !last_space { out.push(' '); last_space = true; }
        } else if c.is_whitespace() {
            if !last_space { out.push(' '); last_space = true; }
        } else { out.push(c); last_space = false; }
    }
    out.trim().to_string()
}

/// Replace {variables} in a template, then tidy separators left behind by empty values.
pub fn render_template(template: &str, vars: &Value) -> String {
    let mut out = String::new();
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        match after.find('}') {
            None => { out.push_str(&rest[open..]); return tidy(out); }
            Some(close) => {
                let inner = &after[..close];
                let (name, arg) = inner.split_once(':').map(|(a, b)| (a, Some(b))).unwrap_or((inner, None));
                if VARS.contains(&name) {
                    let date_ms = vars["dateIso"].as_str().and_then(parse_ms);
                    let piece = match name {
                        "date" => date_ms.map(|m| fmt_date(m, arg.unwrap_or("YYYY-MM-DD"))).unwrap_or_default(),
                        "year" => date_ms.map(|m| fmt_date(m, "YYYY")).unwrap_or_default(),
                        "month" => date_ms.map(|m| fmt_date(m, "MM")).unwrap_or_default(),
                        "day" => date_ms.map(|m| fmt_date(m, "DD")).unwrap_or_default(),
                        "seq" | "counter" => {
                            let width: usize = arg.and_then(|a| a.parse().ok()).unwrap_or(3);
                            format!("{:0>width$}", vars["seq"].as_i64().unwrap_or(1), width = width)
                        }
                        _ => clean_part(vars[name].as_str().unwrap_or("")),
                    };
                    out.push_str(&piece);
                }
                rest = &after[close + 1..];
            }
        }
    }
    out.push_str(rest);
    tidy(out)
}

/// The Node engine's tidy: runs of one separator character collapse to one, leading and trailing
/// separators go, and spaced slashes join. Mixed separators like " - " stay as they are.
fn tidy(s: String) -> String {
    let mut out = String::new();
    let mut prev = '\0';
    for c in s.chars() {
        if " ._-".contains(c) && c == prev { continue; }
        out.push(c);
        prev = c;
    }
    out.trim_matches(|c| " ._-".contains(c)).split('/').map(str::trim).collect::<Vec<_>>().join("/")
}

fn fmt_date(ms: f64, format: &str) -> String {
    let iso = iso_from_ms(ms);
    let mut out = format.to_string();
    out = out.replace("YYYY", &iso[..4]).replace("YY", &iso[2..4]).replace("MM", &iso[5..7]).replace("DD", &iso[8..10]);
    out
}

fn vars_for(doc: &Value, seq: i64) -> Value {
    let name = doc["name"].as_str().unwrap_or("");
    let base = name.rsplit_once('.').map(|(b, _)| b).unwrap_or(name);
    let date_iso = doc["docDate"].as_str().map(str::to_string).or_else(|| doc["mtime"].as_f64().map(iso_from_ms)).unwrap_or_default();
    let rel = doc["relPath"].as_str().unwrap_or("").replace('\\', "/");
    let folder = rel.rsplit_once('/').and_then(|(dir, _)| dir.rsplit_once('/').map(|(_, f)| f).or(Some(dir))).unwrap_or("");
    json!({
        "dateIso": date_iso, "correspondent": doc["correspondent"].as_str().unwrap_or(""), "docType": doc["docType"].as_str().unwrap_or(""),
        "tags": doc["tags"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join("-")).unwrap_or_default(),
        "tag1": doc["tags"].as_array().and_then(|a| a.first()).and_then(Value::as_str).unwrap_or(""),
        "amount": doc["amount"].as_f64().map(|n| n.to_string()).unwrap_or_default(),
        "title": base, "name": base, "original": base, "type": doc["docType"].as_str().unwrap_or(""), "ext": doc["ext"].as_str().unwrap_or("").trim_start_matches('.'), "folder": folder, "seq": seq })
}

/// Case, space and extension options saved in settings.naming, applied to the finished file name.
pub fn style_name(name: &str, opts: &Value) -> String {
    let (base, ext) = match name.rsplit_once('.') { Some((b, e)) if !b.is_empty() => (b.to_string(), format!(".{e}")), _ => (name.to_string(), String::new()) };
    let base = match opts["replaceSpaces"].as_str() {
        Some("underscore") => base.replace(' ', "_"), Some("dash") => base.replace(' ', "-"), Some("dot") => base.replace(' ', "."), _ => base };
    let base = match opts["caseStyle"].as_str() {
        Some("lower") => base.to_lowercase(), Some("upper") => base.to_uppercase(),
        Some("title") => { let mut up = true; base.chars().map(|c| { let r = if up { c.to_uppercase().next().unwrap_or(c) } else { c.to_lowercase().next().unwrap_or(c) }; up = !c.is_alphanumeric(); r }).collect() }
        _ => base };
    let ext = if opts["lowercaseExt"].as_bool().unwrap_or(false) { ext.to_lowercase() } else { ext };
    format!("{base}{ext}")
}

pub fn naming_vars() -> Value { json!(VARS) }

/// Naming variables for one document, exposed so the service can build preview items with the
/// collision checks that need the filesystem.
pub fn naming_item(doc: &Value, template: &str, folder_template: &str, seq: i64) -> Value {
    let name = doc["name"].as_str().unwrap_or("");
    let ext = name.rsplit_once('.').map(|(_, e)| format!(".{e}")).unwrap_or_default();
    let vars = vars_for(doc, seq);
    let new_base = if template.is_empty() { vars["name"].as_str().unwrap_or("").to_string() } else { render_template(template, &vars) };
    let new_base = clean_part(if new_base.is_empty() { vars["name"].as_str().unwrap_or("") } else { &new_base });
    let new_base = new_base.chars().take(150).collect::<String>();
    let candidate = if new_base.to_lowercase().ends_with(&ext.to_lowercase()) { new_base } else { format!("{new_base}{ext}") };
    let folder_rel = if folder_template.is_empty() { None } else {
        Some(render_template(folder_template, &vars).split('/').map(clean_part).filter(|p| !p.is_empty() && p != "." && p != "..").collect::<Vec<_>>().join("/"))
    };
    let rel = doc["relPath"].as_str().unwrap_or(name).replace('\\', "/");
    let cur_dir = rel.rsplit_once('/').map(|(d, _)| d.to_string()).unwrap_or_default();
    json!({"id": doc["id"], "from": name, "fromFolder": cur_dir, "to": candidate,
        "toFolder": folder_rel.clone().unwrap_or_else(|| cur_dir.clone()), "toFolderSet": folder_rel.is_some(),
        "vars": vars, "ext": ext})
}

/// POST /api/naming/preview: rename proposals for the selected documents, nothing touched on disk.
/// The native engine has no AI titles; asking for them is noted, and the original name stands in.
pub fn naming_preview(lib: &Storage, parity: &Parity, body: &Value) -> (u16, Value) {
    let ids: Vec<String> = body["ids"].as_array().map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
    if ids.is_empty() { return (400, json!({"error": "Select at least one document"})); }
    let settings = parity.settings().map(|s| s["settings"].clone()).unwrap_or_else(|_| json!({}));
    let template = body["template"].as_str().map(str::to_string)
        .unwrap_or_else(|| settings["naming"]["template"].as_str().unwrap_or("").to_string());
    let folder_template = body["folderTemplate"].as_str().map(str::to_string)
        .unwrap_or_else(|| settings["naming"]["folderTemplate"].as_str().unwrap_or("").to_string());
    if template.is_empty() && folder_template.is_empty() {
        return (400, json!({"error": "Add a naming schema first, for example {date}_{correspondent}_{docType}_{title}"}));
    }
    // The native engine never has an AI model configured, so only an explicit ask gets the note.
    let use_ai = body["useAI"].as_bool().unwrap_or(false);
    let roots = lib.roots().unwrap_or_default();
    let docs = match parity.documents() { Ok(d) => d, Err(e) => return (500, json!({"error": e.to_string()})) };
    let mut taken: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut items = Vec::new();
    let mut seq = 1i64;
    for id in ids.iter().take(500) {
        let (doc, _) = match docs.iter().find(|(d, _)| d["id"].as_str() == Some(id)) { Some(d) => d, None => continue };
        if doc["trashed"].as_bool().unwrap_or(false) { continue; }
        let mut item = naming_item(doc, &template, &folder_template, seq);
        seq += 1;
        let styled = style_name(item["to"].as_str().unwrap_or(""), &settings["naming"]);
        item["to"] = json!(styled);
        let ext = item["ext"].as_str().unwrap_or("").to_string();
        let base = item["to"].as_str().unwrap_or("").trim_end_matches(&ext as &str).to_string();
        let target_dir = item["toFolder"].as_str().unwrap_or("").to_string();
        let cur_dir = item["fromFolder"].as_str().unwrap_or("").to_string();
        let root_path = roots.iter().find(|r| r["id"].as_str() == doc["rootId"].as_str()).and_then(|r| r["path"].as_str()).unwrap_or("").to_string();
        let rel = doc["relPath"].as_str().unwrap_or("").replace('\\', "/").to_lowercase();
        let dir_key = format!("{}|{}", doc["rootId"].as_str().unwrap_or(""), target_dir.to_lowercase());
        let mut candidate = item["to"].as_str().unwrap_or("").to_string();
        let mut k = 2;
        let same_file = |nm: &str| format!("{target_dir}/{nm}").trim_start_matches('/').to_lowercase() == rel;
        let exists = |nm: &str| std::path::Path::new(&root_path).join(&target_dir).join(nm).exists()
            && std::path::Path::new(&root_path).join(&target_dir).join(nm) != std::path::Path::new(doc["path"].as_str().unwrap_or(""));
        while !same_file(&candidate) && (taken.contains(&format!("{dir_key}|{}", candidate.to_lowercase())) || exists(&candidate)) {
            candidate = format!("{base} ({k}){ext}");
            k += 1;
        }
        taken.insert(format!("{dir_key}|{}", candidate.to_lowercase()));
        let changed = candidate != doc["name"].as_str().unwrap_or("") || target_dir != cur_dir;
        let mut note = String::new();
        if use_ai { note = "AI naming is not available in the native engine; the original name is used".into(); }
        item = json!({"id": item["id"], "from": item["from"], "fromFolder": cur_dir, "to": candidate, "toFolder": target_dir,
            "changed": changed, "note": note,
            "filled": {"correspondent": doc["correspondent"], "docType": doc["docType"], "docDate": doc["docDate"], "amount": doc["amount"]}});
        items.push(item);
    }
    (200, json!({"items": items, "variables": VARS}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_parsing_and_rendering_round_trip() {
        let ms = parse_ms("2026-03-04T10:30:00.000Z").unwrap();
        assert_eq!(iso_from_ms(ms), "2026-03-04T10:30:00.000Z");
        assert_eq!(parse_ms("2026-03-04").map(iso_from_ms), Some("2026-03-04T00:00:00.000Z".into()));
        assert_eq!(parse_ms("2026-03-04T12:00:00+02:00"), parse_ms("2026-03-04T10:00:00Z"));
        assert!(parse_ms("not a date").is_none());
        assert_eq!(bucket_label(ms, "month"), "2026-03");
        assert_eq!(bucket_label(ms, "year"), "2026");
    }

    #[test]
    fn templates_render_like_the_node_engine() {
        let doc = json!({"id": "d1", "name": "scan one.pdf", "docDate": "2026-03-04T00:00:00.000Z",
            "correspondent": "Acme Corp", "docType": "Invoice", "tags": ["bills", "q1"], "amount": 12.5, "relPath": "inbox/scan one.pdf"});
        let vars = vars_for(&doc, 7);
        assert_eq!(render_template("{date}_{correspondent}_{docType}_{title}", &vars), "2026-03-04_Acme Corp_Invoice_scan one");
        assert_eq!(render_template("{year}/{month}/{seq}", &vars), "2026/03/007");
        assert_eq!(render_template("{tag1}-{tags}", &vars), "bills-bills-q1");
        // Unknown variables and empty values leave no dangling separators.
        assert_eq!(render_template("{nope}--{folder}", &json!({"folder": ""})), "");
        let item = naming_item(&doc, "{docType} - {correspondent}", "{year}", 1);
        assert_eq!(item["to"], "Invoice - Acme Corp.pdf");
        assert_eq!(item["toFolder"], "2026");
        assert_eq!(item["fromFolder"], "inbox");
    }
}
