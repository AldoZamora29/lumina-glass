use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use windows::core::w;
use windows::Win32::Foundation::{BOOL, HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::Console::{
    SetConsoleCtrlHandler, CTRL_BREAK_EVENT, CTRL_CLOSE_EVENT, CTRL_C_EVENT, CTRL_LOGOFF_EVENT,
    CTRL_SHUTDOWN_EVENT,
};
use windows::Win32::System::Diagnostics::Debug::{
    SetUnhandledExceptionFilter, EXCEPTION_CONTINUE_SEARCH, EXCEPTION_POINTERS,
    LPTOP_LEVEL_EXCEPTION_FILTER,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, EnumWindows, FindWindowW,
    GetClassNameW, GetMessageW, IsWindowVisible, PostThreadMessageW, RegisterClassW, ShowWindow,
    TranslateMessage, HWND_MESSAGE, MSG, SW_HIDE, SW_SHOW, WINDOW_EX_STYLE, WINDOW_STYLE,
    WM_ENDSESSION, WM_QUERYENDSESSION, WM_QUIT, WNDCLASSW,
};

static GLOBAL_TASKBAR_GUARD: OnceLock<Arc<TaskbarGuard>> = OnceLock::new();
static TASKBAR_HIDDEN_FLAG: AtomicBool = AtomicBool::new(false);
static SEH_FILTER_INSTALLED: AtomicBool = AtomicBool::new(false);
static PREV_EXCEPTION_FILTER: AtomicUsize = AtomicUsize::new(0);

unsafe extern "system" fn console_ctrl_handler(ctrl_type: u32) -> BOOL {
    if matches!(
        ctrl_type,
        CTRL_C_EVENT | CTRL_BREAK_EVENT | CTRL_CLOSE_EVENT | CTRL_LOGOFF_EVENT | CTRL_SHUTDOWN_EVENT
    ) {
        crate::window_mgr::overlay::hide_all_registered_hwnds_immediate();
        if let Some(guard) = GLOBAL_TASKBAR_GUARD.get() {
            guard.restore_now();
        } else if TASKBAR_HIDDEN_FLAG.swap(false, Ordering::SeqCst) {
            show_taskbar_windows();
        }
    }
    BOOL(0)
}

unsafe extern "system" fn unhandled_exception_filter(
    exception_info: *const EXCEPTION_POINTERS,
) -> i32 {
    // Lock-free recovery path on fatal SEH exception.
    if TASKBAR_HIDDEN_FLAG.swap(false, Ordering::SeqCst) {
        show_taskbar_windows();
    }
    let prev = PREV_EXCEPTION_FILTER.load(Ordering::Acquire);
    if prev != 0 {
        let prev_fn: unsafe extern "system" fn(*const EXCEPTION_POINTERS) -> i32 =
            std::mem::transmute(prev);
        return prev_fn(exception_info);
    }
    EXCEPTION_CONTINUE_SEARCH
}

unsafe extern "system" fn session_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_QUERYENDSESSION => {
            if let Some(guard) = GLOBAL_TASKBAR_GUARD.get() {
                guard.restore_now();
            } else if TASKBAR_HIDDEN_FLAG.swap(false, Ordering::SeqCst) {
                show_taskbar_windows();
            }
            LRESULT(1)
        }
        WM_ENDSESSION => {
            if wparam.0 != 0 {
                crate::window_mgr::overlay::hide_all_registered_hwnds_immediate();
                if let Some(guard) = GLOBAL_TASKBAR_GUARD.get() {
                    guard.restore_now();
                } else if TASKBAR_HIDDEN_FLAG.swap(false, Ordering::SeqCst) {
                    show_taskbar_windows();
                }
            }
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

unsafe extern "system" fn collect_secondary_tray_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let list = &mut *(lparam.0 as *mut Vec<HWND>);
    let mut cls = [0u16; 64];
    let len = GetClassNameW(hwnd, &mut cls);
    if len > 0 {
        let name = String::from_utf16_lossy(&cls[..len as usize]);
        if name == "Shell_SecondaryTrayWnd" {
            list.push(hwnd);
        }
    }
    BOOL(1)
}

fn collect_taskbar_hwnds() -> Vec<HWND> {
    let mut out = Vec::new();
    unsafe {
        if let Ok(primary) = FindWindowW(w!("Shell_TrayWnd"), None) {
            if !primary.0.is_null() {
                out.push(primary);
            }
        }
        let ptr = &mut out as *mut Vec<HWND> as isize;
        let _ = EnumWindows(Some(collect_secondary_tray_proc), LPARAM(ptr));
    }
    out
}

pub fn show_taskbar_windows() {
    unsafe {
        for hwnd in collect_taskbar_hwnds() {
            let _ = ShowWindow(hwnd, SW_SHOW);
        }
    }
}

pub fn should_recover_lock(lock_exists: bool, want_hidden: bool) -> bool {
    lock_exists && !want_hidden
}

pub fn should_restore_on_exit(currently_hidden: bool, lock_exists: bool) -> bool {
    currently_hidden || lock_exists
}

fn install_seh_filter() {
    if SEH_FILTER_INSTALLED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
    {
        unsafe {
            let prev: LPTOP_LEVEL_EXCEPTION_FILTER =
                SetUnhandledExceptionFilter(Some(unhandled_exception_filter));
            let prev_addr = prev.map(|f| f as usize).unwrap_or(0);
            PREV_EXCEPTION_FILTER.store(prev_addr, Ordering::Release);
        }
    }
}

/// Manages hiding and restoring the Windows taskbar strictly in-process with lockfile crash
/// recovery, a console control handler, an SEH `SetUnhandledExceptionFilter`, a lightweight
/// `WM_QUERYENDSESSION`/`WM_ENDSESSION` message-only window, and `Drop` cleanup so the user
/// is never stranded without a taskbar.
pub struct TaskbarGuard {
    lock_path: PathBuf,
    currently_hidden: AtomicBool,
    session_thread_id: Mutex<Option<u32>>,
}

impl TaskbarGuard {
    pub fn new(app_data_dir: PathBuf) -> Arc<Self> {
        let _ = std::fs::create_dir_all(&app_data_dir);
        Arc::new(Self {
            lock_path: app_data_dir.join("taskbar_hidden.lock"),
            currently_hidden: AtomicBool::new(false),
            session_thread_id: Mutex::new(None),
        })
    }

    pub fn lock_path(&self) -> PathBuf {
        self.lock_path.clone()
    }

    /// Retained as a no-op for API compatibility now that all protection runs in-process.
    pub fn set_external_guardian_active(&self, _active: bool) {}

    pub fn install_console_ctrl_handler(guard: &Arc<Self>) {
        let _ = GLOBAL_TASKBAR_GUARD.set(Arc::clone(guard));
        install_seh_filter();
        unsafe {
            let _ = SetConsoleCtrlHandler(Some(console_ctrl_handler), true);
        }
        guard.ensure_session_listener();
    }

    fn ensure_session_listener(&self) {
        let mut tid_guard = self
            .session_thread_id
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if tid_guard.is_some() {
            return;
        }
        let tid_slot = Arc::new(Mutex::new(None::<u32>));
        let tid_slot_bg = Arc::clone(&tid_slot);
        let spawned = thread::Builder::new()
            .name("taskbar-session-guard".to_string())
            .spawn(move || unsafe {
                let tid = GetCurrentThreadId();
                *tid_slot_bg.lock().unwrap_or_else(|e| e.into_inner()) = Some(tid);

                let hinst = GetModuleHandleW(None)
                    .map(|h| HINSTANCE(h.0))
                    .unwrap_or_default();
                let class_name = w!("LuminaTaskbarSessionGuard");
                let wc = WNDCLASSW {
                    lpfnWndProc: Some(session_wnd_proc),
                    hInstance: hinst,
                    lpszClassName: class_name,
                    ..Default::default()
                };
                let _ = RegisterClassW(&wc);

                let hwnd = match CreateWindowExW(
                    WINDOW_EX_STYLE(0),
                    class_name,
                    w!(""),
                    WINDOW_STYLE(0),
                    0,
                    0,
                    0,
                    0,
                    HWND_MESSAGE,
                    None,
                    hinst,
                    None,
                ) {
                    Ok(h) => h,
                    Err(_) => return,
                };

                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }

                let _ = DestroyWindow(hwnd);
            });

        if spawned.is_ok() {
            // Best-effort wait briefly for thread id publication without stalling setup.
            for _ in 0..10 {
                if let Some(tid) = *tid_slot.lock().unwrap_or_else(|e| e.into_inner()) {
                    *tid_guard = Some(tid);
                    break;
                }
                thread::yield_now();
            }
        }
    }

    fn stop_session_listener(&self) {
        if let Some(tid) = self
            .session_thread_id
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            unsafe {
                let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
            }
        }
    }

    fn remove_lock_file(&self) {
        if let Err(err) = std::fs::remove_file(&self.lock_path) {
            if err.kind() != std::io::ErrorKind::NotFound {
                // Best-effort cleanup
            }
        }
    }

    pub fn set_hidden(&self, hidden: bool) {
        if hidden {
            install_seh_filter();
            self.ensure_session_listener();
            let _ = std::fs::write(&self.lock_path, b"hidden");
            unsafe {
                for hwnd in collect_taskbar_hwnds() {
                    let _ = ShowWindow(hwnd, SW_HIDE);
                }
            }
            self.currently_hidden.store(true, Ordering::SeqCst);
            TASKBAR_HIDDEN_FLAG.store(true, Ordering::SeqCst);
        } else {
            self.restore_now();
        }
    }

    /// Restores the taskbar only if Lumina Glass actually hid it (or a stale lockfile exists),
    /// so we never force a natively auto-hidden Windows taskbar visible on exit.
    pub fn restore_now(&self) {
        let was_hidden = self.currently_hidden.swap(false, Ordering::SeqCst);
        TASKBAR_HIDDEN_FLAG.store(false, Ordering::SeqCst);
        let lock_exists = self.lock_path.exists();
        self.remove_lock_file();
        if should_restore_on_exit(was_hidden, lock_exists) {
            show_taskbar_windows();
        }
    }

    /// Unconditionally shows the Windows taskbar windows (used by explicit user action).
    pub fn force_restore_now(&self) {
        self.currently_hidden.store(false, Ordering::SeqCst);
        TASKBAR_HIDDEN_FLAG.store(false, Ordering::SeqCst);
        self.remove_lock_file();
        show_taskbar_windows();
    }

    pub fn recover_if_crashed(&self, should_be_hidden: bool) {
        if should_recover_lock(self.lock_path.exists(), should_be_hidden) {
            self.restore_now();
        }
    }

    pub fn enforce_hidden_if_needed(&self) {
        if !self.currently_hidden.load(Ordering::Relaxed) {
            return;
        }
        unsafe {
            for hwnd in collect_taskbar_hwnds() {
                if IsWindowVisible(hwnd).as_bool() {
                    let _ = ShowWindow(hwnd, SW_HIDE);
                }
            }
        }
    }
}

impl Drop for TaskbarGuard {
    fn drop(&mut self) {
        let was_hidden = self.currently_hidden.swap(false, Ordering::SeqCst);
        TASKBAR_HIDDEN_FLAG.store(false, Ordering::SeqCst);
        let lock_exists = self.lock_path.exists();
        self.remove_lock_file();
        self.stop_session_listener();
        if should_restore_on_exit(was_hidden, lock_exists) {
            show_taskbar_windows();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn taskbar_crash_recovery_logic() {
        assert!(should_recover_lock(true, false));
        assert!(!should_recover_lock(true, true));
        assert!(!should_recover_lock(false, false));
        assert!(!should_recover_lock(false, true));
    }

    #[test]
    fn should_restore_on_exit_respects_hidden_and_lock() {
        assert!(!should_restore_on_exit(false, false));
        assert!(should_restore_on_exit(true, false));
        assert!(should_restore_on_exit(false, true));
        assert!(should_restore_on_exit(true, true));
    }
}
