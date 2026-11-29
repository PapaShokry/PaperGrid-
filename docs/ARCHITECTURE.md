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

## Rules for new code

1. One route module per feature area. It exports `register(ctx)` and only calls `route(method, pattern, handler)`.
2. Handlers stay short: parse input, call a domain function, send JSON. Put logic in a domain module, not in the handler.
3. Functions do one thing and stay small. Split before they pass about 40 lines.
4. Every new endpoint gets a test in `test/` and shows up in `docs/API.md` (regenerate the table).
5. Behaviour changes need a test first. Refactors must keep `npm test` and `npm run selftest` green.

## Request flow

`server.js` builds the route table (`registerRoutes`), then `handleRequest` checks local-only access, adds CORS for `/api/v1`, runs the first matching route, and falls back to static files.

See `docs/API.md` for every endpoint.
