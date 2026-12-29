use crate::app_state::{
    perform_graceful_shutdown, sync_appbars_for_settings, trim_process_working_set, AppState,
};
use crate::commands::settings_win::open_settings_window_impl;
use crate::dock::windows_enum::{close_single_window, focus_single_window, InstalledAppEntry};
use crate::dock::{AppWindowPreviewDto, BackgroundAppDto, DockController, DockItemDto};
use crate::system::file_shelf::ShelfFileInfo;
use crate::system::settings::AppSettings;
use crate::window_mgr::overlay::{
    focus_overlay_window, list_monitors as list_monitors_impl, position_dock_window,
    restore_focus_if_current, set_window_allow_focus, set_window_cloaked, MonitorInfoDto,
};
use crate::window_mgr::widgets::DesktopWidgetConfig;
use std::sync::Arc;
use std::time::Instant;
use tauri::{Emitter, Manager, State, WebviewWindow};

#[tauri::command]
pub fn clear_installed_apps_cache(state: State<AppState>) {
    state.dock.clear_installed_apps_cache();
    trim_process_working_set();
}

#[tauri::command]
pub async fn get_app_window_previews(
    app_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<AppWindowPreviewDto>, String> {
    let dock = Arc::clone(&state.dock);
    tauri::async_runtime::spawn_blocking(move || dock.get_app_window_previews(&app_id))
        .await
        .map_err(|e| format!("Window preview task failed: {e}"))
}

#[tauri::command]
pub fn focus_window_hwnd(hwnd: isize) -> Result<(), String> {
    focus_single_window(hwnd);
    Ok(())
}

#[tauri::command]
pub fn close_window_hwnd(hwnd: isize) -> Result<(), String> {
    close_single_window(hwnd);
    Ok(())
}

#[tauri::command]
pub async fn list_stack_files(path: String) -> Result<Vec<ShelfFileInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || DockController::list_stack_entries(&path))
        .await
        .map_err(|e| format!("Stack list task failed: {e}"))
}

#[tauri::command]
pub fn list_monitors() -> Vec<MonitorInfoDto> {
    list_monitors_impl()
}

#[tauri::command]
pub fn get_dock_items(state: State<AppState>) -> Vec<DockItemDto> {
    state.dock.get_items()
}

#[tauri::command]
pub fn dock_activate_item(id: String, state: State<AppState>) -> Result<Vec<DockItemDto>, String> {
    *state.prev_fg_hwnd.lock().unwrap_or_else(|e| e.into_inner()) = None;
    state.dock.activate_item(&id)
}

#[tauri::command]
pub fn dock_launch_new(
    id_or_path: String,
    state: State<AppState>,
) -> Result<Vec<DockItemDto>, String> {
    *state.prev_fg_hwnd.lock().unwrap_or_else(|e| e.into_inner()) = None;
    state.dock.launch_new(&id_or_path)
}

#[tauri::command]
pub fn dock_close_item(id: String, state: State<AppState>) -> Result<Vec<DockItemDto>, String> {
    state.dock.close_item(&id)
}

#[tauri::command]
pub fn get_background_tray_apps(state: State<AppState>) -> Vec<BackgroundAppDto> {
    state.dock.get_background_tray_apps()
}

#[tauri::command]
pub fn activate_background_app(
    exe_path: String,
    hwnds: Vec<isize>,
    elevated: bool,
    is_self: bool,
    app: tauri::AppHandle,
    state: State<AppState>,
) -> Result<(), String> {
    if is_self {
        let app_clone = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _ = open_settings_window_impl(&app_clone, None, None);
        });
        return Ok(());
    }
    state
        .dock
        .activate_background_app(&exe_path, &hwnds, elevated)
}

#[tauri::command]
pub fn close_background_app(
    pids: Vec<u32>,
    hwnds: Vec<isize>,
    force: bool,
    elevated: bool,
    state: State<AppState>,
) -> Result<(), String> {
    state
        .dock
        .close_background_app(&pids, &hwnds, force, elevated)
}

#[tauri::command]
pub fn dock_pin_item(
    path: String,
    name: Option<String>,
    state: State<AppState>,
) -> Result<Vec<DockItemDto>, String> {
    state.dock.pin_app(&path, name)
}

#[tauri::command]
pub fn dock_unpin_item(id: String, state: State<AppState>) -> Vec<DockItemDto> {
    state.dock.unpin_app(&id)
}

#[tauri::command]
pub fn dock_reorder_pins(ids: Vec<String>, state: State<AppState>) -> Vec<DockItemDto> {
    state.dock.reorder_pins(ids)
}

#[tauri::command]
pub async fn get_installed_apps(
    force_refresh: Option<bool>,
    state: State<'_, AppState>,
) -> Result<Vec<InstalledAppEntry>, String> {
    let dock = Arc::clone(&state.dock);
    let refresh = force_refresh.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || dock.get_installed_apps(refresh))
        .await
        .map_err(|e| format!("Start Menu scan failed: {e}"))
}

#[tauri::command]
pub fn set_dock_hit_rect(
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    window: WebviewWindow,
    state: State<AppState>,
) {
    let scale = window.scale_factor().unwrap_or(1.0);
    let win_pos = window.outer_position().unwrap_or_default();
    let phys_x = win_pos.x + (x * scale).round() as i32;
    let phys_y = win_pos.y + (y * scale).round() as i32;
    let phys_w = (w * scale).round().max(1.0) as i32;
    let phys_h = (h * scale).round().max(1.0) as i32;
    state
        .interaction
        .set_dock_hit_rect((phys_x, phys_y, phys_w, phys_h));
}

#[tauri::command]
pub fn set_dock_panel_active(active: bool, app: tauri::AppHandle, state: State<AppState>) {
    *state
        .dock_panel_open
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = (active, Instant::now());
    state.interaction.set_dock_launcher_open(active);
    state
        .win_key
        .log_note(&format!("set_dock_panel_active active={active}"));
    if !active {
        state.interaction.set_dock_panel_hit_rect(None);
    }
    if let Some(dock) = app.get_webview_window("dock") {
        if active {
            set_window_allow_focus(&dock, true);
            set_window_cloaked(&dock, false);
            let _ = dock.set_ignore_cursor_events(false);
            let prev = focus_overlay_window(&dock);
            if prev.is_some() {
                *state.prev_fg_hwnd.lock().unwrap_or_else(|e| e.into_inner()) = prev;
            }
            let _ = dock.set_focus();
            state
                .win_key
                .log_note("set_dock_panel_active_focused active=true");
        } else {
            let prev = state
                .prev_fg_hwnd
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take();
            set_window_allow_focus(&dock, false);
            if let Some(raw) = prev {
                restore_focus_if_current(&dock, raw);
            }
        }
    }
    if active {
        state.backdrop.set_region_active("dock", true);
    }
}

#[tauri::command]
pub fn set_dock_panel_hit_rect(
    rect: Option<[f64; 4]>,
    window: WebviewWindow,
    state: State<AppState>,
) {
    let mapped = rect.map(|[x, y, w, h]| {
        let scale = window.scale_factor().unwrap_or(1.0);
        let win_pos = window.outer_position().unwrap_or_default();
        let phys_x = win_pos.x + (x * scale).round() as i32;
        let phys_y = win_pos.y + (y * scale).round() as i32;
        let phys_w = (w * scale).round().max(1.0) as i32;
        let phys_h = (h * scale).round().max(1.0) as i32;
        (phys_x, phys_y, phys_w, phys_h)
    });
    state.interaction.set_dock_panel_hit_rect(mapped);
}

#[tauri::command]
pub fn restore_windows_taskbar(
    app: tauri::AppHandle,
    state: State<AppState>,
) -> Result<AppSettings, String> {
    state.taskbar.force_restore_now();
    let mut cur = state.settings.get();
    cur.dock_hide_taskbar = false;
    let saved = state.settings.update(cur)?;
    state.interaction.apply_settings(&saved);
    let snap = state.interaction.snapshot();
    let dock_visible = saved.dock_enabled && !snap.fullscreen_active;
    sync_appbars_for_settings(
        &app,
        &state.top_appbar,
        &state.bottom_appbar,
        &saved,
        snap.fullscreen_active,
    );
    let _ = position_dock_window(
        &app,
        &state.backdrop,
        false,
        dock_visible,
        !state.backdrop.is_capture_paused(),
        &saved.dock_visual_style,
        false,
    );
    let _ = app.emit("dock:reposition", ());
    let _ = app.emit("settings:changed", &saved);
    Ok(saved)
}

#[tauri::command]
pub fn quit_app(app: tauri::AppHandle, state: State<AppState>) {
    perform_graceful_shutdown(&app, &state);
    app.exit(0);
}

#[tauri::command]
pub fn get_desktop_widgets(state: State<AppState>) -> Vec<DesktopWidgetConfig> {
    state.widgets.list()
}

#[tauri::command]
pub async fn pin_desktop_widget(
    app: tauri::AppHandle,
    kind: String,
    state: State<'_, AppState>,
) -> Result<Vec<DesktopWidgetConfig>, String> {
    state
        .widgets
        .pin_or_show_widget(&app, &state.backdrop, &kind)
}

#[tauri::command]
pub async fn update_desktop_widget(
    app: tauri::AppHandle,
    id: String,
    scale: Option<String>,
    locked: Option<bool>,
    style: Option<String>,
    note_text: Option<String>,
    state: State<'_, AppState>,
) -> Result<Vec<DesktopWidgetConfig>, String> {
    state.widgets.update_widget(
        &app,
        &state.backdrop,
        &id,
        scale,
        locked,
        style,
        note_text,
    )
}

#[tauri::command]
pub async fn remove_desktop_widget(
    app: tauri::AppHandle,
    id: String,
    state: State<'_, AppState>,
) -> Result<Vec<DesktopWidgetConfig>, String> {
    Ok(state.widgets.remove_widget(&app, &state.backdrop, &id))
}

#[tauri::command]
pub async fn toggle_all_widgets(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    Ok(state.widgets.toggle_all_visible(&app, &state.backdrop))
}
