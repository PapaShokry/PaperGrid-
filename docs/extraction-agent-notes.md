# Extraction agent notes (preview 4)

## STATUS (update every ~30 min)
- 11:50 PM EET. Done (local, pushing to main): `core/src/native_index.rs` (needs and status), routes `GET /api/indexing/status`, `GET /api/indexing/needs?kind=ocr|ai`, `GET /api/docs/:id/needs`; settings `indexing.ocr` / `indexing.ai` = off|ask|auto (default ask, validated in native_parity.rs); queue order embedding > OCR > AI; auto queue in `Models::auto_queue` (embeddings when the embed model is on; OCR/AI only in auto mode; one batch per kind per 5 min). Tests: `test/native-indexing.test.js`, unit tests in native_index.rs.
- 11:55 PM: drawer prompt (public/js/drawer.js loadNeeds) and Settings > Library indexing selects (settings.js) done, UI test test/native-ui-needs.test.js. In progress: "needs OCR/AI" library filter.
- Next: UI tests (Chrome) for the prompt, push to rust-standalone through the release owner.

## Design
Text indexing (extract_queue.rs) never needs a model. OCR and AI jobs run only on request (mode ask) or when switched to auto. A file that needs one shows a prompt; with the provider off the prompt says how to enable it and nothing else breaks.
