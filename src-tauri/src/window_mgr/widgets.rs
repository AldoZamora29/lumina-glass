use super::desktop_pin::configure_desktop_widget_window;
use super::overlay::{
    get_primary_monitor_rect, set_window_capture_excluded, set_window_cloaked, WEBVIEW2_BROWSER_ARGS,
};
use crate::glass::BackdropStore;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
};

pub const VALID_WIDGET_KINDS: &[&str] = &[
    "clock", "music", "metrics", "pomodoro", "notes", "todo", "weather", "calendar", "network",
];

pub fn is_valid_widget_kind(kind: &str) -> bool {
    VALID_WIDGET_KINDS.contains(&kind)
}

#[allow(clippy::too_many_arguments)]
pub fn clamp_point_to_bounds(
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    vx: i32,
    vy: i32,
    vw: i32,
    vh: i32,
) -> (i32, i32) {
    let max_x = vx + (vw - w).max(0);
    let max_y = vy + (vh - h).max(0);
    (x.clamp(vx, max_x), y.clamp(vy, max_y))
}

fn virtual_screen_physical_bounds() -> (i32, i32, i32, i32) {
    unsafe {
        let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        if vw > 0 && vh > 0 {
            return (vx, vy, vw, vh);
        }
    }
    let mon = get_primary_monitor_rect();
    (mon.x, mon.y, mon.w, mon.h)
}

fn primary_scale_factor(app: &AppHandle) -> f64 {
    app.get_webview_window("notch")
        .or_else(|| app.get_webview_window("dock"))
        .and_then(|w| w.scale_factor().ok())
        .filter(|&s| s.is_finite() && s > 0.1)
        .unwrap_or(1.0)
}

fn clamp_logical_to_virtual_screen(x: i32, y: i32, w: u32, h: u32, scale: f64) -> (i32, i32) {
    let safe_scale = if scale.is_finite() && scale > 0.1 {
        scale
    } else {
        1.0
    };
    let (pvx, pvy, pvw, pvh) = virtual_screen_physical_bounds();
    let vx = (pvx as f64 / safe_scale).round() as i32;
    let vy = (pvy as f64 / safe_scale).round() as i32;
    let vw = (pvw as f64 / safe_scale).round() as i32;
    let vh = (pvh as f64 / safe_scale).round() as i32;
    clamp_point_to_bounds(x, y, w as i32, h as i32, vx, vy, vw, vh)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopWidgetConfig {
    pub id: String,
    pub kind: String,
    pub x: i32,
    pub y: i32,
    pub scale: String,
    pub locked: bool,
    pub style: String,
    pub note_text: String,
    pub visible: bool,
}

pub fn widget_logical_size(kind: &str, scale: &str) -> (u32, u32) {
    match (kind, scale) {
        ("clock", "sm") => (224, 124),
        ("clock", "lg") => (336, 176),
        ("clock", _) => (274, 148),

        ("music", "sm") => (294, 128),
        ("music", "lg") => (396, 168),
        ("music", _) => (342, 148),

        ("metrics", "sm") => (254, 146),
        ("metrics", "lg") => (354, 194),
        ("metrics", _) => (298, 168),

        ("pomodoro", "sm") => (214, 158),
        ("pomodoro", "lg") => (290, 210),
        ("pomodoro", _) => (248, 184),

        ("notes", "sm") => (242, 176),
        ("notes", "lg") => (344, 256),
        ("notes", _) => (288, 214),

        ("todo", "sm") => (244, 200),
        ("todo", "lg") => (344, 310),
        ("todo", _) => (288, 248),

        ("weather", "sm") => (236, 136),
        ("weather", "lg") => (344, 196),
        ("weather", _) => (286, 162),

        ("calendar", "sm") => (232, 212),
        ("calendar", "lg") => (332, 294),
        ("calendar", _) => (274, 248),

        ("network", "sm") => (246, 138),
        ("network", "lg") => (350, 194),
        ("network", _) => (294, 162),

        _ => (270, 156),
    }
}

fn default_position_for_index(idx: usize, scale: f64) -> (i32, i32) {
    let safe_scale = if scale.is_finite() && scale > 0.1 {
        scale
    } else {
        1.0
    };
    let mon = get_primary_monitor_rect();
    let mon_lx = (mon.x as f64 / safe_scale).round() as i32;
    let mon_ly = (mon.y as f64 / safe_scale).round() as i32;
    let base_x = mon_lx + 56 + ((idx as i32 % 3) * 44);
    let base_y = mon_ly + 84 + ((idx as i32 % 4) * 48);
    (base_x, base_y)
}

fn sync_window_backdrop_region(win: &WebviewWindow, backdrop: &BackdropStore, active: bool) {
    let pos = win.outer_position().unwrap_or_default();
    let size = win.outer_size().unwrap_or_default();
    backdrop.set_region(
        win.label(),
        pos.x,
        pos.y,
        size.width.max(1),
        size.height.max(1),
        active,
    );
}

pub struct WidgetManager {
    path: PathBuf,
    items: Arc<Mutex<Vec<DesktopWidgetConfig>>>,
    dirty: Arc<AtomicBool>,
    dirty_since: Arc<Mutex<Option<Instant>>>,
    capture_excluded: Arc<AtomicBool>,
}

impl WidgetManager {
    pub fn load_or_default(app_data_dir: PathBuf) -> Arc<Self> {
        let _ = std::fs::create_dir_all(&app_data_dir);
        let path = app_data_dir.join("widgets.json");
        let loaded = std::fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Vec<DesktopWidgetConfig>>(&raw).ok())
            .unwrap_or_default()
            .into_iter()
            .filter(|w| is_valid_widget_kind(&w.kind))
            .collect();

        let mgr = Arc::new(Self {
            path,
            items: Arc::new(Mutex::new(loaded)),
            dirty: Arc::new(AtomicBool::new(false)),
            dirty_since: Arc::new(Mutex::new(None)),
            capture_excluded: Arc::new(AtomicBool::new(true)),
        });

        let flush_mgr = Arc::clone(&mgr);
        thread::Builder::new()
            .name("widgets-persist-debounce".to_string())
            .spawn(move || loop {
                thread::sleep(Duration::from_millis(200));
                if !flush_mgr.dirty.load(Ordering::Acquire) {
                    continue;
                }
                let ready = flush_mgr
                    .dirty_since
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .is_some_and(|t| t.elapsed() >= Duration::from_millis(350));
                if ready {
                    flush_mgr.dirty.store(false, Ordering::Release);
                    *flush_mgr
                        .dirty_since
                        .lock()
                        .unwrap_or_else(|e| e.into_inner()) = None;
                    let snapshot = flush_mgr
                        .items
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone();
                    flush_mgr.persist_locked(&snapshot);
                }
            })
            .ok();

        mgr
    }

    pub fn set_capture_excluded(&self, excluded: bool) {
        self.capture_excluded.store(excluded, Ordering::Release);
    }

    pub fn set_all_capture_excluded(&self, app: &AppHandle, excluded: bool) {
        self.capture_excluded.store(excluded, Ordering::Release);
        for cfg in self.list() {
            if let Some(win) = app.get_webview_window(&cfg.id) {
                set_window_capture_excluded(&win, excluded);
            }
        }
    }

    fn persist_locked(&self, list: &[DesktopWidgetConfig]) {
        if let Some(parent) = self.path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(list) {
            let _ = std::fs::write(&self.path, json);
        }
    }

    pub fn list(&self) -> Vec<DesktopWidgetConfig> {
        self.items.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn emit_list(&self, app: &AppHandle) {
        let _ = app.emit("widgets:changed", self.list());
    }

    fn spawn_window(
        self: &Arc<Self>,
        app: &AppHandle,
        backdrop: &Arc<BackdropStore>,
        cfg: &DesktopWidgetConfig,
    ) -> Result<(), String> {
        let (w, h) = widget_logical_size(&cfg.kind, &cfg.scale);
        let scale = primary_scale_factor(app);
        let (clamped_x, clamped_y) = clamp_logical_to_virtual_screen(cfg.x, cfg.y, w, h, scale);
        if clamped_x != cfg.x || clamped_y != cfg.y {
            let mut guard = self.items.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(item) = guard.iter_mut().find(|it| it.id == cfg.id) {
                item.x = clamped_x;
                item.y = clamped_y;
                self.persist_locked(&guard);
            }
        }

        if let Some(existing) = app.get_webview_window(&cfg.id) {
            set_window_capture_excluded(&existing, self.capture_excluded.load(Ordering::Acquire));
            if cfg.visible {
                set_window_cloaked(&existing, false);
                let _ = existing.set_ignore_cursor_events(false);
                sync_window_backdrop_region(&existing, backdrop, cfg.style == "glass");
            } else {
                let _ = existing.set_ignore_cursor_events(true);
                set_window_cloaked(&existing, true);
                backdrop.set_region_active(&cfg.id, false);
            }
            return Ok(());
        }

        let url = format!(
            "index.html?window=widget&id={}&kind={}",
            cfg.id, cfg.kind
        );

        let win = WebviewWindowBuilder::new(app, &cfg.id, WebviewUrl::App(url.into()))
            .additional_browser_args(WEBVIEW2_BROWSER_ARGS)
            .title(format!("Lumina Widget {}", cfg.kind))
            .inner_size(w as f64, h as f64)
            .position(clamped_x as f64, clamped_y as f64)
            .transparent(true)
            .decorations(false)
            .shadow(false)
            .skip_taskbar(true)
            .resizable(false)
            .focused(false)
            .visible(false)
            .build()
            .map_err(|e| format!("Failed to create widget window: {e}"))?;

        configure_desktop_widget_window(&win, cfg.kind == "notes");
        set_window_capture_excluded(&win, self.capture_excluded.load(Ordering::Acquire));
        set_window_cloaked(&win, true);
        if !cfg.visible {
            let _ = win.set_ignore_cursor_events(true);
        }
        let _ = win.show();
        set_window_cloaked(&win, true);
        sync_window_backdrop_region(&win, backdrop, cfg.visible && cfg.style == "glass");

        if cfg.visible {
            let win_fb = win.clone();
            let items_fb = Arc::clone(&self.items);
            let id_fb = cfg.id.clone();
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(6000));
                if super::overlay::is_app_shutting_down() {
                    return;
                }
                let still_vis = items_fb
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .iter()
                    .any(|w| w.id == id_fb && w.visible);
                if still_vis {
                    set_window_cloaked(&win_fb, false);
                }
            });
        }

        let win_clone = win.clone();
        let backdrop_ev = Arc::clone(backdrop);
        let items_ev = Arc::clone(&self.items);
        let dirty_ev = Arc::clone(&self.dirty);
        let dirty_since_ev = Arc::clone(&self.dirty_since);
        let id_ev = cfg.id.clone();

        win.on_window_event(move |event| match event {
            WindowEvent::Moved(pos) => {
                let scale = win_clone.scale_factor().unwrap_or(1.0);
                let sz = win_clone.outer_size().unwrap_or_default();
                let mut active = false;
                {
                    let mut guard = items_ev.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(item) = guard.iter_mut().find(|w| w.id == id_ev) {
                        item.x = (pos.x as f64 / scale).round() as i32;
                        item.y = (pos.y as f64 / scale).round() as i32;
                        active = item.visible && item.style == "glass";
                        dirty_ev.store(true, Ordering::Release);
                        *dirty_since_ev.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some(Instant::now());
                    }
                }
                backdrop_ev.set_region(
                    &id_ev,
                    pos.x,
                    pos.y,
                    sz.width.max(1),
                    sz.height.max(1),
                    active,
                );
            }
            WindowEvent::Resized(sz) => {
                let pos = win_clone.outer_position().unwrap_or_default();
                let active = {
                    let guard = items_ev.lock().unwrap_or_else(|e| e.into_inner());
                    guard
                        .iter()
                        .find(|w| w.id == id_ev)
                        .map(|w| w.visible && w.style == "glass")
                        .unwrap_or(false)
                };
                backdrop_ev.set_region(
                    &id_ev,
                    pos.x,
                    pos.y,
                    sz.width.max(1),
                    sz.height.max(1),
                    active,
                );
            }
            WindowEvent::CloseRequested { .. } => {
                super::overlay::cloak_and_hide_window_before_destroy(&win_clone);
            }
            WindowEvent::Destroyed => {
                super::overlay::unregister_overlay_hwnd(&win_clone);
                backdrop_ev.remove_region(&id_ev);
            }
            _ => {}
        });

        Ok(())
    }

    pub fn clamp_all_to_virtual_screen(&self, app: &AppHandle, backdrop: &Arc<BackdropStore>) {
        let scale = primary_scale_factor(app);
        let mut updates: Vec<(DesktopWidgetConfig, bool)> = Vec::new();
        {
            let mut guard = self.items.lock().unwrap_or_else(|e| e.into_inner());
            let mut changed = false;
            for item in guard.iter_mut() {
                let (w, h) = widget_logical_size(&item.kind, &item.scale);
                let win_scale = app
                    .get_webview_window(&item.id)
                    .and_then(|win| win.scale_factor().ok())
                    .filter(|&s| s.is_finite() && s > 0.1)
                    .unwrap_or(scale);
                let (cx, cy) = clamp_logical_to_virtual_screen(item.x, item.y, w, h, win_scale);
                let moved = cx != item.x || cy != item.y;
                if moved {
                    item.x = cx;
                    item.y = cy;
                    changed = true;
                }
                updates.push((item.clone(), moved));
            }
            if changed {
                self.persist_locked(&guard);
            }
        }
        for (cfg, moved) in updates {
            if let Some(win) = app.get_webview_window(&cfg.id) {
                if moved {
                    let _ = win.set_position(LogicalPosition::new(cfg.x as f64, cfg.y as f64));
                }
                sync_window_backdrop_region(&win, backdrop, cfg.visible && cfg.style == "glass");
            }
        }
    }

    pub fn restore_all(self: &Arc<Self>, app: &AppHandle, backdrop: &Arc<BackdropStore>) {
        let list = self.list();
        for cfg in &list {
            let _ = self.spawn_window(app, backdrop, cfg);
        }
    }

    pub fn pin_or_show_widget(
        self: &Arc<Self>,
        app: &AppHandle,
        backdrop: &Arc<BackdropStore>,
        kind: &str,
    ) -> Result<Vec<DesktopWidgetConfig>, String> {
        let clean_kind = kind.trim().to_ascii_lowercase();
        if !is_valid_widget_kind(&clean_kind) {
            return Err(format!("Tipo de widget inválido: {clean_kind}"));
        }
        let target_id = format!("widget-{clean_kind}");
        let scale = primary_scale_factor(app);

        let cfg = {
            let mut guard = self.items.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = guard.iter_mut().find(|w| w.id == target_id) {
                existing.visible = true;
                let cloned = existing.clone();
                self.persist_locked(&guard);
                cloned
            } else {
                let (x, y) = default_position_for_index(guard.len(), scale);
                let (w, h) = widget_logical_size(&clean_kind, "md");
                let (cx, cy) = clamp_logical_to_virtual_screen(x, y, w, h, scale);
                let created = DesktopWidgetConfig {
                    id: target_id,
                    kind: clean_kind,
                    x: cx,
                    y: cy,
                    scale: "md".to_string(),
                    locked: false,
                    style: "glass".to_string(),
                    note_text: String::new(),
                    visible: true,
                };
                guard.push(created.clone());
                self.persist_locked(&guard);
                created
            }
        };

        self.spawn_window(app, backdrop, &cfg)?;
        self.emit_list(app);
        Ok(self.list())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_widget(
        self: &Arc<Self>,
        app: &AppHandle,
        backdrop: &Arc<BackdropStore>,
        id: &str,
        scale: Option<String>,
        locked: Option<bool>,
        style: Option<String>,
        note_text: Option<String>,
    ) -> Result<Vec<DesktopWidgetConfig>, String> {
        let (updated_cfg, scale_changed) = {
            let mut guard = self.items.lock().unwrap_or_else(|e| e.into_inner());
            let item = guard
                .iter_mut()
                .find(|w| w.id == id)
                .ok_or_else(|| "Widget no encontrado".to_string())?;

            let mut resized = false;
            if let Some(s) = scale {
                if item.scale != s {
                    item.scale = s;
                    resized = true;
                }
            }
            if let Some(l) = locked {
                item.locked = l;
            }
            if let Some(st) = style {
                item.style = if st == "minimal" {
                    "minimal".to_string()
                } else {
                    "glass".to_string()
                };
            }
            if let Some(txt) = note_text {
                item.note_text = txt;
            }
            let cloned = item.clone();
            self.persist_locked(&guard);
            (cloned, resized)
        };

        if let Some(win) = app.get_webview_window(id) {
            if scale_changed {
                let (w, h) = widget_logical_size(&updated_cfg.kind, &updated_cfg.scale);
                let _ = win.set_size(LogicalSize::new(w as f64, h as f64));
                let _ = win.set_position(LogicalPosition::new(
                    updated_cfg.x as f64,
                    updated_cfg.y as f64,
                ));
            }
            sync_window_backdrop_region(
                &win,
                backdrop,
                updated_cfg.visible && updated_cfg.style == "glass",
            );
        }

        self.emit_list(app);
        Ok(self.list())
    }

    pub fn remove_widget(
        self: &Arc<Self>,
        app: &AppHandle,
        backdrop: &Arc<BackdropStore>,
        id: &str,
    ) -> Vec<DesktopWidgetConfig> {
        {
            let mut guard = self.items.lock().unwrap_or_else(|e| e.into_inner());
            guard.retain(|w| w.id != id);
            self.persist_locked(&guard);
        }
        if let Some(win) = app.get_webview_window(id) {
            super::overlay::cloak_and_hide_window_before_destroy(&win);
            let _ = win.close();
        }
        backdrop.remove_region(id);
        self.emit_list(app);
        self.list()
    }

    pub fn toggle_all_visible(
        self: &Arc<Self>,
        app: &AppHandle,
        backdrop: &Arc<BackdropStore>,
    ) -> bool {
        let next_visible = {
            let mut guard = self.items.lock().unwrap_or_else(|e| e.into_inner());
            if guard.is_empty() {
                return false;
            }
            let any_vis = guard.iter().any(|w| w.visible);
            let target = !any_vis;
            for item in guard.iter_mut() {
                item.visible = target;
            }
            self.persist_locked(&guard);
            target
        };

        let list = self.list();
        for cfg in &list {
            if let Some(win) = app.get_webview_window(&cfg.id) {
                if next_visible {
                    set_window_cloaked(&win, false);
                    let _ = win.set_ignore_cursor_events(false);
                    sync_window_backdrop_region(&win, backdrop, cfg.style == "glass");
                } else {
                    let _ = win.set_ignore_cursor_events(true);
                    set_window_cloaked(&win, true);
                    backdrop.set_region_active(&cfg.id, false);
                }
            } else if next_visible {
                let _ = self.spawn_window(app, backdrop, cfg);
            }
        }

        self.emit_list(app);
        next_visible
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn widget_logical_size_scales_monotonically() {
        for kind in VALID_WIDGET_KINDS {
            let sm = widget_logical_size(kind, "sm");
            let md = widget_logical_size(kind, "md");
            let lg = widget_logical_size(kind, "lg");
            assert!(sm.0 < md.0 && md.0 < lg.0, "width mismatch for {kind}");
            assert!(sm.1 < md.1 && md.1 < lg.1, "height mismatch for {kind}");
        }
        assert_eq!(widget_logical_size("todo", "sm"), (244, 200));
        assert_eq!(widget_logical_size("todo", "md"), (288, 248));
        assert_eq!(widget_logical_size("todo", "lg"), (344, 310));
        assert_eq!(widget_logical_size("weather", "sm"), (236, 136));
        assert_eq!(widget_logical_size("weather", "md"), (286, 162));
        assert_eq!(widget_logical_size("weather", "lg"), (344, 196));
        assert_eq!(widget_logical_size("calendar", "sm"), (232, 212));
        assert_eq!(widget_logical_size("calendar", "md"), (274, 248));
        assert_eq!(widget_logical_size("calendar", "lg"), (332, 294));
        assert_eq!(widget_logical_size("network", "sm"), (246, 138));
        assert_eq!(widget_logical_size("network", "md"), (294, 162));
        assert_eq!(widget_logical_size("network", "lg"), (350, 194));
    }

    #[test]
    fn widget_kind_validation_rejects_unknown_kinds() {
        for valid in [
            "clock", "music", "metrics", "pomodoro", "notes", "todo", "weather", "calendar",
            "network",
        ] {
            assert!(is_valid_widget_kind(valid));
        }
        assert!(!is_valid_widget_kind("terminal"));
        assert!(!is_valid_widget_kind("../evil"));
        assert!(!is_valid_widget_kind(""));
    }

    #[test]
    fn widget_position_clamping_keeps_window_on_virtual_screen() {
        // Off-screen top-left on primary monitor (0,0,1920,1080)
        assert_eq!(clamp_point_to_bounds(-500, -300, 274, 148, 0, 0, 1920, 1080), (0, 0));
        // Off-screen bottom-right
        assert_eq!(
            clamp_point_to_bounds(2500, 1400, 274, 148, 0, 0, 1920, 1080),
            (1646, 932)
        );
        // Valid negative origin on multi-monitor setup
        assert_eq!(
            clamp_point_to_bounds(-800, 100, 274, 148, -1920, 0, 3840, 1080),
            (-800, 100)
        );
    }
}
