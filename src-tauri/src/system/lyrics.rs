use crate::system::lyrics_providers::{fetch_lyrics_for_provider, LyricsProvider};
use serde::Serialize;
use std::sync::Mutex;

const MAX_CACHE_ENTRIES: usize = 36;
const NOT_FOUND_TTL: std::time::Duration = std::time::Duration::from_secs(20);

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LyricWordDto {
    pub time_sec: f64,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_sec: Option<f64>,
    #[serde(default)]
    pub join_prev: bool,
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
fn parse_enhanced_words(raw: &str, line_time_sec: f64) -> (String, Vec<LyricWordDto>) {
    if !raw.contains('<') || !raw.contains('>') {
        return (raw.trim().to_string(), Vec::new());
    }
    let mut clean = String::with_capacity(raw.len());
    let mut words: Vec<LyricWordDto> = Vec::new();
    let mut rest = raw;
    let mut pending_time: Option<f64> = Some(line_time_sec);
    let mut saw_word_tag = false;

    let emit_segment = |segment: &str, time: f64, out: &mut Vec<LyricWordDto>| {
        for token in segment.split_whitespace() {
            out.push(LyricWordDto {
                time_sec: time,
                text: token.to_string(),
                duration_sec: None,
                join_prev: false,
            });
        }
    };

    while let Some(open_idx) = rest.find('<') {
        let before = &rest[..open_idx];
        let after_open = &rest[open_idx + 1..];
        let Some(close_idx) = after_open.find('>') else {
            break;
        };
        let inside = &after_open[..close_idx];
        if let Some(t) = parse_lrc_timestamp(inside) {
            saw_word_tag = true;
            if !before.is_empty() {
                clean.push_str(before);
                if let Some(prev_t) = pending_time.take() {
                    emit_segment(before, prev_t, &mut words);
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
        if let Some(prev_t) = pending_time.take() {
            emit_segment(rest, prev_t, &mut words);
        }
    }

    let normalized_clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    if !saw_word_tag {
        return (normalized_clean, Vec::new());
    }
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
                "aacute" => Some("á"),
                "Aacute" => Some("Á"),
                "eacute" => Some("é"),
                "Eacute" => Some("É"),
                "iacute" => Some("í"),
                "Iacute" => Some("Í"),
                "oacute" => Some("ó"),
                "Oacute" => Some("Ó"),
                "uacute" => Some("ú"),
                "Uacute" => Some("Ú"),
                "ntilde" => Some("ñ"),
                "Ntilde" => Some("Ñ"),
                "uuml" => Some("ü"),
                "Uuml" => Some("Ü"),
                "ccedil" => Some("ç"),
                "Ccedil" => Some("Ç"),
                "iexcl" => Some("¡"),
                "iquest" => Some("¿"),
                "agrave" => Some("à"),
                "egrave" => Some("è"),
                "ograve" => Some("ò"),
                "ugrave" => Some("ù"),
                "acirc" => Some("â"),
                "ecirc" => Some("ê"),
                "icirc" => Some("î"),
                "ocirc" => Some("ô"),
                "ucirc" => Some("û"),
                "lsquo" | "rsquo" => Some("'"),
                "ldquo" | "rdquo" => Some("\""),
                "ndash" => Some("–"),
                "mdash" => Some("—"),
                "hellip" => Some("…"),
                other if other.eq_ignore_ascii_case("apos") => Some("'"),
                other if other.eq_ignore_ascii_case("quot") => Some("\""),
                other if other.eq_ignore_ascii_case("amp") => Some("&"),
                other if other.eq_ignore_ascii_case("lt") => Some("<"),
                other if other.eq_ignore_ascii_case("gt") => Some(">"),
                other if other.eq_ignore_ascii_case("nbsp") => Some(" "),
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
            } else if timestamps.is_empty() {
                // Metadata tag like [ar:Artist] or [ti:Title]
                timestamps.clear();
                rest = "";
                break;
            } else {
                // Bracketed label after timestamp (e.g. [00:12.00][Chorus] Hello)
                break;
            }
        }

        let normalized = decode_html_entities(&rest.replace('\u{00A0}', " "));
        let first_ts = timestamps.first().copied().unwrap_or(0.0);
        let (text, words) = parse_enhanced_words(&normalized, first_ts);
        if timestamps.is_empty() || text.is_empty() {
            continue;
        }
        for time_sec in timestamps {
            let delta = time_sec - first_ts;
            let shifted_words = if delta == 0.0 || words.is_empty() {
                words.clone()
            } else {
                words
                    .iter()
                    .map(|w| LyricWordDto {
                        time_sec: (w.time_sec + delta).max(0.0),
                        text: w.text.clone(),
                        duration_sec: w.duration_sec,
                        join_prev: w.join_prev,
                    })
                    .collect()
            };
            lines.push(LyricLineDto {
                time_sec,
                text: text.clone(),
                words: shifted_words,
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

fn is_yrc_join_punctuation(text: &str) -> bool {
    matches!(
        text.chars().next(),
        Some(',' | '.' | '!' | '?' | ';' | ':' | ')')
    )
}

/// Parses NetEase YRC word-level lyrics (`[lineStartMs,lineDurMs](wordStartMs,wordDurMs,0)token...`)
/// into sorted `LyricLineDto` entries with `duration_sec` and `join_prev` preserved.
pub fn parse_netease_yrc(yrc: &str) -> Vec<LyricLineDto> {
    let mut lines = Vec::new();

    for raw_line in yrc.lines() {
        let trimmed = raw_line.trim();
        if !trimmed.starts_with('[') {
            continue;
        }
        let Some(close_bracket) = trimmed.find(']') else {
            continue;
        };
        let header = &trimmed[1..close_bracket];
        let Some((line_start_str, _line_dur_str)) = header.split_once(',') else {
            continue;
        };
        let Ok(line_start_ms) = line_start_str.trim().parse::<f64>() else {
            continue;
        };
        if !line_start_ms.is_finite() || line_start_ms < 0.0 {
            continue;
        }

        let mut rest = &trimmed[close_bracket + 1..];
        let mut words: Vec<LyricWordDto> = Vec::new();
        let mut prev_ended_with_ws = true;

        while let Some(open_paren) = rest.find('(') {
            let after_open = &rest[open_paren + 1..];
            let Some(close_paren) = after_open.find(')') else {
                break;
            };
            let meta = &after_open[..close_paren];
            let mut parts = meta.split(',');
            let Some(w_start_ms) = parts.next().and_then(|s| s.trim().parse::<f64>().ok()) else {
                rest = &after_open[close_paren + 1..];
                continue;
            };
            let w_dur_ms = parts.next().and_then(|s| s.trim().parse::<f64>().ok());

            let content_start = &after_open[close_paren + 1..];
            let next_paren = content_start.find('(').unwrap_or(content_start.len());
            let raw_token = decode_html_entities(&content_start[..next_paren].replace('\u{00A0}', " "));
            rest = &content_start[next_paren..];

            let had_leading_ws = raw_token.chars().next().is_some_and(char::is_whitespace);
            let had_trailing_ws = raw_token.chars().next_back().is_some_and(char::is_whitespace);
            let display_text = raw_token.trim();

            if display_text.is_empty() {
                if had_leading_ws || had_trailing_ws {
                    prev_ended_with_ws = true;
                }
                continue;
            }

            let join_prev = !words.is_empty()
                && (is_yrc_join_punctuation(display_text)
                    || (!prev_ended_with_ws && !had_leading_ws));

            words.push(LyricWordDto {
                time_sec: (w_start_ms / 1000.0).max(0.0),
                text: display_text.to_string(),
                duration_sec: w_dur_ms.filter(|d| d.is_finite() && *d >= 0.0).map(|d| d / 1000.0),
                join_prev,
            });
            prev_ended_with_ws = had_trailing_ws;
        }

        if words.is_empty() {
            continue;
        }

        let mut text = String::new();
        for (i, w) in words.iter().enumerate() {
            if i > 0 && !w.join_prev {
                text.push(' ');
            }
            text.push_str(&w.text);
        }
        let text = text.trim().to_string();
        if text.is_empty() {
            continue;
        }

        lines.push(LyricLineDto {
            time_sec: line_start_ms / 1000.0,
            text,
            words,
        });
    }

    lines.sort_by(|a, b| a.time_sec.total_cmp(&b.time_sec));
    lines
}

pub struct LyricsCache {
    entries: Mutex<Vec<(String, std::time::Instant, SyncedLyricsDto)>>,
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
        self.get_or_fetch_with(
            title,
            artist,
            album,
            duration_sec,
            preferred_provider,
            fetch_lyrics_for_provider,
        )
    }

    fn get_or_fetch_with<F>(
        &self,
        title: &str,
        artist: &str,
        album: &str,
        duration_sec: f64,
        preferred_provider: Option<&str>,
        fetcher: F,
    ) -> SyncedLyricsDto
    where
        F: FnOnce(&str, &str, &str, f64, &str, LyricsProvider) -> SyncedLyricsDto,
    {
        let clean_title = title.trim();
        let clean_artist = artist.trim();
        let clean_album = album.trim();
        let provider = LyricsProvider::from_str_opt(preferred_provider);
        let track_key = format!(
            "{}::{}",
            clean_artist.to_lowercase(),
            clean_title.to_lowercase()
        );
        let dur_bucket = if duration_sec.is_finite() && duration_sec > 1.0 {
            (duration_sec.round() as u64) / 2
        } else {
            0
        };
        let cache_key = format!("{track_key}::{}::{dur_bucket}", provider.as_str());

        if clean_title.is_empty() {
            return SyncedLyricsDto::not_found(track_key);
        }

        let now = std::time::Instant::now();
        {
            let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            guard.retain(|(_, ts, dto)| dto.found || now.duration_since(*ts) < NOT_FOUND_TTL);
            if let Some(pos) = guard.iter().position(|(k, _, _)| k == &cache_key) {
                let item = guard.remove(pos);
                let result = item.2.clone();
                guard.push(item);
                return result;
            }
        }

        let fetched = fetcher(
            clean_title,
            clean_artist,
            clean_album,
            duration_sec,
            &track_key,
            provider,
        );

        let inserted_at = std::time::Instant::now();
        {
            let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            guard.retain(|(k, ts, dto)| {
                k != &cache_key && (dto.found || inserted_at.duration_since(*ts) < NOT_FOUND_TTL)
            });
            if guard.len() >= MAX_CACHE_ENTRIES {
                guard.remove(0);
            }
            guard.push((cache_key, inserted_at, fetched.clone()));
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
        assert_eq!(
            decode_html_entities("&iexcl;Caf&eacute; con ni&ntilde;o &uuml; &ccedil; &Aacute;rbol&iquest;"),
            "¡Café con niño ü ç Árbol¿"
        );
        assert_eq!(decode_html_entities("&APOS;&QUOT;&AMP;&LT;&GT;&NBSP;"), "'\"&<> ");
    }

    #[test]
    fn parse_lrc_keeps_leading_enhanced_words_and_bracket_labels_and_shifts_multi_ts() {
        let leading = parse_lrc("[00:10.00]Oh yeah <00:10.50>baby <00:11.00>now");
        assert_eq!(leading.len(), 1);
        assert_eq!(leading[0].text, "Oh yeah baby now");
        assert_eq!(leading[0].words.len(), 4);
        assert_eq!(leading[0].words[0].text, "Oh");
        assert!((leading[0].words[0].time_sec - 10.0).abs() < 1e-6);
        assert_eq!(leading[0].words[1].text, "yeah");
        assert!((leading[0].words[1].time_sec - 10.0).abs() < 1e-6);
        assert_eq!(leading[0].words[2].text, "baby");
        assert!((leading[0].words[2].time_sec - 10.5).abs() < 1e-6);

        let chorus = parse_lrc("[00:12.00][Chorus] Hello");
        assert_eq!(chorus.len(), 1);
        assert!((chorus[0].time_sec - 12.0).abs() < 1e-6);
        assert_eq!(chorus[0].text, "[Chorus] Hello");

        let multi = parse_lrc("[00:10.00][01:10.00]<00:10.00>Hi <00:10.75>there");
        assert_eq!(multi.len(), 2);
        assert!((multi[0].words[1].time_sec - 10.75).abs() < 1e-6);
        assert!((multi[1].words[0].time_sec - 70.0).abs() < 1e-6);
        assert!((multi[1].words[1].time_sec - 70.75).abs() < 1e-6);
    }

    #[test]
    fn lyrics_cache_buckets_duration_and_expires_not_found() {
        let cache = LyricsCache::new();
        let mut calls = 0usize;

        // First fetch with duration=0 returns not_found
        let r0 = cache.get_or_fetch_with("Song", "Artist", "", 0.0, None, |_, _, _, _, tk, _| {
            calls += 1;
            SyncedLyricsDto::not_found(tk.to_string())
        });
        assert!(!r0.found);
        assert_eq!(calls, 1);

        // Request with duration > 0 MUST NOT hit the dur_bucket==0 entry
        let r1 = cache.get_or_fetch_with("Song", "Artist", "", 180.0, None, |_, _, _, _, tk, _| {
            calls += 1;
            SyncedLyricsDto {
                found: true,
                synced: true,
                track_key: tk.to_string(),
                lines: Vec::new(),
                plain_text: Some("ok".to_string()),
                provider: Some("lrclib".to_string()),
            }
        });
        assert!(r1.found);
        assert_eq!(calls, 2);

        // Backdate the dur_bucket==0 not_found entry past TTL -> must refetch
        {
            let mut guard = cache.entries.lock().unwrap();
            if let Some(entry) = guard.iter_mut().find(|(k, _, _)| k.ends_with("::0")) {
                entry.1 = std::time::Instant::now() - std::time::Duration::from_secs(25);
            }
        }
        let _r2 = cache.get_or_fetch_with("Song", "Artist", "", 0.0, None, |_, _, _, _, tk, _| {
            calls += 1;
            SyncedLyricsDto::not_found(tk.to_string())
        });
        assert_eq!(calls, 3);
    }

    #[test]
    fn parse_netease_yrc_handles_sunsetz_word_timings_and_join_prev() {
        let yrc = "\
{\"t\":0,\"c\":[{\"tx\":\"Artist\"}]}
[25430,4680](25430,540,0)Sun (25970,510,0)sets(26480,0,0), (26480,210,0)we (26690,330,0)are
[30110,1200](30110,400,0)hel(30510,800,0)lo!
[bad_line
[31000,500]
";
        let parsed = parse_netease_yrc(yrc);
        assert_eq!(parsed.len(), 2);

        let l0 = &parsed[0];
        assert!((l0.time_sec - 25.43).abs() < 1e-6);
        assert_eq!(l0.text, "Sun sets, we are");
        assert_eq!(l0.words.len(), 5);
        assert_eq!(l0.words[0].text, "Sun");
        assert!((l0.words[0].time_sec - 25.43).abs() < 1e-6);
        assert_eq!(l0.words[0].duration_sec, Some(0.54));
        assert!(!l0.words[0].join_prev);

        assert_eq!(l0.words[1].text, "sets");
        assert_eq!(l0.words[1].duration_sec, Some(0.51));
        assert!(!l0.words[1].join_prev);

        assert_eq!(l0.words[2].text, ",");
        assert_eq!(l0.words[2].duration_sec, Some(0.0));
        assert!(l0.words[2].join_prev);

        assert_eq!(l0.words[3].text, "we");
        assert_eq!(l0.words[3].duration_sec, Some(0.21));
        assert!(!l0.words[3].join_prev);

        let l1 = &parsed[1];
        assert_eq!(l1.text, "hello!");
        assert_eq!(l1.words.len(), 2);
        assert!(!l1.words[0].join_prev);
        assert!(l1.words[1].join_prev);
    }

    #[test]
    fn parse_netease_yrc_decodes_entities_and_skips_empty_input() {
        assert!(parse_netease_yrc("").is_empty());
        let yrc = "[1000,500](1000,250,0)I&apos;m (1250,250,0)here";
        let parsed = parse_netease_yrc(yrc);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].text, "I'm here");
        assert_eq!(parsed[0].words[0].text, "I'm");
    }
}
