//! Stdio MCP server (newline-delimited JSON-RPC). It starts instantly and reads the index on demand, read-only.
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::path::Path;

use crate::index;

fn tools() -> Value {
    json!([
        { "name": "search_documents", "description": "Search indexed documents by name, folder and text. Arabic and English, tolerant of diacritics and alef/ya/ta-marbuta variants.",
          "inputSchema": { "type": "object", "properties": { "query": { "type": "string" }, "limit": { "type": "number" } }, "required": ["query"] } },
        { "name": "list_documents", "description": "List indexed documents, optionally filtered by a name or folder substring.",
          "inputSchema": { "type": "object", "properties": { "contains": { "type": "string" }, "limit": { "type": "number" } } } },
        { "name": "find_duplicates", "description": "Groups of files with identical content and the space they waste.",
          "inputSchema": { "type": "object", "properties": { "limit": { "type": "number" } } } },
        { "name": "get_status", "description": "Number of indexed and missing documents and total size.", "inputSchema": { "type": "object", "properties": {} } }
    ])
}

fn call(index_path: &Path, name: &str, a: &Value) -> Result<Value, String> {
    let n = |k: &str, d: u64| a[k].as_u64().unwrap_or(d).clamp(1, 200) as usize;
    match name {
        "search_documents" => Ok(Value::Array(index::search(index_path, a["query"].as_str().unwrap_or(""), n("limit", 20)))),
        "list_documents" => Ok(Value::Array(index::list(index_path, a["contains"].as_str().unwrap_or(""), n("limit", 50)))),
        "find_duplicates" => Ok(index::duplicates(index_path, n("limit", 20))),
        "get_status" => Ok(index::status(index_path)),
        other => Err(format!("Unknown tool {}", other)),
    }
}

fn handle(index_path: &Path, msg: &Value) -> Option<Value> {
    let id = msg.get("id")?.clone(); // notifications have no id and get no reply
    let method = msg["method"].as_str().unwrap_or("");
    let ok = |r: Value| Some(json!({ "jsonrpc": "2.0", "id": id, "result": r }));
    let err = |c: i64, m: &str| Some(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": c, "message": m } }));
    match method {
        "initialize" => ok(json!({
            "protocolVersion": msg["params"]["protocolVersion"].as_str().unwrap_or("2025-03-26"),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "papergrid-core", "version": env!("CARGO_PKG_VERSION") }
        })),
        "ping" => ok(json!({})),
        "tools/list" => ok(json!({ "tools": tools() })),
        "tools/call" => {
            let name = msg["params"]["name"].as_str().unwrap_or("");
            match call(index_path, name, &msg["params"]["arguments"]) {
                Ok(v) => ok(json!({ "content": [{ "type": "text", "text": serde_json::to_string_pretty(&v).unwrap_or_default() }] })),
                Err(e) if e.starts_with("Unknown tool") => err(-32602, &e),
                Err(e) => ok(json!({ "isError": true, "content": [{ "type": "text", "text": e }] })),
            }
        }
        _ => err(-32601, "Method not found"),
    }
}

pub fn serve(index_path: &Path) {
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    for line in stdin.lock().lines().map_while(Result::ok) {
        if line.trim().is_empty() { continue; }
        let msg: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(_) => { let _ = writeln!(out, "{}", json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "Parse error" } })); let _ = out.flush(); continue; }
        };
        if let Some(reply) = handle(index_path, &msg) { let _ = writeln!(out, "{}", reply); let _ = out.flush(); }
    }
}
