use serde_json::Value;
use std::io::{Read, Write};
use std::net::{Ipv6Addr, SocketAddr, TcpListener, TcpStream};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

fn escape_html(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

/// `secret` proves that an answer comes from this page, and not from another one open in the browser.
fn build_auth_html(config_value: &Value, secret: &str) -> String {
    let project_id = config_value
        .get("projectId")
        .and_then(|v| v.as_str())
        .unwrap_or("firebase");
    let raw_json = serde_json::to_string(config_value).unwrap_or_else(|_| "{}".to_string());
    let safe_json = raw_json
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('&', "\\u0026");

    format!(
        r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Fennec · Sign in with Google</title>
  <style>
    body{{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0D0C0B;color:#F3EDE2;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;padding:24px;}}
    .card{{max-width:410px;width:100%;background:#151412;border:1px solid rgba(255,255,255,.12);border-radius:16px;padding:28px;box-shadow:0 24px 60px rgba(0,0,0,.6);}}
    .badge{{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;letter-spacing:.14em;color:#D99B52;margin-bottom:10px;}}
    h1{{margin:0 0 8px;font-size:22px;font-weight:600;}}
    p{{margin:0 0 18px;font-size:13.5px;line-height:1.5;color:#B5AEA3;}}
    .btn{{width:100%;border:0;border-radius:10px;padding:12px 16px;font-size:14px;font-weight:600;cursor:pointer;background:#D99B52;color:#0D0C0B;}}
    .btn:disabled{{opacity:.55;cursor:wait;}}
    .alt{{margin-top:10px;width:100%;border:1px solid rgba(255,255,255,.14);border-radius:10px;padding:10px 14px;font-size:12.5px;background:transparent;color:#C8C2B8;cursor:pointer;}}
    .status{{margin-top:16px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:#D99B52;white-space:pre-wrap;word-break:break-word;}}
    .ok{{color:#79B487;}}
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">FENNEC · FIREBASE SYNC</div>
    <h1>Sign in with Google</h1>
    <p>Choose your Google account to sync transcripts privately inside project <strong>{project}</strong>.</p>
    <button id="gbtn" class="btn">Continue with Google</button>
    <button id="rbtn" class="alt" style="display:none">Try redirect method</button>
    <div id="st" class="status"></div>
  </div>
  <script src="https://www.gstatic.com/firebasejs/11.10.0/firebase-app-compat.js"></script>
  <script src="https://www.gstatic.com/firebasejs/11.10.0/firebase-auth-compat.js"></script>
  <script>
    const cfg = {safe_json};
    const st = document.getElementById('st');
    const gbtn = document.getElementById('gbtn');
    const rbtn = document.getElementById('rbtn');
    firebase.initializeApp(cfg);
    const auth = firebase.auth();
    const provider = new firebase.auth.GoogleAuthProvider();
    provider.setCustomParameters({{ prompt: 'select_account' }});

    async function finishWithResult(res) {{
      const cred = (res && res.credential) || (firebase.auth.GoogleAuthProvider.credentialFromResult && firebase.auth.GoogleAuthProvider.credentialFromResult(res)) || null;
      const payload = {{
        idToken: (cred && cred.idToken) || null,
        accessToken: (cred && cred.accessToken) || null,
        email: (res && res.user && res.user.email) || null
      }};
      if (!payload.idToken && !payload.accessToken) {{
        throw new Error('Google sign-in finished, but no OAuth token was returned.');
      }}
      const r = await fetch('/complete', {{
        method: 'POST',
        headers: {{ 'Content-Type': 'application/json', 'X-Fennec-Secret': '{secret}' }},
        body: JSON.stringify(payload)
      }});
      if (!r.ok) throw new Error('Could not send credential back to Fennec.');
      st.className = 'status ok';
      st.textContent = '✓ Signed in as ' + (payload.email || 'Google account') + '. Returning to Fennec…';
      gbtn.style.display = 'none';
      rbtn.style.display = 'none';
      setTimeout(() => {{ window.close(); }}, 500);
    }}

    auth.getRedirectResult().then((res) => {{
      if (res && res.user) finishWithResult(res).catch((e) => {{ st.textContent = e.message || String(e); }});
    }}).catch((e) => {{
      if (e && e.code && e.code !== 'auth/no-auth-event') st.textContent = e.message || String(e);
    }});

    gbtn.addEventListener('click', () => {{
      gbtn.disabled = true;
      st.textContent = 'Waiting for Google sign-in…';
      auth.signInWithPopup(provider).then(finishWithResult).catch((e) => {{
        gbtn.disabled = false;
        rbtn.style.display = 'block';
        st.textContent = (e && e.message) ? e.message : String(e);
      }});
    }});

    rbtn.addEventListener('click', () => {{
      st.textContent = 'Redirecting to Google…';
      auth.signInWithRedirect(provider);
    }});
  </script>
</body>
</html>"#,
        project = escape_html(project_id),
        safe_json = safe_json,
        secret = secret
    )
}

struct HttpRequest {
    method: String,
    path: String,
    host: String,
    secret: String,
    body: Vec<u8>,
}

/// Only our own page knows the secret, and a foreign name that points at this computer is refused too.
fn is_from_our_page(req: &HttpRequest, port: u16, secret: &str) -> bool {
    is_for_us(req, port) && !secret.is_empty() && req.secret == secret
}

fn is_for_us(req: &HttpRequest, port: u16) -> bool {
    req.host == format!("localhost:{port}") || req.host == format!("127.0.0.1:{port}")
}

fn read_http_request(stream: &mut TcpStream) -> Option<HttpRequest> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 2048];
    let mut header_end = None;

    while header_end.is_none() && buf.len() < 65536 {
        match stream.read(&mut tmp) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&tmp[..n]);
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    header_end = Some(pos + 4);
                }
            }
            Err(_) => return None,
        }
    }

    let h_end = header_end?;
    let header_str = String::from_utf8_lossy(&buf[..h_end]);
    let mut lines = header_str.lines();
    let req_line = lines.next()?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();

    let mut content_len: usize = 0;
    let mut host = String::new();
    let mut secret = String::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_len = v.trim().parse::<usize>().unwrap_or(0).min(1_048_576);
            } else if k.trim().eq_ignore_ascii_case("host") {
                host = v.trim().to_ascii_lowercase();
            } else if k.trim().eq_ignore_ascii_case("x-fennec-secret") {
                secret = v.trim().to_string();
            }
        }
    }

    let mut body = buf[h_end..].to_vec();
    while body.len() < content_len {
        match stream.read(&mut tmp) {
            Ok(0) => break,
            Ok(n) => body.extend_from_slice(&tmp[..n]),
            Err(_) => break,
        }
    }
    body.truncate(content_len);
    Some(HttpRequest { method, path, host, secret, body })
}

fn send_http_response(stream: &mut TcpStream, status: &str, content_type: &str, body: &[u8]) {
    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Frame-Options: DENY\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn spawn_listener_loop(
    listener: TcpListener,
    html: Arc<String>,
    secret: Arc<String>,
    done: Arc<AtomicBool>,
    tx: mpsc::Sender<Result<String, String>>,
    deadline: Instant,
) {
    thread::spawn(move || {
        let _ = listener.set_nonblocking(true);
        let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
        while !done.load(Ordering::Relaxed) && Instant::now() < deadline {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    if let Some(req) = read_http_request(&mut stream) {
                        if !is_for_us(&req, port) {
                            send_http_response(&mut stream, "403 Forbidden", "text/plain", b"Not allowed");
                        } else if req.method == "GET" && (req.path == "/" || req.path.starts_with("/?")) {
                            send_http_response(
                                &mut stream,
                                "200 OK",
                                "text/html; charset=utf-8",
                                html.as_bytes(),
                            );
                        } else if req.method == "POST" && req.path == "/complete" {
                            if !is_from_our_page(&req, port, &secret) {
                                send_http_response(&mut stream, "403 Forbidden", "text/plain", b"Not allowed");
                                continue;
                            }
                            let body_str = String::from_utf8_lossy(&req.body).to_string();
                            if serde_json::from_str::<Value>(&body_str).is_ok() {
                                send_http_response(
                                    &mut stream,
                                    "200 OK",
                                    "application/json",
                                    br#"{"ok":true}"#,
                                );
                                thread::sleep(Duration::from_millis(120));
                                done.store(true, Ordering::Relaxed);
                                let _ = tx.send(Ok(body_str));
                                break;
                            } else {
                                send_http_response(
                                    &mut stream,
                                    "400 Bad Request",
                                    "application/json",
                                    br#"{"error":"invalid json"}"#,
                                );
                            }
                        } else {
                            send_http_response(&mut stream, "404 Not Found", "text/plain", b"Not found");
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(40));
                }
                Err(_) => break,
            }
        }
    });
}

fn open_system_browser(url: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(url)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {e}"))?;
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        Command::new("cmd")
            .args(["/C", "start", "", url])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {e}"))?;
        return Ok(());
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Command::new("xdg-open")
            .arg(url)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {e}"))?;
        Ok(())
    }
}

#[tauri::command]
pub async fn start_google_auth_loopback(
    app: AppHandle,
    firebase_config_json: String,
) -> Result<String, String> {
    let config_val: Value = serde_json::from_str(&firebase_config_json)
        .map_err(|e| format!("Invalid Firebase config JSON: {e}"))?;
    let secret = Arc::new(uuid::Uuid::new_v4().simple().to_string());
    let html = Arc::new(build_auth_html(&config_val, &secret));

    let v4_listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("Could not bind local auth callback server: {e}"))?;
    let port = v4_listener
        .local_addr()
        .map_err(|e| format!("Could not read local auth port: {e}"))?
        .port();

    let (tx, rx) = mpsc::channel::<Result<String, String>>();
    let done = Arc::new(AtomicBool::new(false));
    let deadline = Instant::now() + Duration::from_secs(180);

    spawn_listener_loop(v4_listener, html.clone(), secret.clone(), done.clone(), tx.clone(), deadline);

    // Best-effort IPv6 loopback on the same port because `http://localhost` resolves to `::1` first on macOS/Windows
    if let Ok(v6_listener) = TcpListener::bind(SocketAddr::from((Ipv6Addr::LOCALHOST, port))) {
        spawn_listener_loop(v6_listener, html, secret, done.clone(), tx, deadline);
    }

    let url = format!("http://localhost:{port}/");
    open_system_browser(&url)?;

    let res = tauri::async_runtime::spawn_blocking(move || {
        let out = rx
            .recv_timeout(Duration::from_secs(180))
            .map_err(|_| "Google sign-in timed out after 3 minutes.".to_string())?;
        done.store(true, Ordering::Relaxed);
        out
    })
    .await
    .map_err(|e| format!("Auth task error: {e}"))?;

    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }

    res
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ask(port: u16, request: &str) -> String {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.write_all(request.as_bytes()).unwrap();
        let mut out = String::new();
        let _ = s.read_to_string(&mut out);
        out
    }

    #[test]
    fn only_our_own_page_can_finish_a_sign_in() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let secret = "s3cret";
        let html = build_auth_html(&serde_json::json!({ "projectId": "demo" }), secret);
        assert!(html.contains("'X-Fennec-Secret': 's3cret'"));
        let (tx, rx) = mpsc::channel();
        let done = Arc::new(AtomicBool::new(false));
        spawn_listener_loop(
            listener, Arc::new(html), Arc::new(secret.into()), done, tx, Instant::now() + Duration::from_secs(10),
        );
        let post = |host: &str, extra: &str| {
            format!("POST /complete HTTP/1.1\r\nHost: {host}\r\n{extra}Content-Length: 15\r\n\r\n{{\"idToken\":\"a\"}}")
        };
        let here = format!("localhost:{port}");

        let page = ask(port, &format!("GET / HTTP/1.1\r\nHost: {here}\r\n\r\n"));
        assert!(page.starts_with("HTTP/1.1 200") && !page.contains("Access-Control-Allow-Origin"));
        // Another page, a wrong secret, and a foreign name that leads here
        assert!(ask(port, &post(&here, "")).starts_with("HTTP/1.1 403"));
        assert!(ask(port, &post(&here, "X-Fennec-Secret: guess\r\n")).starts_with("HTTP/1.1 403"));
        assert!(ask(port, &post("evil.example", "X-Fennec-Secret: s3cret\r\n")).starts_with("HTTP/1.1 403"));
        assert!(rx.try_recv().is_err());

        assert!(ask(port, &post(&here, "X-Fennec-Secret: s3cret\r\n")).starts_with("HTTP/1.1 200"));
        assert!(rx.recv_timeout(Duration::from_secs(2)).unwrap().unwrap().contains("idToken"));
    }
}
