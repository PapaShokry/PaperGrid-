//! Text normalisation so Arabic and English search match loosely.
//! Removes diacritics and tatweel, folds alef/ya/ta-marbuta variants, maps Arabic-Indic digits to ASCII, lowercases.

pub fn normalize(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for c in input.chars() {
        match c {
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
