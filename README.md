# PaperGrid

> **Rust standalone preview (1.8.0-preview.2, branch `rust-standalone`).** This branch is the app end to end in Rust: native window, Rust service and stdio MCP. No Node engine, no Electron. It installs side by side with 1.7.x (separate folder and data). Known gaps: it has had no testing on a real Windows PC or real library; there is no auto-update; the browser UI tests of the old engine were removed with it; remote MCP is plain HTTP (use a VPN or SSH tunnel); Node remains only as build and CI glue, not shipped. The stable 1.7.x line lives on `main`.

A local document manager for Windows that looks and works like an Airtable table, with the parts of Paperless-ngx that matter: folder indexing, OCR, tags, correspondents, document types, full-text search and saved views. AI summaries and metadata filling are built in and work with any OpenAI-compatible API.

![PaperGrid](docs/screenshot.png)

Indexing, search, storage and the local API all run on your own computer. Nothing leaves it unless you turn a feature on and give it a destination:

- **AI summaries, vision OCR and embeddings** send a document's extracted text or page images to the OpenAI-compatible endpoint you configure. A local Ollama or LM Studio server on this PC sends nothing off the machine; pointing the Ollama host at another computer sends the text there.
- **OCR API** sends page images to the endpoint you configure. Windows OCR and Tesseract stay local.
- **Google Drive backup** (optional, you sign in to Google) uploads a library backup to your own Drive, using the `drive.file` scope, so the app only sees files it created.
- **Webhooks** (optional) post document events, signed, to the URLs you add. Local and private addresses and redirects are refused unless you allow them.
- **Remote MCP** (optional, off by default, read-only, token protected) lets another computer read the library. It is plain HTTP, so keep it off, or use the local stdio MCP, or reach it only through a VPN or SSH tunnel.

Leave those settings empty and the app never talks to the network.

## What it does

- **Index any folder.** Point it at a folder and it walks every subfolder, reads PDFs, Word, Excel, PowerPoint, text, HTML, email files and images, and keeps the table up to date. A watcher re-indexes when files change.
- **Airtable-style table.** Inline editing, column widths, show/hide fields, custom fields (text, long text, number, date, select, checkbox, URL), filters, sorting, grouping, saved views, kanban and gallery layouts, bulk edit.
- **Paperless-style metadata.** Correspondent, document type, tags (with colours), document date, amount, notes, checksum-based duplicate detection, trash with restore, original file download.
- **Full-text search.** Instant search over file names, folders, tags, extracted text and AI summaries, with Arabic-aware normalisation.
- **OCR that plugs in.** Digital PDFs are read directly. Scans and photos go through whichever engine you choose: Windows' built-in OCR, Tesseract, any command line tool, or an OCR HTTP API. PDF pages are rasterised in-process (WebAssembly PDFium), so image-only PDFs work too.
- **AI summaries.** Summarise a document, or let the model fill correspondent, type, date, amount and tags. Works with OpenAI, OpenRouter, Gemini's OpenAI endpoint, LM Studio, or a local Ollama server.
- **Local HTTP API.** Everything the UI does is a documented JSON endpoint, so you can script it.

## For developers

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the code layout and rules, and [docs/API.md](docs/API.md) for every endpoint.

## Run it

**Rust standalone preview (`1.8.0-preview.2`, this branch).** From the [preview.2 release](https://github.com/PapaShokry/PaperGrid-/releases/tag/v1.8.0-preview.2) download one of:

- `PaperGrid-Setup-Rust-1.8.0-preview.2.exe`: per-user installer, installs to `%LOCALAPPDATA%\Programs\PaperGrid Native`, Start menu shortcut, no admin rights.
- `PaperGrid-Portable-Rust-1.8.0-preview.2.exe`: one file, no install. Run it from any folder.

It is the whole app in Rust: native window, Rust service and a stdio MCP. No Node, no Electron, no browser tab. It is a **preview**: it has had no testing on a real Windows PC or a real library yet, and it has no auto-update. It installs **side by side** with the 1.7.x app and does not replace it.

**Your data.** The preview keeps its own data in `%LOCALAPPDATA%\PaperGrid-Native`. The 1.7.x folder `%LOCALAPPDATA%\PaperGrid` is left as it is. On first start the preview finds an existing 1.7.x library there, takes a verified backup into its own folder, then imports a copy. The old folder is only read (the one exception: a stale lock marker left by a crashed old app is renamed). Close the 1.7.x app before the first start of the preview. Do not delete either folder to "start over": the 1.7.x folder holds your library, version history and settings.

The installer and the exe are not code-signed, so Windows SmartScreen may show "Windows protected your PC". Choose **More info**, then **Run anyway**.

1. Open PaperGrid, click **Add a folder** and pick the folder you want indexed.

Watched folders are indexed in the background, and text from PDF, Office and text files is extracted after each scan so search can find words inside documents.

**Stable 1.7.x (branch `main`).** The Electron app with auto-update. Use its own releases and installers; nothing on this page about the preview applies to it.

## OCR setup

| Engine | When to use | Setup |
| --- | --- | --- |
| Windows OCR | Quickest on Windows 10/11, no downloads | Settings → OCR engine → Windows OCR. Needs a Windows OCR language pack (English is usually present). |
| Tesseract | Most accurate, works offline, handles most languages | `winget install UB-Mannheim.TesseractOCR`, then Settings → engine → Tesseract. PaperGrid finds it on PATH, or give the full path. |
| Custom command | You already use `ocrmypdf`, ABBYY, etc. | Settings → Custom OCR command, e.g. `ocrmypdf --sidecar {output} {input} -` |
| OCR API | No local install | Settings → OCR API URL and key. The endpoint receives `{image: base64, lang}` and should return `{text}` or plain text. |

OCR runs on demand (the **Run OCR again** button, or bulk "Run OCR" on selected rows) and automatically when a scan finds an image or a PDF with no text layer.

## Arabic + English OCR with a vision model

Tesseract struggles with mixed Arabic and English, handwriting and stamps. PaperGrid can read each page with a vision-language model instead. Settings, **Vision model OCR**, pick a preset and press **Test vision**:

| Preset | Where it runs | Notes |
| --- | --- | --- |
| Gemini 3.8 Flash / 3.5 Flash-Lite | Cloud | Needs a Google AI Studio key (free tier available). 3.8 Flash is more accurate, 3.5 Flash-Lite is cheaper and faster. |
| Qwen2.5-VL 7B via Ollama | Your computer | `ollama pull qwen2.5vl:7b`. Nothing leaves the PC. Needs a decent GPU or patience. |
| Qwen2.5-VL 72B via OpenRouter | Cloud | Strong open model, pay per page. |

Any OpenAI-compatible vision endpoint works. On **Automatic**, the vision model is used first and Tesseract (`ara+eng`) is the fallback if it fails. Cloud presets send the page images to that provider. Use **Run OCR again** on a PDF whose built-in text layer has garbled Arabic.

## Transcript, summary and semantic search

- The **Transcript** column holds the full text of every file (extracted, or read by OCR). The **AI summary** column is filled automatically after each file is read when AI is on (Settings, "Write the summary automatically").
- **Embeddings** index every transcript and summary in small passages for search by meaning. Settings, **Semantic search**, pick **EmbeddingGemma via Ollama** (`ollama pull embeddinggemma`, local, multilingual) or a cloud embedding model, press **Test embeddings**, then **Build semantic index** for files already in the table. New files are indexed as they arrive. Vectors are stored in `%LOCALAPPDATA%\PaperGrid\vectors`.
- The search box has three modes: **Keyword**, **Smart** (keyword plus meaning, the best default) and **Meaning**. Searching in Arabic finds English documents and the other way round, as far as the embedding model supports it.
- **Ask** answers a question from your own documents, in the language of the question, and cites the passages it used. Click a source to open the file.
- API: `GET /api/docs?q=...&mode=hybrid|semantic|keyword`, `POST /api/ask {question}`, `POST /api/batch/embed`.

## AI setup

Settings → AI summaries: tick the box, set the base URL, model and API key.

- OpenAI: `https://api.openai.com/v1`, model `gpt-4o-mini`
- OpenRouter: `https://openrouter.ai/api/v1`
- Ollama (local, no key): `http://127.0.0.1:11434/v1`, model e.g. `llama3.1`
- LM Studio: `http://127.0.0.1:1234/v1`

**Test AI** checks the connection before you rely on it. Only the first `maxChars` characters of a document are sent, configurable in Settings.

## Keyboard

- `/` focus search
- `Esc` close the panel or dialog
- Click a cell to edit it, `Enter` to save, `Esc` to cancel
- Click a row to open the document panel; drag cards in kanban to change a field

## HTTP API

All endpoints are under `/api` and return JSON. A few of them:

```
GET    /api/bootstrap                 settings, fields, views, stats
GET    /api/docs?q=&filters=&sorts=&groupBy=&limit=&offset=
GET    /api/docs/:id                  one document plus its extracted text
PATCH  /api/docs/:id                  {correspondent, docType, tags, docDate, amount, summary, notes, custom}
POST   /api/docs/bulk                 {ids, patch, addTags, removeTags}
POST   /api/docs/:id/ocr | /summarize | /enrich | /rename | /move | /trash | /restore
GET    /api/docs/:id/raw[?download=1] original file, supports Range requests
POST   /api/scan                      {rootId?, ocr?, ai?}
POST   /api/batch/ocr | /batch/summary | /batch/enrich
GET    /api/events                    server-sent events for job progress
POST   /api/roots                     {path, label}
PATCH  /api/settings                  OCR, AI and indexing settings
```

## Build from source

```bash
npm install
npm test                 # unit and API tests
node src/main.js         # run from source at http://127.0.0.1:8737
node src/main.js --selftest
node build/build.js win  # dist/PaperGrid.exe
```

The Windows executable is built with `@yao-pkg/pkg` and needs no Node install on the target machine. `.github/workflows/build.yml` builds and self-tests the exe on a Windows runner and attaches it to a release when you push a tag.

## How it is put together

```
src/main.js       entry point, data folder, browser launch, single-instance guard
src/server.js     HTTP server, JSON API, static files, SSE
src/store.js      documents, fields, views, registries, filtering and sorting
src/search.js     tokeniser (Arabic aware), inverted index, ranking, snippets
src/indexer.js    folder scan, change detection, job queue, OCR/AI batches
src/extract.js    text extraction: PDF, DOCX, XLSX, PPTX, EML, HTML, text
src/ocr.js        OCR engine registry, PDF rasterisation (PDFium WASM)
src/ai.js         OpenAI-compatible chat client, summary and metadata prompts
src/files.js      rename, move, trash, restore, reveal in Explorer
src/watcher.js    folder watching with debounce
public/           the single-page UI
```

## New in 1.2

- **Watched folders.** Pick folders; PaperGrid watches them for new, changed, moved and renamed files. Moved or renamed files keep their history.
- **Version history.** Every change on disk saves a copy with a timestamp. Restore or download any version from the file's Versions tab. The History tab logs edits, renames, moves and rule runs.
- **Auto-arrange (opt-in).** Off by default. Turn it on in Rules, naming, auto-arrange. It can apply your rules, suggest type, correspondent and tags from similar files (you confirm), and rename or move files by a naming schema. Rules can be written by hand or learned from files you already labelled.
- **Naming schema.** Example: `{date:YYYY-MM-DD}_{correspondent}_{docType}_{title}`. Variables: `{date}` `{year}` `{month}` `{day}` `{correspondent}` `{docType}` `{tags}` `{tag1}` `{amount}` `{title}` `{name}` `{ext}` `{folder}` `{seq:3}`. The AI can fill `{title}` and missing fields. Always preview before renaming.
- **Arabic search.** Diacritics, alef and ya/ta-marbuta variants are normalised in search and rules, so dialect spellings and Modern Standard Arabic match each other. English works alongside.
- **Insights.** Editable bar, column, line and donut charts over any field, dates, or the words inside your files. Click a bar to filter the table. Describe a chart in words to have the AI build it.
- **Alarms.** Custom alarms per file plus an Expires date that alerts 30, 7 and 1 days ahead (configurable). In-app toast, browser notification and a Windows notification while PaperGrid runs.
- **Ask stays grounded.** Answers come only from your files and cite them. If no source supports an answer you get a warning instead of a guess.
- **Automation API.** Bearer tokens (read or edit) for `/api/v1`: `GET /docs` (search, filters, `format=csv`), `GET /docs/:id`, `GET /docs/:id/file`, `POST /ask`, `PATCH /docs/:id`, `POST /scan`, `GET /stats`. Webhooks push CSV or JSON on events or on a schedule (HMAC-signed). Ready-made Apps Script, curl and Python snippets are in the app. The server only listens on this computer. To reach it from Google, use a tunnel; tunnelled requests can only reach `/api/v1` and need a token.
- **Backup.** Settings, schema, rules, charts, labels, notes, history, transcripts and Ask history, to a folder (including a Google Drive for desktop folder) or directly to Google Drive. Restore merges and never deletes files.

### Google Drive setup

1. In Google Cloud Console create a project, enable the Drive API, and create an OAuth client of type Desktop app.
2. Paste the client ID and secret into Backup and restore, press Connect Google Drive and sign in.
3. PaperGrid only has access to files it creates (the `drive.file` scope).
4. If the consent screen stays in Testing mode, Google expires the sign-in after 7 days. Publish the app or reconnect. The simpler alternative is to point the backup folder at a Google Drive for desktop folder.

### Models: local up to about 3 GB, or cloud

See the Model guide in the app. Local: Qwen2.5-VL 3B for reading scans (3.2 GB, partly runs on CPU with a 3 GB GPU), BGE-M3, EmbeddingGemma or Qwen3-Embedding 0.6B for search, Qwen2.5 3B for summaries. Cloud: Gemini 3.8 Flash or 3.5 Flash-Lite and Gemini Embedding 2 through the OpenAI-compatible endpoint. Real-model Arabic accuracy depends on the model; try a few of your own files first. The Google Drive upload was tested against a mock server only.

## New in 1.3

PaperGrid is now a real desktop program: an installer, its own window, a tray icon and optional start with Windows. It is built with Electron and wraps the same local server, which still listens on 127.0.0.1 only. Build it yourself with `npm run dist:desktop` (on Windows).

## New in 1.4

- **Updates from GitHub.** The installed app checks the GitHub releases shortly after start and every 6 hours, downloads a newer version in the background and asks you to restart (or installs when you quit). Tray menu: *Check for updates* and an automatic-check switch. The portable build cannot replace itself, so it only tells you a newer release exists and opens the download page. The installer is unsigned, so Windows SmartScreen may warn on each new version.
- **Loading screen.** A splash window shows immediately and stays until the main window is ready.
- **Split resources.** The app is now three parts: a small shell, a separate engine process (indexing, search, folder watching) and the window. Closing the window really closes it and frees its memory; the engine keeps watching from the tray. Low memory mode (default on, tray menu) turns off the GPU process and caps the window's JavaScript heap. The tray menu lists memory per part. Semantic search vectors are loaded only while used and dropped after 10 idle minutes.

## Limits worth knowing

- Scanned PDFs need an OCR engine; without one they are indexed with no text and marked *OCR pending*.
- Very large files are skipped for text extraction above the 25 MB limit (configurable).
- The app listens on `127.0.0.1` only, with a token for the API. The optional remote MCP is the one exception, and it is off by default (see the network summary at the top).
- Trash keeps files inside the PaperGrid data folder; restoring puts them back where they came from.

## License

MIT
