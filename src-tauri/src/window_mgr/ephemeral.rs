use super::overlay::{cloak_and_hide_window_before_destroy, is_app_shutting_down};
use super::spotlight::is_spotlight_open;
use crate::app_state::{trim_process_working_set, AppState};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

const EPHEMERAL_LABELS: &[&str] = &["side-hud", "spotlight", "settings", "onboarding", "screen-fx"];

/// Idle timeout before destroying hidden ephemeral WebView2 windows to reclaim RAM.
/// - `"solid"`: 45 seconds (aggressive RAM savings for 8 GB laptops)
/// - `"eco"`: 180 seconds (moderate RAM savings)
/// - `"full"`: `None` (keep warm for instant reopen)
pub fn ephemeral_idle_timeout(performance_mode: &str) -> Option<Duration> {
    match performance_mode {
        "solid" => Some(Duration::from_secs(45)),
        "eco" => Some(Duration::from_secs(180)),
        _ => None,
    }
}

/// Per-window idle timeout before destroying hidden ephemeral WebView2 windows.
/// `screen-fx` is always unloaded after inactivity even in `"full"` mode so it consumes
/// 0% CPU/GPU and 0 RAM when no notifications are playing.
pub fn ephemeral_idle_timeout_for_label(label: &str, performance_mode: &str) -> Option<Duration> {
    if label == "screen-fx" {
        return match performance_mode {
            "solid" => Some(Duration::from_secs(20)),
            "eco" => Some(Duration::from_secs(30)),
            _ => Some(Duration::from_secs(45)),
        };
    }
    ephemeral_idle_timeout(performance_mode)
}

pub fn should_unload_ephemeral(performance_mode: &str, hidden_elapsed: Duration) -> bool {
    ephemeral_idle_timeout(performance_mode).is_some_and(|limit| hidden_elapsed >= limit)
}

pub fn should_unload_ephemeral_for_label(
    label: &str,
    performance_mode: &str,
    hidden_elapsed: Duration,
) -> bool {
    ephemeral_idle_timeout_for_label(label, performance_mode)
        .is_some_and(|limit| hidden_elapsed >= limit)
}

fn is_window_actively_shown(app: &AppHandle, state: &AppState, label: &str) -> bool {
    match label {
        "side-hud" => {
            let snap = state.interaction.snapshot();
            snap.side_hud_open
                || snap.side_hud_osd_active
                || state.side_hud_osd_active.load(Ordering::Acquire)
        }
        "spotlight" => is_spotlight_open(),
        "screen-fx" => super::screen_fx::is_screen_fx_active(),
        "settings" | "onboarding" => app.get_webview_window(label).is_some_and(|w| {
            w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false)
        }),
        _ => true,
    }
}

pub struct EphemeralWindowReaper {
    shutdown_flag: Arc<AtomicBool>,
}

impl EphemeralWindowReaper {
    pub fn start(app: AppHandle) -> Arc<Self> {
        let shutdown_flag = Arc::new(AtomicBool::new(false));
        let stop = Arc::clone(&shutdown_flag);

        let _ = thread::Builder::new()
            .name("lumina-ephemeral-reaper".to_string())
            .spawn(move || {
                let mut hidden_since: HashMap<&'static str, Instant> = HashMap::new();
                while !stop.load(Ordering::Acquire) && !is_app_shutting_down() {
                    for _ in 0..10 {
                        if stop.load(Ordering::Acquire) || is_app_shutting_down() {
                            return;
                        }
                        thread::sleep(Duration::from_secs(1));
                    }

                    let Some(state) = app.try_state::<AppState>() else {
                        continue;
                    };
                    let mode = state.settings.get().performance_mode;
                    let mut unloaded_any = false;
                    for &label in EPHEMERAL_LABELS {
                        if ephemeral_idle_timeout_for_label(label, &mode).is_none() {
                            hidden_since.remove(label);
                            continue;
                        }
                        let Some(win) = app.get_webview_window(label) else {
                            hidden_since.remove(label);
                            continue;
                        };
                        if is_window_actively_shown(&app, &state, label) {
                            hidden_since.remove(label);
                            continue;
                        }
                        let started = *hidden_since.entry(label).or_insert_with(Instant::now);
                        if should_unload_ephemeral_for_label(label, &mode, started.elapsed()) {
                            hidden_since.remove(label);
                            cloak_and_hide_window_before_destroy(&win);
                            state.backdrop.remove_region(label);
                            state
                                .ready_overlays
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .remove(label);
                            let _ = win.destroy();
                            unloaded_any = true;
                        }
                    }

                    if unloaded_any {
                        trim_process_working_set();
                    }
                }
            });

        Arc::new(Self { shutdown_flag })
    }

    pub fn shutdown(&self) {
        self.shutdown_flag.store(true, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ephemeral_timeouts_match_performance_profiles() {
        assert_eq!(ephemeral_idle_timeout("full"), None);
        assert_eq!(ephemeral_idle_timeout("eco"), Some(Duration::from_secs(180)));
        assert_eq!(
            ephemeral_idle_timeout("solid"),
            Some(Duration::from_secs(45))
        );

        assert!(!should_unload_ephemeral("full", Duration::from_secs(600)));
        assert!(!should_unload_ephemeral("solid", Duration::from_secs(30)));
        assert!(should_unload_ephemeral("solid", Duration::from_secs(45)));
        assert!(!should_unload_ephemeral("eco", Duration::from_secs(120)));
        assert!(should_unload_ephemeral("eco", Duration::from_secs(180)));

        // screen-fx always unloads even in full mode
        assert_eq!(
            ephemeral_idle_timeout_for_label("screen-fx", "full"),
            Some(Duration::from_secs(45))
        );
        assert_eq!(
            ephemeral_idle_timeout_for_label("screen-fx", "eco"),
            Some(Duration::from_secs(30))
        );
        assert_eq!(
            ephemeral_idle_timeout_for_label("screen-fx", "solid"),
            Some(Duration::from_secs(20))
        );
        assert!(should_unload_ephemeral_for_label(
            "screen-fx",
            "full",
            Duration::from_secs(45)
        ));
        assert!(!should_unload_ephemeral_for_label(
            "screen-fx",
            "full",
            Duration::from_secs(20)
        ));
        assert_eq!(ephemeral_idle_timeout_for_label("settings", "full"), None);
    }
}
