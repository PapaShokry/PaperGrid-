# Extraction agent notes (preview 4)

## STATUS (update every ~30 min)
- 11:50 PM EET. Done (local, pushing to main): `core/src/native_index.rs` (needs and status), routes `GET /api/indexing/status`, `GET /api/indexing/needs?kind=ocr|ai`, `GET /api/docs/:id/needs`; settings `indexing.ocr` / `indexing.ai` = off|ask|auto (default ask, validated in native_parity.rs); queue order embedding > OCR > AI; auto queue in `Models::auto_queue` (embeddings when the embed model is on; OCR/AI only in auto mode; one batch per kind per 5 min). Tests: `test/native-indexing.test.js`, unit tests in native_index.rs.
- 11:55 PM: drawer prompt (public/js/drawer.js loadNeeds) and Settings > Library indexing selects (settings.js) done, UI test test/native-ui-needs.test.js. In progress: "needs OCR/AI" library filter.
- 12:05 AM: hardening. Found and fixed: images never got a content hash, so OCR on a PNG or JPEG failed with "document has no content hash". native_extract now records hash + needsOcr for png/jpg/jpeg/webp (no text). Status and needs read only document rows (no extracted-text load). Auto queue skips the heavy scan when nothing is pending. test/native-ocr-auto.test.js covers ask vs auto with an Arabic mock provider.
- Next: UI tests (Chrome) for the prompt, push to rust-standalone through the release owner.

## Design
Text indexing (extract_queue.rs) never needs a model. OCR and AI jobs run only on request (mode ask) or when switched to auto. A file that needs one shows a prompt; with the provider off the prompt says how to enable it and nothing else breaks.

## STATUS 1:15 AM EET (final from this agent)
- Done on main: indexing status/needs routes, indexing.ocr/ai modes, queue order, auto queue with rate limit, drawer prompts, Settings selects, image hashing fix for OCR. Last SHA of mine: 69f6ddc. Windows run 46755374909 on it: all extraction/indexing/OCR tests passed; the only failure was the parity agent's native-ui-rename test.
- Tests of mine: test/native-indexing, native-ui-needs, native-ocr-auto, native-extract*, plus unit tests in native_index.rs.
- Open: no real Ollama/cloud/Arabic-OCR run (mock servers only); scanned-PDF OCR over HTTP not covered by a node test; auto-mode rate limit not asserted by a test; images now store a content version like PDFs.
- Next for a successor: add a node test for scanned PDF -> needs OCR over HTTP; assert the 5-minute auto batch limit with a failing mock.
