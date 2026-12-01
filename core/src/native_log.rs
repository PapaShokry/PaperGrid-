//! Bounded operational log. Fixed event labels only, never request bodies, paths or credentials.
use std::{fs::{self,OpenOptions},io::Write,path::Path,time::{SystemTime,UNIX_EPOCH}};
use serde_json::json;
pub fn write(dir:&Path,event:&str,code:u16)->std::io::Result<()> {
    let logs=dir.join("native-logs");fs::create_dir_all(&logs)?;
    let file=logs.join("operations.jsonl");
    if fs::metadata(&file).map(|m|m.len()>=1024*1024).unwrap_or(false){
        let oldest=logs.join("operations.3.jsonl");if oldest.exists(){fs::remove_file(oldest)?;}
        for n in (1..3).rev(){let old=logs.join(format!("operations.{n}.jsonl"));if old.exists(){fs::rename(old,logs.join(format!("operations.{}.jsonl",n+1)))?;}}
        fs::rename(&file,logs.join("operations.1.jsonl"))?;
    }
    let allowed=["file-rollback","file-rollback-failed","service-start","health","status","documents","document","history","inventory","watch","text-search","mcp","metadata-edit","unknown-route","authentication-rejected","origin-rejected","rate-limited","method-rejected","scan","scan-failed"];
    let event=if allowed.contains(&event){event}else{"unknown-route"};
    let time=SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
    writeln!(OpenOptions::new().create(true).append(true).open(file)?,"{}",json!({"ts":time,"event":event,"status":code}))
}
#[cfg(test)]
mod tests{
 use super::*;
 #[test] fn rotation_bounds_log_and_drops_unrecognized_labels(){
  let dir=std::env::temp_dir().join(format!("pg-log-{}-{}",std::process::id(),SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
  let logs=dir.join("native-logs");fs::create_dir_all(&logs).unwrap();fs::write(logs.join("operations.jsonl"),vec![b'x';1024*1024]).unwrap();
  write(&dir,"do-not-retain-private-value",200).unwrap();
  assert!(logs.join("operations.1.jsonl").exists());
  let text=fs::read_to_string(logs.join("operations.jsonl")).unwrap();assert!(!text.contains("private-value"));assert!(text.contains("unknown-route"));
  fs::remove_dir_all(dir).unwrap();
 }
}
