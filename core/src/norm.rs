//! Text normalisation so Arabic and English search match loosely.
//! Removes diacritics and tatweel, folds alef/ya/ta-marbuta variants, maps Arabic-Indic digits to ASCII, lowercases.

#[path = "norm_forms.rs"]
mod forms;

/// Bump when normalize() changes what it indexes; the library re-indexes its stored text once on open.
pub const NORM_VERSION: i64 = 2;

pub fn normalize(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for c in input.chars() {
        if let Some(plain) = forms::presentation(c) {
            out.push_str(&normalize(plain));
            continue;
        }
        match c {
            '\u{0624}' => out.push('\u{0648}'),
            '\u{0626}' => out.push('\u{064A}'),
            '\u{0621}' => {}
            '\u{06AF}' => out.push('\u{0643}'),
            '\u{067E}' => out.push('\u{0628}'),
            '\u{0686}' => out.push('\u{062C}'),
            '\u{06A4}' | '\u{06A5}' => out.push('\u{0641}'),
            '\u{064B}'..='\u{065F}' | '\u{0670}' | '\u{0640}' | '\u{06D6}'..='\u{06ED}' | '\u{200C}' | '\u{200D}' | '\u{200E}' | '\u{200F}' => {}
            '\u{0622}' | '\u{0623}' | '\u{0625}' | '\u{0671}' => out.push('\u{0627}'),
            '\u{0649}' | '\u{06CC}' => out.push('\u{064A}'),
            '\u{0629}' => out.push('\u{0647}'),
            '\u{06A9}' => out.push('\u{0643}'),
            '\u{0660}'..='\u{0669}' => out.push(char::from_u32('0' as u32 + (c as u32 - 0x0660)).unwrap()),
            '\u{06F0}'..='\u{06F9}' => out.push(char::from_u32('0' as u32 + (c as u32 - 0x06F0)).unwrap()),
            '_' | '-' | '.' | '/' | '\\' => out.push(' '),
            _ => out.extend(c.to_lowercase()),
        }
    }
    out
}

/// Full-text query for the index: every word literal and quoted, matched as a prefix so search-as-you-type
/// works. A word without the Arabic article also matches with "ال" in front. Never passes FTS operators through.
pub fn fts_query(query: &str) -> Option<String> {
    let quote = |t: &str| format!("\"{}\"", t.replace('"', "\"\""));
    let terms: Vec<String> = normalize(query).split_whitespace().take(32).map(|t| {
        if t.starts_with("\u{0627}\u{0644}") || t.chars().count() < 2 { format!("{}*", quote(t)) }
        else { format!("({}* OR {}*)", quote(t), quote(&format!("\u{0627}\u{0644}{t}"))) }
    }).collect();
    if terms.is_empty() { None } else { Some(terms.join(" AND ")) }
}

/// A one-line excerpt of the ORIGINAL text around the first match of the query, with every match in the
/// window wrapped in [ ]. Matching runs on the normalized text; offsets map back to the original so the
/// user sees the document's own words (case, Arabic letters and diacritics intact).
pub fn snippet(original: &str, query: &str) -> Option<String> {
    let terms: Vec<Vec<char>> = normalize(query).split_whitespace().map(|t| t.chars().collect()).collect();
    if terms.is_empty() { return None; }
    let orig: Vec<char> = original.chars().collect();
    let mut norm: Vec<char> = Vec::with_capacity(orig.len());
    let mut back: Vec<usize> = Vec::with_capacity(orig.len()); // normalized index -> original index
    for (i, c) in orig.iter().enumerate() {
        for n in normalize(&c.to_string()).chars() { norm.push(n); back.push(i); }
    }
    let find = |from: usize, to: usize, t: &[char]| -> Option<usize> {
        if t.is_empty() || to < from + t.len() { return None; }
        (from..=to - t.len()).find(|&i| norm[i..i + t.len()] == *t)
    };
    let first = terms.iter().filter_map(|t| find(0, norm.len(), t)).min()?;
    let start_n = first.saturating_sub(60);
    let end_n = (first + 90).min(norm.len());
    let mut marks: Vec<(usize, usize)> = Vec::new(); // original char ranges
    for t in &terms {
        let mut at = start_n;
        while let Some(i) = find(at, end_n, t) {
            marks.push((back[i], back[i + t.len() - 1] + 1));
            at = i + t.len();
        }
    }
    marks.sort();
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for m in marks { match merged.last_mut() { Some(l) if m.0 <= l.1 => l.1 = l.1.max(m.1), _ => merged.push(m) } }
    let from = back[start_n];
    let to = if end_n >= norm.len() { orig.len() } else { back[end_n] };
    let mut out = String::new();
    if from > 0 { out.push_str("..."); }
    let mut i = from;
    for (a, b) in merged {
        if b <= from || a >= to { continue; }
        let (a, b) = (a.max(from), b.min(to));
        out.extend(orig[i..a].iter()); out.push('['); out.extend(orig[a..b].iter()); out.push(']'); i = b;
    }
    out.extend(orig[i..to].iter());
    if to < orig.len() { out.push_str("..."); }
    Some(out.split_whitespace().collect::<Vec<_>>().join(" "))
}

#[cfg(test)]
mod tests {
    use super::normalize;
    #[test]
    fn presentation_forms_and_hamza_fold() {
        // Text pulled from PDFs often uses presentation forms: ﺍﻟﺸﺮﻛﺔ must equal الشركة.
        assert_eq!(normalize("\u{FE8D}\u{FEDD}\u{FEB5}\u{FEAD}\u{FED9}\u{FE93}"), normalize("الشركة"));
        assert_eq!(normalize("\u{FEFB}"), normalize("لا"));
        assert_eq!(normalize("مسؤول"), normalize("مسوول"));
        assert_eq!(normalize("رئيس"), normalize("رييس"));
        assert_eq!(normalize("جزء"), normalize("جز"));
    }
    #[test]
    fn fts_query_quotes_words_and_prefixes_each_with_the_article_alternative() {
        assert_eq!(super::fts_query("شرك عقد").unwrap(), "(\"شرك\"* OR \"الشرك\"*) AND (\"عقد\"* OR \"العقد\"*)");
        assert_eq!(super::fts_query("a").unwrap(), "\"a\"*");
        assert_eq!(super::fts_query("الشر").unwrap(), "\"الشر\"*");
        assert!(super::fts_query("x\" NEAR").unwrap().contains("\"x\"\"\""));
        assert!(super::fts_query("  ").is_none());
    }
    #[test]
    fn arabic_folding() {
        assert_eq!(normalize("مُذَكِّرَة"), normalize("مذكره"));
        assert_eq!(normalize("أحمد"), normalize("احمد"));
        assert_eq!(normalize("٢٠٢٦"), "2026");
        assert_eq!(normalize("Report_v01.PDF"), "report v01 pdf");
    }
    #[test]
    fn snippet_keeps_the_original_text() {
        let s = super::snippet("The Quarterly ACME Contract was signed.", "acme contract").unwrap();
        assert_eq!(s, "The Quarterly [ACME] [Contract] was signed.");
        let a = super::snippet("وقعت الشركة العقد", "الشركه").unwrap();
        assert_eq!(a, "وقعت [الشركة] العقد");
    }
}
