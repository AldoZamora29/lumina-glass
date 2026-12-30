use crate::dock::windows_enum::{
    enumerate_visible_windows, exe_file_name_lower, friendly_app_name, launch_path,
    normalize_app_key, InstalledAppEntry, RunningWindow,
};
use crate::system::notifications::{bring_window_to_foreground, open_notification_app};
use std::path::Path;

const GENERIC_AUMID_TOKENS: &[&str] = &[
    "com",
    "org",
    "net",
    "io",
    "in",
    "app",
    "apps",
    "desktop",
    "client",
    "squirrel",
    "windows",
    "win",
    "win32",
    "exe",
    "inc",
    "microsoft",
    "ab",
    "music",
    "player",
];

/// Extracts meaningful lowercase tokens from an SMTC AUMID to match Electron/reverse-DNS
/// apps such as `in.bitchord.desktop`, `SpotifyAB.SpotifyMusic_...!Spotify`, or `com.squirrel.Discord.Discord`.
pub fn extract_aumid_tokens(aumid: &str) -> Vec<String> {
    let mut out = Vec::new();
    for part in aumid.split(['.', '_', '!', '\\', '/', '-', ' ']) {
        let tok = part.trim().to_ascii_lowercase();
        if tok.len() < 3 {
            continue;
        }
        if tok.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        if GENERIC_AUMID_TOKENS.contains(&tok.as_str()) {
            continue;
        }
        if !out.iter().any(|existing: &String| existing == &tok) {
            out.push(tok);
        }
    }
    out
}

fn exe_stem_lower(exe_path: &str) -> String {
    Path::new(exe_path)
        .file_stem()
        .map(|s| s.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default()
}

/// Finds the best running visible window corresponding to an SMTC media session.
pub fn match_running_window_for_media(
    windows: &[RunningWindow],
    aumid: &str,
    app_name: &str,
    media_title: &str,
) -> Option<isize> {
    let aumid_trimmed = aumid.trim();
    let aumid_lower = aumid_trimmed.to_ascii_lowercase();
    let app_trimmed = app_name.trim();
    let title_trimmed = media_title.trim();
    let title_lower = title_trimmed.to_ascii_lowercase();

    // 1. Exact AUMID match
    if !aumid_trimmed.is_empty() {
        if let Some(w) = windows.iter().find(|w| {
            w.aumid
                .as_deref()
                .is_some_and(|wa| !wa.trim().is_empty() && wa.trim().eq_ignore_ascii_case(aumid_trimmed))
        }) {
            return Some(w.hwnd);
        }
    }

    // 2. Executable path / file name match
    if !aumid_trimmed.is_empty() {
        if let Some(w) = windows.iter().find(|w| {
            let exe_key = normalize_app_key(&w.exe_path);
            let fname = exe_file_name_lower(&w.exe_path);
            (!exe_key.is_empty() && aumid_lower == exe_key)
                || (!fname.is_empty()
                    && (aumid_lower == fname
                        || aumid_lower.ends_with(&format!("\\{fname}"))
                        || aumid_lower.ends_with(&format!("/{fname}"))
                        || aumid_lower.ends_with(&format!(".{fname}"))))
        }) {
            return Some(w.hwnd);
        }
    }

    // 3. Token match for reverse-DNS / Electron / Store AUMIDs (e.g. `in.bitchord.desktop`)
    let tokens = extract_aumid_tokens(aumid_trimmed);
    if !tokens.is_empty() {
        if let Some(w) = windows.iter().find(|w| {
            let stem = exe_stem_lower(&w.exe_path);
            let friendly = friendly_app_name(&w.exe_path, &w.title).to_ascii_lowercase();
            tokens.iter().any(|tok| {
                (!stem.is_empty() && (stem == *tok || stem.contains(tok.as_str())))
                    || (!friendly.is_empty() && friendly.contains(tok.as_str()))
            })
        }) {
            return Some(w.hwnd);
        }
    }

    // 4. Exact friendly app name match
    if !app_trimmed.is_empty() && !app_trimmed.eq_ignore_ascii_case("Windows") {
        if let Some(w) = windows
            .iter()
            .find(|w| friendly_app_name(&w.exe_path, &w.title).eq_ignore_ascii_case(app_trimmed))
        {
            return Some(w.hwnd);
        }
    }

    // 5. Browser / web-player window title fallback when playing track appears in title bar
    if title_trimmed.len() >= 4 {
        if let Some(w) = windows.iter().find(|w| {
            let wt = w.title.trim().to_ascii_lowercase();
            !wt.is_empty() && wt.contains(&title_lower)
        }) {
            return Some(w.hwnd);
        }
    }

    None
}

/// Focuses the running player window for the active SMTC media session,
/// or launches/activates the installed app as a fallback.
pub fn open_media_source_app(
    aumid: &str,
    app_name: &str,
    media_title: &str,
    installed_apps: &[InstalledAppEntry],
) -> Result<(), String> {
    let running = enumerate_visible_windows(None);
    if let Some(hwnd) = match_running_window_for_media(&running, aumid, app_name, media_title) {
        bring_window_to_foreground(hwnd);
        return Ok(());
    }

    if open_notification_app(aumid, app_name, installed_apps).is_ok() {
        return Ok(());
    }

    let tokens = extract_aumid_tokens(aumid);
    if !tokens.is_empty() {
        if let Some(entry) = installed_apps.iter().find(|entry| {
            let name_low = entry.name.trim().to_ascii_lowercase();
            let path_low = entry.target_path.trim().to_ascii_lowercase();
            tokens.iter().any(|tok| {
                (!name_low.is_empty() && name_low.contains(tok.as_str()))
                    || (!path_low.is_empty() && path_low.contains(tok.as_str()))
            })
        }) {
            return launch_path(&entry.target_path);
        }
    }

    Err("No se pudo abrir la aplicación del reproductor.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn win(hwnd: isize, exe_path: &str, title: &str, aumid: Option<&str>) -> RunningWindow {
        RunningWindow {
            hwnd,
            pid: hwnd as u32,
            exe_path: exe_path.to_string(),
            title: title.to_string(),
            active: false,
            minimized: false,
            aumid: aumid.map(ToString::to_string),
            elevated: false,
        }
    }

    #[test]
    fn extracts_meaningful_tokens_from_aumids() {
        assert_eq!(extract_aumid_tokens("in.bitchord.desktop"), vec!["bitchord"]);
        assert_eq!(
            extract_aumid_tokens("com.squirrel.Discord.Discord"),
            vec!["discord"]
        );
        let sp = extract_aumid_tokens("SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify");
        assert!(sp.contains(&"spotify".to_string()));
    }

    #[test]
    fn matches_windows_by_aumid_exe_token_and_title() {
        let windows = vec![
            win(
                10,
                r"C:\Program Files\BitChord\BitChord.exe",
                "BitChord",
                Some("org.other.id"),
            ),
            win(
                20,
                r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                "Blinding Lights - YouTube - Google Chrome",
                Some("Chrome"),
            ),
            win(
                30,
                r"C:\Users\u\AppData\Roaming\Spotify\Spotify.exe",
                "Spotify Premium",
                Some("Spotify.exe"),
            ),
        ];

        assert_eq!(
            match_running_window_for_media(&windows, "Spotify.exe", "Spotify", ""),
            Some(30)
        );
        assert_eq!(
            match_running_window_for_media(
                &windows,
                "in.bitchord.desktop",
                "IN.BITCHORD.DESKTOP",
                ""
            ),
            Some(10)
        );
        assert_eq!(
            match_running_window_for_media(&windows, "chrome.exe", "Chrome", ""),
            Some(20)
        );
        assert_eq!(
            match_running_window_for_media(&windows, "unknown.web.player", "", "Blinding Lights"),
            Some(20)
        );
    }
}
