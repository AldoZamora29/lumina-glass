pub mod dock;
pub mod glass;
pub mod system;
pub mod window_mgr;

pub(crate) mod app_state;
pub(crate) mod commands;

pub use app_state::{collect_app_memory_stats, trim_process_working_set};

use app_state::{
    apply_capture_excluded_to_all_windows, apply_power_saver_mode, effective_dock_bottom_margin,
    emit_audio_reactive_to_overlays, is_daytime_hour, local_hour_now, sync_appbars_for_settings,
    sync_dnd_for_timer_transition, trigger_prepare_screenshot_capture, AppState,
};
use commands::settings_win::open_settings_window_impl;
use dock::taskbar::TaskbarGuard;
use dock::win_key::{InputLangOsdEvent, VolumeKeyAction, WinKeyEvent, WinKeyHook};
use dock::DockController;
use glass::BackdropStore;
use serde::Serialize;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use system::ai_agents::AiAgentsController;
use system::audio::{spawn_audio_reactive_worker, AudioController, AudioReactiveSample, AudioState};
use system::brightness::{BrightnessController, BrightnessState, BrightnessSyncBenchmark};
use system::clipboard::ClipboardController;
use system::connectivity::ConnectivityController;
use system::downloads::{DownloadsStateDto, DownloadsTracker};
use system::lan_drop::LanDropServer;
use system::logger::{init_logger, log_error, log_info};
use system::lyrics::LyricsCache;
use system::lyrics_translate::LyricsTranslateCache;
use system::media_smtc::{MediaController, MediaState};
use system::metrics::{MetricsController, SystemMetrics};
use system::notifications::NotificationsController;
use system::privacy::{query_privacy_state, PrivacyStateDto};
use system::settings::{optics_preset_by_id, AppSettings, GlassOpticsDto, SettingsStore};
use system::sys_status::{SystemStatusController, SystemStatusDto};
use system::timer::{TimerController, TimerStateDto};
use system::updater::{UpdateManager, CURRENT_VERSION};
use system::usb_devices::UsbDevicesController;
use system::virtual_desktops::VirtualDesktopController;
use system::weather::WeatherController;
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Listener, Manager, RunEvent, WindowEvent};
use window_mgr::appbar::{compute_dock_reserve_px, compute_notch_reserve_px, EdgeAppBarGuard};
use window_mgr::edge_watcher::{spawn_edge_watcher, InteractionState};
use window_mgr::ephemeral::EphemeralWindowReaper;
use window_mgr::fullscreen::check_edges_occupied_on_primary;
use window_mgr::overlay::{
    cloak_and_hide_all_windows, get_primary_monitor_rect, get_primary_work_area,
    hide_all_registered_hwnds_immediate, hide_native_hardware_osd_if_present,
    is_app_shutting_down, position_dock_window, position_initial_windows, reposition_all_overlays,
    set_window_allow_focus, set_window_cloaked, sync_secondary_dock_windows,
};
use window_mgr::side_hud::ensure_side_hud_window;
use window_mgr::spotlight::spawn_spotlight_hotkey_listener;
use window_mgr::widgets::WidgetManager;
use windows::Win32::Globalization::GetUserDefaultUILanguage;

fn is_english_lang(pref: &str) -> bool {
    match pref {
        "en" => true,
        "es" => false,
        _ => {
            let langid = unsafe { GetUserDefaultUILanguage() };
            (langid & 0x03FF) == 0x09
        }
    }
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
            let is_eco_or_solid = cur_settings.performance_mode != "full";
            let is_solid = cur_settings.performance_mode == "solid";
            // Set solid_mode BEFORE spawning the DXGI thread so Solid mode boots with zero D3D11 init.
            backdrop.set_solid_mode(is_solid);
            // Start DXGI capture early so the first glass frame is ready before overlays uncloak.
            glass::dxgi_capture::spawn_capture_thread(
                Arc::clone(&backdrop),
                app.handle().clone(),
            );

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
                Arc::new(AtomicBool::new(cur_settings.music_reactive_glass && !is_eco_or_solid));
            let pending_lang_osd: Arc<Mutex<Option<InputLangOsdEvent>>> =
                Arc::new(Mutex::new(None));
            let ephemeral_reaper = EphemeralWindowReaper::start(app.handle().clone());
            let spotlight_enabled = Arc::new(AtomicBool::new(cur_settings.spotlight_enabled));
            let lyrics_cache = Arc::new(LyricsCache::new());
            let lyrics_translate_cache = Arc::new(LyricsTranslateCache::new());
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
            let usb_devices = UsbDevicesController::new(app.handle().clone());
            let virtual_desktops = VirtualDesktopController::new(app.handle().clone());
            let ai_agents = AiAgentsController::new(
                app.handle().clone(),
                app_data_dir.clone(),
                cur_settings.notch_enabled && cur_settings.notch_show_agent_activity,
            );
            let weather = WeatherController::new(app.handle().clone(), app_data_dir.clone());
            let timer = TimerController::new(app.handle().clone());
            let notifications = NotificationsController::new(
                app.handle().clone(),
                app_data_dir.clone(),
                Arc::clone(&settings),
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
                    let br_mon = get_primary_monitor_rect();
                    let br_scale = br_app
                        .get_webview_window("notch")
                        .or_else(|| br_app.get_webview_window("dock"))
                        .and_then(|w| w.scale_factor().ok())
                        .unwrap_or_else(window_mgr::overlay::get_primary_monitor_scale);
                    if let Some((hud, panel_rect, newly_created)) =
                        ensure_side_hud_window(&br_app, &br_backdrop, br_mon, br_scale)
                    {
                        br_interaction.set_hud_panel_rect(panel_rect);
                        if !newly_created {
                            let sliders_open = br_interaction.snapshot().side_hud_open;
                            set_window_cloaked(&hud, false);
                            if !sliders_open {
                                let _ = hud.set_ignore_cursor_events(true);
                            }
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
            let media_sessions_emit = app.handle().clone();
            let media = MediaController::new_with_sessions(
                Some(Box::new(move |st| {
                    let _ = media_emit_handle.emit("media:changed", st);
                })),
                Some(Box::new(move |list| {
                    let _ = media_sessions_emit.emit("media:sessions", list);
                })),
            );

            let reactive_app = app.handle().clone();
            let reactive_settings = Arc::clone(&settings);
            spawn_audio_reactive_worker(
                Arc::clone(&music_reactive_enabled),
                audio.endpoint_generation(),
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
                is_eco_or_solid,
                &backdrop,
                &brightness,
                &metrics,
                &sys_status,
                &dock,
                &weather,
                &ai_agents,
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
            let wk_pending_lang_osd = Arc::clone(&pending_lang_osd);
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
                        let wk_mon = get_primary_monitor_rect();
                        let wk_scale = wk_app
                            .get_webview_window("notch")
                            .or_else(|| wk_app.get_webview_window("dock"))
                            .and_then(|w| w.scale_factor().ok())
                            .unwrap_or_else(window_mgr::overlay::get_primary_monitor_scale);
                        if let Some((hud, panel_rect, newly_created)) =
                            ensure_side_hud_window(&wk_app, &wk_backdrop, wk_mon, wk_scale)
                        {
                            wk_interaction.set_hud_panel_rect(panel_rect);
                            if newly_created {
                                *wk_pending_lang_osd
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner()) = Some(osd);
                            } else {
                                let sliders_open = wk_interaction.snapshot().side_hud_open;
                                set_window_cloaked(&hud, false);
                                if !sliders_open {
                                    let _ = hud.set_ignore_cursor_events(true);
                                }
                                let _ = hud.emit("input-lang:osd", osd);
                            }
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
                            let wk_mon = get_primary_monitor_rect();
                            let wk_scale = wk_app
                                .get_webview_window("notch")
                                .or_else(|| wk_app.get_webview_window("dock"))
                                .and_then(|w| w.scale_factor().ok())
                                .unwrap_or_else(window_mgr::overlay::get_primary_monitor_scale);
                            if let Some((hud, panel_rect, newly_created)) =
                                ensure_side_hud_window(&wk_app, &wk_backdrop, wk_mon, wk_scale)
                            {
                                wk_interaction.set_hud_panel_rect(panel_rect);
                                if !newly_created {
                                    let sliders_open = wk_interaction.snapshot().side_hud_open;
                                    set_window_cloaked(&hud, false);
                                    if !sliders_open {
                                        let _ = hud.set_ignore_cursor_events(true);
                                    }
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
                lyrics_translate_cache: Arc::clone(&lyrics_translate_cache),
                lan_drop: Arc::clone(&lan_drop),
                privacy_state: Arc::clone(&privacy_state),
                downloads_state: Arc::clone(&downloads_state),
                pre_battery_optics: Arc::clone(&pre_battery_optics),
                last_auto_preset: Arc::clone(&last_auto_preset),
                dnd_before_pomodoro: Arc::clone(&dnd_before_pomodoro),
                updater: Arc::clone(&updater),
                usb_devices: Arc::clone(&usb_devices),
                virtual_desktops: Arc::clone(&virtual_desktops),
                ai_agents: Arc::clone(&ai_agents),
                ephemeral_reaper: Arc::clone(&ephemeral_reaper),
                pending_lang_osd: Arc::clone(&pending_lang_osd),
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
                            fs_reactive.store(
                                cur.music_reactive_glass && cur.performance_mode == "full",
                                Ordering::Release,
                            );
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
                let tm_notifications = Arc::clone(&notifications);
                let tm_prev_dnd = Arc::clone(&dnd_before_pomodoro);
                app.listen("timer:changed", move |ev| {
                    if let Ok(dto) = serde_json::from_str::<TimerStateDto>(ev.payload()) {
                        if dto.finished && !dto.running {
                            sync_dnd_for_timer_transition(
                                &tm_app,
                                &tm_settings,
                                &tm_notifications,
                                &tm_prev_dnd,
                                false,
                            );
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
                            let mode_allows_reactive =
                                cur.music_reactive_glass && cur.performance_mode == "full";
                            if cur.auto_game_mode_enabled {
                                let desired_reactive = mode_allows_reactive && !is_fs;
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
                                let prev_reactive =
                                    ap_reactive.swap(mode_allows_reactive, Ordering::AcqRel);
                                if prev_reactive && !mode_allows_reactive {
                                    emit_audio_reactive_to_overlays(
                                        &ap_app,
                                        &cur,
                                        AudioReactiveSample::ZERO,
                                    );
                                }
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

            let en = is_english_lang(&cur_settings.language);
            let toggle_notch = MenuItemBuilder::with_id(
                "toggle-notch",
                if en { "Show / Hide Notch" } else { "Mostrar / Ocultar Notch" },
            )
            .build(app)?;
            let toggle_dock = MenuItemBuilder::with_id(
                "toggle-dock",
                if en { "Show / Hide Dock" } else { "Mostrar / Ocultar Dock" },
            )
            .build(app)?;
            let toggle_hud = MenuItemBuilder::with_id(
                "toggle-hud",
                if en { "Show Side Sliders" } else { "Mostrar Sliders Laterales" },
            )
            .build(app)?;
            let toggle_widgets = MenuItemBuilder::with_id(
                "toggle-widgets",
                if en { "Show / Hide Widgets" } else { "Mostrar / Ocultar Widgets" },
            )
            .build(app)?;
            let restore_taskbar = MenuItemBuilder::with_id(
                "restore-taskbar",
                if en { "Restore Taskbar" } else { "Restaurar Barra de Tareas" },
            )
            .build(app)?;
            let open_settings = MenuItemBuilder::with_id(
                "open-settings",
                if en { "Open Settings" } else { "Abrir Ajustes" },
            )
            .build(app)?;
            let reload_dxgi = MenuItemBuilder::with_id(
                "reload-dxgi",
                if en {
                    "Reload Capture & Displays"
                } else {
                    "Recargar Captura y Monitores"
                },
            )
            .build(app)?;
            let quit =
                MenuItemBuilder::with_id("quit", if en { "Quit" } else { "Salir" }).build(app)?;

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
            let usb_menu = Arc::clone(&usb_devices);
            let vdesktop_menu = Arc::clone(&virtual_desktops);
            let ai_agents_menu = Arc::clone(&ai_agents);
            let osd_active_menu = Arc::clone(&side_hud_osd_active);
            let ready_overlays_menu = Arc::clone(&ready_overlays);
            let reaper_menu = Arc::clone(&ephemeral_reaper);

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
                        if pinned {
                            let mon = get_primary_monitor_rect();
                            let scale = app_handle
                                .get_webview_window("notch")
                                .or_else(|| app_handle.get_webview_window("dock"))
                                .and_then(|w| w.scale_factor().ok())
                                .unwrap_or_else(window_mgr::overlay::get_primary_monitor_scale);
                            if let Some((hud, panel_rect, newly_created)) =
                                ensure_side_hud_window(app_handle, &backdrop_menu, mon, scale)
                            {
                                interaction_menu.set_hud_panel_rect(panel_rect);
                                if !newly_created {
                                    set_window_cloaked(&hud, false);
                                    let _ = hud.set_ignore_cursor_events(false);
                                }
                            }
                            if let Ok(st) = audio_menu.get_state() {
                                let _ = app_handle.emit("audio:changed", st);
                            }
                            if let Ok(bst) = brightness_menu.get_state() {
                                let _ = app_handle.emit("brightness:changed", bst);
                            }
                        } else if let Some(hud) = app_handle.get_webview_window("side-hud") {
                            let _ = hud.set_ignore_cursor_events(true);
                            if !osd_active {
                                set_window_cloaked(&hud, true);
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
                        usb_menu.shutdown();
                        vdesktop_menu.shutdown();
                        ai_agents_menu.shutdown();
                        reaper_menu.shutdown();
                        win_key_menu.shutdown();
                        taskbar_menu.restore_now();
                        app_handle.exit(0);
                    }
                    _ => {}
                })
                .build(app)?;

            if !cur_settings.onboarding_completed {
                let onboarding_app = app.handle().clone();
                let _ = std::thread::Builder::new()
                    .name("lumina-onboarding-launch".to_string())
                    .spawn(move || {
                        std::thread::sleep(Duration::from_millis(700));
                        if !is_app_shutting_down() {
                            let _ = window_mgr::onboarding::open_onboarding_window_impl(
                                &onboarding_app,
                            );
                        }
                    });
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::system_cmds::get_backdrop_frame,
            commands::system_cmds::set_backdrop_roi,
            commands::dock_cmds::clear_installed_apps_cache,
            commands::system_cmds::get_app_memory_stats,
            commands::system_cmds::get_system_ram_gb,
            commands::system_cmds::trim_app_memory,
            commands::system_cmds::get_user_profile,
            commands::system_cmds::get_notch_top_occupied,
            commands::system_cmds::set_notch_hit_rect,
            commands::system_cmds::set_notch_keyboard_focus,
            commands::system_cmds::set_side_hud_dragging,
            commands::system_cmds::hide_side_hud,
            commands::system_cmds::get_audio_state,
            commands::system_cmds::set_audio_volume,
            commands::system_cmds::set_audio_mute,
            commands::system_cmds::get_app_audio_sessions,
            commands::system_cmds::set_app_audio_volume,
            commands::system_cmds::set_app_audio_mute,
            commands::system_cmds::get_system_status,
            commands::system_cmds::trigger_power_action,
            commands::system_cmds::open_system_uri,
            commands::system_cmds::get_brightness_state,
            commands::system_cmds::set_brightness,
            commands::system_cmds::get_glass_diagnostics,
            commands::system_cmds::get_media_state,
            commands::system_cmds::media_play_pause,
            commands::system_cmds::media_next,
            commands::system_cmds::media_prev,
            commands::system_cmds::media_seek,
            commands::system_cmds::open_media_source_app,
            commands::system_cmds::get_system_metrics,
            commands::system_cmds::get_clipboard_history,
            commands::system_cmds::clipboard_restore,
            commands::system_cmds::clipboard_toggle_pin,
            commands::system_cmds::clipboard_remove,
            commands::system_cmds::clipboard_clear,
            commands::system_cmds::inspect_shelf_paths,
            commands::system_cmds::start_file_drag,
            commands::system_cmds::copy_files_to_clipboard,
            commands::system_cmds::reveal_in_explorer,
            commands::system_cmds::open_file_default,
            commands::settings_win::get_app_settings,
            commands::settings_win::update_app_settings,
            commands::dock_cmds::get_desktop_widgets,
            commands::dock_cmds::pin_desktop_widget,
            commands::dock_cmds::update_desktop_widget,
            commands::dock_cmds::remove_desktop_widget,
            commands::dock_cmds::toggle_all_widgets,
            commands::dock_cmds::get_dock_items,
            commands::dock_cmds::dock_activate_item,
            commands::dock_cmds::dock_launch_new,
            commands::dock_cmds::dock_close_item,
            commands::dock_cmds::get_background_tray_apps,
            commands::dock_cmds::activate_background_app,
            commands::dock_cmds::close_background_app,
            commands::dock_cmds::dock_pin_item,
            commands::dock_cmds::dock_unpin_item,
            commands::dock_cmds::dock_reorder_pins,
            commands::dock_cmds::get_installed_apps,
            commands::dock_cmds::set_dock_hit_rect,
            commands::dock_cmds::set_dock_panel_active,
            commands::dock_cmds::set_dock_panel_hit_rect,
            commands::dock_cmds::restore_windows_taskbar,
            commands::dock_cmds::quit_app,
            commands::settings_win::open_settings_window,
            commands::settings_win::notify_settings_morph_ready,
            window_mgr::onboarding::open_onboarding_window,
            window_mgr::onboarding::complete_onboarding,
            commands::system_cmds::reload_dxgi_and_displays,
            commands::system_cmds::toggle_side_hud_preview,
            commands::system_cmds::prepare_screenshot_capture,
            commands::system_cmds::get_weather_state,
            commands::system_cmds::refresh_weather,
            commands::system_cmds::detect_weather_location,
            commands::system_cmds::search_weather_cities,
            commands::system_cmds::set_weather_coordinates,
            commands::system_cmds::set_weather_city,
            commands::system_cmds::mark_overlay_ready,
            commands::system_cmds::set_backdrop_active,
            commands::system_cmds::set_energy_saver,
            commands::system_cmds::get_timer_state,
            commands::system_cmds::timer_start_quick,
            commands::system_cmds::timer_select_pomodoro,
            commands::system_cmds::timer_adjust_seconds,
            commands::system_cmds::timer_toggle,
            commands::system_cmds::timer_reset,
            commands::system_cmds::timer_dismiss_finished,
            commands::system_cmds::get_wifi_menu_state,
            commands::system_cmds::set_wifi_radio,
            commands::system_cmds::connect_wifi_network,
            commands::system_cmds::disconnect_wifi_network,
            commands::system_cmds::get_bluetooth_menu_state,
            commands::system_cmds::set_bluetooth_radio,
            commands::system_cmds::toggle_bluetooth_device,
            commands::system_cmds::get_notifications_state,
            commands::system_cmds::dismiss_notification,
            commands::system_cmds::clear_all_notifications,
            commands::system_cmds::open_notification_app,
            commands::system_cmds::set_side_hud_osd_active,
            commands::system_cmds::get_dock_bottom_occupied,
            commands::system_cmds::get_mic_state,
            commands::system_cmds::set_mic_mute,
            commands::system_cmds::toggle_mic_mute,
            commands::system_cmds::list_audio_devices,
            commands::system_cmds::set_default_audio_device,
            commands::system_cmds::get_privacy_state,
            commands::system_cmds::get_downloads_state,
            commands::system_cmds::get_synced_lyrics,
            commands::system_cmds::translate_lyrics,
            commands::dock_cmds::get_app_window_previews,
            commands::dock_cmds::focus_window_hwnd,
            commands::dock_cmds::close_window_hwnd,
            commands::dock_cmds::list_stack_files,
            commands::dock_cmds::list_monitors,
            commands::system_cmds::toggle_spotlight,
            commands::system_cmds::hide_spotlight,
            commands::system_cmds::spotlight_search_files,
            commands::system_cmds::convert_shelf_image,
            commands::system_cmds::resize_shelf_image,
            commands::system_cmds::compress_shelf_zip,
            commands::system_cmds::copy_text_to_clipboard,
            commands::system_cmds::start_lan_drop_file,
            commands::system_cmds::start_lan_drop_text,
            commands::system_cmds::stop_lan_drop,
            commands::system_cmds::get_lan_drop_status,
            commands::system_cmds::set_dnd_enabled,
            commands::settings_win::export_profile_json,
            commands::settings_win::import_profile_json,
            commands::system_cmds::get_app_version,
            commands::system_cmds::get_cached_update_status,
            commands::system_cmds::check_for_updates,
            commands::system_cmds::download_and_install_update,
            commands::system_cmds::open_release_page,
            commands::system_cmds::log_frontend_error,
            commands::system_cmds::open_logs_folder,
            commands::system_cmds::export_diagnostic_report,
            commands::system_cmds::trigger_notif_screen_fx,
            commands::system_cmds::trigger_test_notification,
            commands::live_cmds::get_usb_drives,
            commands::live_cmds::open_usb_drive,
            commands::live_cmds::eject_usb_drive,
            commands::live_cmds::get_media_sessions,
            commands::live_cmds::select_media_session,
            commands::live_cmds::get_virtual_desktop_state,
            commands::live_cmds::switch_virtual_desktop,
            commands::live_cmds::get_ai_agent_activity,
            commands::live_cmds::focus_ai_agent_window,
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
                st.usb_devices.shutdown();
                st.virtual_desktops.shutdown();
                st.ai_agents.shutdown();
                st.ephemeral_reaper.shutdown();
                st.win_key.shutdown();
                st.taskbar.restore_now();
            }
        }
        _ => {}
    });
}
