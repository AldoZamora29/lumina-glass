use tauri::WebviewWindow;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND,
};
use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowLongW, SetWindowDisplayAffinity, SetWindowLongW, SetWindowPos, GWL_EXSTYLE,
    HWND_BOTTOM, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WDA_EXCLUDEFROMCAPTURE,
    WINDOWPOS, WM_NCDESTROY, WM_WINDOWPOSCHANGING, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
};

const WIDGET_SUBCLASS_ID: usize = 0x4C554D49;

unsafe extern "system" fn desktop_bottom_subclass_proc(
    hwnd: HWND,
    umsg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    uidsubclass: usize,
    _dwrefdata: usize,
) -> LRESULT {
    if umsg == WM_NCDESTROY {
        let _ = RemoveWindowSubclass(hwnd, Some(desktop_bottom_subclass_proc), uidsubclass);
    } else if umsg == WM_WINDOWPOSCHANGING && lparam.0 != 0 {
        let wp = &mut *(lparam.0 as *mut WINDOWPOS);
        wp.hwndInsertAfter = HWND_BOTTOM;
        wp.flags &= !SWP_NOZORDER;
    }
    DefSubclassProc(hwnd, umsg, wparam, lparam)
}

/// Configures a desktop widget window to:
/// - Exclude itself from DXGI capture (`WDA_EXCLUDEFROMCAPTURE`) so its Liquid Glass refracts only what's behind it
/// - Stay hidden from Alt+Tab (`WS_EX_TOOLWINDOW`)
/// - Stay permanently anchored at `HWND_BOTTOM` beneath all normal windows even when clicked/dragged
pub fn configure_desktop_widget_window(window: &WebviewWindow, allow_focus: bool) {
    super::overlay::register_overlay_hwnd(window);
    super::overlay::disable_window_transitions(window);
    if let Ok(raw_hwnd) = window.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            let _ = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);

            let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE);
            let mut desired = ex_style | WS_EX_TOOLWINDOW.0 as i32;
            if allow_focus {
                desired &= !(WS_EX_NOACTIVATE.0 as i32);
            } else {
                desired |= WS_EX_NOACTIVATE.0 as i32;
            }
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

            let _ = SetWindowPos(
                hwnd,
                HWND_BOTTOM,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );

            let _ = SetWindowSubclass(
                hwnd,
                Some(desktop_bottom_subclass_proc),
                WIDGET_SUBCLASS_ID,
                0,
            );
        }
    }
}
