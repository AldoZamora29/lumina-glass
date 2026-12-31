use crate::system::lyrics::{decode_html_entities, url_encode};
use crate::system::lyrics_providers::winhttp_get_https_with_timeout;
use serde::{Deserialize, Serialize};
use std::sync::Mutex;

const MAX_CACHE_ENTRIES: usize = 40;
const CHUNK_MAX_CHARS: usize = 900;
const MYMEMORY_CHUNK_MAX_CHARS: usize = 420;
const TRANSLATE_TIMEOUT_MS: u32 = 4_500;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TranslatedLyricsDto {
    pub track_key: String,
    pub target_lang: String,
    pub detected_lang: String,
    pub lines: Vec<String>,
    pub provider: String,
}

pub struct LyricsTranslateCache {
    entries: Mutex<Vec<((String, String), TranslatedLyricsDto)>>,
}

impl Default for LyricsTranslateCache {
    fn default() -> Self {
        Self::new()
    }
}

impl LyricsTranslateCache {
    pub fn new() -> Self {
        Self {
            entries: Mutex::new(Vec::new()),
        }
    }

    pub fn get(&self, track_key: &str, target_lang: &str) -> Option<TranslatedLyricsDto> {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let pos = guard
            .iter()
            .position(|((tk, tl), _)| tk == track_key && tl == target_lang)?;
        let item = guard.remove(pos);
        let result = item.1.clone();
        guard.push(item);
        Some(result)
    }

    pub fn insert(&self, dto: TranslatedLyricsDto) {
        let key = (dto.track_key.clone(), dto.target_lang.clone());
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        guard.retain(|(k, _)| k != &key);
        if guard.len() >= MAX_CACHE_ENTRIES {
            guard.remove(0);
        }
        guard.push((key, dto));
    }
}

/// Groups lyric lines into chunks of at most `max_chars` (counting `\n` separators),
/// preserving empty lines and exact line ordering.
pub fn chunk_lyric_lines(lines: &[String], max_chars: usize) -> Vec<Vec<String>> {
    if lines.is_empty() {
        return Vec::new();
    }
    let limit = max_chars.max(1);
    let mut chunks: Vec<Vec<String>> = Vec::new();
    let mut current: Vec<String> = Vec::new();
    let mut current_len = 0usize;

    for line in lines {
        let line_chars = line.chars().count();
        let added_len = if current.is_empty() {
            line_chars
        } else {
            1 + line_chars
        };

        if !current.is_empty() && current_len + added_len > limit {
            chunks.push(std::mem::take(&mut current));
            current_len = line_chars;
            current.push(line.clone());
        } else {
            current_len += added_len;
            current.push(line.clone());
        }
    }

    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

/// Parses `https://clients5.google.com/translate_a/t` payload (`[["translated","en"]]`).
pub fn parse_clients5_response(body: &str) -> Option<(String, String)> {
    let val: serde_json::Value = serde_json::from_str(body).ok()?;
    let arr = val.as_array()?;
    let first = arr.first()?;
    if let Some(pair) = first.as_array() {
        let text = pair.first()?.as_str()?.to_string();
        let lang = pair
            .get(1)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        return Some((text, lang));
    }
    if let Some(text) = first.as_str() {
        return Some((text.to_string(), String::new()));
    }
    None
}

/// Parses `translate_a/single` payload (`[[["chunk","orig",...],...],null,"en",...]`).
pub fn parse_google_single_response(body: &str) -> Option<(String, String)> {
    let val: serde_json::Value = serde_json::from_str(body).ok()?;
    let root = val.as_array()?;
    let segments = root.first()?.as_array()?;
    let mut out = String::new();
    for seg in segments {
        if let Some(chunk) = seg.as_array().and_then(|a| a.first()).and_then(|v| v.as_str()) {
            out.push_str(chunk);
        }
    }
    if out.is_empty() {
        return None;
    }
    let detected = root
        .get(2)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    Some((out, detected))
}

/// Parses `api.mymemory.translated.net` payload.
pub fn parse_mymemory_response(body: &str) -> Option<String> {
    let val: serde_json::Value = serde_json::from_str(body).ok()?;
    if let Some(status) = val.get("responseStatus") {
        let ok = status.as_u64() == Some(200)
            || status.as_str().map(str::trim) == Some("200");
        if !ok {
            return None;
        }
    }
    let raw = val
        .get("responseData")
        .and_then(|d| d.get("translatedText"))
        .and_then(|v| v.as_str())?;
    let decoded = decode_html_entities(raw);
    (!decoded.trim().is_empty()).then_some(decoded)
}

/// Aligns a translated multi-line block back to the exact length of `original`.
pub fn align_translated_chunk(original: &[String], translated_joined: &str) -> Vec<String> {
    if original.is_empty() {
        return Vec::new();
    }
    let normalized = translated_joined.replace("\r\n", "\n").replace('\r', "\n");
    let parts: Vec<&str> = normalized.split('\n').collect();

    let blank_slots_aligned = parts.len() == original.len()
        && !original
            .iter()
            .zip(parts.iter())
            .any(|(orig, tr)| orig.trim().is_empty() && !tr.trim().is_empty());

    if blank_slots_aligned {
        return original
            .iter()
            .zip(parts.iter())
            .map(|(orig, tr)| {
                if orig.trim().is_empty() {
                    String::new()
                } else {
                    tr.trim().to_string()
                }
            })
            .collect();
    }

    // Fallback 1: translator dropped/collapsed blank lines; re-map non-empty lines if counts match.
    let non_empty_orig_count = original.iter().filter(|l| !l.trim().is_empty()).count();
    let non_empty_parts: Vec<&str> = parts
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    if non_empty_parts.len() == non_empty_orig_count {
        let mut iter = non_empty_parts.into_iter();
        return original
            .iter()
            .map(|orig| {
                if orig.trim().is_empty() {
                    String::new()
                } else {
                    iter.next().unwrap_or("").to_string()
                }
            })
            .collect();
    }

    // Fallback 2: preserve exact length by filling slots, appending overflow to the last non-empty slot.
    let mut out = Vec::with_capacity(original.len());
    let mut idx = 0usize;
    let last_non_empty = original.iter().rposition(|l| !l.trim().is_empty());

    for (i, orig) in original.iter().enumerate() {
        if orig.trim().is_empty() {
            out.push(String::new());
            continue;
        }
        if idx < non_empty_parts.len() {
            if Some(i) == last_non_empty && idx + 1 < non_empty_parts.len() {
                out.push(non_empty_parts[idx..].join(" "));
                idx = non_empty_parts.len();
            } else {
                out.push(non_empty_parts[idx].to_string());
                idx += 1;
            }
        } else {
            out.push(orig.clone());
        }
    }
    out
}

fn translate_chunk_with_fallback(
    chunk: &[String],
    target_lang: &str,
) -> Option<(Vec<String>, String, &'static str)> {
    let joined = chunk.join("\n");
    if joined.trim().is_empty() {
        return Some((vec![String::new(); chunk.len()], String::new(), "noop"));
    }

    let encoded_q = url_encode(&joined);
    let encoded_tl = url_encode(target_lang);
    let headers = [(
        "User-Agent",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    )];

    // 1. clients5.google.com dict-chrome-ex
    let path1 = format!(
        "/translate_a/t?client=dict-chrome-ex&sl=auto&tl={encoded_tl}&q={encoded_q}"
    );
    if let Some(body) =
        winhttp_get_https_with_timeout("clients5.google.com", &path1, &headers, TRANSLATE_TIMEOUT_MS)
    {
        if let Some((text, detected)) = parse_clients5_response(&body) {
            return Some((
                align_translated_chunk(chunk, &text),
                detected,
                "google-clients5",
            ));
        }
    }

    // 2. translate.google.com client=at
    let path2 = format!(
        "/translate_a/single?client=at&dt=t&sl=auto&tl={encoded_tl}&q={encoded_q}"
    );
    if let Some(body) = winhttp_get_https_with_timeout(
        "translate.google.com",
        &path2,
        &headers,
        TRANSLATE_TIMEOUT_MS,
    ) {
        if let Some((text, detected)) = parse_google_single_response(&body) {
            return Some((
                align_translated_chunk(chunk, &text),
                detected,
                "google-at",
            ));
        }
    }

    // 3. translate.googleapis.com client=gtx
    let path3 = format!(
        "/translate_a/single?client=gtx&sl=auto&tl={encoded_tl}&dt=t&q={encoded_q}"
    );
    if let Some(body) = winhttp_get_https_with_timeout(
        "translate.googleapis.com",
        &path3,
        &headers,
        TRANSLATE_TIMEOUT_MS,
    ) {
        if let Some((text, detected)) = parse_google_single_response(&body) {
            return Some((
                align_translated_chunk(chunk, &text),
                detected,
                "google-gtx",
            ));
        }
    }

    // 4. MyMemory fallback (sub-chunked to respect ~500 char query limit)
    let sub_chunks = chunk_lyric_lines(chunk, MYMEMORY_CHUNK_MAX_CHARS);
    let mut combined = Vec::with_capacity(chunk.len());
    for sub in sub_chunks {
        let sub_joined = sub.join("\n");
        if sub_joined.trim().is_empty() {
            combined.extend(vec![String::new(); sub.len()]);
            continue;
        }
        let path4 = format!(
            "/get?q={}&langpair=autodetect|{}",
            url_encode(&sub_joined),
            encoded_tl
        );
        let body = winhttp_get_https_with_timeout(
            "api.mymemory.translated.net",
            &path4,
            &headers,
            TRANSLATE_TIMEOUT_MS,
        )?;
        let translated = parse_mymemory_response(&body)?;
        combined.extend(align_translated_chunk(&sub, &translated));
    }
    Some((combined, String::new(), "mymemory"))
}

pub fn translate_lyrics_blocking(
    cache: &LyricsTranslateCache,
    track_key: &str,
    target_lang: &str,
    lines: &[String],
) -> Result<TranslatedLyricsDto, String> {
    let clean_lang = target_lang.trim().to_ascii_lowercase();
    if clean_lang.is_empty() {
        return Err("Target language cannot be empty.".to_string());
    }
    let clean_key = track_key.trim().to_string();

    if let Some(cached) = cache.get(&clean_key, &clean_lang) {
        if cached.lines.len() == lines.len() {
            return Ok(cached);
        }
    }

    if lines.is_empty() {
        let dto = TranslatedLyricsDto {
            track_key: clean_key,
            target_lang: clean_lang,
            detected_lang: String::new(),
            lines: Vec::new(),
            provider: "noop".to_string(),
        };
        return Ok(dto);
    }

    let chunks = chunk_lyric_lines(lines, CHUNK_MAX_CHARS);
    let mut translated_lines = Vec::with_capacity(lines.len());
    let mut detected_lang = String::new();
    let mut provider_used = String::new();

    for chunk in &chunks {
        let (aligned, detected, provider) = translate_chunk_with_fallback(chunk, &clean_lang)
            .ok_or_else(|| "All translation providers failed.".to_string())?;
        if detected_lang.is_empty() && !detected.is_empty() {
            detected_lang = detected;
        }
        if provider_used.is_empty() && provider != "noop" {
            provider_used = provider.to_string();
        }
        translated_lines.extend(aligned);
    }

    let dto = TranslatedLyricsDto {
        track_key: clean_key,
        target_lang: clean_lang,
        detected_lang,
        lines: translated_lines,
        provider: if provider_used.is_empty() {
            "noop".to_string()
        } else {
            provider_used
        },
    };
    cache.insert(dto.clone());
    Ok(dto)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunk_lyric_lines_preserves_empty_lines_and_order() {
        let lines = vec![
            "Line one".to_string(),
            "".to_string(),
            "Line two is longer".to_string(),
            "Three".to_string(),
            "Four".to_string(),
        ];
        let chunks = chunk_lyric_lines(&lines, 20);
        assert!(chunks.len() >= 2);
        let flat: Vec<String> = chunks.into_iter().flatten().collect();
        assert_eq!(flat, lines);

        let huge = vec!["x".repeat(50), "short".to_string()];
        let huge_chunks = chunk_lyric_lines(&huge, 10);
        assert_eq!(huge_chunks.len(), 2);
        assert_eq!(huge_chunks[0].len(), 1);
    }

    #[test]
    fn parses_clients5_google_single_and_mymemory_payloads() {
        let c5 = r#"[["Hola\nMundo","en"]]"#;
        assert_eq!(
            parse_clients5_response(c5),
            Some(("Hola\nMundo".to_string(), "en".to_string()))
        );

        let single = r#"[[["Hola\n","Hello\n",null,null,1],["Mundo","World",null,null,1]],null,"en",null,null,null,1,[]]"#;
        assert_eq!(
            parse_google_single_response(single),
            Some(("Hola\nMundo".to_string(), "en".to_string()))
        );

        let mm = r#"{"responseData":{"translatedText":"Hola &amp; adi&oacute;s"},"responseStatus":200}"#;
        assert_eq!(
            parse_mymemory_response(mm),
            Some("Hola & adiós".to_string())
        );

        let mm_err = r#"{"responseData":{"translatedText":"quota exceeded"},"responseStatus":429}"#;
        assert_eq!(parse_mymemory_response(mm_err), None);
    }

    #[test]
    fn aligns_translated_chunks_preserving_exact_length() {
        let orig = vec![
            "Sun sets".to_string(),
            "".to_string(),
            "We fall".to_string(),
        ];
        assert_eq!(
            align_translated_chunk(&orig, "El sol se pone\n\nCaemos"),
            vec!["El sol se pone", "", "Caemos"]
        );
        // Collapsed empty line
        assert_eq!(
            align_translated_chunk(&orig, "El sol se pone\nCaemos"),
            vec!["El sol se pone", "", "Caemos"]
        );
        // Short output pads with original
        assert_eq!(
            align_translated_chunk(&orig, "Solo una línea"),
            vec!["Solo una línea", "", "We fall"]
        );
        // Extra lines merge into last non-empty slot
        assert_eq!(
            align_translated_chunk(&orig, "A\nB\nC"),
            vec!["A", "", "B C"]
        );
    }

    #[test]
    fn lru_cache_evicts_oldest_at_capacity_40() {
        let cache = LyricsTranslateCache::new();
        for i in 0..41 {
            cache.insert(TranslatedLyricsDto {
                track_key: format!("track-{i}"),
                target_lang: "es".to_string(),
                detected_lang: "en".to_string(),
                lines: vec![format!("line {i}")],
                provider: "google-clients5".to_string(),
            });
        }
        assert!(cache.get("track-0", "es").is_none());
        assert!(cache.get("track-1", "es").is_some());
        assert!(cache.get("track-40", "es").is_some());
    }
}
