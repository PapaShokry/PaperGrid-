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

## Phase 2A: isolated native SQLite snapshot storage

`native-import --source OLD_DIR --output NEW_DIR` imports schema-v1 metadata into a new SQLite directory. The source must be offline; any `server.json` or `lite.lock` marker causes refusal. This is not cross-engine locking: the old app must stay closed. A byte recheck rejects a source change observed during import. The destination must not exist, so the working library is never overwritten.

`native-status --data-dir DIR` verifies the SQLite integrity and imported document records against the original metadata snapshot. `native-backup --data-dir DIR --backup NEW_DIR` uses SQLite's backup API and checks integrity plus a SHA-256 manifest. `native-restore --backup DIR --output NEW_DIR` accepts a valid manifest and only restores into a new directory. `native-export-snapshot --data-dir DIR --output NEW_FILE` exports the exact original `db.json` bytes for inspection, never overwriting a file.

An OS-level exclusive lock guards each native-store command and releases on exit or crash. There is not yet an editing API. Metadata is held both as its original snapshot and per-document SQLite records, so this initial format is deliberately redundant for verification and is not the final memory/storage performance claim. This phase imports metadata only: text caches, version file bytes, document files, and other library folders are NOT copied. Therefore it is not a complete library migration, a full-library backup, or a replacement for the previous app. Native backups in this phase cover only this isolated metadata store. Real old-version executable fixtures and a complete file-store migration remain required for the cutover gate.

Tests verify the native lock, metadata import, retained unknown fields/settings/version records, exact snapshot export, damaged-original restoration into a fresh directory, corrupted-backup refusal and no overwrites. Node runs the CI harness but the native commands execute only Rust/SQLite.

## Phase 2B: Rust library-directory snapshots

`snapshot-create --source OLD_DIR --output NEW_DIR` copies the offline library's data files, including text caches and stored version bytes, into a verified snapshot outside the source tree. It never follows document paths in the database. External original documents are NOT backed up. Runtime directories (`lite`, `lite-webview`), backups, engine markers and restore trash are excluded. Symbolic links, Windows reparse points and online-only/recall flags in the data directory are rejected rather than hydrated. A cloud-only document record in `db.json` is preserved as metadata without opening that source document.

`snapshot-verify --backup DIR` compares the complete stored file inventory and SHA-256 hashes. `snapshot-restore --backup DIR --output NEW_DIR` restores only into a new directory and rechecks every file. Existing data is never replaced. Manifest path traversal, duplicate/case-colliding paths, damaged files and unexpected extra files are rejected. Snapshots contain private library data and secrets already present in settings; keep them private. This is a local integrity manifest, not a cryptographic signature against an attacker who can rewrite both data and manifest.

This is an offline utility, not a coordinated migration or an automatic recovery flow. Source marker checks and before/after hashes detect common conflicts but do not lock out an older engine. Keep it closed throughout. Link-swap races against hostile concurrent local writers are not a supported threat boundary. Tests use synthetic generated libraries, not an older released executable; real Windows placeholder behavior and cutover remain unproven. Empty directory structure is not recorded. Failed operations can leave an incomplete new destination without a valid manifest; it must not be treated as a backup.

## Phase 3A: native metadata edit commands

`native-get --data-dir DIR --id ID` returns a document and its revision. `native-edit --data-dir DIR --id ID --revision N --patch-file FILE` applies a typed metadata patch in one SQLite transaction with a before/after history record. Stale revisions fail rather than replacing newer work. Editable fields: notes, summary, correspondent, document type/date, expiry date, amount, tags and custom fields. Custom fields merge rather than discard unknown keys. File identities, paths and content-version records cannot be edited through this command. `native-history --data-dir DIR --id ID` returns the newest 100 metadata edits.

The original imported snapshot and document rows remain immutable; edits are a separate native overlay. SQLite backups preserve the overlay and its history. The old `native-export-snapshot` command intentionally still exports the original source bytes, NOT the edited current state. No current-state export or downgrade bridge exists yet. There is no editing UI/API connection, file mutation or native watcher in this phase. Settings editing and registry-reference validation are not implemented. Full parity remains required before cutover.

## Phase 3B: native inventory and OS watcher

`native-scan --data-dir DIR --root DIR [--root DIR ...]` enumerates metadata into a separate SQLite inventory table. It deduplicates overlapping roots and records missing files without deleting legacy document records. Any enumeration failure aborts before the transaction, so an inaccessible root does not mark everything missing. Each successful scan describes the entire supplied root set; callers must supply all roots, not treat it as a partial-root scan. `native-inventory --data-dir DIR` returns up to 1,000 inventory entries and a total count.

This scanner opens no source files. Windows offline/recall flags are recorded as `cloudOnly`, and directory reparse points are skipped. It does not hash, extract text, create document identities or content versions, or merge inventory changes into imported metadata. Actual OneDrive placeholders still need a real-device test. File size/time metadata is not a content-change guarantee.

`native-watch --data-dir DIR --root DIR [...]` holds the native ownership lock and uses OS filesystem notifications with bounded debounce, running inventory scans sequentially. It subscribes before its initial scan. Notifications arriving during scans remain queued. Read-access notifications are ignored to avoid self-triggered loops. Errors leave the last committed inventory intact. There is no automatic overflow recovery, periodic reconciliation, root reattachment or graceful service-control API yet. The legacy app does not share this native lock, so do not run the two on the same library. No UI is connected to these commands.

## Phase 3C: bounded native plain-text extraction

`native-extract --data-dir DIR --path FILE` accepts only a file already present in the current inventory. It rejects stale metadata, online-only/reparse entries, unsupported formats, invalid encodings, NUL-containing binary text and files larger than 25 MiB. UTF-8/BOM and UTF-16LE/BE with BOM are supported. It hashes the source and stores extracted text in SQLite, leaving the source untouched. Plain formats: txt, md, csv, tsv, json, xml, html, htm and log. HTML/XML remain raw text, not markup-stripped.

This phase does not support PDF, Office files, OCR, cloud model calls or document-version integration. It reads up to 25 MiB into memory, not a constant-memory extractor. It is a local offline command, not an automatic watcher pipeline. Metadata rechecks are not a defense against hostile concurrent local file replacement. Real cloud placeholder behavior remains untested.

## Phase 4A: authenticated native SQLite HTTP service

`native-serve --data-dir DIR --token-file FILE [--port N] [--allow-write]` serves the isolated SQLite library with no Node process. Loopback only, mandatory bearer token, no browser-Origin requests, no CORS, no-store responses. Holds the native ownership lock. GET routes: `/api/health`, `/api/status`, `/api/docs?q=...&offset=...&limit=...`, `/api/doc?id=...`, `/api/history?id=...`. Search streams document rows with their latest edit overlays and caps result pages at 200. It searches metadata, not extracted full text.

Default is read-only. With explicit `--allow-write`, `PATCH /api/doc` accepts `{id, revision, patch}` using the existing typed metadata editor and transaction/history logic. Patch bodies need a Content-Length no larger than 1 MiB. No file mutation, settings/scan endpoint, shell execution, external network access, document-download route or UI assets are exposed. Errors returned to clients omit internal details.

This service is not the final app protocol or UI integration. It processes requests sequentially and does not yet have rate limits, client timeouts, full request audit logs or graceful shutdown. Keep it on loopback and protect the token. A slow local client can block it. Status reports the imported snapshot counts rather than a merged inventory/document lifecycle. A native window/engine combination and full feature parity remain future work.

## Phase 4B: native SQLite stdio MCP

`native-mcp --data-dir DIR` exposes read-only `search_documents`, `get_document` and `get_status` over newline-delimited JSON-RPC on standard input/output. It starts no Node process or network listener. Metadata search sees native edit overlays, but not extracted full text. Requests are capped at 1 MiB; notifications produce no reply and stdout contains protocol messages only. Supported initialization versions are 2024-11-05, 2025-03-26 and 2025-06-18. No write tools, document-content download or remote MCP transport in this phase.

The process holds the native library ownership lock, so it cannot coexist with the native HTTP service or watcher yet. A unified long-running engine is still needed. No app settings connection or external client interoperability test has been performed; CI sends protocol messages directly. Do not describe the app's MCP implementation as fully replaced by this development command.

## Phase 4C: one native HTTP/watcher owner

`native-serve` now accepts repeated `--root DIR`. It starts OS watchers before the first inventory, then services HTTP and inventory changes in the same owner loop. A 60-second reconciliation helps recover dropped events; scan errors preserve the last committed inventory. `/api/inventory` and `/api/watch` show inventory and watch state. Read-only JSON-RPC requests can also reach the native MCP handler through authenticated `POST /mcp` on the same loopback listener, avoiding a second database owner. This endpoint is a development JSON transport, not verified full MCP Streamable HTTP interoperability. The separate stdio command still requires exclusive ownership.

No native UI, PDF/OCR/model processing or merged document lifecycle exists yet. The server is still sequential, with no request-body timeout or rate limit; slow clients can delay watcher work. Reconciliation is best-effort, not an event delivery guarantee. A root that is removed and recreated has not been tested for OS watcher reattachment, though reconciliation can refresh its inventory. Do not expose the listener remotely or call this a finished app.

## Phase 4D: native extracted-text search

Native plain-text extraction now updates a SQLite FTS5 index in the same transaction as its cached result. `native-text-search --data-dir DIR --query TEXT`, or authenticated GET `/api/text-search?q=...`, searches that index with Arabic normalization and bounded results. Terms are quoted as literals, not interpreted as caller-supplied FTS operators. Snippets contain normalized text and may differ from original spelling/diacritics.

Inventory scans remove extracted/indexed text when a source becomes missing or its recorded size/time changes. Native SQLite backups preserve the search index. This is not automatic extraction or a complete document search pipeline. Until a scan detects a change, previously indexed text can remain stale, and same-size/time content replacement cannot be detected by inventory alone. PDF/Office/OCR content is not indexed by this phase. Original metadata search and extracted-file search remain separate results with no document-ID lifecycle merge.

## Native service logging and invalid-auth throttling

The native HTTP owner writes fixed-label operational events to `native-logs/operations.jsonl`, rotating at 1 MiB with three older files. Entries contain timestamp, event label and HTTP status only. No token, query text, body, document name/path or provider response is logged. Metadata before/after history is still inside SQLite, separately from this operational log. Log failures stop the development service rather than silently losing audit evidence. An invalid-token burst is limited after ten requests per minute; valid tokens still work. This is a global localhost rejection counter, not per-client rate limiting. Request-body timeout and slow-client isolation remain unresolved. Logging is not yet universal across the native CLI commands and does not satisfy a claim that every engine action is audited.

## Native lifecycle integration (development)

Current documents now live in `live_documents`, preserving imported IDs by normalized path and giving newly inventoried paths deterministic IDs. Scans merge file metadata without replacing user edits or deleting missing records. Native extraction stores distinct content bytes in SQLite `content_versions`, deduplicates unchanged hashes and appends nativeStored version entries. `native-export-version --data-dir DIR --id ID --version N --output NEW_FILE` verifies stored bytes and exports only into a new file. It never replaces an original document. Imported version file contents still require separate library-directory restoration; this command only exports native-stored versions. Rename/move identity tracking and version retention limits are not implemented.

Current document read/search/edit uses the live table, while the imported snapshot stays unchanged for exact export. Operational logging is now best-effort and runs after the response, rather than stopping the service on a log error. Native HTTP validates Host against localhost/127.0.0.1 and its bound port. Background scan workers and request-body timeouts remain pending.

## Phase 4E: native parity surface for settings, schema, rules and file actions

The native service now answers the settings, schema, rules and document-action routes the Node server answers, so the existing UI works against either engine. This section describes exactly what it serves and what it does not.

Settings: `GET /api/settings` returns the stored settings, a revision and a `secretsSet` map. Secret values (`ocrApiKey`, `ai.apiKey`, `vlm.apiKey`, `embed.apiKey`, `drive.clientSecret`) always come back empty, and `drive.refreshToken` is never returned; the view carries `drive.secretSet` and `drive.connected` instead, plus API tokens reduced to id, name, prefix, scope and timestamps. `PATCH /api/settings` accepts only the editable top-level keys and known group keys, requires the current `revision` when one is supplied, refuses a stale one with 409, and strips secrets before storing. Unknown keys are refused rather than stored.

Schema: `GET/POST/PATCH/DELETE /api/fields`, `/api/views`, `/api/registries/<tags|correspondents|docTypes>` serve the custom fields, saved views and registry entries. Built-in fields cannot be deleted or retyped. Deleting a custom field also clears the values stored under that field's name and id on every live document, through the storage layer, and reports how many records it changed.

Rules: `GET/POST/PATCH/DELETE /api/rules` manage rules; `POST /api/rules/test` counts matches; `POST /api/rules/plan` returns the merged patches a rule set would write, without writing. `POST /api/rules/apply` plans and then writes each item through the revision-checked edit path, adding `applied` and `conflicts` counts to the response; `dryRun: true` writes nothing. A plan carries the full merged `tags` list rather than an `addTags` instruction, because the storage edit path stores field values and rejects instructions it does not know. Renaming a registry entry returns the affected documents and writes the rename through the same path, matching tags case-insensitively.

File actions: `POST /api/docs/<id>/rename|move|trash|restore|reveal` act on the file first and then update the record with a revision check. Rename and move never overwrite an existing file and stay inside the watched root. Trash stores the file under the library's `trash/` folder keyed by document id; restore refuses to write outside the original watched root. If the record update fails after the file moved, the file is put back and the response says so, so the library and the disk do not disagree. `reveal` opens the containing folder with the file selected on Windows and macOS.

Query and export: `GET /api/docs` pages the document query (with `docs` and `documents` keys), `GET /api/folders` lists folder paths, `GET /api/stats` reports counts, and `GET /api/export.csv` writes CSV with a byte order mark and formula-injection escaping.

Not yet served natively: the AI, OCR, reminder, webhook, chart, backup, duplicate and version routes, plus the file watcher's own `/api/watch` control beyond the current status route. Those still belong to the Node engine. Filter matching also diverges deliberately in one place: the native engine implements `startswith` and returns no match for an unknown operator, where the Node engine has no `startswith` and treats an unknown operator as a match.

## Operations routes (native_ops.rs)

Mounted in `native_service.rs`: `/api/backup/{download,local,local/list,restore,restore-local}`, `/api/agent/{status,config,token,log}`, `/api/debug/{log,diagnostics,client-error}`, and `/api/pick-folder` (answered by the native window, which opens the Windows folder dialog; the bare service returns `{path:null,unsupported:true}`).

Backups are the Node `papergrid-backup` v2 gzip JSON: settings (secrets never included), schema, registries, rules and document metadata. Restore merges: settings key by key (never host, port, Drive, API tokens or secrets), missing fields/views/rules/labels, and document metadata only where the current value is empty, through revision-checked edits. Original files, stored version bytes and transcripts are not in a backup.

Not available yet, by design and reported honestly: scheduled automatic Drive backups (manual backup, list and restore work); agent-token MCP at `/api/agent/mcp` (agents use the stdio program shown in Agent access). The UI-only guard on agent routes is not enforced because the window proxy always sends the service token.

The debug log is `logs/papergrid.log` in the library folder: JSON lines, rotated at 5 MB with 3 older files, secret-looking keys hidden, mutating requests audited by masked path only.


### Google Drive backup (native)

`core/src/native_drive.rs`. Same routes and shapes as the Node engine. Sign-in is the installed-app flow with PKCE and a loopback redirect to the service. `GET /api/drive/callback` is the only route that works without the service token: Google's redirect is a browser navigation, so its credential is a one-time 32-hex `state` from `POST /api/drive/auth-url` (10 minute life, single use, 8 pending at most, 10 bad tries a minute then 429). The Host check and the no-Origin rule still apply. The refresh token is stored in `drive-auth.json` in the library folder, protected with Windows DPAPI (other systems: plain text with 0600, test use only). It is never in settings responses, backup bundles or logs; `connected` is derived from the file. Google endpoints can be redirected with `PAPERGRID_GOOGLE_AUTH/TOKEN/API/UPLOAD`, as in the Node engine. Tests run against a mock Google server; the real Google consent flow is not CI-proven. Scope is `drive.file`.

## Remote MCP (opt-in)

`native_remote.rs` runs a separate listener only when agent access is on, an agent token exists and "remote" is switched on in the saved agent settings. It binds to 127.0.0.1 unless the user chose "all", checks the agent token (a separate secret from the service token, compared by SHA-256 hash and re-read on every request, so rotating or revoking it takes effect at once), refuses browser origins and foreign Host names on a loopback bind, accepts only POST to `/mcp` or `/api/agent/mcp` with a Content-Length up to 1 MiB, and rate-limits repeated bad tokens. It never opens the database: each message goes to the service's owner loop and is answered by the same read-only handler as the stdio program (`search_documents`, `get_document`, `get_status`). Calls are written to `agent-audit.jsonl` as method, tool name and status only. The listener follows the saved settings within about two seconds. It is plain HTTP, so use a VPN or an SSH tunnel.

## Folders carried over from 1.7.x

Import copies the old library's watched folders with their ids and labels. The service watches the saved list even when no `--root` is given. A saved folder that is not reachable at start (an unplugged drive, a moved OneDrive folder) no longer stops the service: its record and documents stay, scans skip it, and nothing in it is marked missing. Before this fix such a folder made the service exit at start. The periodic reconcile and the file-change rescan also ran only when `--root` was on the command line; they now run for the saved list.
