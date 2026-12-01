# Parity agent status (rename by naming rules)

## STATUS (Dec 1, ~11:50pm EET)
Done (main, pending push): confirm-gated /api/naming/apply with dryRun, no-overwrite re-check at apply time, batch journal (parity_naming table), POST /api/naming/undo (+dryRun), GET /api/naming/batches, saved schemes (/api/naming/schemes, DELETE, POST .../:id/default, unknown-token warnings), tokens counter/type/original, settings.naming caseStyle/replaceSpaces/lowercaseExt applied in preview. Code: core/src/native_naming.rs, native_apps.rs (style_name, VARS), native_parity.rs (naming_* methods, settings keys). Test: test/native-naming.test.js.
Update 11:56pm: rename batches now live in the shared fileops journal (kind rename, with sha256); /api/naming/undo and /api/files/undo both work; rename modal UI (public/v12.js v12Rename) has token chips, saved rules, case/space options, dry-run conflicts, confirm, undo. Tests: native-naming, native-ui-naming.
Done earlier note: mirror batches into the shared native_fileops journal once enhancement's journal_append lands, so /api/files/undo covers renames; public/js/naming.js rule builder UI (tokens, live preview, conflicts, confirm dialog, undo button).
Note: undo checks the file still has the renamed name and folder; it does not hash. Snippet idea (extend marks over chars that normalize to nothing) is parked, out of scope.
