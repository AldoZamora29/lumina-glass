use crate::system::lyrics::{decode_html_entities, parse_lrc, url_encode, LyricLineDto, SyncedLyricsDto};
use crate::system::lyrics_providers::{
    clean_track_metadata, is_credit_line, norm_ascii_words, winhttp_get_https_with_timeout,
};

fn base64_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Zero-dependency standard Base64 decoder (ignores ASCII whitespace).
pub fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf = [0u8; 4];
    let mut count = 0usize;

    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            if count == 2 {
                out.push((buf[0] << 2) | (buf[1] >> 4));
            } else if count == 3 {
                out.push((buf[0] << 2) | (buf[1] >> 4));
                out.push((buf[1] << 4) | (buf[2] >> 2));
            }
            count = 0;
            break;
        }
        let val = base64_val(b)?;
        buf[count] = val;
        count += 1;
        if count == 4 {
            out.push((buf[0] << 2) | (buf[1] >> 4));
            out.push((buf[1] << 4) | (buf[2] >> 2));
            out.push((buf[2] << 6) | buf[3]);
            count = 0;
        }
    }

    if count == 2 {
        out.push((buf[0] << 2) | (buf[1] >> 4));
    } else if count == 3 {
        out.push((buf[0] << 2) | (buf[1] >> 4));
        out.push((buf[1] << 4) | (buf[2] >> 2));
    }
    Some(out)
}

fn is_header_title_line(text: &str, title: &str, artist: &str, time_sec: f64) -> bool {
    if time_sec > 0.6 {
        return false;
    }
    let norm_line = norm_ascii_words(text);
    let norm_t = norm_ascii_words(title);
    let norm_a = norm_ascii_words(artist);
    if norm_line.is_empty() || norm_t.is_empty() {
        return false;
    }
    (text.contains(" - ") || text.contains(" — "))
        && norm_line.contains(&norm_t)
        && (norm_a.is_empty() || norm_line.contains(&norm_a))
}

fn score_candidate(
    cand_title: &str,
    cand_artist: &str,
    cand_dur_sec: Option<f64>,
    target_title: &str,
    target_artist: &str,
    duration_sec: f64,
) -> (i32, bool) {
    let t_norm = norm_ascii_words(target_title);
    let a_norm = norm_ascii_words(target_artist);
    let ct = norm_ascii_words(cand_title);
    let ca = norm_ascii_words(cand_artist);

    let mut score = 0i32;
    let mut title_matched = t_norm.is_empty();
    if !t_norm.is_empty() {
        if ct == t_norm {
            score += 65;
            title_matched = true;
        } else if !ct.is_empty() && (ct.contains(&t_norm) || t_norm.contains(&ct)) {
            score += 30;
            title_matched = true;
        }
    }
    if !a_norm.is_empty() {
        if ca == a_norm {
            score += 45;
        } else if !ca.is_empty() && (ca.contains(&a_norm) || a_norm.contains(&ca)) {
            score += 25;
        } else if a_norm
            .split_whitespace()
            .any(|w| w.len() >= 3 && ca.contains(w))
        {
            score += 12;
        }
    }
    if duration_sec.is_finite() && duration_sec > 5.0 {
        if let Some(d) = cand_dur_sec {
            let diff = (d - duration_sec).abs();
            if diff <= 1.5 {
                score += 45;
            } else if diff <= 3.5 {
                score += 28;
            } else if diff <= 7.0 {
                score += 10;
            } else if diff > 15.0 {
                score -= 30;
            }
        }
    }
    (score, title_matched)
}

pub fn pick_best_kugou_candidate(
    search_json: &str,
    title: &str,
    artist: &str,
    duration_sec: f64,
) -> Option<(String, String)> {
    let val: serde_json::Value = serde_json::from_str(search_json).ok()?;
    let candidates = val.get("candidates")?.as_array()?;
    let mut best: Option<(i32, String, String)> = None;

    for cand in candidates {
        let Some(id) = cand.get("id").and_then(|v| {
            v.as_str()
                .map(ToString::to_string)
                .or_else(|| v.as_u64().map(|n| n.to_string()))
        }) else {
            continue;
        };
        let Some(accesskey) = cand
            .get("accesskey")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let song = cand.get("song").and_then(|v| v.as_str()).unwrap_or("");
        let singer = cand.get("singer").and_then(|v| v.as_str()).unwrap_or("");
        let dur_sec = cand
            .get("duration")
            .and_then(|v| v.as_f64())
            .map(|ms| ms / 1000.0);
        let (score, title_matched) =
            score_candidate(song, singer, dur_sec, title, artist, duration_sec);
        if !title_matched || score < 35 {
            continue;
        }
        match &best {
            Some((bs, _, _)) if score <= *bs => {}
            _ => best = Some((score, id, accesskey.to_string())),
        }
    }

    best.map(|(_, id, key)| (id, key))
}

pub fn parse_kugou_download_response(
    body: &str,
    title: &str,
    artist: &str,
    track_key: &str,
) -> Option<SyncedLyricsDto> {
    let val: serde_json::Value = serde_json::from_str(body).ok()?;
    let content_b64 = val
        .get("content")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let bytes = decode_base64(content_b64)?;
    let lrc_raw = String::from_utf8(bytes).ok()?;
    let mut lines = parse_lrc(&lrc_raw);
    lines.retain(|l| !is_credit_line(&l.text) && !is_header_title_line(&l.text, title, artist, l.time_sec));
    if lines.is_empty() {
        return None;
    }
    let plain = lines
        .iter()
        .map(|l| l.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    Some(SyncedLyricsDto {
        found: true,
        synced: true,
        track_key: track_key.to_string(),
        lines,
        plain_text: Some(plain),
        provider: Some("kugou".to_string()),
    })
}

pub fn fetch_kugou(
    title: &str,
    artist: &str,
    duration_sec: f64,
    track_key: &str,
) -> Option<SyncedLyricsDto> {
    let (clean_t, clean_a) = clean_track_metadata(title, artist);
    let headers = [(
        "User-Agent",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    )];
    let dur_ms = if duration_sec.is_finite() && duration_sec > 1.0 {
        (duration_sec * 1000.0).round() as u64
    } else {
        0
    };

    let mut queries = Vec::new();
    if !clean_a.is_empty() && !clean_t.is_empty() {
        queries.push(format!("{clean_a} - {clean_t}"));
    }
    if !clean_t.is_empty() {
        queries.push(clean_t.clone());
    }

    for kw in queries {
        let mut search_path = format!(
            "/search?ver=1&man=yes&client=mobi&keyword={}",
            url_encode(&kw)
        );
        if dur_ms > 0 {
            search_path.push_str(&format!("&duration={dur_ms}"));
        }
        let Some(search_body) =
            winhttp_get_https_with_timeout("krcs.kugou.com", &search_path, &headers, 3200)
        else {
            continue;
        };
        let Some((id, accesskey)) =
            pick_best_kugou_candidate(&search_body, &clean_t, &clean_a, duration_sec)
        else {
            continue;
        };
        let dl_path = format!(
            "/download?ver=1&client=pc&id={}&accesskey={}&fmt=lrc&charset=utf8",
            url_encode(&id),
            url_encode(&accesskey)
        );
        if let Some(dl_body) =
            winhttp_get_https_with_timeout("krcs.kugou.com", &dl_path, &headers, 3200)
        {
            if let Some(parsed) =
                parse_kugou_download_response(&dl_body, &clean_t, &clean_a, track_key)
            {
                return Some(parsed);
            }
        }
    }

    None
}

pub fn pick_best_kuwo_rid(
    search_json: &str,
    title: &str,
    artist: &str,
    duration_sec: f64,
) -> Option<String> {
    let val: serde_json::Value = serde_json::from_str(search_json).ok()?;
    let list = val.get("abslist")?.as_array()?;
    let mut best: Option<(i32, String)> = None;

    for item in list {
        let Some(raw_rid) = item
            .get("MUSICRID")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let rid = raw_rid
            .strip_prefix("MUSIC_")
            .unwrap_or(raw_rid)
            .trim()
            .to_string();
        if rid.is_empty() {
            continue;
        }
        let name = item.get("SONGNAME").and_then(|v| v.as_str()).unwrap_or("");
        let art = item.get("ARTIST").and_then(|v| v.as_str()).unwrap_or("");
        let dur_sec = item.get("DURATION").and_then(|v| {
            v.as_f64()
                .or_else(|| v.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
        });
        let (score, title_matched) =
            score_candidate(name, art, dur_sec, title, artist, duration_sec);
        if !title_matched || score < 35 {
            continue;
        }
        match &best {
            Some((bs, _)) if score <= *bs => {}
            _ => best = Some((score, rid)),
        }
    }

    best.map(|(_, rid)| rid)
}

pub fn parse_kuwo_lyric_response(
    body: &str,
    title: &str,
    artist: &str,
    track_key: &str,
) -> Option<SyncedLyricsDto> {
    let val: serde_json::Value = serde_json::from_str(body).ok()?;
    let lrclist = val.get("data")?.get("lrclist")?.as_array()?;
    let mut lines = Vec::with_capacity(lrclist.len());

    for entry in lrclist {
        let raw_text = decode_html_entities(
            &entry
                .get("lineLyric")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .replace('\u{00A0}', " "),
        );
        let text = raw_text.trim();
        if text.is_empty() {
            continue;
        }
        let Some(time_sec) = entry.get("time").and_then(|v| {
            v.as_f64()
                .or_else(|| v.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
        }) else {
            continue;
        };
        if !time_sec.is_finite() || time_sec < 0.0 {
            continue;
        }
        if is_credit_line(text) || is_header_title_line(text, title, artist, time_sec) {
            continue;
        }
        lines.push(LyricLineDto {
            time_sec,
            text: text.to_string(),
            words: Vec::new(),
        });
    }

    if lines.is_empty() {
        return None;
    }
    lines.sort_by(|a, b| a.time_sec.total_cmp(&b.time_sec));
    let plain = lines
        .iter()
        .map(|l| l.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    Some(SyncedLyricsDto {
        found: true,
        synced: true,
        track_key: track_key.to_string(),
        lines,
        plain_text: Some(plain),
        provider: Some("kuwo".to_string()),
    })
}

pub fn fetch_kuwo(
    title: &str,
    artist: &str,
    duration_sec: f64,
    track_key: &str,
) -> Option<SyncedLyricsDto> {
    let (clean_t, clean_a) = clean_track_metadata(title, artist);
    let query_text = format!("{clean_a} {clean_t}").trim().to_string();
    if query_text.is_empty() {
        return None;
    }
    let headers = [(
        "User-Agent",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    )];
    let search_path = format!(
        "/search/searchMusicBykeyWord?vipver=1&client=kt&ft=music&cluster=0&strategy=2012&encoding=utf8&rformat=json&mobi=1&issubtitle=1&show_copyright_off=1&pn=0&rn=5&all={}",
        url_encode(&query_text)
    );
    let search_body =
        winhttp_get_https_with_timeout("www.kuwo.cn", &search_path, &headers, 3200)?;
    let rid = pick_best_kuwo_rid(&search_body, &clean_t, &clean_a, duration_sec)?;
    let lyric_path = format!("/openapi/v1/www/lyric/getlyric?musicId={}", url_encode(&rid));
    let lyric_body = winhttp_get_https_with_timeout("kuwo.cn", &lyric_path, &headers, 3200)?;
    parse_kuwo_lyric_response(&lyric_body, &clean_t, &clean_a, track_key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::system::media_smtc::encode_base64;

    #[test]
    fn decode_base64_roundtrips_utf8() {
        let sample = "[00:00.00]Blinding Lights - The Weeknd\n[00:13.20]Yeah, I've been tryna call\n";
        let enc = encode_base64(sample.as_bytes());
        let dec = decode_base64(&enc).expect("valid base64");
        assert_eq!(String::from_utf8(dec).unwrap(), sample);
    }

    #[test]
    fn kugou_scores_and_parses_base64_lrc_filtering_credits() {
        let search = r#"{"candidates":[
            {"id":"1","accesskey":"k1","song":"Other","singer":"Nobody","duration":180000},
            {"id":"863062669","accesskey":"ABC","song":"Blinding Lights","singer":"The Weeknd","duration":200097}
        ]}"#;
        assert_eq!(
            pick_best_kugou_candidate(search, "Blinding Lights", "The Weeknd", 200.0),
            Some(("863062669".to_string(), "ABC".to_string()))
        );

        let lrc = "\
[00:00.00]Blinding Lights - The Weeknd
[00:04.69]Lyrics by：Abel Tesfaye
[00:13.20]Yeah, I've been tryna call
[00:17.50]I've been on my own for long enough
";
        let payload = format!(r#"{{"content":"{}"}}"#, encode_base64(lrc.as_bytes()));
        let parsed = parse_kugou_download_response(
            &payload,
            "Blinding Lights",
            "The Weeknd",
            "the weeknd::blinding lights",
        )
        .expect("kugou should parse");
        assert_eq!(parsed.provider.as_deref(), Some("kugou"));
        assert!(parsed.synced);
        assert_eq!(parsed.lines.len(), 2);
        assert_eq!(parsed.lines[0].text, "Yeah, I've been tryna call");
    }

    #[test]
    fn kuwo_scores_and_parses_lrclist() {
        let search = r#"{"abslist":[
            {"MUSICRID":"MUSIC_82513606","SONGNAME":"Blinding Lights","ARTIST":"The Weeknd","DURATION":"200"},
            {"MUSICRID":"MUSIC_999","SONGNAME":"Cover","ARTIST":"Other","DURATION":"140"}
        ]}"#;
        assert_eq!(
            pick_best_kuwo_rid(search, "Blinding Lights", "The Weeknd", 200.0).as_deref(),
            Some("82513606")
        );

        let body = r#"{"code":200,"data":{"lrclist":[
            {"lineLyric":"Blinding Lights - The Weeknd","time":"0.0"},
            {"lineLyric":"   ","time":"4.69"},
            {"lineLyric":"Lyrics by：Abel Tesfaye","time":"5.10"},
            {"lineLyric":"Yeah, I&apos;ve been tryna call","time":"13.20"},
            {"lineLyric":"I&apos;ve been on my own","time":"17.50"}
        ]}}"#;
        let parsed = parse_kuwo_lyric_response(
            body,
            "Blinding Lights",
            "The Weeknd",
            "the weeknd::blinding lights",
        )
        .expect("kuwo should parse");
        assert_eq!(parsed.provider.as_deref(), Some("kuwo"));
        assert!(parsed.synced);
        assert_eq!(parsed.lines.len(), 2);
        assert!((parsed.lines[0].time_sec - 13.2).abs() < 1e-6);
    }

    #[test]
    fn rejects_duration_only_title_mismatches() {
        let kugou_search = r#"{"candidates":[
            {"id":"1","accesskey":"k1","song":"Wrong Song","singer":"The Weeknd","duration":200000}
        ]}"#;
        assert_eq!(
            pick_best_kugou_candidate(kugou_search, "Blinding Lights", "The Weeknd", 200.0),
            None
        );

        let kuwo_search = r#"{"abslist":[
            {"MUSICRID":"MUSIC_1","SONGNAME":"Wrong Song","ARTIST":"The Weeknd","DURATION":"200"}
        ]}"#;
        assert_eq!(
            pick_best_kuwo_rid(kuwo_search, "Blinding Lights", "The Weeknd", 200.0),
            None
        );
    }
}
