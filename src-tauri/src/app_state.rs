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

pub(crate) fn parse_profile_bundle_json(json: &str) -> Result<ProfileBundleDto, String> {
    let mut bundle: ProfileBundleDto =
        serde_json::from_str(json).map_err(|e| format!("Invalid profile JSON: {e}"))?;
    if bundle.schema_version == 0 {
        return Err("Unsupported profile schema version".to_string());
    }
    bundle.settings = crate::system::settings::sanitize_settings(bundle.settings);
    Ok(bundle)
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
    notifications: &NotificationsController,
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
            if let Err(err) = notifications.set_dnd(next_dnd) {
                crate::system::logger::log_warn(
                    "dnd",
                    &format!("Pomodoro DND sync failed: {err}"),
                );
            }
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
    for label in ["notch", "side-hud", "dock", "settings", "spotlight", "onboarding", "screen-fx"] {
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

    #[test]
    fn profile_import_v20_legacy_fixture_migrates_cleanly() {
        let legacy_json = r##"{
            "schemaVersion": 1,
            "settings": {
                "captureMode": "dxgi",
                "dockSchemaVersion": 2,
                "powerSaverMode": true,
                "accentColor": "#f43f5e",
                "glassOptics": {
                    "blur": 1.8,
                    "refraction": 1.2,
                    "chromatic": 0.9,
                    "tintAlpha": 0.52,
                    "rimStrength": 1.1,
                    "smoothK": 14.0,
                    "saturation": 1.25,
                    "shadowStrength": 0.95,
                    "tintHex": "#141824"
                }
            },
            "pinnedApps": [
                {
                    "id": "app-explorer",
                    "name": "Explorer",
                    "exePath": "C:\\Windows\\explorer.exe"
                }
            ],
            "widgets": [
                {
                    "id": "widget-clock-1",
                    "kind": "clock",
                    "x": 120,
                    "y": 80,
                    "scale": "md",
                    "locked": false,
                    "style": "glass",
                    "noteText": "",
                    "visible": true
                }
            ]
        }"##;

        let bundle = parse_profile_bundle_json(legacy_json).expect("v2.0 fixture should parse");
        assert_eq!(bundle.schema_version, 1);
        assert_eq!(bundle.settings.accent_color, "#f43f5e");
        let optics = bundle
            .settings
            .glass_optics
            .as_ref()
            .expect("glassOptics preserved");
        assert!((optics.blur - 1.8).abs() < 1e-6);
        assert_eq!(optics.tint_hex, "#141824");
        assert_eq!(bundle.pinned_apps.len(), 1);
        assert_eq!(bundle.pinned_apps[0].id, "app-explorer");
        assert_eq!(bundle.widgets.len(), 1);
        assert_eq!(bundle.widgets[0].kind, "clock");

        assert_eq!(bundle.settings.dock_schema_version, 3);
        assert_eq!(bundle.settings.performance_mode, "eco");
        assert!(bundle.settings.power_saver_mode);
        assert!(bundle.settings.onboarding_completed);
        assert_eq!(bundle.settings.language, "auto");
        assert!(bundle.settings.notch_live_activities_enabled);
        assert!(bundle.settings.notch_show_agent_activity);
        assert_eq!(bundle.settings.notch_notification_style, "inline");
        assert_eq!(bundle.settings.notif_sound_preset, "liquid-drop");
        assert!((bundle.settings.notif_sound_volume - 0.65).abs() < 1e-6);
        assert!(bundle.settings.notif_sound_live_activities);
        assert_eq!(bundle.settings.notif_screen_effect, "edge-glow");
        assert_eq!(bundle.settings.notif_screen_effect_intensity, "medium");
        assert_eq!(bundle.settings.notif_screen_effect_color, "app");
        assert_eq!(bundle.settings.notif_animation_style, "droplet");
        assert_eq!(bundle.settings.notch_liquid_ui_style, "liquid");
        assert!(bundle.settings.dock_stacks.is_empty());
    }

    #[test]
    fn profile_import_v21_and_v22_fixtures_preserve_fields_and_fill_new_defaults() {
        let v21_json = r#"{
            "schemaVersion": 1,
            "settings": {
                "language": "en",
                "powerSaverMode": false,
                "dockStacks": [
                    { "id": "s-empty", "name": "Empty", "path": "   ", "viewMode": "grid" },
                    { "id": "s-bad-view", "name": "Downloads", "path": "C:\\Downloads", "viewMode": "carousel" },
                    { "id": "s-list", "name": "Docs", "path": "C:\\Docs", "viewMode": "list" }
                ]
            }
        }"#;
        let v21 = parse_profile_bundle_json(v21_json).expect("v2.1 fixture should parse");
        assert_eq!(v21.settings.performance_mode, "full");
        assert!(!v21.settings.power_saver_mode);
        assert!(v21.settings.onboarding_completed);
        assert_eq!(v21.settings.language, "en");
        assert_eq!(v21.settings.dock_stacks.len(), 2);
        assert_eq!(v21.settings.dock_stacks[0].id, "s-bad-view");
        assert_eq!(v21.settings.dock_stacks[0].view_mode, "grid");
        assert_eq!(v21.settings.dock_stacks[1].id, "s-list");
        assert_eq!(v21.settings.dock_stacks[1].view_mode, "list");

        let v22_json = r#"{
            "schemaVersion": 1,
            "settings": {
                "onboardingCompleted": true,
                "notchLiveActivitiesEnabled": false
            }
        }"#;
        let v22 = parse_profile_bundle_json(v22_json).expect("v2.2 fixture should parse");
        assert!(v22.settings.onboarding_completed);
        assert!(!v22.settings.notch_live_activities_enabled);
        assert_eq!(v22.settings.performance_mode, "full");
        assert_eq!(v22.settings.notch_notification_style, "inline");
        assert!(v22.settings.notch_show_agent_activity);
    }

    #[test]
    fn profile_import_v23_solid_and_current_roundtrip() {
        let v264_json = r##"{
            "schemaVersion": 1,
            "settings": {
                "performanceMode": "eco",
                "notchNotificationStyle": "toast",
                "notchShowAgentActivity": true,
                "accentColor": "#0ea5e9"
            }
        }"##;
        let v264 = parse_profile_bundle_json(v264_json).expect("v2.6.4 fixture should parse");
        assert_eq!(v264.settings.performance_mode, "eco");
        assert_eq!(v264.settings.notch_notification_style, "toast");
        assert_eq!(v264.settings.notif_sound_preset, "liquid-drop");
        assert!((v264.settings.notif_sound_volume - 0.65).abs() < 1e-6);
        assert!(v264.settings.notif_sound_live_activities);
        assert_eq!(v264.settings.notif_screen_effect, "edge-glow");
        assert_eq!(v264.settings.notif_screen_effect_intensity, "medium");
        assert_eq!(v264.settings.notif_screen_effect_color, "app");
        assert_eq!(v264.settings.notif_animation_style, "droplet");
        assert_eq!(v264.settings.notch_liquid_ui_style, "liquid");

        let v23_json = r#"{
            "schemaVersion": 1,
            "settings": {
                "performanceMode": "solid",
                "powerSaverMode": false
            }
        }"#;
        let v23 = parse_profile_bundle_json(v23_json).expect("v2.3 fixture should parse");
        assert_eq!(v23.settings.performance_mode, "solid");
        assert!(v23.settings.power_saver_mode);

        let current = ProfileBundleDto {
            schema_version: 1,
            settings: AppSettings {
                language: "es".to_string(),
                performance_mode: "eco".to_string(),
                power_saver_mode: true,
                onboarding_completed: true,
                notch_notification_style: "toast".to_string(),
                notch_show_agent_activity: false,
                notif_sound_preset: "glass-tap".to_string(),
                notif_sound_volume: 0.4,
                notif_sound_live_activities: false,
                notif_screen_effect: "corner-halo".to_string(),
                notif_screen_effect_intensity: "vivid".to_string(),
                notif_screen_effect_color: "accent".to_string(),
                notif_animation_style: "classic".to_string(),
                notch_liquid_ui_style: "subtle".to_string(),
                ..Default::default()
            },
            pinned_apps: vec![PinnedApp {
                id: "pin-1".to_string(),
                name: "Notepad".to_string(),
                exe_path: r"C:\Windows\System32\notepad.exe".to_string(),
            }],
            widgets: vec![DesktopWidgetConfig {
                id: "w-1".to_string(),
                kind: "notes".to_string(),
                x: 50,
                y: 60,
                scale: "sm".to_string(),
                locked: true,
                style: "solid".to_string(),
                note_text: "hello".to_string(),
                visible: true,
            }],
        };
        let serialized = serde_json::to_string_pretty(&current).expect("serialize current bundle");
        let parsed = parse_profile_bundle_json(&serialized).expect("roundtrip bundle");
        assert_eq!(parsed.schema_version, 1);
        assert_eq!(parsed.settings.language, "es");
        assert_eq!(parsed.settings.performance_mode, "eco");
        assert!(parsed.settings.power_saver_mode);
        assert!(parsed.settings.onboarding_completed);
        assert_eq!(parsed.settings.notch_notification_style, "toast");
        assert!(!parsed.settings.notch_show_agent_activity);
        assert_eq!(parsed.settings.notif_sound_preset, "glass-tap");
        assert!((parsed.settings.notif_sound_volume - 0.4).abs() < 1e-6);
        assert!(!parsed.settings.notif_sound_live_activities);
        assert_eq!(parsed.settings.notif_screen_effect, "corner-halo");
        assert_eq!(parsed.settings.notif_screen_effect_intensity, "vivid");
        assert_eq!(parsed.settings.notif_screen_effect_color, "accent");
        assert_eq!(parsed.settings.notif_animation_style, "classic");
        assert_eq!(parsed.settings.notch_liquid_ui_style, "subtle");
        assert_eq!(parsed.pinned_apps, current.pinned_apps);
        assert_eq!(parsed.widgets.len(), 1);
        assert_eq!(parsed.widgets[0].note_text, "hello");
    }

    #[test]
    fn profile_import_rejects_invalid_json_and_zero_schema_version() {
        let err_zero = parse_profile_bundle_json(r#"{ "schemaVersion": 0, "settings": {} }"#)
            .expect_err("schemaVersion 0 should be rejected");
        assert!(err_zero.contains("Unsupported profile schema version"));

        let err_bad = parse_profile_bundle_json("{not valid json")
            .expect_err("malformed json should be rejected");
        assert!(err_bad.contains("Invalid profile JSON"));

        let minimal = parse_profile_bundle_json(r#"{ "schemaVersion": 1, "settings": {} }"#)
            .expect("minimal bundle without optional arrays should parse");
        assert!(minimal.pinned_apps.is_empty());
        assert!(minimal.widgets.is_empty());
    }
}
