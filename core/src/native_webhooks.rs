//! Webhook delivery over ureq. Hooks are user-supplied URLs, so every request is vetted: http(s)
//! only, never a redirect, a short timeout, and the connection can only go to an address that
//! passed the check (the resolver filters, so a DNS answer cannot swap in a blocked address).
//! Link-local and cloud-metadata addresses are always refused; loopback and private ranges are
//! refused unless the hook sets `allowPrivate`.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(8);
const ATTEMPTS: u32 = 2;

pub fn hmac_sha256_hex(key: &[u8], msg: &[u8]) -> String {
    let mut k = if key.len() > 64 { Sha256::digest(key).to_vec() } else { key.to_vec() };
    k.resize(64, 0);
    let mut inner = Sha256::new();
    inner.update(k.iter().map(|b| b ^ 0x36).collect::<Vec<u8>>());
    inner.update(msg);
    let mut outer = Sha256::new();
    outer.update(k.iter().map(|b| b ^ 0x5c).collect::<Vec<u8>>());
    outer.update(inner.finalize());
    format!("{:x}", outer.finalize())
}

fn v4_always_blocked(ip: &Ipv4Addr) -> bool {
    ip.is_link_local() || ip.is_unspecified() || ip.is_broadcast() || ip.is_multicast()
}
fn v4_private(ip: &Ipv4Addr) -> bool {
    let o = ip.octets();
    ip.is_loopback() || ip.is_private() || (o[0] == 100 && (64..128).contains(&o[1])) || o[0] == 0
}
fn v6_unmapped(ip: &Ipv6Addr) -> Option<Ipv4Addr> { ip.to_ipv4_mapped() }

/// Why an address may not be contacted, or None when it may.
pub fn blocked_reason(ip: &IpAddr, allow_private: bool) -> Option<&'static str> {
    match ip {
        IpAddr::V4(v4) => {
            if v4_always_blocked(v4) { return Some("link-local, metadata and unspecified addresses are never allowed"); }
            if !allow_private && v4_private(v4) { return Some("private and loopback addresses need allowPrivate on the webhook"); }
            None
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6_unmapped(v6) { return blocked_reason(&IpAddr::V4(v4), allow_private); }
            let seg0 = v6.segments()[0];
            if v6.is_unspecified() || v6.is_multicast() || (seg0 & 0xffc0) == 0xfe80 { return Some("link-local, metadata and unspecified addresses are never allowed"); }
            if !allow_private && (v6.is_loopback() || (seg0 & 0xfe00) == 0xfc00) { return Some("private and loopback addresses need allowPrivate on the webhook"); }
            None
        }
    }
}

fn agent(allow_private: bool) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(TIMEOUT)
        .user_agent("PaperGrid-Webhook")
        .resolver(move |addr: &str| -> std::io::Result<Vec<SocketAddr>> {
            let all: Vec<SocketAddr> = addr.to_socket_addrs()?.collect();
            let ok: Vec<SocketAddr> = all.iter().copied().filter(|a| blocked_reason(&a.ip(), allow_private).is_none()).collect();
            if ok.is_empty() {
                let why = all.first().and_then(|a| blocked_reason(&a.ip(), allow_private)).unwrap_or("no address");
                return Err(std::io::Error::other(format!("blocked destination: {why}")));
            }
            Ok(ok)
        })
        .build()
}

/// POST one body. Returns {ok, status, error?}. Retries only server errors and transport failures.
pub fn post(hook: &Value, body: &str, content_type: &str, event: &str) -> Value {
    let url = hook["url"].as_str().unwrap_or("");
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return json!({"ok": false, "status": 0, "error": "The URL must start with http:// or https://"});
    }
    let allow_private = hook["allowPrivate"].as_bool().unwrap_or(false);
    let agent = agent(allow_private);
    let mut last = String::from("failed");
    for attempt in 0..ATTEMPTS {
        let mut req = agent.post(url).set("Content-Type", content_type).set("X-PaperGrid-Event", event);
        if let Some(secret) = hook["secret"].as_str().filter(|s| !s.is_empty()) {
            req = req.set("X-PaperGrid-Signature", &format!("sha256={}", hmac_sha256_hex(secret.as_bytes(), body.as_bytes())));
        }
        let res = req.send_string(body);
        let (status, retry) = match res {
            Ok(r) => (r.status(), false),
            Err(ureq::Error::Status(code, _)) => (code, code >= 500),
            Err(ureq::Error::Transport(t)) => {
                let msg = t.to_string();
                // A blocked destination will not improve on a retry.
                let blocked = msg.contains("blocked destination");
                last = msg;
                if blocked || attempt + 1 == ATTEMPTS { return json!({"ok": false, "status": 0, "error": last}); }
                std::thread::sleep(Duration::from_millis(300));
                continue;
            }
        };
        if retry && attempt + 1 < ATTEMPTS { last = format!("HTTP {status}"); std::thread::sleep(Duration::from_millis(300)); continue; }
        if (300..400).contains(&status) { return json!({"ok": false, "status": status, "error": format!("HTTP {status}: redirects are not followed")}); }
        return if status < 400 { json!({"ok": true, "status": status}) } else { json!({"ok": false, "status": status, "error": format!("HTTP {status}")}) };
    }
    json!({"ok": false, "status": 0, "error": last})
}

pub fn test_payload(hook: &Value, at: &str) -> (String, &'static str) {
    if hook["format"].as_str() == Some("csv") { (format!("event,at\r\ntest,{at}\r\n"), "text/csv; charset=utf-8") }
    else { (json!({"event": "test", "at": at, "message": "PaperGrid test message"}).to_string(), "application/json") }
}

// ---------- dispatching off the service loop ----------

use crate::native_parity::Parity;
use crate::storage::Storage;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};

static IN_FLIGHT: AtomicUsize = AtomicUsize::new(0);
const MAX_IN_FLIGHT: usize = 8;

/// One delivery, fully built on the service loop so the worker thread touches no library state.
pub struct Job { pub hook_id: String, pub hook: Value, pub body: String, pub ctype: String, pub event: String, pub at: String, pub count: Option<usize> }

struct Outcome { hook_id: String, at: String, result: Value }

pub struct Hooks { tx: Sender<Outcome>, rx: Receiver<Outcome>, last_scheduled: std::collections::HashMap<String, std::time::Instant> }

pub fn doc_ids(lib: &Storage) -> std::collections::HashSet<String> {
    lib.search("", 0, 100_000).ok().and_then(|v| v["documents"].as_array().cloned()).unwrap_or_default()
        .into_iter().filter_map(|d| d["document"]["id"].as_str().map(str::to_string)).collect()
}

pub fn docs_not_in(lib: &Storage, known: &std::collections::HashSet<String>) -> Vec<Value> {
    lib.search("", 0, 100_000).ok().and_then(|v| v["documents"].as_array().cloned()).unwrap_or_default()
        .into_iter().map(|d| d["document"].clone()).filter(|d| !known.contains(d["id"].as_str().unwrap_or(""))).collect()
}

pub fn has_room() -> bool { IN_FLIGHT.load(Ordering::SeqCst) < MAX_IN_FLIGHT }

pub fn is_on(hook: &Value) -> bool { hook["enabled"].as_bool().or(hook["active"].as_bool()).unwrap_or(true) }

/// Event names match Node's; the short names the first native build wrote still count.
fn subscribed(hook: &Value, event: &str) -> bool {
    let list: Vec<&str> = hook["events"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    list.iter().any(|e| *e == event || (*e == "scan" && event == "scan.finished") || (*e == "doc" && event.starts_with("doc.")))
}

fn doc_payload(doc: &Value, include_text: bool, lib: &Storage) -> Value {
    let mut d = doc.clone();
    if let Some(o) = d.as_object_mut() { o.remove("text"); }
    if include_text { d["text"] = lib.read_text(doc["id"].as_str().unwrap_or("")).ok().flatten().map(Value::from).unwrap_or(Value::Null); }
    d
}

/// The whole current library as one export body.
pub fn export_body(lib: &Storage, hook: &Value, at: &str) -> Result<(String, &'static str, usize), String> {
    let found = lib.search("", 0, 100_000).map_err(|e| e.to_string())?;
    let docs: Vec<(Value, u64)> = found["documents"].as_array().cloned().unwrap_or_default().into_iter()
        .map(|d| (d["document"].clone(), d["revision"].as_u64().unwrap_or(0))).collect();
    if hook["format"].as_str() == Some("csv") { return Ok((crate::native_query::csv(&docs, &[]), "text/csv; charset=utf-8", docs.len())); }
    let include = hook["includeText"].as_bool().unwrap_or(false);
    let list: Vec<Value> = docs.iter().map(|(d, _)| doc_payload(d, include, lib)).collect();
    Ok((json!({"event": "export", "at": at, "count": list.len(), "docs": list}).to_string(), "application/json", list.len()))
}

impl Hooks {
    pub fn new() -> Self { let (tx, rx) = channel(); Hooks { tx, rx, last_scheduled: Default::default() } }

    /// Post on a worker thread. A caller waiting on the answer passes a responder that runs there.
    pub fn spawn(&self, job: Job, responder: Option<Box<dyn FnOnce(u16, Value) + Send>>) -> bool {
        if IN_FLIGHT.fetch_add(1, Ordering::SeqCst) >= MAX_IN_FLIGHT {
            IN_FLIGHT.fetch_sub(1, Ordering::SeqCst);
            return false;
        }
        let tx = self.tx.clone();
        let spawned = std::thread::Builder::new().name("webhook".into()).spawn(move || {
            let mut result = std::panic::catch_unwind(|| post(&job.hook, &job.body, &job.ctype, &job.event))
                .unwrap_or_else(|_| json!({"ok": false, "status": 0, "error": "delivery failed"}));
            IN_FLIGHT.fetch_sub(1, Ordering::SeqCst);
            let _ = tx.send(Outcome { hook_id: job.hook_id.clone(), at: job.at.clone(), result: result.clone() });
            if let (Some(n), Some(o)) = (job.count, result.as_object_mut()) { o.insert("count".into(), json!(n)); }
            if let Some(r) = responder { r(if result["ok"].as_bool().unwrap_or(false) { 200 } else { 502 }, result); }
        });
        spawned.is_ok()
    }

    /// Record finished deliveries on their hooks. Called from the service loop each pass.
    pub fn drain(&self, parity: &mut Parity) {
        while let Ok(o) = self.rx.try_recv() {
            let ok = o.result["ok"].as_bool().unwrap_or(false);
            let status = o.result["status"].as_u64().unwrap_or(0);
            let _ = parity.webhook_update(&o.hook_id, &json!({"lastRunAt": o.at,
                "lastStatus": if ok { format!("ok {status}") } else if status > 0 { format!("failed {status}") } else { "failed ".to_string() },
                "lastError": if ok { Value::Null } else { o.result["error"].clone() }}));
        }
    }

    /// Fire an event at every enabled hook that listens for it.
    pub fn emit(&self, lib: &Storage, parity: &mut Parity, event: &str, doc: Option<&Value>, extra: Option<Value>) {
        let Ok(hooks) = parity.webhooks() else { return };
        let at = crate::native_rules::now_iso();
        for hook in hooks.into_iter().filter(|h| is_on(h) && subscribed(h, event)) {
            let include = hook["includeText"].as_bool().unwrap_or(false);
            let (body, ctype) = match (hook["format"].as_str(), doc) {
                (Some("csv"), Some(d)) => (crate::native_query::csv(&[(d.clone(), 0)], &[]), "text/csv; charset=utf-8"),
                _ => (json!({"event": event, "at": at, "doc": doc.map(|d| doc_payload(d, include, lib)), "data": extra}).to_string(), "application/json"),
            };
            let hook_id = hook["id"].as_str().unwrap_or("").to_string();
            self.spawn(Job { hook_id, hook, body, ctype: ctype.to_string(), event: event.to_string(), at: at.clone(), count: None }, None);
        }
    }

    pub fn wants(&self, parity: &Parity, event: &str) -> bool {
        parity.webhooks().map(|h| h.iter().any(|h| is_on(h) && subscribed(h, event))).unwrap_or(false)
    }

    /// Scheduled exports: a hook with everyMinutes set sends the library when that long has passed.
    pub fn tick(&mut self, lib: &Storage, parity: &mut Parity) {
        let Ok(hooks) = parity.webhooks() else { return };
        for hook in hooks.into_iter().filter(|h| is_on(h) && h["everyMinutes"].as_f64().unwrap_or(0.0) >= 0.05) {
            let id = hook["id"].as_str().unwrap_or("").to_string();
            let every = std::time::Duration::from_secs((hook["everyMinutes"].as_f64().unwrap_or(0.0) * 60.0) as u64);
            // The first sighting starts the clock, so a restart does not fire every hook at once.
            let due = match self.last_scheduled.get(&id) { Some(t) => t.elapsed() >= every, None => { self.last_scheduled.insert(id.clone(), std::time::Instant::now()); false } };
            if !due { continue; }
            self.last_scheduled.insert(id.clone(), std::time::Instant::now());
            let at = crate::native_rules::now_iso();
            if let Ok((body, ctype, n)) = export_body(lib, &hook, &at) {
                self.spawn(Job { hook_id: id, hook, body, ctype: ctype.to_string(), event: "export".into(), at, count: Some(n) }, None);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn hmac_matches_the_rfc_4231_vectors() {
        assert_eq!(hmac_sha256_hex(&[0x0b; 20], b"Hi There"), "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7");
        assert_eq!(hmac_sha256_hex(b"Jefe", b"what do ya want for nothing?"), "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
    }
    #[test]
    fn metadata_link_local_and_private_ranges_are_refused() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        assert!(blocked_reason(&ip("169.254.169.254"), true).is_some());
        assert!(blocked_reason(&ip("fe80::1"), true).is_some());
        assert!(blocked_reason(&ip("::ffff:169.254.169.254"), true).is_some());
        assert!(blocked_reason(&ip("127.0.0.1"), false).is_some());
        assert!(blocked_reason(&ip("10.1.2.3"), false).is_some());
        assert!(blocked_reason(&ip("192.168.0.9"), false).is_some());
        assert!(blocked_reason(&ip("::1"), false).is_some());
        assert!(blocked_reason(&ip("127.0.0.1"), true).is_none());
        assert!(blocked_reason(&ip("93.184.216.34"), false).is_none());
    }
}
