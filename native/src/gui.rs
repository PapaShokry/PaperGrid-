//! WebView2 window. The UI is served from memory on a custom protocol; /api calls go through the token forwarder.
use crate::{assets, service::Service};
use std::borrow::Cow;
use std::path::Path;
use std::sync::Arc;
use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoop};
use tao::window::WindowBuilder;
use wry::http::{Request, Response};
use wry::{WebContext, WebViewBuilder};

fn reply(status: u16, ct: &str, body: Vec<u8>) -> Response<Cow<'static, [u8]>> {
    Response::builder().status(status).header("Content-Type", ct).header("Cache-Control", "no-store").body(Cow::Owned(body)).unwrap()
}

pub fn run(svc: Service, root: &Path, guard: crate::instance::Guard) -> ! {
    match wry::webview_version() {
        Ok(v) => crate::diag::log(root, &format!("WebView2 runtime {}", v)),
        Err(e) => crate::fail(root, &format!("The Microsoft Edge WebView2 runtime is missing or broken ({}). Install it from https://go.microsoft.com/fwlink/p/?LinkId=2124703 and start PaperGrid again.", e)),
    }
    let svc = Arc::new(std::sync::Mutex::new(svc));
    let event_loop = EventLoop::new();
    let window = WindowBuilder::new().with_title("PaperGrid").with_inner_size(LogicalSize::new(1360.0, 860.0))
        .build(&event_loop).unwrap_or_else(|e| crate::fail(root, &format!("cannot open the window: {}", e)));
    let mut ctx = WebContext::new(Some(root.join("webview")));
    let s2 = svc.clone();
    let _webview = WebViewBuilder::with_web_context(&mut ctx)
        .with_asynchronous_custom_protocol("pg".into(), move |_id, req: Request<Vec<u8>>, responder| {
            let s3 = s2.clone();
            std::thread::spawn(move || {
                let target = req.uri().path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| "/".into());
                let resp = if target == "/api/pick-folder" && req.method() == "POST" {
                    let path = crate::pick::pick_folder();
                    reply(200, "application/json", serde_json_path(path).into_bytes())
                } else if target.starts_with("/api/") || target == "/mcp" {
                    let ct = req.headers().get("content-type").and_then(|v| v.to_str().ok()).map(|s| s.to_string());
                    let r = { let g = s3.lock().unwrap(); g.forward(req.method().as_str(), &target, ct.as_deref(), req.body()) };
                    match r { Ok(r) => reply(r.status, &r.content_type, r.body), Err(e) => reply(502, "application/json", format!("{{\"error\":{:?}}}", e).into_bytes()) }
                } else if req.method() == "GET" {
                    match assets::find(&target) { Some((m, b)) => reply(200, m, b.to_vec()), None => reply(404, "text/plain", b"not found".to_vec()) }
                } else { reply(405, "text/plain", b"method not allowed".to_vec()) };
                responder.respond(resp);
            });
        })
        .with_url("pg://localhost/")
        .build(&window)
        .unwrap_or_else(|e| crate::fail(root, &format!("cannot open the page (is the WebView2 runtime installed?): {}", e)));
    crate::diag::log(root, "window open");
    let mut guard = Some(guard);
    let root_log = root.to_path_buf();
    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        if let Event::WindowEvent { event: WindowEvent::CloseRequested, .. } = event {
            if let Ok(mut g) = svc.lock() { g.stop(); }
            // The process exits without running destructors: release the lock and the old app's markers here.
            drop(guard.take());
            crate::diag::log(&root_log, "window closed");
            *control_flow = ControlFlow::Exit;
        }
    })
}

fn serde_json_path(path: Option<String>) -> String {
    match path { Some(p) => serde_json::json!({ "path": p }).to_string(), None => serde_json::json!({ "path": null }).to_string() }
}
