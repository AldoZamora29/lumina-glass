use crate::app_state::{
    collect_app_memory_stats, perform_graceful_shutdown, sync_appbars_for_settings,
    sync_dnd_for_timer_transition, trigger_prepare_screenshot_capture, trim_process_working_set,
    AppMemoryStats, AppState,
};
use crate::commands::settings_win::reveal_ready_settings_window;
use crate::glass::GlassDiagnostics;
use crate::system::audio::{AppAudioSessionDto, AudioDevicesMenuDto, AudioState, MicState};
use crate::system::brightness::BrightnessState;
use crate::system::clipboard::{write_files_to_clipboard_raw, ClipboardEntryDto};
use crate::system::connectivity::{self, BluetoothMenuStateDto, WifiMenuStateDto};
use crate::system::downloads::DownloadsStateDto;
use crate::system::file_shelf::{
    compress_shelf_paths_to_zip, convert_shelf_image as convert_shelf_image_impl,
    copy_text_to_clipboard_win32, dispatch_native_file_drag,
    inspect_shelf_paths as inspect_shelf_paths_impl, open_file_default as open_file_default_impl,
    resize_shelf_image as resize_shelf_image_impl, reveal_in_explorer as reveal_in_explorer_impl,
    ShelfFileInfo,
};
use crate::system::lan_drop::LanDropSessionDto;
use crate::system::logger::{
    default_export_dir, get_logs_dir, log_error, log_info, log_warn,
    open_logs_folder as open_logs_folder_impl, write_diagnostic_report,
};
use crate::system::lyrics::SyncedLyricsDto;
use crate::system::lyrics_translate::{translate_lyrics_blocking, TranslatedLyricsDto};
use crate::system::media_smtc::MediaState;
use crate::system::metrics::SystemMetrics;
use crate::system::notifications::NotificationsStateDto;
use crate::system::privacy::PrivacyStateDto;
use crate::system::settings::AppSettings;
use crate::system::sys_status::{
    open_system_uri as open_system_uri_impl, trigger_power_action as trigger_power_action_impl,
    SystemStatusDto,
};
use crate::system::timer::TimerStateDto;
use crate::system::updater::{
    open_release_page as open_updater_release_page, UpdateCheckResultDto, UpdateProgressDto,
    CURRENT_VERSION,
};
use crate::system::user_profile::{get_cached_user_profile, UserProfileDto};
use crate::system::weather::WeatherStateDto;
use crate::window_mgr::appbar::compute_notch_reserve_px;
use crate::window_mgr::fullscreen::is_top_occupied_on_primary;
use crate::window_mgr::overlay::{
    focus_overlay_window, get_primary_monitor_rect, is_app_shutting_down,
    list_monitors as list_monitors_impl, reposition_all_overlays, restore_focus_if_current,
    set_window_allow_focus, set_window_cloaked,
};
use crate::window_mgr::spotlight::{
    hide_spotlight_window, search_local_files, toggle_spotlight_window, SpotlightFileHit,
};
use std::sync::atomic::Ordering;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tauri::ipc::Response;
use tauri::{Emitter, Manager, State, WebviewWindow};
use windows::Win32::Graphics::Dwm::DwmFlush;

#[tauri::command]
pub async fn mark_overlay_ready(
    window_id: String,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    if is_app_shutting_down() {
        return Ok(());
    }
    state
        .ready_overlays
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(window_id.clone());
    let _ = tauri::async_runtime::spawn_blocking(|| unsafe {
        let _ = DwmFlush();
        let _ = DwmFlush();
    })
    .await;
    if is_app_shutting_down() {
        return Ok(());
    }
    let cur = state.settings.get();
    let snap = state.interaction.snapshot();
    match window_id.as_str() {
        "notch" if cur.notch_enabled && !snap.fullscreen_active => {
            if let Some(win) = app.get_webview_window("notch") {
                set_window_cloaked(&win, false);
            }
        }
        "dock" if cur.dock_enabled && !snap.fullscreen_active => {
            if let Some(win) = app.get_webview_window("dock") {
                set_window_cloaked(&win, false);
            }
        }
        // Keep side-hud cloaked until explicitly opened or OSD triggered; flush pending OSD/state when newly created.
        "side-hud" => {
            if let Some(win) = app.get_webview_window("side-hud") {
                let osd_active = state.side_hud_osd_active.load(Ordering::Acquire);
                if snap.side_hud_open || osd_active {
                    set_window_cloaked(&win, false);
                    let _ = win.set_ignore_cursor_events(!snap.side_hud_open);
                    if let Ok(st) = state.audio.get_state() {
                        let _ = app.emit("audio:changed", st);
                    }
                    if let Ok(bst) = state.brightness.get_state() {
                        let _ = app.emit("brightness:changed", bst);
                    }
                    let pending_lang = state
                        .pending_lang_osd
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .take();
                    if let Some(osd) = pending_lang {
                        let _ = win.emit("input-lang:osd", osd);
                    } else {
                        let _ = app.emit("side-hud:visibility", true);
                    }
                } else {
                    set_window_cloaked(&win, true);
                }
            }
        }
        "settings" => {
            if let Some(win) = app.get_webview_window("settings") {
                reveal_ready_settings_window(win, app.clone());
            }
        }
        "spotlight" if crate::window_mgr::spotlight::is_spotlight_open() => {
            if let Some(win) = app.get_webview_window("spotlight") {
                set_window_cloaked(&win, false);
                let _ = win.set_focus();
            }
        }
        "screen-fx" => {
            if let Some(win) = app.get_webview_window("screen-fx") {
                crate::window_mgr::screen_fx::on_screen_fx_ready(&app, &win);
            }
        }
        "onboarding" => {
            if let Some(win) = app.get_webview_window("onboarding") {
                set_window_cloaked(&win, false);
                crate::window_mgr::overlay::focus_overlay_window(&win);
            }
        }
        id if id.starts_with("dock-sec-")
            && cur.dock_enabled
            && cur.dock_duplicate_secondary
            && !snap.fullscreen_active =>
        {
            if let Some(win) = app.get_webview_window(id) {
                let _ = win.set_ignore_cursor_events(false);
                set_window_cloaked(&win, false);
            }
        }
        id if id.starts_with("widget-") => {
            let visible = state
                .widgets
                .list()
                .iter()
                .any(|w| w.id == id && w.visible);
            if visible {
                if let Some(win) = app.get_webview_window(id) {
                    set_window_cloaked(&win, false);
                }
            }
        }
        _ => {}
    }
    Ok(())
}

#[tauri::command]
pub fn set_backdrop_active(window_id: String, active: bool, state: State<AppState>) {
    state.backdrop.set_region_active(&window_id, active);
}

#[tauri::command]
pub fn set_energy_saver(enabled: bool, state: State<AppState>) -> Result<bool, String> {
    state.sys_status.set_energy_saver(enabled)
}

#[tauri::command]
pub fn get_weather_state(state: State<AppState>) -> WeatherStateDto {
    state.weather.get_state()
}

#[tauri::command]
pub async fn refresh_weather(state: State<'_, AppState>) -> Result<WeatherStateDto, String> {
    let weather = Arc::clone(&state.weather);
    tauri::async_runtime::spawn_blocking(move || weather.refresh_now())
        .await
        .map_err(|e| format!("Weather refresh task failed: {e}"))?
}

#[tauri::command]
pub async fn detect_weather_location(state: State<'_, AppState>) -> Result<WeatherStateDto, String> {
    let weather = Arc::clone(&state.weather);
    tauri::async_runtime::spawn_blocking(move || weather.detect_current_location())
        .await
        .map_err(|e| format!("Weather location task failed: {e}"))?
}

#[tauri::command]
pub async fn search_weather_cities(
    query: String,
) -> Result<Vec<crate::system::weather_geo::WeatherCityOptionDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::system::weather_geo::search_weather_cities(&query)
    })
    .await
    .map_err(|e| format!("Weather city search task failed: {e}"))
}

#[tauri::command]
pub async fn set_weather_coordinates(
    lat: f64,
    lon: f64,
    city: String,
    state: State<'_, AppState>,
) -> Result<WeatherStateDto, String> {
    let weather = Arc::clone(&state.weather);
    tauri::async_runtime::spawn_blocking(move || weather.set_coordinates(lat, lon, &city))
        .await
        .map_err(|e| format!("Weather coordinates task failed: {e}"))?
}

#[tauri::command]
pub async fn set_weather_city(
    query: String,
    state: State<'_, AppState>,
) -> Result<WeatherStateDto, String> {
    let weather = Arc::clone(&state.weather);
    tauri::async_runtime::spawn_blocking(move || weather.set_city(&query))
        .await
        .map_err(|e| format!("Weather city lookup failed: {e}"))?
}

#[tauri::command]
pub fn get_timer_state(state: State<AppState>) -> TimerStateDto {
    state.timer.get_state()
}

#[tauri::command]
pub fn timer_start_quick(
    seconds: u32,
    label: Option<String>,
    app: tauri::AppHandle,
    state: State<AppState>,
) -> TimerStateDto {
    let dto = state.timer.start_quick(seconds, label);
    sync_dnd_for_timer_transition(
        &app,
        &state.settings,
        &state.notifications,
        &state.dnd_before_pomodoro,
        dto.running,
    );
    dto
}

#[tauri::command]
pub fn timer_select_pomodoro(mode: String, state: State<AppState>) -> TimerStateDto {
    state.timer.select_pomodoro(&mode)
}

#[tauri::command]
pub fn timer_adjust_seconds(delta_sec: i32, state: State<AppState>) -> TimerStateDto {
    state.timer.adjust_seconds(delta_sec)
}

#[tauri::command]
pub fn timer_toggle(app: tauri::AppHandle, state: State<AppState>) -> TimerStateDto {
    let dto = state.timer.toggle();
    sync_dnd_for_timer_transition(
        &app,
        &state.settings,
        &state.notifications,
        &state.dnd_before_pomodoro,
        dto.running,
    );
    dto
}

#[tauri::command]
pub fn timer_reset(app: tauri::AppHandle, state: State<AppState>) -> TimerStateDto {
    let dto = state.timer.reset();
    sync_dnd_for_timer_transition(
        &app,
        &state.settings,
        &state.notifications,
        &state.dnd_before_pomodoro,
        false,
    );
    dto
}

#[tauri::command]
pub fn timer_dismiss_finished(app: tauri::AppHandle, state: State<AppState>) -> TimerStateDto {
    let dto = state.timer.dismiss_finished();
    sync_dnd_for_timer_transition(
        &app,
        &state.settings,
        &state.notifications,
        &state.dnd_before_pomodoro,
        false,
    );
    dto
}

#[tauri::command]
pub async fn get_wifi_menu_state(rescan: Option<bool>) -> Result<WifiMenuStateDto, String> {
    let do_rescan = rescan.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || connectivity::get_wifi_state(do_rescan))
        .await
        .map_err(|e| format!("Wi-Fi state task failed: {e}"))?
}

#[tauri::command]
pub async fn set_wifi_radio(enabled: bool) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || connectivity::set_wifi_radio(enabled))
        .await
        .map_err(|e| format!("Wi-Fi radio task failed: {e}"))?
}

#[tauri::command]
pub async fn connect_wifi_network(ssid: String, password: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        connectivity::connect_wifi(&ssid, password.as_deref())
    })
    .await
    .map_err(|e| format!("Wi-Fi connect task failed: {e}"))?
}

#[tauri::command]
pub async fn disconnect_wifi_network() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(connectivity::disconnect_wifi)
        .await
        .map_err(|e| format!("Wi-Fi disconnect task failed: {e}"))?
}

#[tauri::command]
pub async fn get_bluetooth_menu_state(
    rescan: Option<bool>,
    state: State<'_, AppState>,
) -> Result<BluetoothMenuStateDto, String> {
    let connectivity = Arc::clone(&state.connectivity);
    let force_refresh = rescan.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        connectivity.get_bluetooth_state_cached(force_refresh)
    })
    .await
    .map_err(|e| format!("Bluetooth state task failed: {e}"))?
}

#[tauri::command]
pub async fn set_bluetooth_radio(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let connectivity = Arc::clone(&state.connectivity);
    tauri::async_runtime::spawn_blocking(move || connectivity.set_bluetooth_radio(enabled))
        .await
        .map_err(|e| format!("Bluetooth radio task failed: {e}"))?
}

#[tauri::command]
pub async fn toggle_bluetooth_device(
    container_id: String,
    connect: bool,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let connectivity = Arc::clone(&state.connectivity);
    tauri::async_runtime::spawn_blocking(move || {
        connectivity.set_bluetooth_device_connected(&container_id, connect)
    })
    .await
    .map_err(|e| format!("Bluetooth device task failed: {e}"))?
}

#[tauri::command]
pub fn get_notifications_state(state: State<AppState>) -> NotificationsStateDto {
    state.notifications.get_state()
}

#[tauri::command]
pub fn dismiss_notification(id: u32, state: State<AppState>) -> NotificationsStateDto {
    state.notifications.dismiss(id)
}

#[tauri::command]
pub fn clear_all_notifications(state: State<AppState>) -> NotificationsStateDto {
    state.notifications.clear_all()
}

#[tauri::command]
pub async fn open_notification_app(
    aumid: String,
    app_name: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let dock = Arc::clone(&state.dock);
    tauri::async_runtime::spawn_blocking(move || {
        let apps = dock.get_installed_apps(false);
        crate::system::notifications::open_notification_app(&aumid, &app_name, &apps)
    })
    .await
    .map_err(|e| format!("Failed to join open_notification_app task: {e}"))?
}

#[tauri::command]
pub fn get_dock_bottom_occupied(state: State<AppState>) -> bool {
    state.dock_bottom_occupied.load(Ordering::Acquire)
}

#[tauri::command]
pub fn set_side_hud_osd_active(active: bool, app: tauri::AppHandle, state: State<AppState>) {
    state.side_hud_osd_active.store(active, Ordering::Release);
    state.interaction.set_side_hud_osd_active(active);
    if !active && !state.interaction.snapshot().side_hud_open {
        if let Some(hud) = app.get_webview_window("side-hud") {
            let _ = hud.set_ignore_cursor_events(true);
            set_window_cloaked(&hud, true);
        }
        state.backdrop.set_region_active("side-hud", false);
    }
}

#[tauri::command]
pub fn get_user_profile() -> UserProfileDto {
    get_cached_user_profile()
}

#[tauri::command]
pub fn get_notch_top_occupied(app: tauri::AppHandle, state: State<AppState>) -> bool {
    let mon = get_primary_monitor_rect();
    let scale = app
        .get_webview_window("notch")
        .and_then(|w| w.scale_factor().ok())
        .unwrap_or(1.0);
    let occupied = is_top_occupied_on_primary(mon, compute_notch_reserve_px(scale));
    state.interaction.set_notch_top_occupied(occupied);
    occupied
}

#[tauri::command]
pub fn get_backdrop_frame(window_id: String, last_seq: u64, state: State<AppState>) -> Response {
    match state.backdrop.get_frame_if_newer(&window_id, last_seq) {
        Some(bytes) => Response::new(bytes.as_ref().clone()),
        None => Response::new(Vec::new()),
    }
}

#[tauri::command]
pub fn set_backdrop_roi(
    window_id: String,
    roi: Option<[f64; 4]>,
    window: WebviewWindow,
    state: State<AppState>,
) {
    let phys_roi = roi.and_then(|[x, y, w, h]| {
        if !x.is_finite() || !y.is_finite() || !w.is_finite() || !h.is_finite() || w <= 0.0 || h <= 0.0 {
            return None;
        }
        let scale = window.scale_factor().unwrap_or(1.0);
        let dx = (x * scale).round() as i32;
        let dy = (y * scale).round() as i32;
        let rw = (w * scale).round().max(1.0) as u32;
        let rh = (h * scale).round().max(1.0) as u32;
        Some((dx, dy, rw, rh))
    });
    state.backdrop.set_region_roi(&window_id, phys_roi);
}

#[tauri::command]
pub fn get_app_memory_stats() -> AppMemoryStats {
    collect_app_memory_stats()
}

#[tauri::command]
pub fn get_system_ram_gb() -> f32 {
    crate::system::metrics::read_total_system_ram_gb()
}

#[tauri::command]
pub fn trim_app_memory(state: State<AppState>) -> AppMemoryStats {
    state.dock.clear_installed_apps_cache();
    trim_process_working_set();
    collect_app_memory_stats()
}

#[tauri::command]
pub fn set_notch_hit_rect(
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    smart_hidden: Option<bool>,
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
        .set_notch_hit_rect((phys_x, phys_y, phys_w, phys_h));
    if let Some(hidden) = smart_hidden {
        state.interaction.set_notch_smart_hidden(hidden);
    }
}

#[tauri::command]
pub fn set_notch_keyboard_focus(active: bool, app: tauri::AppHandle, state: State<AppState>) {
    let Some(notch) = app.get_webview_window("notch") else {
        return;
    };
    let is_owner_thread = notch
        .hwnd()
        .ok()
        .map(|raw_hwnd| unsafe {
            let hwnd = windows::Win32::Foundation::HWND(raw_hwnd.0 as _);
            windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId(hwnd, None)
                == windows::Win32::System::Threading::GetCurrentThreadId()
        })
        .unwrap_or(false);

    if active {
        let notch_c = notch.clone();
        let (tx, rx) = std::sync::mpsc::sync_channel::<Option<isize>>(1);
        let task = move || {
            set_window_allow_focus(&notch_c, true);
            set_window_cloaked(&notch_c, false);
            let _ = notch_c.set_ignore_cursor_events(false);
            let prev = focus_overlay_window(&notch_c);
            let webview: &tauri::Webview = notch_c.as_ref();
            let _ = webview.set_focus();
            let _ = tx.try_send(prev);
        };
        let prev_res = if is_owner_thread {
            task();
            rx.try_recv().ok()
        } else if notch.run_on_main_thread(task).is_ok() {
            rx.recv_timeout(Duration::from_millis(250)).ok()
        } else {
            None
        };
        if let Some(Some(prev)) = prev_res {
            let mut guard = state.prev_fg_hwnd.lock().unwrap_or_else(|e| e.into_inner());
            if guard.is_none() {
                *guard = Some(prev);
            }
        }
    } else {
        let prev = state
            .prev_fg_hwnd
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        let notch_c = notch.clone();
        let (tx, rx) = std::sync::mpsc::sync_channel::<()>(1);
        let task = move || {
            set_window_allow_focus(&notch_c, false);
            if let Some(raw) = prev {
                restore_focus_if_current(&notch_c, raw);
            }
            let _ = tx.try_send(());
        };
        if is_owner_thread {
            task();
        } else if notch.run_on_main_thread(task).is_ok() {
            let _ = rx.recv_timeout(Duration::from_millis(250));
        }
    }
}

#[tauri::command]
pub fn set_side_hud_dragging(dragging: bool, state: State<AppState>) {
    state.interaction.set_side_hud_dragging(dragging);
}

#[tauri::command]
pub fn hide_side_hud(app: tauri::AppHandle, state: State<AppState>) {
    state.interaction.set_side_hud_pinned(false);
    let _ = app.emit("side-hud:visibility", false);
    if let Some(hud) = app.get_webview_window("side-hud") {
        let _ = hud.set_ignore_cursor_events(true);
    }
    let app_clone = app.clone();
    let interaction = Arc::clone(&state.interaction);
    let osd_active = Arc::clone(&state.side_hud_osd_active);
    let backdrop = Arc::clone(&state.backdrop);
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(480));
        if is_app_shutting_down()
            || interaction.snapshot().side_hud_open
            || osd_active.load(Ordering::Acquire)
        {
            return;
        }
        if let Some(hud) = app_clone.get_webview_window("side-hud") {
            set_window_cloaked(&hud, true);
        }
        backdrop.set_region_active("side-hud", false);
    });
}

#[tauri::command]
pub fn get_audio_state(state: State<AppState>) -> Result<AudioState, String> {
    state.audio.get_state()
}

#[tauri::command]
pub fn set_audio_volume(volume: f32, state: State<AppState>) -> Result<AudioState, String> {
    state.audio.set_volume(volume)
}

#[tauri::command]
pub fn set_audio_mute(muted: bool, state: State<AppState>) -> Result<AudioState, String> {
    state.audio.set_mute(muted)
}

#[tauri::command]
pub fn get_app_audio_sessions(state: State<AppState>) -> Result<Vec<AppAudioSessionDto>, String> {
    state.audio.get_app_sessions()
}

#[tauri::command]
pub fn set_app_audio_volume(
    app_id: String,
    volume: f32,
    state: State<AppState>,
) -> Result<Vec<AppAudioSessionDto>, String> {
    state.audio.set_app_volume(app_id, volume)
}

#[tauri::command]
pub fn set_app_audio_mute(
    app_id: String,
    muted: bool,
    state: State<AppState>,
) -> Result<Vec<AppAudioSessionDto>, String> {
    state.audio.set_app_mute(app_id, muted)
}

#[tauri::command]
pub fn get_system_status(state: State<AppState>) -> SystemStatusDto {
    state.sys_status.get_latest()
}

#[tauri::command]
pub fn trigger_power_action(action: String, state: State<AppState>) -> Result<(), String> {
    if matches!(action.as_str(), "signout" | "restart" | "shutdown") {
        state.taskbar.restore_now();
    }
    trigger_power_action_impl(&action)
}

#[tauri::command]
pub fn open_system_uri(uri: String) -> Result<(), String> {
    open_system_uri_impl(&uri)
}

#[tauri::command]
pub fn get_brightness_state(state: State<AppState>) -> Result<BrightnessState, String> {
    state.brightness.get_state()
}

#[tauri::command]
pub fn set_brightness(
    level: u32,
    app: tauri::AppHandle,
    state: State<AppState>,
) -> Result<BrightnessState, String> {
    let st = state.brightness.set_brightness(level)?;
    let _ = app.emit("brightness:changed", st.clone());
    Ok(st)
}

#[tauri::command]
pub fn get_glass_diagnostics(state: State<AppState>) -> GlassDiagnostics {
    state.backdrop.diagnostics()
}

#[tauri::command]
pub fn get_media_state(state: State<AppState>) -> MediaState {
    state.media.get_state()
}

#[tauri::command]
pub fn media_play_pause(state: State<AppState>) -> Result<MediaState, String> {
    state.media.play_pause()
}

#[tauri::command]
pub fn media_next(state: State<AppState>) -> Result<MediaState, String> {
    state.media.next()
}

#[tauri::command]
pub fn media_prev(state: State<AppState>) -> Result<MediaState, String> {
    state.media.prev()
}

#[tauri::command]
pub fn media_seek(position_sec: f64, state: State<AppState>) -> Result<MediaState, String> {
    state.media.seek(position_sec)
}

#[tauri::command]
pub async fn open_media_source_app(state: State<'_, AppState>) -> Result<(), String> {
    let media = state.media.get_state();
    if !media.has_session {
        return Ok(());
    }
    let dock = Arc::clone(&state.dock);
    tauri::async_runtime::spawn_blocking(move || {
        let apps = dock.get_installed_apps(false);
        crate::system::media_open::open_media_source_app(
            &media.source_aumid,
            &media.source_app,
            &media.title,
            &apps,
        )
    })
    .await
    .map_err(|e| format!("Failed to join open_media_source_app task: {e}"))?
}

#[tauri::command]
pub fn get_system_metrics(state: State<AppState>) -> SystemMetrics {
    state.metrics.get_latest()
}

#[tauri::command]
pub fn get_clipboard_history(state: State<AppState>) -> Vec<ClipboardEntryDto> {
    state.clipboard.get_history()
}

#[tauri::command]
pub fn clipboard_restore(id: u64, state: State<AppState>) -> Result<Vec<ClipboardEntryDto>, String> {
    state.clipboard.restore(id)
}

#[tauri::command]
pub fn clipboard_toggle_pin(id: u64, state: State<AppState>) -> Vec<ClipboardEntryDto> {
    state.clipboard.toggle_pin(id)
}

#[tauri::command]
pub fn clipboard_remove(id: u64, state: State<AppState>) -> Vec<ClipboardEntryDto> {
    state.clipboard.remove(id)
}

#[tauri::command]
pub fn clipboard_clear(state: State<AppState>) -> Vec<ClipboardEntryDto> {
    state.clipboard.clear_unpinned()
}

#[tauri::command]
pub async fn inspect_shelf_paths(paths: Vec<String>) -> Result<Vec<ShelfFileInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || inspect_shelf_paths_impl(paths))
        .await
        .map_err(|e| format!("Shelf inspection task failed: {e}"))
}

#[tauri::command]
pub async fn start_file_drag(app: tauri::AppHandle, paths: Vec<String>) -> Result<String, String> {
    let rx = dispatch_native_file_drag(&app, paths)?;
    tauri::async_runtime::spawn_blocking(move || {
        rx.recv()
            .map_err(|e| format!("Drag-out channel error: {e}"))?
    })
    .await
    .map_err(|e| format!("Drag-out task failed: {e}"))?
}

#[tauri::command]
pub fn copy_files_to_clipboard(paths: Vec<String>, state: State<AppState>) -> Result<(), String> {
    state.clipboard.begin_internal_write();
    match write_files_to_clipboard_raw(&paths) {
        Ok(seq) => {
            state.clipboard.end_internal_write(Some(seq));
            Ok(())
        }
        Err(err) => {
            state.clipboard.end_internal_write(None);
            Err(err)
        }
    }
}

#[tauri::command]
pub fn reveal_in_explorer(path: String) -> Result<(), String> {
    reveal_in_explorer_impl(&path)
}

#[tauri::command]
pub fn open_file_default(path: String) -> Result<(), String> {
    open_file_default_impl(&path)
}

fn emit_privacy_mic_muted(
    app: &tauri::AppHandle,
    privacy_state: &RwLock<PrivacyStateDto>,
    muted: bool,
) {
    let snapshot = {
        let mut guard = privacy_state.write().unwrap_or_else(|e| e.into_inner());
        guard.mic_muted = muted;
        guard.clone()
    };
    let _ = app.emit("privacy:changed", snapshot);
}

#[tauri::command]
pub fn get_mic_state(state: State<AppState>) -> MicState {
    state.audio.get_mic_state()
}

#[tauri::command]
pub fn set_mic_mute(
    muted: bool,
    app: tauri::AppHandle,
    state: State<AppState>,
) -> Result<MicState, String> {
    let res = state.audio.set_mic_mute(muted)?;
    emit_privacy_mic_muted(&app, &state.privacy_state, res.muted);
    Ok(res)
}

#[tauri::command]
pub fn toggle_mic_mute(app: tauri::AppHandle, state: State<AppState>) -> Result<MicState, String> {
    let res = state.audio.toggle_mic_mute()?;
    emit_privacy_mic_muted(&app, &state.privacy_state, res.muted);
    Ok(res)
}

#[tauri::command]
pub fn list_audio_devices(state: State<AppState>) -> Result<AudioDevicesMenuDto, String> {
    state.audio.list_audio_devices()
}

#[tauri::command]
pub fn set_default_audio_device(
    device_id: String,
    app: tauri::AppHandle,
    state: State<AppState>,
) -> Result<AudioDevicesMenuDto, String> {
    let menu = state.audio.set_default_audio_device(&device_id)?;
    if let Ok(st) = state.audio.get_state() {
        let _ = app.emit("audio:changed", st);
    }
    let _ = app.emit("sys-status:changed", state.sys_status.get_latest());
    Ok(menu)
}

#[tauri::command]
pub fn get_privacy_state(state: State<AppState>) -> PrivacyStateDto {
    state
        .privacy_state
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

#[tauri::command]
pub fn get_downloads_state(state: State<AppState>) -> DownloadsStateDto {
    state
        .downloads_state
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

#[tauri::command]
pub async fn get_synced_lyrics(
    title: String,
    artist: String,
    album: String,
    duration_sec: f64,
    provider: Option<String>,
    state: State<'_, AppState>,
) -> Result<SyncedLyricsDto, String> {
    let cache = Arc::clone(&state.lyrics_cache);
    tauri::async_runtime::spawn_blocking(move || {
        cache.get_or_fetch(&title, &artist, &album, duration_sec, provider.as_deref())
    })
    .await
    .map_err(|e| format!("Lyrics task failed: {e}"))
}

#[tauri::command]
pub async fn translate_lyrics(
    track_key: String,
    target_lang: String,
    lines: Vec<String>,
    state: State<'_, AppState>,
) -> Result<TranslatedLyricsDto, String> {
    let cache = Arc::clone(&state.lyrics_translate_cache);
    tauri::async_runtime::spawn_blocking(move || {
        translate_lyrics_blocking(&cache, &track_key, &target_lang, &lines)
    })
    .await
    .map_err(|e| format!("Lyrics translation task failed: {e}"))?
}

#[tauri::command]
pub async fn toggle_spotlight(app: tauri::AppHandle) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(state) = app.try_state::<AppState>() else {
            return Ok(false);
        };
        let backdrop = Arc::clone(&state.backdrop);
        toggle_spotlight_window(&app, &backdrop)
    })
    .await
    .map_err(|e| format!("Spotlight toggle task failed: {e}"))?
}

#[tauri::command]
pub fn hide_spotlight(app: tauri::AppHandle, state: State<AppState>) {
    hide_spotlight_window(&app, &state.backdrop);
}

#[tauri::command]
pub async fn spotlight_search_files(
    query: String,
    limit: Option<usize>,
) -> Result<Vec<SpotlightFileHit>, String> {
    let max_results = limit.unwrap_or(12).clamp(1, 24);
    tauri::async_runtime::spawn_blocking(move || search_local_files(&query, max_results))
        .await
        .map_err(|e| format!("Spotlight search task failed: {e}"))
}

#[tauri::command]
pub async fn convert_shelf_image(path: String, target_format: String) -> Result<ShelfFileInfo, String> {
    tauri::async_runtime::spawn_blocking(move || convert_shelf_image_impl(&path, &target_format))
        .await
        .map_err(|e| format!("Convert image task failed: {e}"))?
}

#[tauri::command]
pub async fn resize_shelf_image(path: String, scale_pct: u32) -> Result<ShelfFileInfo, String> {
    tauri::async_runtime::spawn_blocking(move || resize_shelf_image_impl(&path, scale_pct))
        .await
        .map_err(|e| format!("Resize image task failed: {e}"))?
}

#[tauri::command]
pub async fn compress_shelf_zip(paths: Vec<String>) -> Result<ShelfFileInfo, String> {
    tauri::async_runtime::spawn_blocking(move || compress_shelf_paths_to_zip(&paths))
        .await
        .map_err(|e| format!("Compress zip task failed: {e}"))?
}

#[tauri::command]
pub fn copy_text_to_clipboard(text: String) -> Result<(), String> {
    copy_text_to_clipboard_win32(&text)
}

#[tauri::command]
pub fn start_lan_drop_file(path: String, state: State<AppState>) -> Result<LanDropSessionDto, String> {
    state.lan_drop.start_file(path)
}

#[tauri::command]
pub fn start_lan_drop_text(
    text: String,
    label: String,
    state: State<AppState>,
) -> Result<LanDropSessionDto, String> {
    state.lan_drop.start_text(text, label)
}

#[tauri::command]
pub fn stop_lan_drop(state: State<AppState>) {
    state.lan_drop.stop();
}

#[tauri::command]
pub fn get_lan_drop_status(state: State<AppState>) -> LanDropSessionDto {
    state.lan_drop.status()
}

#[tauri::command]
pub fn set_dnd_enabled(
    enabled: bool,
    app: tauri::AppHandle,
    state: State<AppState>,
) -> Result<AppSettings, String> {
    if let Err(err) = state.notifications.set_dnd(enabled) {
        log_warn("dnd", &format!("Failed to update Windows DND state: {err}"));
    }
    let mut cur = state.settings.get();
    cur.dnd_enabled = enabled;
    let saved = state.settings.update(cur)?;
    let _ = app.emit("settings:changed", &saved);
    Ok(saved)
}

#[tauri::command]
pub fn prepare_screenshot_capture(app: tauri::AppHandle) {
    trigger_prepare_screenshot_capture(&app);
}

#[tauri::command]
pub fn reload_dxgi_and_displays(app: tauri::AppHandle, state: State<AppState>) {
    let cur = state.settings.get();
    let snap = state.interaction.snapshot();
    sync_appbars_for_settings(
        &app,
        &state.top_appbar,
        &state.bottom_appbar,
        &cur,
        snap.fullscreen_active,
    );
    let dock_ready = state
        .ready_overlays
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains("dock");
    reposition_all_overlays(
        &app,
        &state.backdrop,
        &state.interaction,
        &cur,
        &state.brightness,
        true,
        dock_ready,
    );
    state
        .widgets
        .clamp_all_to_virtual_screen(&app, &state.backdrop);
}

#[tauri::command]
pub fn toggle_side_hud_preview(app: tauri::AppHandle, state: State<AppState>) -> bool {
    let pinned = state.interaction.toggle_side_hud_pinned();
    let osd_active = state.side_hud_osd_active.load(Ordering::Acquire);
    state
        .backdrop
        .set_region_active("side-hud", pinned || osd_active);
    if pinned {
        let mon = get_primary_monitor_rect();
        let scale = app
            .get_webview_window("notch")
            .or_else(|| app.get_webview_window("dock"))
            .and_then(|w| w.scale_factor().ok())
            .unwrap_or_else(crate::window_mgr::overlay::get_primary_monitor_scale);
        if let Some((hud, panel_rect, newly_created)) =
            crate::window_mgr::side_hud::ensure_side_hud_window(&app, &state.backdrop, mon, scale)
        {
            state.interaction.set_hud_panel_rect(panel_rect);
            if !newly_created {
                set_window_cloaked(&hud, false);
                let _ = hud.set_ignore_cursor_events(false);
            }
        }
        if let Ok(st) = state.audio.get_state() {
            let _ = app.emit("audio:changed", st);
        }
        if let Ok(bst) = state.brightness.get_state() {
            let _ = app.emit("brightness:changed", bst);
        }
    } else if let Some(hud) = app.get_webview_window("side-hud") {
        let _ = hud.set_ignore_cursor_events(true);
        if !osd_active {
            set_window_cloaked(&hud, true);
        }
    }
    let _ = app.emit("side-hud:visibility", pinned);
    pinned
}

#[tauri::command]
pub fn get_app_version() -> String {
    CURRENT_VERSION.to_string()
}

#[tauri::command]
pub fn get_cached_update_status(state: State<AppState>) -> Option<UpdateCheckResultDto> {
    state.updater.get_last_check()
}

#[tauri::command]
pub async fn check_for_updates(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<UpdateCheckResultDto, String> {
    let updater = Arc::clone(&state.updater);
    let result = tauri::async_runtime::spawn_blocking(move || updater.check_for_updates())
        .await
        .map_err(|e| format!("Tarea de búsqueda de actualizaciones falló: {e}"))?;
    let result = match result {
        Ok(res) => {
            log_info(
                "updater",
                &format!(
                    "Checked updates: current={} latest={} available={} source={}",
                    res.current_version, res.latest_version, res.update_available, res.source
                ),
            );
            res
        }
        Err(err) => {
            log_warn("updater", &format!("Update check failed: {err}"));
            return Err(err);
        }
    };
    let _ = app.emit("updater:status", &result);
    Ok(result)
}

#[tauri::command]
pub async fn download_and_install_update(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    log_info("updater", "Starting update download");
    let updater = Arc::clone(&state.updater);
    let app_prog = app.clone();
    let dl_res = tauri::async_runtime::spawn_blocking(move || {
        updater.download_update(|prog| {
            let _ = app_prog.emit("updater:progress", &prog);
        })
    })
    .await
    .map_err(|e| format!("Tarea de descarga falló: {e}"))?;
    if let Err(err) = dl_res {
        log_error("updater", &format!("Update download failed: {err}"));
        return Err(err);
    }

    let _ = app.emit(
        "updater:progress",
        &UpdateProgressDto {
            stage: "installing".to_string(),
            downloaded_bytes: 0,
            total_bytes: 0,
            percent: 100.0,
            message: "Cerrando Lumina Glass e iniciando instalador...".to_string(),
        },
    );

    perform_graceful_shutdown(&app, &state);
    if let Err(err) = state.updater.launch_downloaded_installer() {
        log_error("updater", &format!("Failed launching installer: {err}"));
        return Err(err);
    }
    log_info("updater", "Installer launched; exiting Lumina Glass");
    std::thread::sleep(Duration::from_millis(120));
    app.exit(0);
    Ok(())
}

#[tauri::command]
pub fn open_release_page(url: String) -> Result<(), String> {
    open_updater_release_page(&url)
}

#[tauri::command]
pub fn log_frontend_error(source: String, message: String) {
    log_error(&format!("ui:{source}"), &message);
}

#[tauri::command]
pub fn open_logs_folder() -> Result<(), String> {
    open_logs_folder_impl()
}

#[tauri::command]
pub fn export_diagnostic_report(state: State<'_, AppState>) -> Result<String, String> {
    let diag = state.backdrop.diagnostics();
    let monitors = list_monitors_impl();
    let s = state.settings.get();
    let summary = format!(
        "Backend DXGI: {}\nGPU Adapter: {}\nPrimary Resolution: {}x{}\nActive Regions: {}\nMonitors ({}):\n{}\nSettings Snapshot:\n  powerSaverMode={}\n  notchDisplayMode={}\n  dockDisplayMode={}\n  dockVisualStyle={}\n  musicReactiveGlass={}\n  autoCheckUpdates={}\n  spotlightEnabled={}",
        diag.backend,
        diag.adapter_name,
        diag.monitor_width,
        diag.monitor_height,
        diag.active_regions,
        monitors.len(),
        monitors
            .iter()
            .map(|m| format!(
                "  - [{}] {} ({}x{} @ {},{} scale={:.2}{})",
                m.index,
                m.label,
                m.w,
                m.h,
                m.x,
                m.y,
                m.scale,
                if m.is_primary { " primary" } else { "" }
            ))
            .collect::<Vec<_>>()
            .join("\n"),
        s.power_saver_mode,
        s.notch_display_mode,
        s.dock_display_mode,
        s.dock_visual_style,
        s.music_reactive_glass,
        s.auto_check_updates,
        s.spotlight_enabled,
    );
    let logs_dir = get_logs_dir();
    let out_path =
        write_diagnostic_report(&default_export_dir(), &summary, logs_dir.as_deref(), 250)?;
    let path_str = out_path.to_string_lossy().to_string();
    log_info("diag", &format!("Exported diagnostic report to {path_str}"));
    let _ = reveal_in_explorer_impl(&path_str);
    Ok(path_str)
}

#[tauri::command]
pub async fn trigger_notif_screen_fx(
    effect: String,
    color_hex: String,
    intensity: String,
    force_preview: Option<bool>,
    app: tauri::AppHandle,
) -> Result<bool, String> {
    let preview = force_preview.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        crate::window_mgr::screen_fx::trigger_screen_fx_window(
            &app,
            &effect,
            &color_hex,
            &intensity,
            preview,
        )
    })
    .await
    .map_err(|e| format!("Screen FX task failed: {e}"))?
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TestNotificationOverrideDto {
    pub notification_style: Option<String>,
    pub animation_style: Option<String>,
    pub sound_preset: Option<String>,
    pub sound_volume: Option<f32>,
    pub screen_effect: Option<String>,
    pub screen_effect_intensity: Option<String>,
    pub screen_effect_color: Option<String>,
    pub accent_color: Option<String>,
}

#[tauri::command]
pub async fn trigger_test_notification(
    override_config: Option<TestNotificationOverrideDto>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let (notch_enabled, has_notch, effect, color_hex, intensity) = {
        let Some(state) = app.try_state::<AppState>() else {
            return Ok(());
        };
        let cur = state.settings.get();
        let eff = override_config
            .as_ref()
            .and_then(|o| o.screen_effect.clone())
            .unwrap_or(cur.notif_screen_effect);
        let col = override_config
            .as_ref()
            .and_then(|o| o.accent_color.clone())
            .unwrap_or(cur.accent_color);
        let inten = override_config
            .as_ref()
            .and_then(|o| o.screen_effect_intensity.clone())
            .unwrap_or(cur.notif_screen_effect_intensity);
        (
            cur.notch_enabled,
            app.get_webview_window("notch").is_some(),
            eff,
            col,
            inten,
        )
    };
    if notch_enabled && has_notch {
        let _ = app.emit_to(
            "notch",
            "notch:test-notification",
            serde_json::json!({
                "forcePreview": true,
                "overrideConfig": override_config,
            }),
        );
        return Ok(());
    }
    if effect != "off" {
        let _ = tauri::async_runtime::spawn_blocking(move || {
            crate::window_mgr::screen_fx::trigger_screen_fx_window(
                &app,
                &effect,
                &color_hex,
                &intensity,
                true,
            )
        })
        .await;
    }
    Ok(())
}
