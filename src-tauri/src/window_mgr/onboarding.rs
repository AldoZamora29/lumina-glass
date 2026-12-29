use super::overlay::{
    cloak_and_hide_window_before_destroy, disable_window_transitions, focus_overlay_window,
    get_primary_monitor_rect, install_overlay_style_guard, is_app_shutting_down,
    register_overlay_hwnd, set_window_allow_focus, set_window_capture_excluded, set_window_cloaked,
    unregister_overlay_hwnd, MonitorRect, WEBVIEW2_BROWSER_ARGS,
};
use crate::app_state::AppState;
use crate::commands::settings_win::apply_app_settings_update;
use crate::glass::BackdropStore;
use crate::system::settings::AppSettings;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{
    AppHandle, Manager, PhysicalPosition, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND,
};

const ONBOARDING_LOGICAL_W: f64 = 660.0;
const ONBOARDING_LOGICAL_H: f64 = 520.0;

static ONBOARDING_OPENING: AtomicBool = AtomicBool::new(false);

struct OnboardingOpenGuard(&'static AtomicBool);

impl Drop for OnboardingOpenGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// Computes physical centered window bounds `(x, y, w, h)` for the onboarding tour window.
pub fn compute_onboarding_bounds(mon: MonitorRect, scale: f64) -> (i32, i32, i32, i32) {
    let safe_scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let phys_w = ((ONBOARDING_LOGICAL_W * safe_scale).round() as i32)
        .min((mon.w - 16).max(320))
        .max(320);
    let phys_h = ((ONBOARDING_LOGICAL_H * safe_scale).round() as i32)
        .min((mon.h - 16).max(320))
        .max(320);
    let x = mon.x + (mon.w - phys_w) / 2;
    let y = mon.y + (mon.h - phys_h) / 2;
    (x, y, phys_w, phys_h)
}

fn sync_onboarding_backdrop_region(win: &WebviewWindow, backdrop: &BackdropStore) {
    let Ok(pos) = win.inner_position() else {
        backdrop.set_region_active("onboarding", false);
        return;
    };
    let Ok(size) = win.inner_size() else {
        backdrop.set_region_active("onboarding", false);
        return;
    };
    if size.width == 0 || size.height == 0 {
        backdrop.set_region_active("onboarding", false);
        return;
    }
    backdrop.set_region("onboarding", pos.x, pos.y, size.width, size.height, true);
}

fn reveal_existing_onboarding(app: &AppHandle, existing: &WebviewWindow) {
    set_window_cloaked(existing, false);
    if let Some(state) = app.try_state::<AppState>() {
        sync_onboarding_backdrop_region(existing, &state.backdrop);
    }
    focus_overlay_window(existing);
}

pub(crate) fn open_onboarding_window_impl(app: &AppHandle) -> Result<(), String> {
    if is_app_shutting_down() {
        return Ok(());
    }
    if let Some(existing) = app.get_webview_window("onboarding") {
        reveal_existing_onboarding(app, &existing);
        return Ok(());
    }

    if ONBOARDING_OPENING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Ok(());
    }
    let _guard = OnboardingOpenGuard(&ONBOARDING_OPENING);

    if let Some(existing) = app.get_webview_window("onboarding") {
        reveal_existing_onboarding(app, &existing);
        return Ok(());
    }

    if let Some(state) = app.try_state::<AppState>() {
        state
            .ready_overlays
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove("onboarding");
    }

    let win = WebviewWindowBuilder::new(
        app,
        "onboarding",
        WebviewUrl::App("index.html?window=onboarding".into()),
    )
    .additional_browser_args(WEBVIEW2_BROWSER_ARGS)
    .title("Lumina Glass · Bienvenida")
    .inner_size(ONBOARDING_LOGICAL_W, ONBOARDING_LOGICAL_H)
    .resizable(false)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .visible(false)
    .focused(false)
    .build()
    .map_err(|e| format!("Failed to open onboarding window: {e}"))?;

    register_overlay_hwnd(&win);
    disable_window_transitions(&win);
    set_window_cloaked(&win, true);
    install_overlay_style_guard(&win, false, 0, 0);
    set_window_allow_focus(&win, true);

    if let Ok(raw_hwnd) = win.hwnd() {
        unsafe {
            let corner_pref = DWMWCP_DONOTROUND;
            let _ = DwmSetWindowAttribute(
                HWND(raw_hwnd.0 as _),
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &corner_pref as *const _ as *const _,
                std::mem::size_of_val(&corner_pref) as u32,
            );
        }
    }

    let mon = get_primary_monitor_rect();
    let scale = win.scale_factor().unwrap_or(1.0);
    let (x, y, _, _) = compute_onboarding_bounds(mon, scale);
    let _ = win.set_position(PhysicalPosition::new(x, y));

    if let Some(state) = app.try_state::<AppState>() {
        set_window_capture_excluded(&win, !state.backdrop.is_capture_paused());
        let _ = win.show();
        set_window_cloaked(&win, true);
        sync_onboarding_backdrop_region(&win, &state.backdrop);

        let win_ev = win.clone();
        let backdrop_ev = Arc::clone(&state.backdrop);
        let ready_ev = Arc::clone(&state.ready_overlays);
        win.on_window_event(move |event| match event {
            WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                sync_onboarding_backdrop_region(&win_ev, &backdrop_ev);
            }
            WindowEvent::CloseRequested { .. } => {
                cloak_and_hide_window_before_destroy(&win_ev);
                backdrop_ev.set_region_active("onboarding", false);
            }
            WindowEvent::Destroyed => {
                ready_ev
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove("onboarding");
                backdrop_ev.set_region_active("onboarding", false);
                unregister_overlay_hwnd(&win_ev);
            }
            _ => {}
        });
    } else {
        let _ = win.show();
        set_window_cloaked(&win, true);
    }

    Ok(())
}

#[tauri::command]
pub async fn open_onboarding_window(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || open_onboarding_window_impl(&app))
        .await
        .map_err(|e| format!("Onboarding open task failed: {e}"))?
}

#[tauri::command]
pub fn complete_onboarding(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<AppSettings, String> {
    let mut cur = state.settings.get();
    cur.onboarding_completed = true;
    let saved = apply_app_settings_update(&app, cur, &state)?;
    state.backdrop.set_region_active("onboarding", false);
    if let Some(win) = app.get_webview_window("onboarding") {
        cloak_and_hide_window_before_destroy(&win);
        let _ = win.close();
    }
    Ok(saved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compute_onboarding_bounds_centers_and_clamps() {
        let mon = MonitorRect {
            x: 0,
            y: 0,
            w: 1920,
            h: 1080,
        };
        let (x, y, w, h) = compute_onboarding_bounds(mon, 1.0);
        assert_eq!((w, h), (660, 520));
        assert_eq!(x, 630);
        assert_eq!(y, 280);

        let mon_hidpi = MonitorRect {
            x: 1920,
            y: 0,
            w: 2560,
            h: 1440,
        };
        let (hx, hy, hw, hh) = compute_onboarding_bounds(mon_hidpi, 1.5);
        assert_eq!((hw, hh), (990, 780));
        assert_eq!(hx, 1920 + (2560 - 990) / 2);
        assert_eq!(hy, (1440 - 780) / 2);

        let small = MonitorRect {
            x: 0,
            y: 0,
            w: 800,
            h: 600,
        };
        let (_, _, sw, sh) = compute_onboarding_bounds(small, 2.0);
        assert_eq!(sw, 784);
        assert_eq!(sh, 584);
    }
}
