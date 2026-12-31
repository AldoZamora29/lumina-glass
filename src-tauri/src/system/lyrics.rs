use crate::system::lyrics_providers::{fetch_lyrics_for_provider, LyricsProvider};
use serde::Serialize;
use std::sync::Mutex;

const MAX_CACHE_ENTRIES: usize = 36;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LyricWordDto {
    pub time_sec: f64,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LyricLineDto {
    pub time_sec: f64,
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub words: Vec<LyricWordDto>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncedLyricsDto {
    pub found: bool,
    pub synced: bool,
    pub track_key: String,
    pub lines: Vec<LyricLineDto>,
    pub plain_text: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
}

impl SyncedLyricsDto {
    pub fn not_found(track_key: String) -> Self {
        Self {
            found: false,
            synced: false,
            track_key,
            lines: Vec::new(),
            plain_text: None,
            provider: None,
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

fn parse_lrc_offset_ms(tag: &str) -> Option<f64> {
    let (key, val) = tag.split_once(':')?;
    if !key.trim().eq_ignore_ascii_case("offset") {
        return None;
    }
    let ms: f64 = val.trim().parse().ok()?;
    ms.is_finite().then_some(ms)
}

/// Parses Enhanced LRC inline word tags (`<mm:ss.xx>word` / `<mm:ss.xxx>word`)
/// into `(clean_text, words)`. Returns an empty `words` vec for plain LRC lines.
fn parse_enhanced_words(raw: &str) -> (String, Vec<LyricWordDto>) {
    if !raw.contains('<') || !raw.contains('>') {
        return (raw.trim().to_string(), Vec::new());
    }
    let mut clean = String::with_capacity(raw.len());
    let mut words: Vec<LyricWordDto> = Vec::new();
    let mut rest = raw;
    let mut pending_time: Option<f64> = None;

    while let Some(open_idx) = rest.find('<') {
        let before = &rest[..open_idx];
        let after_open = &rest[open_idx + 1..];
        let Some(close_idx) = after_open.find('>') else {
            break;
        };
        let inside = &after_open[..close_idx];
        if let Some(t) = parse_lrc_timestamp(inside) {
            if !before.is_empty() {
                clean.push_str(before);
                let token = before.trim();
                if !token.is_empty() {
                    if let Some(prev_t) = pending_time.take() {
                        words.push(LyricWordDto {
                            time_sec: prev_t,
                            text: token.to_string(),
                        });
                    }
                }
            }
            pending_time = Some(t);
            rest = &after_open[close_idx + 1..];
        } else {
            clean.push_str(&rest[..open_idx + 1 + close_idx + 1]);
            rest = &after_open[close_idx + 1..];
        }
    }

    if !rest.is_empty() {
        clean.push_str(rest);
        let token = rest.trim();
        if !token.is_empty() {
            if let Some(prev_t) = pending_time.take() {
                words.push(LyricWordDto {
                    time_sec: prev_t,
                    text: token.to_string(),
                });
            }
        }
    }

    let normalized_clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    (normalized_clean, words)
}

fn decode_html_entities_once(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp_idx) = rest.find('&') {
        out.push_str(&rest[..amp_idx]);
        let after_amp = &rest[amp_idx + 1..];
        if let Some(semi_idx) = after_amp.find(';').filter(|&i| i > 0 && i <= 10) {
            let entity = &after_amp[..semi_idx];
            let decoded_str: Option<&str> = match entity {
                "apos" => Some("'"),
                "quot" => Some("\""),
                "amp" => Some("&"),
                "lt" => Some("<"),
                "gt" => Some(">"),
                "nbsp" => Some(" "),
                "lsquo" | "rsquo" => Some("'"),
                "ldquo" | "rdquo" => Some("\""),
                "ndash" => Some("–"),
                "mdash" => Some("—"),
                "hellip" => Some("…"),
                _ => None,
            };
            if let Some(s) = decoded_str {
                out.push_str(s);
                rest = &after_amp[semi_idx + 1..];
                continue;
            }
            if let Some(num) = entity.strip_prefix("#x").or_else(|| entity.strip_prefix("#X")) {
                if let Ok(code) = u32::from_str_radix(num, 16) {
                    if let Some(ch) = char::from_u32(code) {
                        out.push(ch);
                        rest = &after_amp[semi_idx + 1..];
                        continue;
                    }
                }
            } else if let Some(num) = entity.strip_prefix('#') {
                if let Ok(code) = num.parse::<u32>() {
                    if let Some(ch) = char::from_u32(code) {
                        out.push(ch);
                        rest = &after_amp[semi_idx + 1..];
                        continue;
                    }
                }
            }
        }
        out.push('&');
        rest = after_amp;
    }
    out.push_str(rest);
    out
}

/// Decodes common HTML named/numeric entities (up to 2 passes for double-encoded `&amp;apos;`).
pub fn decode_html_entities(input: &str) -> String {
    let first = decode_html_entities_once(input);
    if first.contains('&') && first != input {
        decode_html_entities_once(&first)
    } else {
        first
    }
}

/// Parses an LRC string into sorted `LyricLineDto` entries.
/// Supports `[mm:ss.xx]`, `[mm:ss.xxx]`, multi-timestamp lines (`[00:12.00][01:02.50]Chorus`),
/// Enhanced LRC word tags (`<00:12.50>word`), LRC `[offset:N]` tags (milliseconds),
/// and normalizes non-breaking spaces (`\u{00A0}`) to standard ASCII spaces.
pub fn parse_lrc(lrc: &str) -> Vec<LyricLineDto> {
    let mut lines = Vec::new();
    let mut offset_ms = 0.0_f64;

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
            } else if let Some(ms) = parse_lrc_offset_ms(inside) {
                offset_ms = ms;
                timestamps.clear();
                rest = "";
                break;
            } else {
                // Metadata tag like [ar:Artist] or [ti:Title]
                timestamps.clear();
                rest = "";
                break;
            }
        }

        let normalized = decode_html_entities(&rest.replace('\u{00A0}', " "));
        let (text, words) = parse_enhanced_words(&normalized);
        if timestamps.is_empty() || text.is_empty() {
            continue;
        }
        for time_sec in timestamps {
            lines.push(LyricLineDto {
                time_sec,
                text: text.clone(),
                words: words.clone(),
            });
        }
    }

    if offset_ms != 0.0 {
        let shift_sec = offset_ms / 1000.0;
        for line in &mut lines {
            // Standard LRC spec: +offset displays lyrics earlier (subtract shift), -offset later.
            line.time_sec = (line.time_sec - shift_sec).max(0.0);
            for w in &mut line.words {
                w.time_sec = (w.time_sec - shift_sec).max(0.0);
            }
        }
    }

    lines.sort_by(|a, b| a.time_sec.total_cmp(&b.time_sec));
    lines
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
        preferred_provider: Option<&str>,
    ) -> SyncedLyricsDto {
        let clean_title = title.trim();
        let clean_artist = artist.trim();
        let clean_album = album.trim();
        let provider = LyricsProvider::from_str_opt(preferred_provider);
        let track_key = format!(
            "{}::{}",
            clean_artist.to_ascii_lowercase(),
            clean_title.to_ascii_lowercase()
        );
        let cache_key = format!("{track_key}::{}", provider.as_str());

        if clean_title.is_empty() {
            return SyncedLyricsDto::not_found(track_key);
        }

        {
            let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(pos) = guard.iter().position(|(k, _)| k == &cache_key) {
                let item = guard.remove(pos);
                let result = item.1.clone();
                guard.push(item);
                return result;
            }
        }

        let fetched = fetch_lyrics_for_provider(
            clean_title,
            clean_artist,
            clean_album,
            duration_sec,
            &track_key,
            provider,
        );

        {
            let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            guard.retain(|(k, _)| k != &cache_key);
            if guard.len() >= MAX_CACHE_ENTRIES {
                guard.remove(0);
            }
            guard.push((cache_key, fetched.clone()));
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

    #[test]
    fn parse_lrc_applies_offset_and_normalizes_nbsp() {
        let plus = "[offset:+500]\n[00:00.20]Early\u{00A0}word\n[00:10.00]Next\u{00A0}line";
        let p = parse_lrc(plus);
        assert_eq!(p.len(), 2);
        assert!((p[0].time_sec - 0.0).abs() < 1e-6);
        assert_eq!(p[0].text, "Early word");
        assert!((p[1].time_sec - 9.5).abs() < 1e-6);
        assert_eq!(p[1].text, "Next line");

        let minus = "[offset:-250]\n[00:10.00]Delayed";
        let m = parse_lrc(minus);
        assert!((m[0].time_sec - 10.25).abs() < 1e-6);
    }

    #[test]
    fn parse_lrc_supports_enhanced_word_timestamps_and_offset() {
        let sample = "[offset:+200]\n[00:10.00]<00:10.00>Hello <00:10.50>bright <00:11.25>world";
        let parsed = parse_lrc(sample);
        assert_eq!(parsed.len(), 1);
        assert!((parsed[0].time_sec - 9.8).abs() < 1e-6);
        assert_eq!(parsed[0].text, "Hello bright world");
        assert_eq!(parsed[0].words.len(), 3);
        assert_eq!(parsed[0].words[0].text, "Hello");
        assert!((parsed[0].words[0].time_sec - 9.8).abs() < 1e-6);
        assert_eq!(parsed[0].words[1].text, "bright");
        assert!((parsed[0].words[1].time_sec - 10.3).abs() < 1e-6);
        assert_eq!(parsed[0].words[2].text, "world");
        assert!((parsed[0].words[2].time_sec - 11.05).abs() < 1e-6);
    }

    #[test]
    fn decode_html_entities_handles_named_numeric_and_double_encoded() {
        assert_eq!(decode_html_entities("And I&apos;m awe"), "And I'm awe");
        assert_eq!(
            decode_html_entities("A face like you&apos;ve never seen"),
            "A face like you've never seen"
        );
        assert_eq!(
            decode_html_entities("&amp;quot;Hi&#x27;s&#39;"),
            "\"Hi's'"
        );
    }
}
