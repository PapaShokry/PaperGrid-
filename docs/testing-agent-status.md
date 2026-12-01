# Testing agent status

Last updated: 2026-12-02, main ea317ac.

## How to run the local gate
- `cd core && cargo build --release && cargo test --release` (about 60-80s build, 104 unit tests).
- Node needs a built `core/target/release/pgcore` and `npm install --ignore-scripts`.
- Run node tests in two groups, a full run is over two minutes:
  - `node --test --test-force-exit test/native*.test.js test/rust*.test.js test/old*.test.js test/model-queue*.test.js`
  - all other `test/*.test.js`
- UI tests (`test/native-ui-*.test.js`) drive headless Chrome against `pgcore native-serve` through `test/helpers/{chrome,ui-host,ui-case}.js`. The native window is Windows-only, so this harness is the UI check on Linux.

## Windows CI rules learned
- Temp paths are 8.3 short names and there is no /tmp: screenshots go to `os.tmpdir()`.
- Stop a child with `test/helpers/stop.js` (waits for `close` plus a short grace) before removing its temp dir, or cleanup hits EBUSY.
- UI tests poll for saves and use generous waits; Windows runs are 2-5x slower when several runs queue.
- Service startup waits need 45s on Windows (`native-remote`, `native-ocr-auto` timed out at 15s).
- Case-insensitive FS: case-only renames and same-named files in different folders behave differently from Linux.

## Open observations (cosmetic, reported)
- Malformed JSON on PATCH returns 200, not 400.
- GET /api/docs/<id>/bogus returns 405, not 404.
- Arabic snippet is right-aligned while the file name is left-aligned.
- Correspondent and doc-type names over 120 chars return 400.

## Known flakes seen on Windows
- native-ocr-auto "startup timed out" (15s wait) on 4a07b47.
- native-ui-snippet clear-search wait (10s) under load; a longer wait is committed by the enhancement agent.
