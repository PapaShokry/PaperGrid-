# HTTP API reference

Generated from the route modules in `src/`. Local UI routes are only reachable from this machine; `/api/v1/*` needs an API token.

## agent.js


| Method | Path |
|---|---|
| GET | `/api/agent/status` |
| POST | `/api/agent/config` |
| POST | `/api/agent/token` |
| DELETE | `/api/agent/token` |
| GET | `/api/agent/log` |
| POST | `/api/agent/mcp` |

## library.js


| Method | Path |
|---|---|
| GET | `/api/library/health` |
| POST | `/api/library/check` |
| POST | `/api/library/purge-missing` |
| POST | `/api/library/backup-data` |
| POST | `/api/library/reset` |

## routes-backup.js
Backup routes: local backups, restore and Google Drive. Also runs the scheduled backup check.

| Method | Path |
|---|---|
| GET | `/api/backup/download` |
| POST | `/api/backup/local` |
| POST | `/api/backup/drive` |
| GET | `/api/backup/drive/list` |
| POST | `/api/drive/auth-url` |
| GET | `/api/drive/callback` |
| POST | `/api/backup/restore` |
| POST | `/api/backup/restore-drive` |
| POST | `/api/backup/restore-local` |
| GET | `/api/backup/local/list` |

## routes-charts.js
Chart routes: saved charts and their data.

| Method | Path |
|---|---|
| GET | `/api/charts` |
| POST | `/api/charts` |
| PATCH | `/api/charts/:id` |
| DELETE | `/api/charts/:id` |
| POST | `/api/charts/data` |
| POST | `/api/charts/ai` |

## routes-docs.js
Document routes: query/list, ask, per-document actions (patch, bulk, OCR, summarize, enrich, rename, move, trash, restore, reveal, text, raw).

| Method | Path |
|---|---|
| GET | `/api/docs` |
| POST | `/api/ask` |
| GET | `/api/embed/stats` |
| GET | `/api/docs/:id` |
| PATCH | `/api/docs/:id` |
| POST | `/api/docs/bulk` |
| POST | `/api/docs/:id/ocr` |
| POST | `/api/docs/:id/summarize` |
| POST | `/api/docs/:id/enrich` |
| POST | `/api/docs/:id/rename` |
| POST | `/api/docs/:id/move` |
| POST | `/api/docs/:id/trash` |
| POST | `/api/docs/:id/restore` |
| POST | `/api/docs/:id/reveal` |
| GET | `/api/docs/:id/text` |
| GET | `/api/docs/:id/raw` |

## routes-export.js
CSV export route used by the UI.

| Method | Path |
|---|---|
| GET | `/api/export\.csv` |

## routes-naming.js
Naming schema routes: preview and apply file naming templates.

| Method | Path |
|---|---|
| POST | `/api/naming/preview` |
| POST | `/api/naming/apply` |

## routes-reminders.js
Reminder routes: due dates and expiry reminders.

| Method | Path |
|---|---|
| GET | `/api/reminders` |
| POST | `/api/docs/:id/reminders` |
| PATCH | `/api/docs/:id/reminders/:id` |
| DELETE | `/api/docs/:id/reminders/:id` |
| POST | `/api/reminders/ack` |

## routes-rules.js
Rules and auto-arrange routes: suggest, apply and manage filing rules.

| Method | Path |
|---|---|
| GET | `/api/rules` |
| POST | `/api/rules` |
| PATCH | `/api/rules/:id` |
| DELETE | `/api/rules/:id` |
| POST | `/api/rules/test` |
| POST | `/api/rules/apply` |
| GET | `/api/rules/suggest` |
| GET | `/api/docs/:id/suggest` |
| POST | `/api/docs/:id/suggest/(accept|dismiss)` |

## routes-schema.js
Schema routes: tags/correspondents/doc-types registries, custom fields and saved views.

| Method | Path |
|---|---|
| GET | `/api/registries` |
| POST | `/api/registries/(tags|correspondents|docTypes)` |
| PATCH | `/api/registries/(tags|correspondents|docTypes)/:id` |
| DELETE | `/api/registries/(tags|correspondents|docTypes)/:id` |
| POST | `/api/fields` |
| PATCH | `/api/fields/:id` |
| DELETE | `/api/fields/:id` |
| POST | `/api/views` |
| PATCH | `/api/views/:id` |
| DELETE | `/api/views/:id` |

## routes-settings.js
Settings routes: update settings and test the AI, vision and embedding connections.

| Method | Path |
|---|---|
| PATCH | `/api/settings` |
| POST | `/api/settings/test-ai` |
| POST | `/api/settings/test-vlm` |
| POST | `/api/settings/test-embed` |

## routes-sources.js
Source routes: scanning, batch jobs, watched folders (roots) and the native folder picker.

| Method | Path |
|---|---|
| POST | `/api/scan` |
| POST | `/api/batch/(ocr|summary|enrich|embed)` |
| GET | `/api/roots` |
| POST | `/api/roots` |
| DELETE | `/api/roots/:id` |
| POST | `/api/pick-folder` |

## routes-system.js
System routes: health, bootstrap, stats, engines, jobs, live event stream (SSE) and shutdown.

| Method | Path |
|---|---|
| GET | `/api/health` |
| GET | `/api/bootstrap` |
| GET | `/api/stats` |
| GET | `/api/engines` |
| GET | `/api/jobs` |
| GET | `/api/events` |
| POST | `/api/shutdown` |

## routes-versions.js
Document version history routes: list, upload, restore and diff versions.

| Method | Path |
|---|---|
| GET | `/api/docs/:id/versions` |
| GET | `/api/docs/:id/versions/(\d+)/file` |
| POST | `/api/docs/:id/versions/(\d+)/restore` |
| GET | `/api/docs/:id/history` |
| GET | `/api/activity` |

## routes-webhooks.js
API token and webhook management routes.

| Method | Path |
|---|---|
| GET | `/api/tokens` |
| POST | `/api/tokens` |
| DELETE | `/api/tokens/:id` |
| GET | `/api/webhooks` |
| POST | `/api/webhooks` |
| PATCH | `/api/webhooks/:id` |
| DELETE | `/api/webhooks/:id` |
| POST | `/api/webhooks/:id/send` |
| POST | `/api/webhooks/:id/test` |

## routes15.js


| Method | Path |
|---|---|
| GET | `/api/providers` |
| POST | `/api/providers/models` |
| GET | `/api/ollama/status` |
| POST | `/api/ollama/host` |
| POST | `/api/ollama/pull` |
| POST | `/api/ollama/cancel` |
| POST | `/api/ollama/delete` |
| POST | `/api/ollama/use` |
| GET | `/api/duplicates` |
| POST | `/api/duplicates/trash` |

