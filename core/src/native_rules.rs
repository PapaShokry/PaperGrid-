//! Native filing rules. Pure functions over document JSON: the service applies the planned patches
//! through the revision-checked metadata edit path, so history and conflict checks stay in one place.
use serde_json::{json, Map, Value};

type R<T> = Result<T, Box<dyn std::error::Error>>;
fn error(s: &str) -> Box<dyn std::error::Error> { std::io::Error::other(s).into() }

pub const FIELDS: [&str; 10] = ["text", "name", "folder", "ext", "kind", "correspondent", "docType", "tags", "amount", "size"];
pub const OPS: [&str; 9] = ["contains", "notcontains", "is", "startswith", "empty", "notempty", "gt", "lt", "regex"];

fn text(key: &str, v: &Value, max: usize) -> R<String> {
    let s = v.as_str().ok_or_else(|| error(&format!("{key} must be text")))?;
    if s.chars().count() > max { return Err(error(&format!("{key} is longer than {max} characters"))); }
    Ok(s.to_string())
}

fn clean_condition(c: &Value) -> R<Value> {
    let obj = c.as_object().ok_or_else(|| error("each condition must be an object"))?;
    let field = obj.get("field").and_then(Value::as_str).ok_or_else(|| error("a condition needs a field"))?;
    if !FIELDS.contains(&field) { return Err(error(&format!("unknown condition field: {field}"))); }
    let op = obj.get("op").and_then(Value::as_str).unwrap_or("contains");
    if !OPS.contains(&op) { return Err(error(&format!("unknown condition operator: {op}"))); }
    let value = match obj.get("value") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => { if s.chars().count() > 200 { return Err(error("condition value is too long")); } s.clone() }
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(_) => return Err(error("condition value must be text, a number or true/false"))
    };
    if op == "regex" {
        // Compile once here so a bad pattern is refused at save time instead of never matching.
        regex::RegexBuilder::new(&value).case_insensitive(true).build().map_err(|e| error(&format!("invalid regular expression: {e}")))?;
    }
    Ok(json!({"field": field, "op": op, "value": value}))
}

fn clean_actions(a: &Value) -> R<Value> {
    let obj = a.as_object().ok_or_else(|| error("actions must be an object"))?;
    let mut out = Map::new();
    let mut tags: Vec<String> = Vec::new();
    match obj.get("addTags") {
        None | Some(Value::Null) => {}
        Some(Value::Array(items)) => {
            if items.len() > 50 { return Err(error("too many tags in one rule")); }
            for item in items { let t = text("addTags", item, 80)?.trim().to_string(); if !t.is_empty() { tags.push(t); } }
        }
        Some(Value::String(s)) => {
            for part in s.split(',') { let t = part.trim(); if !t.is_empty() { tags.push(t.to_string()); } }
        }
        Some(_) => return Err(error("addTags must be a list of names or a comma separated string"))
    }
    out.insert("addTags".into(), json!(tags));
    for key in ["correspondent", "docType"] {
        let value = match obj.get(key) { None | Some(Value::Null) => String::new(), Some(v) => text(key, v, 120)? };
        out.insert(key.into(), json!(value));
    }
    for key in ["overwrite", "rename", "move"] {
        let value = match obj.get(key) { None => false, Some(v) => v.as_bool().ok_or_else(|| error(&format!("{key} must be true or false")))? };
        out.insert(key.into(), json!(value));
    }
    let days = match obj.get("expiryDays") {
        None | Some(Value::Null) => 0,
        Some(v) => v.as_i64().filter(|n| *n >= 0 && *n <= 3650).ok_or_else(|| error("expiryDays must be a whole number from 0 to 3650"))?
    };
    out.insert("expiryDays".into(), json!(days));
    Ok(Value::Object(out))
}

/// Validate a rule body on top of an existing rule (or the defaults when there is none).
pub fn clean_rule(body: &Value, base: Option<&Value>) -> R<Value> {
    let obj = body.as_object().ok_or_else(|| error("rule body must be an object"))?;
    let mut rule = base.cloned().unwrap_or_else(|| json!({"id": null, "name": "Rule", "enabled": true, "match": "all",
        "conditions": [], "actions": {}, "stopOnMatch": false, "stats": {"applied": 0, "lastAt": null}, "createdAt": null}));
    if let Some(v) = obj.get("name") { rule["name"] = json!(text("name", v, 80)?.trim()); }
    if rule["name"].as_str().map(|n| n.trim().is_empty()).unwrap_or(true) { rule["name"] = json!("Rule"); }
    if let Some(v) = obj.get("enabled") { rule["enabled"] = json!(v.as_bool().ok_or_else(|| error("enabled must be true or false"))?); }
    if let Some(v) = obj.get("stopOnMatch") { rule["stopOnMatch"] = json!(v.as_bool().ok_or_else(|| error("stopOnMatch must be true or false"))?); }
    if let Some(v) = obj.get("match") {
        let m = text("match", v, 8)?;
        if m != "all" && m != "any" { return Err(error("match must be all or any")); }
        rule["match"] = json!(m);
    }
    if let Some(v) = obj.get("conditions") {
        let list = v.as_array().ok_or_else(|| error("conditions must be a list"))?;
        if list.len() > 40 { return Err(error("a rule can have at most 40 conditions")); }
        let mut clean = Vec::new();
        for c in list { if c.is_null() { continue; } clean.push(clean_condition(c)?); }
        rule["conditions"] = Value::Array(clean);
    }
    if let Some(v) = obj.get("actions") { rule["actions"] = clean_actions(v)?; }
    Ok(rule)
}

fn field_text(doc: &Value, field: &str) -> String {
    let s = |k: &str| doc[k].as_str().unwrap_or("").to_string();
    match field {
        "text" => format!("{} {}\n{}", s("excerpt"), s("notes"), s("summary")),
        "name" => s("name"),
        "folder" => {
            let rel = s("relPath").replace('\\', "/");
            let parts: Vec<&str> = rel.split('/').collect();
            if parts.len() <= 1 { String::new() } else { parts[..parts.len() - 1].join("/") }
        }
        "ext" => s("ext").trim_start_matches('.').to_string(),
        "tags" => doc["tags"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" ")).unwrap_or_default(),
        "amount" | "size" => match &doc[field] { Value::Null => String::new(), v => v.to_string().trim_matches('"').to_string() },
        other => s(other)
    }
}

fn number(doc: &Value, field: &str, raw: &str) -> f64 {
    match field {
        "amount" => doc["amount"].as_f64().unwrap_or(f64::NAN),
        "size" => doc["size"].as_f64().unwrap_or(f64::NAN),
        _ => raw.trim().parse::<f64>().unwrap_or(f64::NAN)
    }
}

fn cond_matches(doc: &Value, c: &Value) -> bool {
    let field = c["field"].as_str().unwrap_or("");
    let raw = field_text(doc, field);
    let op = c["op"].as_str().unwrap_or("contains");
    let value = c["value"].as_str().unwrap_or("");
    match op {
        "gt" => number(doc, field, &raw) > value.trim().parse::<f64>().unwrap_or(f64::NAN),
        "lt" => number(doc, field, &raw) < value.trim().parse::<f64>().unwrap_or(f64::NAN),
        "empty" => raw.trim().is_empty(),
        "notempty" => !raw.trim().is_empty(),
        "regex" => regex::RegexBuilder::new(value).case_insensitive(true).build().map(|re| re.is_match(&raw)).unwrap_or(false),
        _ => {
            let a = crate::norm::normalize(&raw);
            let b = crate::norm::normalize(value);
            match op {
                "is" => a.trim() == b.trim(),
                "startswith" => a.trim().starts_with(&b),
                "notcontains" => !a.contains(&b),
                _ => a.contains(&b)
            }
        }
    }
}

pub fn matches(doc: &Value, rule: &Value) -> bool {
    let conds: Vec<&Value> = rule["conditions"].as_array().map(|a| a.iter().filter(|c| c["field"].as_str().is_some()).collect()).unwrap_or_default();
    if conds.is_empty() { return false; }
    if rule["match"].as_str() == Some("any") { conds.iter().any(|c| cond_matches(doc, c)) } else { conds.iter().all(|c| cond_matches(doc, c)) }
}

fn days_to_civil(days: i64) -> (i64, u32, u32) {
    // Howard Hinnant's civil_from_days: turns a day count since 1970-01-01 into a calendar date.
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn civil_to_days(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let mp = if m > 2 { m - 3 } else { m + 9 } as u64;
    let doy = (153 * mp + 2) / 5 + d as u64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe as i64 - 719468
}

fn parse_date(text: &str) -> Option<(i64, u32, u32)> {
    let head = text.trim().split(['T', ' ']).next().unwrap_or("");
    let mut parts = head.split('-');
    let y: i64 = parts.next()?.parse().ok()?;
    let m: u32 = parts.next()?.parse().ok()?;
    let d: u32 = parts.next()?.parse().ok()?;
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) { return None; }
    Some((y, m, d))
}

fn add_days_iso(base: &str, days: i64) -> Option<String> {
    let (y, m, d) = parse_date(base)?;
    let (y2, m2, d2) = days_to_civil(civil_to_days(y, m, d) + days);
    Some(format!("{y2:04}-{m2:02}-{d2:02}T00:00:00.000Z"))
}

pub fn iso_from_millis(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let (y, m, d) = days_to_civil(secs.div_euclid(86400));
    let rest = secs.rem_euclid(86400);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.000Z", rest / 3600, (rest % 3600) / 60, rest % 60)
}

pub fn now_iso() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    let (y, m, d) = days_to_civil(secs / 86400);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.000Z", (secs % 86400) / 3600, (secs % 3600) / 60, secs % 60)
}

fn today_iso() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    let (y, m, d) = days_to_civil(secs / 86400);
    format!("{y:04}-{m:02}-{d:02}T00:00:00.000Z")
}

fn mtime_iso(doc: &Value) -> Option<String> {
    match &doc["mtime"] {
        Value::Number(n) => {
            let ms = if n.as_f64().unwrap_or(0.0) > 1e12 { n.as_f64().unwrap_or(0.0) / 1000.0 } else { n.as_f64().unwrap_or(0.0) };
            let (y, m, d) = days_to_civil((ms as i64) / 86400);
            Some(format!("{y:04}-{m:02}-{d:02}T00:00:00.000Z"))
        }
        Value::String(s) => add_days_iso(s, 0),
        _ => None
    }
}

/// What the rule would change on this document. Only fills blanks unless the rule may overwrite.
pub fn plan(doc: &Value, rule: &Value) -> Value {
    let a = &rule["actions"];
    let overwrite = a["overwrite"].as_bool().unwrap_or(false);
    let mut patch = Map::new();
    let mut notes: Vec<String> = Vec::new();
    for (field, label) in [("correspondent", "correspondent"), ("docType", "type")] {
        let want = a[field].as_str().unwrap_or("").trim().to_string();
        let has = doc[field].as_str().map(|s| !s.trim().is_empty()).unwrap_or(false);
        if !want.is_empty() && (overwrite || !has) && doc[field].as_str() != Some(want.as_str()) {
            patch.insert(field.to_string(), json!(want));
            notes.push(format!("{label}: {want}"));
        }
    }
    let existing: Vec<String> = doc["tags"].as_array().map(|a| a.iter().filter_map(Value::as_str).map(|s| s.to_lowercase()).collect()).unwrap_or_default();
    let mut add: Vec<String> = Vec::new();
    for tag in a["addTags"].as_array().map(|v| v.to_vec()).unwrap_or_default() {
        let name = tag.as_str().unwrap_or("").trim().to_string();
        if name.is_empty() || existing.contains(&name.to_lowercase()) || add.iter().any(|t| t.to_lowercase() == name.to_lowercase()) { continue; }
        add.push(name);
    }
    if !add.is_empty() {
        notes.push(format!("tags: +{}", add.join(", +")));
        // The metadata edit path stores the whole tag list, so the plan carries the merged one.
        let mut merged: Vec<Value> = doc["tags"].as_array().cloned().unwrap_or_default();
        for name in &add { merged.push(json!(name)); }
        patch.insert("tags".into(), Value::Array(merged));
    }
    let expiry = a["expiryDays"].as_i64().unwrap_or(0);
    if expiry > 0 && doc["expiryDate"].is_null() {
        let base = doc["docDate"].as_str().and_then(|s| add_days_iso(s, 0)).or_else(|| mtime_iso(doc)).unwrap_or_else(today_iso);
        if let Some(when) = add_days_iso(&base, expiry) {
            patch.insert("expiryDate".into(), json!(when));
            notes.push(format!("expires in {expiry} days"));
        }
    }
    json!({"patch": Value::Object(patch), "notes": notes,
        "rename": a["rename"].as_bool().unwrap_or(false), "move": a["move"].as_bool().unwrap_or(false)})
}

/// Every enabled rule that matches, with its plan, stopping early when a rule asks for that.
pub fn evaluate(doc: &Value, rules: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for rule in rules {
        if rule["enabled"].as_bool() == Some(false) { continue; }
        if !matches(doc, rule) { continue; }
        let mut entry = plan(doc, rule);
        entry["ruleId"] = rule["id"].clone();
        entry["rule"] = rule["name"].clone();
        let stop = rule["stopOnMatch"].as_bool().unwrap_or(false);
        out.push(entry);
        if stop { break; }
    }
    out
}

/// Dry-run a rule against documents: how many match, and the first few with their planned changes.
pub fn test(docs: &[(Value, u64)], rule: &Value) -> Value {
    let mut count = 0u64;
    let mut sample = Vec::new();
    for (doc, _) in docs {
        if doc["trashed"] == true || doc["missing"] == true { continue; }
        if !matches(doc, rule) { continue; }
        count += 1;
        if sample.len() < 8 {
            sample.push(json!({"id": doc["id"], "name": doc["name"], "wouldChange": plan(doc, rule)["notes"]}));
        }
    }
    json!({"matches": count, "sample": sample})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc() -> Value {
        json!({"id": "doc_1", "name": "فاتورة كهرباء.pdf", "relPath": "فواتير/2026/فاتورة كهرباء.pdf",
            "ext": ".pdf", "kind": "pdf", "excerpt": "شركة الكهرباء January", "summary": "", "notes": "",
            "correspondent": null, "docType": null, "tags": [], "docDate": "2026-01-31", "amount": 250.0, "size": 1024, "mtime": 0})
    }

    fn rule(body: Value) -> Value {
        let mut base = json!({"id": "rule_1", "name": "Rule", "enabled": true, "match": "all", "conditions": [], "actions": {}, "stopOnMatch": false});
        let clean = clean_rule(&body, Some(&base)).unwrap();
        base = clean;
        base
    }

    #[test]
    fn condition_fields_and_operators_are_validated() {
        assert!(clean_rule(&json!({"conditions": [{"field": "nope", "op": "contains", "value": "x"}]}), None).is_err());
        assert!(clean_rule(&json!({"conditions": [{"field": "name", "op": "nope", "value": "x"}]}), None).is_err());
        assert!(clean_rule(&json!({"conditions": [{"field": "name", "op": "regex", "value": "("}]}), None).is_err());
        assert!(clean_rule(&json!({"conditions": [{"field": "name", "op": "regex", "value": "^فا"}]}), None).is_ok());
        assert!(clean_rule(&json!({"match": "sometimes"}), None).is_err());
    }

    #[test]
    fn arabic_conditions_match_the_way_the_node_engine_does() {
        let r = rule(json!({"conditions": [{"field": "name", "op": "contains", "value": "فاتوره"}]}));
        // Arabic normalisation folds the ta marbuta, so an unpointed spelling still matches.
        assert!(matches(&doc(), &r));
        let r = rule(json!({"conditions": [{"field": "folder", "op": "contains", "value": "2026"}]}));
        assert!(matches(&doc(), &r));
        let r = rule(json!({"conditions": [{"field": "ext", "op": "is", "value": "pdf"}]}));
        assert!(matches(&doc(), &r));
        let r = rule(json!({"conditions": [{"field": "amount", "op": "gt", "value": "100"}]}));
        assert!(matches(&doc(), &r));
        let r = rule(json!({"match": "any", "conditions": [
            {"field": "ext", "op": "is", "value": "docx"},
            {"field": "text", "op": "contains", "value": "January"}]}));
        assert!(matches(&doc(), &r));
    }

    #[test]
    fn plans_fill_blanks_and_keep_existing_values_without_overwrite() {
        let r = rule(json!({"conditions": [{"field": "ext", "op": "is", "value": "pdf"}],
            "actions": {"correspondent": "شركة الكهرباء", "docType": "Invoice", "addTags": ["utilities", "UTILITIES"], "expiryDays": 30}}));
        let p = plan(&doc(), &r);
        assert_eq!(p["patch"]["correspondent"], json!("شركة الكهرباء"));
        assert_eq!(p["patch"]["docType"], json!("Invoice"));
        assert_eq!(p["patch"]["tags"], json!(["utilities"]));
        assert_eq!(p["patch"]["expiryDate"], json!("2026-03-02T00:00:00.000Z"));
        let mut labelled = doc();
        labelled["docType"] = json!("Receipt");
        let p = plan(&labelled, &r);
        assert!(p["patch"].get("docType").is_none(), "a filled field is kept without overwrite");
        let mut overwrite = r.clone();
        overwrite["actions"]["overwrite"] = json!(true);
        let p = plan(&labelled, &overwrite);
        assert_eq!(p["patch"]["docType"], json!("Invoice"));
    }

    #[test]
    fn dates_round_trip_across_month_and_year_ends() {
        assert_eq!(add_days_iso("2026-12-20", 30).unwrap(), "2027-01-19T00:00:00.000Z");
        assert_eq!(add_days_iso("2024-02-28", 2).unwrap(), "2024-03-01T00:00:00.000Z");
        assert_eq!(add_days_iso("2023-02-28", 1).unwrap(), "2023-03-01T00:00:00.000Z");
        assert_eq!(civil_to_days(1970, 1, 1), 0);
        assert_eq!(days_to_civil(0), (1970, 1, 1));
    }

    #[test]
    fn evaluation_stops_when_a_rule_asks_to() {
        let first = rule(json!({"id": "a", "name": "A", "conditions": [{"field": "ext", "op": "is", "value": "pdf"}], "actions": {"docType": "Invoice"}}));
        let mut second = rule(json!({"id": "b", "name": "B", "conditions": [{"field": "ext", "op": "is", "value": "pdf"}], "actions": {"docType": "Other"}}));
        second["stopOnMatch"] = json!(false);
        let out = evaluate(&doc(), &[first.clone(), second.clone()]);
        assert_eq!(out.len(), 2);
        let mut stopping = first.clone();
        stopping["stopOnMatch"] = json!(true);
        assert_eq!(evaluate(&doc(), &[stopping, second]).len(), 1);
    }

    #[test]
    fn dry_run_reports_matches_and_skips_trashed_documents() {
        let mut gone = doc();
        gone["id"] = json!("doc_2");
        gone["trashed"] = json!(true);
        let r = rule(json!({"conditions": [{"field": "ext", "op": "is", "value": "pdf"}], "actions": {"docType": "Invoice"}}));
        let out = test(&[(doc(), 0), (gone, 0)], &r);
        assert_eq!(out["matches"], json!(1));
        assert_eq!(out["sample"][0]["id"], json!("doc_1"));
    }
}
