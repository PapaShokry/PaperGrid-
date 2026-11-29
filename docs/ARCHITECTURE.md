# PaperGrid architecture

PaperGrid is a local document manager: a Node.js server (`src/`) with a plain-JS web UI (`public/`), wrapped by Electron (`electron/`).

## Server layout (`src/`)

| Area | Files |
|---|---|
| Entry and wiring | `main.js` (start, CLI flags), `server.js` (route table, access rules, request handling) |
| HTTP plumbing | `http-utils.js` (JSON, errors, body parsing), `events.js` (live event stream), `static-files.js` (UI files) |
| App state views | `app-state.js` (settings view, bootstrap payload, ask log, doc patch) |
| Route modules | `routes-*.js`, one per feature area; `routes12.js` and `routes-shared.js` wire the v1.2 feature routes |
| Domain logic | `store.js` (data), `indexer.js`, `extract.js`, `ocr.js`, `embed.js`, `ai.js`, `rules.js`, `naming.js`, `backup.js`, `reminders.js`, `automation.js` |

## UI layout (`public/`)

Plain scripts that share one global scope, loaded in order by `index.html`:

| File | Purpose |
|---|---|
| `js/core.js` | state, DOM helpers, `api()`, formatting, toasts |
| `js/boot.js`, `js/start.js` | loading bootstrap data, app start |
| `js/sidebar.js`, `js/chrome.js` | sidebar and top bar bindings |
| `js/data.js` | document table, filters, sorting, cell editing |
| `js/drawer.js` | document detail drawer |
| `js/modals.js`, `js/settings.js` | dialogs; the settings dialog has one function per section |
| `js/bulk.js` | bulk selection and actions |
| `v12.js`, `v15.js`, `v16.js` | feature panels added in 1.2, 1.5 and the 1.6 theme picker |

New UI files go in `public/js/` and need a `<script>` tag in `index.html`; the build bundles everything under `public/` automatically.

## Tests

`npm test` runs API tests plus a UI smoke test that drives headless Chrome (skipped when Chrome is not installed). `npm run selftest` runs the end-to-end self test.

## Rules for new code

1. One route module per feature area. It exports `register(ctx)` and only calls `route(method, pattern, handler)`.
2. Handlers stay short: parse input, call a domain function, send JSON. Put logic in a domain module, not in the handler.
3. Functions do one thing and stay small. Split before they pass about 40 lines.
4. Every new endpoint gets a test in `test/` and shows up in `docs/API.md` (regenerate the table).
5. Behaviour changes need a test first. Refactors must keep `npm test` and `npm run selftest` green.

## Request flow

`server.js` builds the route table (`registerRoutes`), then `handleRequest` checks local-only access, adds CORS for `/api/v1`, runs the first matching route, and falls back to static files.

See `docs/API.md` for every endpoint.
