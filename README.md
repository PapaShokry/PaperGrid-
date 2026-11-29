# PaperGrid

A local document manager for Windows that looks and works like an Airtable table, with the parts of Paperless-ngx that matter: folder indexing, OCR, tags, correspondents, document types, full-text search and saved views. AI summaries and metadata filling are built in and work with any OpenAI-compatible API.

![PaperGrid](docs/screenshot.png)

Indexing, search, storage and the local API all run on your own computer. Two optional features send data out, and only when you turn them on: **AI summaries** send a document's extracted text to the OpenAI-compatible endpoint you configure, and **OCR API** sends page images to the endpoint you configure. Local engines (Windows OCR, Tesseract, a local Ollama or LM Studio server) send nothing. Leave those settings empty and the app never talks to the network.

## What it does

- **Index any folder.** Point it at a folder and it walks every subfolder, reads PDFs, Word, Excel, PowerPoint, text, HTML, email files and images, and keeps the table up to date. A watcher re-indexes when files change.
- **Airtable-style table.** Inline editing, column widths, show/hide fields, custom fields (text, long text, number, date, select, checkbox, URL), filters, sorting, grouping, saved views, kanban and gallery layouts, bulk edit.
- **Paperless-style metadata.** Correspondent, document type, tags (with colours), document date, amount, notes, checksum-based duplicate detection, trash with restore, original file download.
- **Full-text search.** Instant search over file names, folders, tags, extracted text and AI summaries, with Arabic-aware normalisation.
- **OCR that plugs in.** Digital PDFs are read directly. Scans and photos go through whichever engine you choose: Windows' built-in OCR, Tesseract, any command line tool, or an OCR HTTP API. PDF pages are rasterised in-process (WebAssembly PDFium), so image-only PDFs work too.
- **AI summaries.** Summarise a document, or let the model fill correspondent, type, date, amount and tags. Works with OpenAI, OpenRouter, Gemini's OpenAI endpoint, LM Studio, or a local Ollama server.
- **Local HTTP API.** Everything the UI does is a documented JSON endpoint, so you can script it.

## Run it

1. Double-click `PaperGrid.exe`. A console window opens and your browser loads `http://127.0.0.1:8737/`.
2. Click **Scan folders** (or **Add a folder**) and pick the folder you want indexed.
3. Leave the console window open while you work; closing it stops the app.

The database lives in `%LOCALAPPDATA%\PaperGrid`. Extracted text is stored as one file per document, so the table stays fast. Delete that folder to start over.

Command line switches: `--port 9000`, `--data-dir D:\PaperGrid`, `--no-open`, `--selftest`, `--version`, `--help`.

## OCR setup

| Engine | When to use | Setup |
| --- | --- | --- |
| Windows OCR | Quickest on Windows 10/11, no downloads | Settings → OCR engine → Windows OCR. Needs a Windows OCR language pack (English is usually present). |
| Tesseract | Most accurate, works offline, handles most languages | `winget install UB-Mannheim.TesseractOCR`, then Settings → engine → Tesseract. PaperGrid finds it on PATH, or give the full path. |
| Custom command | You already use `ocrmypdf`, ABBYY, etc. | Settings → Custom OCR command, e.g. `ocrmypdf --sidecar {output} {input} -` |
| OCR API | No local install | Settings → OCR API URL and key. The endpoint receives `{image: base64, lang}` and should return `{text}` or plain text. |

OCR runs on demand (the **Run OCR again** button, or bulk "Run OCR" on selected rows) and automatically when a scan finds an image or a PDF with no text layer.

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

## Limits worth knowing

- Scanned PDFs need an OCR engine; without one they are indexed with no text and marked *OCR pending*.
- Very large files are skipped for text extraction above the 25 MB limit (configurable).
- The app listens on `127.0.0.1` only. There is no login, so do not expose the port to a network.
- Trash keeps files inside the PaperGrid data folder; restoring puts them back where they came from.

## License

MIT
