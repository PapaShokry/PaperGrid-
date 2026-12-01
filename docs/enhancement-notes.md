# Enhancement agent notes (folder tree, cut/copy/move)

STATUS (update every ~30 min)

## 2026-12-02 00:00 EET
Done on main:
- core/src/native_files.rs: copy_to, move_to_opts (keep-both naming), plan_transfer (dry run), transfer_action; tests.
- core/src/native_fileops.rs: POST /api/files/plan | apply | undo, POST /api/folders/create, journal (fileops-journal.json, newest 50); tests. Hook in native_service.rs (one `else if` block; doc_action and root_of are pub(crate)).
- test/native-fileops.test.js (HTTP, real service).
- UI: public/js/tree.js (cut/copy/paste, Move to / Copy to picker, confirm dialog from the dry run, undo toast, drag and drop onto tree folders, right-click menu, Ctrl+X/C/V), sidebar.js tree (remembered open state, arrow keys, Expand/Collapse, New folder, drop highlight), data.js (bulk buttons, paste chip, draggable rows), ui16.css; test/native-ui-transfer.test.js.
Rules kept: confirm before any file change, never overwrite (skip or "(2)"), undo for moves and copies, root-bound (files of another watched folder are left out).
Next: report SHAs to main, cherry-pick to rust-standalone through the release owner, then polish (copy across watched folders is refused by design).

## STATUS 00:12 EET (enhancement agent)
- On main: dbb73cb files copy, 1a82830 fileops backend, f751fdb tree/transfer UI, 7370b8e index status + needs filter.
- CI on 7370b8e (Windows): 132 pass, 2 fail. Mine: transfer test asserted clip cleared before the UI finished (fixed by waiting). Other failure is the rename UI test (parity owner).
- Next: confirm CI green on the fix, then hand the head to the release owner for rust-standalone.

## STATUS 00:46 EET (enhancement agent)
- 78fba2a CI: 133 pass, 2 fail. Mine was the transfer drag test picking the wrong same-named b.txt on Windows (test-only, fixed in this push). The rename UI test is parity's.
- Product code for tree, cut/copy/move and index status is unchanged and passing. All 16 UI suites pass locally in parallel.
- Next: confirm CI on this head, then hand the head to the release owner for rust-standalone.

## STATUS 01:15 EET (enhancement agent, final)
- Done and on main: folder tree (remembered open state, keyboard), cut/copy/paste, Move to/Copy to picker, drag-drop, confirm dialog from the dry run, undo toast, /api/files/plan|apply|undo and /api/folders/create (journal fileops-journal.json), index-status line, Needs OCR/AI filter.
- CI 4a07b47 (Windows): my tests green. Open failures belong to others: OCR ask/auto startup timeout (extraction), rename modal case-only rename (parity).
- Known limits: copy/move across different watched roots is refused by design. Undo of a move checks sha256 first.
- Handoff: successor lead owns rust-standalone preview.4. Gate before any push: cargo build --release, then node --test test/native-ui-*.test.js test/ui-*.test.js.
