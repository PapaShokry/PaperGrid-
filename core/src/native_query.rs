//! Native document query, folder tree, stats and CSV export over document JSON.
//! The same filter operators, sort rules and page shape the Node engine serves, so a client can
//! switch engines without changing how it asks for documents.
use serde_json::{json, Map, Value};

fn as_text(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(as_text).collect::<Vec<_>>().join(" "),
        other => other.to_string()
    }
}

/// A field's value for filtering and sorting, including the computed ones the table shows.
pub fn field_value(doc: &Value, field: &str) -> Value {
    match field {
        "versionCount" => json!(doc["versions"].as_array().map(|v| v.len()).unwrap_or(0)),
        "folder" => {
            let rel = doc["relPath"].as_str().unwrap_or("").replace('\\', "/");
            let parts: Vec<&str> = rel.split('/').collect();
            json!(if parts.len() <= 1 { String::new() } else { parts[..parts.len() - 1].join("/") })
        }
        "transcript" => json!(""),
        other => match doc.get(other) {
            Some(v) => v.clone(),
            None => doc["custom"].get(other).cloned().unwrap_or(Value::Null)
        }
    }
}

fn millis(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => {
            let raw = n.as_f64()?;
            // Epoch seconds and epoch milliseconds both appear in stored documents.
            Some(if raw > 1e11 { raw } else { raw * 1000.0 })
        }
        Value::String(s) => parse_iso(s),
        _ => None
    }
}

fn parse_iso(text: &str) -> Option<f64> {
    let t = text.trim();
    if t.is_empty() { return None; }
    let (date, rest) = t.split_once(['T', ' ']).unwrap_or((t, ""));
    let mut parts = date.split('-');
    let y: i64 = parts.next()?.parse().ok()?;
    let m: i64 = parts.next()?.parse().ok()?;
    let d: i64 = parts.next()?.parse().ok()?;
    let (mut hh, mut mm, mut ss) = (0i64, 0i64, 0i64);
    if !rest.is_empty() {
        let clock = rest.trim_end_matches('Z');
        let mut c = clock.split(':');
        hh = c.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        mm = c.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        ss = c.next().and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0) as i64;
    }
    // Days from civil, the same arithmetic the rule engine uses for expiry dates.
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = if y2 >= 0 { y2 } else { y2 - 399 } / 400;
    let yoe = (y2 - era * 400) as i64;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    Some(((days * 86400 + hh * 3600 + mm * 60 + ss) as f64) * 1000.0)
}

fn numeric(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None
    }
}

fn matches_filter(doc: &Value, filter: &Value) -> bool {
    let field = filter["field"].as_str().unwrap_or("");
    if field.is_empty() { return true; }
    let value = field_value(doc, field);
    let target = &filter["value"];
    let op = filter["op"].as_str().unwrap_or("contains");
    let a = as_text(&value).to_lowercase();
    let b = as_text(target).to_lowercase();
    match op {
        "contains" => a.contains(&b),
        "startswith" => a.trim_start().starts_with(&b),
        "notcontains" => !a.contains(&b),
        "is" => a == b,
        "isnot" => a != b,
        "empty" => value.is_null() || a.is_empty() || value.as_array().map(|x| x.is_empty()).unwrap_or(false),
        "notempty" => !(value.is_null() || a.is_empty() || value.as_array().map(|x| x.is_empty()).unwrap_or(false)),
        "any" => value.as_array().map(|items| items.iter().any(|v| as_text(v).to_lowercase() == b)).unwrap_or(false),
        "none" => !value.as_array().map(|items| items.iter().any(|v| as_text(v).to_lowercase() == b)).unwrap_or(false),
        "gt" | "gte" | "lt" | "lte" => {
            let (Some(left), Some(right)) = (numeric(&value).or_else(|| millis(&value)), numeric(target).or_else(|| millis(target))) else { return false; };
            match op { "gt" => left > right, "gte" => left >= right, "lt" => left < right, _ => left <= right }
        }
        "before" => matches!((millis(&value), millis(target)), (Some(l), Some(r)) if l < r),
        "after" => matches!((millis(&value), millis(target)), (Some(l), Some(r)) if l > r),
        "on" => {
            let (Some(left), Some(right)) = (millis(&value), millis(target)) else { return false; };
            let day = 86_400_000.0;
            (left / day).floor() == (right / day).floor()
        }
        "between" => {
            let list = target.as_array().cloned().unwrap_or_default();
            let (Some(left), Some(from), Some(to)) = (millis(&value), list.first().and_then(millis), list.get(1).and_then(millis)) else { return false; };
            left >= from && left <= to
        }
        // An operator this engine does not know matches nothing, so a typo cannot silently show
        // every document. (The Node engine returns true here, which hides the mistake instead.)
        _ => false
    }
}

/// Natural comparison: numbers inside text compare as numbers, so "file 2" sorts before "file 10".
fn natural(a: &str, b: &str) -> std::cmp::Ordering {
    let (mut i, mut j) = (0usize, 0usize);
    let (ab, bb) = (a.as_bytes(), b.as_bytes());
    while i < ab.len() && j < bb.len() {
        let (ca, cb) = (ab[i], bb[j]);
        if ca.is_ascii_digit() && cb.is_ascii_digit() {
            let start_a = i;
            while i < ab.len() && ab[i].is_ascii_digit() { i += 1; }
            let start_b = j;
            while j < bb.len() && bb[j].is_ascii_digit() { j += 1; }
            let na = a[start_a..i].trim_start_matches('0');
            let nb = b[start_b..j].trim_start_matches('0');
            let ord = na.len().cmp(&nb.len()).then_with(|| na.cmp(nb));
            if ord != std::cmp::Ordering::Equal { return ord; }
        } else {
            let ord = ca.to_ascii_lowercase().cmp(&cb.to_ascii_lowercase());
            if ord != std::cmp::Ordering::Equal { return ord; }
            i += 1;
            j += 1;
        }
    }
    (ab.len() - i).cmp(&(bb.len() - j))
}

fn compare(a: &Value, b: &Value, field: &str, dir: &str) -> std::cmp::Ordering {
    let av = field_value(a, field);
    let bv = field_value(b, field);
    let empty = |v: &Value| v.is_null() || as_text(v).is_empty();
    let ord = if empty(&av) && empty(&bv) { std::cmp::Ordering::Equal }
    else if empty(&av) { std::cmp::Ordering::Greater }   // blanks sort last, as in the Node table
    else if empty(&bv) { std::cmp::Ordering::Less }
    else if let (Some(x), Some(y)) = (av.as_f64(), bv.as_f64()) {
        x.partial_cmp(&y).unwrap_or(std::cmp::Ordering::Equal)
    } else if ["mtime", "docDate", "addedAt", "updatedAt", "ctime"].contains(&field) {
        match (millis(&av), millis(&bv)) {
            (Some(x), Some(y)) => x.partial_cmp(&y).unwrap_or(std::cmp::Ordering::Equal),
            _ => natural(&as_text(&av), &as_text(&bv))
        }
    } else if av.is_array() && bv.is_array() {
        natural(&as_text(&av), &as_text(&bv))
    } else {
        natural(&as_text(&av), &as_text(&bv))
    };
    if dir == "desc" { ord.reverse() } else { ord }
}

fn haystack(doc: &Value) -> String {
    crate::norm::normalize(&["name", "relPath", "summary", "notes", "excerpt", "correspondent", "docType"]
        .iter().filter_map(|k| doc[*k].as_str()).collect::<Vec<_>>().join(" "))
}

/// Query documents the way GET /api/docs does.
pub fn query(docs: &[(Value, u64)], opts: &Value) -> Value {
    let include_trashed = opts["includeTrashed"] == true || opts["trashed"] == json!("1");
    let include_missing = opts["missing"] == true;
    let root_id = opts["rootId"].as_str().unwrap_or("");
    let folder = opts["folder"].as_str().unwrap_or("").trim_matches('/').replace('\\', "/");
    let filters: Vec<&Value> = opts["filters"].as_array().map(|a| a.iter().collect()).unwrap_or_default();
    let terms: Vec<String> = crate::norm::normalize(opts["q"].as_str().unwrap_or("")).split_whitespace().map(str::to_string).collect();
    let text_hits = opts["textHits"].as_object().cloned().unwrap_or_default();
    let mut picked: Vec<&(Value, u64)> = docs.iter().filter(|(doc, _)| {
        if !include_trashed && doc["trashed"] == true { return false; }
        if !include_missing && doc["missing"] == true { return false; }
        if !root_id.is_empty() && doc["rootId"].as_str() != Some(root_id) { return false; }
        if !folder.is_empty() {
            let rel = doc["relPath"].as_str().unwrap_or("").replace('\\', "/");
            if !rel.starts_with(&format!("{folder}/")) { return false; }
        }
        if !terms.is_empty() {
            let hay = haystack(doc);
            let in_text = doc["path"].as_str().map(|p| text_hits.get(p).is_some()).unwrap_or(false);
            if !in_text && !terms.iter().all(|t| hay.contains(t)) { return false; }
        }
        filters.iter().all(|f| matches_filter(doc, f))
    }).collect();

    let sorts: Vec<(String, String)> = opts["sorts"].as_array().map(|a| a.iter()
        .filter_map(|s| s["field"].as_str().map(|f| (f.to_string(), s["dir"].as_str().unwrap_or("asc").to_string())))
        .collect()).unwrap_or_default();
    let sorts = if sorts.is_empty() { vec![("mtime".to_string(), "desc".to_string())] } else { sorts };
    picked.sort_by(|a, b| {
        for (field, dir) in &sorts {
            let ord = compare(&a.0, &b.0, field, dir);
            if ord != std::cmp::Ordering::Equal { return ord; }
        }
        std::cmp::Ordering::Equal
    });

    let group_by = opts["groupBy"].as_str().unwrap_or("");
    let mut group_keys: Vec<String> = Vec::new();
    if !group_by.is_empty() {
        let mut seen = std::collections::BTreeSet::new();
        for (doc, _) in &picked { seen.insert(as_text(&field_value(doc, group_by))); }
        group_keys = seen.into_iter().collect();
    }

    let total = picked.len();
    let offset = opts["offset"].as_u64().unwrap_or(0) as usize;
    let limit = opts["limit"].as_u64().unwrap_or(200).clamp(1, 5000) as usize;
    let page: Vec<Value> = picked.iter().skip(offset).take(limit).map(|(doc, revision)| {
        let mut out = doc.as_object().cloned().unwrap_or_else(Map::new);
        out.remove("versions");
        out.remove("history");
        out.remove("text");
        if let Some(snippet) = doc["path"].as_str().and_then(|p| text_hits.get(p)) { out.insert("snippet".into(), snippet.clone()); }
        out.insert("versionCount".into(), json!(doc["versions"].as_array().map(|v| v.len()).unwrap_or(0)));
        out.insert("revision".into(), json!(revision));
        Value::Object(out)
    }).collect();
    // "documents" is the key the native service has always returned; "docs" is the key the Node
    // engine returns. Both are sent so either client keeps working.
    json!({"total": total, "offset": offset, "limit": limit, "docs": page, "documents": page.clone(),
        "groupBy": if group_by.is_empty() { Value::Null } else { json!(group_by) },
        "groupKeys": if group_keys.is_empty() { Value::Null } else { json!(group_keys) }})
}

/// Every sub-folder of one watched root with the number of files under it.
pub fn folders(docs: &[(Value, u64)], root_id: &str) -> Value {
    let mut counts: std::collections::BTreeMap<String, u64> = std::collections::BTreeMap::new();
    for (doc, _) in docs {
        if doc["trashed"] == true || doc["missing"] == true { continue; }
        if doc["rootId"].as_str() != Some(root_id) { continue; }
        let rel = doc["relPath"].as_str().unwrap_or("").replace('\\', "/");
        let parts: Vec<&str> = rel.split('/').collect();
        for i in 1..parts.len() {
            *counts.entry(parts[..i].join("/")).or_insert(0) += 1;
        }
    }
    json!({"folders": counts.into_iter().map(|(path, count)| json!({"path": path, "count": count})).collect::<Vec<_>>()})
}

/// Library totals, matching the stats the Node engine reports.
pub fn stats(docs: &[(Value, u64)]) -> Value {
    let mut documents = 0u64;
    let mut trashed = 0u64;
    let mut missing = 0u64;
    let mut total_size = 0u64;
    let mut by_kind = Map::new();
    let mut by_root = Map::new();
    let mut seen = std::collections::HashSet::new();
    let mut duplicates = 0u64;
    let mut ocr_pending = 0u64;
    let mut ocr_failed = 0u64;
    let mut ai_missing = 0u64;
    for (doc, _) in docs {
        if doc["trashed"] == true { trashed += 1; continue; }
        if doc["missing"] == true { missing += 1; continue; }
        documents += 1;
        total_size += doc["size"].as_u64().unwrap_or(0);
        let kind = doc["kind"].as_str().unwrap_or("other").to_string();
        by_kind.insert(kind, json!(by_kind.get(doc["kind"].as_str().unwrap_or("other")).and_then(Value::as_u64).unwrap_or(0) + 1));
        let root = doc["rootId"].as_str().unwrap_or("unknown").to_string();
        by_root.insert(root.clone(), json!(by_root.get(&root).and_then(Value::as_u64).unwrap_or(0) + 1));
        match doc["ocr"]["status"].as_str() { Some("pending") => ocr_pending += 1, Some("failed") => ocr_failed += 1, _ => {} }
        if doc["summary"].as_str().map(|s| s.is_empty()).unwrap_or(true) { ai_missing += 1; }
        if let Some(hash) = doc["sha256"].as_str() { if !hash.is_empty() && !seen.insert(hash.to_string()) { duplicates += 1; } }
    }
    json!({"documents": documents, "trashed": trashed, "missing": missing, "totalSize": total_size,
        "byKind": by_kind, "byRoot": by_root, "ocrPending": ocr_pending, "ocrFailed": ocr_failed,
        "aiMissing": ai_missing, "duplicates": duplicates})
}

fn csv_cell(v: &Value) -> String {
    let text = as_text(v);
    // A spreadsheet runs any cell starting with =, +, - or @ as a formula, so exported values are
    // defused with a leading apostrophe before quoting.
    let text = if text.starts_with(['=', '+', '-', '@', '\t', '\r']) { format!("'{text}") } else { text };
    if text.contains([',', '"', '\n', '\r']) { format!("\"{}\"", text.replace('"', "\"\"")) } else { text }
}

/// CSV export with the byte order mark Excel needs for Arabic, and the same columns as the app.
pub fn csv(docs: &[(Value, u64)], fields: &[Value]) -> String {
    let columns: Vec<(String, String)> = if fields.is_empty() {
        vec![("name", "Name"), ("correspondent", "Correspondent"), ("docType", "Doc type"), ("tags", "Tags"),
             ("docDate", "Doc date"), ("amount", "Amount"), ("expiryDate", "Expires"), ("folder", "Folder"),
             ("ext", "Format"), ("size", "Size"), ("mtime", "Modified"), ("id", "ID"), ("path", "Path")]
            .into_iter().map(|(id, label)| (id.to_string(), label.to_string())).collect()
    } else {
        fields.iter().filter_map(|f| match f {
            Value::String(id) => Some((id.clone(), id.clone())),
            Value::Object(o) => o["id"].as_str().map(|id| (id.to_string(), o["label"].as_str().unwrap_or(id).to_string())),
            _ => None
        }).collect()
    };
    let mut out = String::from("\u{feff}");
    out.push_str(&columns.iter().map(|(_, label)| csv_cell(&json!(label))).collect::<Vec<_>>().join(","));
    out.push_str("\r\n");
    for (doc, _) in docs {
        let row: Vec<String> = columns.iter().map(|(id, _)| {
            let value = match id.as_str() {
                "versions" => json!(doc["versions"].as_array().map(|v| v.len()).unwrap_or(0)),
                "path" => doc["path"].clone(),
                "id" => doc["id"].clone(),
                "mtime" => match millis(&doc["mtime"]) { Some(ms) => json!(crate::native_rules::iso_from_millis(ms as i64)), None => json!("") },
                other => field_value(doc, other)
            };
            csv_cell(&value)
        }).collect();
        out.push_str(&row.join(","));
        out.push_str("\r\n");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc(id: &str, name: &str, rel: &str, extra: Value) -> (Value, u64) {
        let mut base = json!({"id": id, "name": name, "relPath": rel, "ext": ".pdf", "kind": "pdf", "size": 10,
            "mtime": 1767225600, "docDate": "2026-01-31", "amount": null, "tags": [], "correspondent": null,
            "docType": null, "summary": "", "notes": "", "excerpt": "", "versions": [{"n": 1}, {"n": 2}], "rootId": "r1"});
        if let Some(obj) = extra.as_object() { for (k, v) in obj { base[k] = v.clone(); } }
        (base, 0)
    }

    fn library() -> Vec<(Value, u64)> {
        vec![
            doc("a", "فاتورة الكهرباء.pdf", "فواتير/2026/فاتورة الكهرباء.pdf", json!({"amount": 250, "docType": "Invoice", "tags": ["Utilities"], "correspondent": "شركة الكهرباء"})),
            doc("b", "عقد.docx", "عقود/عقد.docx", json!({"ext": ".docx", "kind": "doc", "docType": "Contract", "amount": 1000, "docDate": "2026-02-15"})),
            doc("c", "report 10.pdf", "reports/report 10.pdf", json!({"mtime": 1767312000, "amount": null, "missing": true})),
            doc("d", "report 2.pdf", "reports/report 2.pdf", json!({"mtime": 1767398400})),
            doc("e", "old.pdf", "trash/old.pdf", json!({"trashed": true}))
        ]
    }

    #[test]
    fn filters_cover_every_operator_the_table_uses() {
        let docs = library();
        let only = |filter: Value| query(&docs, &json!({"filters": [filter], "limit": 100}))["total"].as_u64().unwrap();
        assert_eq!(only(json!({"field": "docType", "op": "is", "value": "invoice"})), 1);
        assert_eq!(only(json!({"field": "amount", "op": "gt", "value": 500})), 1);
        assert_eq!(only(json!({"field": "amount", "op": "empty"})), 1);
        assert_eq!(only(json!({"field": "tags", "op": "any", "value": "utilities"})), 1);
        assert_eq!(only(json!({"field": "tags", "op": "none", "value": "utilities"})), 2);
        assert_eq!(only(json!({"field": "docDate", "op": "after", "value": "2026-02-01"})), 1);
        assert_eq!(only(json!({"field": "docDate", "op": "on", "value": "2026-01-31"})), 2);
        assert_eq!(only(json!({"field": "name", "op": "contains", "value": "report"})), 1);
        assert_eq!(only(json!({"field": "name", "op": "startswith", "value": "x"})), 0);
    }

    #[test]
    fn pages_skip_missing_and_trashed_unless_asked() {
        let docs = library();
        let page = query(&docs, &json!({}));
        assert_eq!(page["total"], 3, "missing and trashed documents are hidden by default");
        assert_eq!(query(&docs, &json!({"includeTrashed": true}))["total"], 4);
        assert_eq!(query(&docs, &json!({"missing": true}))["total"], 4);
        assert_eq!(query(&docs, &json!({"folder": "reports"}))["total"], 1);
        assert_eq!(query(&docs, &json!({"rootId": "r1", "limit": 2}))["docs"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn sorts_are_natural_dated_and_put_blanks_last() {
        let docs = library();
        let by_name = query(&docs, &json!({"sorts": [{"field": "name", "dir": "asc"}], "limit": 100}));
        let names: Vec<String> = by_name["docs"].as_array().unwrap().iter().map(|d| d["name"].as_str().unwrap().to_string()).collect();
        // Numbers inside names compare as numbers; Arabic sorts by code point, not ICU collation.
        assert_eq!(names, vec!["report 2.pdf".to_string(), "عقد.docx".to_string(), "فاتورة الكهرباء.pdf".to_string()]);
        let ascending = query(&docs, &json!({"sorts": [{"field": "amount", "dir": "asc"}], "limit": 100}));
        assert_eq!(ascending["docs"].as_array().unwrap().last().unwrap()["amount"], Value::Null, "blank amounts sort last when ascending, as the Node table does");
        let descending = query(&docs, &json!({"sorts": [{"field": "amount", "dir": "desc"}], "limit": 100}));
        assert_eq!(descending["docs"][0]["amount"], Value::Null, "reversing the order moves blanks to the top, exactly like the Node engine");
        let grouped = query(&docs, &json!({"groupBy": "docType", "limit": 100}));
        assert!(grouped["groupKeys"].as_array().unwrap().iter().any(|k| k == "Invoice"));
    }

    #[test]
    fn keyword_search_matches_arabic_spelling_variants() {
        let docs = library();
        let hit = query(&docs, &json!({"q": "فاتوره"}));
        assert_eq!(hit["total"], 1);
        assert_eq!(hit["docs"][0]["id"], json!("a"));
        assert_eq!(query(&docs, &json!({"q": "شركة"}))["total"], 1);
    }

    #[test]
    fn page_rows_carry_the_table_fields_and_a_revision() {
        let docs = library();
        let page = query(&docs, &json!({"limit": 1, "sorts": [{"field": "name", "dir": "asc"}]}));
        let first = &page["docs"][0];
        assert_eq!(first["versionCount"], json!(2));
        assert_eq!(first["revision"], json!(0));
        assert!(first.get("versions").is_none(), "version lists are not sent with the page");
        assert!(first.get("history").is_none());
    }

    #[test]
    fn folder_tree_and_stats_match_the_app() {
        let docs = library();
        let tree = folders(&docs, "r1");
        let paths: Vec<&str> = tree["folders"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap()).collect();
        assert_eq!(paths, vec!["reports", "عقود", "فواتير", "فواتير/2026"]);
        let stats = stats(&docs);
        assert_eq!(stats["documents"], json!(3));
        assert_eq!(stats["trashed"], json!(1));
        assert_eq!(stats["missing"], json!(1));
        assert_eq!(stats["byKind"]["pdf"], json!(2));
    }

    #[test]
    fn csv_export_quotes_and_keeps_arabic_readable() {
        let docs = library();
        let text = csv(&docs[..2], &[]);
        assert!(text.starts_with('\u{feff}'), "the byte order mark keeps Excel from mangling Arabic");
        assert!(text.contains("Name,Correspondent,Doc type"));
        assert!(text.contains("فاتورة الكهرباء.pdf"));
        assert!(text.contains("\r\n"));
        let quoted = csv(&[(json!({"id": "x", "name": "a,b\"c.pdf"}), 0)], &[json!("name")]);
        assert!(quoted.contains("\"a,b\"\"c.pdf\""));
        let guarded = csv(&[(json!({"id": "y", "name": "=HYPERLINK(\"http://x\")", "correspondent": "+201234567890"}), 0)], &[json!("name"), json!("correspondent")]);
        assert!(guarded.contains("'=HYPERLINK"), "a formula is defused: {guarded}");
        assert!(guarded.contains("'+201234567890"), "a leading plus is defused too");
    }
}
