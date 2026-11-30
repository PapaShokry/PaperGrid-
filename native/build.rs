// Embeds ../public (the existing UI) and, when PG_CORE_BIN is set, the Rust core exe.
use std::{env, fs, path::{Path, PathBuf}};
fn walk(dir: &Path, base: &Path, out: &mut Vec<(String, PathBuf)>) {
    if let Ok(rd) = fs::read_dir(dir) {
        let mut items: Vec<_> = rd.flatten().collect();
        items.sort_by_key(|e| e.file_name());
        for e in items {
            let p = e.path();
            if p.is_dir() { walk(&p, base, out); }
            else {
                let rel = p.strip_prefix(base).unwrap().to_string_lossy().replace('\\', "/");
                out.push((rel, p));
            }
        }
    }
}
fn main() {
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    let public = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap()).join("..").join("public");
    let mut files = Vec::new();
    walk(&public, &public, &mut files);
    let mut s = String::from("pub static ASSETS: &[(&str, &[u8])] = &[\n");
    for (rel, p) in &files {
        s.push_str(&format!("    ({:?}, include_bytes!({:?})),\n", rel, p.canonicalize().unwrap().to_string_lossy().trim_start_matches("\\\\?\\")));
    }
    s.push_str("];\n");
    let core = match env::var("PG_CORE_BIN") {
        Ok(p) if !p.is_empty() => PathBuf::from(p).canonicalize().expect("PG_CORE_BIN must exist"),
        _ => { let e = out.join("empty-core.bin"); fs::write(&e, b"").unwrap(); e }
    };
    s.push_str(&format!("pub static CORE: &[u8] = include_bytes!({:?});\n", core.to_string_lossy().trim_start_matches("\\\\?\\")));
    fs::write(out.join("embedded.rs"), s).unwrap();
    println!("cargo:rerun-if-env-changed=PG_CORE_BIN");
    println!("cargo:rerun-if-changed=../public");
}
