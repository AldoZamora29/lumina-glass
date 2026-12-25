use super::overlay::{get_primary_monitor_rect, MonitorRect};
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;
use windows::core::w;
use windows::Win32::Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Shell::{
    SHAppBarMessage, ABE_BOTTOM, ABE_TOP, ABM_NEW, ABM_QUERYPOS, ABM_REMOVE, ABM_SETPOS,
    ABN_POSCHANGED, APPBARDATA,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
    GetWindowLongPtrW, KillTimer, PostMessageW, PostQuitMessage, RegisterClassW,
    RegisterWindowMessageW, SetLayeredWindowAttributes, SetTimer, SetWindowLongPtrW, SetWindowPos,
    ShowWindow, TranslateMessage, CREATESTRUCTW, GWLP_USERDATA, LWA_ALPHA, MSG, SWP_NOACTIVATE,
    SWP_NOZORDER, SWP_SHOWWINDOW, SW_HIDE, WM_APP, WM_NCCREATE, WM_TIMER, WNDCLASSW,
    WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT, WS_POPUP,
};

const WM_APPBAR_CALLBACK: u32 = WM_APP + 1;
const WM_APPBAR_APPLY: u32 = WM_APP + 2;
const WM_APPBAR_SHUTDOWN: u32 = WM_APP + 3;
const TIMER_RETRY_REGISTER: usize = 1;
const MAX_RETRY_ATTEMPTS: u32 = 16;
const RETRY_INTERVAL_MS: u32 = 250;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppBarEdge {
    Top,
    Bottom,
}

impl AppBarEdge {
    fn win32_edge(self) -> u32 {
        match self {
            AppBarEdge::Top => ABE_TOP,
            AppBarEdge::Bottom => ABE_BOTTOM,
        }
    }

    fn class_name(self) -> windows::core::PCWSTR {
        match self {
            AppBarEdge::Top => w!("LuminaGlassTopAppBar"),
            AppBarEdge::Bottom => w!("LuminaGlassBottomAppBar"),
        }
    }

    fn thread_name(self) -> &'static str {
        match self {
            AppBarEdge::Top => "notch-top-appbar",
            AppBarEdge::Bottom => "dock-bottom-appbar",
        }
    }
}

pub fn compute_notch_reserve_px(scale: f64) -> i32 {
    (48.0 * scale.clamp(0.75, 4.0)).round() as i32
}

pub fn compute_dock_reserve_px(scale: f64, icon_size: u32, bottom_margin: i32) -> i32 {
    ((icon_size as f64 + 18.0 + bottom_margin as f64 + 6.0) * scale.clamp(0.75, 4.0)).round() as i32
}

pub fn compute_initial_appbar_rect(edge: AppBarEdge, mon: MonitorRect, height_px: i32) -> RECT {
    match edge {
        AppBarEdge::Top => RECT {
            left: mon.x,
            top: mon.y,
            right: mon.x + mon.w,
            bottom: mon.y + height_px,
        },
        AppBarEdge::Bottom => RECT {
            left: mon.x,
            top: mon.y + mon.h - height_px,
            right: mon.x + mon.w,
            bottom: mon.y + mon.h,
        },
    }
}

/// Adjusts the RECT returned by `ABM_QUERYPOS`. Returns `None` if a bottom AppBar anchored
/// to the monitor edge would overlap an already-reserved native taskbar (Trap 1).
pub fn finalize_appbar_rect(
    edge: AppBarEdge,
    mon: MonitorRect,
    queried: RECT,
    height_px: i32,
    anchor_to_monitor_edge: bool,
) -> Option<RECT> {
    let mut rc = queried;
    match edge {
        AppBarEdge::Top => {
            rc.bottom = rc.top + height_px;
            Some(rc)
        }
        AppBarEdge::Bottom => {
            if anchor_to_monitor_edge {
                let target_top = mon.y + mon.h - height_px;
                if target_top >= rc.bottom {
                    return None;
                }
                rc.top = target_top;
                Some(rc)
            } else {
                rc.top = rc.bottom - height_px;
                Some(rc)
            }
        }
    }
}

#[derive(Debug, Clone)]
enum AppBarCmd {
    Apply {
        enabled: bool,
        mon: MonitorRect,
        height_px: i32,
        anchor_to_monitor_edge: bool,
        force: bool,
        ack: Option<mpsc::SyncSender<()>>,
    },
    Shutdown,
}

struct AppBarWindowState {
    edge: AppBarEdge,
    hwnd: HWND,
    registered: bool,
    applying: bool,
    desired_enabled: bool,
    desired_mon: MonitorRect,
    desired_height: i32,
    desired_anchor_to_monitor_edge: bool,
    applied_req: Option<(bool, MonitorRect, i32, bool)>,
    last_committed_rect: Option<RECT>,
    retry_attempts: u32,
    timer_active: bool,
    taskbar_created_msg: u32,
    rx: mpsc::Receiver<AppBarCmd>,
}

impl AppBarWindowState {
    unsafe fn start_retry_timer(&mut self) {
        if !self.timer_active && !self.hwnd.0.is_null() {
            let _ = SetTimer(self.hwnd, TIMER_RETRY_REGISTER, RETRY_INTERVAL_MS, None);
            self.timer_active = true;
        }
    }

    unsafe fn stop_retry_timer(&mut self) {
        if self.timer_active && !self.hwnd.0.is_null() {
            let _ = KillTimer(self.hwnd, TIMER_RETRY_REGISTER);
            self.timer_active = false;
        }
    }

    unsafe fn apply_pos(
        &mut self,
        mon: MonitorRect,
        height_px: i32,
        anchor_to_monitor_edge: bool,
        force: bool,
    ) {
        if self.applying {
            return;
        }
        self.applying = true;

        if !self.registered {
            let mut abd = APPBARDATA {
                cbSize: std::mem::size_of::<APPBARDATA>() as u32,
                hWnd: self.hwnd,
                uCallbackMessage: WM_APPBAR_CALLBACK,
                ..Default::default()
            };
            if SHAppBarMessage(ABM_NEW, &mut abd) != 0 {
                self.registered = true;
                self.retry_attempts = 0;
                self.stop_retry_timer();
            } else {
                if self.retry_attempts < MAX_RETRY_ATTEMPTS {
                    self.start_retry_timer();
                } else {
                    self.stop_retry_timer();
                }
                self.applying = false;
                return;
            }
        }

        self.desired_mon = mon;
        self.desired_height = height_px;
        self.desired_anchor_to_monitor_edge = anchor_to_monitor_edge;

        let mut abd = APPBARDATA {
            cbSize: std::mem::size_of::<APPBARDATA>() as u32,
            hWnd: self.hwnd,
            uCallbackMessage: WM_APPBAR_CALLBACK,
            uEdge: self.edge.win32_edge(),
            rc: compute_initial_appbar_rect(self.edge, mon, height_px),
            ..Default::default()
        };
        SHAppBarMessage(ABM_QUERYPOS, &mut abd);

        let Some(final_rc) = finalize_appbar_rect(
            self.edge,
            mon,
            abd.rc,
            height_px,
            anchor_to_monitor_edge,
        ) else {
            self.remove();
            self.applying = false;
            return;
        };

        // Trap 3: break Top/Bottom ABN_POSCHANGED ping-pong when the committed RECT didn't change.
        if !force && self.last_committed_rect == Some(final_rc) {
            self.applied_req = Some((true, mon, height_px, anchor_to_monitor_edge));
            self.applying = false;
            return;
        }

        abd.rc = final_rc;
        SHAppBarMessage(ABM_SETPOS, &mut abd);

        let w = (abd.rc.right - abd.rc.left).max(1);
        let h = (abd.rc.bottom - abd.rc.top).max(1);
        let _ = SetWindowPos(
            self.hwnd,
            HWND::default(),
            abd.rc.left,
            abd.rc.top,
            w,
            h,
            SWP_NOACTIVATE | SWP_NOZORDER | SWP_SHOWWINDOW,
        );

        self.last_committed_rect = Some(abd.rc);
        self.applied_req = Some((true, mon, height_px, anchor_to_monitor_edge));
        self.applying = false;
    }

    unsafe fn remove(&mut self) {
        self.stop_retry_timer();
        if self.registered {
            let mut abd = APPBARDATA {
                cbSize: std::mem::size_of::<APPBARDATA>() as u32,
                hWnd: self.hwnd,
                ..Default::default()
            };
            SHAppBarMessage(ABM_REMOVE, &mut abd);
            self.registered = false;
        }
        if !self.hwnd.0.is_null() {
            let _ = ShowWindow(self.hwnd, SW_HIDE);
        }
        self.applied_req = None;
        self.last_committed_rect = None;
    }

    unsafe fn reapply_if_registered(&mut self) {
        if self.registered && self.desired_enabled && self.desired_height > 0 && !self.applying {
            let mon = get_primary_monitor_rect();
            let height_px = self.desired_height;
            let anchor = self.desired_anchor_to_monitor_edge;
            self.apply_pos(mon, height_px, anchor, false);
        }
    }

    unsafe fn handle_taskbar_created(&mut self) {
        self.registered = false;
        self.applied_req = None;
        self.last_committed_rect = None;
        self.retry_attempts = 0;
        self.stop_retry_timer();
        if self.desired_enabled && self.desired_height > 0 {
            let mon = get_primary_monitor_rect();
            self.desired_mon = mon;
            let anchor = self.desired_anchor_to_monitor_edge;
            self.apply_pos(mon, self.desired_height, anchor, true);
        }
    }

    unsafe fn handle_retry_timer(&mut self) {
        if self.desired_enabled && !self.registered && self.desired_height > 0 {
            if self.retry_attempts < MAX_RETRY_ATTEMPTS {
                self.retry_attempts += 1;
                let mon = self.desired_mon;
                let height_px = self.desired_height;
                let anchor = self.desired_anchor_to_monitor_edge;
                self.apply_pos(mon, height_px, anchor, false);
            }
            if self.registered || self.retry_attempts >= MAX_RETRY_ATTEMPTS {
                self.stop_retry_timer();
            }
        } else {
            self.stop_retry_timer();
        }
    }

    unsafe fn drain_commands(&mut self) -> bool {
        let mut should_shutdown = false;
        while let Ok(cmd) = self.rx.try_recv() {
            match cmd {
                AppBarCmd::Apply {
                    enabled,
                    mon,
                    height_px,
                    anchor_to_monitor_edge,
                    force,
                    ack,
                } => {
                    self.desired_enabled = enabled;
                    self.desired_mon = mon;
                    self.desired_height = height_px;
                    self.desired_anchor_to_monitor_edge = anchor_to_monitor_edge;
                    if enabled && height_px > 0 {
                        if !force
                            && self.registered
                            && self.applied_req
                                == Some((true, mon, height_px, anchor_to_monitor_edge))
                        {
                            if let Some(tx) = ack {
                                let _ = tx.try_send(());
                            }
                            continue;
                        }
                        self.retry_attempts = 0;
                        self.apply_pos(mon, height_px, anchor_to_monitor_edge, force);
                    } else {
                        self.retry_attempts = 0;
                        self.remove();
                        self.applied_req = Some((false, mon, height_px, anchor_to_monitor_edge));
                    }
                    if let Some(tx) = ack {
                        let _ = tx.try_send(());
                    }
                }
                AppBarCmd::Shutdown => {
                    should_shutdown = true;
                }
            }
        }
        should_shutdown
    }
}

unsafe extern "system" fn appbar_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == WM_NCCREATE {
        let cs = &*(lparam.0 as *const CREATESTRUCTW);
        if !cs.lpCreateParams.is_null() {
            let state = cs.lpCreateParams as *mut AppBarWindowState;
            (*state).hwnd = hwnd;
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, state as isize);
        }
        return DefWindowProcW(hwnd, msg, wparam, lparam);
    }

    let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut AppBarWindowState;
    if !ptr.is_null() {
        let state = &mut *ptr;
        if state.taskbar_created_msg != 0 && msg == state.taskbar_created_msg {
            state.handle_taskbar_created();
            return LRESULT(0);
        }
        match msg {
            WM_APPBAR_CALLBACK => {
                if wparam.0 as u32 == ABN_POSCHANGED {
                    state.reapply_if_registered();
                }
                return LRESULT(0);
            }
            WM_APPBAR_APPLY => {
                let should_shutdown = state.drain_commands();
                if should_shutdown {
                    state.remove();
                    let _ = DestroyWindow(hwnd);
                    PostQuitMessage(0);
                }
                return LRESULT(0);
            }
            WM_TIMER => {
                if wparam.0 == TIMER_RETRY_REGISTER {
                    state.handle_retry_timer();
                    return LRESULT(0);
                }
            }
            WM_APPBAR_SHUTDOWN => {
                let _ = state.drain_commands();
                state.remove();
                let _ = DestroyWindow(hwnd);
                PostQuitMessage(0);
                return LRESULT(0);
            }
            _ => {}
        }
    }

    DefWindowProcW(hwnd, msg, wparam, lparam)
}

pub struct EdgeAppBarGuard {
    tx: mpsc::Sender<AppBarCmd>,
    hwnd_raw: Arc<AtomicIsize>,
    shutdown_started: AtomicBool,
    done_rx: Mutex<Option<mpsc::Receiver<()>>>,
}

pub type TopAppBarGuard = EdgeAppBarGuard;

impl EdgeAppBarGuard {
    pub fn new() -> Arc<Self> {
        Self::new_top()
    }

    pub fn new_top() -> Arc<Self> {
        Self::new_for_edge(AppBarEdge::Top)
    }

    pub fn new_bottom() -> Arc<Self> {
        Self::new_for_edge(AppBarEdge::Bottom)
    }

    pub fn new_for_edge(edge: AppBarEdge) -> Arc<Self> {
        let (tx, rx) = mpsc::channel::<AppBarCmd>();
        let (ready_tx, ready_rx) = mpsc::channel::<isize>();
        let (done_tx, done_rx) = mpsc::channel::<()>();
        let hwnd_raw = Arc::new(AtomicIsize::new(0));
        let hwnd_thread = Arc::clone(&hwnd_raw);

        let _ = thread::Builder::new()
            .name(edge.thread_name().to_string())
            .spawn(move || unsafe {
                let hinstance = GetModuleHandleW(None)
                    .map(|m| HINSTANCE(m.0))
                    .unwrap_or_default();
                let class_name = edge.class_name();
                let wc = WNDCLASSW {
                    lpfnWndProc: Some(appbar_wnd_proc),
                    hInstance: hinstance,
                    lpszClassName: class_name,
                    ..Default::default()
                };
                let _ = RegisterClassW(&wc);
                let taskbar_created_msg = RegisterWindowMessageW(w!("TaskbarCreated"));

                let state = Box::new(AppBarWindowState {
                    edge,
                    hwnd: HWND::default(),
                    registered: false,
                    applying: false,
                    desired_enabled: false,
                    desired_mon: MonitorRect {
                        x: 0,
                        y: 0,
                        w: 1920,
                        h: 1080,
                    },
                    desired_height: 0,
                    desired_anchor_to_monitor_edge: true,
                    applied_req: None,
                    last_committed_rect: None,
                    retry_attempts: 0,
                    timer_active: false,
                    taskbar_created_msg,
                    rx,
                });
                let state_ptr = Box::into_raw(state);

                let hwnd = match CreateWindowExW(
                    WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_LAYERED | WS_EX_TRANSPARENT,
                    class_name,
                    class_name,
                    WS_POPUP,
                    0,
                    0,
                    1,
                    1,
                    None,
                    None,
                    hinstance,
                    Some(state_ptr as *const _),
                ) {
                    Ok(h) => h,
                    Err(_) => {
                        let _ = Box::from_raw(state_ptr);
                        let _ = ready_tx.send(0);
                        let _ = done_tx.send(());
                        return;
                    }
                };

                let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 0, LWA_ALPHA);

                hwnd_thread.store(hwnd.0 as isize, Ordering::SeqCst);
                let _ = ready_tx.send(hwnd.0 as isize);

                // Drain any requests queued before ready signal arrived.
                let _ = PostMessageW(hwnd, WM_APPBAR_APPLY, WPARAM(0), LPARAM(0));

                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }

                // Clear GWLP_USERDATA before freeing the boxed state.
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                let mut boxed = Box::from_raw(state_ptr);
                boxed.remove();
                drop(boxed);
                hwnd_thread.store(0, Ordering::SeqCst);
                let _ = done_tx.send(());
            });

        let _ = ready_rx.recv_timeout(Duration::from_secs(2));

        Arc::new(Self {
            tx,
            hwnd_raw,
            shutdown_started: AtomicBool::new(false),
            done_rx: Mutex::new(Some(done_rx)),
        })
    }

    pub fn set_reserved_with_anchor(
        &self,
        enabled: bool,
        mon: MonitorRect,
        height_px: i32,
        anchor_to_monitor_edge: bool,
    ) {
        self.send_apply(enabled, mon, height_px, anchor_to_monitor_edge, false, None);
    }

    /// Sends an AppBar apply request and blocks up to `timeout` for `ABM_SETPOS`
    /// confirmation (used when exiting fullscreen so the work area settles before
    /// uncloaking overlays).
    pub fn set_reserved_and_wait(
        &self,
        enabled: bool,
        mon: MonitorRect,
        height_px: i32,
        anchor_to_monitor_edge: bool,
        timeout: Duration,
    ) {
        if self.shutdown_started.load(Ordering::SeqCst) {
            return;
        }
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        self.send_apply(
            enabled,
            mon,
            height_px,
            anchor_to_monitor_edge,
            false,
            Some(ack_tx),
        );
        let _ = ack_rx.recv_timeout(timeout);
    }

    pub fn force_reapply(&self, mon: MonitorRect, height_px: i32) {
        self.send_apply(true, mon, height_px, true, true, None);
    }

    pub fn force_reapply_with_anchor(
        &self,
        mon: MonitorRect,
        height_px: i32,
        anchor_to_monitor_edge: bool,
    ) {
        self.send_apply(true, mon, height_px, anchor_to_monitor_edge, true, None);
    }

    pub fn set_reserved(&self, enabled: bool, mon: MonitorRect, height_px: i32) {
        self.send_apply(enabled, mon, height_px, true, false, None);
    }

    fn send_apply(
        &self,
        enabled: bool,
        mon: MonitorRect,
        height_px: i32,
        anchor_to_monitor_edge: bool,
        force: bool,
        ack: Option<mpsc::SyncSender<()>>,
    ) {
        if self.shutdown_started.load(Ordering::SeqCst) {
            return;
        }
        let _ = self.tx.send(AppBarCmd::Apply {
            enabled,
            mon,
            height_px,
            anchor_to_monitor_edge,
            force,
            ack,
        });
        let raw = self.hwnd_raw.load(Ordering::SeqCst);
        if raw != 0 {
            unsafe {
                let _ = PostMessageW(
                    HWND(raw as *mut _),
                    WM_APPBAR_APPLY,
                    WPARAM(0),
                    LPARAM(0),
                );
            }
        }
    }

    pub fn shutdown(&self) {
        if self.shutdown_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let _ = self.tx.send(AppBarCmd::Shutdown);
        let raw = self.hwnd_raw.load(Ordering::SeqCst);
        if raw != 0 {
            unsafe {
                let _ = PostMessageW(
                    HWND(raw as *mut _),
                    WM_APPBAR_SHUTDOWN,
                    WPARAM(0),
                    LPARAM(0),
                );
            }
        }
        let done_rx = self
            .done_rx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(rx) = done_rx {
            let _ = rx.recv_timeout(Duration::from_millis(300));
        }
    }
}

impl Drop for EdgeAppBarGuard {
    fn drop(&mut self) {
        self.shutdown();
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
    fn compute_notch_reserve_px_scales_and_clamps() {
        assert_eq!(compute_notch_reserve_px(1.0), 48);
        assert_eq!(compute_notch_reserve_px(1.25), 60);
        assert_eq!(compute_notch_reserve_px(1.5), 72);
        assert_eq!(compute_notch_reserve_px(2.0), 96);
        assert_eq!(compute_notch_reserve_px(0.1), 36); // clamped to 0.75 * 48
        assert_eq!(compute_notch_reserve_px(8.0), 192); // clamped to 4.0 * 48
    }

    #[test]
    fn compute_dock_reserve_px_scales_and_clamps() {
        // (46 + 18 + 10 + 6) = 80
        assert_eq!(compute_dock_reserve_px(1.0, 46, 10), 80);
        assert_eq!(compute_dock_reserve_px(1.25, 46, 10), 100);
        assert_eq!(compute_dock_reserve_px(1.5, 46, 10), 120);
        assert_eq!(compute_dock_reserve_px(2.0, 46, 10), 160);
        assert_eq!(compute_dock_reserve_px(0.1, 46, 10), 60); // clamped to 0.75 * 80
        assert_eq!(compute_dock_reserve_px(8.0, 46, 10), 320); // clamped to 4.0 * 80
    }

    #[test]
    fn initial_and_final_top_appbar_rect() {
        let init = compute_initial_appbar_rect(AppBarEdge::Top, MON, 48);
        assert_eq!((init.left, init.top, init.right, init.bottom), (0, 0, 1920, 48));

        let queried = RECT {
            left: 0,
            top: 4,
            right: 1920,
            bottom: 50,
        };
        let finalized = finalize_appbar_rect(AppBarEdge::Top, MON, queried, 48, true)
            .expect("top rect should finalize");
        assert_eq!(
            (finalized.left, finalized.top, finalized.right, finalized.bottom),
            (0, 4, 1920, 52)
        );
    }

    #[test]
    fn final_bottom_appbar_rect_handles_anchor_modes_and_native_taskbar() {
        let init = compute_initial_appbar_rect(AppBarEdge::Bottom, MON, 80);
        assert_eq!(
            (init.left, init.top, init.right, init.bottom),
            (0, 1000, 1920, 1080)
        );

        // Hidden taskbar (anchor_to_monitor_edge = true)
        let free = finalize_appbar_rect(AppBarEdge::Bottom, MON, init, 80, true)
            .expect("bottom rect should fit");
        assert_eq!((free.left, free.top, free.right, free.bottom), (0, 1000, 1920, 1080));

        // Native taskbar occupies bottom 48px, pushing queried.bottom to 1032
        let pushed = RECT {
            left: 0,
            top: 952,
            right: 1920,
            bottom: 1032,
        };
        // With anchor_to_monitor_edge = false (taskbar visible), stack above native taskbar
        let stacked = finalize_appbar_rect(AppBarEdge::Bottom, MON, pushed, 80, false)
            .expect("stacked bottom rect should fit");
        assert_eq!(
            (stacked.left, stacked.top, stacked.right, stacked.bottom),
            (0, 952, 1920, 1032)
        );

        // With anchor_to_monitor_edge = true and height smaller than taskbar, bail out (Trap 1)
        let overlap = finalize_appbar_rect(AppBarEdge::Bottom, MON, pushed, 40, true);
        assert!(overlap.is_none());
    }
}
