use super::overlay::MonitorRect;
use windows::core::PWSTR;
use windows::Win32::Foundation::{CloseHandle, BOOL, HWND, LPARAM, RECT};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::System::Threading::{
    GetCurrentProcessId, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Shell::{
    SHQueryUserNotificationState, QUNS_BUSY, QUNS_PRESENTATION_MODE, QUNS_RUNNING_D3D_FULL_SCREEN,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClassNameW, GetForegroundWindow, GetWindowLongW, GetWindowRect,
    GetWindowThreadProcessId, IsIconic, IsWindowVisible, IsZoomed, GWL_EXSTYLE, GWL_STYLE,
    WS_CAPTION, WS_EX_TOOLWINDOW,
};

/// Returns `true` when a window rectangle (or maximized window) overlaps the top-center Notch
/// band on `mon`.
pub fn window_occupies_top_notch(
    rect: (i32, i32, i32, i32),
    is_zoomed: bool,
    mon: MonitorRect,
    notch_band_h: i32,
) -> bool {
    let (left, top, right, bottom) = rect;
    if right <= left || bottom <= top {
        return false;
    }

    let mid_x = left + (right - left) / 2;
    if mid_x < mon.x || mid_x >= mon.x + mon.w {
        return false;
    }

    if bottom <= mon.y || top >= mon.y + mon.h {
        return false;
    }

    if is_zoomed {
        return true;
    }

    let center_x = mon.x + mon.w / 2;
    top <= mon.y + notch_band_h
        && bottom > mon.y + 8
        && left < center_x + 150
        && right > center_x - 150
        && (bottom - top) >= 180
}

/// Returns `true` when a window rectangle (or maximized window) overlaps the bottom-center Dock
/// band on `mon`.
pub fn window_occupies_bottom_dock(
    rect: (i32, i32, i32, i32),
    is_zoomed: bool,
    mon: MonitorRect,
    bottom_band_h: i32,
    dock_half_w: i32,
) -> bool {
    let (left, top, right, bottom) = rect;
    if right <= left || bottom <= top || bottom_band_h <= 0 {
        return false;
    }

    let mid_x = left + (right - left) / 2;
    if mid_x < mon.x || mid_x >= mon.x + mon.w {
        return false;
    }

    if bottom <= mon.y || top >= mon.y + mon.h {
        return false;
    }

    if is_zoomed {
        return true;
    }

    let center_x = mon.x + mon.w / 2;
    let half_w = dock_half_w.max(120);
    bottom >= mon.y + mon.h - bottom_band_h
        && top < mon.y + mon.h - 8
        && left < center_x + half_w
        && right > center_x - half_w
        && (bottom - top) >= 120
}

struct EdgesOccupiedCtx {
    mon: MonitorRect,
    top_band_px: i32,
    bottom_band_px: i32,
    dock_half_w_px: i32,
    own_pid: u32,
    top_found: bool,
    bottom_found: bool,
    check_bottom: bool,
}

unsafe extern "system" fn enum_edges_occupied_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam.0 as *mut EdgesOccupiedCtx);
    if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
        return BOOL(1);
    }

    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == ctx.own_pid {
        return BOOL(1);
    }

    let mut cloaked = 0u32;
    let _ = DwmGetWindowAttribute(
        hwnd,
        DWMWA_CLOAKED,
        &mut cloaked as *mut _ as *mut _,
        std::mem::size_of::<u32>() as u32,
    );
    if cloaked != 0 {
        return BOOL(1);
    }

    let mut class_buf = [0u16; 64];
    let len = GetClassNameW(hwnd, &mut class_buf);
    if len > 0 {
        let class_name = String::from_utf16_lossy(&class_buf[..len as usize]);
        if matches!(
            class_name.as_str(),
            "Progman"
                | "WorkerW"
                | "Shell_TrayWnd"
                | "Shell_SecondaryTrayWnd"
                | "Windows.UI.Core.CoreWindow"
        ) {
            return BOOL(1);
        }
    }

    let is_zoomed = IsZoomed(hwnd).as_bool();
    if !is_zoomed {
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if (ex_style & WS_EX_TOOLWINDOW.0) != 0 {
            return BOOL(1);
        }
    }

    let mut rect = RECT::default();
    let got_dwm = DwmGetWindowAttribute(
        hwnd,
        DWMWA_EXTENDED_FRAME_BOUNDS,
        &mut rect as *mut _ as *mut _,
        std::mem::size_of::<RECT>() as u32,
    )
    .is_ok();
    if !got_dwm && GetWindowRect(hwnd, &mut rect).is_err() {
        return BOOL(1);
    }

    let bounds = (rect.left, rect.top, rect.right, rect.bottom);
    if !ctx.top_found && window_occupies_top_notch(bounds, is_zoomed, ctx.mon, ctx.top_band_px) {
        ctx.top_found = true;
    }
    if ctx.check_bottom
        && !ctx.bottom_found
        && window_occupies_bottom_dock(
            bounds,
            is_zoomed,
            ctx.mon,
            ctx.bottom_band_px,
            ctx.dock_half_w_px,
        )
    {
        ctx.bottom_found = true;
    }

    if ctx.top_found && (!ctx.check_bottom || ctx.bottom_found) {
        return BOOL(0);
    }

    BOOL(1)
}

/// Checks both the top-center Notch band and bottom-center Dock band in a single `EnumWindows`
/// pass on the primary monitor.
pub fn check_edges_occupied_on_primary(
    mon: MonitorRect,
    top_band_px: i32,
    bottom_band_px: i32,
    dock_half_w_px: i32,
) -> (bool, bool) {
    let mut ctx = EdgesOccupiedCtx {
        mon,
        top_band_px,
        bottom_band_px,
        dock_half_w_px,
        own_pid: unsafe { GetCurrentProcessId() },
        top_found: false,
        bottom_found: false,
        check_bottom: bottom_band_px > 0,
    };
    unsafe {
        let _ = EnumWindows(
            Some(enum_edges_occupied_proc),
            LPARAM(&mut ctx as *mut EdgesOccupiedCtx as isize),
        );
    }
    (ctx.top_found, ctx.bottom_found)
}

/// Returns `true` when any visible, non-cloaked, non-shell window on the primary monitor is
/// maximized or overlaps the top-center Notch band.
pub fn is_top_occupied_on_primary(mon: MonitorRect, notch_band_h: i32) -> bool {
    check_edges_occupied_on_primary(mon, notch_band_h, 0, 0).0
}

/// Returns `true` when the given foreground window class name or executable basename belongs
/// to Windows shell chrome, Alt+Tab switchers, or screenshot tools that must never trigger
/// fullscreen hiding or DXGI pause.
pub fn is_excluded_fullscreen_window(class_name: &str, exe_basename: &str) -> bool {
    if matches!(
        class_name,
        "Progman"
            | "WorkerW"
            | "Shell_TrayWnd"
            | "Shell_SecondaryTrayWnd"
            | "XamlExplorerHostIslandWindow"
            | "MultitaskingViewFrame"
            | "TaskSwitcherWnd"
            | "TaskSwitcherOverlayWnd"
            | "Windows.UI.Core.CoreWindow"
            | "Shell_InputSwitchTopLevelWindow"
            | "Microsoft-Windows-SnipperToolbar"
            | "Microsoft-Windows-SnipperEditor"
            | "Microsoft-Windows-SnipperCaptureForm"
            | "XamlWindow"
            | "ApplicationManager_ImmersiveShellWindow"
            | "Windows.Internal.Shell.TabProxyWindow"
            | "TaskListThumbnailWnd"
            | "TopLevelWindowForOverflowXamlIsland"
            | "NotifyIconOverflowWindow"
            | "LauncherTipWnd"
            | "Windows.UI.Input.InputSite.WindowClass"
            | "ForegroundStaging"
            | "Shell_Dim"
            | "LivePreview"
    ) {
        return true;
    }

    let exe_lower = exe_basename.to_ascii_lowercase();
    matches!(
        exe_lower.as_str(),
        "screenclippinghost.exe"
            | "snippingtool.exe"
            | "explorer.exe"
            | "shellexperiencehost.exe"
            | "startmenuexperiencehost.exe"
            | "searchhost.exe"
            | "searchapp.exe"
            | "lockapp.exe"
            | "textinputhost.exe"
            | "shellhost.exe"
            | "screensketch.exe"
            | "gamebar.exe"
            | "xboxgamebarwidgets.exe"
            | "widgets.exe"
            | "widgetservice.exe"
            | "pickerhost.exe"
            | "credentialuibroker.exe"
    )
}

fn get_process_exe_basename(pid: u32) -> String {
    if pid == 0 {
        return String::new();
    }
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return String::new();
        };
        let mut buf = [0u16; 512];
        let mut size = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut size,
        )
        .is_ok();
        let _ = CloseHandle(handle);
        if !ok || size == 0 {
            return String::new();
        }
        let full = String::from_utf16_lossy(&buf[..size as usize]);
        full.rsplit(['\\', '/'])
            .next()
            .unwrap_or("")
            .to_ascii_lowercase()
    }
}

/// Returns `true` when a fullscreen game, presentation, or borderless fullscreen video is active
/// on the primary monitor, so overlays can pause DXGI capture and step out of the way.
pub fn is_fullscreen_app_active(mon: MonitorRect) -> bool {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() {
            return false;
        }

        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == GetCurrentProcessId() {
            return false;
        }

        let mut cloaked = 0u32;
        let _ = DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut _ as *mut _,
            std::mem::size_of::<u32>() as u32,
        );
        if cloaked != 0 {
            return false;
        }

        let mut class_buf = [0u16; 128];
        let len = GetClassNameW(hwnd, &mut class_buf);
        let class_name = if len > 0 {
            String::from_utf16_lossy(&class_buf[..len as usize])
        } else {
            String::new()
        };
        let exe_basename = get_process_exe_basename(pid);
        if is_excluded_fullscreen_window(&class_name, &exe_basename) {
            return false;
        }

        let is_iconic = IsIconic(hwnd).as_bool();
        let mut rect = RECT::default();
        let has_rect = GetWindowRect(hwnd, &mut rect).is_ok();
        let on_primary = has_rect && !is_iconic && {
            let mid_x = rect.left + (rect.right - rect.left) / 2;
            let mid_y = rect.top + (rect.bottom - rect.top) / 2;
            mid_x >= mon.x && mid_x < mon.x + mon.w && mid_y >= mon.y && mid_y < mon.y + mon.h
        };
        let borderless_fullscreen = if has_rect && !is_iconic {
            let style = GetWindowLongW(hwnd, GWL_STYLE) as u32;
            let has_caption = (style & WS_CAPTION.0) == WS_CAPTION.0;
            let covers_monitor = rect.left <= mon.x
                && rect.top <= mon.y
                && rect.right >= mon.x + mon.w
                && rect.bottom >= mon.y + mon.h;
            covers_monitor && !has_caption
        } else {
            false
        };

        if let Ok(state) = SHQueryUserNotificationState() {
            if state == QUNS_RUNNING_D3D_FULL_SCREEN {
                return on_primary;
            }
            if state == QUNS_PRESENTATION_MODE {
                return !is_iconic;
            }
            if state == QUNS_BUSY {
                return borderless_fullscreen;
            }
        }

        borderless_fullscreen
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MON: MonitorRect = MonitorRect {
        x: 0,
        y: 0,
        w: 1920,
        h: 1080,
    };

    #[test]
    fn maximized_window_occupies_top_notch() {
        assert!(window_occupies_top_notch((0, 0, 1920, 1040), true, MON, 48));
    }

    #[test]
    fn floating_window_below_notch_does_not_occupy() {
        assert!(!window_occupies_top_notch(
            (300, 120, 1500, 900),
            false,
            MON,
            48
        ));
    }

    #[test]
    fn top_snapped_window_covering_center_occupies_top_notch() {
        assert!(window_occupies_top_notch(
            (0, 0, 1100, 720),
            false,
            MON,
            48
        ));
    }

    #[test]
    fn window_on_secondary_monitor_does_not_occupy() {
        assert!(!window_occupies_top_notch(
            (1920, 0, 3840, 1080),
            true,
            MON,
            48
        ));
        assert!(!window_occupies_top_notch(
            (-1920, 0, 0, 1080),
            false,
            MON,
            48
        ));
    }

    #[test]
    fn excluded_fullscreen_windows_cover_shell_alttab_and_snipping() {
        for cls in [
            "Progman",
            "WorkerW",
            "Shell_TrayWnd",
            "Shell_SecondaryTrayWnd",
            "XamlExplorerHostIslandWindow",
            "MultitaskingViewFrame",
            "TaskSwitcherWnd",
            "TaskSwitcherOverlayWnd",
            "Windows.UI.Core.CoreWindow",
            "Shell_InputSwitchTopLevelWindow",
            "Microsoft-Windows-SnipperToolbar",
            "Microsoft-Windows-SnipperEditor",
            "Microsoft-Windows-SnipperCaptureForm",
            "XamlWindow",
            "ApplicationManager_ImmersiveShellWindow",
            "Windows.Internal.Shell.TabProxyWindow",
            "TaskListThumbnailWnd",
            "TopLevelWindowForOverflowXamlIsland",
            "NotifyIconOverflowWindow",
            "LauncherTipWnd",
            "Windows.UI.Input.InputSite.WindowClass",
            "ForegroundStaging",
            "Shell_Dim",
            "LivePreview",
        ] {
            assert!(
                is_excluded_fullscreen_window(cls, "unknown.exe"),
                "expected class {cls} to be excluded"
            );
        }

        for exe in [
            "screenclippinghost.exe",
            "SnippingTool.exe",
            "EXPLORER.EXE",
            "shellexperiencehost.exe",
            "startmenuexperiencehost.exe",
            "searchhost.exe",
            "searchapp.exe",
            "lockapp.exe",
            "textinputhost.exe",
            "shellhost.exe",
            "screensketch.exe",
            "gamebar.exe",
            "xboxgamebarwidgets.exe",
            "widgets.exe",
            "widgetservice.exe",
            "pickerhost.exe",
            "credentialuibroker.exe",
        ] {
            assert!(
                is_excluded_fullscreen_window("CustomClass", exe),
                "expected exe {exe} to be excluded"
            );
        }

        assert!(!is_excluded_fullscreen_window("UnrealWindow", "game.exe"));
        assert!(!is_excluded_fullscreen_window("Chrome_WidgetWin_1", "chrome.exe"));
    }

    #[test]
    fn bottom_dock_occupancy_checks_band_and_width() {
        assert!(window_occupies_bottom_dock((0, 0, 1920, 1040), true, MON, 80, 240));
        assert!(window_occupies_bottom_dock((700, 500, 1300, 1050), false, MON, 80, 240));
        assert!(!window_occupies_bottom_dock((700, 200, 1300, 900), false, MON, 80, 240));
        assert!(!window_occupies_bottom_dock((0, 500, 400, 1070), false, MON, 80, 240));
        assert!(!window_occupies_bottom_dock((1920, 0, 3840, 1080), true, MON, 80, 240));
    }
}
