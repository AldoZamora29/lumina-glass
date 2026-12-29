use serde::Serialize;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const SESSION_TTL_MS: u64 = 5 * 60 * 1000;
const CHUNK_SIZE: usize = 64 * 1024;
static TOKEN_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LanDropSessionDto {
    pub active: bool,
    pub url: String,
    pub label: String,
    pub expires_at_ms: u64,
    pub kind: String, // "file" | "text"
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn detect_lan_ipv4() -> String {
    if let Ok(socket) = UdpSocket::bind("0.0.0.0:0") {
        if socket.connect("1.1.1.1:80").is_ok() {
            if let Ok(addr) = socket.local_addr() {
                if let std::net::IpAddr::V4(ip) = addr.ip() {
                    if !ip.is_unspecified() && !ip.is_loopback() {
                        return ip.to_string();
                    }
                }
            }
        }
    }
    "127.0.0.1".to_string()
}

fn generate_token() -> String {
    const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let seq = TOKEN_COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut state = nanos ^ seq.wrapping_mul(0x9E37_79B9_7F4A_7C15);

    let mut token = String::with_capacity(12);
    for _ in 0..12 {
        state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^= z >> 31;
        let idx = (z as usize) % ALPHABET.len();
        token.push(ALPHABET[idx] as char);
    }
    token
}

pub fn validate_http_request_token(request_line: &str, expected_token: &str) -> bool {
    if expected_token.is_empty() {
        return false;
    }
    let mut parts = request_line.trim().split_whitespace();
    let Some(method) = parts.next() else {
        return false;
    };
    let Some(target) = parts.next() else {
        return false;
    };
    let Some(version) = parts.next() else {
        return false;
    };
    if method != "GET" || !version.starts_with("HTTP/") {
        return false;
    }
    let Some(without_slash) = target.strip_prefix('/') else {
        return false;
    };
    let path_only = without_slash.split('?').next().unwrap_or("");
    let a = path_only.as_bytes();
    let b = expected_token.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn format_download_header(file_name: &str, len: u64) -> String {
    let safe_name: String = file_name
        .chars()
        .filter(|c| !c.is_control())
        .map(|c| match c {
            '"' | '\\' | '\r' | '\n' => '_',
            other => other,
        })
        .collect();
    let safe = {
        let trimmed = safe_name.trim();
        if trimmed.is_empty() {
            "download"
        } else {
            trimmed
        }
    };
    format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"{safe}\"\r\nContent-Length: {len}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
    )
}

pub fn html_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

fn build_text_html(label: &str, text: &str) -> String {
    let escaped_label = html_escape(label);
    let escaped_text = html_escape(text);
    format!(
        r#"<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{escaped_label} — Lumina Drop</title>
<style>
  :root {{ color-scheme: dark; }}
  * {{ box-sizing: border-box; }}
  body {{
    margin: 0;
    min-height: 100vh;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: radial-gradient(circle at top, #18233a 0%, #0b0e14 60%);
    color: #f3f6fc;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
  }}
  .card {{
    width: 100%;
    max-width: 540px;
    background: rgba(18, 22, 32, 0.88);
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 22px;
    padding: 22px;
    box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45);
    backdrop-filter: blur(18px);
  }}
  .badge {{
    display: inline-block;
    font-size: 11px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: #7dd3fc;
    background: rgba(56, 189, 248, 0.14);
    border: 1px solid rgba(56, 189, 248, 0.3);
    border-radius: 999px;
    padding: 4px 10px;
    margin-bottom: 10px;
  }}
  h1 {{ margin: 0 0 14px; font-size: 18px; font-weight: 600; }}
  pre {{
    margin: 0 0 18px;
    padding: 14px;
    border-radius: 14px;
    background: rgba(0, 0, 0, 0.36);
    border: 1px solid rgba(255, 255, 255, 0.1);
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 14px;
    line-height: 1.5;
    max-height: 55vh;
    overflow: auto;
  }}
  button {{
    width: 100%;
    border: 0;
    border-radius: 14px;
    padding: 14px 16px;
    font-size: 15px;
    font-weight: 600;
    color: #06101b;
    background: linear-gradient(135deg, #7dd3fc, #38bdf8);
    cursor: pointer;
    transition: transform 0.12s ease, opacity 0.12s ease;
  }}
  button:active {{ transform: scale(0.98); opacity: 0.9; }}
</style>
</head>
<body>
  <main class="card">
    <div class="badge">Lumina Glass · LAN Drop</div>
    <h1>{escaped_label}</h1>
    <pre id="payload">{escaped_text}</pre>
    <button id="copyBtn" type="button">Copiar texto</button>
  </main>
  <script>
    const btn = document.getElementById('copyBtn');
    const payload = document.getElementById('payload').textContent || '';
    function fallbackCopy(txt) {{
      const ta = document.createElement('textarea');
      ta.value = txt;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {{ document.execCommand('copy'); }} finally {{ document.body.removeChild(ta); }}
    }}
    btn.addEventListener('click', async () => {{
      try {{
        if (navigator.clipboard && navigator.clipboard.writeText) {{
          await navigator.clipboard.writeText(payload);
        }} else {{
          fallbackCopy(payload);
        }}
      }} catch (_) {{
        fallbackCopy(payload);
      }}
      btn.textContent = '¡Copiado!';
      setTimeout(() => {{ btn.textContent = 'Copiar texto'; }}, 1800);
    }});
  </script>
</body>
</html>"#
    )
}

enum DropPayload {
    File {
        path: PathBuf,
        file_name: String,
        size_bytes: u64,
    },
    Text {
        html_bytes: Vec<u8>,
    },
}

struct ActiveSession {
    port: u16,
    token: String,
    stop_flag: Arc<AtomicBool>,
    dto: LanDropSessionDto,
}

pub struct LanDropServer {
    active: Arc<Mutex<Option<ActiveSession>>>,
}

impl LanDropServer {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            active: Arc::new(Mutex::new(None)),
        })
    }

    pub fn stop(&self) {
        let taken = self.active.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(session) = taken {
            session.stop_flag.store(true, Ordering::SeqCst);
            let addr = SocketAddr::from(([127, 0, 0, 1], session.port));
            let _ = TcpStream::connect_timeout(&addr, Duration::from_millis(120));
        }
    }

    pub fn status(&self) -> LanDropSessionDto {
        let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(session) = guard.as_ref() {
            if session.stop_flag.load(Ordering::SeqCst) || now_unix_ms() >= session.dto.expires_at_ms
            {
                let expired = guard.take();
                if let Some(s) = expired {
                    s.stop_flag.store(true, Ordering::SeqCst);
                    let addr = SocketAddr::from(([127, 0, 0, 1], s.port));
                    let _ = TcpStream::connect_timeout(&addr, Duration::from_millis(120));
                }
                return LanDropSessionDto::default();
            }
            return session.dto.clone();
        }
        LanDropSessionDto::default()
    }

    pub fn start_file(&self, path: String) -> Result<LanDropSessionDto, String> {
        let file_path = PathBuf::from(path.trim());
        let meta = std::fs::metadata(&file_path)
            .map_err(|_| "El archivo ya no existe en disco".to_string())?;
        if !meta.is_file() {
            return Err("Solo se pueden compartir archivos individuales por LAN Drop".to_string());
        }
        let file_name = file_path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| "archivo".to_string());
        let size_bytes = meta.len();

        self.start_payload(
            DropPayload::File {
                path: file_path,
                file_name: file_name.clone(),
                size_bytes,
            },
            file_name,
            "file".to_string(),
        )
    }

    pub fn start_text(&self, text: String, label: String) -> Result<LanDropSessionDto, String> {
        let display_label = {
            let trimmed = label.trim();
            if trimmed.is_empty() {
                "Texto compartido".to_string()
            } else {
                trimmed.to_string()
            }
        };
        let html = build_text_html(&display_label, &text);
        self.start_payload(
            DropPayload::Text {
                html_bytes: html.into_bytes(),
            },
            display_label,
            "text".to_string(),
        )
    }

    fn start_payload(
        &self,
        payload: DropPayload,
        label: String,
        kind: String,
    ) -> Result<LanDropSessionDto, String> {
        self.stop();

        let listener = TcpListener::bind("0.0.0.0:0")
            .map_err(|e| format!("No se pudo abrir el puerto temporal LAN Drop: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("No se pudo leer el puerto local: {e}"))?
            .port();
        let ip = detect_lan_ipv4();
        let token = generate_token();
        let expires_at_ms = now_unix_ms().saturating_add(SESSION_TTL_MS);
        let url = format!("http://{ip}:{port}/{token}");

        let dto = LanDropSessionDto {
            active: true,
            url,
            label,
            expires_at_ms,
            kind,
        };
        let stop_flag = Arc::new(AtomicBool::new(false));

        {
            let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
            *guard = Some(ActiveSession {
                port,
                token: token.clone(),
                stop_flag: Arc::clone(&stop_flag),
                dto: dto.clone(),
            });
        }

        let active_ref = Arc::clone(&self.active);
        let thread_stop = Arc::clone(&stop_flag);
        let thread_token = token;

        thread::Builder::new()
            .name("lan-drop-server".to_string())
            .spawn(move || {
                for incoming in listener.incoming() {
                    if thread_stop.load(Ordering::SeqCst) || now_unix_ms() >= expires_at_ms {
                        break;
                    }
                    let Ok(stream) = incoming else {
                        continue;
                    };
                    if thread_stop.load(Ordering::SeqCst) || now_unix_ms() >= expires_at_ms {
                        break;
                    }
                    serve_connection(stream, &thread_token, &payload);
                }

                let mut guard = active_ref.lock().unwrap_or_else(|e| e.into_inner());
                if guard
                    .as_ref()
                    .is_some_and(|s| s.token == thread_token && s.port == port)
                {
                    guard.take();
                }
            })
            .map_err(|e| format!("No se pudo iniciar el servidor LAN Drop: {e}"))?;

        Ok(dto)
    }
}

fn write_not_found(stream: &mut TcpStream) {
    let body = b"Not Found";
    let header = format!(
        "HTTP/1.1 404 Not Found\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn serve_connection(mut stream: TcpStream, expected_token: &str, payload: &DropPayload) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));

    let mut request_line = String::new();
    {
        let mut reader = BufReader::new(&stream);
        if reader.read_line(&mut request_line).is_err() {
            return;
        }
        // Drain remaining request headers (bounded to avoid huge inputs)
        let mut line = String::new();
        for _ in 0..64 {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) if line == "\r\n" || line == "\n" => break,
                Ok(_) => continue,
                Err(_) => break,
            }
        }
    }

    if !validate_http_request_token(&request_line, expected_token) {
        write_not_found(&mut stream);
        return;
    }

    match payload {
        DropPayload::File {
            path,
            file_name,
            size_bytes,
        } => {
            if !Path::new(path).is_file() {
                write_not_found(&mut stream);
                return;
            }
            let Ok(mut file) = File::open(path) else {
                write_not_found(&mut stream);
                return;
            };
            let actual_len = file.metadata().map(|m| m.len()).unwrap_or(*size_bytes);
            let header = format_download_header(file_name, actual_len);
            if stream.write_all(header.as_bytes()).is_err() {
                return;
            }
            let mut buf = vec![0u8; CHUNK_SIZE];
            loop {
                match file.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        if stream.write_all(&buf[..n]).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            let _ = stream.flush();
        }
        DropPayload::Text { html_bytes } => {
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
                html_bytes.len()
            );
            let _ = stream.write_all(header.as_bytes());
            let _ = stream.write_all(html_bytes);
            let _ = stream.flush();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_http_request_token_accepts_exact_and_query_only() {
        assert!(validate_http_request_token("GET /abc123XYZ HTTP/1.1\r\n", "abc123XYZ"));
        assert!(validate_http_request_token(
            "GET /abc123XYZ?dl=1 HTTP/1.0",
            "abc123XYZ"
        ));
        assert!(!validate_http_request_token("GET /abc123XYZ/extra HTTP/1.1", "abc123XYZ"));
        assert!(!validate_http_request_token("POST /abc123XYZ HTTP/1.1", "abc123XYZ"));
        assert!(!validate_http_request_token("GET /wrong HTTP/1.1", "abc123XYZ"));
        assert!(!validate_http_request_token("GET / HTTP/1.1", "abc123XYZ"));
        assert!(!validate_http_request_token("GET /abc HTTP/1.1", ""));
    }

    #[test]
    fn format_download_header_sanitizes_quotes_and_newlines() {
        let header = format_download_header("my\"file\r\nname.pdf", 4096);
        assert!(header.contains("HTTP/1.1 200 OK\r\n"));
        assert!(header.contains("Content-Length: 4096\r\n"));
        assert!(header.contains("Content-Disposition: attachment; filename=\"my_filename.pdf\"\r\n"));
        assert!(!header.contains("my\"file"));
        assert!(header.ends_with("\r\n\r\n"));

        let fallback = format_download_header("   \r\n  ", 12);
        assert!(fallback.contains("filename=\"download\""));
    }

    #[test]
    fn html_escape_escapes_special_characters() {
        assert_eq!(
            html_escape("<script>alert(\"a&b\" + 'c')</script>"),
            "&lt;script&gt;alert(&quot;a&amp;b&quot; + &#39;c&#39;)&lt;/script&gt;"
        );
    }
}
