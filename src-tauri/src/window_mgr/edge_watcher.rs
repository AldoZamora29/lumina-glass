use super::appbar::{compute_dock_reserve_px, compute_notch_reserve_px, EdgeAppBarGuard};
use super::fullscreen::{check_edges_occupied_on_primary, is_fullscreen_app_active};
use super::overlay::{
    compute_dock_bounds, compute_notch_bounds, get_monitor_at_point, get_primary_monitor_rect,
    get_primary_work_area, move_and_resize_if_changed, reposition_all_overlays,
    reposition_side_hud_to_monitor, set_window_cloaked, MonitorRect,
};
use super::widgets::WidgetManager;
use crate::dock::taskbar::TaskbarGuard;
use crate::dock::win_key::WinKeyHook;
use crate::dock::DockController;
use crate::glass::BackdropStore;
use crate::system::audio::AudioController;
use crate::system::brightness::BrightnessController;
use crate::system::metrics::MetricsController;
use crate::system::settings::{AppSettings, SettingsStore};
use crate::system::sys_status::SystemStatusController;
use crate::system::weather::WeatherController;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use windows::Win32::Foundation::POINT;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;

#[derive(Debug, Clone)]
pub struct EdgeConfig {
    pub trigger_margin_px: i32,
    pub band_top_ratio: f64,
    pub band_bottom_ratio: f64,
    pub dwell_ms: u64,
    pub hide_delay_ms: u64,
    pub exit_hysteresis_px: i32,
}

impl Default for EdgeConfig {
    fn default() -> Self {
        Self {
            trigger_margin_px: 3,
            band_top_ratio: 0.22,
            band_bottom_ratio: 0.78,
            dwell_ms: 85,
            hide_delay_ms: 240,
            exit_hysteresis_px: 24,
        }
    }
}

#[derive(Debug, Clone)]
pub struct InteractionInner {
    pub monitor: MonitorRect,
    pub notch_hit_rect: (i32, i32, i32, i32),
    pub notch_visible: bool,
    pub notch_smart_hidden: bool,
    pub hud_panel_rect: (i32, i32, i32, i32),
    pub side_hud_open: bool,
    pub side_hud_dragging: bool,
    pub side_hud_pinned: bool,
    pub side_hud_osd_active: bool,
    pub side_hud_volume_osd_until: Option<Instant>,
    pub side_hud_follow_cursor_monitor: bool,
    pub edge_enabled: bool,
    pub hide_in_fullscreen: bool,
    pub edge_config: EdgeConfig,
    pub dock_hit_rect: (i32, i32, i32, i32),
    pub dock_panel_hit_rect: Option<(i32, i32, i32, i32)>,
    pub dock_enabled: bool,
    pub dock_display_mode: String,
    pub dock_smart_hide_delay_ms: u64,
    pub dock_launcher_open: bool,
    pub dock_bottom_occupied: bool,
    pub fullscreen_active: bool,
    pub notch_top_occupied: bool,
}

pub struct InteractionState {
    inner: Mutex<InteractionInner>,
}

impl InteractionState {
    pub fn new(
        monitor: MonitorRect,
        notch_hit_rect: (i32, i32, i32, i32),
        hud_panel_rect: (i32, i32, i32, i32),
        dock_hit_rect: (i32, i32, i32, i32),
    ) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(InteractionInner {
                monitor,
                notch_hit_rect,
                notch_visible: true,
                notch_smart_hidden: false,
                hud_panel_rect,
                side_hud_open: false,
                side_hud_dragging: false,
                side_hud_pinned: false,
                side_hud_osd_active: false,
                side_hud_volume_osd_until: None,
                side_hud_follow_cursor_monitor: true,
                edge_enabled: true,
                hide_in_fullscreen: true,
                edge_config: EdgeConfig::default(),
                dock_hit_rect,
                dock_panel_hit_rect: None,
                dock_enabled: true,
                dock_display_mode: "fixed".to_string(),
                dock_smart_hide_delay_ms: 1500,
                dock_launcher_open: false,
                dock_bottom_occupied: false,
                fullscreen_active: false,
                notch_top_occupied: false,
            }),
        })
    }

    pub fn apply_settings(&self, s: &AppSettings) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.side_hud_follow_cursor_monitor = s.side_hud_follow_cursor_monitor;
        g.edge_enabled = s.edge_enabled;
        g.hide_in_fullscreen = s.hide_in_fullscreen;
        g.edge_config.dwell_ms = s.edge_dwell_ms;
        g.edge_config.hide_delay_ms = s.edge_hide_delay_ms;
        g.edge_config.band_top_ratio = s.edge_band_top;
        g.edge_config.band_bottom_ratio = s.edge_band_bottom;
        g.edge_config.trigger_margin_px = s.edge_trigger_margin_px;
        g.notch_visible = s.notch_enabled;
        g.dock_enabled = s.dock_enabled;
        g.dock_display_mode = s.dock_display_mode.clone();
        g.dock_smart_hide_delay_ms = s.dock_smart_hide_delay_ms;
        if !s.dock_enabled {
            g.dock_launcher_open = false;
            g.dock_panel_hit_rect = None;
        }
    }

    pub fn update_layout_rects(
        &self,
        monitor: MonitorRect,
        notch_hit_rect: (i32, i32, i32, i32),
        hud_panel_rect: (i32, i32, i32, i32),
    ) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.monitor = monitor;
        g.notch_hit_rect = notch_hit_rect;
        g.hud_panel_rect = hud_panel_rect;
    }

    pub fn set_notch_hit_rect(&self, rect: (i32, i32, i32, i32)) {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .notch_hit_rect = rect;
    }

    pub fn set_notch_smart_hidden(&self, hidden: bool) {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .notch_smart_hidden = hidden;
    }

    pub fn set_dock_hit_rect(&self, rect: (i32, i32, i32, i32)) {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .dock_hit_rect = rect;
    }

    pub fn set_dock_panel_hit_rect(&self, rect: Option<(i32, i32, i32, i32)>) {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .dock_panel_hit_rect = rect;
    }

    pub fn set_dock_launcher_open(&self, open: bool) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.dock_launcher_open = open;
        if !open {
            g.dock_panel_hit_rect = None;
        }
    }

    pub fn set_hud_panel_rect(&self, rect: (i32, i32, i32, i32)) {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .hud_panel_rect = rect;
    }

    pub fn set_side_hud_osd_active(&self, active: bool) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.side_hud_osd_active = active;
        if !active {
            g.side_hud_volume_osd_until = None;
        }
    }

    pub fn trigger_hud_osd(&self, dur: Duration) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.side_hud_volume_osd_until = Some(Instant::now() + dur);
        g.side_hud_osd_active = true;
    }

    pub fn trigger_volume_osd(&self, dur: Duration) {
        self.trigger_hud_osd(dur);
    }

    pub fn is_fullscreen(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .fullscreen_active
    }

    pub fn set_dock_bottom_occupied(&self, occupied: bool) {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .dock_bottom_occupied = occupied;
    }

    pub fn is_dock_bottom_occupied(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .dock_bottom_occupied
    }

    pub fn set_side_hud_dragging(&self, dragging: bool) {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .side_hud_dragging = dragging;
    }

    pub fn toggle_notch_visible(&self) -> bool {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.notch_visible = !g.notch_visible;
        g.notch_visible
    }

    pub fn set_side_hud_pinned(&self, pinned: bool) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.side_hud_pinned = pinned;
        g.side_hud_open = pinned;
    }

    pub fn toggle_side_hud_pinned(&self) -> bool {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.side_hud_pinned = !g.side_hud_pinned;
        g.side_hud_open = g.side_hud_pinned;
        g.side_hud_pinned
    }

    pub fn is_notch_top_occupied(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .notch_top_occupied
    }

    pub fn set_notch_top_occupied(&self, occupied: bool) {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .notch_top_occupied = occupied;
    }

    pub fn snapshot(&self) -> InteractionInner {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

pub fn point_in_rect_padded(cx: i32, cy: i32, rect: (i32, i32, i32, i32), pad: i32) -> bool {
    let (x, y, w, h) = rect;
    cx >= x - pad && cx <= x + w + pad && cy >= y - pad && cy <= y + h + pad
}

pub fn is_cursor_in_right_trigger_band(
    cx: i32,
    cy: i32,
    mon: MonitorRect,
    cfg: &EdgeConfig,
) -> bool {
    let right_edge = mon.x + mon.w;
    let band_top = mon.y + (mon.h as f64 * cfg.band_top_ratio).round() as i32;
    let band_bottom = mon.y + (mon.h as f64 * cfg.band_bottom_ratio).round() as i32;
    cx >= right_edge - cfg.trigger_margin_px
        && cx <= right_edge + 2
        && cy >= band_top
        && cy <= band_bottom
}

pub fn is_cursor_in_notch_top_trigger_band(
    cx: i32,
    cy: i32,
    notch_hit_rect: (i32, i32, i32, i32),
    scale: f64,
    margin_px: i32,
) -> bool {
    let safe_scale = scale.clamp(0.75, 4.0);
    let pad_x = (16.0 * safe_scale).round() as i32;
    let margin = margin_px.clamp(2, 6);
    let (rx, ry, rw, _) = notch_hit_rect;
    rw > 0 && cx >= rx - pad_x && cx <= rx + rw + pad_x && cy >= ry - 2 && cy <= ry + margin
}

pub fn is_cursor_in_dock_wake_strip(cx: i32, cy: i32, mon: MonitorRect, scale: f64) -> bool {
    let safe_scale = scale.clamp(0.75, 4.0);
    let center_x = mon.x + mon.w / 2;
    let half_w = (110.0 * safe_scale).round() as i32;
    let strip_h = (8.0 * safe_scale).round() as i32;
    (cx - center_x).abs() <= half_w && cy >= mon.y + mon.h - strip_h && cy <= mon.y + mon.h + 2
}

fn get_display_snapshot(app: &AppHandle) -> (MonitorRect, MonitorRect, i32) {
    let mon = get_primary_monitor_rect();
    let work = get_primary_work_area();
    let scale_milli = app
        .get_webview_window("notch")
        .or_else(|| app.get_webview_window("dock"))
        .and_then(|w| w.scale_factor().ok())
        .map(|s| (s * 1000.0).round() as i32)
        .unwrap_or(1000);
    (mon, work, scale_milli)
}

#[allow(clippy::too_many_arguments)]
pub fn spawn_edge_watcher(
    app: AppHandle,
    state: Arc<InteractionState>,
    store: Arc<BackdropStore>,
    audio: Arc<AudioController>,
    brightness: Arc<BrightnessController>,
    taskbar: Arc<TaskbarGuard>,
    win_key: Arc<WinKeyHook>,
    settings: Arc<SettingsStore>,
    widgets: Arc<WidgetManager>,
    metrics: Arc<MetricsController>,
    sys_status: Arc<SystemStatusController>,
    dock: Arc<DockController>,
    weather: Arc<WeatherController>,
    top_appbar: Arc<EdgeAppBarGuard>,
    bottom_appbar: Arc<EdgeAppBarGuard>,
    dock_bottom_occupied: Arc<AtomicBool>,
    side_hud_osd_active: Arc<AtomicBool>,
    ready_overlays: Arc<Mutex<HashSet<String>>>,
) {
    thread::Builder::new()
        .name("edge-watcher".to_string())
        .spawn(move || {
            let mut last_notch_ignore: Option<bool> = None;
            let mut last_dock_ignore: Option<bool> = None;
            let mut last_fullscreen = false;
            let mut fullscreen_enter_start: Option<Instant> = None;
            let mut fullscreen_exit_start: Option<Instant> = None;
            let mut prev_lbutton_down = false;
            let mut last_top_occupied = state.is_notch_top_occupied();
            let mut last_bottom_occupied = dock_bottom_occupied.load(Ordering::Acquire);
            let mut last_display_snapshot = get_display_snapshot(&app);
            let mut last_mon_scale = (last_display_snapshot.0, last_display_snapshot.2);
            let mut current_hud_mon = last_display_snapshot.0;
            let mut edge_dwell_start: Option<Instant> = None;
            let mut notch_top_dwell_start: Option<Instant> = None;
            let mut exit_start: Option<Instant> = None;
            let mut pending_disable_cursor_at: Option<Instant> = None;
            let mut pending_fullscreen_cloak_at: Option<Instant> = None;
            let mut last_audio_poll = Instant::now();
            let mut last_mon_check = Instant::now();
            let mut last_taskbar_enforce = Instant::now();
            let mut last_edges_occupied_poll = Instant::now() - Duration::from_millis(150);

            loop {
                if super::overlay::is_app_shutting_down() {
                    break;
                }
                thread::sleep(Duration::from_millis(25));
                if super::overlay::is_app_shutting_down() {
                    break;
                }

                // Track foreground window MRU/active state every 25ms (Item 4).
                dock.track_foreground_window();

                if last_mon_check.elapsed() >= Duration::from_secs(3) {
                    last_mon_check = Instant::now();
                    let next_snap = get_display_snapshot(&app);
                    let next_mon_scale = (next_snap.0, next_snap.2);
                    let mon_scale_changed = next_mon_scale != last_mon_scale;
                    let cur_settings = settings.get();
                    let mon = next_snap.0;
                    let work = next_snap.1;
                    let scale = next_snap.2 as f64 / 1000.0;
                    let expected_notch_px = compute_notch_reserve_px(scale);
                    let effective_dock_margin = if cur_settings.dock_visual_style == "floating" {
                        cur_settings.dock_bottom_margin
                    } else {
                        0
                    };
                    let expected_dock_px = compute_dock_reserve_px(
                        scale,
                        cur_settings.dock_icon_size,
                        effective_dock_margin,
                    );
                    let fixed_notch = cur_settings.notch_enabled
                        && cur_settings.notch_display_mode == "fixed"
                        && !last_fullscreen;
                    let fixed_dock = cur_settings.dock_enabled
                        && cur_settings.dock_display_mode == "fixed"
                        && !last_fullscreen;

                    if mon_scale_changed {
                        last_mon_scale = next_mon_scale;
                        top_appbar.set_reserved(fixed_notch, mon, expected_notch_px);
                        bottom_appbar.set_reserved_with_anchor(
                            fixed_dock,
                            mon,
                            expected_dock_px,
                            cur_settings.dock_hide_taskbar,
                        );
                    } else {
                        if fixed_notch && work.y < mon.y + expected_notch_px - 2 {
                            top_appbar.force_reapply(mon, expected_notch_px);
                        }
                        if fixed_dock
                            && cur_settings.dock_hide_taskbar
                            && (work.y + work.h) > mon.y + mon.h - expected_dock_px + 2
                        {
                            bottom_appbar.force_reapply_with_anchor(mon, expected_dock_px, true);
                        }
                    }

                    if next_snap != last_display_snapshot {
                        if super::overlay::is_app_shutting_down() {
                            break;
                        }
                        last_display_snapshot = next_snap;
                        let dock_ready = ready_overlays
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .contains("dock");
                        // Reload DXGI ONLY when monitor rect or DPI scale changes — never when
                        // only rcWork changes due to our own AppBars.
                        reposition_all_overlays(
                            &app,
                            &store,
                            &state,
                            &cur_settings,
                            &brightness,
                            mon_scale_changed,
                            dock_ready,
                        );
                        current_hud_mon = next_snap.0;
                        widgets.clamp_all_to_virtual_screen(&app, &store);
                    }
                }

                let snap = state.snapshot();
                let raw_fullscreen =
                    snap.hide_in_fullscreen && is_fullscreen_app_active(snap.monitor);
                let fullscreen = if raw_fullscreen {
                    fullscreen_exit_start = None;
                    if last_fullscreen {
                        fullscreen_enter_start = None;
                        true
                    } else {
                        let started = *fullscreen_enter_start.get_or_insert_with(Instant::now);
                        started.elapsed() >= Duration::from_millis(400)
                    }
                } else {
                    fullscreen_enter_start = None;
                    if !last_fullscreen {
                        fullscreen_exit_start = None;
                        false
                    } else {
                        let started = *fullscreen_exit_start.get_or_insert_with(Instant::now);
                        if started.elapsed() >= Duration::from_millis(180) {
                            fullscreen_exit_start = None;
                            false
                        } else {
                            true
                        }
                    }
                };
                if fullscreen != last_fullscreen {
                    last_fullscreen = fullscreen;
                    state
                        .inner
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .fullscreen_active = fullscreen;

                    let cur_settings = settings.get();
                    let mon = snap.monitor;
                    let scale = last_mon_scale.1 as f64 / 1000.0;
                    let notch_px = compute_notch_reserve_px(scale);
                    let effective_dock_margin = if cur_settings.dock_visual_style == "floating" {
                        cur_settings.dock_bottom_margin
                    } else {
                        0
                    };
                    let dock_px = compute_dock_reserve_px(
                        scale,
                        cur_settings.dock_icon_size,
                        effective_dock_margin,
                    );

                    if fullscreen {
                        let _ = app.emit("overlay:fullscreen", true);
                        if let Some(notch) = app.get_webview_window("notch") {
                            let _ = notch.set_ignore_cursor_events(true);
                            last_notch_ignore = Some(true);
                        }
                        if let Some(dock_win) = app.get_webview_window("dock") {
                            let _ = dock_win.set_ignore_cursor_events(true);
                            last_dock_ignore = Some(true);
                        }
                        {
                            let mut g = state.inner.lock().unwrap_or_else(|e| e.into_inner());
                            g.dock_launcher_open = false;
                            g.dock_panel_hit_rect = None;
                        }
                        let _ = app.emit("dock:close-panel", ());
                        if snap.side_hud_open || side_hud_osd_active.load(Ordering::Acquire) {
                            side_hud_osd_active.store(false, Ordering::Release);
                            {
                                let mut g = state.inner.lock().unwrap_or_else(|e| e.into_inner());
                                g.side_hud_open = false;
                                g.side_hud_pinned = false;
                                g.side_hud_osd_active = false;
                                g.side_hud_volume_osd_until = None;
                            }
                            let _ = app.emit("side-hud:visibility", false);
                            if let Some(hud) = app.get_webview_window("side-hud") {
                                let _ = hud.set_ignore_cursor_events(true);
                            }
                        }
                        pending_fullscreen_cloak_at =
                            Some(Instant::now() + Duration::from_millis(240));
                    } else {
                        pending_fullscreen_cloak_at = None;
                        last_edges_occupied_poll = Instant::now() - Duration::from_millis(150);

                        // Restore AppBars first and wait for ABM_SETPOS to settle before uncloaking.
                        top_appbar.set_reserved_and_wait(
                            cur_settings.notch_enabled
                                && cur_settings.notch_display_mode == "fixed",
                            mon,
                            notch_px,
                            true,
                            Duration::from_millis(90),
                        );
                        bottom_appbar.set_reserved_and_wait(
                            cur_settings.dock_enabled && cur_settings.dock_display_mode == "fixed",
                            mon,
                            dock_px,
                            cur_settings.dock_hide_taskbar,
                            Duration::from_millis(90),
                        );

                        store.set_fullscreen_paused(false);
                        win_key.set_fullscreen_paused(false);
                        metrics.set_paused(false);
                        sys_status.set_paused(false);
                        dock.set_paused(false);
                        weather.set_fullscreen_paused(false);

                        let (notch_ready, dock_ready) = {
                            let r = ready_overlays.lock().unwrap_or_else(|e| e.into_inner());
                            (r.contains("notch"), r.contains("dock"))
                        };
                        if super::overlay::is_app_shutting_down() {
                            break;
                        }
                        let work = get_primary_work_area();
                        if let Some(notch) = app.get_webview_window("notch") {
                            let notch_scale = notch.scale_factor().unwrap_or(scale);
                            let (nx, ny, nw, nh) = compute_notch_bounds(mon, notch_scale);
                            move_and_resize_if_changed(&notch, nx, ny, nw, nh);
                            if cur_settings.notch_enabled && notch_ready {
                                set_window_cloaked(&notch, false);
                                last_notch_ignore = None;
                            }
                        }
                        if let Some(dock_win) = app.get_webview_window("dock") {
                            let dock_scale = dock_win.scale_factor().unwrap_or(scale);
                            let hide_tb =
                                cur_settings.dock_enabled && cur_settings.dock_hide_taskbar;
                            let (dx, dy, dw, dh, _) = compute_dock_bounds(
                                mon,
                                work,
                                dock_scale,
                                hide_tb,
                                &cur_settings.dock_visual_style,
                            );
                            move_and_resize_if_changed(&dock_win, dx, dy, dw, dh);
                            if cur_settings.dock_enabled && dock_ready {
                                set_window_cloaked(&dock_win, false);
                                last_dock_ignore = None;
                                store.set_region_active("dock", true);
                            }
                        }
                        let _ = app.emit("overlay:fullscreen", false);
                    }
                }

                if fullscreen {
                    if let Some(at) = pending_fullscreen_cloak_at {
                        if Instant::now() >= at {
                            pending_fullscreen_cloak_at = None;
                            if let Some(notch) = app.get_webview_window("notch") {
                                set_window_cloaked(&notch, true);
                            }
                            if let Some(dock_win) = app.get_webview_window("dock") {
                                set_window_cloaked(&dock_win, true);
                            }
                            if let Some(hud) = app.get_webview_window("side-hud") {
                                set_window_cloaked(&hud, true);
                            }
                            store.set_region_active("side-hud", false);
                            store.set_fullscreen_paused(true);
                            let cur_settings = settings.get();
                            let mon = snap.monitor;
                            let scale = last_mon_scale.1 as f64 / 1000.0;
                            let notch_px = compute_notch_reserve_px(scale);
                            let effective_dock_margin =
                                if cur_settings.dock_visual_style == "floating" {
                                    cur_settings.dock_bottom_margin
                                } else {
                                    0
                                };
                            let dock_px = compute_dock_reserve_px(
                                scale,
                                cur_settings.dock_icon_size,
                                effective_dock_margin,
                            );
                            top_appbar.set_reserved(false, mon, notch_px);
                            bottom_appbar.set_reserved_with_anchor(
                                false,
                                mon,
                                dock_px,
                                cur_settings.dock_hide_taskbar,
                            );
                            win_key.set_fullscreen_paused(true);
                            metrics.set_paused(true);
                            sys_status.set_paused(true);
                            dock.set_paused(true);
                            weather.set_fullscreen_paused(true);
                        }
                    }
                    edge_dwell_start = None;
                    notch_top_dwell_start = None;
                    exit_start = None;
                    prev_lbutton_down = false;
                    continue;
                }

                if last_edges_occupied_poll.elapsed() >= Duration::from_millis(120) {
                    last_edges_occupied_poll = Instant::now();
                    let scale = last_mon_scale.1 as f64 / 1000.0;
                    let cur_settings = settings.get();
                    let top_band_px = compute_notch_reserve_px(scale);
                    let effective_dock_margin = if cur_settings.dock_visual_style == "floating" {
                        cur_settings.dock_bottom_margin
                    } else {
                        0
                    };
                    let bottom_band_px = compute_dock_reserve_px(
                        scale,
                        cur_settings.dock_icon_size,
                        effective_dock_margin,
                    );
                    let dock_half_w_px = ((snap.dock_hit_rect.2 as f64 / 2.0).max(240.0 * scale))
                        .round() as i32;
                    let (top_occ, bottom_occ) = check_edges_occupied_on_primary(
                        snap.monitor,
                        top_band_px,
                        bottom_band_px,
                        dock_half_w_px,
                    );
                    if top_occ != last_top_occupied {
                        last_top_occupied = top_occ;
                        state
                            .inner
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .notch_top_occupied = top_occ;
                        let _ = app.emit("notch:top-occupied", top_occ);
                    }
                    if bottom_occ != last_bottom_occupied {
                        last_bottom_occupied = bottom_occ;
                        dock_bottom_occupied.store(bottom_occ, Ordering::Release);
                        state.set_dock_bottom_occupied(bottom_occ);
                        let _ = app.emit("dock:bottom-occupied", bottom_occ);
                    }
                }

                if last_taskbar_enforce.elapsed() >= Duration::from_secs(1) {
                    last_taskbar_enforce = Instant::now();
                    taskbar.enforce_hidden_if_needed();
                }

                let mut pt = POINT::default();
                let has_cursor = unsafe { GetCursorPos(&mut pt).is_ok() };
                if !has_cursor {
                    continue;
                }
                let lbutton_down =
                    unsafe { (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) != 0 };

                // 1. Dynamic click-through + cursor-leave / outside-click events for Notch
                //    In Smart mode when hidden, keep Notch strictly click-through and wake only
                //    when the cursor dwells right on the top screen edge (matching the right HUD).
                let scale = last_mon_scale.1 as f64 / 1000.0;
                if snap.notch_visible && snap.notch_smart_hidden {
                    if !lbutton_down
                        && is_cursor_in_notch_top_trigger_band(
                            pt.x,
                            pt.y,
                            snap.notch_hit_rect,
                            scale,
                            snap.edge_config.trigger_margin_px,
                        )
                    {
                        let started = *notch_top_dwell_start.get_or_insert_with(Instant::now);
                        if started.elapsed() >= Duration::from_millis(snap.edge_config.dwell_ms) {
                            notch_top_dwell_start = None;
                            state.set_notch_smart_hidden(false);
                            let _ = app.emit_to("notch", "notch:edge-wake", ());
                        }
                    } else {
                        notch_top_dwell_start = None;
                    }
                } else {
                    notch_top_dwell_start = None;
                }

                let in_notch = snap.notch_visible
                    && !snap.notch_smart_hidden
                    && point_in_rect_padded(pt.x, pt.y, snap.notch_hit_rect, 4);
                let desired_ignore = !in_notch;
                if last_notch_ignore != Some(desired_ignore) {
                    if let Some(notch) = app.get_webview_window("notch") {
                        let _ = notch.set_ignore_cursor_events(desired_ignore);
                        if last_notch_ignore == Some(false) && desired_ignore {
                            let _ = app.emit("notch:cursor-left", ());
                        }
                        last_notch_ignore = Some(desired_ignore);
                    }
                }
                if !in_notch && lbutton_down && !prev_lbutton_down {
                    let _ = app.emit("notch:outside-click", ());
                }
                prev_lbutton_down = lbutton_down;

                // 2. Dynamic click-through + wake strip + cursor-leave for Liquid Glass Dock
                let in_dock = snap.dock_enabled
                    && (point_in_rect_padded(pt.x, pt.y, snap.dock_hit_rect, 6)
                        || snap
                            .dock_panel_hit_rect
                            .is_some_and(|r| point_in_rect_padded(pt.x, pt.y, r, 6))
                        || is_cursor_in_dock_wake_strip(pt.x, pt.y, snap.monitor, scale));
                let desired_dock_ignore = !in_dock;
                if last_dock_ignore != Some(desired_dock_ignore) {
                    if let Some(dock_win) = app.get_webview_window("dock") {
                        let _ = dock_win.set_ignore_cursor_events(desired_dock_ignore);
                        if last_dock_ignore == Some(false) && desired_dock_ignore {
                            let _ = app.emit("dock:cursor-left", ());
                        }
                        last_dock_ignore = Some(desired_dock_ignore);
                    }
                }

                // 3. Complete deferred cursor-ignore / cloak after Side HUD exit animation
                if let Some(at) = pending_disable_cursor_at {
                    if Instant::now() >= at && !state.snapshot().side_hud_open {
                        pending_disable_cursor_at = None;
                        if let Some(hud) = app.get_webview_window("side-hud") {
                            let _ = hud.set_ignore_cursor_events(true);
                            if !side_hud_osd_active.load(Ordering::Acquire) {
                                set_window_cloaked(&hud, true);
                                store.set_region_active("side-hud", false);
                            }
                        }
                    }
                }

                // 4. Volume-key OSD promotion / expiry + Right-edge trigger & hysteresis for Side HUD
                let mut promoted_from_volume_osd = false;
                if !snap.side_hud_open {
                    if let Some(deadline) = snap.side_hud_volume_osd_until {
                        let inside_osd =
                            point_in_rect_padded(pt.x, pt.y, snap.hud_panel_rect, 4);
                        if inside_osd {
                            edge_dwell_start = None;
                            exit_start = None;
                            pending_disable_cursor_at = None;
                            promoted_from_volume_osd = true;
                            {
                                let mut g = state.inner.lock().unwrap_or_else(|e| e.into_inner());
                                g.side_hud_open = true;
                                g.side_hud_volume_osd_until = None;
                            }
                            store.set_region_active("side-hud", true);
                            if super::overlay::is_app_shutting_down() {
                                break;
                            }
                            if let Some((hud, panel_rect, newly_created)) =
                                super::side_hud::ensure_side_hud_window(
                                    &app,
                                    &store,
                                    current_hud_mon,
                                    scale,
                                )
                            {
                                state
                                    .inner
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .hud_panel_rect = panel_rect;
                                if !newly_created {
                                    set_window_cloaked(&hud, false);
                                    let _ = hud.set_ignore_cursor_events(false);
                                }
                            }
                            if let Ok(st) = audio.get_state() {
                                let _ = app.emit("audio:changed", st);
                            }
                            if let Ok(bst) = brightness.get_state() {
                                let _ = app.emit("brightness:changed", bst);
                            }
                        } else if Instant::now() >= deadline {
                            side_hud_osd_active.store(false, Ordering::Release);
                            {
                                let mut g = state.inner.lock().unwrap_or_else(|e| e.into_inner());
                                g.side_hud_volume_osd_until = None;
                                g.side_hud_osd_active = false;
                            }
                            if let Some(hud) = app.get_webview_window("side-hud") {
                                let _ = hud.set_ignore_cursor_events(true);
                            }
                            let _ = app.emit("side-hud:visibility", false);
                            pending_disable_cursor_at =
                                Some(Instant::now() + Duration::from_millis(480));
                        } else if let Some(hud) = app.get_webview_window("side-hud") {
                            let _ = hud.set_ignore_cursor_events(true);
                        }
                    }
                }

                if !snap.side_hud_open && !promoted_from_volume_osd {
                    let (active_mon, _, active_scale) =
                        if snap.side_hud_follow_cursor_monitor && !snap.side_hud_osd_active {
                            get_monitor_at_point(pt.x, pt.y)
                        } else {
                            (snap.monitor, snap.monitor, scale)
                        };
                    let in_band = snap.edge_enabled
                        && is_cursor_in_right_trigger_band(
                            pt.x,
                            pt.y,
                            active_mon,
                            &snap.edge_config,
                        );
                    if in_band && !lbutton_down {
                        let started = *edge_dwell_start.get_or_insert_with(Instant::now);
                        if started.elapsed() >= Duration::from_millis(snap.edge_config.dwell_ms) {
                            edge_dwell_start = None;
                            exit_start = None;
                            pending_disable_cursor_at = None;

                            if active_mon != current_hud_mon {
                                let new_hud_rect = reposition_side_hud_to_monitor(
                                    &app,
                                    &store,
                                    active_mon,
                                    active_scale,
                                );
                                current_hud_mon = active_mon;
                                state
                                    .inner
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .hud_panel_rect = new_hud_rect;
                            }

                            state
                                .inner
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .side_hud_open = true;
                            store.set_region_active("side-hud", true);
                            if super::overlay::is_app_shutting_down() {
                                break;
                            }
                            if let Some((hud, panel_rect, newly_created)) =
                                super::side_hud::ensure_side_hud_window(
                                    &app,
                                    &store,
                                    current_hud_mon,
                                    scale,
                                )
                            {
                                state
                                    .inner
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .hud_panel_rect = panel_rect;
                                if !newly_created {
                                    set_window_cloaked(&hud, false);
                                    let _ = hud.set_ignore_cursor_events(false);
                                }
                            }
                            if let Ok(st) = audio.get_state() {
                                let _ = app.emit("audio:changed", st);
                            }
                            if let Ok(bst) = brightness.get_state() {
                                let _ = app.emit("brightness:changed", bst);
                            }
                            let _ = app.emit("side-hud:visibility", true);
                        }
                    } else {
                        edge_dwell_start = None;
                    }
                } else {
                    // Sync hardware volume keys every 150ms while HUD is open
                    if last_audio_poll.elapsed() >= Duration::from_millis(150) {
                        last_audio_poll = Instant::now();
                        if let Some(st) = audio.poll_if_changed() {
                            let _ = app.emit("audio:changed", st);
                        }
                    }

                    if snap.side_hud_pinned || snap.side_hud_dragging || lbutton_down {
                        exit_start = None;
                    } else {
                        let inside_hud = point_in_rect_padded(
                            pt.x,
                            pt.y,
                            snap.hud_panel_rect,
                            snap.edge_config.exit_hysteresis_px,
                        );
                        if inside_hud {
                            exit_start = None;
                        } else {
                            let started = *exit_start.get_or_insert_with(Instant::now);
                            if started.elapsed()
                                >= Duration::from_millis(snap.edge_config.hide_delay_ms)
                            {
                                exit_start = None;
                                state
                                    .inner
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .side_hud_open = false;
                                if let Some(hud) = app.get_webview_window("side-hud") {
                                    let _ = hud.set_ignore_cursor_events(true);
                                }
                                let _ = app.emit("side-hud:visibility", false);
                                pending_disable_cursor_at =
                                    Some(Instant::now() + Duration::from_millis(480));
                            }
                        }
                    }
                }
            }
        })
        .expect("Failed to spawn edge-watcher thread");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn right_edge_band_ignores_top_and_bottom_corners() {
        let mon = MonitorRect {
            x: 0,
            y: 0,
            w: 1920,
            h: 1080,
        };
        let cfg = EdgeConfig::default();

        // Top-right close button area -> must NOT trigger
        assert!(!is_cursor_in_right_trigger_band(1919, 12, mon, &cfg));
        // Bottom-right tray area -> must NOT trigger
        assert!(!is_cursor_in_right_trigger_band(1919, 1060, mon, &cfg));
        // Mid-right safe band -> MUST trigger
        assert!(is_cursor_in_right_trigger_band(1918, 540, mon, &cfg));
        // Farther left than margin -> must NOT trigger
        assert!(!is_cursor_in_right_trigger_band(1905, 540, mon, &cfg));
    }

    #[test]
    fn hit_rect_hysteresis_padding_works() {
        let rect = (1764, 385, 156, 310);
        assert!(point_in_rect_padded(1745, 500, rect, 24));
        assert!(!point_in_rect_padded(1700, 500, rect, 24));
    }

    #[test]
    fn bottom_wake_strip_is_centered_and_scales() {
        let mon = MonitorRect {
            x: 0,
            y: 0,
            w: 1920,
            h: 1080,
        };
        assert!(!is_cursor_in_dock_wake_strip(20, 1079, mon, 1.0));
        assert!(!is_cursor_in_dock_wake_strip(840, 1079, mon, 1.0));
        assert!(!is_cursor_in_dock_wake_strip(960, 1071, mon, 1.0));
        assert!(is_cursor_in_dock_wake_strip(960, 1078, mon, 1.0));
        assert!(is_cursor_in_dock_wake_strip(1070, 1072, mon, 1.0));
        assert!(!is_cursor_in_dock_wake_strip(1071, 1072, mon, 1.0));
        // 1.5x scale widens half_w to 165 and strip_h to 12
        assert!(is_cursor_in_dock_wake_strip(1120, 1068, mon, 1.5));
        assert!(!is_cursor_in_dock_wake_strip(1120, 1067, mon, 1.5));
    }

    #[test]
    fn notch_top_trigger_band_requires_exact_top_edge_and_center() {
        let rect = (900, 0, 120, 4);
        assert!(is_cursor_in_notch_top_trigger_band(960, 0, rect, 1.0, 3));
        assert!(is_cursor_in_notch_top_trigger_band(960, 3, rect, 1.0, 3));
        assert!(!is_cursor_in_notch_top_trigger_band(960, 8, rect, 1.0, 3));
        assert!(!is_cursor_in_notch_top_trigger_band(800, 0, rect, 1.0, 3));
        assert!(!is_cursor_in_notch_top_trigger_band(1100, 0, rect, 1.0, 3));

        // Secondary monitor offset vertically
        let sec_rect = (1920 + 600, 200, 140, 4);
        assert!(is_cursor_in_notch_top_trigger_band(2590, 200, sec_rect, 1.5, 3));
        assert!(is_cursor_in_notch_top_trigger_band(2590, 203, sec_rect, 1.5, 3));
        assert!(!is_cursor_in_notch_top_trigger_band(2590, 210, sec_rect, 1.5, 3));
    }
}
