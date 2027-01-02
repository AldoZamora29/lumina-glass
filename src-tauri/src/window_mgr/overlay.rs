use super::edge_watcher::InteractionState;
use crate::glass::BackdropStore;
use crate::system::brightness::BrightnessController;
use crate::system::settings::AppSettings;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use windows::core::{w, HRESULT, PWSTR};
use windows::Win32::Foundation::{CloseHandle, BOOL, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::{
    DwmFlush, DwmSetWindowAttribute, DWMWA_CLOAK, DWMWA_TRANSITIONS_FORCEDISABLED,
    DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND, DWMWCP_ROUND,
};
use windows::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, GetDC, GetDeviceCaps, GetMonitorInfoW, MonitorFromPoint, ReleaseDC, HDC,
    HMONITOR, LOGPIXELSX, MONITORINFO, MONITORINFOEXW, MONITOR_DEFAULTTONEAREST,
    MONITOR_DEFAULTTOPRIMARY,
};
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentProcessId, GetCurrentThreadId, OpenProcess,
    QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Input::KeyboardAndMouse::SetFocus;
use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, BringWindowToTop, FindWindowExW, FindWindowW, GetClassNameW,
    GetForegroundWindow, GetWindowDisplayAffinity, GetWindowLongW, GetWindowRect,
    GetWindowTextLengthW, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible,
    SetForegroundWindow, SetWindowDisplayAffinity, SetWindowLongW, SetWindowPos, ShowWindow,
    ShowWindowAsync, ASFW_ANY, GWL_EXSTYLE, STYLESTRUCT, SWP_FRAMECHANGED, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE, WDA_EXCLUDEFROMCAPTURE, WDA_NONE, WINDOWPOS,
    WM_NCDESTROY, WM_STYLECHANGING, WM_WINDOWPOSCHANGING, WS_EX_APPWINDOW, WS_EX_LAYERED,
    WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
};

pub const WEBVIEW2_BROWSER_ARGS: &str = "--process-per-site --disable-extensions --disable-background-networking --disable-component-update --disable-sync --disable-domain-reliability --js-flags=--optimize-for-size";

static APP_SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);

pub fn mark_app_shutting_down() {
    APP_SHUTTING_DOWN.store(true, Ordering::Release);
}

pub fn is_app_shutting_down() -> bool {
    APP_SHUTTING_DOWN.load(Ordering::Acquire)
}

pub(crate) fn enforce_overlay_ex_style_with_click_through(
    style_new: u32,
    allow_focus: bool,
    force_click_through: bool,
) -> u32 {
    let mut s = (style_new | WS_EX_TOOLWINDOW.0) & !WS_EX_APPWINDOW.0;
    if allow_focus && !force_click_through {
        s &= !WS_EX_NOACTIVATE.0;
    } else {
        s |= WS_EX_NOACTIVATE.0;
    }
    if force_click_through {
        s |= WS_EX_TRANSPARENT.0 | WS_EX_LAYERED.0;
    }
    s
}

pub(crate) fn enforce_overlay_ex_style(style_new: u32, allow_focus: bool) -> u32 {
    enforce_overlay_ex_style_with_click_through(style_new, allow_focus, false)
}

const SETTINGS_STYLE_GUARD_SUBCLASS_ID: usize = 0x4C47_5347;

struct SettingsStyleGuard {
    force_toolwindow: AtomicBool,
    installed: AtomicBool,
}

fn settings_guard_map() -> &'static Mutex<HashMap<isize, Arc<SettingsStyleGuard>>> {
    static MAP: OnceLock<Mutex<HashMap<isize, Arc<SettingsStyleGuard>>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn enforce_settings_ex_style(style_new: u32, force_toolwindow: bool) -> u32 {
    if force_toolwindow {
        (style_new | WS_EX_TOOLWINDOW.0) & !WS_EX_APPWINDOW.0
    } else {
        style_new
    }
}

unsafe extern "system" fn settings_style_guard_proc(
    hwnd: HWND,
    umsg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    uidsubclass: usize,
    dwrefdata: usize,
) -> LRESULT {
    if umsg == WM_STYLECHANGING
        && wparam.0 as i32 == GWL_EXSTYLE.0
        && lparam.0 != 0
        && dwrefdata != 0
    {
        let guard = &*(dwrefdata as *const SettingsStyleGuard);
        if guard.force_toolwindow.load(Ordering::Acquire) {
            let ss = &mut *(lparam.0 as *mut STYLESTRUCT);
            ss.styleNew = enforce_settings_ex_style(ss.styleNew, true);
        }
    } else if umsg == WM_NCDESTROY {
        let _ = RemoveWindowSubclass(hwnd, Some(settings_style_guard_proc), uidsubclass);
        settings_guard_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&(hwnd.0 as isize));
        if dwrefdata != 0 {
            drop(Arc::from_raw(dwrefdata as *const SettingsStyleGuard));
        }
    }
    DefSubclassProc(hwnd, umsg, wparam, lparam)
}

/// Installs a toggleable `WM_STYLECHANGING` subclass on the Settings window so `tao`'s
/// `win.show()` cannot strip `WS_EX_TOOLWINDOW` before Windhawk/DWM intercepts `ShowWindow`.
pub fn install_settings_toolwindow_guard(win: &WebviewWindow, force_toolwindow: bool) {
    let Ok(raw_hwnd) = win.hwnd() else {
        return;
    };
    let key = raw_hwnd.0 as isize;
    let guard = {
        let mut map = settings_guard_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let entry = map
            .entry(key)
            .or_insert_with(|| {
                Arc::new(SettingsStyleGuard {
                    force_toolwindow: AtomicBool::new(force_toolwindow),
                    installed: AtomicBool::new(false),
                })
            })
            .clone();
        entry.force_toolwindow.store(force_toolwindow, Ordering::Release);
        entry
    };

    let hwnd_raw = raw_hwnd.0 as isize;
    let apply_if_forced = move || unsafe {
        if force_toolwindow {
            let hwnd = HWND(hwnd_raw as _);
            let cur = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            let desired = enforce_settings_ex_style(cur, true);
            if desired != cur {
                SetWindowLongW(hwnd, GWL_EXSTYLE, desired as i32);
            }
        }
    };

    if guard.installed.load(Ordering::Acquire) {
        apply_if_forced();
        return;
    }

    let is_owner_thread =
        unsafe { GetWindowThreadProcessId(HWND(hwnd_raw as _), None) == GetCurrentThreadId() };
    let guard_for_install = Arc::clone(&guard);
    let (done_tx, done_rx) = std::sync::mpsc::sync_channel::<()>(1);
    let install_on_current_thread = move || {
        if !guard_for_install.installed.swap(true, Ordering::SeqCst) {
            let hwnd = HWND(hwnd_raw as _);
            let raw_ptr = Arc::into_raw(Arc::clone(&guard_for_install)) as usize;
            let ok = unsafe {
                SetWindowSubclass(
                    hwnd,
                    Some(settings_style_guard_proc),
                    SETTINGS_STYLE_GUARD_SUBCLASS_ID,
                    raw_ptr,
                )
                .as_bool()
            };
            if !ok {
                guard_for_install.installed.store(false, Ordering::SeqCst);
                unsafe {
                    drop(Arc::from_raw(raw_ptr as *const SettingsStyleGuard));
                }
            }
        }
        let _ = done_tx.try_send(());
    };

    if is_owner_thread {
        install_on_current_thread();
    } else if win.run_on_main_thread(install_on_current_thread).is_ok() {
        let _ = done_rx.recv_timeout(std::time::Duration::from_millis(250));
    }

    apply_if_forced();
}

/// Toggles the Settings toolwindow guard flag first and then updates `GWL_EXSTYLE`
/// directly via `SetWindowLongW` (without calling `ShowWindow`).
pub fn set_settings_force_toolwindow(win: &WebviewWindow, force_toolwindow: bool) {
    let Ok(raw_hwnd) = win.hwnd() else {
        return;
    };
    let key = raw_hwnd.0 as isize;
    if let Some(guard) = settings_guard_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .cloned()
    {
        guard.force_toolwindow.store(force_toolwindow, Ordering::Release);
    }
    let hwnd = HWND(raw_hwnd.0 as _);
    unsafe {
        let cur = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        let desired = if force_toolwindow {
            (cur | WS_EX_TOOLWINDOW.0) & !WS_EX_APPWINDOW.0
        } else {
            (cur & !WS_EX_TOOLWINDOW.0) | WS_EX_APPWINDOW.0
        };
        if desired != cur {
            SetWindowLongW(hwnd, GWL_EXSTYLE, desired as i32);
        }
    }
}

pub fn set_window_toolwindow_flag(window: &WebviewWindow, toolwindow: bool) {
    if let Ok(raw_hwnd) = window.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            let desired = if toolwindow {
                (ex_style | WS_EX_TOOLWINDOW.0) & !WS_EX_APPWINDOW.0
            } else {
                (ex_style & !WS_EX_TOOLWINDOW.0) | WS_EX_APPWINDOW.0
            };
            if desired != ex_style {
                SetWindowLongW(hwnd, GWL_EXSTYLE, desired as i32);
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorRect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfoDto {
    pub index: i32,
    pub device_name: String,
    pub label: String,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub work_x: i32,
    pub work_y: i32,
    pub work_w: i32,
    pub work_h: i32,
    pub scale: f64,
    pub is_primary: bool,
}

const MONITORINFOF_PRIMARY_FLAG: u32 = 1;
const MDT_EFFECTIVE_DPI: i32 = 0;

#[link(name = "shcore")]
extern "system" {
    fn GetDpiForMonitor(
        hmonitor: HMONITOR,
        dpitype: i32,
        dpix: *mut u32,
        dpiy: *mut u32,
    ) -> HRESULT;
}

fn get_monitor_dpi_scale(hmon: HMONITOR) -> f64 {
    let mut dpi_x = 0u32;
    let mut dpi_y = 0u32;
    let hr = unsafe { GetDpiForMonitor(hmon, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y) };
    if hr.is_ok() && dpi_x > 0 {
        return (dpi_x as f64 / 96.0).clamp(0.75, 4.0);
    }
    get_primary_monitor_scale()
}

unsafe extern "system" fn enum_monitors_proc(
    hmon: HMONITOR,
    _hdc: HDC,
    _rect: *mut RECT,
    lparam: LPARAM,
) -> BOOL {
    let list = &mut *(lparam.0 as *mut Vec<MonitorInfoDto>);
    let mut info_ex = MONITORINFOEXW::default();
    info_ex.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
    if GetMonitorInfoW(hmon, &mut info_ex as *mut MONITORINFOEXW as *mut MONITORINFO).as_bool() {
        let mr = info_ex.monitorInfo.rcMonitor;
        let wr = info_ex.monitorInfo.rcWork;
        let end = info_ex
            .szDevice
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(info_ex.szDevice.len());
        let device_name = String::from_utf16_lossy(&info_ex.szDevice[..end]);
        let is_primary = (info_ex.monitorInfo.dwFlags & MONITORINFOF_PRIMARY_FLAG) != 0;
        let w = (mr.right - mr.left).max(1);
        let h = (mr.bottom - mr.top).max(1);
        let scale = get_monitor_dpi_scale(hmon);
        list.push(MonitorInfoDto {
            index: 0,
            device_name,
            label: String::new(),
            x: mr.left,
            y: mr.top,
            w,
            h,
            work_x: wr.left,
            work_y: wr.top,
            work_w: (wr.right - wr.left).max(1),
            work_h: (wr.bottom - wr.top).max(1),
            scale,
            is_primary,
        });
    }
    BOOL(1)
}

/// Enumerates all active display monitors sorted primary-first (`index = 0`), then left-to-right.
pub fn list_monitors() -> Vec<MonitorInfoDto> {
    let mut monitors: Vec<MonitorInfoDto> = Vec::new();
    unsafe {
        let ptr = &mut monitors as *mut Vec<MonitorInfoDto> as isize;
        let _ = EnumDisplayMonitors(HDC::default(), None, Some(enum_monitors_proc), LPARAM(ptr));
    }

    if monitors.is_empty() {
        let mon = get_primary_monitor_rect();
        let work = get_primary_work_area();
        let scale = get_primary_monitor_scale();
        return vec![MonitorInfoDto {
            index: 0,
            device_name: "PRIMARY".to_string(),
            label: format!("Monitor 1 (Principal · {}×{})", mon.w, mon.h),
            x: mon.x,
            y: mon.y,
            w: mon.w,
            h: mon.h,
            work_x: work.x,
            work_y: work.y,
            work_w: work.w,
            work_h: work.h,
            scale,
            is_primary: true,
        }];
    }

    monitors.sort_by(|a, b| {
        b.is_primary
            .cmp(&a.is_primary)
            .then_with(|| a.x.cmp(&b.x))
            .then_with(|| a.y.cmp(&b.y))
    });

    for (i, m) in monitors.iter_mut().enumerate() {
        m.index = i as i32;
        m.label = if m.is_primary {
            format!("Monitor {} (Principal · {}×{})", i + 1, m.w, m.h)
        } else {
            format!("Monitor {} ({}×{})", i + 1, m.w, m.h)
        };
    }

    monitors
}

/// Resolves `(monitor_rect, work_area)` for `index`. `-1` or out-of-range returns primary.
pub fn get_monitor_rect_by_index(index: i32) -> (MonitorRect, MonitorRect) {
    if index >= 0 {
        if let Some(m) = list_monitors().into_iter().find(|m| m.index == index) {
            return (
                MonitorRect {
                    x: m.x,
                    y: m.y,
                    w: m.w,
                    h: m.h,
                },
                MonitorRect {
                    x: m.work_x,
                    y: m.work_y,
                    w: m.work_w,
                    h: m.work_h,
                },
            );
        }
    }
    (get_primary_monitor_rect(), get_primary_work_area())
}

/// Resolves `(monitor_rect, work_area, scale)` for the monitor nearest physical point `(x, y)`.
pub fn get_monitor_at_point(x: i32, y: i32) -> (MonitorRect, MonitorRect, f64) {
    unsafe {
        let hmon = MonitorFromPoint(POINT { x, y }, MONITOR_DEFAULTTONEAREST);
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(hmon, &mut info).as_bool() {
            let mr = info.rcMonitor;
            let wr = info.rcWork;
            let scale = get_monitor_dpi_scale(hmon);
            return (
                MonitorRect {
                    x: mr.left,
                    y: mr.top,
                    w: (mr.right - mr.left).max(1),
                    h: (mr.bottom - mr.top).max(1),
                },
                MonitorRect {
                    x: wr.left,
                    y: wr.top,
                    w: (wr.right - wr.left).max(1),
                    h: (wr.bottom - wr.top).max(1),
                },
                scale,
            );
        }
    }
    (
        get_primary_monitor_rect(),
        get_primary_work_area(),
        get_primary_monitor_scale(),
    )
}

static PRIMARY_MONITOR_SCALE_MILLI: AtomicI32 = AtomicI32::new(0);

fn store_primary_monitor_scale(scale: f64) {
    if scale.is_finite() && scale > 0.0 {
        PRIMARY_MONITOR_SCALE_MILLI.store(
            (scale.clamp(0.75, 4.0) * 1000.0).round() as i32,
            Ordering::Release,
        );
    }
}

pub fn get_primary_monitor_scale() -> f64 {
    let cached = PRIMARY_MONITOR_SCALE_MILLI.load(Ordering::Acquire);
    if cached > 0 {
        return (cached as f64 / 1000.0).clamp(0.75, 4.0);
    }
    unsafe {
        let hdc = GetDC(HWND::default());
        if !hdc.0.is_null() {
            let dpi = GetDeviceCaps(hdc, LOGPIXELSX);
            let _ = ReleaseDC(HWND::default(), hdc);
            if dpi > 0 {
                return (dpi as f64 / 96.0).clamp(0.75, 4.0);
            }
        }
    }
    1.0
}

unsafe fn should_hide_native_osd_hwnd(hwnd: HWND, mon: MonitorRect, scale: f64) -> bool {
    // 1. Window must be visible.
    if !IsWindowVisible(hwnd).as_bool() {
        return false;
    }

    // 2. Title must be completely empty (excludes Alt+Tab "Conmutación de tareas" and
    //    "TaskbarExtendedUIFlyout").
    if GetWindowTextLengthW(hwnd) != 0 {
        return false;
    }

    // 3. Owner process must be explorer.exe.
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == 0 {
        return false;
    }
    let Ok(proc_handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
        return false;
    };
    let mut path_buf = [0u16; 1024];
    let mut path_len = path_buf.len() as u32;
    let path_ok = QueryFullProcessImageNameW(
        proc_handle,
        PROCESS_NAME_WIN32,
        PWSTR(path_buf.as_mut_ptr()),
        &mut path_len,
    )
    .is_ok();
    let _ = CloseHandle(proc_handle);
    if !path_ok || path_len == 0 {
        return false;
    }
    let exe_lower = String::from_utf16_lossy(&path_buf[..path_len as usize]).to_ascii_lowercase();
    if !exe_lower.ends_with("\\explorer.exe") {
        return false;
    }

    // 4. Must contain at least one child with class "Windows.UI.Composition.DesktopWindowContentBridge".
    let has_bridge = FindWindowExW(
        hwnd,
        HWND::default(),
        w!("Windows.UI.Composition.DesktopWindowContentBridge"),
        None,
    )
    .is_ok_and(|child| !child.0.is_null());
    if !has_bridge {
        return false;
    }

    // 5. Flyout geometry on primary monitor: 140..=440 × 36..=320 DIP (covers 240×221 DIP
    //    in Windows 11 Build 26200) centered in lower half or top-left quadrant.
    let mut rc = RECT::default();
    if GetWindowRect(hwnd, &mut rc).is_err() {
        return false;
    }
    let phys_w = rc.right - rc.left;
    let phys_h = rc.bottom - rc.top;
    if phys_w <= 0 || phys_h <= 0 {
        return false;
    }
    let dip_w = (phys_w as f64 / scale).round() as i32;
    let dip_h = (phys_h as f64 / scale).round() as i32;
    if !(140..=440).contains(&dip_w) || !(36..=320).contains(&dip_h) {
        return false;
    }
    let cx = rc.left + phys_w / 2;
    let cy = rc.top + phys_h / 2;
    let on_primary = cx >= mon.x && cx <= mon.x + mon.w && cy >= mon.y && cy <= mon.y + mon.h;
    let in_bottom_half = cy >= mon.y + mon.h / 2;
    let in_top_left = cy < mon.y + mon.h / 2 && cx <= mon.x + mon.w / 2;
    on_primary && (in_bottom_half || in_top_left)
}

/// Hides the native Windows brightness/volume hardware flyout when present.
/// Uses `FindWindowExW` directly (reaches ZBID_ABOVELOCK_UX band 18, which `EnumWindows` skips)
/// and enforces 5 strict visibility/title/process/child/geometry checks so Alt+Tab
/// ("Conmutación de tareas") and unrelated Explorer XAML islands are never affected.
pub fn hide_native_hardware_osd_if_present() {
    let mon = get_primary_monitor_rect();
    let scale = get_primary_monitor_scale();
    unsafe {
        let mut cur = HWND::default();
        while let Ok(hwnd) =
            FindWindowExW(HWND::default(), cur, w!("XamlExplorerHostIslandWindow"), None)
        {
            if hwnd.0.is_null() {
                break;
            }
            cur = hwnd;
            if should_hide_native_osd_hwnd(hwnd, mon, scale) {
                let _ = ShowWindowAsync(hwnd, SW_HIDE);
            }
        }
    }
}

/// Returns the physical-pixel bounding rectangle of the primary monitor.
pub fn get_primary_monitor_rect() -> MonitorRect {
    unsafe {
        let hmon = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(hmon, &mut info).as_bool() {
            let r = info.rcMonitor;
            return MonitorRect {
                x: r.left,
                y: r.top,
                w: (r.right - r.left).max(1),
                h: (r.bottom - r.top).max(1),
            };
        }
    }
    MonitorRect {
        x: 0,
        y: 0,
        w: 1920,
        h: 1080,
    }
}

/// Returns the physical-pixel work area rectangle (excluding Windows taskbar).
pub fn get_primary_work_area() -> MonitorRect {
    unsafe {
        let hmon = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(hmon, &mut info).as_bool() {
            let r = info.rcWork;
            return MonitorRect {
                x: r.left,
                y: r.top,
                w: (r.right - r.left).max(1),
                h: (r.bottom - r.top).max(1),
            };
        }
    }
    get_primary_monitor_rect()
}

pub fn set_window_allow_focus(window: &WebviewWindow, allow: bool) {
    if let Ok(raw_hwnd) = window.hwnd() {
        let key = raw_hwnd.0 as isize;
        if let Some(guard) = overlay_guard_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .cloned()
        {
            guard.allow_focus.store(allow, Ordering::Release);
        }
        let _ = window.set_focusable(allow);
        let hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE);
            let desired = enforce_overlay_ex_style(ex_style as u32, allow) as i32;
            if desired != ex_style {
                SetWindowLongW(hwnd, GWL_EXSTYLE, desired);
            }
            let _ = SetWindowPos(
                hwnd,
                HWND::default(),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
    }
}

fn is_shell_transient_window(hwnd: HWND) -> bool {
    unsafe {
        let mut cls = [0u16; 128];
        let len = GetClassNameW(hwnd, &mut cls);
        if len > 0 {
            let name = String::from_utf16_lossy(&cls[..len as usize]);
            return matches!(
                name.as_str(),
                "Shell_TrayWnd" | "Shell_SecondaryTrayWnd" | "Windows.UI.Core.CoreWindow"
            );
        }
    }
    false
}

/// Reliably gives foreground keyboard focus to an overlay window, even when triggered from
/// a background hook (such as the Windows key) while another app owns the foreground.
/// Returns the previously focused non-shell HWND so focus can be restored on panel close.
pub fn focus_overlay_window(window: &WebviewWindow) -> Option<isize> {
    if let Ok(raw_hwnd) = window.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            let fg = GetForegroundWindow();
            let mut fg_pid = 0u32;
            let fg_thread = if !fg.0.is_null() {
                GetWindowThreadProcessId(fg, Some(&mut fg_pid))
            } else {
                0
            };
            let current_pid = GetCurrentProcessId();
            let prev_fg = if !fg.0.is_null()
                && fg != hwnd
                && fg_pid != current_pid
                && !is_shell_transient_window(fg)
            {
                Some(fg.0 as isize)
            } else {
                None
            };
            let target_thread = {
                let t = GetWindowThreadProcessId(hwnd, None);
                if t != 0 {
                    t
                } else {
                    GetCurrentThreadId()
                }
            };
            let attached = fg_thread != 0
                && fg_thread != target_thread
                && AttachThreadInput(target_thread, fg_thread, true).as_bool();
            let _ = AllowSetForegroundWindow(ASFW_ANY);
            let _ = BringWindowToTop(hwnd);
            let _ = SetForegroundWindow(hwnd);
            let _ = SetFocus(hwnd);
            if attached {
                let _ = AttachThreadInput(target_thread, fg_thread, false);
            }
            return prev_fg;
        }
    }
    None
}

/// Restores foreground focus to `prev_raw_hwnd` if `window` still holds foreground focus
/// when the overlay panel closes.
pub fn restore_focus_if_current(window: &WebviewWindow, prev_raw_hwnd: isize) {
    if prev_raw_hwnd == 0 {
        return;
    }
    if let Ok(raw_hwnd) = window.hwnd() {
        let dock_hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            let fg = GetForegroundWindow();
            if fg != dock_hwnd {
                return;
            }
            let prev = HWND(prev_raw_hwnd as _);
            if !IsWindow(prev).as_bool()
                || !IsWindowVisible(prev).as_bool()
                || IsIconic(prev).as_bool()
                || is_shell_transient_window(prev)
            {
                return;
            }
            let dock_thread = {
                let t = GetWindowThreadProcessId(dock_hwnd, None);
                if t != 0 {
                    t
                } else {
                    GetCurrentThreadId()
                }
            };
            let prev_thread = GetWindowThreadProcessId(prev, None);
            let attached = prev_thread != 0
                && prev_thread != dock_thread
                && AttachThreadInput(dock_thread, prev_thread, true).as_bool();
            let _ = SetForegroundWindow(prev);
            if attached {
                let _ = AttachThreadInput(dock_thread, prev_thread, false);
            }
        }
    }
}

/// Toggles `WDA_EXCLUDEFROMCAPTURE` vs `WDA_NONE` (e.g. during temporary screenshot capture freezes).
/// Avoids redundant `SetWindowDisplayAffinity` calls (which can trigger DWM black flashes).
pub fn set_window_capture_excluded(window: &WebviewWindow, excluded: bool) {
    if let Ok(raw_hwnd) = window.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            let affinity = if excluded {
                WDA_EXCLUDEFROMCAPTURE
            } else {
                WDA_NONE
            };
            let mut current = 0u32;
            if GetWindowDisplayAffinity(hwnd, &mut current).is_ok() && current == affinity.0 {
                return;
            }
            let _ = SetWindowDisplayAffinity(hwnd, affinity);
        }
    }
}

const POSITION_LOCK_SUBCLASS_ID: usize = 0x4C47_504C;

struct OverlayWindowGuard {
    lock_pos: AtomicBool,
    target_x: AtomicI32,
    target_y: AtomicI32,
    allow_focus: AtomicBool,
    force_click_through: AtomicBool,
    installed: AtomicBool,
}

fn overlay_guard_map() -> &'static Mutex<HashMap<isize, Arc<OverlayWindowGuard>>> {
    static MAP: OnceLock<Mutex<HashMap<isize, Arc<OverlayWindowGuard>>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

unsafe extern "system" fn overlay_window_subclass_proc(
    hwnd: HWND,
    umsg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    uidsubclass: usize,
    dwrefdata: usize,
) -> LRESULT {
    if umsg == WM_WINDOWPOSCHANGING && lparam.0 != 0 && dwrefdata != 0 {
        let guard = &*(dwrefdata as *const OverlayWindowGuard);
        if guard.lock_pos.load(Ordering::Acquire) {
            let wp = &mut *(lparam.0 as *mut WINDOWPOS);
            if (wp.flags & SWP_NOMOVE).0 == 0 {
                wp.x = guard.target_x.load(Ordering::Relaxed);
                wp.y = guard.target_y.load(Ordering::Relaxed);
            }
        }
    } else if umsg == WM_STYLECHANGING
        && wparam.0 as i32 == GWL_EXSTYLE.0
        && lparam.0 != 0
        && dwrefdata != 0
    {
        let guard = &*(dwrefdata as *const OverlayWindowGuard);
        let ss = &mut *(lparam.0 as *mut STYLESTRUCT);
        ss.styleNew = enforce_overlay_ex_style_with_click_through(
            ss.styleNew,
            guard.allow_focus.load(Ordering::Acquire),
            guard.force_click_through.load(Ordering::Acquire),
        );
    } else if umsg == WM_NCDESTROY {
        let _ = RemoveWindowSubclass(hwnd, Some(overlay_window_subclass_proc), uidsubclass);
        overlay_guard_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&(hwnd.0 as isize));
        if dwrefdata != 0 {
            drop(Arc::from_raw(dwrefdata as *const OverlayWindowGuard));
        }
    }
    DefSubclassProc(hwnd, umsg, wparam, lparam)
}

/// Installs the unified overlay subclass guarding `WS_EX_TOOLWINDOW` / `WS_EX_APPWINDOW` /
/// `WS_EX_NOACTIVATE` via `WM_STYLECHANGING`, and optionally locking position via
/// `WM_WINDOWPOSCHANGING` when `lock_pos` is `true`.
/// Calling with `lock_pos = false` never clobbers an already-locked position.
pub fn install_overlay_style_guard(
    win: &WebviewWindow,
    lock_pos: bool,
    target_x: i32,
    target_y: i32,
) {
    let Ok(raw_hwnd) = win.hwnd() else {
        return;
    };
    let key = raw_hwnd.0 as isize;
    let guard = {
        let mut map = overlay_guard_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let entry = map
            .entry(key)
            .or_insert_with(|| {
                Arc::new(OverlayWindowGuard {
                    lock_pos: AtomicBool::new(lock_pos),
                    target_x: AtomicI32::new(target_x),
                    target_y: AtomicI32::new(target_y),
                    allow_focus: AtomicBool::new(false),
                    force_click_through: AtomicBool::new(false),
                    installed: AtomicBool::new(false),
                })
            })
            .clone();
        if lock_pos {
            entry.target_x.store(target_x, Ordering::Release);
            entry.target_y.store(target_y, Ordering::Release);
            entry.lock_pos.store(true, Ordering::Release);
        }
        entry
    };

    let hwnd_raw = raw_hwnd.0 as isize;
    let allow_focus = guard.allow_focus.load(Ordering::Acquire);
    let force_click_through = guard.force_click_through.load(Ordering::Acquire);
    let apply_style = || unsafe {
        let hwnd = HWND(hwnd_raw as _);
        let cur = GetWindowLongW(hwnd, GWL_EXSTYLE);
        let desired = enforce_overlay_ex_style_with_click_through(
            cur as u32,
            allow_focus,
            force_click_through,
        ) as i32;
        if desired != cur {
            SetWindowLongW(hwnd, GWL_EXSTYLE, desired);
        }
    };

    if guard.installed.load(Ordering::Acquire) {
        apply_style();
        return;
    }

    let is_owner_thread =
        unsafe { GetWindowThreadProcessId(HWND(hwnd_raw as _), None) == GetCurrentThreadId() };
    let guard_for_install = Arc::clone(&guard);
    let install_on_current_thread = move || {
        if guard_for_install.installed.swap(true, Ordering::SeqCst) {
            return;
        }
        let hwnd = HWND(hwnd_raw as _);
        let raw_ptr = Arc::into_raw(Arc::clone(&guard_for_install)) as usize;
        let ok = unsafe {
            SetWindowSubclass(
                hwnd,
                Some(overlay_window_subclass_proc),
                POSITION_LOCK_SUBCLASS_ID,
                raw_ptr,
            )
            .as_bool()
        };
        if !ok {
            guard_for_install.installed.store(false, Ordering::SeqCst);
            unsafe {
                drop(Arc::from_raw(raw_ptr as *const OverlayWindowGuard));
            }
        }
    };

    if is_owner_thread {
        install_on_current_thread();
    } else {
        let _ = win.run_on_main_thread(install_on_current_thread);
    }

    apply_style();
}

/// Locks `WS_EX_TRANSPARENT | WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE` inside the
/// `WM_STYLECHANGING` overlay guard so neither `tao`, DWM, nor WebView2 can revoke click-through.
pub fn set_overlay_force_click_through(win: &WebviewWindow, click_through: bool) {
    let Ok(raw_hwnd) = win.hwnd() else {
        return;
    };
    let key = raw_hwnd.0 as isize;
    let allow_focus = if let Some(guard) = overlay_guard_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .cloned()
    {
        guard
            .force_click_through
            .store(click_through, Ordering::Release);
        guard.allow_focus.load(Ordering::Acquire)
    } else {
        false
    };
    let _ = win.set_ignore_cursor_events(click_through);
    let hwnd = HWND(raw_hwnd.0 as _);
    unsafe {
        let cur = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        let desired = enforce_overlay_ex_style_with_click_through(cur, allow_focus, click_through);
        if desired != cur {
            SetWindowLongW(hwnd, GWL_EXSTYLE, desired as i32);
        }
        let _ = SetWindowPos(
            hwnd,
            HWND::default(),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        );
    }
}

/// Installs the unified overlay subclass with position locking enabled so
/// `SPI_SETWORKAREA` and `ABM_SETPOS` cannot shift `notch` / `dock` off-anchor when exiting
/// fullscreen. The locked `(target_x, target_y)` coordinates are updated exclusively by
/// `move_and_resize_if_changed`.
pub fn install_position_lock_subclass(win: &WebviewWindow, target_x: i32, target_y: i32) {
    install_overlay_style_guard(win, true, target_x, target_y);
}

pub fn move_and_resize_if_changed(win: &WebviewWindow, x: i32, y: i32, phys_w: i32, phys_h: i32) {
    if let Ok(raw_hwnd) = win.hwnd() {
        let key = raw_hwnd.0 as isize;
        let map = overlay_guard_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(guard) = map.get(&key) {
            guard.target_x.store(x, Ordering::Release);
            guard.target_y.store(y, Ordering::Release);
        }
    }
    let target_w = phys_w.max(1) as u32;
    let target_h = phys_h.max(1) as u32;
    let size_differs = win
        .outer_size()
        .map(|s| s.width != target_w || s.height != target_h)
        .unwrap_or(true);
    if size_differs {
        let _ = win.set_size(PhysicalSize::new(target_w, target_h));
    }
    let pos_differs = win
        .outer_position()
        .map(|p| p.x != x || p.y != y)
        .unwrap_or(true);
    if pos_differs {
        let _ = win.set_position(PhysicalPosition::new(x, y));
    }
}

pub fn compute_notch_bounds(mon: MonitorRect, scale: f64) -> (i32, i32, i32, i32) {
    let phys_w = (520.0 * scale).round() as i32;
    let phys_h = (340.0 * scale).round() as i32;
    let x = mon.x + (mon.w - phys_w) / 2;
    let y = mon.y;
    (x, y, phys_w, phys_h)
}

pub fn compute_dock_bounds(
    mon: MonitorRect,
    work: MonitorRect,
    scale: f64,
    hide_taskbar: bool,
    dock_visual_style: &str,
) -> (i32, i32, i32, i32, i32) {
    let phys_w = if dock_visual_style == "full-width" {
        mon.w.max(320)
    } else {
        ((980.0 * scale).round() as i32).min(mon.w - 16).max(320)
    };
    let phys_h = ((648.0 * scale).round() as i32).min(mon.h - 16).max(320);
    let anchor_bottom = if hide_taskbar {
        mon.y + mon.h
    } else {
        get_native_taskbar_top(mon, work)
    };
    let x = if dock_visual_style == "full-width" {
        mon.x
    } else {
        mon.x + (mon.w - phys_w) / 2
    };
    let y = anchor_bottom - phys_h;
    (x, y, phys_w, phys_h, anchor_bottom)
}

fn get_native_taskbar_top(mon: MonitorRect, work: MonitorRect) -> i32 {
    unsafe {
        if let Ok(tb) = FindWindowW(w!("Shell_TrayWnd"), None) {
            if !tb.0.is_null() && IsWindowVisible(tb).as_bool() {
                let mut rc = RECT::default();
                if GetWindowRect(tb, &mut rc).is_ok()
                    && rc.left < mon.x + mon.w
                    && rc.right > mon.x
                    && rc.top > mon.y + mon.h / 2
                    && rc.top <= mon.y + mon.h
                {
                    return rc.top;
                }
            }
        }
    }
    work.y + work.h
}

pub(crate) fn dedup_hwnd_insert(list: &mut Vec<isize>, raw: isize) {
    if raw == 0 {
        return;
    }
    if !list.contains(&raw) {
        list.push(raw);
    }
}

pub(crate) fn dedup_hwnd_remove(list: &mut Vec<isize>, raw: isize) {
    list.retain(|&h| h != raw);
}

static REGISTERED_OVERLAY_HWNDS: OnceLock<Mutex<Vec<isize>>> = OnceLock::new();

pub fn register_overlay_hwnd(window: &WebviewWindow) {
    if let Ok(raw_hwnd) = window.hwnd() {
        let raw = raw_hwnd.0 as isize;
        let mut list = REGISTERED_OVERLAY_HWNDS
            .get_or_init(|| Mutex::new(Vec::new()))
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        dedup_hwnd_insert(&mut list, raw);
    }
}

pub fn unregister_overlay_hwnd(window: &WebviewWindow) {
    if let Ok(raw_hwnd) = window.hwnd() {
        let raw = raw_hwnd.0 as isize;
        if let Some(m) = REGISTERED_OVERLAY_HWNDS.get() {
            let mut list = m.lock().unwrap_or_else(|e| e.into_inner());
            dedup_hwnd_remove(&mut list, raw);
        }
    }
}

/// Disables DWM open/close window transitions so Windows never animates a black backing
/// surface over transparent WebView2 HWNDs.
pub fn disable_window_transitions(window: &WebviewWindow) {
    if let Ok(raw_hwnd) = window.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            let val = BOOL(1);
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_TRANSITIONS_FORCEDISABLED,
                &val as *const _ as *const _,
                std::mem::size_of::<BOOL>() as u32,
            );
        }
    }
}

/// Immediately forces toolwindow style, disables transitions, cloaks, and hides every live
/// registered overlay HWND, then flushes DWM twice so the clean desktop frame is committed
/// before WebView2 tears down.
pub fn hide_all_registered_hwnds_immediate() {
    mark_app_shutting_down();
    let snapshot: Vec<isize> = if let Some(m) = REGISTERED_OVERLAY_HWNDS.get() {
        m.lock().unwrap_or_else(|e| e.into_inner()).clone()
    } else {
        Vec::new()
    };
    unsafe {
        let val = BOOL(1);
        for raw in snapshot {
            if raw == 0 {
                continue;
            }
            let hwnd = HWND(raw as _);
            if IsWindow(hwnd).as_bool() {
                let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
                let desired = (ex_style | WS_EX_TOOLWINDOW.0) & !WS_EX_APPWINDOW.0;
                if desired != ex_style {
                    SetWindowLongW(hwnd, GWL_EXSTYLE, desired as i32);
                }
                let _ = DwmSetWindowAttribute(
                    hwnd,
                    DWMWA_TRANSITIONS_FORCEDISABLED,
                    &val as *const _ as *const _,
                    std::mem::size_of::<BOOL>() as u32,
                );
                let _ = DwmSetWindowAttribute(
                    hwnd,
                    DWMWA_CLOAK,
                    &val as *const _ as *const _,
                    std::mem::size_of::<BOOL>() as u32,
                );
                let _ = ShowWindow(hwnd, SW_HIDE);
            }
        }
        let _ = DwmFlush();
        let _ = DwmFlush();
    }
}

/// Cloaks and hides a single window before destruction, unregisters its HWND, and flushes
/// DWM twice so WebView2's DirectComposition teardown cannot flash a black rectangle.
pub fn cloak_and_hide_window_before_destroy(window: &WebviewWindow) {
    set_window_toolwindow_flag(window, true);
    disable_window_transitions(window);
    set_window_cloaked(window, true);
    if let Ok(raw_hwnd) = window.hwnd() {
        unsafe {
            let _ = ShowWindow(HWND(raw_hwnd.0 as _), SW_HIDE);
        }
    }
    unregister_overlay_hwnd(window);
    unsafe {
        let _ = DwmFlush();
        let _ = DwmFlush();
    }
}

/// Cloaks and hides every known Tauri WebView window as well as all registered overlay HWNDs.
pub fn cloak_and_hide_all_windows(app: &AppHandle) {
    mark_app_shutting_down();
    for win in app.webview_windows().values() {
        set_window_toolwindow_flag(win, true);
        disable_window_transitions(win);
        set_window_cloaked(win, true);
        if let Ok(raw_hwnd) = win.hwnd() {
            unsafe {
                let _ = ShowWindow(HWND(raw_hwnd.0 as _), SW_HIDE);
            }
        }
    }
    hide_all_registered_hwnds_immediate();
}

/// Toggles `DWMWA_CLOAK` so fullscreen suppression hides overlay composition without tearing
/// down WebView2's transparent DirectComposition swap-chain (avoiding black rectangles).
pub fn set_window_cloaked(window: &WebviewWindow, cloaked: bool) {
    if let Ok(raw_hwnd) = window.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            let val = BOOL(if cloaked { 1 } else { 0 });
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_CLOAK,
                &val as *const _ as *const _,
                std::mem::size_of::<BOOL>() as u32,
            );
        }
    }
}

/// Applies Win32 overlay attributes:
/// - `WDA_EXCLUDEFROMCAPTURE` / `WDA_NONE`: prevents self-capture unless user enabled capture mode
/// - `WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`: hidden from Alt+Tab, never steals focus
/// - `DWMWCP_DONOTROUND`: prevents DWM from clipping our custom WebGL2 SDF shapes
pub fn configure_overlay_window(window: &WebviewWindow, capture_excluded: bool) {
    register_overlay_hwnd(window);
    disable_window_transitions(window);
    set_window_capture_excluded(window, capture_excluded);
    install_overlay_style_guard(window, false, 0, 0);
    if let Ok(raw_hwnd) = window.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE);
            let desired = enforce_overlay_ex_style(ex_style as u32, false) as i32;
            if desired != ex_style {
                SetWindowLongW(hwnd, GWL_EXSTYLE, desired);
            }

            let corner_pref = DWMWCP_DONOTROUND;
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &corner_pref as *const _ as *const _,
                std::mem::size_of_val(&corner_pref) as u32,
            );
        }
    }
}

/// Applies native Windows 11 rounded corners to the dedicated frameless Settings window.
pub fn configure_settings_window(window: &WebviewWindow) {
    register_overlay_hwnd(window);
    disable_window_transitions(window);
    if let Ok(raw_hwnd) = window.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            let corner_pref = DWMWCP_ROUND;
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &corner_pref as *const _ as *const _,
                std::mem::size_of_val(&corner_pref) as u32,
            );
        }
    }
}

pub type InitialOverlayLayout = (MonitorRect, (i32, i32, i32, i32), (i32, i32, i32, i32));

/// Positions `notch` (top-center) and `side-hud` (right-edge vertically centered)
/// and registers their physical screen coordinates in `BackdropStore`.
pub fn position_initial_windows(
    app: &AppHandle,
    store: &BackdropStore,
    capture_excluded: bool,
    keep_cloaked_until_ready: bool,
) -> InitialOverlayLayout {
    let mon = get_primary_monitor_rect();

    let mut notch_rect = (mon.x + (mon.w - 520) / 2, mon.y, 520, 340);
    if let Some(notch) = app.get_webview_window("notch") {
        if keep_cloaked_until_ready {
            set_window_cloaked(&notch, true);
        }
        configure_overlay_window(&notch, capture_excluded);
        let scale = notch.scale_factor().unwrap_or(1.0);
        store_primary_monitor_scale(scale);
        let (x, y, phys_w, phys_h) = compute_notch_bounds(mon, scale);
        move_and_resize_if_changed(&notch, x, y, phys_w, phys_h);
        install_position_lock_subclass(&notch, x, y);
        if keep_cloaked_until_ready {
            let _ = notch.show();
            set_window_cloaked(&notch, true);
        }
        // Start with compact pill hit rect; NotchApp refines this once mounted.
        let compact_w = (224.0 * scale).round() as i32;
        let compact_h = (46.0 * scale).round() as i32;
        let compact_x = x + (phys_w - compact_w) / 2;
        let compact_y = y + (4.0 * scale).round() as i32;
        notch_rect = (compact_x, compact_y, compact_w, compact_h);
        store.set_region("notch", x, y, phys_w as u32, phys_h as u32, true);
    }

    let scale = app
        .get_webview_window("notch")
        .or_else(|| app.get_webview_window("dock"))
        .and_then(|w| w.scale_factor().ok())
        .unwrap_or_else(get_primary_monitor_scale);
    let ((hud_x, hud_y, hud_w, hud_h), mut hud_rect) =
        crate::window_mgr::side_hud::compute_side_hud_bounds(mon, scale);
    if let Some(hud) = app.get_webview_window("side-hud") {
        set_window_cloaked(&hud, true);
        configure_overlay_window(&hud, capture_excluded);
        let _ = hud.set_ignore_cursor_events(true);
        let hscale = hud.scale_factor().unwrap_or(scale);
        let ((hx, hy, hw, hh), hrect) =
            crate::window_mgr::side_hud::compute_side_hud_bounds(mon, hscale);
        move_and_resize_if_changed(&hud, hx, hy, hw, hh);
        if keep_cloaked_until_ready {
            let _ = hud.show();
            set_window_cloaked(&hud, true);
        }
        hud_rect = hrect;
        store.set_region("side-hud", hx, hy, hw as u32, hh as u32, false);
    } else {
        // Keep lazy side-hud bounds known to BackdropStore without allocating a WebView2 yet.
        store.set_region("side-hud", hud_x, hud_y, hud_w as u32, hud_h as u32, false);
    }

    (mon, notch_rect, hud_rect)
}

/// Positions the top-center `notch` window on `monitor_index` (`-1` = primary)
/// and registers its DXGI capture region. Returns the default compact pill hit rect.
pub fn position_notch_window_on_monitor(
    app: &AppHandle,
    store: &BackdropStore,
    monitor_index: i32,
    visible: bool,
    capture_excluded: bool,
    keep_cloaked_until_ready: bool,
) -> (i32, i32, i32, i32) {
    let (mon, _) = get_monitor_rect_by_index(monitor_index);
    if let Some(notch) = app.get_webview_window("notch") {
        if keep_cloaked_until_ready {
            set_window_cloaked(&notch, true);
        }
        configure_overlay_window(&notch, capture_excluded);
        let scale = notch.scale_factor().unwrap_or(1.0);
        if monitor_index <= 0 {
            store_primary_monitor_scale(scale);
        }
        let (x, y, phys_w, phys_h) = compute_notch_bounds(mon, scale);
        move_and_resize_if_changed(&notch, x, y, phys_w, phys_h);
        install_position_lock_subclass(&notch, x, y);
        if keep_cloaked_until_ready {
            if !visible {
                let _ = notch.set_ignore_cursor_events(true);
            }
            let _ = notch.show();
            set_window_cloaked(&notch, true);
        } else if visible {
            set_window_cloaked(&notch, false);
        } else {
            let _ = notch.set_ignore_cursor_events(true);
            set_window_cloaked(&notch, true);
        }
        store.set_region("notch", x, y, phys_w as u32, phys_h as u32, visible);
        let compact_w = (224.0 * scale).round() as i32;
        let compact_h = (46.0 * scale).round() as i32;
        let compact_x = x + (phys_w - compact_w) / 2;
        let compact_y = y + (4.0 * scale).round() as i32;
        return (compact_x, compact_y, compact_w, compact_h);
    }
    (mon.x + (mon.w - 520) / 2, mon.y, 520, 340)
}

/// Positions the bottom-center `dock` window on `monitor_index` (`-1` = primary)
/// and registers its DXGI capture region.
/// Returns the default physical-pixel hit rect for dynamic click-through.
#[allow(clippy::too_many_arguments)]
pub fn position_dock_window_on_monitor(
    app: &AppHandle,
    store: &BackdropStore,
    monitor_index: i32,
    hide_taskbar: bool,
    visible: bool,
    capture_excluded: bool,
    dock_visual_style: &str,
    keep_cloaked_until_ready: bool,
) -> (i32, i32, i32, i32) {
    let (mon, work) = get_monitor_rect_by_index(monitor_index);

    if let Some(dock) = app.get_webview_window("dock") {
        if keep_cloaked_until_ready {
            set_window_cloaked(&dock, true);
        }
        configure_overlay_window(&dock, capture_excluded);
        let scale = dock.scale_factor().unwrap_or(1.0);
        let (x, y, phys_w, phys_h, anchor_bottom) =
            compute_dock_bounds(mon, work, scale, hide_taskbar, dock_visual_style);
        move_and_resize_if_changed(&dock, x, y, phys_w, phys_h);
        install_position_lock_subclass(&dock, x, y);

        if keep_cloaked_until_ready {
            if !visible {
                let _ = dock.set_ignore_cursor_events(true);
            }
            let _ = dock.show();
            set_window_cloaked(&dock, true);
        } else if visible {
            set_window_cloaked(&dock, false);
        } else {
            let _ = dock.set_ignore_cursor_events(true);
            set_window_cloaked(&dock, true);
        }

        store.set_region("dock", x, y, phys_w as u32, phys_h as u32, visible);
        let _ = app.emit("dock:reposition", ());

        let pill_w = (480.0 * scale).round() as i32;
        let pill_h = (66.0 * scale).round() as i32;
        let pill_x = x + (phys_w - pill_w) / 2;
        let pill_y = anchor_bottom - pill_h - (8.0 * scale).round() as i32;
        return (pill_x, pill_y, pill_w, pill_h);
    }

    (mon.x + (mon.w - 480) / 2, mon.y + mon.h - 74, 480, 66)
}

/// Positions the bottom-center `dock` window on the primary monitor and registers its DXGI capture region.
/// Returns the default physical-pixel hit rect for dynamic click-through.
pub fn position_dock_window(
    app: &AppHandle,
    store: &BackdropStore,
    hide_taskbar: bool,
    visible: bool,
    capture_excluded: bool,
    dock_visual_style: &str,
    keep_cloaked_until_ready: bool,
) -> (i32, i32, i32, i32) {
    position_dock_window_on_monitor(
        app,
        store,
        -1,
        hide_taskbar,
        visible,
        capture_excluded,
        dock_visual_style,
        keep_cloaked_until_ready,
    )
}

/// Moves the `side-hud` overlay to the right edge of `mon`, updates its backdrop region,
/// and returns its new physical-pixel `hud_panel_rect`.
pub fn reposition_side_hud_to_monitor(
    app: &AppHandle,
    backdrop: &Arc<BackdropStore>,
    mon: MonitorRect,
    scale: f64,
) -> (i32, i32, i32, i32) {
    let safe_scale = if scale.is_finite() && scale > 0.1 {
        scale
    } else {
        1.0
    };
    let phys_w = (228.0 * safe_scale).round() as i32;
    let phys_h = (310.0 * safe_scale).round() as i32;
    let x = mon.x + mon.w - phys_w;
    let y = mon.y + (mon.h - phys_h) / 2;
    if let Some(hud) = app.get_webview_window("side-hud") {
        move_and_resize_if_changed(&hud, x, y, phys_w, phys_h);
        backdrop.set_region("side-hud", x, y, phys_w as u32, phys_h as u32, true);
    }
    let panel_w = (156.0 * safe_scale).round() as i32;
    let panel_x = mon.x + mon.w - panel_w;
    (panel_x, y, panel_w, phys_h)
}

/// Synchronizes secondary-monitor duplicated Dock windows (`dock-sec-{idx}`).
/// New windows are created cloaked with `install_overlay_style_guard` and
/// `set_window_capture_excluded` before showing, remaining cloaked until `mark_overlay_ready`.
pub fn sync_secondary_dock_windows(
    app: &AppHandle,
    backdrop: &Arc<BackdropStore>,
    settings: &AppSettings,
    visible: bool,
) {
    if is_app_shutting_down() {
        return;
    }
    let monitors = list_monitors();
    let primary_dock_idx = if settings.dock_monitor_index >= 0
        && monitors.iter().any(|m| m.index == settings.dock_monitor_index)
    {
        settings.dock_monitor_index
    } else {
        monitors
            .iter()
            .find(|m| m.is_primary)
            .map(|m| m.index)
            .unwrap_or(0)
    };

    let desired_monitors: Vec<MonitorInfoDto> =
        if settings.dock_duplicate_secondary && settings.dock_enabled && monitors.len() > 1 {
            monitors
                .into_iter()
                .filter(|m| m.index != primary_dock_idx)
                .collect()
        } else {
            Vec::new()
        };

    let desired_labels: HashSet<String> = desired_monitors
        .iter()
        .map(|m| format!("dock-sec-{}", m.index))
        .collect();

    // Remove any stale secondary dock windows.
    let existing_sec: Vec<(String, WebviewWindow)> = app
        .webview_windows()
        .into_iter()
        .filter(|(label, _)| label.starts_with("dock-sec-"))
        .collect();
    for (label, win) in existing_sec {
        if !desired_labels.contains(&label) {
            cloak_and_hide_window_before_destroy(&win);
            let _ = win.close();
            backdrop.remove_region(&label);
        }
    }

    let capture_excluded = !backdrop.is_capture_paused();
    for m in desired_monitors {
        let label = format!("dock-sec-{}", m.index);
        let mon = MonitorRect {
            x: m.x,
            y: m.y,
            w: m.w,
            h: m.h,
        };
        let work = MonitorRect {
            x: m.work_x,
            y: m.work_y,
            w: m.work_w,
            h: m.work_h,
        };

        if let Some(win) = app.get_webview_window(&label) {
            set_window_capture_excluded(&win, capture_excluded);
            let scale = win.scale_factor().unwrap_or(m.scale);
            let (x, y, phys_w, phys_h, _) =
                compute_dock_bounds(mon, work, scale, false, &settings.dock_visual_style);
            move_and_resize_if_changed(&win, x, y, phys_w, phys_h);
            install_position_lock_subclass(&win, x, y);
            if visible {
                let _ = win.set_ignore_cursor_events(false);
                set_window_cloaked(&win, false);
            } else {
                let _ = win.set_ignore_cursor_events(true);
                set_window_cloaked(&win, true);
            }
            backdrop.set_region(&label, x, y, phys_w as u32, phys_h as u32, visible);
            continue;
        }

        let url = format!(
            "index.html?window=dock&secondary=1&monitor={}",
            m.index
        );
        let Ok(win) = WebviewWindowBuilder::new(app, &label, WebviewUrl::App(url.into()))
            .additional_browser_args(WEBVIEW2_BROWSER_ARGS)
            .title(format!("Lumina Dock {}", m.index + 1))
            .transparent(true)
            .decorations(false)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .focused(false)
            .visible(false)
            .build()
        else {
            continue;
        };

        set_window_cloaked(&win, true);
        configure_overlay_window(&win, capture_excluded);
        let scale = win.scale_factor().unwrap_or(m.scale);
        let (x, y, phys_w, phys_h, _) =
            compute_dock_bounds(mon, work, scale, false, &settings.dock_visual_style);
        move_and_resize_if_changed(&win, x, y, phys_w, phys_h);
        install_position_lock_subclass(&win, x, y);
        let _ = win.set_ignore_cursor_events(true);
        let _ = win.show();
        // Remain cloaked until frontend signals `mark_overlay_ready`.
        set_window_cloaked(&win, true);
        backdrop.set_region(&label, x, y, phys_w as u32, phys_h as u32, visible);

        let win_ev = win.clone();
        let backdrop_ev = Arc::clone(backdrop);
        let label_ev = label.clone();
        win.on_window_event(move |event| match event {
            WindowEvent::CloseRequested { .. } => {
                cloak_and_hide_window_before_destroy(&win_ev);
            }
            WindowEvent::Destroyed => {
                unregister_overlay_hwnd(&win_ev);
                backdrop_ev.remove_region(&label_ev);
            }
            _ => {}
        });
    }
}

/// Repositions `notch`, `side-hud`, and `dock` after monitor/resolution/DPI/work-area changes,
/// preserving fullscreen suppression state, emits `"dock:reposition"`, and optionally requests
/// a DXGI backdrop reload (only when `mon` or `scale_milli` changed, never on work-area-only changes).
pub fn reposition_all_overlays(
    app: &AppHandle,
    backdrop: &BackdropStore,
    interaction: &InteractionState,
    settings: &AppSettings,
    brightness: &BrightnessController,
    reload_dxgi: bool,
    dock_ready: bool,
) {
    if is_app_shutting_down() {
        return;
    }
    let snap = interaction.snapshot();
    let capture_excluded = !backdrop.is_capture_paused();
    let mon = get_primary_monitor_rect();
    let (notch_mon, _) = get_monitor_rect_by_index(settings.notch_monitor_index);

    let mut notch_rect = snap.notch_hit_rect;
    if let Some(notch) = app.get_webview_window("notch") {
        let scale = notch.scale_factor().unwrap_or(1.0);
        if settings.notch_monitor_index <= 0 {
            store_primary_monitor_scale(scale);
        }
        let (x, y, phys_w, phys_h) = compute_notch_bounds(notch_mon, scale);
        move_and_resize_if_changed(&notch, x, y, phys_w, phys_h);
        install_position_lock_subclass(&notch, x, y);
        set_window_capture_excluded(&notch, capture_excluded);
        let compact_w = (224.0 * scale).round() as i32;
        let compact_h = (46.0 * scale).round() as i32;
        let compact_x = x + (phys_w - compact_w) / 2;
        let compact_y = y + (4.0 * scale).round() as i32;
        if !reload_dxgi && snap.notch_hit_rect.3 > compact_h {
            notch_rect = snap.notch_hit_rect;
        } else {
            notch_rect = (compact_x, compact_y, compact_w, compact_h);
        }
        let notch_active = settings.notch_enabled && !snap.fullscreen_active;
        backdrop.set_region("notch", x, y, phys_w as u32, phys_h as u32, notch_active);
    }

    let mut hud_rect = snap.hud_panel_rect;
    if let Some(hud) = app.get_webview_window("side-hud") {
        let scale = hud.scale_factor().unwrap_or(1.0);
        let phys_w = (228.0 * scale).round() as i32;
        let phys_h = (310.0 * scale).round() as i32;
        let x = mon.x + mon.w - phys_w;
        let y = mon.y + (mon.h - phys_h) / 2;
        move_and_resize_if_changed(&hud, x, y, phys_w, phys_h);
        set_window_capture_excluded(&hud, capture_excluded);
        let panel_w = (156.0 * scale).round() as i32;
        let panel_x = mon.x + mon.w - panel_w;
        hud_rect = (panel_x, y, panel_w, phys_h);
        let hud_active = (snap.side_hud_open || snap.side_hud_osd_active) && !snap.fullscreen_active;
        backdrop.set_region("side-hud", x, y, phys_w as u32, phys_h as u32, hud_active);
    }

    let hide_taskbar = settings.dock_enabled && settings.dock_hide_taskbar;
    let dock_visible = settings.dock_enabled && !snap.fullscreen_active;
    let _ = position_dock_window_on_monitor(
        app,
        backdrop,
        settings.dock_monitor_index,
        hide_taskbar,
        dock_visible,
        capture_excluded,
        &settings.dock_visual_style,
        !dock_ready,
    );
    if let Some(dock) = app.get_webview_window("dock") {
        set_window_capture_excluded(&dock, capture_excluded);
    }

    interaction.update_layout_rects(mon, notch_rect, hud_rect);
    let _ = app.emit("dock:reposition", ());
    let _ = app.emit("notch:reposition", ());
    if reload_dxgi {
        backdrop.request_reload();
    }
    brightness.request_refresh();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedup_hwnd_helpers_ignore_zero_dedup_and_remove() {
        let mut list = Vec::new();
        dedup_hwnd_insert(&mut list, 0);
        assert!(list.is_empty());

        dedup_hwnd_insert(&mut list, 101);
        dedup_hwnd_insert(&mut list, 202);
        dedup_hwnd_insert(&mut list, 101);
        dedup_hwnd_insert(&mut list, 0);
        assert_eq!(list, vec![101, 202]);

        dedup_hwnd_remove(&mut list, 101);
        assert_eq!(list, vec![202]);

        dedup_hwnd_remove(&mut list, 999);
        assert_eq!(list, vec![202]);

        dedup_hwnd_remove(&mut list, 202);
        assert!(list.is_empty());
    }

    #[test]
    fn static_windows_share_exact_webview2_browser_args() {
        let raw = include_str!("../../tauri.conf.json");
        let parsed: serde_json::Value =
            serde_json::from_str(raw).expect("tauri.conf.json must be valid JSON");
        let windows = parsed["app"]["windows"]
            .as_array()
            .expect("app.windows must be an array");
        // Static always-resident windows (`notch` + `dock`); `side-hud` is created lazily in `window_mgr::side_hud`.
        assert!(windows.len() >= 2, "expected at least 2 static windows");
        assert!(
            !windows.iter().any(|w| w["label"].as_str() == Some("side-hud")),
            "side-hud should be created lazily, not statically in tauri.conf.json"
        );
        for win in windows {
            let label = win["label"].as_str().unwrap_or("<unnamed>");
            let args = win["additionalBrowserArgs"].as_str();
            assert_eq!(
                args,
                Some(WEBVIEW2_BROWSER_ARGS),
                "window '{label}' additionalBrowserArgs mismatch"
            );
        }
    }

    #[test]
    fn enforce_overlay_ex_style_locks_toolwindow_and_focus_flags() {
        use windows::Win32::UI::WindowsAndMessaging::{
            WS_EX_LAYERED, WS_EX_TOPMOST, WS_EX_TRANSPARENT,
        };
        let base = WS_EX_TOPMOST.0 | WS_EX_LAYERED.0 | WS_EX_TRANSPARENT.0 | WS_EX_APPWINDOW.0;

        let no_focus = enforce_overlay_ex_style(base, false);
        assert_ne!(no_focus & WS_EX_TOOLWINDOW.0, 0);
        assert_eq!(no_focus & WS_EX_APPWINDOW.0, 0);
        assert_ne!(no_focus & WS_EX_NOACTIVATE.0, 0);
        assert_eq!(
            no_focus & (WS_EX_TOPMOST.0 | WS_EX_LAYERED.0 | WS_EX_TRANSPARENT.0),
            WS_EX_TOPMOST.0 | WS_EX_LAYERED.0 | WS_EX_TRANSPARENT.0
        );

        let with_focus = enforce_overlay_ex_style(base | WS_EX_NOACTIVATE.0, true);
        assert_ne!(with_focus & WS_EX_TOOLWINDOW.0, 0);
        assert_eq!(with_focus & WS_EX_APPWINDOW.0, 0);
        assert_eq!(with_focus & WS_EX_NOACTIVATE.0, 0);
        assert_eq!(
            with_focus & (WS_EX_TOPMOST.0 | WS_EX_LAYERED.0 | WS_EX_TRANSPARENT.0),
            WS_EX_TOPMOST.0 | WS_EX_LAYERED.0 | WS_EX_TRANSPARENT.0
        );
    }

    #[test]
    fn enforce_settings_ex_style_preserves_focusability_and_toggles_toolwindow() {
        use windows::Win32::UI::WindowsAndMessaging::{WS_EX_LAYERED, WS_EX_TOPMOST};
        let base = WS_EX_LAYERED.0 | WS_EX_APPWINDOW.0;

        let forced = enforce_settings_ex_style(base, true);
        assert_ne!(forced & WS_EX_TOOLWINDOW.0, 0);
        assert_eq!(forced & WS_EX_APPWINDOW.0, 0);
        assert_eq!(forced & WS_EX_NOACTIVATE.0, 0);
        assert_eq!(forced & WS_EX_LAYERED.0, WS_EX_LAYERED.0);

        let released_base = WS_EX_TOPMOST.0 | WS_EX_APPWINDOW.0;
        assert_eq!(enforce_settings_ex_style(released_base, false), released_base);
        let released_with_tool = WS_EX_LAYERED.0 | WS_EX_TOOLWINDOW.0;
        assert_eq!(
            enforce_settings_ex_style(released_with_tool, false),
            released_with_tool
        );
    }

    #[test]
    fn enforce_overlay_ex_style_with_click_through_locks_transparent_and_layered() {
        let stripped = WS_EX_APPWINDOW.0;
        let guarded = enforce_overlay_ex_style_with_click_through(stripped, true, true);
        assert_ne!(guarded & WS_EX_TRANSPARENT.0, 0);
        assert_ne!(guarded & WS_EX_LAYERED.0, 0);
        assert_ne!(guarded & WS_EX_TOOLWINDOW.0, 0);
        assert_ne!(guarded & WS_EX_NOACTIVATE.0, 0);
        assert_eq!(guarded & WS_EX_APPWINDOW.0, 0);

        let normal = enforce_overlay_ex_style_with_click_through(stripped, true, false);
        assert_eq!(normal & WS_EX_TRANSPARENT.0, 0);
        assert_eq!(normal & WS_EX_NOACTIVATE.0, 0);
        assert_ne!(normal & WS_EX_TOOLWINDOW.0, 0);
    }
}
