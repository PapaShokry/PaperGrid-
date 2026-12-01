# Preview 4 shared plan (rust-standalone, Rust only, no Node shipped)

Rules for everyone: small commits, rebase before push, one push per milestone, no workflow edits, tests for every route, CI green on the exact head before it counts. Nothing may delete or overwrite a user file silently. `storage.rs` edits are one named touch each, in the commit message.

## Owners and files
| Area | Owner | New or owned files |
|---|---|---|
| Folder tree UI, cut/copy/move, shared journal and undo | enhancement | `core/src/native_fileops.rs`, `public/js/sidebar.js`, `public/js/tree.js` (new) |
| Indexing/embedding priority, OCR and AI optional, per-file prompts | extraction | `extract_queue.rs`, `model_queue.rs`, `model_apply.rs`, `public/js/drawer.js` (needs-prompt only), settings toggles |
| Rename by naming rules | parity | `native_apps.rs` naming routes, `public/js/naming.js` (new) |

## Shared file journal (enhancement lands this FIRST, in its first push)
`native_fileops::journal_append(dir, kind, items) -> opId` and `journal_get(dir, opId)`. File: `<data dir>/fileops-journal.json`, entries `{opId, kind: move|copy|rename, at, items:[{id, from, to, sha256}]}`, newest 50 kept. Rename uses it too, so one undo covers every real file operation.

## Routes (all need the service token; writes need `--allow-write`)
- `POST /api/files/plan` body `{op:"move"|"copy", ids:[...], destFolder}` returns a dry run: per item `{id, from, to, status:"ok"|"exists"|"missing"|"outside-root"|"same"}`. Writes nothing.
- `POST /api/files/apply` body `{op, ids, destFolder, confirm:true, onConflict:"skip"|"keepBoth"}`. Without `confirm:true` it is 400. Never overwrites: a name clash is skipped or gets a ` (2)` suffix. Destination must be inside a watched root. Same volume uses rename. Cross volume copies, verifies size and sha256, then deletes the source. Returns `{opId, done:[...], skipped:[...]}`.
- `POST /api/files/undo` body `{opId}`: moves or deletes back only if the file is still at `to` with the recorded hash; otherwise reports it skipped.
- `POST /api/folders/create` body `{rootId, path}` (inside the root only).
- `GET /api/folders` stays; adds `count` per folder.
- Rename (parity): keep `POST /api/naming/preview` (writes nothing) and `POST /api/naming/apply` (needs `confirm:true`, never overwrites, uses the journal). Template saved in `settings.naming`: `{template:"{date:YYYY-MM-DD}_{title}_{counter:3}", caseStyle, replaceSpaces, lowercaseExt}`. Tokens: date, title, type, folder, counter, original, ext. Preview shows old name, new name, conflicts. Undo is `/api/files/undo`.
- Indexing (extraction): `GET /api/indexing/status` returns `{text:{done,pending}, embedding:{done,pending}, ocr:{done,pending,mode}, ai:{done,pending,mode}}`. Settings `indexing.ocr` and `indexing.ai` are `"off"|"ask"|"auto"`, default `"ask"`. Queue order: text index, then embeddings, then OCR and AI jobs. OCR and AI never run on their own unless the mode is `auto`.
- Per-file prompt: documents get `needs:{ocr:bool, ai:bool}` (ocr for scanned PDFs and images with no text, ai for summary and metadata). The drawer shows "This file needs OCR to read its text. Run OCR?" and "AI is needed to summarize this file. Run AI?"; the button calls the existing `/api/batch/ocr` or `/api/batch/summary`. With models off, the app stays fully usable.

## Move and DB consistency
Moves and renames update the library through `Storage::relocate` (revision-checked). The text index must follow the new path. If `relocate` needs a change, tell the lead and make one named touch.

## Order of work
1. Enhancement: journal + plan/apply/undo + tests. 2. Everyone else builds against the routes above. 3. Each agent pushes to main, then rust-standalone. 4. Lead dispatches Windows CI on the exact final head.
