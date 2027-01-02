use crate::app_state::{
    apply_power_saver_mode, emit_audio_reactive_to_overlays, parse_profile_bundle_json,
    sync_appbars_for_settings, trim_process_working_set, AppState, ProfileBundleDto,
};
use crate::dock::PinnedApp;
use crate::glass::BackdropStore;
use crate::system::audio::AudioReactiveSample;
use crate::system::settings::AppSettings;
use crate::window_mgr::overlay::{
    cloak_and_hide_window_before_destroy, configure_settings_window, get_monitor_at_point,
    get_primary_monitor_rect, install_settings_toolwindow_guard, is_app_shutting_down,
    position_dock_window, reposition_all_overlays, set_settings_force_toolwindow,
    set_window_capture_excluded, set_window_cloaked, sync_secondary_dock_windows,
    unregister_overlay_hwnd, MonitorRect, WEBVIEW2_BROWSER_ARGS,
};
use crate::window_mgr::spotlight::hide_spotlight_window;
use serde::{Deserialize, Serialize};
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
    let bundle = parse_profile_bundle_json(&json)?;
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
    if prev.dnd_enabled != saved.dnd_enabled {
        if let Err(err) = state.notifications.set_dnd(saved.dnd_enabled) {
            crate::system::logger::log_warn(
                "dnd",
                &format!("Failed to apply Windows DND from settings update: {err}"),
            );
        }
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

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsSourceRectDto {
    pub source_window: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub radius: f64,
    #[serde(default)]
    pub top_fillet: f64,
    #[serde(default)]
    pub source_split: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SettingsMorphCapsule {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub radius: f64,
    pub top_fillet: f64,
}

#[derive(Debug, Clone)]
pub struct SettingsRevealPlan {
    pub origin: &'static str,
    pub source_window: Option<String>,
    pub start_x: i32,
    pub start_y: i32,
    pub target_x: i32,
    pub target_y: i32,
    pub phys_w: i32,
    pub phys_h: i32,
    pub monitor: MonitorRect,
    pub source_capsule: Option<SettingsMorphCapsule>,
    pub source_split: f64,
    pub anim_speed: f64,
    pub delta_center_x: f64,
    pub delta_center_y: f64,
}

static SETTINGS_OPENING: AtomicBool = AtomicBool::new(false);
pub(crate) static SETTINGS_REVEAL_ORIGIN: OnceLock<Mutex<&'static str>> = OnceLock::new();
pub(crate) static SETTINGS_REVEAL_PLAN: OnceLock<Mutex<Option<SettingsRevealPlan>>> =
    OnceLock::new();
static SETTINGS_GLIDE_GEN: AtomicU64 = AtomicU64::new(0);
static SETTINGS_WARM_REVEAL_GEN: AtomicU64 = AtomicU64::new(0);
static SETTINGS_WARM_REVEAL_PENDING: AtomicBool = AtomicBool::new(false);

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

#[cfg(test)]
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

/// Shared analytic underdamped spring curve mirrored verbatim in `settingsMotion.ts`.
#[cfg(test)]
pub(crate) fn eval_settings_morph_progress(t: f64) -> f64 {
    if t <= 0.0 {
        return 0.0;
    }
    if t >= 1.0 {
        return 1.0;
    }
    const ZETA: f64 = 0.72;
    const OMEGA_N: f64 = 8.4;
    let sqrt_term = (1.0 - ZETA * ZETA).sqrt();
    let omega_d = OMEGA_N * sqrt_term;
    let k = ZETA / sqrt_term;
    let raw_at = |x: f64| -> f64 {
        1.0 - (-ZETA * OMEGA_N * x).exp() * ((omega_d * x).cos() + k * (omega_d * x).sin())
    };
    let end_val = raw_at(1.0);
    raw_at(t) + t * t * (1.0 - end_val)
}

#[cfg(test)]
pub(crate) fn compute_settings_morph_axis(
    start: i32,
    target: i32,
    p: f64,
    min_bound: i32,
    max_bound: i32,
    max_overshoot_px: f64,
) -> i32 {
    if p <= 0.0 {
        return start.clamp(min_bound, max_bound.max(min_bound));
    }
    let delta = (target - start) as f64;
    if delta.abs() < 0.5 {
        return target.clamp(min_bound, max_bound.max(min_bound));
    }
    let raw = if p > 1.0 {
        let overshoot_px = (p - 1.0) * delta;
        let capped = overshoot_px.clamp(-max_overshoot_px, max_overshoot_px);
        target as f64 + capped
    } else {
        start as f64 + delta * p
    };
    raw.round()
        .clamp(min_bound as f64, max_bound.max(min_bound) as f64) as i32
}

/// Exact critically-damped liquid spring shared with `DockApp.tsx` panel-to-panel morphing
/// (`stiffness = 420 * speed`, `damping = 30 * sqrt(speed)`, 4ms sub-steps).
pub(crate) fn step_settings_dock_spring(
    pos: &mut f64,
    vel: &mut f64,
    target: f64,
    dt: f64,
    speed: f64,
) -> bool {
    let safe_dt = dt.clamp(0.001, 0.025);
    let safe_speed = speed.clamp(0.6, 1.6);
    let sub_steps = (safe_dt / 0.004).ceil().max(1.0) as usize;
    let h = safe_dt / sub_steps as f64;
    let stiffness = 420.0 * safe_speed;
    let damping = 30.0 * safe_speed.sqrt();
    let fade = (-damping * h).exp();

    for _ in 0..sub_steps {
        *vel = (*vel + (target - *pos) * stiffness * h) * fade;
        *pos += *vel * h;
    }

    if (target - *pos).abs() < 0.25 && vel.abs() < 0.2 {
        *pos = target;
        *vel = 0.0;
        true
    } else {
        false
    }
}

pub(crate) fn compute_settings_morph_plan(
    mon: MonitorRect,
    scale: f64,
    origin: &'static str,
    source_window: Option<String>,
    source_phys: Option<(i32, i32, i32, i32, f64, f64)>,
    anim_speed: f64,
) -> SettingsRevealPlan {
    let safe_scale = scale.clamp(0.75, 4.0);
    let safe_speed = anim_speed.clamp(0.6, 1.6);
    let phys_w = (940.0 * safe_scale).round() as i32;
    let phys_h = (660.0 * safe_scale).round() as i32;
    let mon_max_x = (mon.x + mon.w - phys_w).max(mon.x);
    let mon_max_y = (mon.y + mon.h - phys_h).max(mon.y);
    let target_x = (mon.x + (mon.w - phys_w) / 2).clamp(mon.x, mon_max_x);
    let target_y = (mon.y + (mon.h - phys_h) / 2).clamp(mon.y, mon_max_y);

    if let Some((sx, sy, sw, sh, radius, top_fillet)) = source_phys {
        let sw_eff = sw.clamp((120.0 * safe_scale).round() as i32, phys_w);
        let sh_eff = sh.clamp((48.0 * safe_scale).round() as i32, phys_h);

        let lo_x = (sx + sw_eff - phys_w).max(mon.x);
        let hi_x = sx.min(mon_max_x);
        let start_x = if lo_x <= hi_x {
            target_x.clamp(lo_x, hi_x)
        } else {
            target_x
        };

        let lo_y = (sy + sh_eff - phys_h).max(mon.y);
        let hi_y = sy.min(mon_max_y);
        let start_y = if lo_y <= hi_y {
            target_y.clamp(lo_y, hi_y)
        } else {
            target_y
        };

        let cap_w = (sw_eff as f64 / safe_scale).clamp(120.0, 940.0);
        let cap_h = (sh_eff as f64 / safe_scale).clamp(48.0, 660.0);
        let cap_x = ((sx - start_x) as f64 / safe_scale).clamp(0.0, (940.0 - cap_w).max(0.0));
        let cap_y = ((sy - start_y) as f64 / safe_scale).clamp(0.0, (660.0 - cap_h).max(0.0));
        let safe_radius = if radius.is_finite() {
            radius.clamp(0.0, 40.0)
        } else {
            24.0
        };
        let safe_fillet = if top_fillet.is_finite() {
            top_fillet.clamp(0.0, 24.0)
        } else {
            0.0
        };
        let from_cx = sx as f64 + sw as f64 * 0.5;
        let from_cy = sy as f64 + sh as f64 * 0.5;
        let to_cx = target_x as f64 + phys_w as f64 * 0.5;
        let to_cy = target_y as f64 + phys_h as f64 * 0.5;
        let delta_center_x = (to_cx - from_cx) / safe_scale;
        let delta_center_y = (to_cy - from_cy) / safe_scale;

        SettingsRevealPlan {
            origin,
            source_window,
            start_x,
            start_y,
            target_x,
            target_y,
            phys_w,
            phys_h,
            monitor: mon,
            source_capsule: Some(SettingsMorphCapsule {
                x: cap_x,
                y: cap_y,
                w: cap_w,
                h: cap_h,
                radius: safe_radius,
                top_fillet: safe_fillet,
            }),
            source_split: 0.0,
            anim_speed: safe_speed,
            delta_center_x,
            delta_center_y,
        }
    } else {
        let (gx, sy, gy, gw, gh) = compute_settings_glide_bounds(mon, safe_scale, origin);
        SettingsRevealPlan {
            origin,
            source_window: None,
            start_x: gx,
            start_y: sy,
            target_x: gx,
            target_y: gy,
            phys_w: gw,
            phys_h: gh,
            monitor: mon,
            source_capsule: None,
            source_split: 0.0,
            anim_speed: safe_speed,
            delta_center_x: 0.0,
            delta_center_y: (gy - sy) as f64 / safe_scale,
        }
    }
}

type SourcePhysRect = (i32, i32, i32, i32, f64, f64);

struct ResolvedSourceRect {
    mon: MonitorRect,
    est_scale: f64,
    source_window: Option<String>,
    source_phys: Option<SourcePhysRect>,
    source_split: f64,
}

fn resolve_source_rect_on_monitor(
    app: &tauri::AppHandle,
    source_rect: Option<&SettingsSourceRectDto>,
) -> ResolvedSourceRect {
    if let Some(src) = source_rect {
        if src.x.is_finite()
            && src.y.is_finite()
            && src.w.is_finite()
            && src.h.is_finite()
            && src.w > 1.0
            && src.h > 1.0
        {
            if let Some(src_win) = app.get_webview_window(&src.source_window) {
                let src_pos = src_win.outer_position().unwrap_or_default();
                let src_scale = src_win.scale_factor().unwrap_or(1.0).clamp(0.75, 4.0);
                let sx = src_pos.x + (src.x * src_scale).round() as i32;
                let sy = src_pos.y + (src.y * src_scale).round() as i32;
                let sw = (src.w * src_scale).round().max(1.0) as i32;
                let sh = (src.h * src_scale).round().max(1.0) as i32;
                let (mon, _, _) = get_monitor_at_point(sx + sw / 2, sy + sh / 2);
                let split = if src.source_split.is_finite() {
                    src.source_split.clamp(0.0, 1.0)
                } else {
                    0.0
                };
                return ResolvedSourceRect {
                    mon,
                    est_scale: src_scale,
                    source_window: Some(src.source_window.clone()),
                    source_phys: Some((sx, sy, sw, sh, src.radius, src.top_fillet)),
                    source_split: split,
                };
            }
        }
    }
    ResolvedSourceRect {
        mon: get_primary_monitor_rect(),
        est_scale: 1.0,
        source_window: None,
        source_phys: None,
        source_split: 0.0,
    }
}

fn store_settings_reveal_plan(plan: &SettingsRevealPlan) {
    *SETTINGS_REVEAL_ORIGIN
        .get_or_init(|| Mutex::new("center"))
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = plan.origin;
    *SETTINGS_REVEAL_PLAN
        .get_or_init(|| Mutex::new(None))
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = Some(plan.clone());
}

fn read_settings_anim_speed(app: &tauri::AppHandle) -> f64 {
    app.try_state::<AppState>()
        .map(|s| s.settings.get().animation_speed)
        .unwrap_or(1.0)
}

pub(crate) fn spawn_settings_glide_animation_with_plan(
    win: WebviewWindow,
    app: tauri::AppHandle,
    plan: SettingsRevealPlan,
) {
    if let Some(ref src_win_id) = plan.source_window {
        let _ = app.emit_to(
            src_win_id.as_str(),
            "settings:morph-handoff",
            serde_json::json!({
                "sourceWindow": src_win_id,
                "instant": true,
                "deltaCenterX": plan.delta_center_x,
                "deltaCenterY": plan.delta_center_y,
                "animSpeed": plan.anim_speed,
            }),
        );
    }
    let _ = win.emit(
        "settings:reveal",
        serde_json::json!({
            "origin": plan.origin,
            "sourceCapsule": plan.source_capsule,
            "sourceSplit": plan.source_split,
            "deltaCenterX": plan.delta_center_x,
            "deltaCenterY": plan.delta_center_y,
            "animSpeed": plan.anim_speed,
        }),
    );
    if plan.start_x == plan.target_x && plan.start_y == plan.target_y {
        return;
    }
    let Ok(raw_hwnd) = win.hwnd() else {
        return;
    };
    let hwnd_val = raw_hwnd.0 as isize;
    let my_gen = SETTINGS_GLIDE_GEN.fetch_add(1, Ordering::AcqRel) + 1;
    let mon = plan.monitor;
    let max_x = (mon.x + mon.w - plan.phys_w).max(mon.x);
    let max_y = (mon.y + mon.h - plan.phys_h).max(mon.y);
    let speed = plan.anim_speed.clamp(0.6, 1.6);

    let _ = std::thread::Builder::new()
        .name("lumina-settings-glide".to_string())
        .spawn(move || {
            // Let WebView2 begin frame 0 in sync before advancing window position.
            unsafe {
                let _ = DwmFlush();
            }
            let start = Instant::now();
            let mut last_tick = start;
            let mut cur_x_f = plan.start_x as f64;
            let mut cur_y_f = plan.start_y as f64;
            let mut vel_x = 0.0_f64;
            let mut vel_y = 0.0_f64;
            let mut last_x = plan.start_x;
            let mut last_y = plan.start_y;
            let target_x_f = plan.target_x as f64;
            let target_y_f = plan.target_y as f64;
            let max_x_f = max_x as f64;
            let max_y_f = max_y as f64;
            let min_x_f = mon.x as f64;
            let min_y_f = mon.y as f64;

            loop {
                if is_app_shutting_down()
                    || SETTINGS_GLIDE_GEN.load(Ordering::Acquire) != my_gen
                    || app.get_webview_window("settings").is_none()
                {
                    break;
                }
                let now = Instant::now();
                let dt = now.duration_since(last_tick).as_secs_f64();
                last_tick = now;
                let timed_out = now.duration_since(start) >= Duration::from_millis(1200);
                let sx_done =
                    step_settings_dock_spring(&mut cur_x_f, &mut vel_x, target_x_f, dt, speed);
                let sy_done =
                    step_settings_dock_spring(&mut cur_y_f, &mut vel_y, target_y_f, dt, speed);
                let settled = (sx_done && sy_done) || timed_out;
                let draw_x = if settled {
                    plan.target_x
                } else {
                    cur_x_f.round().clamp(min_x_f, max_x_f) as i32
                };
                let draw_y = if settled {
                    plan.target_y
                } else {
                    cur_y_f.round().clamp(min_y_f, max_y_f) as i32
                };
                if draw_x != last_x || draw_y != last_y || settled {
                    last_x = draw_x;
                    last_y = draw_y;
                    unsafe {
                        let _ = SetWindowPos(
                            HWND(hwnd_val as _),
                            HWND::default(),
                            draw_x,
                            draw_y,
                            0,
                            0,
                            SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                        );
                    }
                    if let Some(state) = app.try_state::<AppState>() {
                        sync_settings_backdrop_region(&win, &state.backdrop);
                    }
                }
                if settled {
                    break;
                }
                unsafe {
                    let _ = DwmFlush();
                }
            }
        });
}

pub(crate) fn reveal_ready_settings_window(win: WebviewWindow, app: tauri::AppHandle) {
    let plan = SETTINGS_REVEAL_PLAN
        .get_or_init(|| Mutex::new(None))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
        .unwrap_or_else(|| {
            let orig = *SETTINGS_REVEAL_ORIGIN
                .get_or_init(|| Mutex::new("center"))
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let mon = get_primary_monitor_rect();
            let scale = win.scale_factor().unwrap_or(1.0);
            compute_settings_morph_plan(mon, scale, orig, None, None, read_settings_anim_speed(&app))
        });

    set_settings_force_toolwindow(&win, false);
    set_window_cloaked(&win, false);
    let _ = win.set_focus();
    if let Some(state) = app.try_state::<AppState>() {
        sync_settings_backdrop_region(&win, &state.backdrop);
    }
    spawn_settings_glide_animation_with_plan(win, app, plan);
}

fn reveal_existing_settings_window(
    app: &tauri::AppHandle,
    existing: &WebviewWindow,
    section: Option<String>,
    orig: &'static str,
    source_rect: Option<&SettingsSourceRectDto>,
) {
    let is_visible = existing.is_visible().unwrap_or(false);
    let is_minimized = existing.is_minimized().unwrap_or(false);
    if is_visible && !is_minimized {
        if let Some(src) = source_rect {
            let _ = app.emit_to(
                src.source_window.as_str(),
                "settings:morph-handoff",
                serde_json::json!({ "sourceWindow": src.source_window, "instant": false }),
            );
        }
        set_settings_force_toolwindow(existing, false);
        set_window_cloaked(existing, false);
        let _ = existing.set_focus();
        if let Some(state) = app.try_state::<AppState>() {
            sync_settings_backdrop_region(existing, &state.backdrop);
        }
        if let Some(sec) = section {
            let _ = app.emit("settings:navigate", sec);
        }
        let _ = existing.emit(
            "settings:reveal",
            serde_json::json!({
                "origin": "center",
                "sourceCapsule": serde_json::Value::Null,
                "durationMs": 260.0,
            }),
        );
        return;
    }

    let resolved = resolve_source_rect_on_monitor(app, source_rect);
    let win_scale = existing
        .scale_factor()
        .unwrap_or(resolved.est_scale)
        .clamp(0.75, 4.0);
    let anim_speed = read_settings_anim_speed(app);
    let mut plan = compute_settings_morph_plan(
        resolved.mon,
        win_scale,
        orig,
        resolved.source_window,
        resolved.source_phys,
        anim_speed,
    );
    plan.source_split = resolved.source_split;
    let is_maximized = existing.is_maximized().unwrap_or(false);

    if is_maximized {
        if is_minimized {
            set_settings_force_toolwindow(existing, false);
            set_window_cloaked(existing, true);
            let _ = existing.unminimize();
            unsafe {
                let _ = DwmFlush();
            }
            set_window_cloaked(existing, false);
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
        let _ = existing.emit(
            "settings:reveal",
            serde_json::json!({
                "origin": plan.origin,
                "sourceCapsule": serde_json::Value::Null,
                "sourceSplit": 0.0,
                "deltaCenterX": 0.0,
                "deltaCenterY": 0.0,
                "animSpeed": plan.anim_speed,
            }),
        );
        return;
    }

    // Warm reopen: position cloaked at source bounds and wait for JS first morph frame.
    store_settings_reveal_plan(&plan);
    set_settings_force_toolwindow(existing, true);
    set_window_cloaked(existing, true);
    if is_minimized {
        let _ = existing.unminimize();
    }
    let _ = existing.set_position(PhysicalPosition::new(plan.start_x, plan.start_y));
    let _ = existing.show();
    if let Some(state) = app.try_state::<AppState>() {
        sync_settings_backdrop_region(existing, &state.backdrop);
    }
    if let Some(sec) = section {
        let _ = app.emit("settings:navigate", sec);
    }
    let warm_gen = SETTINGS_WARM_REVEAL_GEN.fetch_add(1, Ordering::AcqRel) + 1;
    SETTINGS_WARM_REVEAL_PENDING.store(true, Ordering::SeqCst);
    let _ = existing.emit(
        "settings:prepare-morph",
        serde_json::json!({
            "origin": plan.origin,
            "sourceCapsule": plan.source_capsule,
            "sourceSplit": plan.source_split,
        }),
    );

    let win_fb = existing.clone();
    let app_fb = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(320));
        if is_app_shutting_down()
            || SETTINGS_WARM_REVEAL_GEN.load(Ordering::Acquire) != warm_gen
            || app_fb.get_webview_window("settings").is_none()
        {
            return;
        }
        if SETTINGS_WARM_REVEAL_PENDING.swap(false, Ordering::SeqCst) {
            unsafe {
                let _ = DwmFlush();
            }
            reveal_ready_settings_window(win_fb, app_fb);
        }
    });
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
    open_settings_window_with_source(app, section, origin, None)
}

pub(crate) fn open_settings_window_with_source(
    app: &tauri::AppHandle,
    section: Option<String>,
    origin: Option<String>,
    source_rect: Option<SettingsSourceRectDto>,
) -> Result<(), String> {
    let orig = normalize_settings_origin(origin.as_deref());
    if let Some(existing) = app.get_webview_window("settings") {
        reveal_existing_settings_window(app, &existing, section, orig, source_rect.as_ref());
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
        reveal_existing_settings_window(app, &existing, section, orig, source_rect.as_ref());
        return Ok(());
    }

    if let Some(state) = app.try_state::<AppState>() {
        state
            .ready_overlays
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove("settings");
    }

    let resolved = resolve_source_rect_on_monitor(app, source_rect.as_ref());
    let anim_speed = read_settings_anim_speed(app);
    let mut plan = compute_settings_morph_plan(
        resolved.mon,
        resolved.est_scale,
        orig,
        resolved.source_window.clone(),
        resolved.source_phys,
        anim_speed,
    );
    plan.source_split = resolved.source_split;
    store_settings_reveal_plan(&plan);

    let mut url = match section {
        Some(ref sec) => format!("index.html?window=settings&tab={sec}&origin={orig}"),
        None => format!("index.html?window=settings&origin={orig}"),
    };
    if let Some(ref cap) = plan.source_capsule {
        url.push_str(&format!(
            "&sx={:.1}&sy={:.1}&sw={:.1}&sh={:.1}&sr={:.1}&sf={:.1}",
            cap.x, cap.y, cap.w, cap.h, cap.radius, cap.top_fillet
        ));
        if plan.source_split > 0.01 {
            url.push_str(&format!("&ss={:.2}", plan.source_split));
        }
    }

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
    let actual_scale = win
        .scale_factor()
        .unwrap_or(resolved.est_scale)
        .clamp(0.75, 4.0);
    if (actual_scale - resolved.est_scale).abs() > 0.01 {
        plan = compute_settings_morph_plan(
            resolved.mon,
            actual_scale,
            orig,
            resolved.source_window,
            resolved.source_phys,
            anim_speed,
        );
        plan.source_split = resolved.source_split;
        store_settings_reveal_plan(&plan);
    }
    let _ = win.set_position(PhysicalPosition::new(plan.start_x, plan.start_y));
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
            WindowEvent::CloseRequested { api, .. } => {
                SETTINGS_GLIDE_GEN.fetch_add(1, Ordering::AcqRel);
                SETTINGS_WARM_REVEAL_GEN.fetch_add(1, Ordering::AcqRel);
                SETTINGS_WARM_REVEAL_PENDING.store(false, Ordering::SeqCst);
                set_settings_force_toolwindow(&win_ev, true);
                if !is_app_shutting_down() {
                    api.prevent_close();
                    set_window_cloaked(&win_ev, true);
                    let _ = win_ev.hide();
                    backdrop_ev.set_region_active("settings", false);
                    let _ = win_ev.emit("settings:hidden", ());
                } else {
                    cloak_and_hide_window_before_destroy(&win_ev);
                    backdrop_ev.set_region_active("settings", false);
                }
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
                SETTINGS_GLIDE_GEN.fetch_add(1, Ordering::AcqRel);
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
            unsafe {
                let _ = DwmFlush();
            }
            reveal_ready_settings_window(win_fallback, app_fallback);
        }
    });
    Ok(())
}

#[tauri::command]
pub async fn notify_settings_morph_ready(app: tauri::AppHandle) -> Result<(), String> {
    if is_app_shutting_down() {
        return Ok(());
    }
    if !SETTINGS_WARM_REVEAL_PENDING.swap(false, Ordering::SeqCst) {
        return Ok(());
    }
    let _ = tauri::async_runtime::spawn_blocking(|| unsafe {
        let _ = DwmFlush();
    })
    .await;
    if is_app_shutting_down() {
        return Ok(());
    }
    if let Some(win) = app.get_webview_window("settings") {
        reveal_ready_settings_window(win, app);
    }
    Ok(())
}

#[tauri::command]
pub async fn open_settings_window(
    section: Option<String>,
    origin: Option<String>,
    source_rect: Option<SettingsSourceRectDto>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        open_settings_window_with_source(&app, section, origin, source_rect)
    })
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

    #[test]
    fn settings_morph_curve_and_plan_overlap_sources() {
        assert_eq!(eval_settings_morph_progress(0.0), 0.0);
        assert_eq!(eval_settings_morph_progress(1.0), 1.0);
        let mid = eval_settings_morph_progress(0.54);
        assert!(mid > 1.0 && mid < 1.06, "expected subtle overshoot at 0.54: {mid}");

        let mon = MonitorRect {
            x: 0,
            y: 0,
            w: 1920,
            h: 1080,
        };

        // Launchpad source at bottom-center (848x488)
        let lp_plan = compute_settings_morph_plan(
            mon,
            1.0,
            "dock",
            Some("dock".to_string()),
            Some((536, 510, 848, 488, 26.0, 0.0)),
            1.0,
        );
        let lp_cap = lp_plan.source_capsule.expect("launchpad capsule expected");
        assert_eq!(lp_plan.start_x + lp_cap.x.round() as i32, 536);
        assert_eq!(lp_plan.start_y + lp_cap.y.round() as i32, 510);
        assert!((lp_cap.w - 848.0).abs() < 0.1);
        assert!((lp_cap.h - 488.0).abs() < 0.1);
        assert!(lp_plan.start_y > lp_plan.target_y);

        // Notch source at top-center with fillet ears
        let notch_plan = compute_settings_morph_plan(
            mon,
            1.0,
            "notch",
            Some("notch".to_string()),
            Some((718, 0, 484, 310, 22.0, 12.0)),
            1.0,
        );
        let n_cap = notch_plan.source_capsule.expect("notch capsule expected");
        assert_eq!(notch_plan.start_y, 0);
        assert_eq!(notch_plan.start_y + n_cap.y.round() as i32, 0);
        assert!((n_cap.top_fillet - 12.0).abs() < 0.01);

        // Control Center source near bottom-right corner
        let cc_plan = compute_settings_morph_plan(
            mon,
            1.0,
            "dock",
            Some("dock".to_string()),
            Some((1460, 494, 364, 504, 26.0, 0.0)),
            1.0,
        );
        let cc_cap = cc_plan.source_capsule.expect("cc capsule expected");
        assert!(cc_plan.start_x > cc_plan.target_x);
        assert_eq!(cc_plan.start_x + cc_cap.x.round() as i32, 1460);
        assert_eq!(cc_plan.start_y + cc_cap.y.round() as i32, 494);

        // Axis overshoot clamped safely
        let axis_peak = compute_settings_morph_axis(338, 210, 1.15, 0, 420, 10.0);
        assert!(axis_peak >= 200 && axis_peak < 210);

        // Fallback without source rect keeps vertical glide
        let fb = compute_settings_morph_plan(mon, 1.0, "dock", None, None, 1.0);
        assert!(fb.source_capsule.is_none());
        assert_eq!(fb.start_x, fb.target_x);
        assert!(fb.start_y > fb.target_y);

        // Delta center & Dock 420/30 spring convergence
        assert!(lp_plan.delta_center_y < 0.0, "Launchpad is below Settings center");
        assert!(notch_plan.delta_center_y > 0.0, "Notch is above Settings center");
        assert!(cc_plan.delta_center_x < 0.0, "Control Center is right of Settings center");

        let mut pos = 536.0;
        let mut vel = 0.0;
        let mut settled = false;
        for _ in 0..80 {
            if step_settings_dock_spring(&mut pos, &mut vel, 490.0, 0.016, 1.0) {
                settled = true;
                break;
            }
        }
        assert!(settled, "Dock 420/30 spring should converge cleanly");
        assert_eq!(pos, 490.0);
        assert_eq!(vel, 0.0);
    }
}
