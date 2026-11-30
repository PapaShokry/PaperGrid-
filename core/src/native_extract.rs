//! Bounded native plain-text extraction. No subprocesses or model requests.
use serde_json::{json,Value};
use sha2::{Digest,Sha256};
use std::{fs::{self,File},io::Read,path::Path,time::UNIX_EPOCH};
type R<T>=Result<T,Box<dyn std::error::Error>>;
fn err(s:&str)->Box<dyn std::error::Error>{std::io::Error::other(s).into()}
fn blocked(m:&fs::Metadata)->bool{
    #[cfg(windows)]{use std::os::windows::fs::MetadataExt;return m.file_attributes()&(0x400|0x1000|0x40000|0x400000)!=0;}
    #[cfg(not(windows))]{let _=m;false}
}
fn stamp(m:&fs::Metadata)->R<u64>{Ok(m.modified()?.duration_since(UNIX_EPOCH)?.as_millis() as u64)}
pub fn extract(record:&Value)->R<Value>{
    let p=Path::new(record["path"].as_str().ok_or("inventory path missing")?);
    if record["cloudOnly"]==true{return Err(err("online-only file; refusing to open"));}
    let ext=p.extension().and_then(|s|s.to_str()).unwrap_or("").to_lowercase();
    if !["txt","md","csv","tsv","json","xml","html","htm","log"].contains(&ext.as_str()){return Err(err("format not yet supported by native extractor"));}
    let before=fs::symlink_metadata(p)?;
    if !before.is_file()||before.file_type().is_symlink()||blocked(&before){return Err(err("link, reparse or online-only file; refusing to open"));}
    if before.len()>25*1024*1024{return Err(err("native extraction limit is 25 MiB"));}
    if record["size"].as_u64()!=Some(before.len())||record["mtime"].as_u64()!=Some(stamp(&before)?){return Err(err("file changed since inventory; rescan first"));}
    // Canonical path equality rejects source files reached through reparse/symlink parents.
    let canonical=p.canonicalize()?;
    #[cfg(not(windows))] if canonical!=p{return Err(err("indirect source path refused"));}
    #[cfg(windows)] {
        let clean=|s:String|s.trim_start_matches("\\\\?\\").to_lowercase();
        if clean(canonical.to_string_lossy().to_string())!=clean(p.to_string_lossy().to_string()){return Err(err("indirect source path refused"));}
    }
    let file=File::open(p)?;
    let mut bytes=Vec::new();file.take(25*1024*1024+1).read_to_end(&mut bytes)?;
    if bytes.len()>25*1024*1024{return Err(err("source grew beyond limit"));}
    let after=fs::symlink_metadata(p)?;
    if before.len()!=after.len()||stamp(&before)?!=stamp(&after)?||bytes.len() as u64!=before.len(){return Err(err("source changed during extraction"));}
    let sha=format!("{:x}",Sha256::digest(&bytes));
    let text=if bytes.starts_with(&[0xff,0xfe])||bytes.starts_with(&[0xfe,0xff]){
        if (bytes.len()-2)%2!=0{return Err(err("odd-length UTF-16 input"));}
        let little=bytes[0]==0xff;
        let units:Vec<u16>=bytes[2..].chunks_exact(2).map(|b|if little{u16::from_le_bytes([b[0],b[1]])}else{u16::from_be_bytes([b[0],b[1]])}).collect();
        String::from_utf16(&units)?
    }else{String::from_utf8(bytes.strip_prefix(&[0xef,0xbb,0xbf]).unwrap_or(&bytes).to_vec())?};
    if text.contains('\0'){return Err(err("binary content in text file"));}
    Ok(json!({"sha256":sha,"text":text,"source":"native-text","size":before.len(),"mtime":stamp(&before)?}))
}
