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
