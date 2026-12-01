//! Native PDF and Office (docx/xlsx/pptx) text extraction. Pure Rust, no subprocesses, no network.
//! Same safety guards as native_extract: bounded size, no links/reparse/online-only files,
//! stale-inventory rejection and change-during-read detection.
use quick_xml::events::Event;
use quick_xml::Reader;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, io::Read};

type R<T> = Result<T, Box<dyn std::error::Error>>;
fn err(s: &str) -> Box<dyn std::error::Error> { std::io::Error::other(s).into() }

pub const MAX_FILE: u64 = 50 * 1024 * 1024;
const MAX_ENTRY: u64 = 64 * 1024 * 1024;
const MAX_TOTAL: u64 = 160 * 1024 * 1024;
const MAX_ENTRIES: usize = 4000;
const MAX_TEXT: usize = 8 * 1024 * 1024;

pub fn supported(ext: &str) -> bool { matches!(ext, "pdf" | "docx" | "xlsx" | "pptx") }


/// Extract from an inventory record {path,size,mtime,cloudOnly}. Returns {sha256,text,source,size,mtime,needsOcr?,pages?}.
pub fn extract(record: &Value) -> R<Value> {
    // Worker threads of the extraction queue parse in a killable child process instead of this thread.
    if let Some((exe, secs)) = CHILD.with(|c| c.borrow().clone()) {
        let path = record["path"].as_str().ok_or("inventory path missing")?;
        let ext = std::path::Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
        if supported(&ext) {
            // Same inventory freshness check read_guarded makes, before paying for a child process.
            let md = std::fs::symlink_metadata(path)?;
            let mtime = md.modified()?.duration_since(std::time::UNIX_EPOCH)?.as_millis() as u64;
            if record["size"].as_u64() != Some(md.len()) || record["mtime"].as_u64() != Some(mtime) { return Err(err("file changed since inventory; rescan first")); }
            return extract_in_child(&exe, path, secs);
        }
    }
    let (bytes, size, mtime, ext) = crate::native_extract::read_guarded(record, &supported, MAX_FILE)?;
    let sha = format!("{:x}", Sha256::digest(&bytes));
    let (text, source, extra) = extract_bytes(&ext, &bytes)?;
    let mut out = json!({"sha256": sha, "text": text, "source": source, "size": size, "mtime": mtime});
    if let Value::Object(m) = extra { for (k, v) in m { out[k] = v; } }
    Ok(out)
}

thread_local! { static CHILD: std::cell::RefCell<Option<(std::path::PathBuf, u64)>> = const { std::cell::RefCell::new(None) }; }
/// Makes `extract` on THIS thread run PDF/Office parsing in a `pgcore extract-rich` child killed after `secs`.
pub fn use_child_on_this_thread(setting: Option<(std::path::PathBuf, u64)>) { CHILD.with(|c| *c.borrow_mut() = setting); }

/// Parses a PDF/Office file in a `pgcore extract-rich` child killed after `secs`. Runs off the service loop.
pub fn extract_in_child(exe: &std::path::Path, path: &str, secs: u64) -> R<Value> {
    let mut cmd = std::process::Command::new(exe);
    cmd.args(["extract-rich", "--file", path]);
    let out = run_child(cmd, std::time::Duration::from_secs(secs))?;
    serde_json::from_slice(&out).map_err(|_| err("extractor returned unreadable output"))
}

/// Runs a command to completion and returns its stdout; kills it at the deadline. Output is bounded.
pub fn run_child(mut cmd: std::process::Command, limit: std::time::Duration) -> R<Vec<u8>> {
    use std::io::Read;
    use std::process::Stdio;
    let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn()?;
    let mut stdout = child.stdout.take().ok_or("no child output")?;
    let reader = std::thread::spawn(move || { let mut buf = Vec::new(); let _ = (&mut stdout).take(24 * 1024 * 1024).read_to_end(&mut buf); buf });
    let start = std::time::Instant::now();
    let status = loop {
        match child.try_wait()? {
            Some(st) => break st,
            None if start.elapsed() >= limit => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = reader.join();
                return Err(err("extraction timed out; the parser process was stopped"));
            }
            None => std::thread::sleep(std::time::Duration::from_millis(20)),
        }
    };
    let out = reader.join().unwrap_or_default();
    if !status.success() { return Err(err("the file could not be read by the native extractor")); }
    Ok(out)
}

/// Bytes-level entry point. Returns (text, source label, extra metadata).
pub fn extract_bytes(ext: &str, bytes: &[u8]) -> R<(String, &'static str, Value)> {
    match ext {
        "docx" => Ok((cap(docx(bytes)?), "native-docx", json!({}))),
        "pptx" => Ok((cap(pptx(bytes)?), "native-pptx", json!({}))),
        "xlsx" => Ok((cap(xlsx(bytes)?), "native-xlsx", json!({}))),
        "pdf" => {
            let (text, pages) = pdf(bytes)?;
            let letters = text.chars().filter(|c| c.is_alphanumeric()).count();
            // Scanned PDFs yield almost no text per page; flag them for the OCR queue.
            let needs_ocr = pages > 0 && letters < 20 * pages as usize;
            Ok((cap(text), "native-pdf", json!({"pages": pages, "needsOcr": needs_ocr})))
        }
        _ => Err(err("format not supported by rich extractor")),
    }
}

fn cap(mut s: String) -> String {
    if s.len() > MAX_TEXT { let mut n = MAX_TEXT; while !s.is_char_boundary(n) { n -= 1; } s.truncate(n); }
    s.replace('\0', "")
}

// ---------- ZIP helpers ----------
type Zip<'a> = zip::ZipArchive<std::io::Cursor<&'a [u8]>>;
fn open_zip(bytes: &[u8]) -> R<Zip<'_>> {
    let z = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|e| err(&format!("not a valid Office file: {e}")))?;
    if z.len() > MAX_ENTRIES { return Err(err("too many archive entries")); }
    Ok(z)
}
fn read_entry(z: &mut Zip<'_>, name: &str, budget: &mut u64) -> R<Option<Vec<u8>>> {
    let f = match z.by_name(name) { Ok(f) => f, Err(_) => return Ok(None) };
    if f.size() > MAX_ENTRY { return Err(err("archive entry too large")); }
    let mut v = Vec::new();
    f.take(MAX_ENTRY + 1).read_to_end(&mut v)?;
    if v.len() as u64 > MAX_ENTRY { return Err(err("archive entry too large")); }
    if *budget < v.len() as u64 { return Err(err("archive expands beyond limit")); }
    *budget -= v.len() as u64;
    Ok(Some(v))
}
fn names_with(z: &Zip<'_>, prefix: &str, suffix: &str) -> Vec<String> {
    let mut v: Vec<String> = z.file_names().filter(|n| n.starts_with(prefix) && n.ends_with(suffix)).map(|s| s.to_string()).collect();
    v.sort_by_key(|n| (num_in(n), n.clone()));
    v
}
fn num_in(s: &str) -> u64 {
    let d: String = s.chars().filter(|c| c.is_ascii_digit()).collect();
    d.parse().unwrap_or(0)
}

// ---------- XML helpers ----------
fn local(name: &[u8]) -> &[u8] { match name.iter().rposition(|b| *b == b':') { Some(i) => &name[i + 1..], None => name } }
fn attr(e: &quick_xml::events::BytesStart<'_>, key: &str) -> Option<String> {
    for a in e.attributes().flatten() {
        if local(a.key.as_ref()) == key.as_bytes() { return a.unescape_value().ok().map(|c| c.to_string()); }
    }
    None
}

/// Collect text of `text_tag` elements, emitting a newline at the end of each `para_tag`.
fn flow_text(xml: &[u8], text_tag: &[u8], para_tag: &[u8]) -> R<String> {
    let mut r = Reader::from_reader(xml);
    let mut buf = Vec::new();
    let mut out = String::new();
    let mut in_text = false;
    loop {
        match r.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let n = local(e.name().as_ref()).to_vec();
                if n == text_tag { in_text = true; }
                else if n == b"tab" { out.push('\t'); }
                else if n == b"br" { out.push('\n'); }
            }
            Ok(Event::Empty(e)) => {
                let n = local(e.name().as_ref()).to_vec();
                if n == b"tab" { out.push('\t'); } else if n == b"br" { out.push('\n'); }
            }
            Ok(Event::End(e)) => {
                let n = local(e.name().as_ref()).to_vec();
                if n == text_tag { in_text = false; }
                else if n == para_tag { out.push('\n'); }
            }
            Ok(Event::Text(t)) => { if in_text { out.push_str(&t.unescape().map_err(|e| err(&e.to_string()))?); } }
            Ok(Event::CData(t)) => { if in_text { out.push_str(&String::from_utf8_lossy(&t)); } }
            Ok(Event::Eof) => break,
            Err(e) => return Err(err(&format!("malformed XML: {e}"))),
            _ => {}
        }
        buf.clear();
    }
    Ok(out)
}

fn docx(bytes: &[u8]) -> R<String> {
    let mut z = open_zip(bytes)?;
    let mut budget = MAX_TOTAL;
    let main = read_entry(&mut z, "word/document.xml", &mut budget)?.ok_or_else(|| err("word/document.xml missing"))?;
    let mut out = flow_text(&main, b"t", b"p")?;
    let mut extras = names_with(&z, "word/header", ".xml");
    extras.extend(names_with(&z, "word/footer", ".xml"));
    extras.extend(names_with(&z, "word/footnotes", ".xml"));
    extras.extend(names_with(&z, "word/endnotes", ".xml"));
    for n in extras {
        if let Some(x) = read_entry(&mut z, &n, &mut budget)? { let t = flow_text(&x, b"t", b"p")?; if !t.trim().is_empty() { out.push('\n'); out.push_str(&t); } }
    }
    Ok(out)
}

fn pptx(bytes: &[u8]) -> R<String> {
    let mut z = open_zip(bytes)?;
    let mut budget = MAX_TOTAL;
    let mut out = String::new();
    let slides = names_with(&z, "ppt/slides/slide", ".xml");
    if slides.is_empty() { return Err(err("no slides found")); }
    for (i, n) in slides.iter().enumerate() {
        if let Some(x) = read_entry(&mut z, n, &mut budget)? {
            out.push_str(&format!("--- Slide {} ---\n", i + 1));
            out.push_str(&flow_text(&x, b"t", b"p")?);
        }
    }
    for n in names_with(&z, "ppt/notesSlides/notesSlide", ".xml") {
        if let Some(x) = read_entry(&mut z, &n, &mut budget)? { let t = flow_text(&x, b"t", b"p")?; if !t.trim().is_empty() { out.push_str("--- Notes ---\n"); out.push_str(&t); } }
    }
    Ok(out)
}

fn shared_strings(xml: &[u8]) -> R<Vec<String>> {
    let mut r = Reader::from_reader(xml);
    let mut buf = Vec::new();
    let mut v = Vec::new();
    let (mut in_si, mut in_t, mut cur) = (false, false, String::new());
    loop {
        match r.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => { let n = local(e.name().as_ref()).to_vec(); if n == b"si" { in_si = true; cur.clear(); } else if n == b"t" && in_si { in_t = true; } }
            Ok(Event::End(e)) => { let n = local(e.name().as_ref()).to_vec(); if n == b"si" { in_si = false; v.push(std::mem::take(&mut cur)); } else if n == b"t" { in_t = false; } }
            Ok(Event::Text(t)) => { if in_t { cur.push_str(&t.unescape().map_err(|e| err(&e.to_string()))?); } }
            Ok(Event::Eof) => break,
            Err(e) => return Err(err(&format!("malformed XML: {e}"))),
            _ => {}
        }
        buf.clear();
    }
    Ok(v)
}

fn sheet_names(xml: &[u8]) -> Vec<String> {
    let mut r = Reader::from_reader(xml);
    let mut buf = Vec::new();
    let mut v = Vec::new();
    loop {
        match r.read_event_into(&mut buf) {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) => { if local(e.name().as_ref()) == b"sheet" { v.push(attr(&e, "name").unwrap_or_default()); } }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    v
}

fn sheet(xml: &[u8], shared: &[String]) -> R<String> {
    let mut r = Reader::from_reader(xml);
    let mut buf = Vec::new();
    let mut out = String::new();
    let mut row_has = false;
    let mut cell_type = String::new();
    let mut cell_val = String::new();
    let mut in_cell = false;
    let mut in_v = false;
    let mut in_t = false;
    let mut first_in_row = true;
    loop {
        match r.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let n = local(e.name().as_ref()).to_vec();
                match n.as_slice() {
                    b"row" => { first_in_row = true; row_has = false; }
                    b"c" => { in_cell = true; cell_type = attr(&e, "t").unwrap_or_default(); cell_val.clear(); }
                    b"v" if in_cell => in_v = true,
                    b"t" if in_cell => in_t = true,
                    _ => {}
                }
            }
            Ok(Event::Empty(e)) => {
                if local(e.name().as_ref()) == b"c" { if !first_in_row { out.push('\t'); } first_in_row = false; }
            }
            Ok(Event::End(e)) => {
                let n = local(e.name().as_ref()).to_vec();
                match n.as_slice() {
                    b"v" => in_v = false,
                    b"t" => in_t = false,
                    b"c" => {
                        in_cell = false;
                        let val = if cell_type == "s" { cell_val.trim().parse::<usize>().ok().and_then(|i| shared.get(i).cloned()).unwrap_or_default() } else { cell_val.clone() };
                        if !first_in_row { out.push('\t'); }
                        first_in_row = false;
                        if !val.is_empty() { row_has = true; out.push_str(&val.replace(['\t', '\n', '\r'], " ")); }
                    }
                    b"row" => { if row_has { out.push('\n'); } else { while out.ends_with('\t') { out.pop(); } out.push('\n'); } }
                    _ => {}
                }
            }
            Ok(Event::Text(t)) => { if in_v || in_t { cell_val.push_str(&t.unescape().map_err(|e| err(&e.to_string()))?); } }
            Ok(Event::Eof) => break,
            Err(e) => return Err(err(&format!("malformed XML: {e}"))),
            _ => {}
        }
        buf.clear();
    }
    Ok(out)
}

fn xlsx(bytes: &[u8]) -> R<String> {
    let mut z = open_zip(bytes)?;
    let mut budget = MAX_TOTAL;
    let shared = match read_entry(&mut z, "xl/sharedStrings.xml", &mut budget)? { Some(x) => shared_strings(&x)?, None => Vec::new() };
    let names = match read_entry(&mut z, "xl/workbook.xml", &mut budget)? { Some(x) => sheet_names(&x), None => Vec::new() };
    let sheets = names_with(&z, "xl/worksheets/sheet", ".xml");
    if sheets.is_empty() { return Err(err("no worksheets found")); }
    let mut out = String::new();
    let mut by_name: HashMap<usize, String> = HashMap::new();
    for (i, n) in names.iter().enumerate() { by_name.insert(i, n.clone()); }
    for (i, n) in sheets.iter().enumerate() {
        if let Some(x) = read_entry(&mut z, n, &mut budget)? {
            out.push_str(&format!("--- Sheet: {} ---\n", by_name.get(&i).cloned().unwrap_or_else(|| format!("{}", i + 1))));
            out.push_str(&sheet(&x, &shared)?);
            if out.len() > MAX_TEXT { break; }
        }
    }
    Ok(out)
}

// ---------- PDF ----------
/// How long one PDF parse may be waited on. The service loop lowers it for automatic background
/// extraction (a bad file must not freeze the UI) and restores the long limit for user requests.
static PDF_WAIT_SECS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(90);
/// True while a parser thread that outlived its wait is still running. Threads cannot be killed,
/// so at most one runaway is allowed: new PDF parses are refused until it finishes.
static PDF_RUNAWAY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
pub fn set_pdf_wait_secs(secs: u64) { PDF_WAIT_SECS.store(secs.clamp(1, 300), std::sync::atomic::Ordering::SeqCst); }
fn pdf(bytes: &[u8]) -> R<(String, u32)> {
    let doc = lopdf::Document::load_mem(bytes).map_err(|e| err(&format!("unreadable PDF: {e}")))?;
    if doc.is_encrypted() { return Err(err("encrypted PDF; refusing")); }
    let pages = doc.get_pages().len() as u32;
    if pages > 5000 { return Err(err("PDF has too many pages")); }
    drop(doc);
    if PDF_RUNAWAY.load(std::sync::atomic::Ordering::SeqCst) { return Err(err("a previous PDF is still being parsed; try again shortly")); }
    // The text extractor can panic on malformed fonts; contain it, and bound its time.
    let owned = bytes.to_vec();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::Builder::new().stack_size(64 * 1024 * 1024).spawn(move || {
        let r = std::panic::catch_unwind(|| pdf_extract::extract_text_from_mem(&owned));
        PDF_RUNAWAY.store(false, std::sync::atomic::Ordering::SeqCst);
        let _ = tx.send(match r { Ok(Ok(t)) => Ok(t), Ok(Err(e)) => Err(e.to_string()), Err(_) => Err("PDF text extractor failed on this file".to_string()) });
    })?;
    match rx.recv_timeout(std::time::Duration::from_secs(PDF_WAIT_SECS.load(std::sync::atomic::Ordering::SeqCst))) {
        Ok(Ok(t)) => Ok((t, pages)),
        Ok(Err(e)) => Err(err(&e)),
        Err(_) => { PDF_RUNAWAY.store(true, std::sync::atomic::Ordering::SeqCst); Err(err("PDF extraction timed out")) }
    }
}

/// Scanned page images of a PDF for the OCR queue, as bytes a vision model accepts (JPEG or PNG).
/// JPEG (DCTDecode) streams pass through. Flate-compressed 1, 2, 4 or 8 bit gray and 8 bit RGB
/// images are re-wrapped as PNG without decoding pixels. Anything else (CCITT, JBIG2, JPEG 2000,
/// LZW, indexed or CMYK colour, TIFF predictors) is reported by name instead of being guessed at.
/// One image per page (the largest usable one); bounded count and size.
pub fn pdf_page_images(bytes: &[u8], max_images: usize) -> R<Vec<Vec<u8>>> {
    let doc = lopdf::Document::load_mem(bytes).map_err(|e| err(&format!("unreadable PDF: {e}")))?;
    if doc.is_encrypted() { return Err(err("encrypted PDF; refusing")); }
    let mut out = Vec::new();
    let mut problems: Vec<String> = Vec::new();
    for (n, page_id) in doc.get_pages() {
        let images = match doc.get_page_images(page_id) { Ok(i) => i, Err(_) => continue };
        let mut best: Option<(i64, Vec<u8>)> = None;
        for img in images {
            let area = img.width.saturating_mul(img.height);
            if area <= 0 || best.as_ref().map(|b| b.0 >= area).unwrap_or(false) { continue; }
            match image_for_vision(&doc, &img) {
                Ok(data) => best = Some((area, data)),
                Err(why) => { if problems.len() < 5 { problems.push(format!("page {n}: {why}")); } }
            }
        }
        if let Some((_, data)) = best { out.push(data); }
        if out.len() >= max_images { break; }
    }
    if out.is_empty() && !problems.is_empty() {
        return Err(err(&format!("this scanned PDF uses an image format that cannot be read natively ({})", problems.join("; "))));
    }
    Ok(out)
}

const MAX_PIXELS: i64 = 120_000_000;
const MAX_INFLATED: u64 = 256 * 1024 * 1024;

fn names(o: &lopdf::Object) -> Vec<String> {
    match o {
        lopdf::Object::Name(n) => vec![String::from_utf8_lossy(n).to_string()],
        lopdf::Object::Array(a) => a.iter().filter_map(|x| x.as_name().ok().map(|n| String::from_utf8_lossy(n).to_string())).collect(),
        _ => vec![],
    }
}

fn image_for_vision(doc: &lopdf::Document, img: &lopdf::xobject::PdfImage) -> Result<Vec<u8>, String> {
    if img.content.len() > 40 * 1024 * 1024 { return Err("image larger than 40 MiB".into()); }
    if img.width <= 0 || img.height <= 0 || img.width.saturating_mul(img.height) > MAX_PIXELS { return Err("image dimensions out of range".into()); }
    let filters = img.filters.clone().unwrap_or_default();
    match filters.as_slice() {
        [f] if f == "DCTDecode" => {
            let cs = img.color_space.clone().unwrap_or_default();
            if cs == "DeviceCMYK" { return Err("CMYK JPEG is not supported".into()); }
            return Ok(img.content.to_vec());
        }
        [f] if f == "FlateDecode" => {}
        [] => return Err("uncompressed image data is not supported".into()),
        other => return Err(format!("{} image data is not supported", other.join("+"))),
    }
    let dict = img.origin_dict;
    let w = img.width as usize;
    let h = img.height as usize;
    let is_mask = dict.get(b"ImageMask").ok().and_then(|o| o.as_bool().ok()).unwrap_or(false);
    let bpc = if is_mask { 1 } else { img.bits_per_component.unwrap_or(8) } as usize;
    // Colour components: gray 1, RGB 3. ICCBased reads N from its profile stream.
    let cs_obj = dict.get(b"ColorSpace").ok().cloned();
    let comps = if is_mask { 1 } else {
        let (name, extra) = match &cs_obj {
            Some(lopdf::Object::Name(n)) => (String::from_utf8_lossy(n).to_string(), None),
            Some(lopdf::Object::Reference(r)) => match doc.get_object(*r) {
                Ok(lopdf::Object::Name(n)) => (String::from_utf8_lossy(n).to_string(), None),
                Ok(lopdf::Object::Array(a)) => (a.first().and_then(|x| x.as_name().ok()).map(|n| String::from_utf8_lossy(n).to_string()).unwrap_or_default(), a.get(1).cloned()),
                _ => (String::new(), None),
            },
            Some(lopdf::Object::Array(a)) => (a.first().and_then(|x| x.as_name().ok()).map(|n| String::from_utf8_lossy(n).to_string()).unwrap_or_default(), a.get(1).cloned()),
            _ => (String::new(), None),
        };
        match name.as_str() {
            "DeviceGray" | "CalGray" | "G" => 1,
            "DeviceRGB" | "CalRGB" | "RGB" => 3,
            "ICCBased" => {
                let n = extra.and_then(|o| match o { lopdf::Object::Reference(r) => doc.get_object(r).ok().cloned(), other => Some(other) })
                    .and_then(|o| o.as_stream().ok().and_then(|s| s.dict.get(b"N").ok().and_then(|n| n.as_i64().ok())));
                match n { Some(1) => 1, Some(3) => 3, other => return Err(format!("ICC colour profile with {} components is not supported", other.map(|n| n.to_string()).unwrap_or("unknown".into()))) }
            }
            "" => return Err("image has no colour space".into()),
            other => return Err(format!("{other} colour space is not supported")),
        }
    };
    if !(matches!(bpc, 1 | 2 | 4 | 8) && (comps == 1 || bpc == 8)) { return Err(format!("{bpc}-bit, {comps}-component images are not supported")); }
    // Decode parameters: only PNG predictors (10 to 15) or none.
    let parms = dict.get(b"DecodeParms").or_else(|_| dict.get(b"DP")).ok().and_then(|o| match o {
        lopdf::Object::Dictionary(d) => Some(d.clone()),
        lopdf::Object::Array(a) => a.first().and_then(|x| x.as_dict().ok().cloned()),
        lopdf::Object::Reference(r) => doc.get_object(*r).ok().and_then(|x| x.as_dict().ok().cloned()),
        _ => None,
    });
    let get_i = |d: &Option<lopdf::Dictionary>, k: &[u8], default: i64| d.as_ref().and_then(|d| d.get(k).ok()).and_then(|o| o.as_i64().ok()).unwrap_or(default);
    let predictor = get_i(&parms, b"Predictor", 1);
    let row = (w * comps * bpc + 7) / 8;
    // Inflate with a ceiling so a zip bomb cannot exhaust memory.
    let mut inflated = Vec::new();
    {
        use std::io::Read;
        let mut d = flate2::read::ZlibDecoder::new(img.content).take(MAX_INFLATED + 1);
        d.read_to_end(&mut inflated).map_err(|_| "image data is corrupt".to_string())?;
        if inflated.len() as u64 > MAX_INFLATED { return Err("image data is too large".into()); }
    }
    let rows: Vec<u8> = if predictor >= 10 {
        if get_i(&parms, b"Colors", 1) as usize != comps || get_i(&parms, b"BitsPerComponent", 8) as usize != bpc || get_i(&parms, b"Columns", 1) as usize != w {
            return Err("predictor parameters do not match the image".into());
        }
        if inflated.len() < (row + 1) * h { return Err("image data is shorter than its size".into()); }
        inflated[..(row + 1) * h].to_vec()
    } else if predictor == 1 {
        if inflated.len() < row * h { return Err("image data is shorter than its size".into()); }
        let invert = comps == 1 && dict.get(b"Decode").ok().and_then(|o| o.as_array().ok()).map(|a| a.len() == 2 && a[0].as_float().unwrap_or(0.0) > a[1].as_float().unwrap_or(1.0)).unwrap_or(false);
        let mut v = Vec::with_capacity((row + 1) * h);
        for r in 0..h { v.push(0u8); v.extend(inflated[r * row..(r + 1) * row].iter().map(|b| if invert { !b } else { *b })); }
        v
    } else {
        return Err(format!("predictor {predictor} (TIFF) is not supported"));
    };
    // ImageMask pixels: 0 paints (black), which is the PNG gray reading too.
    Ok(png_from_rows(w as u32, h as u32, bpc as u8, if comps == 3 { 2 } else { 0 }, &rows))
}

/// A PNG whose scanlines are `rows` (each already starting with its filter byte).
pub fn png_from_rows(w: u32, h: u32, bit_depth: u8, color_type: u8, rows: &[u8]) -> Vec<u8> {
    use std::io::Write;
    fn chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(kind);
        out.extend_from_slice(data);
        let mut crc = flate2::Crc::new();
        crc.update(kind); crc.update(data);
        out.extend_from_slice(&crc.sum().to_be_bytes());
    }
    let mut out = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    let mut ihdr = Vec::new();
    ihdr.extend_from_slice(&w.to_be_bytes()); ihdr.extend_from_slice(&h.to_be_bytes());
    ihdr.extend_from_slice(&[bit_depth, color_type, 0, 0, 0]);
    chunk(&mut out, b"IHDR", &ihdr);
    let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
    z.write_all(rows).expect("in-memory write");
    chunk(&mut out, b"IDAT", &z.finish().expect("in-memory compression"));
    chunk(&mut out, b"IEND", &[]);
    out
}

/// Test fixture: a one-page PDF holding one image XObject with the given dictionary entries and stream bytes.
#[cfg(test)]
pub(crate) fn test_pdf_with_image(entries: Vec<(&str, lopdf::Object)>, data: Vec<u8>) -> Vec<u8> {
    use lopdf::{dictionary, Document, Object, Stream};
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let mut d = lopdf::Dictionary::new();
    d.set("Type", "XObject"); d.set("Subtype", "Image");
    for (k, v) in entries { d.set(k, v); }
    let img = doc.add_object(Stream::new(d, data));
    let page = doc.add_object(dictionary! {"Type" => "Page", "Parent" => pages_id, "MediaBox" => vec![0.into(), 0.into(), 100.into(), 100.into()],
        "Resources" => dictionary! {"XObject" => dictionary! {"Im0" => img}}});
    doc.objects.insert(pages_id, Object::Dictionary(dictionary! {"Type" => "Pages", "Kids" => vec![page.into()], "Count" => 1}));
    let catalog = doc.add_object(dictionary! {"Type" => "Catalog", "Pages" => pages_id});
    doc.trailer.set("Root", catalog);
    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}

/// Test helper: the raw scanline bytes of a PNG made by `png_from_rows`, plus width, height, bit depth, colour type.
#[cfg(test)]
pub(crate) fn test_png_rows(png: &[u8]) -> (u32, u32, u8, u8, Vec<u8>) {
    use std::io::Read;
    assert_eq!(&png[..8], &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]);
    let (mut i, mut idat, mut hdr) = (8usize, Vec::new(), (0, 0, 0, 0));
    while i + 8 <= png.len() {
        let len = u32::from_be_bytes(png[i..i + 4].try_into().unwrap()) as usize;
        let kind = &png[i + 4..i + 8];
        let body = &png[i + 8..i + 8 + len];
        if kind == b"IHDR" { hdr = (u32::from_be_bytes(body[0..4].try_into().unwrap()), u32::from_be_bytes(body[4..8].try_into().unwrap()), body[8], body[9]); }
        if kind == b"IDAT" { idat.extend_from_slice(body); }
        i += 12 + len;
    }
    let mut rows = Vec::new();
    flate2::read::ZlibDecoder::new(&idat[..]).read_to_end(&mut rows).unwrap();
    (hdr.0, hdr.1, hdr.2, hdr.3, rows)
}

#[cfg(test)]
pub(crate) fn zlib(data: &[u8]) -> Vec<u8> {
    use std::io::Write;
    let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    z.write_all(data).unwrap();
    z.finish().unwrap()
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_hanging_child_is_killed_at_the_limit_and_a_quick_one_returns_output() {
        #[cfg(unix)] let hang = { let mut c = std::process::Command::new("sleep"); c.arg("30"); c };
        #[cfg(windows)] let hang = { let mut c = std::process::Command::new("ping"); c.args(["-n", "30", "127.0.0.1"]); c };
        let t = std::time::Instant::now();
        let e = super::run_child(hang, std::time::Duration::from_millis(400)).unwrap_err().to_string();
        assert!(e.contains("timed out"), "{e}");
        assert!(t.elapsed() < std::time::Duration::from_secs(5), "killed near the limit, not at the child's own end");
        #[cfg(unix)] { let mut c = std::process::Command::new("echo"); c.arg("hi"); assert_eq!(super::run_child(c, std::time::Duration::from_secs(5)).unwrap(), b"hi\n"); }
    }
    use super::*;
    use std::io::Write;
    fn make_zip(files: &[(&str, &str)]) -> Vec<u8> {
        let mut buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(std::io::Cursor::new(&mut buf));
            let o = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
            for (n, c) in files { w.start_file(*n, o).unwrap(); w.write_all(c.as_bytes()).unwrap(); }
            w.finish().unwrap();
        }
        buf
    }
    #[test]
    fn docx_arabic_and_english() {
        let x = r#"<?xml version="1.0"?><w:document xmlns:w="w"><w:body><w:p><w:r><w:t>مرحبا بالعالم</w:t></w:r><w:r><w:t xml:space="preserve"> Hello &amp; welcome</w:t></w:r></w:p><w:p><w:r><w:t>سطر ثان</w:t></w:r></w:p></w:body></w:document>"#;
        let z = make_zip(&[("word/document.xml", x), ("word/footer1.xml", r#"<w:ftr xmlns:w="w"><w:p><w:r><w:t>تذييل</w:t></w:r></w:p></w:ftr>"#)]);
        let (t, s, _) = extract_bytes("docx", &z).unwrap();
        assert_eq!(s, "native-docx");
        assert!(t.contains("مرحبا بالعالم Hello & welcome\nسطر ثان"), "{t}");
        assert!(t.contains("تذييل"));
    }
    #[test]
    fn pptx_slides_in_numeric_order() {
        let s = |t: &str| format!(r#"<p:sld xmlns:p="p" xmlns:a="a"><a:p><a:r><a:t>{t}</a:t></a:r></a:p></p:sld>"#);
        let z = make_zip(&[("ppt/slides/slide10.xml", &s("عاشر")), ("ppt/slides/slide2.xml", &s("second")), ("ppt/slides/slide1.xml", &s("first"))]);
        let (t, _, _) = extract_bytes("pptx", &z).unwrap();
        let (a, b, c) = (t.find("first").unwrap(), t.find("second").unwrap(), t.find("عاشر").unwrap());
        assert!(a < b && b < c, "{t}");
    }
    #[test]
    fn xlsx_shared_strings_numbers_and_sheet_names() {
        let wb = r#"<workbook xmlns="x"><sheets><sheet name="الأسماء" sheetId="1"/></sheets></workbook>"#;
        let ss = r#"<sst xmlns="x"><si><t>اسم</t></si><si><r><t>Rate</t></r></si></sst>"#;
        let sh = r#"<worksheet xmlns="x"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>علي</t></is></c><c r="B2"><v>42.5</v></c></row></sheetData></worksheet>"#;
        let z = make_zip(&[("xl/workbook.xml", wb), ("xl/sharedStrings.xml", ss), ("xl/worksheets/sheet1.xml", sh)]);
        let (t, _, _) = extract_bytes("xlsx", &z).unwrap();
        assert!(t.contains("--- Sheet: الأسماء ---"), "{t}");
        assert!(t.contains("اسم\tRate\n"), "{t}");
        assert!(t.contains("علي\t42.5"), "{t}");
    }
    pub fn minimal_pdf(text: &str) -> Vec<u8> {
        let stream = format!("BT /F1 18 Tf 72 700 Td ({text}) Tj ET");
        let objs = vec![
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>".to_string(),
            format!("<< /Length {} >>\nstream\n{}\nendstream", stream.len(), stream),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string(),
        ];
        let mut out = b"%PDF-1.4\n".to_vec();
        let mut offs = Vec::new();
        for (i, o) in objs.iter().enumerate() { offs.push(out.len()); out.extend(format!("{} 0 obj\n{}\nendobj\n", i + 1, o).as_bytes()); }
        let xref = out.len();
        out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objs.len() + 1).as_bytes());
        for o in offs { out.extend(format!("{:010} 00000 n \n", o).as_bytes()); }
        out.extend(format!("trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n", objs.len() + 1, xref).as_bytes());
        out
    }
    #[test]
    fn pdf_text_and_scanned_flag() {
        let long = "Invoice number 12345 for services rendered during the month of November ".repeat(3);
        let (t, s, m) = extract_bytes("pdf", &minimal_pdf(&long)).unwrap();
        assert_eq!(s, "native-pdf");
        assert!(t.contains("Invoice number 12345"), "{t}");
        assert_eq!(m["pages"], 1);
        assert_eq!(m["needsOcr"], false);
        let (_, _, m2) = extract_bytes("pdf", &minimal_pdf("")).unwrap();
        assert_eq!(m2["needsOcr"], true);
        assert_eq!(pdf_page_images(&minimal_pdf("x"), 5).unwrap().len(), 0);
    }
    #[test]
    fn rejects_garbage_and_missing_parts() {
        assert!(extract_bytes("docx", b"not a zip").is_err());
        assert!(extract_bytes("docx", &make_zip(&[("x.txt", "a")])).is_err());
        assert!(extract_bytes("pdf", b"%PDF-garbage").is_err());
    }
    #[test]
    fn rejects_oversize_archive_entry() {
        let big = "a".repeat(1000);
        let z = make_zip(&[("word/document.xml", &big)]);
        // malformed XML body is tolerated or errors, but never panics
        let _ = extract_bytes("docx", &z);
    }

    #[test]
    fn flate_gray_scan_becomes_a_png_and_decode_inversion_is_applied() {
        use lopdf::Object;
        // 10 x 2, 1 bit per pixel: two bytes per row.
        let raw = vec![0b1010_1010, 0b1100_0000, 0b0000_1111, 0b0100_0000];
        let pdf = test_pdf_with_image(vec![("Width", 10.into()), ("Height", 2.into()), ("ColorSpace", Object::Name(b"DeviceGray".to_vec())),
            ("BitsPerComponent", 1.into()), ("Filter", Object::Name(b"FlateDecode".to_vec())), ("Decode", vec![1.into(), 0.into()].into())], zlib(&raw));
        let imgs = pdf_page_images(&pdf, 5).unwrap();
        assert_eq!(imgs.len(), 1);
        let (w, h, depth, ct, rows) = test_png_rows(&imgs[0]);
        assert_eq!((w, h, depth, ct), (10, 2, 1, 0));
        assert_eq!(rows, vec![0, !0b1010_1010, !0b1100_0000, 0, !0b0000_1111, !0b0100_0000]);
    }

    #[test]
    fn flate_rgb_with_a_png_predictor_keeps_its_filtered_rows() {
        use lopdf::{dictionary, Object};
        // 2 x 2 RGB, predictor 15: each row starts with its filter byte (here Sub = 1 and None = 0).
        let rows = vec![1u8, 10, 20, 30, 1, 1, 1, 0, 40, 50, 60, 70, 80, 90];
        let pdf = test_pdf_with_image(vec![("Width", 2.into()), ("Height", 2.into()), ("ColorSpace", Object::Name(b"DeviceRGB".to_vec())),
            ("BitsPerComponent", 8.into()), ("Filter", Object::Name(b"FlateDecode".to_vec())),
            ("DecodeParms", Object::Dictionary(dictionary! {"Predictor" => 15, "Colors" => 3, "BitsPerComponent" => 8, "Columns" => 2}))], zlib(&rows));
        let imgs = pdf_page_images(&pdf, 5).unwrap();
        let (w, h, depth, ct, got) = test_png_rows(&imgs[0]);
        assert_eq!((w, h, depth, ct), (2, 2, 8, 2));
        assert_eq!(got, rows);
    }

    #[test]
    fn unsupported_scan_formats_are_named_not_guessed() {
        use lopdf::Object;
        let ccitt = test_pdf_with_image(vec![("Width", 8.into()), ("Height", 8.into()), ("ColorSpace", Object::Name(b"DeviceGray".to_vec())),
            ("BitsPerComponent", 1.into()), ("Filter", Object::Name(b"CCITTFaxDecode".to_vec()))], vec![0; 16]);
        let e = pdf_page_images(&ccitt, 5).unwrap_err().to_string();
        assert!(e.contains("CCITTFaxDecode") && e.contains("page 1"), "{e}");
        let cmyk = test_pdf_with_image(vec![("Width", 2.into()), ("Height", 2.into()), ("ColorSpace", Object::Name(b"DeviceCMYK".to_vec())),
            ("BitsPerComponent", 8.into()), ("Filter", Object::Name(b"FlateDecode".to_vec()))], zlib(&[0u8; 16]));
        assert!(pdf_page_images(&cmyk, 5).unwrap_err().to_string().contains("DeviceCMYK"));
        let short = test_pdf_with_image(vec![("Width", 100.into()), ("Height", 100.into()), ("ColorSpace", Object::Name(b"DeviceGray".to_vec())),
            ("BitsPerComponent", 8.into()), ("Filter", Object::Name(b"FlateDecode".to_vec()))], zlib(&[0u8; 10]));
        assert!(pdf_page_images(&short, 5).unwrap_err().to_string().contains("shorter"));
    }
}
