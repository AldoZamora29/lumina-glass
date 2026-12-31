use crate::dock::taskbar::TaskbarGuard;
use crate::dock::win_key::{InputLangOsdEvent, WinKeyHook};
use crate::dock::{DockController, PinnedApp};
use crate::glass::BackdropStore;
use crate::system::ai_agents::AiAgentsController;
use crate::system::audio::{AudioController, AudioReactiveSample};
use crate::system::brightness::BrightnessController;
use crate::system::clipboard::ClipboardController;
use crate::system::connectivity::ConnectivityController;
use crate::system::downloads::DownloadsStateDto;
use crate::system::lan_drop::LanDropServer;
use crate::system::logger::log_info;
use crate::system::lyrics::LyricsCache;
use crate::system::lyrics_translate::LyricsTranslateCache;
use crate::system::media_smtc::MediaController;
use crate::system::metrics::MetricsController;
use crate::system::notifications::NotificationsController;
use crate::system::privacy::PrivacyStateDto;
use crate::system::settings::{AppSettings, GlassOpticsDto, SettingsStore};
use crate::system::sys_status::SystemStatusController;
use crate::system::timer::TimerController;
use crate::system::updater::UpdateManager;
use crate::system::usb_devices::UsbDevicesController;
use crate::system::virtual_desktops::VirtualDesktopController;
use crate::system::weather::WeatherController;
use crate::window_mgr::appbar::{
    compute_dock_reserve_px, compute_notch_reserve_px, EdgeAppBarGuard,
};
use crate::window_mgr::edge_watcher::InteractionState;
use crate::window_mgr::ephemeral::EphemeralWindowReaper;
use crate::window_mgr::overlay::{
    cloak_and_hide_all_windows, get_primary_monitor_rect, set_window_capture_excluded,
};
use crate::window_mgr::widgets::{DesktopWidgetConfig, WidgetManager};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};
use windows::Win32::Foundation::CloseHandle;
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
    let total_ram_mb =
        (((rust_bytes.saturating_add(webview_bytes)) as f64 / MIB) * 10.0).round() / 10.0;

    AppMemoryStats {
        rust_ram_mb,
        webview_ram_mb,
        total_ram_mb,
        process_count,
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_power_saver_mode(
    enabled: bool,
    backdrop: &BackdropStore,
    brightness: &BrightnessController,
    metrics: &MetricsController,
    sys_status: &SystemStatusController,
    dock: &DockController,
    weather: &WeatherController,
    ai_agents: &AiAgentsController,
) {
    backdrop.set_power_saver(enabled);
    brightness.set_power_saver(enabled);
    metrics.set_power_saver(enabled);
    sys_status.set_power_saver(enabled);
    dock.set_power_saver(enabled);
    weather.set_power_saver(enabled);
    ai_agents.set_power_saver(enabled);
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
    pub lyrics_translate_cache: Arc<LyricsTranslateCache>,
    pub lan_drop: Arc<LanDropServer>,
    pub privacy_state: Arc<RwLock<PrivacyStateDto>>,
    pub downloads_state: Arc<RwLock<DownloadsStateDto>>,
    #[allow(dead_code)] // Held in AppState to preserve the Arc alongside the auto-profiles thread.
    pub pre_battery_optics: Arc<Mutex<Option<GlassOpticsDto>>>,
    pub last_auto_preset: Arc<Mutex<Option<String>>>,
    pub dnd_before_pomodoro: Arc<Mutex<Option<bool>>>,
    pub updater: Arc<UpdateManager>,
    pub usb_devices: Arc<UsbDevicesController>,
    pub virtual_desktops: Arc<VirtualDesktopController>,
    pub ai_agents: Arc<AiAgentsController>,
    pub ephemeral_reaper: Arc<EphemeralWindowReaper>,
    pub pending_lang_osd: Arc<Mutex<Option<InputLangOsdEvent>>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProfileBundleDto {
    pub schema_version: u32,
    pub settings: AppSettings,
    #[serde(default)]
    pub pinned_apps: Vec<PinnedApp>,
    #[serde(default)]
    pub widgets: Vec<DesktopWidgetConfig>,
}

pub(crate) fn local_hour_now() -> u32 {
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

pub(crate) fn emit_audio_reactive_to_overlays(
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

pub(crate) fn sync_dnd_for_timer_transition(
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

pub(crate) fn effective_dock_bottom_margin(settings: &AppSettings) -> i32 {
    if settings.dock_visual_style == "floating" {
        settings.dock_bottom_margin
    } else {
        0
    }
}

pub(crate) fn sync_appbars_for_settings(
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

pub(crate) fn perform_graceful_shutdown(app: &tauri::AppHandle, state: &AppState) {
    log_info("lifecycle", "Graceful shutdown executed");
    cloak_and_hide_all_windows(app);
    state.lan_drop.stop();
    state.top_appbar.shutdown();
    state.bottom_appbar.shutdown();
    state.timer.shutdown();
    state.notifications.shutdown();
    state.weather.shutdown();
    state.connectivity.shutdown();
    state.usb_devices.shutdown();
    state.virtual_desktops.shutdown();
    state.ai_agents.shutdown();
    state.ephemeral_reaper.shutdown();
    state.win_key.shutdown();
    state.taskbar.force_restore_now();
}

pub(crate) fn apply_capture_excluded_to_all_windows(
    app: &tauri::AppHandle,
    widgets: &WidgetManager,
    excluded: bool,
) {
    for label in ["notch", "side-hud", "dock", "settings", "spotlight", "onboarding"] {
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
    for label in ["notch", "dock", "settings", "spotlight", "onboarding"] {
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

#[cfg(test)]
mod tests {
    use super::*;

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
