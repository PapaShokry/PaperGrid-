# Native PDF/Office extraction and model queue

## Rich extraction (`core/src/rich_extract.rs`)
`rich_extract::extract(record)` takes an inventory record `{path,size,mtime,cloudOnly}` and returns `{sha256,text,source,size,mtime}` (+ `pages`, `needsOcr` for PDFs). Supported: `.pdf` (pdf-extract, text layer only), `.docx` (body, headers, footers, notes), `.pptx` (slides in numeric order, notes), `.xlsx` (shared and inline strings, tab-separated rows, sheet names). Pure Rust, no subprocesses, no network.
Guards: shared `native_extract::read_guarded` opens first, validates the opened handle (regular file, not a link/reparse/online-only), checks size/mtime against inventory, and re-checks the handle and path after reading. Limits: 50 MiB file, 64 MiB per archive entry, 160 MiB expanded total, 4000 entries, 5000 PDF pages, 8 MiB of text, 90 s PDF timeout. Encrypted PDFs are refused.
`needsOcr` is true when a PDF has under about 20 letters per page. `pdf_page_jpegs` pulls embedded JPEG page scans for OCR. Rendering vector PDF pages to images is not implemented.
Plain text (`native_extract`) now also falls back to Windows-1256 for non-UTF-8 Arabic text files and reports `encoding`.
CLI: `pgcore extract-rich --file PATH`.

## Background text extraction (`core/src/extract_queue.rs`)

A scan only records inventory: new or changed files are marked `textSource: "pending"` and the scan moves on, so scanning stays fast. After every successful scan (startup, watcher reconcile, `POST /api/scan`, adding a root) the service kicks the extraction queue, which extracts pending files one at a time through `Storage::extract`, at most one file per service pass and at least 100 ms between files. All writes go through `Storage::extract`: the native library lock admits exactly one writable Storage per data directory, so a second writer thread cannot commit on its own. Files that fail (binary content, a transient lock) are retried at most 3 times per content version and then parked until the file changes again; formats the native extractors cannot read (images, audio) are never queued. Libraries past 5000 files are not extracted automatically, so a first scan of a huge folder stays fast; `POST /api/docs/<id>/extract` extracts one document on demand and returns the updated document. OCR and the other model jobs still run through the model queue afterwards; extraction only prepares text.

## Model queue (`core/src/model_queue.rs`)
One worker, one job at a time, for OCR, summaries and embeddings. Jobs are in `<data-dir>/model-queue.db` with its own exclusive lock; crashed `running` jobs return to `queued`. Transient failures (network, 429, 5xx) retry with 5 s, 20 s, 80 s backoff up to 4 attempts; other failures stop as `failed` until retried. `dedupe` keys stop duplicate jobs.
Key sources are restricted: `apiKeyEnv` must be `PAPERGRID_*` or end in `_API_KEY`/`_KEY`; `apiKeyFile` must be a regular file under 4 KB holding one token. Config writes must stay behind allow_write.
Providers: `ollama`, `openai` (any OpenAI-compatible endpoint), `gemini`. Config JSON: `{"ocr":"id","summary":"id","embedding":"id","providers":[{"id","kind","baseUrl","model","apiKeyEnv"|"apiKeyFile","timeoutSecs"}]}`. Keys are read from the named env var or file, sent only in headers, never stored, logged or returned. Non-local providers must be https. Redirects are not followed.
OCR input: `{"path": image or scanned PDF}` (PNG/JPEG/WebP up to 20 MiB). Summary/embedding input: `{"text": ...}`.
CLI: `queue-enqueue --data-dir D --kind K --input-file F [--doc KEY] [--dedupe KEY]`, `queue-run --data-dir D --providers F [--forever]`, `queue-status`, `queue-job --id N`, `queue-retry`.
Tested against local mock servers for each provider API shape, not against real Gemini/OpenAI/Ollama services or a real Arabic page.

## Library wiring (`core/src/model_apply.rs`)
`enqueue_for_document` pins each job to the document's current `sha256` (dedupe key `kind:id:sha`, so unchanged content is never redone). `apply_done` applies finished jobs only through `Storage::apply_model_result`; results for changed documents are refused (`apply_error`) and never written. CLI: `queue-enqueue-doc --data-dir D --id ID --kind K [--text-file F]`, `queue-pump --data-dir D --providers F` (the library must not be owned by another process). Service loops call `pump_once`.

## Model and AI routes in the native service

`core/src/native_models.rs` serves the model surface the UI calls, in the UI's response shapes, from the Rust service:

- `GET /api/providers`, `POST /api/providers/models`
- `GET /api/ollama/status`, `POST /api/ollama/{host,use,pull,cancel,delete}`
- `POST /api/settings/test-ai|test-vlm|test-embed`
- `GET /api/ai/requests` (live request list, newest first, no document text)
- `POST /api/batch/{ocr,summary,enrich,embed}`, `GET /api/v1/docs`
- `POST /api/docs/<id>/{ocr,summarize,enrich}` (queue with priority, reply with the updated document)
- `POST /api/ask` and `POST /api/v1/ask` (embed the question, cosine over stored embeddings plus FTS hits, then a queued answer)

One model call runs at a time across the whole service, including the Settings tests. OCR jobs run first, then summaries and metadata, then embeddings. When the queue drains, the worker releases the Ollama models it used with `keep_alive: 0`. Slow routes answer from their own thread so the service loop stays free.

## Scanned PDFs and Ask chunks

OCR of a PDF takes one image per page. JPEG (DCTDecode) streams go to the model unchanged. Flate-compressed 1, 2, 4 and 8 bit gray and 8 bit RGB images (including ICC gray/RGB and image masks, with or without PNG predictors) are wrapped as PNG without decoding pixels. CCITT, JBIG2, JPEG 2000, LZW, run-length, indexed, CMYK, 16 bit and TIFF-predictor images fail the job with an error that names the format and the page, and no model call is made. Pages with only vector text or drawings still cannot be rendered to an image natively.

Ask splits each candidate document into 1200 character chunks with 200 characters of overlap and sends the chunks that share the most question terms (Arabic spelling variants folded as in search).

## Per-chunk embeddings

Embedding jobs now chunk the extracted text (same 1200/200 layout, at most 200 chunks per document) and embed each chunk. The job result carries the per-chunk vectors and their character offsets plus the mean vector; the queue applies them through `Storage::apply_chunk_embeddings` (hash-checked, atomic per document) and still stores the mean as the whole-document embedding via `apply_model_result`.

Ask ranks chunks, not whole documents, for every document that has chunk rows: it reads the current chunk vectors (same current-hash, not-missing, not-trashed filter as `Storage::chunk_search`), takes up to two chunks per document, and slices the chunk text from the stored character offsets. Documents without chunk rows still match by their whole-document embedding, so older libraries keep working until they are re-embedded. Batch embed eligibility reads `embedding_chunks`, so a document whose chunks are stale is re-queued.
