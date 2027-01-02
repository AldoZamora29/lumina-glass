use super::overlay::{
    disable_window_transitions, get_monitor_rect_by_index, install_overlay_style_guard,
    is_app_shutting_down, list_monitors, move_and_resize_if_changed, register_overlay_hwnd,
    set_overlay_force_click_through, set_window_capture_excluded, set_window_cloaked,
    unregister_overlay_hwnd, WEBVIEW2_BROWSER_ARGS,
};
use crate::app_state::AppState;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowLongW, SetWindowLongW, SetWindowPos, GWL_EXSTYLE, SWP_FRAMECHANGED, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WS_EX_APPWINDOW, WS_EX_LAYERED, WS_EX_NOACTIVATE,
    WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
};

const SCREEN_FX_LABEL: &str = "screen-fx";

static SCREEN_FX_ACTIVE: AtomicBool = AtomicBool::new(false);
static SCREEN_FX_GEN: AtomicU64 = AtomicU64::new(0);
static PENDING_SCREEN_FX: OnceLock<Mutex<Option<ScreenFxPlayPayload>>> = OnceLock::new();
static SCREEN_FX_BUILD_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenFxPlayPayload {
    pub effect: String,
    pub color_hex: String,
    pub intensity: String,
    pub notch_x_norm: f64,
    pub is_mac_notch: bool,
    pub play_id: u64,
}

pub fn is_screen_fx_active() -> bool {
    SCREEN_FX_ACTIVE.load(Ordering::Acquire)
}

pub fn normalize_effect(effect: &str) -> Option<&'static str> {
    match effect.trim().to_ascii_lowercase().as_str() {
        "edge-glow" => Some("edge-glow"),
        "top-ripple" => Some("top-ripple"),
        "corner-halo" => Some("corner-halo"),
        _ => None,
    }
}

pub fn normalize_intensity(intensity: &str) -> &'static str {
    match intensity.trim().to_ascii_lowercase().as_str() {
        "subtle" => "subtle",
        "vivid" => "vivid",
        _ => "medium",
    }
}

pub fn normalize_color_hex(color_hex: &str, fallback: &str) -> String {
    let trimmed = color_hex.trim();
    if is_valid_hex(trimmed) {
        return trimmed.to_ascii_lowercase();
    }
    let fb = fallback.trim();
    if is_valid_hex(fb) {
        return fb.to_ascii_lowercase();
    }
    "#38bdf8".to_string()
}

fn is_valid_hex(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(|b| b.is_ascii_hexdigit())
}

pub fn should_skip_screen_fx(
    effect: Option<&str>,
    dnd_enabled: bool,
    fullscreen_active: bool,
    hide_in_fullscreen: bool,
    force_preview: bool,
) -> bool {
    if effect.is_none() {
        return true;
    }
    if force_preview {
        return false;
    }
    dnd_enabled || (fullscreen_active && hide_in_fullscreen)
}

pub fn animation_duration_ms(effect: &str) -> u64 {
    match effect {
        "top-ripple" => 1550,
        "corner-halo" => 1700,
        _ => 1750,
    }
}

fn pending_slot() -> &'static Mutex<Option<ScreenFxPlayPayload>> {
    PENDING_SCREEN_FX.get_or_init(|| Mutex::new(None))
}

fn apply_click_through_ex_style(win: &WebviewWindow) {
    set_overlay_force_click_through(win, true);
    if let Ok(raw_hwnd) = win.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            let cur = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            let desired = (cur
                | WS_EX_TRANSPARENT.0
                | WS_EX_LAYERED.0
                | WS_EX_TOOLWINDOW.0
                | WS_EX_NOACTIVATE.0)
                & !WS_EX_APPWINDOW.0;
            if desired != cur {
                SetWindowLongW(hwnd, GWL_EXSTYLE, desired as i32);
            }
            let corner_pref = DWMWCP_DONOTROUND;
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &corner_pref as *const _ as *const _,
                std::mem::size_of_val(&corner_pref) as u32,
            );
            let _ = SetWindowPos(
                hwnd,
                HWND::default(),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
    }
}

fn schedule_auto_hide(app: AppHandle, gen: u64, effect: String) {
    let hide_after_ms = animation_duration_ms(&effect) + 180;
    let _ = thread::Builder::new()
        .name("lumina-screen-fx-hide".to_string())
        .spawn(move || {
            thread::sleep(Duration::from_millis(hide_after_ms));
            if SCREEN_FX_GEN.load(Ordering::Acquire) != gen {
                return;
            }
            SCREEN_FX_ACTIVE.store(false, Ordering::Release);
            if let Some(win) = app.get_webview_window(SCREEN_FX_LABEL) {
                set_window_cloaked(&win, true);
                let _ = win.hide();
            }
        });
}

fn emit_and_reveal(app: &AppHandle, win: &WebviewWindow, payload: ScreenFxPlayPayload) {
    let gen = payload.play_id;
    let effect = payload.effect.clone();
    SCREEN_FX_ACTIVE.store(true, Ordering::Release);
    apply_click_through_ex_style(win);
    let _ = win.show();
    apply_click_through_ex_style(win);
    set_window_cloaked(win, false);
    let _ = app.emit_to(SCREEN_FX_LABEL, "screen-fx:play", &payload);
    schedule_auto_hide(app.clone(), gen, effect);
}

pub fn on_screen_fx_ready(app: &AppHandle, win: &WebviewWindow) {
    let pending = pending_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    if let Some(payload) = pending {
        if SCREEN_FX_GEN.load(Ordering::Acquire) == payload.play_id {
            emit_and_reveal(app, win, payload);
            return;
        }
    }
    SCREEN_FX_ACTIVE.store(false, Ordering::Release);
    set_window_cloaked(win, true);
    let _ = win.hide();
}

/// Must be called off the main UI thread (e.g. via `tauri::async_runtime::spawn_blocking`)
/// because `WebviewWindowBuilder::build()` waits on the main UI message pump on Windows.
pub fn trigger_screen_fx_window(
    app: &AppHandle,
    effect: &str,
    color_hex: &str,
    intensity: &str,
    force_preview: bool,
) -> Result<bool, String> {
    if is_app_shutting_down() {
        return Ok(false);
    }
    let Some(state) = app.try_state::<AppState>() else {
        return Ok(false);
    };
    let _build_guard = SCREEN_FX_BUILD_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let cur = state.settings.get();
    let normalized_effect = normalize_effect(effect);
    let is_fullscreen = state.interaction.is_fullscreen();
    if should_skip_screen_fx(
        normalized_effect,
        cur.dnd_enabled,
        is_fullscreen,
        cur.hide_in_fullscreen,
        force_preview,
    ) {
        return Ok(false);
    }
    let effect_name = normalized_effect.unwrap();
    let intensity_name = normalize_intensity(intensity);
    let resolved_color = normalize_color_hex(color_hex, &cur.accent_color);

    let (mon, _work) = get_monitor_rect_by_index(cur.notch_monitor_index);
    let scale = list_monitors()
        .into_iter()
        .find(|m| {
            if cur.notch_monitor_index >= 0 {
                m.index == cur.notch_monitor_index
            } else {
                m.is_primary
            }
        })
        .map(|m| m.scale)
        .unwrap_or(1.0)
        .clamp(0.75, 4.0);
    let logical_w = (mon.w as f64 / scale).max(320.0);
    let logical_h = (mon.h as f64 / scale).max(200.0);

    let win = if let Some(existing) = app.get_webview_window(SCREEN_FX_LABEL) {
        existing
    } else {
        let created = WebviewWindowBuilder::new(
            app,
            SCREEN_FX_LABEL,
            WebviewUrl::App("index.html?window=screen-fx".into()),
        )
        .additional_browser_args(WEBVIEW2_BROWSER_ARGS)
        .title("Lumina Screen FX")
        .inner_size(logical_w, logical_h)
        .transparent(true)
        .decorations(false)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false)
        .visible(false)
        .build()
        .map_err(|e| format!("Failed to create screen-fx window: {e}"))?;

        let cleanup_win = created.clone();
        let cleanup_app = app.clone();
        created.on_window_event(move |ev| {
            if matches!(ev, WindowEvent::Destroyed) {
                unregister_overlay_hwnd(&cleanup_win);
                SCREEN_FX_ACTIVE.store(false, Ordering::Release);
                if let Some(st) = cleanup_app.try_state::<AppState>() {
                    st.ready_overlays
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(SCREEN_FX_LABEL);
                }
            }
        });
        created
    };

    // Always cloak + guard styles + force click-through + exclude capture before showing.
    set_window_cloaked(&win, true);
    register_overlay_hwnd(&win);
    disable_window_transitions(&win);
    install_overlay_style_guard(&win, true, mon.x, mon.y);
    set_overlay_force_click_through(&win, true);
    apply_click_through_ex_style(&win);
    set_window_capture_excluded(&win, !state.backdrop.is_capture_paused());
    move_and_resize_if_changed(&win, mon.x, mon.y, mon.w, mon.h);

    let play_id = SCREEN_FX_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let payload = ScreenFxPlayPayload {
        effect: effect_name.to_string(),
        color_hex: resolved_color,
        intensity: intensity_name.to_string(),
        notch_x_norm: 0.5,
        is_mac_notch: cur.notch_visual_style == "notch",
        play_id,
    };

    let is_ready = state
        .ready_overlays
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(SCREEN_FX_LABEL);

    if is_ready {
        emit_and_reveal(app, &win, payload);
    } else {
        SCREEN_FX_ACTIVE.store(true, Ordering::Release);
        *pending_slot().lock().unwrap_or_else(|e| e.into_inner()) = Some(payload);
        let _ = win.show();
        apply_click_through_ex_style(&win);

        // Safety watchdog: never leave SCREEN_FX_ACTIVE stuck if frontend fails to report ready.
        let wd_app = app.clone();
        let _ = thread::Builder::new()
            .name("lumina-screen-fx-wd".to_string())
            .spawn(move || {
                thread::sleep(Duration::from_millis(4000));
                if SCREEN_FX_GEN.load(Ordering::Acquire) != play_id {
                    return;
                }
                let still_pending = pending_slot()
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .as_ref()
                    .is_some_and(|p| p.play_id == play_id);
                if still_pending {
                    let _ = pending_slot().lock().unwrap_or_else(|e| e.into_inner()).take();
                    SCREEN_FX_ACTIVE.store(false, Ordering::Release);
                    if let Some(w) = wd_app.get_webview_window(SCREEN_FX_LABEL) {
                        set_window_cloaked(&w, true);
                        let _ = w.hide();
                    }
                }
            });
    }

    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn screen_fx_normalization_and_gating_work() {
        assert_eq!(normalize_effect("edge-glow"), Some("edge-glow"));
        assert_eq!(normalize_effect(" TOP-RIPPLE "), Some("top-ripple"));
        assert_eq!(normalize_effect("corner-halo"), Some("corner-halo"));
        assert_eq!(normalize_effect("off"), None);
        assert_eq!(normalize_effect("laser"), None);

        assert_eq!(normalize_intensity("subtle"), "subtle");
        assert_eq!(normalize_intensity("VIVID"), "vivid");
        assert_eq!(normalize_intensity("extreme"), "medium");

        assert_eq!(normalize_color_hex("#FF6600", "#38bdf8"), "#ff6600");
        assert_eq!(normalize_color_hex("bad", "#a855f7"), "#a855f7");
        assert_eq!(normalize_color_hex("bad", "also-bad"), "#38bdf8");

        assert!(should_skip_screen_fx(None, false, false, false, true));
        assert!(should_skip_screen_fx(Some("edge-glow"), true, false, false, false));
        assert!(!should_skip_screen_fx(Some("edge-glow"), true, false, false, true));
        assert!(should_skip_screen_fx(Some("edge-glow"), false, true, true, false));
        assert!(!should_skip_screen_fx(Some("edge-glow"), false, true, false, false));
        assert!(!should_skip_screen_fx(Some("edge-glow"), false, true, true, true));

        assert_eq!(animation_duration_ms("edge-glow"), 1750);
        assert_eq!(animation_duration_ms("top-ripple"), 1550);
        assert_eq!(animation_duration_ms("corner-halo"), 1700);
    }
}
