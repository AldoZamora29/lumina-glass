use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaSessionInfoDto {
    pub aumid: String,
    pub app_name: String,
    pub title: String,
    pub artist: String,
    pub is_playing: bool,
    pub is_selected: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionCandidate {
    pub aumid: String,
    pub is_playing: bool,
}

/// Filters out transient Windows utility sessions (Snipping Tool, Lock screen, Shell)
/// that momentarily expose SMTC metadata when triggered.
pub fn is_ignored_smtc_source(raw_aumid: &str) -> bool {
    let low = raw_aumid.trim().to_ascii_lowercase();
    if low.is_empty() {
        return false;
    }
    const IGNORED: &[&str] = &[
        "screensketch",
        "screenclippinghost",
        "snippingtool",
        "shellexperiencehost",
        "startmenuexperiencehost",
        "searchhost",
        "lockapp",
        "immersivecontrolpanel",
    ];
    IGNORED.iter().any(|pat| low.contains(pat))
}

pub fn pretty_source_app(aumid: &str) -> String {
    let low = aumid.to_ascii_lowercase();
    if low.contains("spotify") {
        "Spotify".to_string()
    } else if low.contains("applemusic") {
        "Apple Music".to_string()
    } else if low.contains("msedge") || low.contains("edge") {
        "Edge".to_string()
    } else if low.contains("chrome") {
        "Chrome".to_string()
    } else if low.contains("firefox") {
        "Firefox".to_string()
    } else if low.contains("brave") {
        "Brave".to_string()
    } else if low.contains("opera") {
        "Opera".to_string()
    } else if low.contains("vlc") {
        "VLC".to_string()
    } else if low.contains("zune") || low.contains("mediaplayer") {
        "Media Player".to_string()
    } else {
        let base = aumid.split('!').next().unwrap_or(aumid);
        let stripped = base
            .strip_suffix(".exe")
            .or_else(|| base.strip_suffix(".EXE"))
            .unwrap_or(base);
        let clean = stripped.split('_').next().unwrap_or(stripped).trim();
        if clean.is_empty() {
            "Media".to_string()
        } else {
            clean.to_string()
        }
    }
}

/// Pure session selection priority:
/// 1. User-pinned AUMID if present and not ignored
/// 2. Current OS session if playing and not ignored
/// 3. First playing non-ignored session
/// 4. Current OS session if present and not ignored
/// 5. First non-ignored session
pub fn pick_preferred_session_index(
    candidates: &[SessionCandidate],
    pinned_aumid: Option<&str>,
    current_aumid: Option<&str>,
) -> Option<usize> {
    let pinned_norm = pinned_aumid
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());
    if let Some(ref pin) = pinned_norm {
        if let Some(idx) = candidates
            .iter()
            .position(|c| !is_ignored_smtc_source(&c.aumid) && c.aumid.trim().to_ascii_lowercase() == *pin)
        {
            return Some(idx);
        }
    }

    let cur_norm = current_aumid
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());

    if let Some(ref cur) = cur_norm {
        if let Some(idx) = candidates.iter().position(|c| {
            !is_ignored_smtc_source(&c.aumid)
                && c.is_playing
                && c.aumid.trim().to_ascii_lowercase() == *cur
        }) {
            return Some(idx);
        }
    }

    if let Some(idx) = candidates
        .iter()
        .position(|c| !is_ignored_smtc_source(&c.aumid) && c.is_playing)
    {
        return Some(idx);
    }

    if let Some(ref cur) = cur_norm {
        if let Some(idx) = candidates.iter().position(|c| {
            !is_ignored_smtc_source(&c.aumid) && c.aumid.trim().to_ascii_lowercase() == *cur
        }) {
            return Some(idx);
        }
    }

    candidates
        .iter()
        .position(|c| !is_ignored_smtc_source(&c.aumid))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefers_pinned_session_even_when_another_is_playing() {
        let cands = vec![
            SessionCandidate {
                aumid: "Spotify.exe".to_string(),
                is_playing: false,
            },
            SessionCandidate {
                aumid: "Google.Chrome".to_string(),
                is_playing: true,
            },
        ];
        assert_eq!(
            pick_preferred_session_index(&cands, Some("spotify.exe"), Some("Google.Chrome")),
            Some(0)
        );
    }

    #[test]
    fn falls_back_to_playing_when_pinned_missing_and_skips_ignored() {
        let cands = vec![
            SessionCandidate {
                aumid: "Microsoft.ScreenSketch".to_string(),
                is_playing: true,
            },
            SessionCandidate {
                aumid: "msedge.exe".to_string(),
                is_playing: false,
            },
            SessionCandidate {
                aumid: "Google.Chrome".to_string(),
                is_playing: true,
            },
        ];
        assert_eq!(
            pick_preferred_session_index(&cands, Some("MissingApp.exe"), Some("msedge.exe")),
            Some(2)
        );
    }

    #[test]
    fn returns_none_when_only_utility_sessions_exist() {
        let cands = vec![SessionCandidate {
            aumid: "LockApp.exe".to_string(),
            is_playing: true,
        }];
        assert_eq!(pick_preferred_session_index(&cands, None, Some("LockApp.exe")), None);
    }
}
