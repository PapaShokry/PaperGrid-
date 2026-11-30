# Rust engine transition

The target is a Rust backend with no Node process at runtime. The current 1.7.x Electron releases and optional Lite shell still use Node. They are not the finished rewrite.

## Phase 1: independent, read-only library service

Implemented in `core/src/library.rs`, compiled into `pgcore`. It reads a schema-v1 `db.json` without changing any bytes or starting a watcher. Unknown metadata and document version records remain intact. It does not read document source files or hydrate OneDrive placeholders.

Commands:

```
pgcore library-status --data-dir PATH
pgcore library-search --data-dir PATH --query TEXT
pgcore library-serve --data-dir PATH --token-file PATH --port 0
```

The service binds to IPv4 loopback only. Every request needs a bearer token from a file containing at least 32 non-whitespace bytes. There is no token in the URL or command line. Browser Origin headers and all non-GET methods are rejected. It returns no CORS headers and marks responses no-store. Routes: `/api/health`, `/api/status`, `/api/docs?q=...&offset=...&limit=...`, `/api/doc?id=...`. No settings endpoint, document-content download or filesystem routes exist in this phase. The service exposes private document metadata to holders of the token, so protect the token file and stop it when finished.

This is a startup snapshot, not a live view. The entire metadata database is parsed into memory. Search is metadata-only and linear, not the final indexed search. Limits cap returned pages at 200 documents, but full stored document records are returned, including notes and version metadata. Do not expose the service remotely.

Tests launch the Rust executable directly. Node is only the existing test harness. Synthetic fixtures cover Arabic search, stored cloud-only flags, version records, unknown fields, invalid schemas, duplicate IDs, unauthorized requests, rejected mutations and unchanged source bytes. They do not prove older-binary migration or real OneDrive placeholder handling.

## Next phases

1. Native transactional storage, explicit backup/restore and migration from actual released legacy data. Single-owner locking before any writable access.
2. Native scanner/watchers and extraction. Real Windows Arabic-path and online-only placeholder checks. Preserve versions and settings.
3. Native OCR/model scheduler, provider requests, MCP and diagnostics. One queue for all model work, including embeddings.
4. Connect the native WebView2 shell directly to Rust. No embedded Node engine. Verify the actual window visually and prove a Windows old-to-new migration and tested rollback before recommending installation.

The browser UI may remain HTML/CSS/JavaScript displayed by WebView2. This does not require Node at runtime. Rewriting the UI into native Rust widgets is a separate scope decision.

## Release gates

No cutover or update-feed changes in these phases. `latest.yml` continues to point only to the Electron installer. A phase is not reported CI-green until its Windows run passes. A Rust-only app is not reported complete until runtime parity and migration gates pass. No real user files, work paths or credentials belong in fixtures. Nothing is considered tested on a user's PC without evidence from that PC.
