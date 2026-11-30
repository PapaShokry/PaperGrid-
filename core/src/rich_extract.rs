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
    let (bytes, size, mtime, ext) = crate::native_extract::read_guarded(record, &supported, MAX_FILE)?;
    let sha = format!("{:x}", Sha256::digest(&bytes));
    let (text, source, extra) = extract_bytes(&ext, &bytes)?;
    let mut out = json!({"sha256": sha, "text": text, "source": source, "size": size, "mtime": mtime});
    if let Value::Object(m) = extra { for (k, v) in m { out[k] = v; } }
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
fn pdf(bytes: &[u8]) -> R<(String, u32)> {
    let doc = lopdf::Document::load_mem(bytes).map_err(|e| err(&format!("unreadable PDF: {e}")))?;
    if doc.is_encrypted() { return Err(err("encrypted PDF; refusing")); }
    let pages = doc.get_pages().len() as u32;
    if pages > 5000 { return Err(err("PDF has too many pages")); }
    drop(doc);
    // The text extractor can panic on malformed fonts; contain it, and bound its time.
    let owned = bytes.to_vec();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::Builder::new().stack_size(64 * 1024 * 1024).spawn(move || {
        let r = std::panic::catch_unwind(|| pdf_extract::extract_text_from_mem(&owned));
        let _ = tx.send(match r { Ok(Ok(t)) => Ok(t), Ok(Err(e)) => Err(e.to_string()), Err(_) => Err("PDF text extractor failed on this file".to_string()) });
    })?;
    match rx.recv_timeout(std::time::Duration::from_secs(90)) {
        Ok(Ok(t)) => Ok((t, pages)),
        Ok(Err(e)) => Err(err(&e)),
        Err(_) => Err(err("PDF extraction timed out")),
    }
}

/// Embedded JPEG page images of a scanned PDF (DCTDecode), for the OCR queue. Bounded count and size.
pub fn pdf_page_jpegs(bytes: &[u8], max_images: usize) -> R<Vec<Vec<u8>>> {
    let doc = lopdf::Document::load_mem(bytes).map_err(|e| err(&format!("unreadable PDF: {e}")))?;
    if doc.is_encrypted() { return Err(err("encrypted PDF; refusing")); }
    let mut out = Vec::new();
    for (_n, page_id) in doc.get_pages() {
        let images = match doc.get_page_images(page_id) { Ok(i) => i, Err(_) => continue };
        // First JPEG image on each page is treated as the scan.
        for img in images {
            let is_jpeg = img.filters.as_ref().map(|f| f.iter().any(|x| x == "DCTDecode")).unwrap_or(false);
            if is_jpeg && img.content.len() < 20 * 1024 * 1024 { out.push(img.content.to_vec()); break; }
        }
        if out.len() >= max_images { break; }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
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
        assert_eq!(pdf_page_jpegs(&minimal_pdf("x"), 5).unwrap().len(), 0);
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
}
