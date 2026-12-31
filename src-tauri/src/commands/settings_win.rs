use crate::app_state::{
    apply_power_saver_mode, emit_audio_reactive_to_overlays, sync_appbars_for_settings,
    trim_process_working_set, AppState, ProfileBundleDto,
};
use crate::dock::PinnedApp;
use crate::glass::BackdropStore;
use crate::system::audio::AudioReactiveSample;
use crate::system::settings::AppSettings;
use crate::window_mgr::overlay::{
    cloak_and_hide_window_before_destroy, configure_settings_window, get_primary_monitor_rect,
    install_settings_toolwindow_guard, is_app_shutting_down, position_dock_window,
    reposition_all_overlays, set_settings_force_toolwindow, set_window_capture_excluded,
    set_window_cloaked, sync_secondary_dock_windows, unregister_overlay_hwnd, MonitorRect,
    WEBVIEW2_BROWSER_ARGS,
};
use crate::window_mgr::spotlight::hide_spotlight_window;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager, PhysicalPosition, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Dwm::DwmFlush;
use windows::Win32::UI::WindowsAndMessaging::{
    SetWindowPos, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER,
};

#[tauri::command]
pub fn export_profile_json(state: State<AppState>) -> Result<String, String> {
    let settings = state.settings.get();
    let pinned_apps = state
        .dock
        .get_items()
        .into_iter()
        .filter(|i| i.pinned)
        .map(|i| PinnedApp {
            id: i.id,
            name: i.name,
            exe_path: i.exe_path,
        })
        .collect();
    let widgets = state.widgets.list();
    let bundle = ProfileBundleDto {
        schema_version: 1,
        settings,
        pinned_apps,
        widgets,
    };
    serde_json::to_string_pretty(&bundle).map_err(|e| format!("Failed to serialize profile: {e}"))
}

#[tauri::command]
pub fn import_profile_json(
    json: String,
    app: tauri::AppHandle,
    state: State<AppState>,
) -> Result<AppSettings, String> {
    let bundle: ProfileBundleDto =
        serde_json::from_str(&json).map_err(|e| format!("Invalid profile JSON: {e}"))?;
    if bundle.schema_version == 0 {
        return Err("Unsupported profile schema version".to_string());
    }
    let saved = apply_app_settings_update(&app, bundle.settings, &state)?;
    if !bundle.pinned_apps.is_empty() {
        let mut desired_ids = Vec::with_capacity(bundle.pinned_apps.len());
        for pin in &bundle.pinned_apps {
            let _ = state.dock.pin_app(&pin.exe_path, Some(pin.name.clone()));
            desired_ids.push(pin.id.clone());
        }
        let items = state.dock.reorder_pins(desired_ids);
        let _ = app.emit("dock:changed", items);
    }
    let optics = saved.glass_optics.clone().unwrap_or_default();
    let _ = app.emit("glass:optics", optics);
    let _ = app.emit("widgets:changed", state.widgets.list());
    Ok(saved)
}

#[tauri::command]
pub fn get_app_settings(state: State<AppState>) -> AppSettings {
    state.settings.get()
}

pub(crate) fn sync_settings_backdrop_region(win: &WebviewWindow, backdrop: &BackdropStore) {
    if win.is_minimized().unwrap_or(false) {
        backdrop.set_region_active("settings", false);
        return;
    }
    let Ok(pos) = win.inner_position() else {
        backdrop.set_region_active("settings", false);
        return;
    };
    let Ok(size) = win.inner_size() else {
        backdrop.set_region_active("settings", false);
        return;
    };
    if size.width == 0 || size.height == 0 {
        backdrop.set_region_active("settings", false);
        return;
    }
    backdrop.set_region("settings", pos.x, pos.y, size.width, size.height, true);
}

pub(crate) fn apply_app_settings_update(
    app: &tauri::AppHandle,
    settings: AppSettings,
    state: &AppState,
) -> Result<AppSettings, String> {
    let prev = state.settings.get();
    let saved = state.settings.update(settings)?;
    let schedule_changed = prev.auto_theme_schedule_enabled != saved.auto_theme_schedule_enabled
        || prev.auto_theme_day_preset != saved.auto_theme_day_preset
        || prev.auto_theme_night_preset != saved.auto_theme_night_preset
        || prev.auto_theme_day_hour != saved.auto_theme_day_hour
        || prev.auto_theme_night_hour != saved.auto_theme_night_hour;
    if schedule_changed {
        *state
            .last_auto_preset
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
    }
    if !saved.dnd_link_pomodoro {
        *state
            .dnd_before_pomodoro
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
    }
    state
        .spotlight_enabled
        .store(saved.spotlight_enabled, Ordering::Release);
    if !saved.spotlight_enabled {
        hide_spotlight_window(app, &state.backdrop);
    }
    let game_mode_paused = saved.auto_game_mode_enabled && state.interaction.is_fullscreen();
    let is_eco_or_solid = saved.performance_mode != "full";
    let is_solid = saved.performance_mode == "solid";
    let reactive_on = saved.music_reactive_glass && !game_mode_paused && !is_eco_or_solid;
    state
        .music_reactive_enabled
        .store(reactive_on, Ordering::Release);
    if !reactive_on {
        emit_audio_reactive_to_overlays(app, &saved, AudioReactiveSample::ZERO);
    }
    state.interaction.apply_settings(&saved);
    state.notifications.set_config(
        saved.notch_handle_notifications,
        saved.notch_suppress_windows_toasts,
    );
    state
        .ai_agents
        .set_enabled(saved.notch_enabled && saved.notch_show_agent_activity);
    state.backdrop.set_solid_mode(is_solid);
    apply_power_saver_mode(
        is_eco_or_solid,
        &state.backdrop,
        &state.brightness,
        &state.metrics,
        &state.sys_status,
        &state.dock,
        &state.weather,
        &state.ai_agents,
    );
    let snap = state.interaction.snapshot();

    let notch_visible = saved.notch_enabled && !snap.fullscreen_active;
    state.backdrop.set_region_active("notch", notch_visible);
    if let Some(notch) = app.get_webview_window("notch") {
        if notch_visible {
            set_window_cloaked(&notch, false);
        } else {
            let _ = notch.set_ignore_cursor_events(true);
            set_window_cloaked(&notch, true);
        }
    }
    let win_key_enabled = saved.dock_enabled && saved.dock_intercept_win_key;
    state.win_key.set_enabled(win_key_enabled);
    state
        .taskbar
        .set_external_guardian_active(win_key_enabled && state.win_key.is_subprocess_alive());
    let hide_taskbar = saved.dock_enabled && saved.dock_hide_taskbar;
    state.taskbar.set_hidden(hide_taskbar);
    sync_appbars_for_settings(
        app,
        &state.top_appbar,
        &state.bottom_appbar,
        &saved,
        snap.fullscreen_active,
    );
    let monitors_changed = prev.notch_monitor_index != saved.notch_monitor_index
        || prev.dock_monitor_index != saved.dock_monitor_index;
    let dock_visible = saved.dock_enabled && !snap.fullscreen_active;
    if monitors_changed {
        let dock_ready = state
            .ready_overlays
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains("dock");
        reposition_all_overlays(
            app,
            &state.backdrop,
            &state.interaction,
            &saved,
            &state.brightness,
            false,
            dock_ready,
        );
    } else {
        let _ = position_dock_window(
            app,
            &state.backdrop,
            hide_taskbar,
            dock_visible,
            !state.backdrop.is_capture_paused(),
            &saved.dock_visual_style,
            false,
        );
    }
    sync_secondary_dock_windows(app, &state.backdrop, &saved, dock_visible);
    let _ = app.emit("dock:reposition", ());
    let _ = app.emit("settings:changed", &saved);
    Ok(saved)
}

#[tauri::command]
pub fn update_app_settings(
    app: tauri::AppHandle,
    settings: AppSettings,
    state: State<AppState>,
) -> Result<AppSettings, String> {
    apply_app_settings_update(&app, settings, &state)
}

static SETTINGS_OPENING: AtomicBool = AtomicBool::new(false);
pub(crate) static SETTINGS_REVEAL_ORIGIN: OnceLock<Mutex<&'static str>> = OnceLock::new();
static SETTINGS_GLIDE_GEN: AtomicU64 = AtomicU64::new(0);

pub(crate) fn normalize_settings_origin(origin: Option<&str>) -> &'static str {
    match origin.map(|s| s.trim()) {
        Some("notch") => "notch",
        Some("dock") => "dock",
        _ => "center",
    }
}

pub(crate) fn compute_settings_glide_bounds(
    mon: MonitorRect,
    scale: f64,
    origin: &str,
) -> (i32, i32, i32, i32, i32) {
    let phys_w = (940.0 * scale).round() as i32;
    let phys_h = (660.0 * scale).round() as i32;
    let target_x = mon.x + (mon.w - phys_w) / 2;
    let target_y = mon.y + (mon.h - phys_h) / 2;
    let start_y = match origin {
        "notch" => (mon.y + (42.0 * scale).round() as i32).min(target_y),
        "dock" => (mon.y + mon.h - phys_h - (56.0 * scale).round() as i32).max(target_y),
        _ => target_y,
    };
    (target_x, start_y, target_y, phys_w, phys_h)
}

pub(crate) fn compute_settings_spring_y(
    start_y: i32,
    target_y: i32,
    t: f64,
    mon: MonitorRect,
    phys_h: i32,
    scale: f64,
) -> i32 {
    if t <= 0.0 {
        return start_y;
    }
    if t >= 1.0 {
        return target_y;
    }
    let delta = (target_y - start_y) as f64;
    if delta.abs() < 1.0 {
        return target_y;
    }
    let damping = 4.6_f64;
    let freq = 4.6_f64;
    let end_val = 1.0 - (-damping).exp() * freq.cos();
    let raw = 1.0 - (-damping * t).exp() * (freq * t).cos() + t * (1.0 - end_val);
    let max_overshoot = 10.0 * scale;
    let raw_y = if raw > 1.0 {
        let ratio = (max_overshoot / (delta.abs() * 0.067)).min(1.0);
        target_y as f64 + (raw - 1.0) * delta * ratio
    } else {
        start_y as f64 + delta * raw
    };
    let min_y = mon.y as f64;
    let max_y = (mon.y + mon.h - phys_h).max(mon.y) as f64;
    raw_y.round().clamp(min_y, max_y) as i32
}

pub(crate) fn spawn_settings_glide_animation(
    win: WebviewWindow,
    app: tauri::AppHandle,
    origin: &'static str,
) {
    let mon = get_primary_monitor_rect();
    let scale = win.scale_factor().unwrap_or(1.0);
    let (target_x, start_y, target_y, _, phys_h) =
        compute_settings_glide_bounds(mon, scale, origin);
    let _ = win.emit("settings:reveal", serde_json::json!({ "origin": origin }));
    if start_y == target_y {
        return;
    }
    let Ok(raw_hwnd) = win.hwnd() else {
        return;
    };
    let hwnd_val = raw_hwnd.0 as isize;
    let my_gen = SETTINGS_GLIDE_GEN.fetch_add(1, Ordering::AcqRel) + 1;

    let _ = std::thread::Builder::new()
        .name("lumina-settings-glide".to_string())
        .spawn(move || {
            const DURATION_MS: f64 = 380.0;
            let start = Instant::now();
            let mut last_y = start_y;
            loop {
                if is_app_shutting_down()
                    || SETTINGS_GLIDE_GEN.load(Ordering::Acquire) != my_gen
                    || app.get_webview_window("settings").is_none()
                {
                    break;
                }
                let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
                let t = (elapsed_ms / DURATION_MS).clamp(0.0, 1.0);
                let cur_y = compute_settings_spring_y(start_y, target_y, t, mon, phys_h, scale);
                if cur_y != last_y || t >= 1.0 {
                    last_y = cur_y;
                    unsafe {
                        let _ = SetWindowPos(
                            HWND(hwnd_val as _),
                            HWND::default(),
                            target_x,
                            cur_y,
                            0,
                            0,
                            SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                        );
                    }
                    if let Some(state) = app.try_state::<AppState>() {
                        sync_settings_backdrop_region(&win, &state.backdrop);
                    }
                }
                if t >= 1.0 {
                    break;
                }
                unsafe {
                    let _ = DwmFlush();
                }
            }
        });
}

fn reveal_existing_settings_window(
    app: &tauri::AppHandle,
    existing: &WebviewWindow,
    section: Option<String>,
    orig: &'static str,
) {
    let is_visible = existing.is_visible().unwrap_or(false);
    let is_minimized = existing.is_minimized().unwrap_or(false);
    if is_visible && !is_minimized {
        set_settings_force_toolwindow(existing, false);
        set_window_cloaked(existing, false);
        let _ = existing.set_focus();
    } else if is_minimized {
        set_settings_force_toolwindow(existing, false);
        set_window_cloaked(existing, false);
        let _ = existing.unminimize();
        let _ = existing.set_focus();
    } else {
        set_settings_force_toolwindow(existing, true);
        set_window_cloaked(existing, true);
        let _ = existing.show();
        unsafe {
            let _ = DwmFlush();
        }
        set_settings_force_toolwindow(existing, false);
        set_window_cloaked(existing, false);
        let _ = existing.set_focus();
    }
    if let Some(state) = app.try_state::<AppState>() {
        sync_settings_backdrop_region(existing, &state.backdrop);
    }
    if let Some(sec) = section {
        let _ = app.emit("settings:navigate", sec);
    }
    let _ = existing.emit("settings:reveal", serde_json::json!({ "origin": orig }));
}

struct SettingsOpenGuard(&'static AtomicBool);

impl Drop for SettingsOpenGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

pub(crate) fn open_settings_window_impl(
    app: &tauri::AppHandle,
    section: Option<String>,
    origin: Option<String>,
) -> Result<(), String> {
    let orig = normalize_settings_origin(origin.as_deref());
    if let Some(existing) = app.get_webview_window("settings") {
        reveal_existing_settings_window(app, &existing, section, orig);
        return Ok(());
    }

    if SETTINGS_OPENING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Ok(());
    }
    let _guard = SettingsOpenGuard(&SETTINGS_OPENING);

    // Re-check after acquiring the guard in case another caller just finished creating it.
    if let Some(existing) = app.get_webview_window("settings") {
        reveal_existing_settings_window(app, &existing, section, orig);
        return Ok(());
    }

    if let Some(state) = app.try_state::<AppState>() {
        state
            .ready_overlays
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove("settings");
    }

    *SETTINGS_REVEAL_ORIGIN
        .get_or_init(|| Mutex::new("center"))
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = orig;

    let url = match section {
        Some(ref sec) => format!("index.html?window=settings&tab={sec}&origin={orig}"),
        None => format!("index.html?window=settings&origin={orig}"),
    };
    let win = WebviewWindowBuilder::new(app, "settings", WebviewUrl::App(url.into()))
        .additional_browser_args(WEBVIEW2_BROWSER_ARGS)
        .title("Lumina Glass · Ajustes")
        .inner_size(940.0, 660.0)
        .min_inner_size(780.0, 540.0)
        .resizable(true)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(false)
        .skip_taskbar(true)
        .visible(false)
        .focused(false)
        .build()
        .map_err(|e| format!("Failed to open settings window: {e}"))?;

    set_window_cloaked(&win, true);
    configure_settings_window(&win);
    install_settings_toolwindow_guard(&win, true);
    let mon = get_primary_monitor_rect();
    let scale = win.scale_factor().unwrap_or(1.0);
    let (target_x, start_y, _, _, _) = compute_settings_glide_bounds(mon, scale, orig);
    let _ = win.set_position(PhysicalPosition::new(target_x, start_y));
    if let Some(state) = app.try_state::<AppState>() {
        set_window_capture_excluded(&win, !state.backdrop.is_capture_paused());
        let _ = win.show();
        set_window_cloaked(&win, true);
        sync_settings_backdrop_region(&win, &state.backdrop);
        let win_ev = win.clone();
        let backdrop_ev = Arc::clone(&state.backdrop);
        let ready_ev = Arc::clone(&state.ready_overlays);
        win.on_window_event(move |event| match event {
            WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                sync_settings_backdrop_region(&win_ev, &backdrop_ev);
            }
            WindowEvent::CloseRequested { .. } => {
                set_settings_force_toolwindow(&win_ev, true);
                cloak_and_hide_window_before_destroy(&win_ev);
                backdrop_ev.set_region_active("settings", false);
            }
            WindowEvent::Destroyed => {
                ready_ev
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove("settings");
                unregister_overlay_hwnd(&win_ev);
                backdrop_ev.remove_region("settings");
                trim_process_working_set();
            }
            _ => {}
        });
    } else {
        let _ = win.show();
        set_window_cloaked(&win, true);
        let win_ev = win.clone();
        win.on_window_event(move |event| match event {
            WindowEvent::CloseRequested { .. } => {
                set_settings_force_toolwindow(&win_ev, true);
                cloak_and_hide_window_before_destroy(&win_ev);
            }
            WindowEvent::Destroyed => {
                unregister_overlay_hwnd(&win_ev);
                trim_process_working_set();
            }
            _ => {}
        });
    }

    let win_fallback = win.clone();
    let app_fallback = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(2500));
        if is_app_shutting_down() || app_fallback.get_webview_window("settings").is_none() {
            return;
        }
        let needs_reveal = if let Some(state) = app_fallback.try_state::<AppState>() {
            let mut ready = state
                .ready_overlays
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            ready.insert("settings".to_string())
        } else {
            true
        };
        if needs_reveal && !is_app_shutting_down() {
            let orig = *SETTINGS_REVEAL_ORIGIN
                .get_or_init(|| Mutex::new("center"))
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            unsafe {
                let _ = DwmFlush();
            }
            set_settings_force_toolwindow(&win_fallback, false);
            set_window_cloaked(&win_fallback, false);
            let _ = win_fallback.set_focus();
            if let Some(state) = app_fallback.try_state::<AppState>() {
                sync_settings_backdrop_region(&win_fallback, &state.backdrop);
            }
            spawn_settings_glide_animation(win_fallback, app_fallback, orig);
        }
    });
    Ok(())
}

#[tauri::command]
pub async fn open_settings_window(
    section: Option<String>,
    origin: Option<String>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || open_settings_window_impl(&app, section, origin))
        .await
        .map_err(|e| format!("Failed to join settings window task: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_origin_normalization_and_glide_bounds() {
        assert_eq!(normalize_settings_origin(Some("notch")), "notch");
        assert_eq!(normalize_settings_origin(Some(" dock ")), "dock");
        assert_eq!(normalize_settings_origin(Some("center")), "center");
        assert_eq!(normalize_settings_origin(Some("other")), "center");
        assert_eq!(normalize_settings_origin(None), "center");

        let mon = MonitorRect {
            x: 0,
            y: 0,
            w: 1920,
            h: 1080,
        };
        let (tx_c, sy_c, ty_c, pw, ph) = compute_settings_glide_bounds(mon, 1.0, "center");
        assert_eq!(pw, 940);
        assert_eq!(ph, 660);
        assert_eq!(tx_c, (1920 - 940) / 2);
        assert_eq!(ty_c, (1080 - 660) / 2);
        assert_eq!(sy_c, ty_c);

        let (tx_n, sy_n, ty_n, _, _) = compute_settings_glide_bounds(mon, 1.0, "notch");
        assert_eq!(tx_n, tx_c);
        assert_eq!(ty_n, ty_c);
        assert!(sy_n < ty_n, "notch origin must start above center");

        let (tx_d, sy_d, ty_d, _, _) = compute_settings_glide_bounds(mon, 1.0, "dock");
        assert_eq!(tx_d, tx_c);
        assert_eq!(ty_d, ty_c);
        assert!(sy_d > ty_d, "dock origin must start below center");

        assert_eq!(compute_settings_spring_y(sy_n, ty_n, 0.0, mon, ph, 1.0), sy_n);
        assert_eq!(compute_settings_spring_y(sy_n, ty_n, 1.0, mon, ph, 1.0), ty_n);
        let peak_n = compute_settings_spring_y(sy_n, ty_n, 0.51, mon, ph, 1.0);
        assert!(
            peak_n > ty_n && peak_n <= ty_n + 10,
            "notch spring should overshoot subtly past center: peak={peak_n} target={ty_n}"
        );
        let peak_d = compute_settings_spring_y(sy_d, ty_d, 0.51, mon, ph, 1.0);
        assert!(
            peak_d < ty_d && peak_d >= ty_d - 10,
            "dock spring should overshoot subtly past center: peak={peak_d} target={ty_d}"
        );
    }
}
