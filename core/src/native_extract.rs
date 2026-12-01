//! Bounded native plain-text extraction. No subprocesses or model requests.
//! `read_guarded` is shared with rich_extract (PDF/Office): it opens first, validates the opened
//! handle, and re-checks the handle after reading so a swap or edit between check and read is detected.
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
#[cfg(unix)]
fn same_file(a:&fs::Metadata,b:&fs::Metadata)->bool{use std::os::unix::fs::MetadataExt;a.dev()==b.dev()&&a.ino()==b.ino()}
#[cfg(not(unix))]
fn same_file(_a:&fs::Metadata,_b:&fs::Metadata)->bool{true}

/// Returns (bytes, size, mtime_ms, extension) for an inventory record, after all guards pass.
pub fn read_guarded(record:&Value,allowed:&dyn Fn(&str)->bool,max:u64)->R<(Vec<u8>,u64,u64,String)>{
    let p=Path::new(record["path"].as_str().ok_or("inventory path missing")?);
    if record["cloudOnly"]==true{return Err(err("online-only file; refusing to open"));}
    let ext=p.extension().and_then(|s|s.to_str()).unwrap_or("").to_lowercase();
    if !allowed(&ext){return Err(err("format not yet supported by native extractor"));}
    // Link/reparse check on the path itself, then open, then validate the opened handle is the same file.
    let link=fs::symlink_metadata(p)?;
    if !link.is_file()||link.file_type().is_symlink()||blocked(&link){return Err(err("link, reparse or online-only file; refusing to open"));}
    let file=File::open(p)?;
    let before=file.metadata()?;
    if !before.is_file()||blocked(&before)||!same_file(&link,&before){return Err(err("file changed while opening; refusing"));}
    if before.len()>max{return Err(err(&format!("native extraction limit is {} MiB",max/1024/1024)));}
    if record["size"].as_u64()!=Some(before.len())||record["mtime"].as_u64()!=Some(stamp(&before)?){return Err(err("file changed since inventory; rescan first"));}
    // Canonical path equality rejects source files reached through reparse/symlink parents.
    let canonical=p.canonicalize()?;
    #[cfg(not(windows))] if canonical!=p{return Err(err("indirect source path refused"));}
    #[cfg(windows)] {
        let clean=|s:String|s.trim_start_matches("\\\\?\\").to_lowercase();
        if clean(canonical.to_string_lossy().to_string())!=clean(p.to_string_lossy().to_string()){return Err(err("indirect source path refused"));}
    }
    let mut bytes=Vec::new();(&file).take(max+1).read_to_end(&mut bytes)?;
    if bytes.len() as u64>max{return Err(err("source grew beyond limit"));}
    let after=file.metadata()?;
    let path_after=fs::symlink_metadata(p)?;
    if before.len()!=after.len()||stamp(&before)?!=stamp(&after)?||bytes.len() as u64!=before.len()
        ||path_after.len()!=before.len()||stamp(&path_after)?!=stamp(&before)?||!same_file(&path_after,&before){
        return Err(err("source changed during extraction"));
    }
    Ok((bytes,before.len(),stamp(&before)?,ext))
}

fn decode(bytes:&[u8])->R<(String,&'static str)>{
    if bytes.starts_with(&[0xff,0xfe])||bytes.starts_with(&[0xfe,0xff]){
        if (bytes.len()-2)%2!=0{return Err(err("odd-length UTF-16 input"));}
        let little=bytes[0]==0xff;
        let units:Vec<u16>=bytes[2..].chunks_exact(2).map(|b|if little{u16::from_le_bytes([b[0],b[1]])}else{u16::from_be_bytes([b[0],b[1]])}).collect();
        return Ok((String::from_utf16(&units)?,"utf-16"));
    }
    if bytes.contains(&0){return Err(err("binary content in text file"));}
    let body=bytes.strip_prefix(&[0xef,0xbb,0xbf]).unwrap_or(bytes);
    match std::str::from_utf8(body){
        Ok(s)=>Ok((s.to_string(),"utf-8")),
        // Legacy Arabic text files are usually Windows-1256. Every byte maps, so this is a labelled best effort.
        Err(_)=>{let (s,_,_)=encoding_rs::WINDOWS_1256.decode(body);Ok((s.into_owned(),"windows-1256"))}
    }
}

pub const IMAGE_EXTS:[&str;4]=["png","jpg","jpeg","webp"];

pub fn extract(record:&Value)->R<Value>{
    let (bytes,size,mtime,ext)=read_guarded(record,&|e|["txt","md","csv","tsv","json","xml","html","htm","log"].contains(&e)||IMAGE_EXTS.contains(&e),25*1024*1024)?;
    let sha=format!("{:x}",Sha256::digest(&bytes));
    // An image has no text layer. Record its hash (so OCR can be pinned to this content) and say it needs OCR.
    if IMAGE_EXTS.contains(&ext.as_str()){return Ok(json!({"sha256":sha,"text":"","source":"image","needsOcr":true,"size":size,"mtime":mtime}));}
    let (text,encoding)=decode(&bytes)?;
    Ok(json!({"sha256":sha,"text":text,"source":"native-text","encoding":encoding,"size":size,"mtime":mtime}))
}

#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn utf8_utf16_and_cp1256(){
        assert_eq!(decode("مرحبا".as_bytes()).unwrap().1,"utf-8");
        let mut u=vec![0xff,0xfe];for c in "مرحبا".encode_utf16(){u.extend_from_slice(&c.to_le_bytes());}
        assert_eq!(decode(&u).unwrap().0,"مرحبا");
        let (b,_,_)=encoding_rs::WINDOWS_1256.encode("مرحبا بالعالم");
        let (t,e)=decode(&b).unwrap();assert_eq!(e,"windows-1256");assert_eq!(t,"مرحبا بالعالم");
        assert!(decode(&[0x61,0,0x62]).is_err());
    }
}
