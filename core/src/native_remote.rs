//! Opt-in remote MCP listener. Off unless the user turned on agent access, created an agent token and
//! switched the remote listener on. The listener thread never touches the database: it checks the
//! agent token and hands each JSON-RPC message to the service's owner loop, which answers it from the
//! same read-only handler the stdio program uses. Plain HTTP, so the app tells the user to use a VPN
//! or SSH tunnel. Binds to loopback unless the user chose "all".
use serde_json::{json,Value};
use sha2::{Digest,Sha256};
use std::io::Read;
use std::path::{Path,PathBuf};
use std::sync::atomic::{AtomicBool,Ordering};
use std::sync::mpsc::{channel,Receiver,Sender,SyncSender,sync_channel};
use std::sync::{Arc,Mutex,OnceLock};
use std::time::{Duration,Instant};
use tiny_http::{Header,Method,Response,Server,StatusCode};

pub struct Job{pub msg:Value,pub reply:SyncSender<Option<Value>>}
#[derive(Clone,Default)]
pub struct State{pub listening:bool,pub error:Option<String>,pub port:Option<u16>,pub bind:String}
static STATE:OnceLock<Mutex<State>>=OnceLock::new();
fn state()->&'static Mutex<State>{STATE.get_or_init(||Mutex::new(State::default()))}
pub fn current()->State{state().lock().map(|s|s.clone()).unwrap_or_default()}
fn set(s:State){if let Ok(mut g)=state().lock(){*g=s;}}

/// What the saved agent settings ask for right now. `None` means the listener must be off.
pub fn wanted(dir:&Path)->Option<(u16,bool)>{
    let a:Value=std::fs::read_to_string(dir.join("agent.json")).ok().and_then(|t|serde_json::from_str(&t).ok())?;
    if a["enabled"]!=true||a["remote"]["enabled"]!=true||a["tokenHash"].as_str().unwrap_or("").is_empty(){return None;}
    let port=a["remote"]["port"].as_u64().filter(|p|(1024..=65535).contains(p))? as u16;
    Some((port,a["remote"]["bind"].as_str()==Some("all")))
}
fn token_ok(dir:&Path,header:&str)->bool{
    let a:Value=match std::fs::read_to_string(dir.join("agent.json")).ok().and_then(|t|serde_json::from_str(&t).ok()){Some(v)=>v,None=>return false};
    let stored=a["tokenHash"].as_str().unwrap_or("");
    let plain=match header.strip_prefix("Bearer ").or_else(||header.strip_prefix("bearer ")){Some(p)=>p.trim(),None=>return false};
    if stored.is_empty()||plain.is_empty()||a["enabled"]!=true{return false;}
    crate::library::constant_eq(format!("{:x}",Sha256::digest(plain.as_bytes())).as_bytes(),stored.as_bytes())
}
fn audit(dir:&Path,tool:&str,status:u16){
    use std::io::Write;
    let at=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d|d.as_secs()).unwrap_or(0);
    // Method and status only. Never the arguments, never document text, never the token.
    let line=json!({"at":at,"by":"remote-agent","tool":tool,"status":status});
    let _=std::fs::OpenOptions::new().create(true).append(true).open(dir.join("agent-audit.jsonl")).and_then(|mut f|writeln!(f,"{line}"));
}

pub struct Remote{stop:Arc<AtomicBool>,pub port:u16,pub all:bool,rx:Receiver<Job>}
impl Remote{
    pub fn start(dir:&Path,port:u16,all:bool,app_port:u16)->Result<Remote,String>{
        if port==app_port{return Err("That port is the PaperGrid app port.".into());}
        let host=if all{"0.0.0.0"}else{"127.0.0.1"};
        let server=Server::http((host,port)).map_err(|e|format!("Could not listen on port {port}: {e}"))?;
        let server=Arc::new(server);
        let stop=Arc::new(AtomicBool::new(false));
        let (tx,rx)=channel::<Job>();
        let (d,s,sv)=(dir.to_path_buf(),stop.clone(),server.clone());
        std::thread::spawn(move||serve(sv,d,s,tx,port,all));
        set(State{listening:true,error:None,port:Some(port),bind:if all{"all".into()}else{"local".into()}});
        Ok(Remote{stop,port,all,rx})
    }
    /// Answers queued messages from the owner loop. Call every loop turn.
    pub fn pump(&self,lib:&crate::storage::Storage){
        for job in self.rx.try_iter(){let _=job.reply.send(crate::native_mcp::handle(lib,&job.msg));}
    }
    pub fn stop(self){
        self.stop.store(true,Ordering::SeqCst);
        set(State{listening:false,error:None,port:None,bind:String::new()});
    }
}
pub fn failed(msg:String){set(State{listening:false,error:Some(msg),port:None,bind:String::new()});}
pub fn off(){set(State::default());}

fn text(code:u16,body:&str)->Response<std::io::Cursor<Vec<u8>>>{
    Response::from_string(body).with_status_code(StatusCode(code)).with_header(Header::from_bytes("Content-Type","application/json").unwrap())
}
fn serve(server:Arc<Server>,dir:PathBuf,stop:Arc<AtomicBool>,tx:Sender<Job>,port:u16,all:bool){
    // Bad-token counts are kept per peer address, so one noisy LAN peer cannot lock out the real agent.
    let mut fails:std::collections::HashMap<Option<std::net::IpAddr>,(u32,Instant)>=std::collections::HashMap::new();
    while !stop.load(Ordering::SeqCst){
        let mut req=match server.recv_timeout(Duration::from_millis(200)){Ok(Some(r))=>r,Ok(None)=>continue,Err(_)=>{std::thread::sleep(Duration::from_millis(200));continue}};
        let peer=req.remote_addr().map(|a|a.ip());
        fails.retain(|_,(_,t)|t.elapsed()<Duration::from_secs(60));
        if fails.len()>1024{fails.clear();}
        let peer_fails=fails.get(&peer).map(|f|f.0).unwrap_or(0);
        let h=|name:&str|req.headers().iter().find(|x|x.field.as_str().as_str().eq_ignore_ascii_case(name)).map(|x|x.value.as_str().to_string());
        let auth=h("Authorization").unwrap_or_default();
        let host=h("Host").unwrap_or_default();
        let origin=h("Origin").is_some();
        let path=req.url().split('?').next().unwrap_or("").to_string();
        // A loopback-only listener also rejects foreign Host names, which stops DNS rebinding.
        let host_ok=all||host==format!("127.0.0.1:{port}")||host==format!("localhost:{port}");
        let method=req.method().clone();
        let (code,body)=if !host_ok{(403,json!({"error":"invalid host"}))}
        else if origin{(403,json!({"error":"browser origins disabled"}))}
        else if peer_fails>=10{(429,json!({"error":"too many unauthorized requests"}))}
        else if !token_ok(&dir,&auth){let e=fails.entry(peer).or_insert((0,Instant::now()));e.0+=1;(401,json!({"error":"unauthorized"}))}
        else if path!="/mcp"&&path!="/api/agent/mcp"{(404,json!({"error":"not found"}))}
        else if method!=Method::Post{(405,json!({"error":"POST only"}))}
        else if req.body_length().map(|n|n>1024*1024).unwrap_or(true){(413,json!({"error":"known body size up to 1 MiB required"}))}
        else{
            let mut bytes=Vec::new();
            match req.as_reader().take(1024*1024+1).read_to_end(&mut bytes){
                Ok(_) if bytes.len()<=1024*1024=>match serde_json::from_slice::<Value>(&bytes){
                    Ok(msg)=>{
                        let tool=msg["params"]["name"].as_str().map(|n|format!("{}:{}",msg["method"].as_str().unwrap_or(""),n)).unwrap_or_else(||msg["method"].as_str().unwrap_or("").to_string());
                        let (rtx,rrx)=sync_channel(1);
                        if tx.send(Job{msg,reply:rtx}).is_err(){(503,json!({"error":"service stopped"}))}
                        else{match rrx.recv_timeout(Duration::from_secs(10)){
                            Ok(Some(v))=>{audit(&dir,&tool,200);(200,v)},
                            Ok(None)=>{audit(&dir,&tool,202);(202,Value::Null)},
                            Err(_)=>(504,json!({"error":"service busy"}))
                        }}
                    },
                    Err(_)=>(400,json!({"error":"invalid JSON"}))
                },
                _=>(400,json!({"error":"invalid body"}))
            }
        };
        let _=req.respond(if code==202{text(202,"")}else{text(code,&body.to_string())});
    }
}
