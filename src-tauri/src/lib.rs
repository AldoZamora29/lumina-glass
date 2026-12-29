pub mod dock;
pub mod glass;
pub mod system;
pub mod window_mgr;

use dock::taskbar::TaskbarGuard;
use dock::win_key::{VolumeKeyAction, WinKeyEvent, WinKeyHook};
use dock::windows_enum::{close_single_window, focus_single_window, InstalledAppEntry};
use dock::{AppWindowPreviewDto, BackgroundAppDto, DockController, DockItemDto, PinnedApp};
use glass::{BackdropStore, GlassDiagnostics};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};
use system::audio::{
    spawn_audio_reactive_worker, AppAudioSessionDto, AudioController, AudioDevicesMenuDto,
    AudioReactiveSample, AudioState, MicState,
};
use system::brightness::{BrightnessController, BrightnessState, BrightnessSyncBenchmark};
use system::clipboard::{write_files_to_clipboard_raw, ClipboardController, ClipboardEntryDto};
use system::connectivity::{self, BluetoothMenuStateDto, ConnectivityController, WifiMenuStateDto};
use system::downloads::{DownloadsStateDto, DownloadsTracker};
use system::file_shelf::{
    compress_shelf_paths_to_zip, convert_shelf_image as convert_shelf_image_impl,
    copy_text_to_clipboard_win32, dispatch_native_file_drag,
    inspect_shelf_paths as inspect_shelf_paths_impl, open_file_default as open_file_default_impl,
    resize_shelf_image as resize_shelf_image_impl, reveal_in_explorer as reveal_in_explorer_impl,
    ShelfFileInfo,
};
use system::lan_drop::{LanDropServer, LanDropSessionDto};
use system::logger::{
    default_export_dir, get_logs_dir, init_logger, log_error, log_info, log_warn,
    open_logs_folder as open_logs_folder_impl, write_diagnostic_report,
};
use system::lyrics::{LyricsCache, SyncedLyricsDto};
use system::media_smtc::{MediaController, MediaState};
use system::metrics::{MetricsController, SystemMetrics};
use system::notifications::{NotificationsController, NotificationsStateDto};
use system::privacy::{query_privacy_state, PrivacyStateDto};
use system::settings::{optics_preset_by_id, AppSettings, GlassOpticsDto, SettingsStore};
use system::sys_status::{
    open_system_uri as open_system_uri_impl, trigger_power_action as trigger_power_action_impl,
    SystemStatusController, SystemStatusDto,
};
use system::timer::{TimerController, TimerStateDto};
use system::updater::{
    open_release_page as open_updater_release_page, UpdateCheckResultDto, UpdateManager,
    UpdateProgressDto, CURRENT_VERSION,
};
use system::user_profile::{get_cached_user_profile, UserProfileDto};
use system::weather::{WeatherController, WeatherStateDto};
use tauri::ipc::Response;
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    Emitter, Listener, Manager, PhysicalPosition, RunEvent, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use window_mgr::appbar::{compute_dock_reserve_px, compute_notch_reserve_px, EdgeAppBarGuard};
use window_mgr::edge_watcher::{spawn_edge_watcher, InteractionState};
use window_mgr::fullscreen::{check_edges_occupied_on_primary, is_top_occupied_on_primary};
use window_mgr::overlay::{
    cloak_and_hide_all_windows, cloak_and_hide_window_before_destroy, configure_settings_window,
    focus_overlay_window, get_primary_monitor_rect, get_primary_work_area,
    hide_all_registered_hwnds_immediate, hide_native_hardware_osd_if_present,
    install_settings_toolwindow_guard, is_app_shutting_down, list_monitors as list_monitors_impl,
    position_dock_window, position_initial_windows, reposition_all_overlays,
    restore_focus_if_current, set_settings_force_toolwindow, set_window_allow_focus,
    set_window_capture_excluded, set_window_cloaked, sync_secondary_dock_windows,
    unregister_overlay_hwnd, MonitorInfoDto, MonitorRect, WEBVIEW2_BROWSER_ARGS,
};
use window_mgr::spotlight::{
    hide_spotlight_window, search_local_files, spawn_spotlight_hotkey_listener,
    toggle_spotlight_window, SpotlightFileHit,
};
use window_mgr::widgets::{DesktopWidgetConfig, WidgetManager};
use windows::Win32::Foundation::{CloseHandle, HWND};
use windows::Win32::Graphics::Dwm::DwmFlush;
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::ProcessStatus::{
    K32EmptyWorkingSet, K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
};
use windows::Win32::System::SystemInformation::GetLocalTime;
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ,
};
use windows::Win32::UI::WindowsAndMessaging::{
    SetWindowPos, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER,
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppMemoryStats {
    pub rust_ram_mb: f64,
    pub webview_ram_mb: f64,
    pub total_ram_mb: f64,
    pub process_count: usize,
}

fn utf16_z_to_lower(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end]).to_ascii_lowercase()
}

pub fn trim_process_working_set() {
    unsafe {
        let _ = K32EmptyWorkingSet(GetCurrentProcess());
    }
}

pub fn collect_app_memory_stats() -> AppMemoryStats {
    let my_pid = std::process::id();
    let self_exe_name = std::env::current_exe()
        .ok()
        .and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_ascii_lowercase()))
        .unwrap_or_else(|| "lumina-glass.exe".to_string());

    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    let mut exe_names: HashMap<u32, String> = HashMap::new();

    unsafe {
        if let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) {
            let mut entry = PROCESSENTRY32W {
                dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            if Process32FirstW(snap, &mut entry).is_ok() {
                loop {
                    let pid = entry.th32ProcessID;
                    let ppid = entry.th32ParentProcessID;
                    let name = utf16_z_to_lower(&entry.szExeFile);
                    children.entry(ppid).or_default().push(pid);
                    exe_names.insert(pid, name);
                    if Process32NextW(snap, &mut entry).is_err() {
                        break;
                    }
                }
            }
            let _ = CloseHandle(snap);
        }
    }

    let mut visited: HashSet<u32> = HashSet::new();
    let mut queue: VecDeque<u32> = VecDeque::new();
    visited.insert(my_pid);
    queue.push_back(my_pid);

    while let Some(pid) = queue.pop_front() {
        if let Some(kids) = children.get(&pid) {
            for &kid in kids {
                if visited.insert(kid) {
                    queue.push_back(kid);
                }
            }
        }
    }

    let mut rust_bytes: u64 = 0;
    let mut webview_bytes: u64 = 0;
    let mut process_count: usize = 0;

    for pid in visited {
        unsafe {
            let Ok(handle) = OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ,
                false,
                pid,
            ) else {
                continue;
            };
            let mut pmc = PROCESS_MEMORY_COUNTERS {
                cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
                ..Default::default()
            };
            let ok = K32GetProcessMemoryInfo(
                handle,
                &mut pmc,
                std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
            )
            .as_bool();
            let _ = CloseHandle(handle);
            if !ok {
                continue;
            }
            let ws = pmc.WorkingSetSize as u64;
            process_count += 1;
            let exe = exe_names.get(&pid).map(|s| s.as_str()).unwrap_or("");
            if pid == my_pid || exe == self_exe_name || exe.contains("lumina-glass") {
                rust_bytes = rust_bytes.saturating_add(ws);
            } else {
                webview_bytes = webview_bytes.saturating_add(ws);
            }
        }
    }

    const MIB: f64 = 1024.0 * 1024.0;
    let rust_ram_mb = ((rust_bytes as f64 / MIB) * 10.0).round() / 10.0;
    let webview_ram_mb = ((webview_bytes as f64 / MIB) * 10.0).round() / 10.0;
    let total_ram_mb = (((rust_bytes.saturating_add(webview_bytes)) as f64 / MIB) * 10.0).round() / 10.0;

    AppMemoryStats {
        rust_ram_mb,
        webview_ram_mb,
        total_ram_mb,
        process_count,
    }
}

fn apply_power_saver_mode(
    enabled: bool,
    backdrop: &BackdropStore,
    brightness: &BrightnessController,
    metrics: &MetricsController,
    sys_status: &SystemStatusController,
    dock: &DockController,
    weather: &WeatherController,
) {
    backdrop.set_power_saver(enabled);
    brightness.set_power_saver(enabled);
    metrics.set_power_saver(enabled);
    sys_status.set_power_saver(enabled);
    dock.set_power_saver(enabled);
    weather.set_power_saver(enabled);
}

pub struct AppState {
    pub backdrop: Arc<BackdropStore>,
    pub interaction: Arc<InteractionState>,
    pub audio: Arc<AudioController>,
    pub brightness: Arc<BrightnessController>,
    pub connectivity: Arc<ConnectivityController>,
    pub media: Arc<MediaController>,
    pub metrics: Arc<MetricsController>,
    pub clipboard: Arc<ClipboardController>,
    pub settings: Arc<SettingsStore>,
    pub widgets: Arc<WidgetManager>,
    pub dock: Arc<DockController>,
    pub taskbar: Arc<TaskbarGuard>,
    pub sys_status: Arc<SystemStatusController>,
    pub weather: Arc<WeatherController>,
    pub timer: Arc<TimerController>,
    pub notifications: Arc<NotificationsController>,
    pub ready_overlays: Arc<Mutex<HashSet<String>>>,
    pub dock_panel_open: Arc<Mutex<(bool, Instant)>>,
    pub prev_fg_hwnd: Arc<Mutex<Option<isize>>>,
    pub win_key: Arc<WinKeyHook>,
    pub top_appbar: Arc<EdgeAppBarGuard>,
    pub bottom_appbar: Arc<EdgeAppBarGuard>,
    pub dock_bottom_occupied: Arc<AtomicBool>,
    pub side_hud_osd_active: Arc<AtomicBool>,
    pub music_reactive_enabled: Arc<AtomicBool>,
    pub spotlight_enabled: Arc<AtomicBool>,
    pub lyrics_cache: Arc<LyricsCache>,
    pub lan_drop: Arc<LanDropServer>,
    pub privacy_state: Arc<RwLock<PrivacyStateDto>>,
    pub downloads_state: Arc<RwLock<DownloadsStateDto>>,
    pub pre_battery_optics: Arc<Mutex<Option<GlassOpticsDto>>>,
    pub last_auto_preset: Arc<Mutex<Option<String>>>,
    pub dnd_before_pomodoro: Arc<Mutex<Option<bool>>>,
    pub updater: Arc<UpdateManager>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfileBundleDto {
    schema_version: u32,
    settings: AppSettings,
    #[serde(default)]
    pinned_apps: Vec<PinnedApp>,
    #[serde(default)]
    widgets: Vec<DesktopWidgetConfig>,
}

fn local_hour_now() -> u32 {
    let st = unsafe { GetLocalTime() };
    st.wHour as u32
}

pub(crate) fn is_daytime_hour(hour: u32, day_hour: u32, night_hour: u32) -> bool {
    if day_hour == night_hour {
        false
    } else if day_hour < night_hour {
        hour >= day_hour && hour < night_hour
    } else {
        hour >= day_hour || hour < night_hour
    }
}

fn emit_audio_reactive_to_overlays(
    app: &tauri::AppHandle,
    cur: &AppSettings,
    sample: AudioReactiveSample,
) {
    if cur.dock_enabled && app.get_webview_window("dock").is_some() {
        let _ = app.emit_to("dock", "audio:reactive", sample);
    }
    if cur.notch_enabled && app.get_webview_window("notch").is_some() {
        let _ = app.emit_to("notch", "audio:reactive", sample);
    }
    if cur.dock_enabled && cur.dock_duplicate_secondary {
        for (label, _) in app.webview_windows() {
            if label.starts_with("dock-sec-") {
                let _ = app.emit_to(&label, "audio:reactive", sample);
            }
        }
    }
}

fn sync_dnd_for_timer_transition(
    app: &tauri::AppHandle,
    settings: &SettingsStore,
    dnd_before_pomodoro: &Mutex<Option<bool>>,
    is_running: bool,
) {
    let cur = settings.get();
    if !cur.dnd_link_pomodoro {
        return;
    }
    let desired_dnd = {
        let mut saved_prev = dnd_before_pomodoro
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if is_running {
            if saved_prev.is_none() {
                *saved_prev = Some(cur.dnd_enabled);
            }
            if !cur.dnd_enabled {
                Some(true)
            } else {
                None
            }
        } else {
            saved_prev
                .take()
                .filter(|&prev| cur.dnd_enabled != prev)
        }
    };
    if let Some(next_dnd) = desired_dnd {
        let mut updated = settings.get();
        if updated.dnd_link_pomodoro && updated.dnd_enabled != next_dnd {
            updated.dnd_enabled = next_dnd;
            if let Ok(saved) = settings.update(updated) {
                let _ = app.emit("settings:changed", &saved);
            }
        }
    }
}

fn effective_dock_bottom_margin(settings: &AppSettings) -> i32 {
    if settings.dock_visual_style == "floating" {
        settings.dock_bottom_margin
    } else {
        0
    }
}

fn sync_appbars_for_settings(
    app: &tauri::AppHandle,
    top_appbar: &EdgeAppBarGuard,
    bottom_appbar: &EdgeAppBarGuard,
    settings: &AppSettings,
    is_fullscreen: bool,
) {
    let mon = get_primary_monitor_rect();
    let scale = app
        .get_webview_window("notch")
        .or_else(|| app.get_webview_window("dock"))
        .and_then(|w| w.scale_factor().ok())
        .unwrap_or(1.0);
    let top_enabled =
        settings.notch_enabled && settings.notch_display_mode == "fixed" && !is_fullscreen;
    top_appbar.set_reserved(top_enabled, mon, compute_notch_reserve_px(scale));

    let bottom_enabled =
        settings.dock_enabled && settings.dock_display_mode == "fixed" && !is_fullscreen;
    let effective_margin = effective_dock_bottom_margin(settings);
    let dock_reserve_px =
        compute_dock_reserve_px(scale, settings.dock_icon_size, effective_margin);
    bottom_appbar.set_reserved_with_anchor(
        bottom_enabled,
        mon,
        dock_reserve_px,
        settings.dock_hide_taskbar,
    );
}

#[tauri::command]
async fn mark_overlay_ready(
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
        "notch" => {
            if cur.notch_enabled && !snap.fullscreen_active {
                if let Some(win) = app.get_webview_window("notch") {
                    set_window_cloaked(&win, false);
                }
            }
        }
        "dock" => {
            if cur.dock_enabled && !snap.fullscreen_active {
                if let Some(win) = app.get_webview_window("dock") {
                    set_window_cloaked(&win, false);
                }
            }
        }
        "side-hud" => {
            // Keep side-hud cloaked until explicitly opened or OSD triggered.
            if !snap.side_hud_open && !state.side_hud_osd_active.load(Ordering::Acquire) {
                if let Some(win) = app.get_webview_window("side-hud") {
                    set_window_cloaked(&win, true);
                }
            }
        }
        "settings" => {
            if let Some(win) = app.get_webview_window("settings") {
                let orig = *SETTINGS_REVEAL_ORIGIN
                    .get_or_init(|| Mutex::new("center"))
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                set_settings_force_toolwindow(&win, false);
                set_window_cloaked(&win, false);
                let _ = win.set_focus();
                spawn_settings_glide_animation(win, app.clone(), orig);
            }
        }
        "spotlight" => {
            let is_active = state
                .backdrop
                .active_regions_snapshot()
                .iter()
                .any(|(id, _)| id == "spotlight");
            if is_active {
                if let Some(win) = app.get_webview_window("spotlight") {
                    set_window_cloaked(&win, false);
                    let _ = win.set_focus();
                }
            }
        }
        id if id.starts_with("dock-sec-") => {
            if cur.dock_enabled && cur.dock_duplicate_secondary && !snap.fullscreen_active {
                if let Some(win) = app.get_webview_window(id) {
                    let _ = win.set_ignore_cursor_events(false);
                    set_window_cloaked(&win, false);
                }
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
fn set_backdrop_active(window_id: String, active: bool, state: State<AppState>) {
    state.backdrop.set_region_active(&window_id, active);
}

#[tauri::command]
fn set_energy_saver(enabled: bool, state: State<AppState>) -> Result<bool, String> {
    state.sys_status.set_energy_saver(enabled)
}

#[tauri::command]
fn get_weather_state(state: State<AppState>) -> WeatherStateDto {
    state.weather.get_state()
}

#[tauri::command]
async fn refresh_weather(state: State<'_, AppState>) -> Result<WeatherStateDto, String> {
    let weather = Arc::clone(&state.weather);
    tauri::async_runtime::spawn_blocking(move || weather.refresh_now())
        .await
        .map_err(|e| format!("Weather refresh task failed: {e}"))?
}

#[tauri::command]
async fn set_weather_city(
    query: String,
    state: State<'_, AppState>,
) -> Result<WeatherStateDto, String> {
    let weather = Arc::clone(&state.weather);
    tauri::async_runtime::spawn_blocking(move || weather.set_city(&query))
        .await
        .map_err(|e| format!("Weather city lookup failed: {e}"))?
}

#[tauri::command]
fn get_timer_state(state: State<AppState>) -> TimerStateDto {
    state.timer.get_state()
}

#[tauri::command]
fn timer_start_quick(
    seconds: u32,
    label: Option<String>,
    app: tauri::AppHandle,
    state: State<AppState>,
) -> TimerStateDto {
    let dto = state.timer.start_quick(seconds, label);
    sync_dnd_for_timer_transition(&app, &state.settings, &state.dnd_before_pomodoro, dto.running);
    dto
}

#[tauri::command]
fn timer_select_pomodoro(mode: String, state: State<AppState>) -> TimerStateDto {
    state.timer.select_pomodoro(&mode)
}

#[tauri::command]
fn timer_adjust_seconds(delta_sec: i32, state: State<AppState>) -> TimerStateDto {
    state.timer.adjust_seconds(delta_sec)
}

#[tauri::command]
fn timer_toggle(app: tauri::AppHandle, state: State<AppState>) -> TimerStateDto {
    let dto = state.timer.toggle();
    sync_dnd_for_timer_transition(&app, &state.settings, &state.dnd_before_pomodoro, dto.running);
    dto
}

#[tauri::command]
fn timer_reset(app: tauri::AppHandle, state: State<AppState>) -> TimerStateDto {
    let dto = state.timer.reset();
    sync_dnd_for_timer_transition(&app, &state.settings, &state.dnd_before_pomodoro, false);
    dto
}

#[tauri::command]
fn timer_dismiss_finished(app: tauri::AppHandle, state: State<AppState>) -> TimerStateDto {
    let dto = state.timer.dismiss_finished();
    sync_dnd_for_timer_transition(&app, &state.settings, &state.dnd_before_pomodoro, false);
    dto
}

#[tauri::command]
async fn get_wifi_menu_state(rescan: Option<bool>) -> Result<WifiMenuStateDto, String> {
    let do_rescan = rescan.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || connectivity::get_wifi_state(do_rescan))
        .await
        .map_err(|e| format!("Wi-Fi state task failed: {e}"))?
}

#[tauri::command]
async fn set_wifi_radio(enabled: bool) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || connectivity::set_wifi_radio(enabled))
        .await
        .map_err(|e| format!("Wi-Fi radio task failed: {e}"))?
}

#[tauri::command]
async fn connect_wifi_network(ssid: String, password: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        connectivity::connect_wifi(&ssid, password.as_deref())
    })
    .await
    .map_err(|e| format!("Wi-Fi connect task failed: {e}"))?
}

#[tauri::command]
async fn disconnect_wifi_network() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(connectivity::disconnect_wifi)
        .await
        .map_err(|e| format!("Wi-Fi disconnect task failed: {e}"))?
}

#[tauri::command]
async fn get_bluetooth_menu_state(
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
async fn set_bluetooth_radio(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let connectivity = Arc::clone(&state.connectivity);
    tauri::async_runtime::spawn_blocking(move || connectivity.set_bluetooth_radio(enabled))
        .await
        .map_err(|e| format!("Bluetooth radio task failed: {e}"))?
}

#[tauri::command]
async fn toggle_bluetooth_device(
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
fn get_notifications_state(state: State<AppState>) -> NotificationsStateDto {
    state.notifications.get_state()
}

#[tauri::command]
fn dismiss_notification(id: u32, state: State<AppState>) -> NotificationsStateDto {
    state.notifications.dismiss(id)
}

#[tauri::command]
fn clear_all_notifications(state: State<AppState>) -> NotificationsStateDto {
    state.notifications.clear_all()
}

#[tauri::command]
async fn open_notification_app(
    aumid: String,
    app_name: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let dock = Arc::clone(&state.dock);
    tauri::async_runtime::spawn_blocking(move || {
        let apps = dock.get_installed_apps(false);
        system::notifications::open_notification_app(&aumid, &app_name, &apps)
    })
    .await
    .map_err(|e| format!("Failed to join open_notification_app task: {e}"))?
}

#[tauri::command]
fn get_dock_bottom_occupied(state: State<AppState>) -> bool {
    state.dock_bottom_occupied.load(Ordering::Acquire)
}

#[tauri::command]
fn set_side_hud_osd_active(active: bool, app: tauri::AppHandle, state: State<AppState>) {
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
fn get_user_profile() -> UserProfileDto {
    get_cached_user_profile()
}

#[tauri::command]
fn get_notch_top_occupied(app: tauri::AppHandle, state: State<AppState>) -> bool {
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
fn get_backdrop_frame(window_id: String, last_seq: u64, state: State<AppState>) -> Response {
    match state.backdrop.get_frame_if_newer(&window_id, last_seq) {
        Some(bytes) => Response::new(bytes.as_ref().clone()),
        None => Response::new(Vec::new()),
    }
}

#[tauri::command]
fn set_backdrop_roi(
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
fn clear_installed_apps_cache(state: State<AppState>) {
    state.dock.clear_installed_apps_cache();
    trim_process_working_set();
}

#[tauri::command]
fn get_app_memory_stats() -> AppMemoryStats {
    collect_app_memory_stats()
}

#[tauri::command]
fn trim_app_memory(state: State<AppState>) -> AppMemoryStats {
    state.dock.clear_installed_apps_cache();
    trim_process_working_set();
    collect_app_memory_stats()
}

#[tauri::command]
fn set_notch_hit_rect(x: f64, y: f64, w: f64, h: f64, window: WebviewWindow, state: State<AppState>) {
    let scale = window.scale_factor().unwrap_or(1.0);
    let win_pos = window.outer_position().unwrap_or_default();
    let phys_x = win_pos.x + (x * scale).round() as i32;
    let phys_y = win_pos.y + (y * scale).round() as i32;
    let phys_w = (w * scale).round().max(1.0) as i32;
    let phys_h = (h * scale).round().max(1.0) as i32;
    state
        .interaction
        .set_notch_hit_rect((phys_x, phys_y, phys_w, phys_h));
}

#[tauri::command]
fn set_side_hud_dragging(dragging: bool, state: State<AppState>) {
    state.interaction.set_side_hud_dragging(dragging);
}

#[tauri::command]
fn hide_side_hud(app: tauri::AppHandle, state: State<AppState>) {
    state.interaction.set_side_hud_pinned(false);
    let _ = app.emit("side-hud:visibility", false);
    if let Some(hud) = app.get_webview_window("side-hud") {
        let _ = hud.set_ignore_cursor_events(true);
        if !state.side_hud_osd_active.load(Ordering::Acquire) {
            set_window_cloaked(&hud, true);
        }
    }
    if !state.side_hud_osd_active.load(Ordering::Acquire) {
        state.backdrop.set_region_active("side-hud", false);
    }
}

#[tauri::command]
fn get_audio_state(state: State<AppState>) -> Result<AudioState, String> {
    state.audio.get_state()
}

#[tauri::command]
fn set_audio_volume(volume: f32, state: State<AppState>) -> Result<AudioState, String> {
    state.audio.set_volume(volume)
}

#[tauri::command]
fn set_audio_mute(muted: bool, state: State<AppState>) -> Result<AudioState, String> {
    state.audio.set_mute(muted)
}

#[tauri::command]
fn get_app_audio_sessions(state: State<AppState>) -> Result<Vec<AppAudioSessionDto>, String> {
    state.audio.get_app_sessions()
}

#[tauri::command]
fn set_app_audio_volume(
    app_id: String,
    volume: f32,
    state: State<AppState>,
) -> Result<Vec<AppAudioSessionDto>, String> {
    state.audio.set_app_volume(app_id, volume)
}

#[tauri::command]
fn set_app_audio_mute(
    app_id: String,
    muted: bool,
    state: State<AppState>,
) -> Result<Vec<AppAudioSessionDto>, String> {
    state.audio.set_app_mute(app_id, muted)
}

#[tauri::command]
fn get_system_status(state: State<AppState>) -> SystemStatusDto {
    state.sys_status.get_latest()
}

#[tauri::command]
fn trigger_power_action(action: String, state: State<AppState>) -> Result<(), String> {
    if matches!(action.as_str(), "signout" | "restart" | "shutdown") {
        state.taskbar.restore_now();
    }
    trigger_power_action_impl(&action)
}

#[tauri::command]
fn open_system_uri(uri: String) -> Result<(), String> {
    open_system_uri_impl(&uri)
}

#[tauri::command]
fn get_brightness_state(state: State<AppState>) -> Result<BrightnessState, String> {
    state.brightness.get_state()
}

#[tauri::command]
fn set_brightness(
    level: u32,
    app: tauri::AppHandle,
    state: State<AppState>,
) -> Result<BrightnessState, String> {
    let st = state.brightness.set_brightness(level)?;
    let _ = app.emit("brightness:changed", st.clone());
    Ok(st)
}

#[tauri::command]
fn get_glass_diagnostics(state: State<AppState>) -> GlassDiagnostics {
    state.backdrop.diagnostics()
}

#[tauri::command]
fn get_media_state(state: State<AppState>) -> MediaState {
    state.media.get_state()
}

#[tauri::command]
fn media_play_pause(state: State<AppState>) -> Result<MediaState, String> {
    state.media.play_pause()
}

#[tauri::command]
fn media_next(state: State<AppState>) -> Result<MediaState, String> {
    state.media.next()
}

#[tauri::command]
fn media_prev(state: State<AppState>) -> Result<MediaState, String> {
    state.media.prev()
}

#[tauri::command]
fn media_seek(position_sec: f64, state: State<AppState>) -> Result<MediaState, String> {
    state.media.seek(position_sec)
}

#[tauri::command]
fn get_system_metrics(state: State<AppState>) -> SystemMetrics {
    state.metrics.get_latest()
}

#[tauri::command]
fn get_clipboard_history(state: State<AppState>) -> Vec<ClipboardEntryDto> {
    state.clipboard.get_history()
}

#[tauri::command]
fn clipboard_restore(id: u64, state: State<AppState>) -> Result<Vec<ClipboardEntryDto>, String> {
    state.clipboard.restore(id)
}

#[tauri::command]
fn clipboard_toggle_pin(id: u64, state: State<AppState>) -> Vec<ClipboardEntryDto> {
    state.clipboard.toggle_pin(id)
}

#[tauri::command]
fn clipboard_remove(id: u64, state: State<AppState>) -> Vec<ClipboardEntryDto> {
    state.clipboard.remove(id)
}

#[tauri::command]
fn clipboard_clear(state: State<AppState>) -> Vec<ClipboardEntryDto> {
    state.clipboard.clear_unpinned()
}

#[tauri::command]
async fn inspect_shelf_paths(paths: Vec<String>) -> Result<Vec<ShelfFileInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || inspect_shelf_paths_impl(paths))
        .await
        .map_err(|e| format!("Shelf inspection task failed: {e}"))
}

#[tauri::command]
async fn start_file_drag(app: tauri::AppHandle, paths: Vec<String>) -> Result<String, String> {
    let rx = dispatch_native_file_drag(&app, paths)?;
    tauri::async_runtime::spawn_blocking(move || {
        rx.recv()
            .map_err(|e| format!("Drag-out channel error: {e}"))?
    })
    .await
    .map_err(|e| format!("Drag-out task failed: {e}"))?
}

#[tauri::command]
fn copy_files_to_clipboard(paths: Vec<String>, state: State<AppState>) -> Result<(), String> {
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
fn reveal_in_explorer(path: String) -> Result<(), String> {
    reveal_in_explorer_impl(&path)
}

#[tauri::command]
fn open_file_default(path: String) -> Result<(), String> {
    open_file_default_impl(&path)
}

fn emit_privacy_mic_muted(app: &tauri::AppHandle, privacy_state: &RwLock<PrivacyStateDto>, muted: bool) {
    let snapshot = {
        let mut guard = privacy_state.write().unwrap_or_else(|e| e.into_inner());
        guard.mic_muted = muted;
        guard.clone()
    };
    let _ = app.emit("privacy:changed", snapshot);
}

#[tauri::command]
fn get_mic_state(state: State<AppState>) -> MicState {
    state.audio.get_mic_state()
}

#[tauri::command]
fn set_mic_mute(
    muted: bool,
    app: tauri::AppHandle,
    state: State<AppState>,
) -> Result<MicState, String> {
    let res = state.audio.set_mic_mute(muted)?;
    emit_privacy_mic_muted(&app, &state.privacy_state, res.muted);
    Ok(res)
}

#[tauri::command]
fn toggle_mic_mute(app: tauri::AppHandle, state: State<AppState>) -> Result<MicState, String> {
    let res = state.audio.toggle_mic_mute()?;
    emit_privacy_mic_muted(&app, &state.privacy_state, res.muted);
    Ok(res)
}

#[tauri::command]
fn list_audio_devices(state: State<AppState>) -> Result<AudioDevicesMenuDto, String> {
    state.audio.list_audio_devices()
}

#[tauri::command]
fn set_default_audio_device(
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
fn get_privacy_state(state: State<AppState>) -> PrivacyStateDto {
    state
        .privacy_state
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

#[tauri::command]
fn get_downloads_state(state: State<AppState>) -> DownloadsStateDto {
    state
        .downloads_state
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

#[tauri::command]
async fn get_synced_lyrics(
    title: String,
    artist: String,
    album: String,
    duration_sec: f64,
    state: State<'_, AppState>,
) -> Result<SyncedLyricsDto, String> {
    let cache = Arc::clone(&state.lyrics_cache);
    tauri::async_runtime::spawn_blocking(move || {
        cache.get_or_fetch(&title, &artist, &album, duration_sec)
    })
    .await
    .map_err(|e| format!("Lyrics task failed: {e}"))
}

#[tauri::command]
async fn get_app_window_previews(
    app_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<AppWindowPreviewDto>, String> {
    let dock = Arc::clone(&state.dock);
    tauri::async_runtime::spawn_blocking(move || dock.get_app_window_previews(&app_id))
        .await
        .map_err(|e| format!("Window preview task failed: {e}"))
}

#[tauri::command]
fn focus_window_hwnd(hwnd: isize) -> Result<(), String> {
    focus_single_window(hwnd);
    Ok(())
}

#[tauri::command]
fn close_window_hwnd(hwnd: isize) -> Result<(), String> {
    close_single_window(hwnd);
    Ok(())
}

#[tauri::command]
async fn list_stack_files(path: String) -> Result<Vec<ShelfFileInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || DockController::list_stack_entries(&path))
        .await
        .map_err(|e| format!("Stack list task failed: {e}"))
}

#[tauri::command]
fn list_monitors() -> Vec<MonitorInfoDto> {
    list_monitors_impl()
}

#[tauri::command]
fn toggle_spotlight(app: tauri::AppHandle, state: State<AppState>) -> Result<bool, String> {
    toggle_spotlight_window(&app, &state.backdrop)
}

#[tauri::command]
fn hide_spotlight(app: tauri::AppHandle, state: State<AppState>) {
    hide_spotlight_window(&app, &state.backdrop);
}

#[tauri::command]
async fn spotlight_search_files(
    query: String,
    limit: Option<usize>,
) -> Result<Vec<SpotlightFileHit>, String> {
    let max_results = limit.unwrap_or(12).clamp(1, 24);
    tauri::async_runtime::spawn_blocking(move || search_local_files(&query, max_results))
        .await
        .map_err(|e| format!("Spotlight search task failed: {e}"))
}

#[tauri::command]
async fn convert_shelf_image(path: String, target_format: String) -> Result<ShelfFileInfo, String> {
    tauri::async_runtime::spawn_blocking(move || convert_shelf_image_impl(&path, &target_format))
        .await
        .map_err(|e| format!("Convert image task failed: {e}"))?
}

#[tauri::command]
async fn resize_shelf_image(path: String, scale_pct: u32) -> Result<ShelfFileInfo, String> {
    tauri::async_runtime::spawn_blocking(move || resize_shelf_image_impl(&path, scale_pct))
        .await
        .map_err(|e| format!("Resize image task failed: {e}"))?
}

#[tauri::command]
async fn compress_shelf_zip(paths: Vec<String>) -> Result<ShelfFileInfo, String> {
    tauri::async_runtime::spawn_blocking(move || compress_shelf_paths_to_zip(&paths))
        .await
        .map_err(|e| format!("Compress zip task failed: {e}"))?
}

#[tauri::command]
fn copy_text_to_clipboard(text: String) -> Result<(), String> {
    copy_text_to_clipboard_win32(&text)
}

#[tauri::command]
fn start_lan_drop_file(path: String, state: State<AppState>) -> Result<LanDropSessionDto, String> {
    state.lan_drop.start_file(path)
}

#[tauri::command]
fn start_lan_drop_text(
    text: String,
    label: String,
    state: State<AppState>,
) -> Result<LanDropSessionDto, String> {
    state.lan_drop.start_text(text, label)
}

#[tauri::command]
fn stop_lan_drop(state: State<AppState>) {
    state.lan_drop.stop();
}

#[tauri::command]
fn get_lan_drop_status(state: State<AppState>) -> LanDropSessionDto {
    state.lan_drop.status()
}

#[tauri::command]
fn set_dnd_enabled(
    enabled: bool,
    app: tauri::AppHandle,
    state: State<AppState>,
) -> Result<AppSettings, String> {
    let mut cur = state.settings.get();
    cur.dnd_enabled = enabled;
    let saved = state.settings.update(cur)?;
    let _ = app.emit("settings:changed", &saved);
    Ok(saved)
}

#[tauri::command]
fn export_profile_json(state: State<AppState>) -> Result<String, String> {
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
fn import_profile_json(
    json: String,
    app: tauri::AppHandle,
    state: State<AppState>,
) -> Result<AppSettings, String> {
    let bundle: ProfileBundleDto = serde_json::from_str(&json)
        .map_err(|e| format!("Invalid profile JSON: {e}"))?;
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
fn get_app_settings(state: State<AppState>) -> AppSettings {
    state.settings.get()
}

fn sync_settings_backdrop_region(win: &WebviewWindow, backdrop: &BackdropStore) {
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

fn apply_capture_excluded_to_all_windows(
    app: &tauri::AppHandle,
    widgets: &WidgetManager,
    excluded: bool,
) {
    for label in ["notch", "side-hud", "dock", "settings", "spotlight"] {
        if let Some(win) = app.get_webview_window(label) {
            set_window_capture_excluded(&win, excluded);
        }
    }
    for (label, win) in app.webview_windows() {
        if label.starts_with("dock-sec-") {
            set_window_capture_excluded(&win, excluded);
        }
    }
    widgets.set_all_capture_excluded(app, excluded);
}

static SCREENSHOT_PREP_GEN: AtomicU64 = AtomicU64::new(0);

/// Synchronously disables `WDA_EXCLUDEFROMCAPTURE` on visible overlay windows, pauses DXGI
/// capture, flushes DWM twice so screen capture tools immediately see the overlays, and
/// schedules a cancellable 10s restore timer.
pub fn trigger_prepare_screenshot_capture(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let req_gen = SCREENSHOT_PREP_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    state.backdrop.set_capture_mode(true);

    let snap = state.interaction.snapshot();
    for label in ["notch", "dock", "settings", "spotlight"] {
        if let Some(win) = app.get_webview_window(label) {
            set_window_capture_excluded(&win, false);
        }
    }
    for (label, win) in app.webview_windows() {
        if label.starts_with("dock-sec-") {
            set_window_capture_excluded(&win, false);
        }
    }
    if snap.side_hud_open || state.side_hud_osd_active.load(Ordering::Acquire) {
        if let Some(hud) = app.get_webview_window("side-hud") {
            set_window_capture_excluded(&hud, false);
        }
    }
    for cfg in state.widgets.list() {
        if cfg.visible {
            if let Some(win) = app.get_webview_window(&cfg.id) {
                set_window_capture_excluded(&win, false);
            }
        }
    }
    state.widgets.set_capture_excluded(false);

    // Wait for two DWM frames so WDA_NONE is committed before the screenshot is snapped.
    unsafe {
        let _ = DwmFlush();
        let _ = DwmFlush();
    }

    let backdrop = Arc::clone(&state.backdrop);
    let widgets = Arc::clone(&state.widgets);
    let app_handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(10));
        if SCREENSHOT_PREP_GEN.load(Ordering::SeqCst) != req_gen {
            return;
        }
        apply_capture_excluded_to_all_windows(&app_handle, &widgets, true);
        backdrop.set_capture_mode(false);
    });
}

#[tauri::command]
fn prepare_screenshot_capture(app: tauri::AppHandle) {
    trigger_prepare_screenshot_capture(&app);
}

fn apply_app_settings_update(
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
    let reactive_on = saved.music_reactive_glass && !game_mode_paused;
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
    apply_power_saver_mode(
        saved.power_saver_mode,
        &state.backdrop,
        &state.brightness,
        &state.metrics,
        &state.sys_status,
        &state.dock,
        &state.weather,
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
fn update_app_settings(
    app: tauri::AppHandle,
    settings: AppSettings,
    state: State<AppState>,
) -> Result<AppSettings, String> {
    apply_app_settings_update(&app, settings, &state)
}

static SETTINGS_OPENING: AtomicBool = AtomicBool::new(false);
static SETTINGS_REVEAL_ORIGIN: OnceLock<Mutex<&'static str>> = OnceLock::new();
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

fn spawn_settings_glide_animation(win: WebviewWindow, app: tauri::AppHandle, origin: &'static str) {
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

struct ResetFlagOnDrop(&'static AtomicBool);

impl Drop for ResetFlagOnDrop {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

fn open_settings_window_impl(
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
    let _guard = ResetFlagOnDrop(&SETTINGS_OPENING);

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
async fn open_settings_window(
    section: Option<String>,
    origin: Option<String>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || open_settings_window_impl(&app, section, origin))
        .await
        .map_err(|e| format!("Failed to join settings window task: {e}"))?
}

#[tauri::command]
fn reload_dxgi_and_displays(app: tauri::AppHandle, state: State<AppState>) {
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
    state.widgets.clamp_all_to_virtual_screen(&app, &state.backdrop);
}

#[tauri::command]
fn toggle_side_hud_preview(app: tauri::AppHandle, state: State<AppState>) -> bool {
    let pinned = state.interaction.toggle_side_hud_pinned();
    let osd_active = state.side_hud_osd_active.load(Ordering::Acquire);
    state
        .backdrop
        .set_region_active("side-hud", pinned || osd_active);
    if let Some(hud) = app.get_webview_window("side-hud") {
        if pinned {
            set_window_cloaked(&hud, false);
            let _ = hud.set_ignore_cursor_events(false);
        } else {
            let _ = hud.set_ignore_cursor_events(true);
            if !osd_active {
                set_window_cloaked(&hud, true);
            }
        }
    }
    if pinned {
        if let Ok(st) = state.audio.get_state() {
            let _ = app.emit("audio:changed", st);
        }
        if let Ok(bst) = state.brightness.get_state() {
            let _ = app.emit("brightness:changed", bst);
        }
    }
    let _ = app.emit("side-hud:visibility", pinned);
    pinned
}

#[tauri::command]
fn get_dock_items(state: State<AppState>) -> Vec<DockItemDto> {
    state.dock.get_items()
}

#[tauri::command]
fn dock_activate_item(id: String, state: State<AppState>) -> Result<Vec<DockItemDto>, String> {
    *state.prev_fg_hwnd.lock().unwrap_or_else(|e| e.into_inner()) = None;
    state.dock.activate_item(&id)
}

#[tauri::command]
fn dock_launch_new(id_or_path: String, state: State<AppState>) -> Result<Vec<DockItemDto>, String> {
    *state.prev_fg_hwnd.lock().unwrap_or_else(|e| e.into_inner()) = None;
    state.dock.launch_new(&id_or_path)
}

#[tauri::command]
fn dock_close_item(id: String, state: State<AppState>) -> Result<Vec<DockItemDto>, String> {
    state.dock.close_item(&id)
}

#[tauri::command]
fn get_background_tray_apps(state: State<AppState>) -> Vec<BackgroundAppDto> {
    state.dock.get_background_tray_apps()
}

#[tauri::command]
fn activate_background_app(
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
fn close_background_app(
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
fn dock_pin_item(
    path: String,
    name: Option<String>,
    state: State<AppState>,
) -> Result<Vec<DockItemDto>, String> {
    state.dock.pin_app(&path, name)
}

#[tauri::command]
fn dock_unpin_item(id: String, state: State<AppState>) -> Vec<DockItemDto> {
    state.dock.unpin_app(&id)
}

#[tauri::command]
fn dock_reorder_pins(ids: Vec<String>, state: State<AppState>) -> Vec<DockItemDto> {
    state.dock.reorder_pins(ids)
}

#[tauri::command]
async fn get_installed_apps(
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
fn set_dock_hit_rect(x: f64, y: f64, w: f64, h: f64, window: WebviewWindow, state: State<AppState>) {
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
fn set_dock_panel_active(active: bool, app: tauri::AppHandle, state: State<AppState>) {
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
fn set_dock_panel_hit_rect(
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
fn restore_windows_taskbar(app: tauri::AppHandle, state: State<AppState>) -> Result<AppSettings, String> {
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

fn perform_graceful_shutdown(app: &tauri::AppHandle, state: &AppState) {
    log_info("lifecycle", "Graceful shutdown executed");
    cloak_and_hide_all_windows(app);
    state.lan_drop.stop();
    state.top_appbar.shutdown();
    state.bottom_appbar.shutdown();
    state.timer.shutdown();
    state.notifications.shutdown();
    state.weather.shutdown();
    state.connectivity.shutdown();
    state.win_key.shutdown();
    state.taskbar.force_restore_now();
}

#[tauri::command]
fn quit_app(app: tauri::AppHandle, state: State<AppState>) {
    perform_graceful_shutdown(&app, &state);
    app.exit(0);
}

#[tauri::command]
fn get_app_version() -> String {
    CURRENT_VERSION.to_string()
}

#[tauri::command]
fn get_cached_update_status(state: State<AppState>) -> Option<UpdateCheckResultDto> {
    state.updater.get_last_check()
}

#[tauri::command]
async fn check_for_updates(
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
async fn download_and_install_update(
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
fn open_release_page(url: String) -> Result<(), String> {
    open_updater_release_page(&url)
}

#[tauri::command]
fn log_frontend_error(source: String, message: String) {
    log_error(&format!("ui:{source}"), &message);
}

#[tauri::command]
fn open_logs_folder() -> Result<(), String> {
    open_logs_folder_impl()
}

#[tauri::command]
fn export_diagnostic_report(state: State<'_, AppState>) -> Result<String, String> {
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
    let out_path = write_diagnostic_report(
        &default_export_dir(),
        &summary,
        logs_dir.as_deref(),
        250,
    )?;
    let path_str = out_path.to_string_lossy().to_string();
    log_info("diag", &format!("Exported diagnostic report to {path_str}"));
    let _ = reveal_in_explorer_impl(&path_str);
    Ok(path_str)
}

#[tauri::command]
fn get_desktop_widgets(state: State<AppState>) -> Vec<DesktopWidgetConfig> {
    state.widgets.list()
}

#[tauri::command]
async fn pin_desktop_widget(
    app: tauri::AppHandle,
    kind: String,
    state: State<'_, AppState>,
) -> Result<Vec<DesktopWidgetConfig>, String> {
    state
        .widgets
        .pin_or_show_widget(&app, &state.backdrop, &kind)
}

#[tauri::command]
async fn update_desktop_widget(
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
async fn remove_desktop_widget(
    app: tauri::AppHandle,
    id: String,
    state: State<'_, AppState>,
) -> Result<Vec<DesktopWidgetConfig>, String> {
    Ok(state.widgets.remove_widget(&app, &state.backdrop, &id))
}

#[tauri::command]
async fn toggle_all_widgets(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    Ok(state.widgets.toggle_all_visible(&app, &state.backdrop))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SmokeTestReport {
    dxgi: glass::DxgiProbeResult,
    audio: AudioState,
    brightness: BrightnessState,
    brightness_sync: BrightnessSyncBenchmark,
    media: MediaState,
    metrics: SystemMetrics,
    settings: AppSettings,
    dock_running_count: usize,
    dock_pinned_count: usize,
    sys_status: SystemStatusDto,
}

pub fn run_smoke_test() -> Result<String, String> {
    let dxgi = glass::dxgi_capture::probe_dxgi_once()?;
    let audio = AudioController::new().get_state()?;
    let brightness_ctrl = BrightnessController::new();
    let brightness = brightness_ctrl.get_state()?;
    let brightness_sync = brightness_ctrl.benchmark_same_level_sync()?;
    let media = MediaController::probe_once()?;
    let metrics = MetricsController::probe_once()?;
    let settings = AppSettings::default();
    let (dock_running_count, dock_pinned_count) = DockController::probe_once();
    let sys_status = SystemStatusController::probe_once();
    let report = SmokeTestReport {
        dxgi,
        audio,
        brightness,
        brightness_sync,
        media,
        metrics,
        settings,
        dock_running_count,
        dock_pinned_count,
        sys_status,
    };
    serde_json::to_string_pretty(&report).map_err(|e| format!("JSON serialize error: {e}"))
}

pub fn run() {
    let backdrop = BackdropStore::new();
    let audio = AudioController::new();
    let brightness = BrightnessController::new();

    let app = tauri::Builder::default()
        .device_event_filter(tauri::DeviceEventFilter::Always)
        .setup(move |app| {
            let app_data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("lumina-glass"));
            init_logger(app_data_dir.join("logs"));
            log_info(
                "startup",
                &format!(
                    "Lumina Glass v{} starting (data={})",
                    CURRENT_VERSION,
                    app_data_dir.display()
                ),
            );
            let settings = SettingsStore::load_or_default(app_data_dir.clone());
            let widgets = WidgetManager::load_or_default(app_data_dir.clone());
            let taskbar = TaskbarGuard::new(app_data_dir.clone());
            TaskbarGuard::install_console_ctrl_handler(&taskbar);
            let top_appbar = EdgeAppBarGuard::new_top();
            let bottom_appbar = EdgeAppBarGuard::new_bottom();

            let prev_hook = std::panic::take_hook();
            let taskbar_panic = Arc::clone(&taskbar);
            let top_appbar_panic = Arc::clone(&top_appbar);
            let bottom_appbar_panic = Arc::clone(&bottom_appbar);
            std::panic::set_hook(Box::new(move |info| {
                log_error("panic", &format!("{info}"));
                hide_all_registered_hwnds_immediate();
                top_appbar_panic.shutdown();
                bottom_appbar_panic.shutdown();
                taskbar_panic.restore_now();
                prev_hook(info);
            }));

            let cur_settings = settings.get();
            let capture_excluded = true;
            widgets.set_capture_excluded(capture_excluded);
            let hide_taskbar = cur_settings.dock_enabled && cur_settings.dock_hide_taskbar;
            taskbar.recover_if_crashed(hide_taskbar);

            let (mon, notch_rect, hud_rect) =
                position_initial_windows(app.handle(), &backdrop, capture_excluded, true);
            if !cur_settings.notch_enabled {
                backdrop.set_region_active("notch", false);
                if let Some(notch) = app.get_webview_window("notch") {
                    let _ = notch.set_ignore_cursor_events(true);
                    set_window_cloaked(&notch, true);
                }
            }
            // Ensure side-hud starts cloaked, click-through, and with inactive DXGI region.
            backdrop.set_region_active("side-hud", false);
            if let Some(hud) = app.get_webview_window("side-hud") {
                let _ = hud.set_ignore_cursor_events(true);
                set_window_cloaked(&hud, true);
            }
            let dock_visible = cur_settings.dock_enabled;
            let dock_rect = position_dock_window(
                app.handle(),
                &backdrop,
                hide_taskbar,
                dock_visible,
                capture_excluded,
                &cur_settings.dock_visual_style,
                true,
            );
            // Start DXGI capture early so the first glass frame is ready before overlays uncloak.
            glass::dxgi_capture::spawn_capture_thread(Arc::clone(&backdrop));

            apply_capture_excluded_to_all_windows(app.handle(), &widgets, true);
            let interaction = InteractionState::new(mon, notch_rect, hud_rect, dock_rect);
            interaction.apply_settings(&cur_settings);
            let notch_scale = app
                .get_webview_window("notch")
                .or_else(|| app.get_webview_window("dock"))
                .and_then(|w| w.scale_factor().ok())
                .unwrap_or(1.0);
            let initial_dock_band = compute_dock_reserve_px(
                notch_scale,
                cur_settings.dock_icon_size,
                effective_dock_bottom_margin(&cur_settings),
            );
            let initial_dock_half_w = ((dock_rect.2 as f64 / 2.0).max(240.0 * notch_scale))
                .round() as i32;
            let (initial_top_occupied, initial_bottom_occupied) = check_edges_occupied_on_primary(
                mon,
                compute_notch_reserve_px(notch_scale),
                initial_dock_band,
                initial_dock_half_w,
            );
            interaction.set_notch_top_occupied(initial_top_occupied);
            interaction.set_dock_bottom_occupied(initial_bottom_occupied);
            let dock_bottom_occupied = Arc::new(AtomicBool::new(initial_bottom_occupied));
            let side_hud_osd_active = Arc::new(AtomicBool::new(false));
            let music_reactive_enabled =
                Arc::new(AtomicBool::new(cur_settings.music_reactive_glass));
            let spotlight_enabled = Arc::new(AtomicBool::new(cur_settings.spotlight_enabled));
            let lyrics_cache = Arc::new(LyricsCache::new());
            let lan_drop = LanDropServer::new();
            let updater = UpdateManager::new();
            let privacy_state = Arc::new(RwLock::new(PrivacyStateDto::default()));
            let downloads_state = Arc::new(RwLock::new(DownloadsStateDto::default()));
            let pre_battery_optics: Arc<Mutex<Option<GlassOpticsDto>>> =
                Arc::new(Mutex::new(None));
            let last_auto_preset: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
            let dnd_before_pomodoro: Arc<Mutex<Option<bool>>> = Arc::new(Mutex::new(None));
            let ready_overlays: Arc<Mutex<HashSet<String>>> =
                Arc::new(Mutex::new(HashSet::new()));

            let win_key_log_path = app_data_dir.join("win_key.log");
            let connectivity = ConnectivityController::new(app.handle().clone());
            let weather = WeatherController::new(app.handle().clone(), app_data_dir.clone());
            let timer = TimerController::new(app.handle().clone());
            let notifications = NotificationsController::new(
                app.handle().clone(),
                app_data_dir.clone(),
                cur_settings.notch_handle_notifications,
                cur_settings.notch_suppress_windows_toasts,
            );

            // Sync all windows immediately on programmatic/hook audio changes.
            let audio_emit_handle = app.handle().clone();
            audio.set_on_change(Box::new(move |st| {
                let _ = audio_emit_handle.emit("audio:changed", st);
            }));

            // Sync brightness changes (e.g. hardware brightness keys) and replace native OSD.
            let br_app = app.handle().clone();
            let br_backdrop = Arc::clone(&backdrop);
            let br_interaction = Arc::clone(&interaction);
            let br_audio = Arc::clone(&audio);
            let br_osd_active = Arc::clone(&side_hud_osd_active);
            brightness.set_on_external_change(Box::new(move |bst| {
                let _ = br_app.emit("brightness:changed", bst);
                if !br_interaction.is_fullscreen() {
                    static OSD_HIDE_GEN: AtomicU64 = AtomicU64::new(0);
                    let gen = OSD_HIDE_GEN.fetch_add(1, Ordering::AcqRel) + 1;
                    hide_native_hardware_osd_if_present();
                    std::thread::spawn(move || {
                        let mut elapsed_ms = 0u64;
                        for target_ms in [25u64, 70, 140] {
                            std::thread::sleep(Duration::from_millis(target_ms - elapsed_ms));
                            elapsed_ms = target_ms;
                            if OSD_HIDE_GEN.load(Ordering::Acquire) != gen {
                                return;
                            }
                            hide_native_hardware_osd_if_present();
                        }
                    });
                    br_osd_active.store(true, Ordering::Release);
                    br_interaction.trigger_hud_osd(Duration::from_millis(2000));
                    br_backdrop.set_region_active("side-hud", true);
                    if let Some(hud) = br_app.get_webview_window("side-hud") {
                        let sliders_open = br_interaction.snapshot().side_hud_open;
                        set_window_cloaked(&hud, false);
                        if !sliders_open {
                            let _ = hud.set_ignore_cursor_events(true);
                        }
                    }
                    if let Ok(st) = br_audio.get_state() {
                        let _ = br_app.emit("audio:changed", st);
                    }
                    let _ = br_app.emit("side-hud:visibility", true);
                }
            }));

            // Extend panic hook to also shut down timer and notifications cleanly.
            let prev_hook_full = std::panic::take_hook();
            let timer_panic = Arc::clone(&timer);
            let notif_panic = Arc::clone(&notifications);
            std::panic::set_hook(Box::new(move |info| {
                log_error("panic", &format!("{info}"));
                hide_all_registered_hwnds_immediate();
                timer_panic.shutdown();
                notif_panic.shutdown();
                prev_hook_full(info);
            }));
            let dock_emit_handle = app.handle().clone();
            let dock = DockController::new(
                app_data_dir,
                Some(Box::new(move |items| {
                    let _ = dock_emit_handle.emit("dock:changed", items);
                })),
            );

            let media_emit_handle = app.handle().clone();
            let media = MediaController::new(Some(Box::new(move |st| {
                let _ = media_emit_handle.emit("media:changed", st);
            })));

            let reactive_app = app.handle().clone();
            let reactive_settings = Arc::clone(&settings);
            spawn_audio_reactive_worker(
                Arc::clone(&music_reactive_enabled),
                audio.endpoint_dirty_flag(),
                move |sample| {
                    if is_app_shutting_down() {
                        return;
                    }
                    let cur = reactive_settings.get();
                    emit_audio_reactive_to_overlays(&reactive_app, &cur, sample);
                },
            );

            let metrics_emit_handle = app.handle().clone();
            let metrics = MetricsController::new(Some(Box::new(move |m| {
                let _ = metrics_emit_handle.emit("metrics:changed", m);
            })));

            let clip_emit_handle = app.handle().clone();
            let clipboard = ClipboardController::new(Some(Box::new(move |items| {
                let _ = clip_emit_handle.emit("clipboard:changed", items);
            })));

            let sys_emit_handle = app.handle().clone();
            let sys_status = SystemStatusController::new(Some(Box::new(move |st| {
                let _ = sys_emit_handle.emit("sys-status:changed", st);
            })));

            apply_power_saver_mode(
                cur_settings.power_saver_mode,
                &backdrop,
                &brightness,
                &metrics,
                &sys_status,
                &dock,
                &weather,
            );

            let dock_panel_open = Arc::new(Mutex::new((false, Instant::now())));
            let prev_fg_hwnd: Arc<Mutex<Option<isize>>> = Arc::new(Mutex::new(None));
            let wk_app = app.handle().clone();
            let wk_backdrop = Arc::clone(&backdrop);
            let wk_interaction = Arc::clone(&interaction);
            let wk_sys_status = Arc::clone(&sys_status);
            let wk_audio = Arc::clone(&audio);
            let wk_brightness = Arc::clone(&brightness);
            let wk_osd_active = Arc::clone(&side_hud_osd_active);
            let win_key_enabled = cur_settings.dock_enabled && cur_settings.dock_intercept_win_key;
            let win_key = WinKeyHook::start(
                win_key_enabled,
                Some(win_key_log_path),
                Some(taskbar.lock_path()),
                Box::new(move |ev: WinKeyEvent| match ev {
                    WinKeyEvent::ToggleLaunchpad => {
                        wk_backdrop.set_region_active("dock", true);
                        if let Some(dock) = wk_app.get_webview_window("dock") {
                            set_window_cloaked(&dock, false);
                        }
                        let _ = wk_app.emit("dock:toggle-panel", "launchpad");
                    }
                    WinKeyEvent::InputLangOsd(osd) => {
                        if let Some(active_profile) = osd.profiles.get(osd.active_index) {
                            wk_sys_status
                                .set_keyboard_layout_immediate(active_profile.code.clone());
                        }
                        wk_osd_active.store(true, Ordering::Release);
                        wk_interaction.set_side_hud_osd_active(true);
                        wk_backdrop.set_region_active("side-hud", true);
                        if let Some(hud) = wk_app.get_webview_window("side-hud") {
                            let sliders_open = wk_interaction.snapshot().side_hud_open;
                            set_window_cloaked(&hud, false);
                            if !sliders_open {
                                let _ = hud.set_ignore_cursor_events(true);
                            }
                            let _ = hud.emit("input-lang:osd", osd);
                        }
                    }
                    WinKeyEvent::PrepareScreenshot { request_id: _ } => {
                        trigger_prepare_screenshot_capture(&wk_app);
                    }
                    WinKeyEvent::VolumeKey(action) => {
                        let res = match action {
                            VolumeKeyAction::Up => wk_audio.step_volume(0.02),
                            VolumeKeyAction::Down => wk_audio.step_volume(-0.02),
                            VolumeKeyAction::Mute => wk_audio.toggle_mute(),
                        };
                        if let Ok(st) = res {
                            let _ = wk_app.emit("audio:changed", st);
                        }
                        if !wk_interaction.snapshot().fullscreen_active {
                            wk_osd_active.store(true, Ordering::Release);
                            wk_interaction.trigger_volume_osd(Duration::from_millis(2000));
                            wk_backdrop.set_region_active("side-hud", true);
                            if let Some(hud) = wk_app.get_webview_window("side-hud") {
                                let sliders_open = wk_interaction.snapshot().side_hud_open;
                                set_window_cloaked(&hud, false);
                                if !sliders_open {
                                    let _ = hud.set_ignore_cursor_events(true);
                                }
                            }
                            if let Ok(bst) = wk_brightness.get_state() {
                                let _ = wk_app.emit("brightness:changed", bst);
                            }
                            let _ = wk_app.emit("side-hud:visibility", true);
                        }
                    }
                }),
            );
            taskbar.set_external_guardian_active(
                win_key_enabled && win_key.is_subprocess_alive(),
            );
            taskbar.set_hidden(hide_taskbar);
            sync_appbars_for_settings(
                app.handle(),
                &top_appbar,
                &bottom_appbar,
                &cur_settings,
                false,
            );

            if let Some(dock_win) = app.get_webview_window("dock") {
                let dock_app_ev = app.handle().clone();
                let dock_inter_ev = Arc::clone(&interaction);
                let dock_open_ev = Arc::clone(&dock_panel_open);
                let dock_prev_ev = Arc::clone(&prev_fg_hwnd);
                let dock_wk_ev = Arc::clone(&win_key);
                dock_win.on_window_event(move |event| {
                    if let WindowEvent::Focused(false) = event {
                        let should_close = {
                            let mut guard = dock_open_ev.lock().unwrap_or_else(|e| e.into_inner());
                            if guard.0 && guard.1.elapsed() >= Duration::from_millis(240) {
                                *guard = (false, Instant::now());
                                true
                            } else {
                                false
                            }
                        };
                        dock_wk_ev.log_note(&format!("dock_focus_lost should_close={should_close}"));
                        if should_close {
                            *dock_prev_ev.lock().unwrap_or_else(|e| e.into_inner()) = None;
                            dock_inter_ev.set_dock_launcher_open(false);
                            dock_inter_ev.set_dock_panel_hit_rect(None);
                            if let Some(dw) = dock_app_ev.get_webview_window("dock") {
                                set_window_allow_focus(&dw, false);
                            }
                            let _ = dock_app_ev.emit("dock:close-panel", ());
                        }
                    }
                });
            }

            app.manage(AppState {
                backdrop: Arc::clone(&backdrop),
                interaction: Arc::clone(&interaction),
                audio: Arc::clone(&audio),
                brightness: Arc::clone(&brightness),
                connectivity: Arc::clone(&connectivity),
                media: Arc::clone(&media),
                metrics: Arc::clone(&metrics),
                clipboard: Arc::clone(&clipboard),
                settings: Arc::clone(&settings),
                widgets: Arc::clone(&widgets),
                dock: Arc::clone(&dock),
                taskbar: Arc::clone(&taskbar),
                sys_status: Arc::clone(&sys_status),
                weather: Arc::clone(&weather),
                timer: Arc::clone(&timer),
                notifications: Arc::clone(&notifications),
                ready_overlays: Arc::clone(&ready_overlays),
                dock_panel_open: Arc::clone(&dock_panel_open),
                prev_fg_hwnd: Arc::clone(&prev_fg_hwnd),
                win_key: Arc::clone(&win_key),
                top_appbar: Arc::clone(&top_appbar),
                bottom_appbar: Arc::clone(&bottom_appbar),
                dock_bottom_occupied: Arc::clone(&dock_bottom_occupied),
                side_hud_osd_active: Arc::clone(&side_hud_osd_active),
                music_reactive_enabled: Arc::clone(&music_reactive_enabled),
                spotlight_enabled: Arc::clone(&spotlight_enabled),
                lyrics_cache: Arc::clone(&lyrics_cache),
                lan_drop: Arc::clone(&lan_drop),
                privacy_state: Arc::clone(&privacy_state),
                downloads_state: Arc::clone(&downloads_state),
                pre_battery_optics: Arc::clone(&pre_battery_optics),
                last_auto_preset: Arc::clone(&last_auto_preset),
                dnd_before_pomodoro: Arc::clone(&dnd_before_pomodoro),
                updater: Arc::clone(&updater),
            });

            // Silent background update check 15s after startup (if enabled in settings).
            {
                let upd_app = app.handle().clone();
                let upd_mgr = Arc::clone(&updater);
                let upd_settings = Arc::clone(&settings);
                let _ = std::thread::Builder::new()
                    .name("lumina-update-check".to_string())
                    .spawn(move || {
                        for _ in 0..15 {
                            if is_app_shutting_down() {
                                return;
                            }
                            std::thread::sleep(Duration::from_secs(1));
                        }
                        if is_app_shutting_down() || !upd_settings.get().auto_check_updates {
                            return;
                        }
                        if let Ok(res) = upd_mgr.check_for_updates() {
                            if res.update_available {
                                let _ = upd_app.emit("updater:status", &res);
                            }
                        }
                    });
            }

            // Sync secondary dock windows & auto game mode on fullscreen transitions.
            {
                let fs_app = app.handle().clone();
                let fs_backdrop = Arc::clone(&backdrop);
                let fs_settings = Arc::clone(&settings);
                let fs_reactive = Arc::clone(&music_reactive_enabled);
                app.listen("overlay:fullscreen", move |ev| {
                    let is_fs = serde_json::from_str::<bool>(ev.payload()).unwrap_or(false);
                    let cur = fs_settings.get();
                    if cur.auto_game_mode_enabled {
                        if is_fs {
                            fs_reactive.store(false, Ordering::Release);
                            emit_audio_reactive_to_overlays(
                                &fs_app,
                                &cur,
                                AudioReactiveSample::ZERO,
                            );
                        } else {
                            fs_reactive.store(cur.music_reactive_glass, Ordering::Release);
                        }
                    }
                    if cur.dock_duplicate_secondary {
                        let show = cur.dock_enabled && !is_fs;
                        for (label, win) in fs_app.webview_windows() {
                            if label.starts_with("dock-sec-") {
                                if show {
                                    let _ = win.set_ignore_cursor_events(false);
                                    set_window_cloaked(&win, false);
                                } else {
                                    let _ = win.set_ignore_cursor_events(true);
                                    set_window_cloaked(&win, true);
                                }
                                fs_backdrop.set_region_active(&label, show);
                            }
                        }
                    }
                });
            }

            // Restore DND automatically if a linked Pomodoro/timer finishes naturally.
            {
                let tm_app = app.handle().clone();
                let tm_settings = Arc::clone(&settings);
                let tm_prev_dnd = Arc::clone(&dnd_before_pomodoro);
                app.listen("timer:changed", move |ev| {
                    if let Ok(dto) = serde_json::from_str::<TimerStateDto>(ev.payload()) {
                        if dto.finished && !dto.running {
                            sync_dnd_for_timer_transition(&tm_app, &tm_settings, &tm_prev_dnd, false);
                        }
                    }
                });
            }

            // Spawn global Alt+Space Spotlight hotkey listener.
            spawn_spotlight_hotkey_listener(
                app.handle().clone(),
                Arc::clone(&spotlight_enabled),
                Arc::clone(&backdrop),
            );

            // Spawn Privacy & Downloads watcher thread (1200ms poll, emits only on change).
            {
                let pd_app = app.handle().clone();
                let pd_audio = Arc::clone(&audio);
                let pd_privacy = Arc::clone(&privacy_state);
                let pd_downloads = Arc::clone(&downloads_state);
                let _ = std::thread::Builder::new()
                    .name("lumina-privacy-downloads".to_string())
                    .spawn(move || {
                        let mut tracker = DownloadsTracker::new();
                        let mut last_privacy: Option<PrivacyStateDto> = None;
                        let mut last_downloads: Option<DownloadsStateDto> = None;
                        loop {
                            if is_app_shutting_down() {
                                break;
                            }
                            let mic_muted = pd_audio.get_mic_state().muted;
                            let privacy = query_privacy_state(mic_muted);
                            if last_privacy.as_ref() != Some(&privacy) {
                                *pd_privacy.write().unwrap_or_else(|e| e.into_inner()) =
                                    privacy.clone();
                                let _ = pd_app.emit("privacy:changed", &privacy);
                                last_privacy = Some(privacy);
                            }

                            let downloads = tracker.poll();
                            if last_downloads.as_ref() != Some(&downloads) {
                                *pd_downloads.write().unwrap_or_else(|e| e.into_inner()) =
                                    downloads.clone();
                                let _ = pd_app.emit("downloads:changed", &downloads);
                                last_downloads = Some(downloads);
                            }

                            for _ in 0..4 {
                                if is_app_shutting_down() {
                                    return;
                                }
                                std::thread::sleep(Duration::from_millis(300));
                            }
                        }
                    });
            }

            // Spawn Auto-Profiles scheduler thread (theme schedule, game mode, battery optics).
            {
                let ap_app = app.handle().clone();
                let ap_settings = Arc::clone(&settings);
                let ap_interaction = Arc::clone(&interaction);
                let ap_sys_status = Arc::clone(&sys_status);
                let ap_reactive = Arc::clone(&music_reactive_enabled);
                let ap_last_preset = Arc::clone(&last_auto_preset);
                let ap_pre_battery = Arc::clone(&pre_battery_optics);
                let _ = std::thread::Builder::new()
                    .name("lumina-auto-profiles".to_string())
                    .spawn(move || {
                        std::thread::sleep(Duration::from_secs(2));
                        loop {
                            if is_app_shutting_down() {
                                break;
                            }
                            let cur = ap_settings.get();
                            let is_fs = ap_interaction.is_fullscreen();

                            // Auto Game Mode: pause audio-reactive glass during fullscreen.
                            if cur.auto_game_mode_enabled {
                                let desired_reactive = cur.music_reactive_glass && !is_fs;
                                let prev_reactive =
                                    ap_reactive.swap(desired_reactive, Ordering::AcqRel);
                                if prev_reactive && !desired_reactive {
                                    emit_audio_reactive_to_overlays(
                                        &ap_app,
                                        &cur,
                                        AudioReactiveSample::ZERO,
                                    );
                                }
                            } else {
                                ap_reactive.store(cur.music_reactive_glass, Ordering::Release);
                            }

                            // Auto Battery Optics: switch to minimal preset during energy saver.
                            if cur.auto_battery_optics_enabled {
                                let energy_saver = ap_sys_status.get_latest().energy_saver_on;
                                let action = {
                                    let mut saved_opt = ap_pre_battery
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner());
                                    if energy_saver && saved_opt.is_none() {
                                        *saved_opt = Some(
                                            cur.glass_optics.clone().unwrap_or_default(),
                                        );
                                        Some(optics_preset_by_id("minimal"))
                                    } else if !energy_saver {
                                        saved_opt.take()
                                    } else {
                                        None
                                    }
                                };
                                if let Some(next_optics) = action {
                                    let _ = ap_app.emit("glass:optics", &next_optics);
                                    let mut updated = ap_settings.get();
                                    updated.glass_optics = Some(next_optics);
                                    if let Ok(saved) = ap_settings.update(updated) {
                                        let _ = ap_app.emit("settings:changed", &saved);
                                    }
                                }
                            } else if let Some(restored) = ap_pre_battery
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .take()
                            {
                                let _ = ap_app.emit("glass:optics", &restored);
                                let mut updated = ap_settings.get();
                                updated.glass_optics = Some(restored);
                                if let Ok(saved) = ap_settings.update(updated) {
                                    let _ = ap_app.emit("settings:changed", &saved);
                                }
                            }

                            // Auto Theme Schedule (skip overriding while battery minimal optics active).
                            let battery_override_active = cur.auto_battery_optics_enabled
                                && ap_pre_battery
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .is_some();
                            if cur.auto_theme_schedule_enabled && !battery_override_active {
                                let hour = local_hour_now();
                                let target_preset = if is_daytime_hour(
                                    hour,
                                    cur.auto_theme_day_hour,
                                    cur.auto_theme_night_hour,
                                ) {
                                    cur.auto_theme_day_preset.clone()
                                } else {
                                    cur.auto_theme_night_preset.clone()
                                };
                                let should_apply = {
                                    let mut last = ap_last_preset
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner());
                                    if last.as_deref() != Some(target_preset.as_str()) {
                                        *last = Some(target_preset.clone());
                                        true
                                    } else {
                                        false
                                    }
                                };
                                if should_apply {
                                    let next_optics = optics_preset_by_id(&target_preset);
                                    let mut updated = ap_settings.get();
                                    updated.glass_optics = Some(next_optics.clone());
                                    if let Ok(saved) = ap_settings.update(updated) {
                                        let _ = ap_app.emit("glass:optics", &next_optics);
                                        let _ = ap_app.emit("settings:changed", &saved);
                                    }
                                }
                            }

                            for _ in 0..30 {
                                if is_app_shutting_down() {
                                    return;
                                }
                                std::thread::sleep(Duration::from_secs(1));
                            }
                        }
                    });
            }

            // Create secondary dock windows if configured.
            if cur_settings.dock_enabled && cur_settings.dock_duplicate_secondary {
                sync_secondary_dock_windows(app.handle(), &backdrop, &cur_settings, true);
            }

            spawn_edge_watcher(
                app.handle().clone(),
                Arc::clone(&interaction),
                Arc::clone(&backdrop),
                Arc::clone(&audio),
                Arc::clone(&brightness),
                Arc::clone(&taskbar),
                Arc::clone(&win_key),
                Arc::clone(&settings),
                Arc::clone(&widgets),
                Arc::clone(&metrics),
                Arc::clone(&sys_status),
                Arc::clone(&dock),
                Arc::clone(&weather),
                Arc::clone(&top_appbar),
                Arc::clone(&bottom_appbar),
                Arc::clone(&dock_bottom_occupied),
                Arc::clone(&side_hud_osd_active),
                Arc::clone(&ready_overlays),
            );

            widgets.restore_all(app.handle(), &backdrop);

            // One-shot 6000ms fallback watchdog to uncloak notch/dock if frontend readiness didn't arrive.
            let watchdog_app = app.handle().clone();
            let watchdog_settings = Arc::clone(&settings);
            let watchdog_interaction = Arc::clone(&interaction);
            let watchdog_ready = Arc::clone(&ready_overlays);
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(6000));
                if is_app_shutting_down() {
                    return;
                }
                let cur = watchdog_settings.get();
                let snap = watchdog_interaction.snapshot();
                if snap.fullscreen_active {
                    return;
                }
                let mut ready = watchdog_ready
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if cur.notch_enabled && !ready.contains("notch") {
                    ready.insert("notch".to_string());
                    if let Some(win) = watchdog_app.get_webview_window("notch") {
                        set_window_cloaked(&win, false);
                    }
                }
                if cur.dock_enabled && !ready.contains("dock") {
                    ready.insert("dock".to_string());
                    if let Some(win) = watchdog_app.get_webview_window("dock") {
                        set_window_cloaked(&win, false);
                    }
                }
            });

            let boot_app = app.handle().clone();
            let boot_settings = Arc::clone(&settings);
            let boot_interaction = Arc::clone(&interaction);
            let boot_top_appbar = Arc::clone(&top_appbar);
            let boot_bottom_appbar = Arc::clone(&bottom_appbar);
            let boot_bottom_occupied = Arc::clone(&dock_bottom_occupied);
            let boot_dock = Arc::clone(&dock);
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(350));
                if is_app_shutting_down() {
                    return;
                }
                let cur = boot_settings.get();
                let mon = get_primary_monitor_rect();
                let work = get_primary_work_area();
                let scale = boot_app
                    .get_webview_window("notch")
                    .or_else(|| boot_app.get_webview_window("dock"))
                    .and_then(|w| w.scale_factor().ok())
                    .unwrap_or(1.0);
                let expected_top = compute_notch_reserve_px(scale);
                let expected_bottom = compute_dock_reserve_px(
                    scale,
                    cur.dock_icon_size,
                    effective_dock_bottom_margin(&cur),
                );
                if cur.notch_enabled
                    && cur.notch_display_mode == "fixed"
                    && work.y < mon.y + expected_top - 2
                {
                    boot_top_appbar.force_reapply(mon, expected_top);
                }
                if cur.dock_enabled
                    && cur.dock_display_mode == "fixed"
                    && cur.dock_hide_taskbar
                    && (work.y + work.h) > mon.y + mon.h - expected_bottom + 2
                {
                    boot_bottom_appbar.force_reapply_with_anchor(mon, expected_bottom, true);
                }
                let dock_half_w = ((boot_interaction.snapshot().dock_hit_rect.2 as f64 / 2.0)
                    .max(240.0 * scale))
                .round() as i32;
                let (top_occ, bottom_occ) =
                    check_edges_occupied_on_primary(mon, expected_top, expected_bottom, dock_half_w);
                boot_interaction.set_notch_top_occupied(top_occ);
                boot_interaction.set_dock_bottom_occupied(bottom_occ);
                boot_bottom_occupied.store(bottom_occ, Ordering::Release);
                let _ = boot_app.emit("settings:changed", &cur);
                let _ = boot_app.emit("notch:top-occupied", top_occ);
                let _ = boot_app.emit("dock:bottom-occupied", bottom_occ);
                let _ = boot_app.emit("dock:changed", boot_dock.get_items());

                std::thread::sleep(Duration::from_millis(850));
                if !is_app_shutting_down() {
                    let _ = boot_app.emit("dock:changed", boot_dock.get_items());
                }
            });

            let toggle_notch =
                MenuItemBuilder::with_id("toggle-notch", "Mostrar / Ocultar Notch").build(app)?;
            let toggle_dock =
                MenuItemBuilder::with_id("toggle-dock", "Mostrar / Ocultar Dock").build(app)?;
            let toggle_hud =
                MenuItemBuilder::with_id("toggle-hud", "Mostrar Sliders Laterales").build(app)?;
            let toggle_widgets =
                MenuItemBuilder::with_id("toggle-widgets", "Mostrar / Ocultar Widgets").build(app)?;
            let restore_taskbar =
                MenuItemBuilder::with_id("restore-taskbar", "Restaurar Barra de Tareas").build(app)?;
            let open_settings =
                MenuItemBuilder::with_id("open-settings", "Abrir Ajustes").build(app)?;
            let reload_dxgi =
                MenuItemBuilder::with_id("reload-dxgi", "Recargar Captura y Monitores").build(app)?;
            let quit = MenuItemBuilder::with_id("quit", "Salir").build(app)?;

            let sep_1 = PredefinedMenuItem::separator(app)?;
            let sep_2 = PredefinedMenuItem::separator(app)?;
            let sep_3 = PredefinedMenuItem::separator(app)?;

            let menu = MenuBuilder::new(app)
                .items(&[
                    &toggle_notch,
                    &toggle_dock,
                    &toggle_hud,
                    &toggle_widgets,
                    &sep_1,
                    &restore_taskbar,
                    &reload_dxgi,
                    &sep_2,
                    &open_settings,
                    &sep_3,
                    &quit,
                ])
                .build()?;

            let backdrop_menu = Arc::clone(&backdrop);
            let interaction_menu = Arc::clone(&interaction);
            let audio_menu = Arc::clone(&audio);
            let brightness_menu = Arc::clone(&brightness);
            let widgets_menu = Arc::clone(&widgets);
            let settings_menu = Arc::clone(&settings);
            let taskbar_menu = Arc::clone(&taskbar);
            let win_key_menu = Arc::clone(&win_key);
            let top_appbar_menu = Arc::clone(&top_appbar);
            let bottom_appbar_menu = Arc::clone(&bottom_appbar);
            let weather_menu = Arc::clone(&weather);
            let timer_menu = Arc::clone(&timer);
            let notifications_menu = Arc::clone(&notifications);
            let connectivity_menu = Arc::clone(&connectivity);
            let osd_active_menu = Arc::clone(&side_hud_osd_active);
            let ready_overlays_menu = Arc::clone(&ready_overlays);

            let mut tray_builder = TrayIconBuilder::with_id("lumina-tray")
                .tooltip("Lumina Glass")
                .menu(&menu)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::DoubleClick {
                        button: MouseButton::Left,
                        ..
                    } = event
                    {
                        let app_clone = tray.app_handle().clone();
                        tauri::async_runtime::spawn_blocking(move || {
                            let _ = open_settings_window_impl(&app_clone, None, None);
                        });
                    } else if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        // Single left click left to default OS tray behavior / double-click opens Settings.
                    }
                });
            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }

            let _tray = tray_builder
                .on_menu_event(move |app_handle, event| match event.id().as_ref() {
                    "toggle-notch" => {
                        let visible = interaction_menu.toggle_notch_visible();
                        backdrop_menu.set_region_active("notch", visible);
                        if let Some(notch) = app_handle.get_webview_window("notch") {
                            if visible {
                                set_window_cloaked(&notch, false);
                            } else {
                                let _ = notch.set_ignore_cursor_events(true);
                                set_window_cloaked(&notch, true);
                            }
                        }
                        let mut cur = settings_menu.get();
                        cur.notch_enabled = visible;
                        if let Ok(saved) = settings_menu.update(cur) {
                            let snap = interaction_menu.snapshot();
                            sync_appbars_for_settings(
                                app_handle,
                                &top_appbar_menu,
                                &bottom_appbar_menu,
                                &saved,
                                snap.fullscreen_active,
                            );
                            let _ = app_handle.emit("settings:changed", &saved);
                        }
                    }
                    "toggle-dock" => {
                        let mut cur = settings_menu.get();
                        cur.dock_enabled = !cur.dock_enabled;
                        if !cur.dock_enabled {
                            cur.dock_hide_taskbar = false;
                            taskbar_menu.restore_now();
                        }
                        if let Ok(saved) = settings_menu.update(cur) {
                            interaction_menu.apply_settings(&saved);
                            let wk_en = saved.dock_enabled && saved.dock_intercept_win_key;
                            win_key_menu.set_enabled(wk_en);
                            taskbar_menu.set_external_guardian_active(
                                wk_en && win_key_menu.is_subprocess_alive(),
                            );
                            let snap = interaction_menu.snapshot();
                            sync_appbars_for_settings(
                                app_handle,
                                &top_appbar_menu,
                                &bottom_appbar_menu,
                                &saved,
                                snap.fullscreen_active,
                            );
                            let vis = saved.dock_enabled && !snap.fullscreen_active;
                            let _ = position_dock_window(
                                app_handle,
                                &backdrop_menu,
                                saved.dock_enabled && saved.dock_hide_taskbar,
                                vis,
                                !backdrop_menu.is_capture_paused(),
                                &saved.dock_visual_style,
                                false,
                            );
                            let _ = app_handle.emit("dock:reposition", ());
                            let _ = app_handle.emit("settings:changed", &saved);
                        }
                    }
                    "toggle-hud" => {
                        let pinned = interaction_menu.toggle_side_hud_pinned();
                        let osd_active = osd_active_menu.load(Ordering::Acquire);
                        backdrop_menu.set_region_active("side-hud", pinned || osd_active);
                        if let Some(hud) = app_handle.get_webview_window("side-hud") {
                            if pinned {
                                set_window_cloaked(&hud, false);
                                let _ = hud.set_ignore_cursor_events(false);
                            } else {
                                let _ = hud.set_ignore_cursor_events(true);
                                if !osd_active {
                                    set_window_cloaked(&hud, true);
                                }
                            }
                        }
                        if pinned {
                            if let Ok(st) = audio_menu.get_state() {
                                let _ = app_handle.emit("audio:changed", st);
                            }
                            if let Ok(bst) = brightness_menu.get_state() {
                                let _ = app_handle.emit("brightness:changed", bst);
                            }
                        }
                        let _ = app_handle.emit("side-hud:visibility", pinned);
                    }
                    "toggle-widgets" => {
                        let _ = widgets_menu.toggle_all_visible(app_handle, &backdrop_menu);
                    }
                    "restore-taskbar" => {
                        taskbar_menu.force_restore_now();
                        let mut cur = settings_menu.get();
                        if cur.dock_hide_taskbar {
                            cur.dock_hide_taskbar = false;
                            if let Ok(saved) = settings_menu.update(cur) {
                                interaction_menu.apply_settings(&saved);
                                let snap = interaction_menu.snapshot();
                                sync_appbars_for_settings(
                                    app_handle,
                                    &top_appbar_menu,
                                    &bottom_appbar_menu,
                                    &saved,
                                    snap.fullscreen_active,
                                );
                                let vis = saved.dock_enabled && !snap.fullscreen_active;
                                let _ = position_dock_window(
                                    app_handle,
                                    &backdrop_menu,
                                    false,
                                    vis,
                                    !backdrop_menu.is_capture_paused(),
                                    &saved.dock_visual_style,
                                    false,
                                );
                                let _ = app_handle.emit("dock:reposition", ());
                                let _ = app_handle.emit("settings:changed", &saved);
                            }
                        }
                    }
                    "open-settings" => {
                        let app_clone = app_handle.clone();
                        tauri::async_runtime::spawn_blocking(move || {
                            let _ = open_settings_window_impl(
                                &app_clone,
                                None,
                                Some("dock".to_string()),
                            );
                        });
                    }
                    "reload-dxgi" => {
                        let cur = settings_menu.get();
                        let snap = interaction_menu.snapshot();
                        sync_appbars_for_settings(
                            app_handle,
                            &top_appbar_menu,
                            &bottom_appbar_menu,
                            &cur,
                            snap.fullscreen_active,
                        );
                        let dock_ready = ready_overlays_menu
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .contains("dock");
                        reposition_all_overlays(
                            app_handle,
                            &backdrop_menu,
                            &interaction_menu,
                            &cur,
                            &brightness_menu,
                            true,
                            dock_ready,
                        );
                        widgets_menu.clamp_all_to_virtual_screen(app_handle, &backdrop_menu);
                    }
                    "quit" => {
                        cloak_and_hide_all_windows(app_handle);
                        if let Some(st) = app_handle.try_state::<AppState>() {
                            st.lan_drop.stop();
                        }
                        top_appbar_menu.shutdown();
                        bottom_appbar_menu.shutdown();
                        timer_menu.shutdown();
                        notifications_menu.shutdown();
                        weather_menu.shutdown();
                        connectivity_menu.shutdown();
                        win_key_menu.shutdown();
                        taskbar_menu.restore_now();
                        app_handle.exit(0);
                    }
                    _ => {}
                })
                .build(app)?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_backdrop_frame,
            set_backdrop_roi,
            clear_installed_apps_cache,
            get_app_memory_stats,
            trim_app_memory,
            get_user_profile,
            get_notch_top_occupied,
            set_notch_hit_rect,
            set_side_hud_dragging,
            hide_side_hud,
            get_audio_state,
            set_audio_volume,
            set_audio_mute,
            get_app_audio_sessions,
            set_app_audio_volume,
            set_app_audio_mute,
            get_system_status,
            trigger_power_action,
            open_system_uri,
            get_brightness_state,
            set_brightness,
            get_glass_diagnostics,
            get_media_state,
            media_play_pause,
            media_next,
            media_prev,
            media_seek,
            get_system_metrics,
            get_clipboard_history,
            clipboard_restore,
            clipboard_toggle_pin,
            clipboard_remove,
            clipboard_clear,
            inspect_shelf_paths,
            start_file_drag,
            copy_files_to_clipboard,
            reveal_in_explorer,
            open_file_default,
            get_app_settings,
            update_app_settings,
            get_desktop_widgets,
            pin_desktop_widget,
            update_desktop_widget,
            remove_desktop_widget,
            toggle_all_widgets,
            get_dock_items,
            dock_activate_item,
            dock_launch_new,
            dock_close_item,
            get_background_tray_apps,
            activate_background_app,
            close_background_app,
            dock_pin_item,
            dock_unpin_item,
            dock_reorder_pins,
            get_installed_apps,
            set_dock_hit_rect,
            set_dock_panel_active,
            set_dock_panel_hit_rect,
            restore_windows_taskbar,
            quit_app,
            open_settings_window,
            reload_dxgi_and_displays,
            toggle_side_hud_preview,
            prepare_screenshot_capture,
            get_weather_state,
            refresh_weather,
            set_weather_city,
            mark_overlay_ready,
            set_backdrop_active,
            set_energy_saver,
            get_timer_state,
            timer_start_quick,
            timer_select_pomodoro,
            timer_adjust_seconds,
            timer_toggle,
            timer_reset,
            timer_dismiss_finished,
            get_wifi_menu_state,
            set_wifi_radio,
            connect_wifi_network,
            disconnect_wifi_network,
            get_bluetooth_menu_state,
            set_bluetooth_radio,
            toggle_bluetooth_device,
            get_notifications_state,
            dismiss_notification,
            clear_all_notifications,
            open_notification_app,
            set_side_hud_osd_active,
            get_dock_bottom_occupied,
            get_mic_state,
            set_mic_mute,
            toggle_mic_mute,
            list_audio_devices,
            set_default_audio_device,
            get_privacy_state,
            get_downloads_state,
            get_synced_lyrics,
            get_app_window_previews,
            focus_window_hwnd,
            close_window_hwnd,
            list_stack_files,
            list_monitors,
            toggle_spotlight,
            hide_spotlight,
            spotlight_search_files,
            convert_shelf_image,
            resize_shelf_image,
            compress_shelf_zip,
            copy_text_to_clipboard,
            start_lan_drop_file,
            start_lan_drop_text,
            stop_lan_drop,
            get_lan_drop_status,
            set_dnd_enabled,
            export_profile_json,
            import_profile_json,
            get_app_version,
            get_cached_update_status,
            check_for_updates,
            download_and_install_update,
            open_release_page,
            log_frontend_error,
            open_logs_folder,
            export_diagnostic_report,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { .. } => {
            cloak_and_hide_all_windows(app_handle);
        }
        RunEvent::Exit => {
            cloak_and_hide_all_windows(app_handle);
            if let Some(st) = app_handle.try_state::<AppState>() {
                st.lan_drop.stop();
                st.top_appbar.shutdown();
                st.bottom_appbar.shutdown();
                st.timer.shutdown();
                st.notifications.shutdown();
                st.weather.shutdown();
                st.connectivity.shutdown();
                st.win_key.shutdown();
                st.taskbar.restore_now();
            }
        }
        _ => {}
    });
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
    fn daytime_hour_handles_normal_and_wraparound_ranges() {
        assert!(!is_daytime_hour(6, 7, 19));
        assert!(is_daytime_hour(7, 7, 19));
        assert!(is_daytime_hour(12, 7, 19));
        assert!(is_daytime_hour(18, 7, 19));
        assert!(!is_daytime_hour(19, 7, 19));
        assert!(!is_daytime_hour(23, 7, 19));

        // Wrap-around (e.g. night-shift user: day 20 -> 6)
        assert!(is_daytime_hour(20, 20, 6));
        assert!(is_daytime_hour(23, 20, 6));
        assert!(is_daytime_hour(0, 20, 6));
        assert!(is_daytime_hour(5, 20, 6));
        assert!(!is_daytime_hour(6, 20, 6));
        assert!(!is_daytime_hour(14, 20, 6));

        // Equal hours -> always false
        assert!(!is_daytime_hour(12, 12, 12));
    }
}
