//! Native inventory scanner. All enumeration must succeed before a transaction changes the inventory.
use serde_json::{json, Value};
use std::{collections::HashSet, fs, path::{Path,PathBuf}, time::UNIX_EPOCH};
type R<T> = Result<T, Box<dyn std::error::Error>>;
fn err(s:&str)->Box<dyn std::error::Error>{std::io::Error::other(s).into()}
/// The walker and the document store must agree on one identity per file, so this is the store key
/// (no syscall: every path here is built from a root that was already canonicalized).
fn key(path:&Path)->String{ crate::storage::path_key_lexical(path) }
fn cloud(m:&fs::Metadata)->bool{
    #[cfg(windows)] { use std::os::windows::fs::MetadataExt; return m.file_attributes() & (0x1000|0x40000|0x400000) != 0; }
    #[cfg(not(windows))] { let _=m; false }
}
fn reparse(m:&fs::Metadata)->bool{
    #[cfg(windows)] { use std::os::windows::fs::MetadataExt; return m.file_attributes() & 0x400 != 0; }
    #[cfg(not(windows))] { let _=m; false }
}
pub fn inventory(roots:&[PathBuf], excluded:&Path)->R<Vec<Value>>{
    let mut files=Vec::new();let mut dirs=HashSet::new();let mut seen=HashSet::new();
    let mut stack=Vec::new();
    // Paths are built without the Windows extended prefix, so compare against the same spelling.
    let excluded_shown=PathBuf::from(crate::storage::strip_extended(&excluded.to_string_lossy()));
    let excluded=excluded_shown.as_path();
    for root in roots {
        let m=fs::symlink_metadata(root)?;
        if !m.is_dir() || m.file_type().is_symlink() || reparse(&m) || cloud(&m){return Err(err("scan root must be a local non-reparse directory"));}
        let root=PathBuf::from(crate::storage::strip_extended(&root.canonicalize()?.to_string_lossy()));
        if root.starts_with(excluded){return Err(err("native data directory cannot be a scan root"));}
        stack.push(root);
    }
    while let Some(dir)=stack.pop(){
        if dir.starts_with(excluded) || !dirs.insert(key(&dir)){continue;}
        for ent in fs::read_dir(&dir)? {
            let ent=ent?;let name=ent.file_name().to_string_lossy().to_string();
            let p=ent.path();let m=fs::symlink_metadata(&p)?;let ft=m.file_type();
            if ft.is_symlink(){continue;}
            if ft.is_dir(){
                if reparse(&m)||cloud(&m)||[".git","node_modules",".papergrid-trash"].contains(&name.as_str()){continue;}
                stack.push(p);
            }else if ft.is_file(){
                if crate::scan::is_noise(&name){continue;}
                // Do not open any source file, including placeholders. This phase is inventory only.
                if reparse(&m) && !cloud(&m){continue;}
                let k=key(&p);if !seen.insert(k.clone()){continue;}
                let mtime=m.modified()?.duration_since(UNIX_EPOCH)?.as_millis() as u64;
                files.push(json!({"key":k,"path":p.to_string_lossy(),"name":name,"size":m.len(),"mtime":mtime,"cloudOnly":cloud(&m)}));
            }
        }
    }
    files.sort_by(|a,b|a["key"].as_str().cmp(&b["key"].as_str()));Ok(files)
}

pub fn watch(lib:&mut crate::storage::Storage,roots:&[PathBuf])->R<()> {
    use notify::{Watcher,RecursiveMode};
    use std::io::Write;
    let (tx,rx)=std::sync::mpsc::channel();
    let mut watcher=notify::recommended_watcher(move |event:Result<notify::Event,notify::Error>|{let _=tx.send(event);})?;
    if roots.is_empty(){return Err(err("at least one --root required"));}
    for root in roots {watcher.watch(root,RecursiveMode::Recursive)?;}
    let first=lib.scan(roots)?;
    println!("{}",json!({"watching":true,"scan":first}));std::io::stdout().flush()?;
    loop {
        let event=rx.recv()?;
        match event {
            Ok(event) => {
                // Reading file metadata must not produce a scan loop through access notifications.
                if matches!(event.kind,notify::EventKind::Access(_)){continue;}
                // Bound debounce time even while a folder is being copied continuously.
                let start=std::time::Instant::now();
                while start.elapsed()<std::time::Duration::from_secs(1) {
                    match rx.recv_timeout(std::time::Duration::from_millis(200)) {
                        Ok(_) => {},
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout)=>break,
                        Err(e)=>return Err(e.into())
                    }
                }
                match lib.scan(roots) {
                    Ok(result)=>println!("{}",json!({"event":"scan","scan":result})),
                    Err(_)=>println!("{}",json!({"event":"scan-error","error":"inventory not updated; source enumeration failed"}))
                }
                std::io::stdout().flush()?;
            },
            Err(_)=>{println!("{}",json!({"event":"watch-error","error":"native watcher error; inventory unchanged"}));std::io::stdout().flush()?;}
        }
    }
}
