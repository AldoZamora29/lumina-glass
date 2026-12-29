use super::overlay::{
    cloak_and_hide_window_before_destroy, disable_window_transitions, focus_overlay_window,
    get_monitor_at_point, install_overlay_style_guard, is_app_shutting_down,
    move_and_resize_if_changed, register_overlay_hwnd, restore_focus_if_current,
    set_window_allow_focus, set_window_capture_excluded, set_window_cloaked,
    unregister_overlay_hwnd, WEBVIEW2_BROWSER_ARGS,
};
use crate::glass::BackdropStore;
use serde::Serialize;
use std::collections::{HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use windows::Win32::Foundation::{HWND, POINT};
use windows::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_NOREPEAT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetCursorPos, PeekMessageW, MSG, PM_REMOVE, WM_HOTKEY,
};

const SPOTLIGHT_LOGICAL_W: f64 = 660.0;
const SPOTLIGHT_LOGICAL_H: f64 = 448.0;
const SPOTLIGHT_HOTKEY_ID: i32 = 1;
const VK_SPACE_U32: u32 = 0x20;

const SKIP_DIRS: &[&str] = &[".git", "node_modules", "target", "appdata", "$recycle.bin"];

static PREV_SPOTLIGHT_FG: AtomicIsize = AtomicIsize::new(0);
static SPOTLIGHT_OPEN: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SpotlightFileHit {
    pub name: String,
    pub path: String,
    pub parent_label: String,
    pub is_dir: bool,
    pub ext: String,
}

fn is_skipped_dir_name(name_lower: &str) -> bool {
    SKIP_DIRS.contains(&name_lower)
}

/// Pure BFS directory search helper matching entry names by case-insensitive substring
/// up to `max_depth` levels beneath `roots`.
pub fn search_dir_bfs(
    roots: &[PathBuf],
    query: &str,
    max_depth: usize,
    max_results: usize,
) -> Vec<SpotlightFileHit> {
    let q = query.trim().to_ascii_lowercase();
    if q.is_empty() || max_results == 0 {
        return Vec::new();
    }
    let limit = max_results.clamp(1, 30);

    let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::new();
    let mut visited_dirs: HashSet<String> = HashSet::new();
    let mut seen_hits: HashSet<String> = HashSet::new();
    let mut hits: Vec<SpotlightFileHit> = Vec::new();

    for root in roots {
        if root.is_dir() {
            let key = root.to_string_lossy().to_ascii_lowercase();
            if visited_dirs.insert(key) {
                queue.push_back((root.clone(), 0));
            }
        }
    }

    while let Some((dir, depth)) = queue.pop_front() {
        let Ok(read_dir) = std::fs::read_dir(&dir) else {
            continue;
        };
        let parent_label = dir
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| dir.to_string_lossy().to_string());

        for entry in read_dir.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            let name_lower = name.to_ascii_lowercase();
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);

            if is_dir && is_skipped_dir_name(&name_lower) {
                continue;
            }

            if name_lower.contains(&q) {
                let path_str = crate::system::file_shelf::normalize_windows_path(
                    &path.to_string_lossy(),
                );
                let hit_key = path_str.to_ascii_lowercase();
                if seen_hits.insert(hit_key) {
                    let ext = if is_dir {
                        String::new()
                    } else {
                        path.extension()
                            .and_then(|e| e.to_str())
                            .map(|s| s.to_ascii_lowercase())
                            .unwrap_or_default()
                    };
                    hits.push(SpotlightFileHit {
                        name,
                        path: path_str,
                        parent_label: parent_label.clone(),
                        is_dir,
                        ext,
                    });
                    if hits.len() >= limit {
                        return hits;
                    }
                }
            }

            if is_dir && depth < max_depth {
                let dir_key = path.to_string_lossy().to_ascii_lowercase();
                if visited_dirs.insert(dir_key) {
                    queue.push_back((path, depth + 1));
                }
            }
        }
    }

    hits
}

/// Searches standard user folders (`Desktop`, `Downloads`, `Documents`, `Pictures`,
/// `Music`, `Videos`) via fast BFS up to depth 3.
pub fn search_local_files(query: &str, max_results: usize) -> Vec<SpotlightFileHit> {
    let folders = [
        "Desktop",
        "Downloads",
        "Documents",
        "Pictures",
        "Music",
        "Videos",
    ];
    let mut roots = Vec::new();
    let mut seen = HashSet::new();

    let profile = std::env::var("USERPROFILE").ok().or_else(|| {
        let drive = std::env::var("HOMEDRIVE").ok()?;
        let path = std::env::var("HOMEPATH").ok()?;
        Some(format!("{drive}{path}"))
    });

    if let Some(base) = profile {
        let base_path = PathBuf::from(&base);
        for folder in folders {
            let p = base_path.join(folder);
            if p.is_dir() && seen.insert(p.to_string_lossy().to_ascii_lowercase()) {
                roots.push(p);
            }
        }
        let onedrive = base_path.join("OneDrive");
        if onedrive.is_dir() {
            for folder in folders {
                let p = onedrive.join(folder);
                if p.is_dir() && seen.insert(p.to_string_lossy().to_ascii_lowercase()) {
                    roots.push(p);
                }
            }
        }
    }

    search_dir_bfs(&roots, query, 3, max_results.clamp(1, 30))
}

fn spotlight_bounds_on_cursor_monitor() -> (i32, i32, i32, i32) {
    let mut pt = POINT::default();
    let (mon, _, scale) = if unsafe { GetCursorPos(&mut pt).is_ok() } {
        get_monitor_at_point(pt.x, pt.y)
    } else {
        get_monitor_at_point(0, 0)
    };
    let phys_w = (SPOTLIGHT_LOGICAL_W * scale).round() as i32;
    let phys_h = (SPOTLIGHT_LOGICAL_H * scale).round() as i32;
    let x = mon.x + (mon.w - phys_w) / 2;
    let desired_y = mon.y + ((mon.h as f64 * 0.18).round() as i32).max(16);
    let max_y = mon.y + (mon.h - phys_h).max(0);
    let y = desired_y.clamp(mon.y, max_y);
    (x, y, phys_w, phys_h)
}

/// Toggles the frameless Spotlight search window on the monitor under the cursor.
/// Returns `Ok(true)` if opened, `Ok(false)` if hidden.
pub fn toggle_spotlight_window(
    app: &AppHandle,
    backdrop: &Arc<BackdropStore>,
    capture_excluded: bool,
) -> Result<bool, String> {
    if SPOTLIGHT_OPEN.load(Ordering::Acquire) {
        hide_spotlight_window(app, backdrop);
        return Ok(false);
    }

    let (x, y, phys_w, phys_h) = spotlight_bounds_on_cursor_monitor();
    let mut newly_created = false;

    let win = if let Some(existing) = app.get_webview_window("spotlight") {
        existing
    } else {
        newly_created = true;
        WebviewWindowBuilder::new(
            app,
            "spotlight",
            WebviewUrl::App("index.html?window=spotlight".into()),
        )
        .additional_browser_args(WEBVIEW2_BROWSER_ARGS)
        .title("Lumina Spotlight")
        .inner_size(SPOTLIGHT_LOGICAL_W, SPOTLIGHT_LOGICAL_H)
        .transparent(true)
        .decorations(false)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false)
        .visible(false)
        .build()
        .map_err(|e| format!("Failed to create spotlight window: {e}"))?
    };

    // Always cloak + guard styles + exclude capture before showing to prevent Windhawk black boxes.
    set_window_cloaked(&win, true);
    register_overlay_hwnd(&win);
    disable_window_transitions(&win);
    install_overlay_style_guard(&win, false, 0, 0);
    set_window_allow_focus(&win, true);
    set_window_capture_excluded(&win, capture_excluded);
    if let Ok(raw_hwnd) = win.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            let corner_pref = DWMWCP_DONOTROUND;
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &corner_pref as *const _ as *const _,
                std::mem::size_of_val(&corner_pref) as u32,
            );
        }
    }

    move_and_resize_if_changed(&win, x, y, phys_w, phys_h);
    let _ = win.set_ignore_cursor_events(false);

    if newly_created {
        let win_ev = win.clone();
        let backdrop_ev = Arc::clone(backdrop);
        win.on_window_event(move |event| match event {
            WindowEvent::CloseRequested { .. } => {
                SPOTLIGHT_OPEN.store(false, Ordering::Release);
                cloak_and_hide_window_before_destroy(&win_ev);
            }
            WindowEvent::Destroyed => {
                SPOTLIGHT_OPEN.store(false, Ordering::Release);
                unregister_overlay_hwnd(&win_ev);
                backdrop_ev.remove_region("spotlight");
            }
            _ => {}
        });

        let _ = win.show();
        // Keep cloaked until frontend signals `mark_overlay_ready("spotlight")`.
        set_window_cloaked(&win, true);
    } else {
        set_window_cloaked(&win, false);
    }

    backdrop.set_region("spotlight", x, y, phys_w as u32, phys_h as u32, true);
    if let Some(prev) = focus_overlay_window(&win) {
        PREV_SPOTLIGHT_FG.store(prev, Ordering::Release);
    }
    let _ = win.set_focus();

    SPOTLIGHT_OPEN.store(true, Ordering::Release);
    let _ = app.emit_to("spotlight", "spotlight:open", ());
    Ok(true)
}

/// Cloaks and hides the Spotlight window, restoring previous foreground focus cleanly.
pub fn hide_spotlight_window(app: &AppHandle, backdrop: &Arc<BackdropStore>) {
    SPOTLIGHT_OPEN.store(false, Ordering::Release);
    if let Some(win) = app.get_webview_window("spotlight") {
        let prev = PREV_SPOTLIGHT_FG.swap(0, Ordering::AcqRel);
        if prev != 0 {
            restore_focus_if_current(&win, prev);
        }
        let _ = win.set_ignore_cursor_events(true);
        set_window_cloaked(&win, true);
    }
    backdrop.set_region_active("spotlight", false);
    let _ = app.emit_to("spotlight", "spotlight:close", ());
}

/// Spawns a dedicated listener thread registering global `Alt+Space` for Spotlight.
/// Exits cleanly without panicking if another application already owns `Alt+Space`.
pub fn spawn_spotlight_hotkey_listener(
    app: AppHandle,
    enabled: Arc<AtomicBool>,
    backdrop: Arc<BackdropStore>,
    capture_excluded: Arc<AtomicBool>,
) {
    let _ = thread::Builder::new()
        .name("lumina-spotlight-hotkey".to_string())
        .spawn(move || unsafe {
            if let Err(err) = RegisterHotKey(
                HWND::default(),
                SPOTLIGHT_HOTKEY_ID,
                MOD_ALT | MOD_NOREPEAT,
                VK_SPACE_U32,
            ) {
                eprintln!("[spotlight] RegisterHotKey(Alt+Space) unavailable: {err}");
                return;
            }

            let mut msg = MSG::default();
            loop {
                if is_app_shutting_down() {
                    break;
                }
                while PeekMessageW(&mut msg, HWND::default(), 0, 0, PM_REMOVE).as_bool() {
                    if msg.message == WM_HOTKEY
                        && msg.wParam.0 as i32 == SPOTLIGHT_HOTKEY_ID
                        && enabled.load(Ordering::Acquire)
                    {
                        let _ = toggle_spotlight_window(
                            &app,
                            &backdrop,
                            capture_excluded.load(Ordering::Acquire),
                        );
                    }
                }
                thread::sleep(Duration::from_millis(25));
            }

            let _ = UnregisterHotKey(HWND::default(), SPOTLIGHT_HOTKEY_ID);
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn search_dir_bfs_matches_case_insensitively_skips_ignored_and_respects_depth() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("lumina_spotlight_test_{nanos}"));
        let _ = fs::remove_dir_all(&root);

        fs::create_dir_all(root.join("Notes/Work/Deep/TooDeep")).unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::create_dir_all(root.join(".git/objects")).unwrap();
        fs::create_dir_all(root.join("target/debug")).unwrap();

        fs::write(root.join("Report_Final.PDF"), b"x").unwrap();
        fs::write(root.join("Notes/report_draft.txt"), b"x").unwrap();
        fs::write(root.join("Notes/Work/Deep/report_level3.md"), b"x").unwrap();
        fs::write(root.join("Notes/Work/Deep/TooDeep/report_level4.md"), b"x").unwrap();
        fs::write(root.join("node_modules/pkg/report_ignored.js"), b"x").unwrap();
        fs::write(root.join(".git/objects/report_git.obj"), b"x").unwrap();
        fs::write(root.join("target/debug/report_target.exe"), b"x").unwrap();

        let hits = search_dir_bfs(&[root.clone()], "REPORT", 3, 10);
        let names: Vec<&str> = hits.iter().map(|h| h.name.as_str()).collect();
        assert!(names.contains(&"Report_Final.PDF"));
        assert!(names.contains(&"report_draft.txt"));
        assert!(names.contains(&"report_level3.md"));
        assert!(!names.contains(&"report_level4.md"));
        assert!(!names.contains(&"report_ignored.js"));
        assert!(!names.contains(&"report_git.obj"));
        assert!(!names.contains(&"report_target.exe"));

        let pdf_hit = hits.iter().find(|h| h.name == "Report_Final.PDF").unwrap();
        assert_eq!(pdf_hit.ext, "pdf");
        assert!(!pdf_hit.is_dir);

        let capped = search_dir_bfs(&[root.clone()], "report", 3, 1);
        assert_eq!(capped.len(), 1);

        let _ = fs::remove_dir_all(&root);
    }
}
