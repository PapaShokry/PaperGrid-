//! Native folder dialog for the window (same PowerShell dialog the Node engine used).
//! The Rust service has no window, so the shell answers POST /api/pick-folder itself.
#[cfg(windows)]
use std::process::{Command, Stdio};

fn b64_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::new(); let mut buf = 0u32; let mut bits = 0;
    for c in s.bytes() {
        let v = match c { b'A'..=b'Z' => c - b'A', b'a'..=b'z' => c - b'a' + 26, b'0'..=b'9' => c - b'0' + 52, b'+' => 62, b'/' => 63, b'=' | b'\r' | b'\n' | b' ' => continue, _ => return None } as u32;
        buf = (buf << 6) | v; bits += 6;
        if bits >= 8 { bits -= 8; out.push(((buf >> bits) & 0xff) as u8); }
    }
    Some(out)
}

/// The chosen folder path, decoded from the dialog's base64 output. None when cancelled or malformed.
pub fn decode_picked(out: &str) -> Option<String> {
    let t = out.trim();
    if t.is_empty() { return None; }
    String::from_utf8(b64_decode(t)?).ok().filter(|p| !p.is_empty())
}

#[cfg(windows)]
pub fn pick_folder() -> Option<String> {
    use std::os::windows::process::CommandExt;
    let script = [
        "Add-Type -AssemblyName System.Windows.Forms | Out-Null",
        "$f = New-Object System.Windows.Forms.FolderBrowserDialog",
        "$f.Description = \"Choose a folder to index in PaperGrid\"",
        "$f.ShowNewFolderButton = $true",
        "if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($f.SelectedPath)) }",
    ].join("; ");
    let out = Command::new("powershell.exe").args(["-NoProfile", "-NonInteractive", "-STA", "-Command", &script])
        .creation_flags(0x0800_0000).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    decode_picked(&String::from_utf8_lossy(&out.stdout))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn decodes_arabic_path_and_cancel() {
        // "C:\تقرير" in UTF-8 base64
        let enc = "Qzpc2KrZgtix2YrYsQ==";
        assert_eq!(decode_picked(enc).as_deref(), Some("C:\\\u{062a}\u{0642}\u{0631}\u{064a}\u{0631}"));
        assert_eq!(decode_picked("  \r\n"), None);
        assert_eq!(decode_picked("!!!"), None);
    }
}
