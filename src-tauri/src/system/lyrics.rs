use serde::Serialize;
use std::ffi::c_void;
use std::sync::Mutex;
use windows::core::{w, HSTRING, PCWSTR};
use windows::Win32::Networking::WinHttp::{
    WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryDataAvailable,
    WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest,
    WinHttpSetTimeouts, INTERNET_DEFAULT_HTTPS_PORT, WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
    WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_FLAG_REFRESH, WINHTTP_FLAG_SECURE,
    WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
};

const MAX_RESPONSE_BYTES: usize = 256 * 1024;
const MAX_CACHE_ENTRIES: usize = 25;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LyricLineDto {
    pub time_sec: f64,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncedLyricsDto {
    pub found: bool,
    pub synced: bool,
    pub track_key: String,
    pub lines: Vec<LyricLineDto>,
    pub plain_text: Option<String>,
}

impl SyncedLyricsDto {
    pub fn not_found(track_key: String) -> Self {
        Self {
            found: false,
            synced: false,
            track_key,
            lines: Vec::new(),
            plain_text: None,
        }
    }
}

fn hex_upper(nibble: u8) -> char {
    match nibble {
        0..=9 => (b'0' + nibble) as char,
        10..=15 => (b'A' + (nibble - 10)) as char,
        _ => '0',
    }
}

pub fn url_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 3);
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            b' ' => out.push_str("%20"),
            other => {
                out.push('%');
                out.push(hex_upper((other >> 4) & 0xF));
                out.push(hex_upper(other & 0xF));
            }
        }
    }
    out
}

fn parse_lrc_timestamp(tag: &str) -> Option<f64> {
    let (mm_str, rest) = tag.split_once(':')?;
    if mm_str.is_empty() || !mm_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let minutes: f64 = mm_str.parse().ok()?;

    let (ss_str, frac_str) = match rest.split_once('.') {
        Some((s, f)) => (s, Some(f)),
        None => (rest, None),
    };
    if ss_str.is_empty() || !ss_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let seconds: f64 = ss_str.parse().ok()?;

    let frac = match frac_str {
        Some(f) if !f.is_empty() && f.bytes().all(|b| b.is_ascii_digit()) => {
            let digits = f.len().min(3);
            let num: f64 = f[..digits].parse().ok()?;
            num / 10_f64.powi(digits as i32)
        }
        Some(_) => return None,
        None => 0.0,
    };

    Some(minutes * 60.0 + seconds + frac)
}

/// Parses an LRC string into sorted `LyricLineDto` entries.
/// Supports `[mm:ss.xx]`, `[mm:ss.xxx]`, multi-timestamp lines (`[00:12.00][01:02.50]Chorus`),
/// and skips metadata tags (`[ar:]`, `[ti:]`, etc.).
pub fn parse_lrc(lrc: &str) -> Vec<LyricLineDto> {
    let mut lines = Vec::new();

    for raw_line in lrc.lines() {
        let mut rest = raw_line.trim();
        let mut timestamps = Vec::new();

        while rest.starts_with('[') {
            let Some(close_idx) = rest.find(']') else {
                break;
            };
            let inside = &rest[1..close_idx];
            if let Some(t) = parse_lrc_timestamp(inside) {
                timestamps.push(t);
                rest = &rest[close_idx + 1..];
            } else {
                // Metadata tag like [ar:Artist] or [ti:Title]
                timestamps.clear();
                rest = "";
                break;
            }
        }

        let text = rest.trim();
        if timestamps.is_empty() || text.is_empty() {
            continue;
        }
        for time_sec in timestamps {
            lines.push(LyricLineDto {
                time_sec,
                text: text.to_string(),
            });
        }
    }

    lines.sort_by(|a, b| a.time_sec.total_cmp(&b.time_sec));
    lines
}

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

fn winhttp_get_https(host: &str, path_and_query: &str) -> Option<String> {
    unsafe {
        let mut session_ptr = WinHttpOpen(
            w!("LuminaGlass/1.0"),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            PCWSTR::null(),
            PCWSTR::null(),
            0,
        );
        if session_ptr.is_null() {
            session_ptr = WinHttpOpen(
                w!("LuminaGlass/1.0"),
                WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                PCWSTR::null(),
                PCWSTR::null(),
                0,
            );
        }
        if session_ptr.is_null() {
            return None;
        }
        let _session = WinHttpHandle(session_ptr);

        // 6s timeout across resolve/connect/send/receive
        let _ = WinHttpSetTimeouts(session_ptr, 6000, 6000, 6000, 6000);

        let h_host = HSTRING::from(host);
        let connect_ptr = WinHttpConnect(session_ptr, &h_host, INTERNET_DEFAULT_HTTPS_PORT, 0);
        if connect_ptr.is_null() {
            return None;
        }
        let _connect = WinHttpHandle(connect_ptr);

        let h_path = HSTRING::from(path_and_query);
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
            return None;
        }
        let _req = WinHttpHandle(req_ptr);

        if WinHttpSendRequest(req_ptr, None, None, 0, 0, 0).is_err() {
            return None;
        }
        if WinHttpReceiveResponse(req_ptr, std::ptr::null_mut()).is_err() {
            return None;
        }

        let mut status_code = 0u32;
        let mut status_len = std::mem::size_of::<u32>() as u32;
        let mut header_idx = 0u32;
        if WinHttpQueryHeaders(
            req_ptr,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            PCWSTR::null(),
            Some(&mut status_code as *mut u32 as *mut c_void),
            &mut status_len,
            &mut header_idx,
        )
        .is_err()
            || !(200..300).contains(&status_code)
        {
            return None;
        }

        let mut body = Vec::new();
        loop {
            let mut avail = 0u32;
            if WinHttpQueryDataAvailable(req_ptr, &mut avail).is_err() || avail == 0 {
                break;
            }
            let to_read = (avail as usize).min(MAX_RESPONSE_BYTES.saturating_sub(body.len()));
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
            None
        } else {
            String::from_utf8(body).ok()
        }
    }
}

fn parse_lrclib_entry(entry: &serde_json::Value, track_key: &str) -> Option<SyncedLyricsDto> {
    let synced_raw = entry
        .get("syncedLyrics")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let plain_raw = entry
        .get("plainLyrics")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    if let Some(lrc) = synced_raw {
        let lines = parse_lrc(lrc);
        if !lines.is_empty() {
            return Some(SyncedLyricsDto {
                found: true,
                synced: true,
                track_key: track_key.to_string(),
                lines,
                plain_text: plain_raw,
            });
        }
    }

    if let Some(plain) = plain_raw {
        return Some(SyncedLyricsDto {
            found: true,
            synced: false,
            track_key: track_key.to_string(),
            lines: Vec::new(),
            plain_text: Some(plain),
        });
    }

    None
}

fn fetch_lrclib(
    title: &str,
    artist: &str,
    album: &str,
    duration_sec: f64,
    track_key: &str,
) -> SyncedLyricsDto {
    let mut query = format!(
        "/api/get?track_name={}&artist_name={}",
        url_encode(title),
        url_encode(artist)
    );
    if !album.is_empty() {
        query.push_str(&format!("&album_name={}", url_encode(album)));
    }
    if duration_sec.is_finite() && duration_sec > 1.0 {
        query.push_str(&format!("&duration={}", duration_sec.round() as u64));
    }

    if let Some(body) = winhttp_get_https("lrclib.net", &query) {
        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&body) {
            if let Some(parsed) = parse_lrclib_entry(&json, track_key) {
                return parsed;
            }
        }
    }

    let search_q = format!("{artist} {title}").trim().to_string();
    if !search_q.is_empty() {
        let search_path = format!("/api/search?q={}", url_encode(&search_q));
        if let Some(body) = winhttp_get_https("lrclib.net", &search_path) {
            if let Ok(serde_json::Value::Array(items)) = serde_json::from_str(&body) {
                // Prefer synced lyrics if any result has them.
                for item in &items {
                    if let Some(parsed) = parse_lrclib_entry(item, track_key) {
                        if parsed.synced {
                            return parsed;
                        }
                    }
                }
                for item in &items {
                    if let Some(parsed) = parse_lrclib_entry(item, track_key) {
                        return parsed;
                    }
                }
            }
        }
    }

    SyncedLyricsDto::not_found(track_key.to_string())
}

pub struct LyricsCache {
    entries: Mutex<Vec<(String, SyncedLyricsDto)>>,
}

impl Default for LyricsCache {
    fn default() -> Self {
        Self::new()
    }
}

impl LyricsCache {
    pub fn new() -> Self {
        Self {
            entries: Mutex::new(Vec::new()),
        }
    }

    pub fn get_or_fetch(
        &self,
        title: &str,
        artist: &str,
        album: &str,
        duration_sec: f64,
    ) -> SyncedLyricsDto {
        let clean_title = title.trim();
        let clean_artist = artist.trim();
        let clean_album = album.trim();
        let track_key = format!(
            "{}::{}",
            clean_artist.to_ascii_lowercase(),
            clean_title.to_ascii_lowercase()
        );

        if clean_title.is_empty() {
            return SyncedLyricsDto::not_found(track_key);
        }

        {
            let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(pos) = guard.iter().position(|(k, _)| k == &track_key) {
                let item = guard.remove(pos);
                let result = item.1.clone();
                guard.push(item);
                return result;
            }
        }

        let fetched = fetch_lrclib(clean_title, clean_artist, clean_album, duration_sec, &track_key);

        {
            let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            guard.retain(|(k, _)| k != &track_key);
            if guard.len() >= MAX_CACHE_ENTRIES {
                guard.remove(0);
            }
            guard.push((track_key, fetched.clone()));
        }

        fetched
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_encode_encodes_spaces_and_symbols() {
        assert_eq!(url_encode("Daft Punk - One More Time"), "Daft%20Punk%20-%20One%20More%20Time");
        assert_eq!(url_encode("a&b=c?d/e"), "a%26b%3Dc%3Fd%2Fe");
        assert_eq!(url_encode("Café"), "Caf%C3%A9");
    }

    #[test]
    fn parse_lrc_supports_centiseconds_millis_multi_tags_and_skips_metadata() {
        let sample = "\
[ar:Artist Name]
[ti:Song Title]
[al:Album Name]
[00:12.50]First line
[00:05.125]Intro line
[00:20.00][01:02.75]Chorus line
[00:30.00]
[invalid]Should skip
";
        let parsed = parse_lrc(sample);
        assert_eq!(parsed.len(), 4);
        assert!((parsed[0].time_sec - 5.125).abs() < 1e-6);
        assert_eq!(parsed[0].text, "Intro line");
        assert!((parsed[1].time_sec - 12.5).abs() < 1e-6);
        assert_eq!(parsed[1].text, "First line");
        assert!((parsed[2].time_sec - 20.0).abs() < 1e-6);
        assert_eq!(parsed[2].text, "Chorus line");
        assert!((parsed[3].time_sec - 62.75).abs() < 1e-6);
        assert_eq!(parsed[3].text, "Chorus line");
    }
}
