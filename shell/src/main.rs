// PaperGrid Lite: a small native window (WebView2) around the PaperGrid engine.
// The engine exe is embedded, unpacked next to the library on first run, and started with
// the same data folder the Electron app uses. Before the first open it makes a verified backup.
#![cfg_attr(windows, windows_subsystem = "windows")]

use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

static ENGINE: &[u8] = include_bytes!(env!("PG_ENGINE_BIN"));
const VERSION: &str = env!("CARGO_PKG_VERSION");

fn quiet(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd
}

fn default_data_dir() -> PathBuf {
    if let Some(l) = std::env::var_os("LOCALAPPDATA") {
        return PathBuf::from(l).join("PaperGrid");
    }
    if let Some(h) = std::env::var_os("HOME") {
        return PathBuf::from(h).join(".local").join("share").join("papergrid");
    }
    PathBuf::from("PaperGrid-data")
}

fn extract_engine(data: &Path) -> Result<PathBuf, String> {
    let dir = data.join("lite");
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create {}: {}", dir.display(), e))?;
    let name = format!("engine-{}-{}.exe", VERSION, ENGINE.len());
    let target = dir.join(&name);
    if target.exists() && fs::metadata(&target).map(|m| m.len()).unwrap_or(0) == ENGINE.len() as u64 {
        return Ok(target);
    }
    let tmp = dir.join(format!("{}.part", name));
    fs::write(&tmp, ENGINE).map_err(|e| format!("cannot write the engine: {}", e))?;
    fs::rename(&tmp, &target).map_err(|e| format!("cannot place the engine: {}", e))?;
    Ok(target)
}

fn json_in(text: &str) -> Option<serde_json::Value> {
    let a = text.find('{')?;
    let b = text.rfind('}')?;
    serde_json::from_str(&text[a..=b]).ok()
}

fn health(port: u64) -> bool {
    let addr = format!("127.0.0.1:{}", port);
    let sock = match addr.parse() {
        Ok(s) => s,
        Err(_) => return false,
    };
    let mut s = match TcpStream::connect_timeout(&sock, Duration::from_millis(800)) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = s.set_read_timeout(Some(Duration::from_millis(1500)));
    let req = "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
    if s.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut out = String::new();
    let _ = s.read_to_string(&mut out);
    json_in(&out).and_then(|v| v.get("ok").and_then(|o| o.as_bool())).unwrap_or(false)
}

fn quit_engine(url: &str, child: &mut Child) {
    // Ask the engine to flush its database and exit; kill it only if it does not.
    let port = url.trim_end_matches('/').rsplit(':').next().and_then(|p| p.parse::<u16>().ok());
    if let Some(port) = port {
        if let Ok(mut s) = TcpStream::connect(("127.0.0.1", port)) {
            let req = "POST /api/lite-quit HTTP/1.1\r\nHost: 127.0.0.1\r\nX-PG-Lite: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            let _ = s.write_all(req.as_bytes());
            let mut sink = String::new();
            let _ = s.set_read_timeout(Some(Duration::from_millis(1500)));
            let _ = s.read_to_string(&mut sink);
        }
    }
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(5) {
        if let Ok(Some(_)) = child.try_wait() {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn wait_for_engine(data: &Path, child: &mut Option<Child>) -> Result<String, String> {
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(90) {
        if let Some(c) = child.as_mut() {
            if let Ok(Some(status)) = c.try_wait() {
                return Err(format!("the engine stopped early ({})", status));
            }
        }
        if let Ok(text) = fs::read_to_string(data.join("server.json")) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
                if let Some(port) = v.get("port").and_then(|p| p.as_u64()) {
                    if health(port) {
                        return Ok(format!("http://127.0.0.1:{}/", port));
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    Err("the engine did not answer within 90 seconds".to_string())
}

fn start(data: &Path) -> Result<(String, Option<Child>, serde_json::Value), String> {
    let engine = extract_engine(data)?;
    let data_s = data.to_string_lossy().to_string();
    let prep = quiet(Command::new(&engine).args(["--lite-prepare", "--data-dir", &data_s]))
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("cannot run the engine: {}", e))?;
    if !prep.status.success() {
        return Err(format!(
            "backup before opening failed, your library was not touched: {}",
            String::from_utf8_lossy(&prep.stderr).trim()
        ));
    }
    let info = json_in(&String::from_utf8_lossy(&prep.stdout)).unwrap_or(serde_json::json!({}));
    if info.get("status").and_then(|s| s.as_str()) == Some("running") {
        // A running engine already owns this library and its watcher. Attach, never start a second one.
        if let Some(url) = info.get("url").and_then(|u| u.as_str()) {
            return Ok((url.to_string(), None, info));
        }
    }
    let child = quiet(Command::new(&engine).args(["--no-open", "--quiet", "--data-dir", &data_s]))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("cannot start the engine: {}", e))?;
    let mut child = Some(child);
    match wait_for_engine(data, &mut child) {
        Ok(url) => Ok((url, child, info)),
        Err(e) => {
            if let Some(mut c) = child {
                let _ = c.kill();
            }
            Err(e)
        }
    }
}

fn arg_value(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned()
}

fn fail(data: &Path, msg: &str) -> ! {
    let _ = fs::create_dir_all(data);
    let _ = fs::write(data.join("lite-error.txt"), msg);
    std::process::exit(1);
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let data = arg_value(&args, "--data-dir").map(PathBuf::from).unwrap_or_else(default_data_dir);
    let selftest = args.iter().any(|a| a == "--selftest");

    let (url, child, info) = match start(&data) {
        Ok(v) => v,
        Err(e) => fail(&data, &e),
    };

    if selftest {
        let result = serde_json::json!({ "ok": true, "lite": VERSION, "url": url, "prepare": info });
        let _ = fs::write(data.join("lite-selftest.json"), result.to_string());
        if let Some(mut c) = child {
            quit_engine(&url, &mut c);
        }
        return;
    }

    use tao::dpi::LogicalSize;
    use tao::event::{Event, WindowEvent};
    use tao::event_loop::{ControlFlow, EventLoop};
    use tao::window::WindowBuilder;
    use wry::{WebContext, WebViewBuilder};

    let event_loop = EventLoop::new();
    let window = WindowBuilder::new()
        .with_title("PaperGrid")
        .with_inner_size(LogicalSize::new(1360.0, 860.0))
        .build(&event_loop)
        .unwrap_or_else(|e| fail(&data, &format!("cannot open the window: {}", e)));
    let mut ctx = WebContext::new(Some(data.join("lite-webview")));
    let _webview = WebViewBuilder::new_with_web_context(&mut ctx)
        .with_url(url.as_str())
        .build(&window)
        .unwrap_or_else(|e| fail(&data, &format!("cannot open the page (is the WebView2 runtime installed?): {}", e)));

    let mut child = child;
    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        if let Event::WindowEvent { event: WindowEvent::CloseRequested, .. } = event {
            if let Some(c) = child.as_mut() {
                quit_engine(&url, c);
            }
            *control_flow = ControlFlow::Exit;
        }
    });
}
