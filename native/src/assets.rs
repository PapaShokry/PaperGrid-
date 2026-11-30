//! The existing browser UI, embedded in the exe and served from memory. No Node and no files on disk.
include!(concat!(env!("OUT_DIR"), "/embedded.rs"));

pub fn mime(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "json" => "application/json",
        _ => "application/octet-stream",
    }
}

/// Look up an asset by URL path. "/" serves index.html. Anything with ".." is refused.
pub fn find(url_path: &str) -> Option<(&'static str, &'static [u8])> {
    let p = url_path.split(['?', '#']).next().unwrap_or("").trim_start_matches('/');
    let p = if p.is_empty() { "index.html" } else { p };
    if p.contains("..") || p.contains('\\') { return None; }
    ASSETS.iter().find(|(n, _)| *n == p).map(|(n, b)| (mime(n), *b))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn serves_index_and_refuses_traversal() {
        assert!(find("/").is_some());
        assert_eq!(find("/").unwrap().0, "text/html; charset=utf-8");
        assert!(find("/../Cargo.toml").is_none());
        assert!(find("/missing.js").is_none());
    }
}
