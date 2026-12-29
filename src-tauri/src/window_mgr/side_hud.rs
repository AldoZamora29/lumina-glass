use super::overlay::{
    cloak_and_hide_window_before_destroy, configure_overlay_window, is_app_shutting_down,
    move_and_resize_if_changed, set_window_cloaked, unregister_overlay_hwnd, MonitorRect,
    WEBVIEW2_BROWSER_ARGS,
};
use crate::app_state::AppState;
use crate::glass::BackdropStore;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

pub const SIDE_HUD_LOGICAL_W: f64 = 228.0;
pub const SIDE_HUD_LOGICAL_H: f64 = 310.0;
pub const SIDE_HUD_PANEL_W: f64 = 156.0;

pub type PhysicalRect = (i32, i32, i32, i32);

static SIDE_HUD_CREATING: AtomicBool = AtomicBool::new(false);

struct SideHudCreateGuard(&'static AtomicBool);

impl Drop for SideHudCreateGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// Computes `(window_rect, panel_hit_rect)` in physical pixels for the right-edge Side HUD
/// anchored flush to the right edge of `mon`.
pub fn compute_side_hud_bounds(mon: MonitorRect, scale: f64) -> (PhysicalRect, PhysicalRect) {
    let safe_scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let phys_w = (SIDE_HUD_LOGICAL_W * safe_scale).round() as i32;
    let phys_h = (SIDE_HUD_LOGICAL_H * safe_scale).round() as i32;
    let x = mon.x + mon.w - phys_w;
    let y = mon.y + (mon.h - phys_h) / 2;

    let panel_w = (SIDE_HUD_PANEL_W * safe_scale).round() as i32;
    let panel_x = mon.x + mon.w - panel_w;
    ((x, y, phys_w, phys_h), (panel_x, y, panel_w, phys_h))
}

/// Returns the existing `side-hud` WebviewWindow, or lazily creates it on demand with
/// anti-flash / Windhawk protection. Returns `(window, panel_hit_rect, newly_created)`.
pub fn ensure_side_hud_window(
    app: &AppHandle,
    backdrop: &Arc<BackdropStore>,
    mon: MonitorRect,
    scale: f64,
) -> Option<(WebviewWindow, PhysicalRect, bool)> {
    if is_app_shutting_down() {
        return None;
    }
    let ((x, y, phys_w, phys_h), panel_rect) = compute_side_hud_bounds(mon, scale);
    if let Some(existing) = app.get_webview_window("side-hud") {
        move_and_resize_if_changed(&existing, x, y, phys_w, phys_h);
        backdrop.set_region("side-hud", x, y, phys_w as u32, phys_h as u32, true);
        return Some((existing, panel_rect, false));
    }

    if SIDE_HUD_CREATING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return None;
    }
    let _guard = SideHudCreateGuard(&SIDE_HUD_CREATING);

    if let Some(existing) = app.get_webview_window("side-hud") {
        move_and_resize_if_changed(&existing, x, y, phys_w, phys_h);
        backdrop.set_region("side-hud", x, y, phys_w as u32, phys_h as u32, true);
        return Some((existing, panel_rect, false));
    }

    if let Some(state) = app.try_state::<AppState>() {
        state
            .ready_overlays
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove("side-hud");
    }

    let win = WebviewWindowBuilder::new(
        app,
        "side-hud",
        WebviewUrl::App("index.html?window=side-hud".into()),
    )
    .additional_browser_args(WEBVIEW2_BROWSER_ARGS)
    .title("Lumina Glass Side HUD")
    .inner_size(SIDE_HUD_LOGICAL_W, SIDE_HUD_LOGICAL_H)
    .transparent(true)
    .decorations(false)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .focused(false)
    .visible(false)
    .build()
    .ok()?;

    set_window_cloaked(&win, true);
    configure_overlay_window(&win, !backdrop.is_capture_paused());
    let _ = win.set_ignore_cursor_events(true);
    move_and_resize_if_changed(&win, x, y, phys_w, phys_h);

    let win_ev = win.clone();
    let backdrop_ev = Arc::clone(backdrop);
    let app_ev = app.clone();
    win.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { .. } => {
            cloak_and_hide_window_before_destroy(&win_ev);
            backdrop_ev.remove_region("side-hud");
        }
        WindowEvent::Destroyed => {
            if let Some(state) = app_ev.try_state::<AppState>() {
                state
                    .ready_overlays
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove("side-hud");
            }
            backdrop_ev.remove_region("side-hud");
            unregister_overlay_hwnd(&win_ev);
        }
        _ => {}
    });

    let _ = win.show();
    set_window_cloaked(&win, true);
    backdrop.set_region("side-hud", x, y, phys_w as u32, phys_h as u32, true);
    Some((win, panel_rect, true))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compute_side_hud_bounds_anchors_right_and_centers_vertically() {
        let mon = MonitorRect {
            x: 0,
            y: 0,
            w: 1920,
            h: 1080,
        };
        let ((wx, wy, ww, wh), (px, py, pw, ph)) = compute_side_hud_bounds(mon, 1.0);
        assert_eq!((ww, wh), (228, 310));
        assert_eq!(wx, 1920 - 228);
        assert_eq!(wy, (1080 - 310) / 2);
        assert_eq!((pw, ph), (156, 310));
        assert_eq!(px, 1920 - 156);
        assert_eq!(py, wy);

        let ((hwx, _, hww, _), (hpx, _, hpw, _)) = compute_side_hud_bounds(mon, 1.5);
        assert_eq!(hww, 342);
        assert_eq!(hwx, 1920 - 342);
        assert_eq!(hpw, 234);
        assert_eq!(hpx, 1920 - 234);
    }
}
