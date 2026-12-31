use crate::system::lyrics::{
    decode_html_entities, parse_lrc, parse_netease_yrc, url_encode, SyncedLyricsDto,
};
use crate::system::lyrics_extra_providers::{fetch_kugou, fetch_kuwo};
use std::ffi::c_void;
use windows::core::{w, HSTRING, PCWSTR};
use windows::Win32::Networking::WinHttp::{
    WinHttpAddRequestHeaders, WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest,
    WinHttpQueryDataAvailable, WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse,
    WinHttpSendRequest, WinHttpSetTimeouts, INTERNET_DEFAULT_HTTPS_PORT,
    WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
    WINHTTP_ADDREQ_FLAG_ADD, WINHTTP_ADDREQ_FLAG_REPLACE, WINHTTP_FLAG_REFRESH,
    WINHTTP_FLAG_SECURE, WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
};

const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LyricsProvider {
    Auto,
    Lrclib,
    Netease,
    Kugou,
    Kuwo,
    LyricsOvh,
}

impl LyricsProvider {
    pub fn from_str_opt(raw: Option<&str>) -> Self {
        match raw.unwrap_or("").trim().to_ascii_lowercase().as_str() {
            "lrclib" => Self::Lrclib,
            "netease" => Self::Netease,
            "kugou" => Self::Kugou,
            "kuwo" => Self::Kuwo,
            "lyrics.ovh" | "lyricsovh" | "ovh" => Self::LyricsOvh,
            _ => Self::Auto,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Lrclib => "lrclib",
            Self::Netease => "netease",
            Self::Kugou => "kugou",
            Self::Kuwo => "kuwo",
            Self::LyricsOvh => "lyrics.ovh",
        }
    }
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

pub fn winhttp_get_https_with_timeout(
    host: &str,
    path_and_query: &str,
    extra_headers: &[(&str, &str)],
    timeout_ms: u32,
) -> Option<String> {
    unsafe {
        let mut session_ptr = WinHttpOpen(
            w!("LuminaGlass/2.4"),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            PCWSTR::null(),
            PCWSTR::null(),
            0,
        );
        if session_ptr.is_null() {
            session_ptr = WinHttpOpen(
                w!("LuminaGlass/2.4"),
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
        let t = timeout_ms.max(500) as i32;
        let _ = WinHttpSetTimeouts(session_ptr, t, t, t, t);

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

        for (name, value) in extra_headers {
            let line = format!("{name}: {value}\r\n");
            let h_line = HSTRING::from(line.as_str());
            let _ = WinHttpAddRequestHeaders(
                req_ptr,
                h_line.as_wide(),
                WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE,
            );
        }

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

pub fn winhttp_get_https_with_headers(
    host: &str,
    path_and_query: &str,
    extra_headers: &[(&str, &str)],
) -> Option<String> {
    winhttp_get_https_with_timeout(host, path_and_query, extra_headers, 6000)
}

fn strip_bracketed_noise(input: &str, open: char, close: char) -> String {
    let mut out = String::with_capacity(input.len());
    let mut depth = 0usize;
    let mut start = 0usize;
    let chars: Vec<(usize, char)> = input.char_indices().collect();

    let mut i = 0;
    while i < chars.len() {
        let (byte_idx, ch) = chars[i];
        if ch == open {
            if depth == 0 {
                start = byte_idx;
            }
            depth += 1;
        } else if ch == close && depth > 0 {
            depth -= 1;
            if depth == 0 {
                let end = byte_idx + ch.len_utf8();
                let segment = &input[start + open.len_utf8()..byte_idx];
                let low = segment.trim().to_ascii_lowercase();
                let is_noise = low.contains("official")
                    || low.contains("video")
                    || low.contains("audio")
                    || low.contains("lyric")
                    || low.contains("visualiz")
                    || low.contains("remaster")
                    || low.contains("hd")
                    || low.contains("4k")
                    || low.contains("mv")
                    || low.contains("live")
                    || low.contains("feat.")
                    || low.contains("feat ")
                    || low.contains("ft.")
                    || low.contains("ft ")
                    || low.contains("with ")
                    || low.contains("bonus track")
                    || low.contains("explicit")
                    || low.contains("radio edit");
                if !is_noise {
                    out.push_str(&input[start..end]);
                }
            }
        } else if depth == 0 {
            out.push(ch);
        }
        i += 1;
    }
    if depth > 0 {
        out.push_str(&input[start..]);
    }
    out
}

/// Cleans common streaming/YouTube noise from track titles and artists
/// to improve match rates across lyrics providers.
pub fn clean_track_metadata(title: &str, artist: &str) -> (String, String) {
    let raw_t = title.trim();
    let raw_a = artist.trim();

    let mut t = strip_bracketed_noise(raw_t, '(', ')');
    t = strip_bracketed_noise(&t, '[', ']');

    for marker in [
        " - remastered",
        " - single version",
        " - radio edit",
        " - official",
        " - lyrics",
        " - lyric video",
        " | official",
        " feat.",
        " feat ",
        " ft.",
        " ft ",
    ] {
        let low = t.to_ascii_lowercase();
        if let Some(pos) = low.find(marker) {
            let candidate = t[..pos].trim();
            if !candidate.is_empty() {
                t = candidate.to_string();
            }
        }
    }

    let cleaned_title = t.split_whitespace().collect::<Vec<_>>().join(" ");
    let final_title = if cleaned_title.is_empty() {
        raw_t.to_string()
    } else {
        cleaned_title
    };

    let mut a = raw_a.to_string();
    if let Some(stripped) = a
        .strip_suffix(" - Topic")
        .or_else(|| a.strip_suffix(" - topic"))
    {
        a = stripped.trim().to_string();
    }
    if let Some((first, _)) = a.split_once(',') {
        if !first.trim().is_empty() && a.len() > 28 {
            a = first.trim().to_string();
        }
    }
    let final_artist = if a.is_empty() {
        raw_a.to_string()
    } else {
        a
    };

    (final_title, final_artist)
}

/// Secondary fallback cleaner: strips edition/tempo modifiers such as `(slowed down)`,
/// `(sped up)`, `(reverb)`, `(remix)`, `(acoustic)`, and keeps only the primary artist.
pub fn strip_version_modifiers(title: &str, artist: &str) -> (String, String) {
    let (base_t, base_a) = clean_track_metadata(title, artist);
    let mut t = base_t;

    for (open, close) in [('(', ')'), ('[', ']')] {
        let mut out = String::with_capacity(t.len());
        let mut depth = 0usize;
        let mut start = 0usize;
        for (idx, ch) in t.char_indices() {
            if ch == open {
                if depth == 0 {
                    start = idx;
                }
                depth += 1;
            } else if ch == close && depth > 0 {
                depth -= 1;
                if depth == 0 {
                    let seg = t[start + open.len_utf8()..idx].to_ascii_lowercase();
                    let is_ver = seg.contains("slowed")
                        || seg.contains("sped up")
                        || seg.contains("speed up")
                        || seg.contains("reverb")
                        || seg.contains("remix")
                        || seg.contains("acoustic")
                        || seg.contains("version")
                        || seg.contains("nightcore")
                        || seg.contains("edit")
                        || seg.contains("instrumental");
                    if !is_ver {
                        out.push_str(&t[start..idx + ch.len_utf8()]);
                    }
                }
            } else if depth == 0 {
                out.push(ch);
            }
        }
        if depth > 0 {
            out.push_str(&t[start..]);
        }
        t = out;
    }

    let cleaned_t = t.split_whitespace().collect::<Vec<_>>().join(" ");
    let final_t = if cleaned_t.is_empty() {
        title.trim().to_string()
    } else {
        cleaned_t
    };

    let mut a = base_a;
    for sep in [",", " & ", " x ", " X ", " feat.", " feat ", " ft.", " ft "] {
        if let Some((first, _)) = a.split_once(sep) {
            let trimmed = first.trim();
            if !trimmed.is_empty() {
                a = trimmed.to_string();
            }
        }
    }
    let final_a = if a.is_empty() {
        artist.trim().to_string()
    } else {
        a
    };
    (final_t, final_a)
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
        .map(decode_html_entities);

    if let Some(lrc) = synced_raw {
        let lines = parse_lrc(lrc);
        if !lines.is_empty() {
            return Some(SyncedLyricsDto {
                found: true,
                synced: true,
                track_key: track_key.to_string(),
                lines,
                plain_text: plain_raw,
                provider: Some("lrclib".to_string()),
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
            provider: Some("lrclib".to_string()),
        });
    }

    None
}

fn has_track_number_prefix(raw: &str) -> bool {
    let trimmed = raw.trim_start();
    let digit_count = trimmed.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digit_count == 0 || digit_count > 3 {
        return false;
    }
    let rest = trimmed[digit_count..].trim_start();
    rest.starts_with('-') || rest.starts_with('.')
}

/// Scores all LRCLIB search candidates to pick the best synced match by title,
/// artist, album, duration proximity, and avoiding track-number-prefixed rips.
pub fn pick_best_lrclib_entry<'a>(
    items: &'a [serde_json::Value],
    title: &str,
    artist: &str,
    album: &str,
    duration_sec: f64,
) -> Option<&'a serde_json::Value> {
    let target_title = norm_ascii_words(title);
    let target_artist = norm_ascii_words(artist);
    let target_album = norm_ascii_words(album);

    let mut best: Option<(i32, &'a serde_json::Value)> = None;

    for item in items {
        let raw_track = item
            .get("trackName")
            .or_else(|| item.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let raw_artist = item
            .get("artistName")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let raw_album = item
            .get("albumName")
            .and_then(|v| v.as_str())
            .unwrap_or("");

        let has_synced = item
            .get("syncedLyrics")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        let has_plain = item
            .get("plainLyrics")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        if !has_synced && !has_plain {
            continue;
        }

        let norm_track = norm_ascii_words(raw_track);
        let norm_artist = norm_ascii_words(raw_artist);
        let norm_album = norm_ascii_words(raw_album);

        let mut score = 0i32;
        let mut title_matched = target_title.is_empty();
        if has_synced {
            score += 35;
        }
        if !target_title.is_empty() {
            if norm_track == target_title {
                score += 65;
                title_matched = true;
            } else if !norm_track.is_empty()
                && (norm_track.contains(&target_title) || target_title.contains(&norm_track))
            {
                score += 30;
                title_matched = true;
            }
        }
        if has_track_number_prefix(raw_track) {
            score -= 25;
        }
        if !target_artist.is_empty() {
            if norm_artist == target_artist {
                score += 45;
            } else if !norm_artist.is_empty()
                && (norm_artist.contains(&target_artist) || target_artist.contains(&norm_artist))
            {
                score += 28;
            } else if target_artist
                .split_whitespace()
                .any(|w| w.len() >= 3 && norm_artist.contains(w))
            {
                score += 12;
            }
        }
        if !target_album.is_empty()
            && !norm_album.is_empty()
            && (norm_album == target_album || norm_album.contains(&target_album))
        {
            score += 12;
        }
        if duration_sec.is_finite() && duration_sec > 5.0 {
            if let Some(dur) = item.get("duration").and_then(|v| v.as_f64()) {
                let diff = (dur - duration_sec).abs();
                if diff <= 1.5 {
                    score += 60;
                } else if diff <= 3.5 {
                    score += 35;
                } else if diff <= 7.0 {
                    score += 12;
                } else if diff > 25.0 {
                    score -= 75;
                } else if diff > 12.0 {
                    score -= 40;
                }
            }
        }

        if !target_title.is_empty() && (!title_matched || score < 45) {
            continue;
        }

        match best {
            Some((best_score, _)) if score <= best_score => {}
            _ => best = Some((score, item)),
        }
    }

    best.map(|(_, entry)| entry)
}

fn query_lrclib_pair_with<F>(
    title: &str,
    artist: &str,
    album: &str,
    duration_sec: f64,
    track_key: &str,
    mut get: F,
) -> Option<SyncedLyricsDto>
where
    F: FnMut(&str) -> Option<String>,
{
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

    let mut plain_fallback: Option<SyncedLyricsDto> = None;
    if let Some(body) = get(&query) {
        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&body) {
            if let Some(parsed) = parse_lrclib_entry(&json, track_key) {
                if parsed.synced {
                    return Some(parsed);
                }
                plain_fallback = Some(parsed);
            }
        }
    }

    if !title.is_empty() && !artist.is_empty() {
        let structured_path = format!(
            "/api/search?track_name={}&artist_name={}",
            url_encode(title),
            url_encode(artist)
        );
        if let Some(body) = get(&structured_path) {
            if let Ok(serde_json::Value::Array(items)) = serde_json::from_str(&body) {
                if let Some(best_item) =
                    pick_best_lrclib_entry(&items, title, artist, album, duration_sec)
                {
                    if let Some(parsed) = parse_lrclib_entry(best_item, track_key) {
                        if parsed.synced {
                            return Some(parsed);
                        }
                        if plain_fallback.is_none() {
                            plain_fallback = Some(parsed);
                        }
                    }
                }
            }
        }
    }

    let search_q = format!("{artist} {title}").trim().to_string();
    if !search_q.is_empty() {
        let search_path = format!("/api/search?q={}", url_encode(&search_q));
        if let Some(body) = get(&search_path) {
            if let Ok(serde_json::Value::Array(items)) = serde_json::from_str(&body) {
                if let Some(best_item) =
                    pick_best_lrclib_entry(&items, title, artist, album, duration_sec)
                {
                    if let Some(parsed) = parse_lrclib_entry(best_item, track_key) {
                        if parsed.synced {
                            return Some(parsed);
                        }
                        if plain_fallback.is_none() {
                            plain_fallback = Some(parsed);
                        }
                    }
                }
            }
        }
    }

    plain_fallback
}

fn query_lrclib_pair(
    title: &str,
    artist: &str,
    album: &str,
    duration_sec: f64,
    track_key: &str,
) -> Option<SyncedLyricsDto> {
    query_lrclib_pair_with(title, artist, album, duration_sec, track_key, |path| {
        winhttp_get_https_with_headers("lrclib.net", path, &[])
    })
}

pub fn fetch_lrclib(
    title: &str,
    artist: &str,
    album: &str,
    duration_sec: f64,
    track_key: &str,
) -> Option<SyncedLyricsDto> {
    let first = query_lrclib_pair(title, artist, album, duration_sec, track_key);
    if first.as_ref().is_some_and(|r| r.synced) {
        return first;
    }

    let (clean_t, clean_a) = clean_track_metadata(title, artist);
    let mut best = first;
    if clean_t != title || clean_a != artist {
        let second = query_lrclib_pair(&clean_t, &clean_a, "", duration_sec, track_key);
        if second.as_ref().is_some_and(|r| r.synced) {
            return second;
        }
        best = best.or(second);
    }

    let (base_t, base_a) = strip_version_modifiers(title, artist);
    if (base_t != title || base_a != artist) && (base_t != clean_t || base_a != clean_a) {
        let third = query_lrclib_pair(&base_t, &base_a, "", 0.0, track_key);
        if third.as_ref().is_some_and(|r| r.synced) {
            return third;
        }
        best = best.or(third);
    }

    best
}

pub(crate) fn norm_ascii_words(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if c.is_alphanumeric() {
            for lc in c.to_lowercase() {
                out.push(lc);
            }
        } else {
            out.push(' ');
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Scores a NetEase search result list and returns up to `limit` best matching song IDs.
pub fn pick_top_netease_song_ids(
    search_json: &str,
    title: &str,
    artist: &str,
    duration_sec: f64,
    limit: usize,
) -> Vec<u64> {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(search_json) else {
        return Vec::new();
    };
    let Some(songs) = val
        .get("result")
        .and_then(|r| r.get("songs"))
        .and_then(|s| s.as_array())
    else {
        return Vec::new();
    };
    let target_title = norm_ascii_words(title);
    let target_artist = norm_ascii_words(artist);

    let mut ranked: Vec<(i32, u64)> = Vec::new();
    for song in songs {
        let Some(id) = song.get("id").and_then(|v| v.as_u64()) else {
            continue;
        };
        let name = norm_ascii_words(song.get("name").and_then(|v| v.as_str()).unwrap_or(""));
        let artists_joined = song
            .get("artists")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|a| a.get("name").and_then(|n| n.as_str()))
                    .map(norm_ascii_words)
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .unwrap_or_default();

        let mut score = 0i32;
        let mut title_matched = target_title.is_empty();
        if !target_title.is_empty() {
            if name == target_title {
                score += 60;
                title_matched = true;
            } else if !name.is_empty()
                && (name.contains(&target_title) || target_title.contains(&name))
            {
                score += 32;
                title_matched = true;
            }
        }
        if !target_artist.is_empty() {
            if artists_joined.contains(&target_artist) || target_artist.contains(&artists_joined) {
                score += 45;
            } else if target_artist
                .split_whitespace()
                .any(|w| w.len() >= 3 && artists_joined.contains(w))
            {
                score += 18;
            }
        }
        if duration_sec.is_finite() && duration_sec > 5.0 {
            if let Some(dur_ms) = song.get("duration").and_then(|v| v.as_f64()) {
                let diff = (dur_ms / 1000.0 - duration_sec).abs();
                if diff <= 3.0 {
                    score += 24;
                } else if diff <= 8.0 {
                    score += 10;
                } else if diff > 25.0 {
                    score -= 18;
                }
            }
        }
        if !target_title.is_empty() && (!title_matched || score < 35) {
            continue;
        }
        ranked.push((score, id));
    }

    ranked.sort_by_key(|b| std::cmp::Reverse(b.0));
    ranked.into_iter().take(limit).map(|(_, id)| id).collect()
}

/// Scores a NetEase search result list and returns the best matching song ID.
pub fn pick_best_netease_song_id(
    search_json: &str,
    title: &str,
    artist: &str,
    duration_sec: f64,
) -> Option<u64> {
    pick_top_netease_song_ids(search_json, title, artist, duration_sec, 1)
        .into_iter()
        .next()
}

pub(crate) fn is_credit_line(text: &str) -> bool {
    let t = text.trim();
    let low = t.to_ascii_lowercase();
    t.starts_with("作词")
        || t.starts_with("作曲")
        || t.starts_with("编曲")
        || t.starts_with("制作人")
        || t.starts_with("混音")
        || t.starts_with("母带")
        || t.starts_with("监制")
        || low.starts_with("lyrics by:")
        || low.starts_with("lyrics by：")
        || low.starts_with("composed by:")
        || low.starts_with("composed by：")
        || low.starts_with("written by:")
        || low.starts_with("written by：")
        || low.starts_with("produced by:")
        || low.starts_with("produced by：")
}

fn is_netease_instrumental_placeholder(text: &str) -> bool {
    let t = text.trim();
    t == "纯音乐" || t.contains("纯音乐，请欣赏")
}

pub fn count_word_timed_lines(dto: &SyncedLyricsDto) -> usize {
    dto.lines.iter().filter(|l| !l.words.is_empty()).count()
}

/// Returns `true` when `candidate` is a valid YRC/word-timed upgrade over line-synced `current`.
pub fn should_upgrade_to_yrc(current: &SyncedLyricsDto, candidate: &SyncedLyricsDto) -> bool {
    current.synced
        && count_word_timed_lines(current) == 0
        && candidate.synced
        && count_word_timed_lines(candidate) >= 5
}

/// Parses a NetEase lyric endpoint JSON payload into a `SyncedLyricsDto`.
/// Prefers `yrc.lyric` (word-level timestamps) before falling back to `lrc.lyric`.
pub fn parse_netease_lyric_response(body: &str, track_key: &str) -> Option<SyncedLyricsDto> {
    let val: serde_json::Value = serde_json::from_str(body).ok()?;

    if let Some(yrc_raw) = val
        .get("yrc")
        .and_then(|o| o.get("lyric"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let mut yrc_lines = parse_netease_yrc(yrc_raw);
        yrc_lines
            .retain(|l| !is_credit_line(&l.text) && !is_netease_instrumental_placeholder(&l.text));
        if !yrc_lines.is_empty() {
            let plain = yrc_lines
                .iter()
                .map(|l| l.text.as_str())
                .collect::<Vec<_>>()
                .join("\n");
            return Some(SyncedLyricsDto {
                found: true,
                synced: true,
                track_key: track_key.to_string(),
                lines: yrc_lines,
                plain_text: Some(plain),
                provider: Some("netease".to_string()),
            });
        }
    }

    let lrc_raw = val
        .get("lrc")
        .and_then(|o| o.get("lyric"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;

    let mut lines = parse_lrc(lrc_raw);
    lines.retain(|l| !is_credit_line(&l.text) && !is_netease_instrumental_placeholder(&l.text));

    if !lines.is_empty() {
        let plain = lines
            .iter()
            .map(|l| l.text.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        return Some(SyncedLyricsDto {
            found: true,
            synced: true,
            track_key: track_key.to_string(),
            lines,
            plain_text: Some(plain),
            provider: Some("netease".to_string()),
        });
    }

    let plain_clean: String = lrc_raw
        .lines()
        .map(|s| decode_html_entities(s.trim()))
        .filter(|s| {
            !s.is_empty()
                && !s.starts_with('[')
                && !is_credit_line(s)
                && !is_netease_instrumental_placeholder(s)
        })
        .collect::<Vec<_>>()
        .join("\n");
    if !plain_clean.is_empty() {
        return Some(SyncedLyricsDto {
            found: true,
            synced: false,
            track_key: track_key.to_string(),
            lines: Vec::new(),
            plain_text: Some(plain_clean),
            provider: Some("netease".to_string()),
        });
    }

    None
}

fn query_netease_pair_with_timeout(
    title: &str,
    artist: &str,
    duration_sec: f64,
    track_key: &str,
    timeout_ms: u32,
) -> Option<SyncedLyricsDto> {
    let query_text = format!("{artist} {title}").trim().to_string();
    if query_text.is_empty() {
        return None;
    }
    let headers = [
        ("Referer", "https://music.163.com/"),
        (
            "User-Agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        ),
    ];
    let search_path = format!("/api/search/get?s={}&type=1&limit=5", url_encode(&query_text));
    let search_body =
        winhttp_get_https_with_timeout("music.163.com", &search_path, &headers, timeout_ms)?;
    let song_ids = pick_top_netease_song_ids(&search_body, title, artist, duration_sec, 2);
    let mut plain_fallback: Option<SyncedLyricsDto> = None;
    for song_id in song_ids {
        let lyric_path = format!("/api/song/lyric?id={song_id}&lv=1&tv=-1&yv=1");
        if let Some(lyric_body) =
            winhttp_get_https_with_timeout("music.163.com", &lyric_path, &headers, timeout_ms)
        {
            if let Some(parsed) = parse_netease_lyric_response(&lyric_body, track_key) {
                if parsed.synced {
                    return Some(parsed);
                }
                if plain_fallback.is_none() {
                    plain_fallback = Some(parsed);
                }
            }
        }
    }
    plain_fallback
}

fn fetch_netease_with_timeout(
    title: &str,
    artist: &str,
    duration_sec: f64,
    track_key: &str,
    timeout_ms: u32,
) -> Option<SyncedLyricsDto> {
    let (clean_t, clean_a) = clean_track_metadata(title, artist);
    let first = query_netease_pair_with_timeout(&clean_t, &clean_a, duration_sec, track_key, timeout_ms);
    if first.as_ref().is_some_and(|r| r.synced) {
        return first;
    }
    let (base_t, base_a) = strip_version_modifiers(title, artist);
    if base_t != clean_t || base_a != clean_a {
        let second =
            query_netease_pair_with_timeout(&base_t, &base_a, duration_sec, track_key, timeout_ms);
        if second.as_ref().is_some_and(|r| r.synced) {
            return second;
        }
        return first.or(second);
    }
    first
}

pub fn fetch_netease(
    title: &str,
    artist: &str,
    duration_sec: f64,
    track_key: &str,
) -> Option<SyncedLyricsDto> {
    fetch_netease_with_timeout(title, artist, duration_sec, track_key, 3200)
}

/// Parses a `lyrics.ovh` JSON payload into plain lyrics.
pub fn parse_lyrics_ovh_response(body: &str, track_key: &str) -> Option<SyncedLyricsDto> {
    let val: serde_json::Value = serde_json::from_str(body).ok()?;
    let raw = val.get("lyrics").and_then(|v| v.as_str())?;
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines: Vec<&str> = normalized.lines().collect();
    if let Some(first) = lines.first() {
        if first
            .trim()
            .to_ascii_lowercase()
            .starts_with("paroles de la chanson")
        {
            lines.remove(0);
        }
    }
    let cleaned = decode_html_entities(&lines.join("\n")).trim().to_string();
    if cleaned.is_empty() {
        return None;
    }
    Some(SyncedLyricsDto {
        found: true,
        synced: false,
        track_key: track_key.to_string(),
        lines: Vec::new(),
        plain_text: Some(cleaned),
        provider: Some("lyrics.ovh".to_string()),
    })
}

fn query_lyrics_ovh_pair(title: &str, artist: &str, track_key: &str) -> Option<SyncedLyricsDto> {
    if title.is_empty() || artist.is_empty() {
        return None;
    }
    let path = format!("/v1/{}/{}", url_encode(artist), url_encode(title));
    let body = winhttp_get_https_with_timeout("api.lyrics.ovh", &path, &[], 3200)?;
    parse_lyrics_ovh_response(&body, track_key)
}

pub fn fetch_lyrics_ovh(title: &str, artist: &str, track_key: &str) -> Option<SyncedLyricsDto> {
    if let Some(res) = query_lyrics_ovh_pair(title, artist, track_key) {
        return Some(res);
    }
    let (clean_t, clean_a) = clean_track_metadata(title, artist);
    if clean_t != title || clean_a != artist {
        if let Some(res) = query_lyrics_ovh_pair(&clean_t, &clean_a, track_key) {
            return Some(res);
        }
    }
    let (base_t, base_a) = strip_version_modifiers(title, artist);
    if base_t != clean_t || base_a != clean_a {
        if let Some(res) = query_lyrics_ovh_pair(&base_t, &base_a, track_key) {
            return Some(res);
        }
    }
    // Canonical suggest fallback when direct /v1/{artist}/{title} misses
    let suggest_q = format!("{base_a} {base_t}").trim().to_string();
    if !suggest_q.is_empty() {
        let suggest_path = format!("/suggest/{}", url_encode(&suggest_q));
        if let Some(body) =
            winhttp_get_https_with_timeout("api.lyrics.ovh", &suggest_path, &[], 3200)
        {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&body) {
                if let Some(first) = val
                    .get("data")
                    .and_then(|d| d.as_array())
                    .and_then(|arr| arr.first())
                {
                    let s_title = first
                        .get("title_short")
                        .or_else(|| first.get("title"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    let s_artist = first
                        .get("artist")
                        .and_then(|a| a.get("name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    if !s_title.is_empty() && !s_artist.is_empty() {
                        return query_lyrics_ovh_pair(s_title, s_artist, track_key);
                    }
                }
            }
        }
    }
    None
}

pub fn fetch_lyrics_for_provider(
    title: &str,
    artist: &str,
    album: &str,
    duration_sec: f64,
    track_key: &str,
    provider: LyricsProvider,
) -> SyncedLyricsDto {
    match provider {
        LyricsProvider::Lrclib => fetch_lrclib(title, artist, album, duration_sec, track_key)
            .unwrap_or_else(|| SyncedLyricsDto::not_found(track_key.to_string())),
        LyricsProvider::Netease => fetch_netease(title, artist, duration_sec, track_key)
            .unwrap_or_else(|| SyncedLyricsDto::not_found(track_key.to_string())),
        LyricsProvider::Kugou => fetch_kugou(title, artist, duration_sec, track_key)
            .unwrap_or_else(|| SyncedLyricsDto::not_found(track_key.to_string())),
        LyricsProvider::Kuwo => fetch_kuwo(title, artist, duration_sec, track_key)
            .unwrap_or_else(|| SyncedLyricsDto::not_found(track_key.to_string())),
        LyricsProvider::LyricsOvh => fetch_lyrics_ovh(title, artist, track_key)
            .unwrap_or_else(|| SyncedLyricsDto::not_found(track_key.to_string())),
        LyricsProvider::Auto => {
            let mut plain_fallback: Option<SyncedLyricsDto> = None;
            let mut netease_tried = false;

            let maybe_upgrade_yrc = |res: SyncedLyricsDto, tried: &mut bool| -> SyncedLyricsDto {
                if *tried || count_word_timed_lines(&res) > 0 {
                    return res;
                }
                *tried = true;
                if let Some(ne) = fetch_netease_with_timeout(title, artist, duration_sec, track_key, 2400) {
                    if should_upgrade_to_yrc(&res, &ne) {
                        return ne;
                    }
                }
                res
            };

            if let Some(res) = fetch_lrclib(title, artist, album, duration_sec, track_key) {
                if res.synced {
                    return maybe_upgrade_yrc(res, &mut netease_tried);
                }
                plain_fallback = Some(res);
            }

            if !netease_tried {
                netease_tried = true;
                if let Some(res) = fetch_netease(title, artist, duration_sec, track_key) {
                    if res.synced {
                        return res;
                    }
                    if plain_fallback.is_none() {
                        plain_fallback = Some(res);
                    }
                }
            }

            if let Some(res) = fetch_kugou(title, artist, duration_sec, track_key) {
                if res.synced {
                    return maybe_upgrade_yrc(res, &mut netease_tried);
                }
                if plain_fallback.is_none() {
                    plain_fallback = Some(res);
                }
            }

            if let Some(res) = fetch_kuwo(title, artist, duration_sec, track_key) {
                if res.synced {
                    return maybe_upgrade_yrc(res, &mut netease_tried);
                }
                if plain_fallback.is_none() {
                    plain_fallback = Some(res);
                }
            }

            if let Some(plain) = plain_fallback {
                return plain;
            }

            fetch_lyrics_ovh(title, artist, track_key)
                .unwrap_or_else(|| SyncedLyricsDto::not_found(track_key.to_string()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_youtube_and_streaming_track_metadata() {
        let (t1, a1) = clean_track_metadata("Blinding Lights (Official Video) [4K]", "The Weeknd - Topic");
        assert_eq!(t1, "Blinding Lights");
        assert_eq!(a1, "The Weeknd");

        let (t2, a2) = clean_track_metadata("Song Name (feat. Someone) - Remastered 2020", "Artist");
        assert_eq!(t2, "Song Name");
        assert_eq!(a2, "Artist");

        let (t3, _) = clean_track_metadata("Time (Pt. 2)", "Pink Floyd");
        assert_eq!(t3, "Time (Pt. 2)");
    }

    #[test]
    fn parses_netease_search_and_lrc_response() {
        let search = r#"{
            "result": {
                "songs": [
                    {"id": 111, "name": "Other Song", "duration": 180000, "artists": [{"name": "Random"}]},
                    {"id": 222, "name": "Blinding Lights", "duration": 200040, "artists": [{"name": "The Weeknd"}]}
                ]
            }
        }"#;
        let id = pick_best_netease_song_id(search, "Blinding Lights", "The Weeknd", 200.0);
        assert_eq!(id, Some(222));

        let lyric_body = r#"{
            "lrc": {
                "lyric": "[00:00.000] 作词 : Abel Tesfaye\n[00:13.200]Yeah, I've been tryna call\n[00:17.500]I've been on my own for long enough\n"
            }
        }"#;
        let parsed = parse_netease_lyric_response(lyric_body, "the weeknd::blinding lights")
            .expect("netease lyric should parse");
        assert!(parsed.found);
        assert!(parsed.synced);
        assert_eq!(parsed.provider.as_deref(), Some("netease"));
        assert_eq!(parsed.lines.len(), 2);
        assert_eq!(parsed.lines[0].text, "Yeah, I've been tryna call");
    }

    #[test]
    fn parses_lyrics_ovh_and_strips_french_header() {
        let body = "{\"lyrics\":\"Paroles de la chanson Test par Artist\\r\\nLine one\\r\\nLine two\\r\\n\"}";
        let parsed = parse_lyrics_ovh_response(body, "artist::test").expect("ovh should parse");
        assert!(parsed.found);
        assert!(!parsed.synced);
        assert_eq!(parsed.provider.as_deref(), Some("lyrics.ovh"));
        assert_eq!(parsed.plain_text.as_deref(), Some("Line one\nLine two"));
    }

    #[test]
    fn resolves_provider_strings() {
        assert_eq!(LyricsProvider::from_str_opt(None), LyricsProvider::Auto);
        assert_eq!(LyricsProvider::from_str_opt(Some("lrclib")), LyricsProvider::Lrclib);
        assert_eq!(LyricsProvider::from_str_opt(Some("netease")), LyricsProvider::Netease);
        assert_eq!(LyricsProvider::from_str_opt(Some("kugou")), LyricsProvider::Kugou);
        assert_eq!(LyricsProvider::from_str_opt(Some("kuwo")), LyricsProvider::Kuwo);
        assert_eq!(LyricsProvider::from_str_opt(Some("lyrics.ovh")), LyricsProvider::LyricsOvh);
        assert_eq!(LyricsProvider::from_str_opt(Some("unknown")), LyricsProvider::Auto);
    }

    #[test]
    fn strips_version_modifiers_for_fallback_queries() {
        let (t, a) = strip_version_modifiers("LEGACY (slowed down) (feat. PIXY)", "Yandel, LATIN MAFIA");
        assert_eq!(t, "LEGACY");
        assert_eq!(a, "Yandel");
    }

    #[test]
    fn ranks_lrclib_entries_to_avoid_track_number_rips_and_duration_mismatch() {
        let items: Vec<serde_json::Value> = serde_json::from_str(r#"[
            {
                "id": 1,
                "trackName": "03 - Sade - I Couldn't Love You More",
                "artistName": "Sade",
                "albumName": "Love Deluxe",
                "duration": 229.358,
                "syncedLyrics": "[00:00.07] Bad rip"
            },
            {
                "id": 2,
                "trackName": "I Couldn't Love You More",
                "artistName": "Sade",
                "albumName": "Love Deluxe",
                "duration": 227.2,
                "syncedLyrics": "[00:07.65] Exact match"
            },
            {
                "id": 3,
                "trackName": "I Couldn't Love You More",
                "artistName": "Sade",
                "albumName": "Live",
                "duration": 265.0,
                "syncedLyrics": "[00:15.00] Live version"
            }
        ]"#).expect("valid test json");
        let picked = pick_best_lrclib_entry(
            &items,
            "I Couldn't Love You More",
            "Sade",
            "Love Deluxe",
            227.0,
        )
        .expect("should pick best entry");
        assert_eq!(picked.get("id").and_then(|v| v.as_u64()), Some(2));
    }

    #[test]
    fn rejects_unrelated_lrclib_and_netease_candidates() {
        let lrclib_items: Vec<serde_json::Value> = serde_json::from_str(
            r#"[{"id": 9, "trackName": "Completely Different", "artistName": "The Weeknd", "duration": 200.0, "syncedLyrics": "[00:01.00]Nope"}]"#,
        )
        .unwrap();
        assert!(pick_best_lrclib_entry(&lrclib_items, "Blinding Lights", "The Weeknd", "", 200.0).is_none());

        let netease_json = r#"{"result":{"songs":[{"id": 42, "name": "Totally Unrelated", "duration": 200000, "artists": [{"name": "The Weeknd"}]}]}}"#;
        assert!(pick_top_netease_song_ids(netease_json, "Blinding Lights", "The Weeknd", 200.0, 2).is_empty());
    }

    #[test]
    fn lrclib_plain_get_falls_through_to_synced_search() {
        let res = query_lrclib_pair_with("My Song", "My Artist", "", 180.0, "my artist::my song", |path| {
            if path.starts_with("/api/get?") {
                Some(r#"{"plainLyrics":"Plain line only"}"#.to_string())
            } else {
                Some(
                    r#"[{"trackName":"My Song","artistName":"My Artist","duration":180.0,"syncedLyrics":"[00:05.00]Synced line"}]"#
                        .to_string(),
                )
            }
        })
        .expect("should return synced search hit");
        assert!(res.synced);
        assert_eq!(res.lines[0].text, "Synced line");
    }

    #[test]
    fn norm_ascii_words_folds_unicode_case() {
        assert_eq!(norm_ascii_words("Árbol Café Ñandú"), "árbol café ñandú");
        assert_eq!(norm_ascii_words("MÜNCHEN"), "münchen");
    }

    #[test]
    fn filters_netease_instrumental_placeholder() {
        let body = r#"{"lrc":{"lyric":"[00:00.00]纯音乐，请欣赏"}}"#;
        assert!(parse_netease_lyric_response(body, "a::b").is_none());

        let body2 = r#"{"lrc":{"lyric":"纯音乐"}}"#;
        assert!(parse_netease_lyric_response(body2, "a::b").is_none());
    }

    #[test]
    fn netease_yrc_preferred_and_upgrade_decision_requires_five_word_lines() {
        let body = r#"{
            "yrc": {
                "lyric": "[1000,500](1000,200,0)One (1200,300,0)two\n[2000,500](2000,200,0)Three (2200,300,0)four\n[3000,500](3000,200,0)Five (3200,300,0)six\n[4000,500](4000,200,0)Seven (4200,300,0)eight\n[5000,500](5000,200,0)Nine (5200,300,0)ten"
            },
            "lrc": {
                "lyric": "[00:01.00]Fallback plain line"
            }
        }"#;
        let yrc_dto = parse_netease_lyric_response(body, "a::b").expect("yrc should parse");
        assert_eq!(count_word_timed_lines(&yrc_dto), 5);
        assert_eq!(yrc_dto.lines[0].text, "One two");

        let line_only = SyncedLyricsDto {
            found: true,
            synced: true,
            track_key: "a::b".to_string(),
            lines: parse_lrc("[00:01.00]Fallback plain line"),
            plain_text: Some("Fallback plain line".to_string()),
            provider: Some("lrclib".to_string()),
        };
        assert!(should_upgrade_to_yrc(&line_only, &yrc_dto));

        // Fewer than 5 word-timed lines must not trigger upgrade
        let mut short_yrc = yrc_dto.clone();
        short_yrc.lines.truncate(4);
        assert!(!should_upgrade_to_yrc(&line_only, &short_yrc));

        // Already word-timed current lyrics should not be replaced
        assert!(!should_upgrade_to_yrc(&yrc_dto, &yrc_dto));
    }
}
