use serde::{Deserialize, Serialize};
use std::ffi::c_void;
use std::fs::{self, File};
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use windows::core::{w, HSTRING, PCWSTR};
use windows::Win32::Foundation::HWND;
use windows::Win32::Networking::WinHttp::{
    WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryDataAvailable,
    WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest,
    WinHttpSetTimeouts, INTERNET_DEFAULT_HTTPS_PORT, WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
    WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_FLAG_REFRESH, WINHTTP_FLAG_SECURE,
    WINHTTP_QUERY_CONTENT_LENGTH, WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
};
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");

const MANIFEST_HOST: &str = "github.com";
const MANIFEST_PATH: &str = "/AldoZamora29/lumina-glass/releases/latest/download/latest.json";
const API_HOST: &str = "api.github.com";
const API_PATH: &str = "/repos/AldoZamora29/lumina-glass/releases/latest";
const RELEASE_URL_PREFIX: &str = "https://github.com/AldoZamora29/lumina-glass/releases";

const MAX_MANIFEST_BYTES: usize = 512 * 1024;
const MAX_INSTALLER_BYTES: u64 = 200 * 1024 * 1024;
const ALLOWED_DOWNLOAD_HOSTS: &[&str] = &[
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "github-releases.githubusercontent.com",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateManifest {
    pub version: String,
    #[serde(default)]
    pub pub_date: String,
    #[serde(default)]
    pub notes: String,
    pub download_url: String,
    #[serde(default)]
    pub sha256: String,
    #[serde(default)]
    pub size_bytes: u64,
    #[serde(default)]
    pub release_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResultDto {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub pub_date: String,
    pub notes: String,
    pub download_url: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub release_url: String,
    pub checked_at_ms: u64,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressDto {
    pub stage: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: f64,
    pub message: String,
}

// ---------------------------------------------------------------------------
// Pure-Rust FIPS 180-4 SHA-256 (zero extra dependencies)
// ---------------------------------------------------------------------------

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

#[derive(Clone)]
pub struct Sha256 {
    state: [u32; 8],
    bit_len: u64,
    buf: [u8; 64],
    buf_len: usize,
}

impl Sha256 {
    pub fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
            ],
            bit_len: 0,
            buf: [0u8; 64],
            buf_len: 0,
        }
    }

    pub fn update(&mut self, data: &[u8]) {
        self.bit_len = self.bit_len.wrapping_add((data.len() as u64) * 8);
        let mut offset = 0usize;

        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            offset += take;
            if self.buf_len == 64 {
                let block = self.buf;
                self.compress(&block);
                self.buf_len = 0;
            }
        }

        while offset + 64 <= data.len() {
            let mut block = [0u8; 64];
            block.copy_from_slice(&data[offset..offset + 64]);
            self.compress(&block);
            offset += 64;
        }

        let rem = data.len() - offset;
        if rem > 0 {
            self.buf[..rem].copy_from_slice(&data[offset..]);
            self.buf_len = rem;
        }
    }

    fn compress(&mut self, block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for (i, slot) in w.iter_mut().enumerate().take(16) {
            let j = i * 4;
            *slot = u32::from_be_bytes([block[j], block[j + 1], block[j + 2], block[j + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let mut a = self.state[0];
        let mut b = self.state[1];
        let mut c = self.state[2];
        let mut d = self.state[3];
        let mut e = self.state[4];
        let mut f = self.state[5];
        let mut g = self.state[6];
        let mut h = self.state[7];

        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        self.state[0] = self.state[0].wrapping_add(a);
        self.state[1] = self.state[1].wrapping_add(b);
        self.state[2] = self.state[2].wrapping_add(c);
        self.state[3] = self.state[3].wrapping_add(d);
        self.state[4] = self.state[4].wrapping_add(e);
        self.state[5] = self.state[5].wrapping_add(f);
        self.state[6] = self.state[6].wrapping_add(g);
        self.state[7] = self.state[7].wrapping_add(h);
    }

    pub fn finalize_hex(mut self) -> String {
        let total_bits = self.bit_len;
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;

        if self.buf_len > 56 {
            for b in &mut self.buf[self.buf_len..64] {
                *b = 0;
            }
            let block = self.buf;
            self.compress(&block);
            self.buf_len = 0;
        }
        for b in &mut self.buf[self.buf_len..56] {
            *b = 0;
        }
        self.buf[56..64].copy_from_slice(&total_bits.to_be_bytes());
        let block = self.buf;
        self.compress(&block);

        let mut out = String::with_capacity(64);
        for word in self.state {
            for byte in word.to_be_bytes() {
                out.push_str(&format!("{byte:02x}"));
            }
        }
        out
    }
}

impl Default for Sha256 {
    fn default() -> Self {
        Self::new()
    }
}

pub fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("No se pudo abrir archivo: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("Error leyendo archivo para SHA-256: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize_hex())
}

// ---------------------------------------------------------------------------
// SemVer, URL & manifest validation
// ---------------------------------------------------------------------------

pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64, Option<String>)> {
    let trimmed = raw.trim();
    let no_v = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let without_build = no_v.split('+').next()?.trim();
    if without_build.is_empty() {
        return None;
    }
    let (core, pre) = match without_build.split_once('-') {
        Some((c, p)) => {
            let p_trim = p.trim();
            if p_trim.is_empty() {
                return None;
            }
            (c, Some(p_trim.to_string()))
        }
        None => (without_build, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch, pre))
}

pub fn is_newer_version(current: &str, candidate: &str) -> bool {
    let (Some(cur), Some(cand)) = (parse_semver(current), parse_semver(candidate)) else {
        return false;
    };
    if (cand.0, cand.1, cand.2) != (cur.0, cur.1, cur.2) {
        return (cand.0, cand.1, cand.2) > (cur.0, cur.1, cur.2);
    }
    match (cur.3.as_deref(), cand.3.as_deref()) {
        (Some(_), None) => true,
        (Some(c_pre), Some(n_pre)) => n_pre > c_pre,
        _ => false,
    }
}

pub fn is_valid_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn parse_https_url(url: &str) -> Option<(String, String)> {
    let trimmed = url.trim();
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    let rest = trimmed.strip_prefix("https://")?;
    let (host, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    if host.is_empty() || host.contains('@') || host.contains(':') || host.contains('?') {
        return None;
    }
    Some((host.to_ascii_lowercase(), path.to_string()))
}

pub fn validate_download_url(url: &str) -> Result<(String, String), String> {
    let (host, path) = parse_https_url(url)
        .ok_or_else(|| "La URL de descarga debe usar HTTPS válido.".to_string())?;
    if !ALLOWED_DOWNLOAD_HOSTS.contains(&host.as_str()) {
        return Err(format!("Host de descarga no permitido: {host}"));
    }
    let path_only = path.split('?').next().unwrap_or(&path);
    if path_only.contains("..") {
        return Err("La ruta de descarga contiene segmentos inválidos.".to_string());
    }
    if !path_only.to_ascii_lowercase().ends_with(".exe") {
        return Err("El archivo de actualización debe ser un instalador .exe.".to_string());
    }
    Ok((host, path))
}

pub fn is_allowed_release_url(url: &str) -> bool {
    let trimmed = url.trim();
    !trimmed.is_empty()
        && trimmed.starts_with(RELEASE_URL_PREFIX)
        && !trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
}

pub fn open_release_page(url: &str) -> Result<(), String> {
    if !is_allowed_release_url(url) {
        return Err("URL de Release no permitida.".to_string());
    }
    let h_url = HSTRING::from(url.trim());
    let res = unsafe {
        ShellExecuteW(
            HWND::default(),
            w!("open"),
            &h_url,
            None,
            None,
            SW_SHOWNORMAL,
        )
    };
    if (res.0 as isize) > 32 {
        Ok(())
    } else {
        Err("No se pudo abrir la página de GitHub Releases.".to_string())
    }
}

pub fn parse_manifest_json(body: &str) -> Result<UpdateManifest, String> {
    let mut manifest: UpdateManifest = serde_json::from_str(body)
        .map_err(|e| format!("Manifiesto de actualización inválido: {e}"))?;
    manifest.version = manifest
        .version
        .trim()
        .trim_start_matches(['v', 'V'])
        .to_string();
    if parse_semver(&manifest.version).is_none() {
        return Err("Versión inválida en el manifiesto.".to_string());
    }
    validate_download_url(&manifest.download_url)?;
    manifest.sha256 = manifest
        .sha256
        .trim()
        .strip_prefix("sha256:")
        .unwrap_or(manifest.sha256.trim())
        .to_ascii_lowercase();
    if !manifest.sha256.is_empty() && !is_valid_sha256(&manifest.sha256) {
        return Err("El hash SHA-256 del manifiesto es inválido.".to_string());
    }
    if !is_allowed_release_url(&manifest.release_url) {
        manifest.release_url = format!("{RELEASE_URL_PREFIX}/tag/v{}", manifest.version);
    }
    Ok(manifest)
}

pub fn parse_github_release_api(body: &str) -> Result<UpdateManifest, String> {
    let v: serde_json::Value = serde_json::from_str(body)
        .map_err(|e| format!("Respuesta de GitHub API inválida: {e}"))?;
    let tag = v
        .get("tag_name")
        .and_then(|t| t.as_str())
        .ok_or_else(|| "GitHub Release no contiene tag_name.".to_string())?;
    let version = tag.trim().trim_start_matches(['v', 'V']).to_string();
    if parse_semver(&version).is_none() {
        return Err("Versión inválida en tag_name.".to_string());
    }

    let pub_date = v
        .get("published_at")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let notes = v
        .get("body")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let raw_html_url = v.get("html_url").and_then(|x| x.as_str()).unwrap_or("");
    let release_url = if is_allowed_release_url(raw_html_url) {
        raw_html_url.to_string()
    } else {
        format!("{RELEASE_URL_PREFIX}/tag/v{version}")
    };

    let assets = v
        .get("assets")
        .and_then(|a| a.as_array())
        .ok_or_else(|| "GitHub Release no contiene assets.".to_string())?;

    let mut chosen: Option<&serde_json::Value> = None;
    for asset in assets {
        let name = asset
            .get("name")
            .and_then(|n| n.as_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if name.ends_with("setup.exe") {
            chosen = Some(asset);
            break;
        }
        if name.ends_with(".exe") && chosen.is_none() {
            chosen = Some(asset);
        }
    }
    let asset =
        chosen.ok_or_else(|| "No se encontró instalador .exe en la última Release.".to_string())?;

    let download_url = asset
        .get("browser_download_url")
        .and_then(|u| u.as_str())
        .ok_or_else(|| "El asset .exe no incluye browser_download_url.".to_string())?
        .to_string();
    validate_download_url(&download_url)?;

    let size_bytes = asset.get("size").and_then(|s| s.as_u64()).unwrap_or(0);
    let raw_digest = asset
        .get("digest")
        .and_then(|d| d.as_str())
        .unwrap_or("")
        .trim();
    let sha256 = raw_digest
        .strip_prefix("sha256:")
        .unwrap_or(raw_digest)
        .to_ascii_lowercase();
    if !sha256.is_empty() && !is_valid_sha256(&sha256) {
        return Err("El digest SHA-256 del asset es inválido.".to_string());
    }

    Ok(UpdateManifest {
        version,
        pub_date,
        notes,
        download_url,
        sha256,
        size_bytes,
        release_url,
    })
}

fn sanitize_filename_version(ver: &str) -> String {
    ver.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-')
        .collect()
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// WinHTTP helpers (RAII handles matching lyrics.rs)
// ---------------------------------------------------------------------------

struct WinHttpHandle(*mut c_void);

impl Drop for WinHttpHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = WinHttpCloseHandle(self.0);
            }
        }
    }
}

fn open_winhttp_session() -> Result<WinHttpHandle, String> {
    let ua = HSTRING::from(format!("LuminaGlass/{CURRENT_VERSION}"));
    unsafe {
        let mut ptr = WinHttpOpen(
            &ua,
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            PCWSTR::null(),
            PCWSTR::null(),
            0,
        );
        if ptr.is_null() {
            ptr = WinHttpOpen(
                &ua,
                WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                PCWSTR::null(),
                PCWSTR::null(),
                0,
            );
        }
        if ptr.is_null() {
            return Err("No se pudo inicializar WinHTTP.".to_string());
        }
        Ok(WinHttpHandle(ptr))
    }
}

fn query_http_status(req_ptr: *mut c_void) -> Result<u32, String> {
    let mut status_code = 0u32;
    let mut status_len = std::mem::size_of::<u32>() as u32;
    let mut header_idx = 0u32;
    unsafe {
        WinHttpQueryHeaders(
            req_ptr,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            PCWSTR::null(),
            Some(&mut status_code as *mut u32 as *mut c_void),
            &mut status_len,
            &mut header_idx,
        )
        .map_err(|e| format!("Error leyendo código HTTP: {e}"))?;
    }
    Ok(status_code)
}

fn winhttp_get_https_text(
    host: &str,
    path: &str,
    github_api_headers: bool,
) -> Result<String, String> {
    let session = open_winhttp_session()?;
    unsafe {
        let _ = WinHttpSetTimeouts(session.0, 10_000, 10_000, 10_000, 10_000);
        let h_host = HSTRING::from(host);
        let connect_ptr = WinHttpConnect(session.0, &h_host, INTERNET_DEFAULT_HTTPS_PORT, 0);
        if connect_ptr.is_null() {
            return Err(format!("No se pudo conectar a {host}."));
        }
        let _connect = WinHttpHandle(connect_ptr);

        let h_path = HSTRING::from(path);
        let req_ptr = WinHttpOpenRequest(
            connect_ptr,
            w!("GET"),
            &h_path,
            PCWSTR::null(),
            PCWSTR::null(),
            std::ptr::null(),
            WINHTTP_FLAG_SECURE | WINHTTP_FLAG_REFRESH,
        );
        if req_ptr.is_null() {
            return Err("No se pudo crear la solicitud HTTPS.".to_string());
        }
        let _req = WinHttpHandle(req_ptr);

        let headers_utf16: Option<Vec<u16>> = if github_api_headers {
            Some(
                "Accept: application/vnd.github+json\r\nX-GitHub-Api-Version: 2022-11-28\r\n"
                    .encode_utf16()
                    .collect(),
            )
        } else {
            None
        };
        WinHttpSendRequest(req_ptr, headers_utf16.as_deref(), None, 0, 0, 0)
            .map_err(|e| format!("Error enviando solicitud HTTPS: {e}"))?;
        WinHttpReceiveResponse(req_ptr, std::ptr::null_mut())
            .map_err(|e| format!("Error recibiendo respuesta HTTPS: {e}"))?;

        let status = query_http_status(req_ptr)?;
        if !(200..300).contains(&status) {
            return Err(format!("Servidor devolvió HTTP {status} para {host}{path}."));
        }

        let mut body = Vec::new();
        loop {
            let mut avail = 0u32;
            if WinHttpQueryDataAvailable(req_ptr, &mut avail).is_err() || avail == 0 {
                break;
            }
            let to_read = (avail as usize).min(MAX_MANIFEST_BYTES.saturating_sub(body.len()));
            if to_read == 0 {
                break;
            }
            let mut chunk = vec![0u8; to_read];
            let mut read = 0u32;
            if WinHttpReadData(
                req_ptr,
                chunk.as_mut_ptr() as *mut c_void,
                to_read as u32,
                &mut read,
            )
            .is_err()
                || read == 0
            {
                break;
            }
            body.extend_from_slice(&chunk[..read as usize]);
        }

        if body.is_empty() {
            return Err("La respuesta del servidor está vacía.".to_string());
        }
        String::from_utf8(body).map_err(|e| format!("Respuesta UTF-8 inválida: {e}"))
    }
}

fn winhttp_download_to_file_with_sha256<F>(
    host: &str,
    path: &str,
    dest_part: &Path,
    expected_size: u64,
    mut on_progress: F,
) -> Result<(u64, String), String>
where
    F: FnMut(UpdateProgressDto),
{
    let session = open_winhttp_session()?;
    unsafe {
        let _ = WinHttpSetTimeouts(session.0, 10_000, 15_000, 15_000, 30_000);
        let h_host = HSTRING::from(host);
        let connect_ptr = WinHttpConnect(session.0, &h_host, INTERNET_DEFAULT_HTTPS_PORT, 0);
        if connect_ptr.is_null() {
            return Err(format!("No se pudo conectar a {host}."));
        }
        let _connect = WinHttpHandle(connect_ptr);

        let h_path = HSTRING::from(path);
        let req_ptr = WinHttpOpenRequest(
            connect_ptr,
            w!("GET"),
            &h_path,
            PCWSTR::null(),
            PCWSTR::null(),
            std::ptr::null(),
            WINHTTP_FLAG_SECURE | WINHTTP_FLAG_REFRESH,
        );
        if req_ptr.is_null() {
            return Err("No se pudo crear la solicitud de descarga.".to_string());
        }
        let _req = WinHttpHandle(req_ptr);

        WinHttpSendRequest(req_ptr, None, None, 0, 0, 0)
            .map_err(|e| format!("Error iniciando descarga: {e}"))?;
        WinHttpReceiveResponse(req_ptr, std::ptr::null_mut())
            .map_err(|e| format!("Error recibiendo archivo: {e}"))?;

        let status = query_http_status(req_ptr)?;
        if !(200..300).contains(&status) {
            return Err(format!("Descarga rechazada con HTTP {status}."));
        }

        let mut content_len = 0u32;
        let mut len_sz = std::mem::size_of::<u32>() as u32;
        let mut header_idx = 0u32;
        let header_ok = WinHttpQueryHeaders(
            req_ptr,
            WINHTTP_QUERY_CONTENT_LENGTH | WINHTTP_QUERY_FLAG_NUMBER,
            PCWSTR::null(),
            Some(&mut content_len as *mut u32 as *mut c_void),
            &mut len_sz,
            &mut header_idx,
        )
        .is_ok();
        let total_bytes = if header_ok && content_len > 0 {
            content_len as u64
        } else {
            expected_size
        };
        if total_bytes > MAX_INSTALLER_BYTES {
            return Err("El instalador excede el tamaño máximo permitido.".to_string());
        }

        let file = File::create(dest_part)
            .map_err(|e| format!("No se pudo crear archivo temporal: {e}"))?;
        let mut writer = BufWriter::with_capacity(64 * 1024, file);
        let mut hasher = Sha256::new();
        let mut downloaded = 0u64;
        let mut buf = vec![0u8; 64 * 1024];
        let mut last_emit = Instant::now() - Duration::from_millis(200);

        loop {
            let mut avail = 0u32;
            if WinHttpQueryDataAvailable(req_ptr, &mut avail).is_err() {
                let _ = fs::remove_file(dest_part);
                return Err("Se interrumpió la conexión durante la descarga.".to_string());
            }
            if avail == 0 {
                break;
            }
            let mut remaining = avail as usize;
            while remaining > 0 {
                let to_read = remaining.min(buf.len());
                let mut read = 0u32;
                if WinHttpReadData(
                    req_ptr,
                    buf.as_mut_ptr() as *mut c_void,
                    to_read as u32,
                    &mut read,
                )
                .is_err()
                {
                    let _ = fs::remove_file(dest_part);
                    return Err("Error leyendo datos de la descarga.".to_string());
                }
                if read == 0 {
                    break;
                }
                let slice = &buf[..read as usize];
                downloaded = downloaded.saturating_add(slice.len() as u64);
                if downloaded > MAX_INSTALLER_BYTES {
                    let _ = fs::remove_file(dest_part);
                    return Err("La descarga excedió el límite de seguridad.".to_string());
                }
                if let Err(e) = writer.write_all(slice) {
                    let _ = fs::remove_file(dest_part);
                    return Err(format!("Error escribiendo instalador en disco: {e}"));
                }
                hasher.update(slice);
                remaining = remaining.saturating_sub(read as usize);

                if last_emit.elapsed() >= Duration::from_millis(80) {
                    last_emit = Instant::now();
                    let pct = if total_bytes > 0 {
                        ((downloaded as f64 / total_bytes as f64) * 100.0).clamp(0.0, 99.0)
                    } else {
                        0.0
                    };
                    on_progress(UpdateProgressDto {
                        stage: "downloading".to_string(),
                        downloaded_bytes: downloaded,
                        total_bytes,
                        percent: pct,
                        message: "Descargando actualización...".to_string(),
                    });
                }
            }
        }

        if let Err(e) = writer.flush() {
            let _ = fs::remove_file(dest_part);
            return Err(format!("Error finalizando escritura en disco: {e}"));
        }
        drop(writer);

        if downloaded == 0 {
            let _ = fs::remove_file(dest_part);
            return Err("El archivo descargado está vacío.".to_string());
        }

        let sha_hex = hasher.finalize_hex();
        on_progress(UpdateProgressDto {
            stage: "downloading".to_string(),
            downloaded_bytes: downloaded,
            total_bytes: total_bytes.max(downloaded),
            percent: 100.0,
            message: "Descarga completada.".to_string(),
        });
        Ok((downloaded, sha_hex))
    }
}

// ---------------------------------------------------------------------------
// UpdateManager
// ---------------------------------------------------------------------------

struct UpdateManagerState {
    busy: bool,
    last_check: Option<UpdateCheckResultDto>,
    downloaded_installer: Option<(String, PathBuf, String)>, // (version, path, expected_sha256)
}

pub struct UpdateManager {
    inner: Mutex<UpdateManagerState>,
}

struct BusyGuard<'a> {
    manager: &'a UpdateManager,
}

impl Drop for BusyGuard<'_> {
    fn drop(&mut self) {
        let mut guard = self.manager.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.busy = false;
    }
}

impl UpdateManager {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(UpdateManagerState {
                busy: false,
                last_check: None,
                downloaded_installer: None,
            }),
        })
    }

    pub fn get_last_check(&self) -> Option<UpdateCheckResultDto> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .last_check
            .clone()
    }

    pub fn check_for_updates(&self) -> Result<UpdateCheckResultDto, String> {
        let (manifest, source) = match winhttp_get_https_text(MANIFEST_HOST, MANIFEST_PATH, false)
            .and_then(|body| parse_manifest_json(&body))
        {
            Ok(m) => (m, "manifest"),
            Err(manifest_err) => {
                let api_body = winhttp_get_https_text(API_HOST, API_PATH, true).map_err(|e| {
                    format!(
                        "No se pudo comprobar actualizaciones ({manifest_err}; API: {e})"
                    )
                })?;
                let m = parse_github_release_api(&api_body)?;
                (m, "github-api")
            }
        };

        let update_available = is_newer_version(CURRENT_VERSION, &manifest.version);
        let result = UpdateCheckResultDto {
            current_version: CURRENT_VERSION.to_string(),
            latest_version: manifest.version,
            update_available,
            pub_date: manifest.pub_date,
            notes: manifest.notes,
            download_url: manifest.download_url,
            sha256: manifest.sha256,
            size_bytes: manifest.size_bytes,
            release_url: manifest.release_url,
            checked_at_ms: now_epoch_ms(),
            source: source.to_string(),
        };

        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.last_check = Some(result.clone());
        Ok(result)
    }

    pub fn download_update<F>(&self, mut on_progress: F) -> Result<PathBuf, String>
    where
        F: FnMut(UpdateProgressDto),
    {
        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if guard.busy {
                return Err("Ya hay una descarga de actualización en curso.".to_string());
            }
            guard.busy = true;
        }
        let _busy_guard = BusyGuard { manager: self };

        let cached = self.get_last_check();
        let check = match cached {
            Some(c) if c.update_available => c,
            _ => self.check_for_updates()?,
        };
        if !check.update_available {
            return Err("Ya tienes la última versión instalada.".to_string());
        }
        let (host, path) = validate_download_url(&check.download_url)?;
        if !is_valid_sha256(&check.sha256) {
            return Err(
                "La publicación no incluye un hash SHA-256 válido para verificar el instalador."
                    .to_string(),
            );
        }
        let expected_sha = check.sha256.to_ascii_lowercase();

        let safe_ver = sanitize_filename_version(&check.latest_version);
        if safe_ver.is_empty() {
            return Err("Número de versión inválido.".to_string());
        }
        let temp_dir = std::env::temp_dir().join("lumina-glass-updater");
        fs::create_dir_all(&temp_dir)
            .map_err(|e| format!("No se pudo preparar carpeta temporal: {e}"))?;
        let final_path = temp_dir.join(format!("Lumina-Glass-{safe_ver}-x64-setup.exe"));
        let part_path = temp_dir.join(format!("Lumina-Glass-{safe_ver}-x64-setup.exe.part"));
        let _ = fs::remove_file(&part_path);

        let (downloaded_bytes, computed_sha) = winhttp_download_to_file_with_sha256(
            &host,
            &path,
            &part_path,
            check.size_bytes,
            &mut on_progress,
        )?;

        on_progress(UpdateProgressDto {
            stage: "verifying".to_string(),
            downloaded_bytes,
            total_bytes: downloaded_bytes,
            percent: 100.0,
            message: "Verificando integridad SHA-256...".to_string(),
        });

        if computed_sha.to_ascii_lowercase() != expected_sha {
            let _ = fs::remove_file(&part_path);
            return Err(
                "La verificación SHA-256 falló. El archivo descargado fue descartado por seguridad."
                    .to_string(),
            );
        }

        if final_path.exists() {
            let _ = fs::remove_file(&final_path);
        }
        fs::rename(&part_path, &final_path).map_err(|e| {
            let _ = fs::remove_file(&part_path);
            format!("No se pudo finalizar el instalador descargado: {e}")
        })?;

        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.downloaded_installer =
                Some((check.latest_version.clone(), final_path.clone(), expected_sha));
        }

        on_progress(UpdateProgressDto {
            stage: "ready".to_string(),
            downloaded_bytes,
            total_bytes: downloaded_bytes,
            percent: 100.0,
            message: "Actualización verificada y lista para instalar.".to_string(),
        });

        Ok(final_path)
    }

    pub fn launch_downloaded_installer(&self) -> Result<PathBuf, String> {
        let (_version, path, expected_sha) = {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .downloaded_installer
                .clone()
                .ok_or_else(|| "No hay ningún instalador descargado.".to_string())?
        };
        if !path.is_file() {
            return Err("El instalador descargado ya no existe en disco.".to_string());
        }
        let actual_sha = sha256_file(&path)?;
        if !actual_sha.eq_ignore_ascii_case(&expected_sha) {
            let _ = fs::remove_file(&path);
            return Err(
                "El instalador fue modificado antes de ejecutarse; abortado por seguridad."
                    .to_string(),
            );
        }

        Command::new(&path)
            .args(["/P", "/UPDATE", "/R"])
            .spawn()
            .map_err(|e| format!("No se pudo iniciar el instalador: {e}"))?;
        Ok(path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sha256_hex(bytes: &[u8]) -> String {
        let mut h = Sha256::new();
        h.update(bytes);
        h.finalize_hex()
    }

    #[test]
    fn sha256_matches_nist_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        // Incremental update across block boundaries
        let mut h = Sha256::new();
        h.update(b"abcdbcdecdefdefgefghfgh");
        h.update(b"ighijhijkijkljklmklmnlmnomnopnopq");
        assert_eq!(
            h.finalize_hex(),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn semver_parsing_and_comparison() {
        assert_eq!(parse_semver("2.0.0"), Some((2, 0, 0, None)));
        assert_eq!(parse_semver("v2.1.3"), Some((2, 1, 3, None)));
        assert_eq!(
            parse_semver("v2.1.0-beta.1+build.4"),
            Some((2, 1, 0, Some("beta.1".to_string())))
        );
        assert_eq!(parse_semver("invalid"), None);
        assert_eq!(parse_semver("2.0"), None);
        assert_eq!(parse_semver("2.0.0-"), None);

        assert!(is_newer_version("2.0.0", "2.0.1"));
        assert!(is_newer_version("2.0.0", "v2.1.0"));
        assert!(is_newer_version("2.0.0", "3.0.0"));
        assert!(is_newer_version("2.0.0-beta.1", "2.0.0"));
        assert!(is_newer_version("2.0.0-alpha", "2.0.0-beta"));
        assert!(!is_newer_version("2.0.0", "2.0.0"));
        assert!(!is_newer_version("2.1.0", "2.0.9"));
        assert!(!is_newer_version("2.0.0", "2.0.0-rc.1"));
    }

    #[test]
    fn validate_download_url_enforces_https_and_github_hosts() {
        assert!(validate_download_url(
            "https://github.com/AldoZamora29/lumina-glass/releases/download/v2.1.0/Lumina-Glass-2.1.0-x64-setup.exe"
        )
        .is_ok());
        assert!(validate_download_url(
            "https://objects.githubusercontent.com/github-production-release-asset/123/setup.exe?token=abc"
        )
        .is_ok());
        assert!(validate_download_url(
            "https://release-assets.githubusercontent.com/abc/Lumina-Glass-2.1.0-x64-setup.exe"
        )
        .is_ok());

        // Reject insecure schemes, untrusted hosts, traversal, and non-exe
        assert!(validate_download_url("http://github.com/a/b/setup.exe").is_err());
        assert!(validate_download_url("https://evil.example.com/setup.exe").is_err());
        assert!(validate_download_url("https://user@github.com/a/setup.exe").is_err());
        assert!(validate_download_url("https://github.com/a/../setup.exe").is_err());
        assert!(validate_download_url("https://github.com/a/archive.zip").is_err());
    }

    #[test]
    fn is_allowed_release_url_enforces_repo_prefix() {
        assert!(is_allowed_release_url(
            "https://github.com/AldoZamora29/lumina-glass/releases/tag/v2.0.0"
        ));
        assert!(!is_allowed_release_url("https://evil.com/releases/tag/v2.0.0"));
        assert!(!is_allowed_release_url(
            "https://github.com/AldoZamora29/lumina-glass/releases/tag/v2.0.0\nfoo"
        ));
    }

    #[test]
    fn parse_manifest_json_valid_and_invalid() {
        let valid = r#"{
            "version": "2.1.0",
            "pubDate": "2026-12-30T00:00:00Z",
            "notes": "Mejoras de rendimiento",
            "downloadUrl": "https://github.com/AldoZamora29/lumina-glass/releases/download/v2.1.0/Lumina-Glass-2.1.0-x64-setup.exe",
            "sha256": "E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855",
            "sizeBytes": 3629618
        }"#;
        let m = parse_manifest_json(valid).expect("valid manifest");
        assert_eq!(m.version, "2.1.0");
        assert_eq!(
            m.sha256,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            m.release_url,
            "https://github.com/AldoZamora29/lumina-glass/releases/tag/v2.1.0"
        );

        let bad_sha = valid.replace(
            "E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855",
            "not-a-sha",
        );
        assert!(parse_manifest_json(&bad_sha).is_err());

        let bad_host = valid.replace("github.com", "attacker.test");
        assert!(parse_manifest_json(&bad_host).is_err());
    }

    #[test]
    fn parse_github_release_api_extracts_setup_exe_and_sha256() {
        let api_json = r#"{
            "tag_name": "v2.1.0",
            "published_at": "2026-12-30T12:00:00Z",
            "body": "Notas de v2.1.0",
            "html_url": "https://github.com/AldoZamora29/lumina-glass/releases/tag/v2.1.0",
            "assets": [
                {
                    "name": "latest.json",
                    "browser_download_url": "https://github.com/AldoZamora29/lumina-glass/releases/download/v2.1.0/latest.json",
                    "size": 300
                },
                {
                    "name": "Lumina-Glass-2.1.0-x64-setup.exe",
                    "browser_download_url": "https://github.com/AldoZamora29/lumina-glass/releases/download/v2.1.0/Lumina-Glass-2.1.0-x64-setup.exe",
                    "size": 3629618,
                    "digest": "sha256:58a801badc6d4338238c874d136dfc0663209dbdab44afdd3a725212953d97d9"
                }
            ]
        }"#;
        let m = parse_github_release_api(api_json).expect("valid release api");
        assert_eq!(m.version, "2.1.0");
        assert_eq!(m.size_bytes, 3629618);
        assert_eq!(
            m.sha256,
            "58a801badc6d4338238c874d136dfc0663209dbdab44afdd3a725212953d97d9"
        );
        assert!(m.download_url.ends_with("Lumina-Glass-2.1.0-x64-setup.exe"));
    }
}
