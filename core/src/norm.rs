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
}
