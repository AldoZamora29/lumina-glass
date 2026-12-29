use crate::system::sys_status::lang_id_to_code;
use serde::{Deserialize, Serialize};
use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;
use windows::core::{w, HSTRING, PWSTR};
use windows::Win32::Foundation::{
    ERROR_NO_MORE_ITEMS, ERROR_SUCCESS, HINSTANCE, HWND, LPARAM, LRESULT, WPARAM,
};
use windows::Win32::Globalization::{
    GetLocaleInfoW, LOCALE_SISO639LANGNAME, LOCALE_SLOCALIZEDDISPLAYNAME,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
    COINIT_APARTMENTTHREADED,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Registry::{
    RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_LOCAL_MACHINE,
    KEY_READ, REG_EXPAND_SZ, REG_SZ, REG_VALUE_TYPE,
};
use windows::Win32::System::Shutdown::LockWorkStation;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, GetKeyboardLayout, GetKeyboardLayoutList, SendInput, HKL, INPUT, INPUT_0,
    INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP,
    VIRTUAL_KEY, VK_CONTROL, VK_LCONTROL, VK_LMENU, VK_LSHIFT, VK_LWIN, VK_MENU, VK_RCONTROL,
    VK_RMENU, VK_RSHIFT, VK_RWIN, VK_SHIFT, VK_SNAPSHOT, VK_SPACE, VK_VOLUME_DOWN, VK_VOLUME_MUTE,
    VK_VOLUME_UP,
};
use windows::Win32::UI::Shell::SHLoadIndirectString;
use windows::Win32::UI::TextServices::{
    CLSID_TF_InputProcessorProfiles, ITfInputProcessorProfileMgr, ITfInputProcessorProfiles,
    GUID_TFCAT_TIP_KEYBOARD, TF_INPUTPROCESSORPROFILE, TF_IPPMF_ENABLEPROFILE,
    TF_IPPMF_FORSESSION, TF_IPP_FLAG_ENABLED, TF_PROFILETYPE_INPUTPROCESSOR,
    TF_PROFILETYPE_KEYBOARDLAYOUT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, FindWindowExW, GetClassNameW, GetForegroundWindow,
    GetGUIThreadInfo, GetMessageW, GetWindowThreadProcessId, IsWindow, PostMessageW,
    PostThreadMessageW, SetWindowsHookExW, TranslateMessage, UnhookWindowsHookEx, GUITHREADINFO,
    HHOOK, KBDLLHOOKSTRUCT, LLKHF_EXTENDED, LLKHF_INJECTED, MSG, WH_KEYBOARD_LL, WM_KEYDOWN,
    WM_KEYUP, WM_INPUTLANGCHANGEREQUEST, WM_QUIT, WM_SYSKEYDOWN, WM_SYSKEYUP,
};

const VK_LWIN_U16: u16 = VK_LWIN.0;
const VK_RWIN_U16: u16 = VK_RWIN.0;
const VK_SPACE_U16: u16 = VK_SPACE.0;
const VK_SNAPSHOT_U16: u16 = VK_SNAPSHOT.0;
const VK_L_U16: u16 = b'L' as u16;
const VK_S_U16: u16 = b'S' as u16;
const VK_VOLUME_MUTE_U16: u16 = VK_VOLUME_MUTE.0;
const VK_VOLUME_DOWN_U16: u16 = VK_VOLUME_DOWN.0;
const VK_VOLUME_UP_U16: u16 = VK_VOLUME_UP.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VolumeKeyAction {
    Up,
    Down,
    Mute,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputLanguageProfileDto {
    pub code: String,
    pub language_name: String,
    pub layout_name: String,
    pub lang_id: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputLangOsdEvent {
    pub profiles: Vec<InputLanguageProfileDto>,
    pub active_index: usize,
    pub win_released: bool,
}

#[derive(Debug, Clone)]
pub enum WinKeyEvent {
    ToggleLaunchpad,
    InputLangOsd(InputLangOsdEvent),
    PrepareScreenshot { request_id: u64 },
    VolumeKey(VolumeKeyAction),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HeldKey {
    pub vk: u16,
    pub scan: u16,
    pub extended: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WinKeyDecision {
    PassThrough,
    Swallow,
    ToggleLaunchpad,
    ReplayWinThenKey { win: HeldKey, key: HeldKey },
    TriggerLockWorkstation,
    SwitchInputLanguage { backward: bool },
    EndInputLanguageSwitch,
    PrepareScreenshot { key: HeldKey, with_win_shift: bool },
    VolumeKey(VolumeKeyAction),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum WinHoldState {
    #[default]
    Idle,
    /// `Win` down was swallowed; waiting to see if user taps alone or presses a chord key.
    Swallowed(HeldKey),
    /// A `Win + Space` chord was consumed; emit `EndInputLanguageSwitch` on Win release.
    ConsumedLangChord(u16),
    /// A non-language chord (e.g. `Win + Shift + S`) was consumed; swallow Win release silently.
    ConsumedChord(u16),
    /// Chord was replayed (or `Win` was pressed with another modifier) and `Win` is still down.
    PassedThrough(u16),
}

#[derive(Debug, Default)]
pub struct WinKeyStateMachine {
    state: WinHoldState,
    swallow_release_vk: Option<u16>,
}

fn is_win_vk(vk: u16) -> bool {
    vk == VK_LWIN_U16 || vk == VK_RWIN_U16
}

impl WinKeyStateMachine {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reset(&mut self) {
        self.state = WinHoldState::Idle;
        self.swallow_release_vk = None;
    }

    pub fn state_label(&self) -> &'static str {
        match self.state {
            WinHoldState::Idle => "Idle",
            WinHoldState::Swallowed(_) => "Swallowed",
            WinHoldState::ConsumedLangChord(_) => "ConsumedLangChord",
            WinHoldState::ConsumedChord(_) => "ConsumedChord",
            WinHoldState::PassedThrough(_) => "PassedThrough",
        }
    }

    /// Returns `Some(vk)` **only** when `Win` was actually passed through to Windows.
    /// Never returns `Some` for `Swallowed`, `ConsumedLangChord`, or `ConsumedChord`, because
    /// `GetAsyncKeyState` does not reflect a swallowed physical `Win` press and would falsely reset the FSM.
    pub fn passed_through_win_vk(&self) -> Option<u16> {
        match self.state {
            WinHoldState::PassedThrough(vk) => Some(vk),
            WinHoldState::Idle
            | WinHoldState::Swallowed(_)
            | WinHoldState::ConsumedLangChord(_)
            | WinHoldState::ConsumedChord(_) => None,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn on_key_event(
        &mut self,
        vk: u16,
        scan: u16,
        extended: bool,
        is_key_down: bool,
        injected: bool,
        modifier_held_on_down: bool,
        enabled: bool,
    ) -> WinKeyDecision {
        self.on_key_event_ext(
            vk,
            scan,
            extended,
            is_key_down,
            injected,
            modifier_held_on_down,
            modifier_held_on_down,
            enabled,
            true,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn on_key_event_ext(
        &mut self,
        vk: u16,
        scan: u16,
        extended: bool,
        is_key_down: bool,
        injected: bool,
        modifier_held_on_down: bool,
        shift_held: bool,
        enabled: bool,
        screenshot_enabled: bool,
    ) -> WinKeyDecision {
        if injected {
            return WinKeyDecision::PassThrough;
        }

        // Hardware volume keys are intercepted regardless of HOOK_ENABLED / fullscreen state.
        let vol_action = match vk {
            VK_VOLUME_UP_U16 => Some(VolumeKeyAction::Up),
            VK_VOLUME_DOWN_U16 => Some(VolumeKeyAction::Down),
            VK_VOLUME_MUTE_U16 => Some(VolumeKeyAction::Mute),
            _ => None,
        };
        if let Some(action) = vol_action {
            return if is_key_down {
                WinKeyDecision::VolumeKey(action)
            } else {
                WinKeyDecision::Swallow
            };
        }

        if self.swallow_release_vk == Some(vk) {
            if !is_key_down {
                self.swallow_release_vk = None;
            }
            return WinKeyDecision::Swallow;
        }

        if screenshot_enabled && is_key_down && vk == VK_SNAPSHOT_U16 {
            self.swallow_release_vk = Some(VK_SNAPSHOT_U16);
            return WinKeyDecision::PrepareScreenshot {
                key: HeldKey { vk, scan, extended },
                with_win_shift: false,
            };
        }

        if !enabled {
            if !screenshot_enabled {
                self.state = WinHoldState::Idle;
                return WinKeyDecision::PassThrough;
            }
            match self.state {
                WinHoldState::Idle => {
                    if is_key_down && is_win_vk(vk) {
                        self.state = WinHoldState::PassedThrough(vk);
                    }
                    return WinKeyDecision::PassThrough;
                }
                WinHoldState::PassedThrough(win_vk) => {
                    if !is_key_down && vk == win_vk {
                        self.state = WinHoldState::Idle;
                        return WinKeyDecision::PassThrough;
                    }
                    if is_key_down && vk == VK_S_U16 && shift_held {
                        self.swallow_release_vk = Some(VK_S_U16);
                        return WinKeyDecision::PrepareScreenshot {
                            key: HeldKey { vk, scan, extended },
                            with_win_shift: true,
                        };
                    }
                    return WinKeyDecision::PassThrough;
                }
                WinHoldState::Swallowed(_)
                | WinHoldState::ConsumedLangChord(_)
                | WinHoldState::ConsumedChord(_) => {
                    self.state = WinHoldState::Idle;
                    return WinKeyDecision::PassThrough;
                }
            }
        }

        match self.state {
            WinHoldState::Idle => {
                if is_key_down && is_win_vk(vk) {
                    if modifier_held_on_down {
                        self.state = WinHoldState::PassedThrough(vk);
                        WinKeyDecision::PassThrough
                    } else {
                        self.state = WinHoldState::Swallowed(HeldKey { vk, scan, extended });
                        WinKeyDecision::Swallow
                    }
                } else {
                    WinKeyDecision::PassThrough
                }
            }
            WinHoldState::Swallowed(win) => {
                if is_win_vk(vk) {
                    if is_key_down {
                        // Auto-repeat while holding Win alone stays swallowed.
                        WinKeyDecision::Swallow
                    } else if vk == win.vk {
                        self.state = WinHoldState::Idle;
                        WinKeyDecision::ToggleLaunchpad
                    } else {
                        WinKeyDecision::PassThrough
                    }
                } else if is_key_down {
                    if vk == VK_L_U16 {
                        // Transition straight to Idle so Secure Desktop / UAC cannot strand us in
                        // SuppressedChord and swallow future 'L' keystrokes.
                        self.state = WinHoldState::Idle;
                        WinKeyDecision::TriggerLockWorkstation
                    } else if vk == VK_SPACE_U16 {
                        self.state = WinHoldState::ConsumedLangChord(win.vk);
                        WinKeyDecision::SwitchInputLanguage {
                            backward: modifier_held_on_down,
                        }
                    } else if screenshot_enabled && vk == VK_S_U16 && shift_held {
                        self.state = WinHoldState::ConsumedChord(win.vk);
                        self.swallow_release_vk = Some(VK_S_U16);
                        WinKeyDecision::PrepareScreenshot {
                            key: HeldKey { vk, scan, extended },
                            with_win_shift: true,
                        }
                    } else {
                        self.state = WinHoldState::PassedThrough(win.vk);
                        WinKeyDecision::ReplayWinThenKey {
                            win,
                            key: HeldKey { vk, scan, extended },
                        }
                    }
                } else {
                    // Unrelated key release while holding Win (e.g. a key pressed before Win).
                    WinKeyDecision::PassThrough
                }
            }
            WinHoldState::ConsumedLangChord(win_vk) => {
                if vk == win_vk {
                    if is_key_down {
                        WinKeyDecision::Swallow
                    } else {
                        self.state = WinHoldState::Idle;
                        WinKeyDecision::EndInputLanguageSwitch
                    }
                } else if vk == VK_SPACE_U16 {
                    if is_key_down {
                        WinKeyDecision::SwitchInputLanguage {
                            backward: modifier_held_on_down,
                        }
                    } else {
                        WinKeyDecision::Swallow
                    }
                } else {
                    WinKeyDecision::PassThrough
                }
            }
            WinHoldState::ConsumedChord(win_vk) => {
                if vk == win_vk {
                    if is_key_down {
                        WinKeyDecision::Swallow
                    } else {
                        self.state = WinHoldState::Idle;
                        WinKeyDecision::Swallow
                    }
                } else {
                    WinKeyDecision::PassThrough
                }
            }
            WinHoldState::PassedThrough(win_vk) => {
                if !is_key_down && vk == win_vk {
                    self.state = WinHoldState::Idle;
                    WinKeyDecision::PassThrough
                } else if screenshot_enabled && is_key_down && vk == VK_S_U16 && shift_held {
                    self.swallow_release_vk = Some(VK_S_U16);
                    WinKeyDecision::PrepareScreenshot {
                        key: HeldKey { vk, scan, extended },
                        with_win_shift: true,
                    }
                } else {
                    WinKeyDecision::PassThrough
                }
            }
        }
    }
}

enum WinKeyAction {
    ToggleLaunchpad,
    LockWorkstation,
    SwitchInputLanguage { backward: bool },
    EndInputLanguageSwitch,
    PrepareScreenshot { key: HeldKey, with_win_shift: bool },
    VolumeKey(VolumeKeyAction),
    Trace(String),
}

static HOOK_ENABLED: AtomicBool = AtomicBool::new(true);
static HOOK_FULLSCREEN_PAUSED: AtomicBool = AtomicBool::new(false);
static STATE_MACHINE: OnceLock<Mutex<WinKeyStateMachine>> = OnceLock::new();
static ACTION_TX: OnceLock<Mutex<Option<Sender<WinKeyAction>>>> = OnceLock::new();

fn state_machine() -> &'static Mutex<WinKeyStateMachine> {
    STATE_MACHINE.get_or_init(|| Mutex::new(WinKeyStateMachine::new()))
}

fn action_tx() -> &'static Mutex<Option<Sender<WinKeyAction>>> {
    ACTION_TX.get_or_init(|| Mutex::new(None))
}

fn held_modifier_mask() -> u16 {
    const MODS: [VIRTUAL_KEY; 9] = [
        VK_CONTROL,
        VK_LCONTROL,
        VK_RCONTROL,
        VK_MENU,
        VK_LMENU,
        VK_RMENU,
        VK_SHIFT,
        VK_LSHIFT,
        VK_RSHIFT,
    ];
    let mut mask = 0u16;
    unsafe {
        for (idx, &vk) in MODS.iter().enumerate() {
            if GetAsyncKeyState(vk.0 as i32) < 0 {
                mask |= 1u16 << idx;
            }
        }
    }
    mask
}

fn held_shift_mask() -> u16 {
    const SHIFTS: [VIRTUAL_KEY; 3] = [VK_SHIFT, VK_LSHIFT, VK_RSHIFT];
    let mut mask = 0u16;
    unsafe {
        for (idx, &vk) in SHIFTS.iter().enumerate() {
            if GetAsyncKeyState(vk.0 as i32) < 0 {
                mask |= 1u16 << idx;
            }
        }
    }
    mask
}

fn make_key_input(key: HeldKey, key_up: bool) -> INPUT {
    let mut flags = KEYBD_EVENT_FLAGS(0);
    if key.extended {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if key_up {
        flags |= KEYEVENTF_KEYUP;
    }
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(key.vk),
                wScan: key.scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn replay_win_then_key(win: HeldKey, key: HeldKey) {
    let inputs = [make_key_input(win, false), make_key_input(key, false)];
    unsafe {
        let _ = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
    }
}

fn reinject_screenshot(key: HeldKey, with_win_shift: bool) {
    unsafe {
        let mut inputs = Vec::with_capacity(6);
        if with_win_shift {
            let win_down = GetAsyncKeyState(VK_LWIN.0 as i32) < 0
                || GetAsyncKeyState(VK_RWIN.0 as i32) < 0;
            let shift_down = GetAsyncKeyState(VK_LSHIFT.0 as i32) < 0
                || GetAsyncKeyState(VK_RSHIFT.0 as i32) < 0;
            let lwin = HeldKey {
                vk: VK_LWIN_U16,
                scan: 0x5B,
                extended: true,
            };
            let lshift = HeldKey {
                vk: VK_LSHIFT.0,
                scan: 0x2A,
                extended: false,
            };
            if !win_down {
                inputs.push(make_key_input(lwin, false));
            }
            if !shift_down {
                inputs.push(make_key_input(lshift, false));
            }
            inputs.push(make_key_input(key, false));
            inputs.push(make_key_input(key, true));
            if !shift_down {
                inputs.push(make_key_input(lshift, true));
            }
            if !win_down {
                inputs.push(make_key_input(lwin, true));
            }
        } else {
            inputs.push(make_key_input(key, false));
            inputs.push(make_key_input(key, true));
        }
        let _ = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
    }
}

fn emit_action(action: WinKeyAction) {
    let guard = action_tx().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(tx) = guard.as_ref() {
        let _ = tx.send(action);
    }
}

struct ComStaGuard(bool);

impl ComStaGuard {
    fn enter() -> Self {
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        Self(hr.is_ok())
    }
}

impl Drop for ComStaGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe {
                CoUninitialize();
            }
        }
    }
}

fn resolve_input_focus_target() -> (HWND, HWND, u32) {
    unsafe {
        let fg = GetForegroundWindow();
        if fg.0.is_null() {
            return (HWND::default(), HWND::default(), 0);
        }
        let fg_tid = GetWindowThreadProcessId(fg, None);
        let mut target_hwnd = fg;
        let mut target_tid = fg_tid;

        if fg_tid != 0 {
            let mut gui = GUITHREADINFO {
                cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
                ..Default::default()
            };
            if GetGUIThreadInfo(fg_tid, &mut gui).is_ok()
                && !gui.hwndFocus.0.is_null()
                && IsWindow(gui.hwndFocus).as_bool()
            {
                target_hwnd = gui.hwndFocus;
                let focus_tid = GetWindowThreadProcessId(target_hwnd, None);
                if focus_tid != 0 {
                    target_tid = focus_tid;
                }
            }
        }

        let mut cls = [0u16; 128];
        let len = GetClassNameW(target_hwnd, &mut cls);
        if len > 0 && String::from_utf16_lossy(&cls[..len as usize]) == "ApplicationFrameWindow" {
            if let Ok(core_win) = FindWindowExW(
                target_hwnd,
                HWND::default(),
                w!("Windows.UI.Core.CoreWindow"),
                None,
            ) {
                if !core_win.0.is_null() && IsWindow(core_win).as_bool() {
                    target_hwnd = core_win;
                    let core_tid = GetWindowThreadProcessId(core_win, None);
                    if core_tid != 0 {
                        target_tid = core_tid;
                    }
                }
            }
        }

        (fg, target_hwnd, target_tid)
    }
}

fn post_input_lang_change(fg: HWND, target_hwnd: HWND, next_hkl: HKL) {
    if next_hkl.0.is_null() {
        return;
    }
    let lparam = LPARAM(next_hkl.0 as isize);
    unsafe {
        if !target_hwnd.0.is_null() && IsWindow(target_hwnd).as_bool() {
            let _ = PostMessageW(target_hwnd, WM_INPUTLANGCHANGEREQUEST, WPARAM(0), lparam);
        }
        if !fg.0.is_null() && fg != target_hwnd && IsWindow(fg).as_bool() {
            let _ = PostMessageW(fg, WM_INPUTLANGCHANGEREQUEST, WPARAM(0), lparam);
        }
    }
}

struct RegKeyGuard(HKEY);

impl Drop for RegKeyGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = RegCloseKey(self.0);
            }
        }
    }
}

fn read_reg_sz(hkey: HKEY, value_name: &str) -> Option<String> {
    unsafe {
        let h_name = HSTRING::from(value_name);
        let mut val_type = REG_VALUE_TYPE::default();
        let mut byte_len = 0u32;
        if RegQueryValueExW(
            hkey,
            &h_name,
            None,
            Some(&mut val_type),
            None,
            Some(&mut byte_len),
        ) != ERROR_SUCCESS
            || byte_len < 2
            || (val_type != REG_SZ && val_type != REG_EXPAND_SZ)
        {
            return None;
        }
        let mut raw = vec![0u8; byte_len as usize];
        if RegQueryValueExW(
            hkey,
            &h_name,
            None,
            Some(&mut val_type),
            Some(raw.as_mut_ptr()),
            Some(&mut byte_len),
        ) != ERROR_SUCCESS
        {
            return None;
        }
        let u16_len = (byte_len as usize) / 2;
        let mut wide = Vec::with_capacity(u16_len);
        for chunk in raw[..u16_len * 2].as_chunks::<2>().0 {
            wide.push(u16::from_le_bytes([chunk[0], chunk[1]]));
        }
        let end = wide.iter().position(|&c| c == 0).unwrap_or(wide.len());
        let text = String::from_utf16_lossy(&wide[..end]).trim().to_string();
        (!text.is_empty()).then_some(text)
    }
}

fn load_indirect_string(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if !trimmed.starts_with('@') {
        return Some(trimmed.to_string());
    }
    unsafe {
        let h_src = HSTRING::from(trimmed);
        let mut buf = [0u16; 256];
        if SHLoadIndirectString(&h_src, &mut buf, None).is_ok() {
            let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            let s = String::from_utf16_lossy(&buf[..end]).trim().to_string();
            if !s.is_empty() {
                return Some(s);
            }
        }
    }
    None
}

fn get_locale_info_string(lang_id: u16, lctype: u32) -> Option<String> {
    if lang_id == 0 {
        return None;
    }
    unsafe {
        let mut buf = [0u16; 128];
        let len = GetLocaleInfoW(lang_id as u32, lctype, Some(&mut buf));
        if len <= 1 {
            return None;
        }
        let slice = &buf[..(len as usize - 1)];
        let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
        let s = String::from_utf16_lossy(&slice[..end]).trim().to_string();
        (!s.is_empty()).then_some(s)
    }
}

fn find_klid_for_layout_id(target_layout_id: &str) -> Option<String> {
    unsafe {
        let mut root = HKEY::default();
        if RegOpenKeyExW(
            HKEY_LOCAL_MACHINE,
            w!(r"SYSTEM\CurrentControlSet\Control\Keyboard Layouts"),
            0,
            KEY_READ,
            &mut root,
        ) != ERROR_SUCCESS
        {
            return None;
        }
        let _guard = RegKeyGuard(root);
        let mut index = 0u32;
        loop {
            let mut name_buf = [0u16; 64];
            let mut name_len = name_buf.len() as u32;
            let err = RegEnumKeyExW(
                root,
                index,
                PWSTR(name_buf.as_mut_ptr()),
                &mut name_len,
                None,
                PWSTR::null(),
                None,
                None,
            );
            index += 1;
            if err == ERROR_NO_MORE_ITEMS {
                break;
            }
            if err != ERROR_SUCCESS || name_len == 0 {
                continue;
            }
            let sub_name = String::from_utf16_lossy(&name_buf[..name_len as usize]);
            let mut sub = HKEY::default();
            if RegOpenKeyExW(root, &HSTRING::from(sub_name.as_str()), 0, KEY_READ, &mut sub)
                != ERROR_SUCCESS
            {
                continue;
            }
            let _sub_guard = RegKeyGuard(sub);
            if let Some(lid) = read_reg_sz(sub, "Layout Id") {
                if lid.eq_ignore_ascii_case(target_layout_id) {
                    return Some(sub_name);
                }
            }
        }
    }
    None
}

fn read_keyboard_layout_name(hkl: HKL, lang_id: u16) -> Option<String> {
    let hi = ((hkl.0 as usize) >> 16) as u16;
    let klid = if (hi & 0xF000) == 0xF000 {
        let target = format!("{:04X}", hi & 0x0FFF);
        find_klid_for_layout_id(&target)?
    } else if hi != 0 {
        format!("{:08X}", hi as u32)
    } else if lang_id != 0 {
        format!("{:08X}", lang_id as u32)
    } else {
        return None;
    };

    let reg_path = format!(r"SYSTEM\CurrentControlSet\Control\Keyboard Layouts\{klid}");
    unsafe {
        let mut hkey = HKEY::default();
        if RegOpenKeyExW(
            HKEY_LOCAL_MACHINE,
            &HSTRING::from(reg_path.as_str()),
            0,
            KEY_READ,
            &mut hkey,
        ) != ERROR_SUCCESS
        {
            return None;
        }
        let _guard = RegKeyGuard(hkey);
        if let Some(display) = read_reg_sz(hkey, "Layout Display Name") {
            if let Some(resolved) = load_indirect_string(&display) {
                return Some(resolved);
            }
        }
        read_reg_sz(hkey, "Layout Text")
    }
}

fn build_profile_dto(
    lang_id: u16,
    hkl: HKL,
    tsf_desc: Option<String>,
) -> InputLanguageProfileDto {
    let code = get_locale_info_string(lang_id, LOCALE_SISO639LANGNAME)
        .map(|s| s.to_ascii_uppercase())
        .unwrap_or_else(|| lang_id_to_code(lang_id).to_string());
    let language_name = get_locale_info_string(lang_id, LOCALE_SLOCALIZEDDISPLAYNAME)
        .unwrap_or_else(|| code.clone());
    let layout_name = tsf_desc
        .filter(|s| !s.trim().is_empty())
        .or_else(|| read_keyboard_layout_name(hkl, lang_id))
        .unwrap_or_else(|| language_name.clone());
    InputLanguageProfileDto {
        code,
        language_name,
        layout_name,
        lang_id,
    }
}

#[derive(Clone)]
struct RichInputProfile {
    tsf: Option<TF_INPUTPROCESSORPROFILE>,
    hkl: HKL,
    dto: InputLanguageProfileDto,
}

fn enumerate_input_profiles_tsf(current_hkl: HKL) -> Option<(Vec<RichInputProfile>, usize)> {
    unsafe {
        let mgr: ITfInputProcessorProfileMgr =
            CoCreateInstance(&CLSID_TF_InputProcessorProfiles, None, CLSCTX_INPROC_SERVER).ok()?;
        let ipp: Option<ITfInputProcessorProfiles> =
            CoCreateInstance(&CLSID_TF_InputProcessorProfiles, None, CLSCTX_INPROC_SERVER).ok();
        let enum_profiles = mgr.EnumProfiles(0).ok()?;

        let mut raw: Vec<TF_INPUTPROCESSORPROFILE> = Vec::new();
        loop {
            let mut batch = [TF_INPUTPROCESSORPROFILE::default(); 8];
            let mut fetched = 0u32;
            if enum_profiles.Next(&mut batch, &mut fetched).is_err() || fetched == 0 {
                break;
            }
            for p in &batch[..fetched as usize] {
                if (p.dwFlags & TF_IPP_FLAG_ENABLED) == 0 {
                    continue;
                }
                let is_kbd_layout = p.dwProfileType == TF_PROFILETYPE_KEYBOARDLAYOUT;
                let is_kbd_tip = p.dwProfileType == TF_PROFILETYPE_INPUTPROCESSOR
                    && p.catid == GUID_TFCAT_TIP_KEYBOARD;
                if !is_kbd_layout && !is_kbd_tip {
                    continue;
                }
                let dup = raw.iter().any(|existing| {
                    existing.dwProfileType == p.dwProfileType
                        && existing.langid == p.langid
                        && existing.clsid == p.clsid
                        && existing.guidProfile == p.guidProfile
                        && existing.hkl.0 == p.hkl.0
                });
                if !dup {
                    raw.push(*p);
                }
            }
        }

        if raw.len() < 2 {
            return None;
        }

        let current_langid = (current_hkl.0 as usize & 0xFFFF) as u16;
        let mut active_idx = if !current_hkl.0.is_null() {
            raw.iter()
                .position(|p| p.hkl == current_hkl || p.hklSubstitute == current_hkl)
        } else {
            None
        };

        if active_idx.is_none() {
            let mut active = TF_INPUTPROCESSORPROFILE::default();
            if mgr
                .GetActiveProfile(&GUID_TFCAT_TIP_KEYBOARD, &mut active)
                .is_ok()
            {
                active_idx = raw.iter().position(|p| {
                    if p.dwProfileType == TF_PROFILETYPE_INPUTPROCESSOR
                        && active.dwProfileType == TF_PROFILETYPE_INPUTPROCESSOR
                    {
                        p.langid == active.langid
                            && p.clsid == active.clsid
                            && p.guidProfile == active.guidProfile
                    } else {
                        (!active.hkl.0.is_null() && p.hkl == active.hkl)
                            || p.langid == active.langid
                    }
                });
            }
        }

        if active_idx.is_none() && current_langid != 0 {
            active_idx = raw.iter().position(|p| p.langid == current_langid);
        }

        let profiles = raw
            .into_iter()
            .map(|p| {
                let effective_hkl = if !p.hkl.0.is_null() {
                    p.hkl
                } else if !p.hklSubstitute.0.is_null() {
                    p.hklSubstitute
                } else {
                    HKL(p.langid as isize as *mut _)
                };
                let tsf_desc = if p.dwProfileType == TF_PROFILETYPE_INPUTPROCESSOR {
                    ipp.as_ref().and_then(|iface| {
                        iface
                            .GetLanguageProfileDescription(&p.clsid, p.langid, &p.guidProfile)
                            .ok()
                            .map(|b| b.to_string())
                    })
                } else {
                    None
                };
                let dto = build_profile_dto(p.langid, effective_hkl, tsf_desc);
                RichInputProfile {
                    tsf: Some(p),
                    hkl: effective_hkl,
                    dto,
                }
            })
            .collect();

        Some((profiles, active_idx.unwrap_or(0)))
    }
}

fn enumerate_input_profiles_hkl(current_hkl: HKL) -> Option<(Vec<RichInputProfile>, usize)> {
    unsafe {
        let count = GetKeyboardLayoutList(None);
        if count < 2 {
            return None;
        }
        let mut layouts = vec![HKL::default(); count as usize];
        let actual = GetKeyboardLayoutList(Some(&mut layouts));
        if actual < 2 {
            return None;
        }
        layouts.truncate(actual as usize);
        let current_langid = (current_hkl.0 as usize & 0xFFFF) as u16;
        let cur = layouts
            .iter()
            .position(|&h| h == current_hkl)
            .or_else(|| {
                (current_langid != 0).then(|| {
                    layouts
                        .iter()
                        .position(|&h| (h.0 as usize & 0xFFFF) as u16 == current_langid)
                })?
            })
            .unwrap_or(0);
        let profiles = layouts
            .into_iter()
            .map(|h| {
                let lang_id = (h.0 as usize & 0xFFFF) as u16;
                RichInputProfile {
                    tsf: None,
                    hkl: h,
                    dto: build_profile_dto(lang_id, h, None),
                }
            })
            .collect();
        Some((profiles, cur))
    }
}

fn activate_rich_profile(fg: HWND, target_hwnd: HWND, profile: &RichInputProfile) {
    if let Some(next) = profile.tsf {
        unsafe {
            if let Ok(mgr) = CoCreateInstance::<_, ITfInputProcessorProfileMgr>(
                &CLSID_TF_InputProcessorProfiles,
                None,
                CLSCTX_INPROC_SERVER,
            ) {
                let _ = mgr.ActivateProfile(
                    next.dwProfileType,
                    next.langid,
                    &next.clsid,
                    &next.guidProfile,
                    next.hkl,
                    TF_IPPMF_FORSESSION | TF_IPPMF_ENABLEPROFILE,
                );
            }
        }
    }
    post_input_lang_change(fg, target_hwnd, profile.hkl);
}

fn switch_input_language(
    backward: bool,
    active_chord: &mut Option<(Vec<RichInputProfile>, usize)>,
) -> Option<InputLangOsdEvent> {
    let (fg, target_hwnd, target_tid) = resolve_input_focus_target();
    let current_hkl = unsafe { GetKeyboardLayout(target_tid) };

    if active_chord.is_none() {
        *active_chord = enumerate_input_profiles_tsf(current_hkl)
            .or_else(|| enumerate_input_profiles_hkl(current_hkl));
    }

    let (profiles, cur_idx) = active_chord.as_mut()?;
    if profiles.len() < 2 {
        return None;
    }

    let next_idx = if backward {
        (*cur_idx + profiles.len() - 1) % profiles.len()
    } else {
        (*cur_idx + 1) % profiles.len()
    };
    *cur_idx = next_idx;
    activate_rich_profile(fg, target_hwnd, &profiles[next_idx]);

    Some(InputLangOsdEvent {
        profiles: profiles.iter().map(|p| p.dto.clone()).collect(),
        active_index: next_idx,
        win_released: false,
    })
}

fn dispatch_fg_summary() -> (String, u32) {
    unsafe {
        let fg = GetForegroundWindow();
        if fg.0.is_null() {
            return ("<null>".to_string(), 0);
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(fg, Some(&mut pid));
        let mut cls = [0u16; 128];
        let len = GetClassNameW(fg, &mut cls);
        let class_name = if len > 0 {
            String::from_utf16_lossy(&cls[..len as usize])
        } else {
            "<unknown>".to_string()
        };
        (class_name, pid)
    }
}

unsafe extern "system" fn ll_keyboard_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let msg = wparam.0 as u32;
        let is_down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
        let is_up = msg == WM_KEYUP || msg == WM_SYSKEYUP;
        if is_down || is_up {
            let info = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
            let vk = info.vkCode as u16;
            let scan = info.scanCode as u16;
            let extended = (info.flags.0 & LLKHF_EXTENDED.0) != 0;
            let injected = (info.flags.0 & LLKHF_INJECTED.0) != 0;
            let fs_paused = HOOK_FULLSCREEN_PAUSED.load(Ordering::Relaxed);
            let enabled = HOOK_ENABLED.load(Ordering::Relaxed) && !fs_paused;
            let screenshot_enabled = !fs_paused;
            let shift_held = if is_down && !injected && screenshot_enabled && (vk == VK_SPACE_U16 || vk == VK_S_U16) {
                held_shift_mask() != 0
            } else {
                false
            };
            let mod_mask = if is_down && !injected {
                if enabled && is_win_vk(vk) {
                    held_modifier_mask()
                } else if vk == VK_SPACE_U16 && shift_held {
                    held_shift_mask()
                } else {
                    0
                }
            } else {
                0
            };

            let (state_before, state_after, decision) = {
                let mut sm = state_machine().lock().unwrap_or_else(|e| e.into_inner());
                // Self-heal stale PassedThrough states only (never Swallowed/Consumed*).
                if let Some(held_win_vk) = sm.passed_through_win_vk() {
                    if vk != held_win_vk && GetAsyncKeyState(held_win_vk as i32) >= 0 {
                        sm.reset();
                    }
                }
                let sb = sm.state_label();
                let d = sm.on_key_event_ext(
                    vk,
                    scan,
                    extended,
                    is_down,
                    injected,
                    mod_mask != 0,
                    shift_held,
                    enabled,
                    screenshot_enabled,
                );
                let sa = sm.state_label();
                (sb, sa, d)
            };

            if is_win_vk(vk) || !matches!(decision, WinKeyDecision::PassThrough) {
                let msg_str = match msg {
                    WM_KEYDOWN => "DOWN",
                    WM_KEYUP => "UP",
                    WM_SYSKEYDOWN => "SYSDOWN",
                    WM_SYSKEYUP => "SYSUP",
                    _ => "OTHER",
                };
                emit_action(WinKeyAction::Trace(format!(
                    "{msg_str} vk=0x{vk:02X} scan=0x{scan:02X} ext={extended} inj={injected} en={enabled} fs={fs_paused} mod=0x{mod_mask:03X} sh={shift_held} {state_before}->{state_after} dec={decision:?}"
                )));
            }

            match decision {
                WinKeyDecision::PassThrough => {}
                WinKeyDecision::Swallow => return LRESULT(1),
                WinKeyDecision::ToggleLaunchpad => {
                    emit_action(WinKeyAction::ToggleLaunchpad);
                    return LRESULT(1);
                }
                WinKeyDecision::ReplayWinThenKey { win, key } => {
                    replay_win_then_key(win, key);
                    return LRESULT(1);
                }
                WinKeyDecision::TriggerLockWorkstation => {
                    emit_action(WinKeyAction::LockWorkstation);
                    return LRESULT(1);
                }
                WinKeyDecision::SwitchInputLanguage { backward } => {
                    emit_action(WinKeyAction::SwitchInputLanguage { backward });
                    return LRESULT(1);
                }
                WinKeyDecision::EndInputLanguageSwitch => {
                    emit_action(WinKeyAction::EndInputLanguageSwitch);
                    return LRESULT(1);
                }
                WinKeyDecision::PrepareScreenshot {
                    key,
                    with_win_shift,
                } => {
                    emit_action(WinKeyAction::PrepareScreenshot {
                        key,
                        with_win_shift,
                    });
                    return LRESULT(1);
                }
                WinKeyDecision::VolumeKey(action) => {
                    emit_action(WinKeyAction::VolumeKey(action));
                    return LRESULT(1);
                }
            }
        }
    }
    CallNextHookEx(HHOOK::default(), code, wparam, lparam)
}

fn should_write_log_file() -> bool {
    cfg!(debug_assertions) || std::env::var_os("LUMINA_WINKEY_LOG").is_some()
}

fn init_log_file(log_path: Option<&PathBuf>, initial_enabled: bool, role: &str) {
    if !should_write_log_file() {
        return;
    }
    if let Some(p) = log_path {
        if let Some(parent) = p.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(mut f) = OpenOptions::new().create(true).write(true).truncate(true).open(p) {
            let _ = writeln!(
                f,
                "=== lumina-glass win_key {role} started (pid={}, initial_enabled={initial_enabled}) ===",
                std::process::id(),
            );
        }
    }
}

fn write_trace_line(log_path: Option<&PathBuf>, started_at: Instant, line: &str) {
    if !should_write_log_file() {
        return;
    }
    let ms = started_at.elapsed().as_millis();
    let (fg_class, fg_pid) = dispatch_fg_summary();
    let entry = format!("[+{ms}ms] {line} fg={fg_class}(pid={fg_pid})");
    #[cfg(debug_assertions)]
    eprintln!("[win_key] {entry}");
    if let Some(path) = log_path {
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
            let _ = writeln!(f, "{entry}");
        }
    }
}

fn apply_hook_enabled(enabled: bool) {
    HOOK_ENABLED.store(enabled, Ordering::Relaxed);
    if !enabled {
        state_machine().lock().unwrap_or_else(|e| e.into_inner()).reset();
    }
    emit_action(WinKeyAction::Trace(format!("SET_ENABLED enabled={enabled}")));
}

fn apply_fullscreen_paused(paused: bool) {
    HOOK_FULLSCREEN_PAUSED.store(paused, Ordering::Relaxed);
    if paused {
        state_machine().lock().unwrap_or_else(|e| e.into_inner()).reset();
    }
    emit_action(WinKeyAction::Trace(format!(
        "SET_FULLSCREEN_PAUSED paused={paused}"
    )));
}

pub struct WinKeyHook {
    thread_id: Arc<Mutex<Option<u32>>>,
}

impl WinKeyHook {
    pub fn start(
        initial_enabled: bool,
        log_path: Option<PathBuf>,
        _taskbar_lock_path: Option<PathBuf>,
        on_event: Box<dyn Fn(WinKeyEvent) + Send + Sync>,
    ) -> Arc<Self> {
        let callback: Arc<dyn Fn(WinKeyEvent) + Send + Sync> = Arc::from(on_event);
        Self::start_in_process(initial_enabled, log_path, callback)
    }

    fn start_in_process(
        initial_enabled: bool,
        log_path: Option<PathBuf>,
        on_event: Arc<dyn Fn(WinKeyEvent) + Send + Sync>,
    ) -> Arc<Self> {
        HOOK_ENABLED.store(initial_enabled, Ordering::Relaxed);
        HOOK_FULLSCREEN_PAUSED.store(false, Ordering::Relaxed);
        state_machine()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .reset();
        init_log_file(log_path.as_ref(), initial_enabled, "in-process");
        let (tx, rx) = mpsc::channel::<WinKeyAction>();
        *action_tx().lock().unwrap_or_else(|e| e.into_inner()) = Some(tx);

        let callback = on_event;
        let worker_log_path = log_path;
        std::thread::Builder::new()
            .name("dock-winkey-dispatch".into())
            .spawn(move || {
                let _com = ComStaGuard::enter();
                let started_at = Instant::now();
                let mut active_lang_chord: Option<(Vec<RichInputProfile>, usize)> = None;
                let mut next_shot_id = 0u64;
                while let Ok(action) = rx.recv() {
                    match action {
                        WinKeyAction::ToggleLaunchpad => callback(WinKeyEvent::ToggleLaunchpad),
                        WinKeyAction::LockWorkstation => unsafe {
                            let _ = LockWorkStation();
                        },
                        WinKeyAction::SwitchInputLanguage { backward } => {
                            if let Some(ev) =
                                switch_input_language(backward, &mut active_lang_chord)
                            {
                                callback(WinKeyEvent::InputLangOsd(ev));
                            }
                        }
                        WinKeyAction::EndInputLanguageSwitch => {
                            if let Some((profiles, active_index)) = active_lang_chord.take() {
                                callback(WinKeyEvent::InputLangOsd(InputLangOsdEvent {
                                    profiles: profiles.into_iter().map(|p| p.dto).collect(),
                                    active_index,
                                    win_released: true,
                                }));
                            }
                        }
                        WinKeyAction::PrepareScreenshot {
                            key,
                            with_win_shift,
                        } => {
                            next_shot_id = next_shot_id.saturating_add(1);
                            callback(WinKeyEvent::PrepareScreenshot {
                                request_id: next_shot_id,
                            });
                            reinject_screenshot(key, with_win_shift);
                        }
                        WinKeyAction::VolumeKey(vol_action) => {
                            callback(WinKeyEvent::VolumeKey(vol_action));
                        }
                        WinKeyAction::Trace(line) => {
                            write_trace_line(worker_log_path.as_ref(), started_at, &line);
                        }
                    }
                }
            })
            .ok();

        let thread_id = Arc::new(Mutex::new(None));
        let thread_id_clone = Arc::clone(&thread_id);

        std::thread::Builder::new()
            .name("dock-winkey-hook".into())
            .spawn(move || unsafe {
                let tid = windows::Win32::System::Threading::GetCurrentThreadId();
                *thread_id_clone.lock().unwrap_or_else(|e| e.into_inner()) = Some(tid);
                let hmod = GetModuleHandleW(None)
                    .map(|h| HINSTANCE(h.0))
                    .unwrap_or_default();
                let hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(ll_keyboard_proc), hmod, 0);
                let Ok(hhook) = hook else {
                    let msg = format!("HOOK_INSTALL_FAILED err={:?}", hook.err());
                    eprintln!("[win_key] {msg}");
                    emit_action(WinKeyAction::Trace(msg));
                    return;
                };
                emit_action(WinKeyAction::Trace(format!("HOOK_INSTALLED tid={tid}")));
                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                let _ = UnhookWindowsHookEx(hhook);
            })
            .ok();

        Arc::new(Self { thread_id })
    }

    pub fn log_note(&self, note: &str) {
        let clean = note.replace(['\r', '\n'], " ");
        emit_action(WinKeyAction::Trace(format!("NOTE {clean}")));
    }

    pub fn set_enabled(&self, enabled: bool) {
        apply_hook_enabled(enabled);
    }

    pub fn set_fullscreen_paused(&self, paused: bool) {
        apply_fullscreen_paused(paused);
    }

    pub fn is_subprocess_alive(&self) -> bool {
        false
    }

    pub fn shutdown(&self) {
        self.set_enabled(false);
        if let Some(tid) = *self.thread_id.lock().unwrap_or_else(|e| e.into_inner()) {
            unsafe {
                let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
            }
        }
    }
}

impl Drop for WinKeyHook {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn solo_win_tap_swallows_both_and_toggles_launchpad() {
        let mut sm = WinKeyStateMachine::new();
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, true, false, false, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, false, false, false, true),
            WinKeyDecision::ToggleLaunchpad
        );
        // Right Win works the same way.
        assert_eq!(
            sm.on_key_event(VK_RWIN_U16, 0x5C, true, true, false, false, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(
            sm.on_key_event(VK_RWIN_U16, 0x5C, true, false, false, false, true),
            WinKeyDecision::ToggleLaunchpad
        );
    }

    #[test]
    fn two_consecutive_solo_win_taps_toggle_open_and_close_both_swallowed() {
        let mut sm = WinKeyStateMachine::new();
        // First tap -> open
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, true, false, false, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, false, false, false, true),
            WinKeyDecision::ToggleLaunchpad
        );
        assert_eq!(sm.state_label(), "Idle");

        // Second tap -> close
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, true, false, false, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, false, false, false, true),
            WinKeyDecision::ToggleLaunchpad
        );
        assert_eq!(sm.state_label(), "Idle");
    }

    #[test]
    fn win_hold_repeat_stays_swallowed() {
        let mut sm = WinKeyStateMachine::new();
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, true, false, false, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, true, false, false, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, false, false, false, true),
            WinKeyDecision::ToggleLaunchpad
        );
    }

    #[test]
    fn win_plus_key_replays_win_then_key_and_passes_release() {
        let mut sm = WinKeyStateMachine::new();
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, true, false, false, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(
            sm.on_key_event(b'E' as u16, 0x12, false, true, false, false, true),
            WinKeyDecision::ReplayWinThenKey {
                win: HeldKey {
                    vk: VK_LWIN_U16,
                    scan: 0x5B,
                    extended: true,
                },
                key: HeldKey {
                    vk: b'E' as u16,
                    scan: 0x12,
                    extended: false,
                },
            }
        );
        // Injected events themselves always pass through untouched.
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, true, true, false, true),
            WinKeyDecision::PassThrough
        );
        assert_eq!(
            sm.on_key_event(b'E' as u16, 0x12, false, true, true, false, true),
            WinKeyDecision::PassThrough
        );
        // Physical releases pass through without toggling launchpad.
        assert_eq!(
            sm.on_key_event(b'E' as u16, 0x12, false, false, false, false, true),
            WinKeyDecision::PassThrough
        );
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, false, false, false, true),
            WinKeyDecision::PassThrough
        );
    }

    #[test]
    fn win_plus_l_locks_workstation_cleanly() {
        let mut sm = WinKeyStateMachine::new();
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, true, false, false, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(
            sm.on_key_event(VK_L_U16, 0x26, false, true, false, false, true),
            WinKeyDecision::TriggerLockWorkstation
        );
        assert_eq!(sm.state_label(), "Idle");
        // Releases pass through so neither 'L' nor Win gets stuck across Secure Desktop.
        assert_eq!(
            sm.on_key_event(VK_L_U16, 0x26, false, false, false, false, true),
            WinKeyDecision::PassThrough
        );
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, false, false, false, true),
            WinKeyDecision::PassThrough
        );
        // Back to idle: subsequent solo Win tap toggles launchpad again.
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, true, false, false, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, false, false, false, true),
            WinKeyDecision::ToggleLaunchpad
        );
    }

    #[test]
    fn key_l_immediately_after_win_l_passes_through() {
        let mut sm = WinKeyStateMachine::new();
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, true, false, false, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(
            sm.on_key_event(VK_L_U16, 0x26, false, true, false, false, true),
            WinKeyDecision::TriggerLockWorkstation
        );
        // Immediately pressing and releasing 'L' after unlocking must pass through untouched.
        assert_eq!(
            sm.on_key_event(VK_L_U16, 0x26, false, true, false, false, true),
            WinKeyDecision::PassThrough
        );
        assert_eq!(
            sm.on_key_event(VK_L_U16, 0x26, false, false, false, false, true),
            WinKeyDecision::PassThrough
        );
    }

    #[test]
    fn modifier_plus_win_passes_through() {
        let mut sm = WinKeyStateMachine::new();
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, true, false, true, true),
            WinKeyDecision::PassThrough
        );
        assert_eq!(
            sm.on_key_event(0x25, 0x4B, true, true, false, false, true),
            WinKeyDecision::PassThrough
        );
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, false, false, false, true),
            WinKeyDecision::PassThrough
        );
    }

    #[test]
    fn disabled_hook_passes_through() {
        let mut sm = WinKeyStateMachine::new();
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, true, false, false, false),
            WinKeyDecision::PassThrough
        );
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, false, false, false, false),
            WinKeyDecision::PassThrough
        );
    }

    #[test]
    fn volume_keys_intercept_with_enabled_true_and_false() {
        let mut sm = WinKeyStateMachine::new();
        for enabled in [true, false] {
            for (vk, expected) in [
                (VK_VOLUME_UP_U16, VolumeKeyAction::Up),
                (VK_VOLUME_DOWN_U16, VolumeKeyAction::Down),
                (VK_VOLUME_MUTE_U16, VolumeKeyAction::Mute),
            ] {
                // Physical keydown -> VolumeKey
                assert_eq!(
                    sm.on_key_event_ext(vk, 0, false, true, false, false, false, enabled, false),
                    WinKeyDecision::VolumeKey(expected)
                );
                // Auto-repeat keydown -> VolumeKey again
                assert_eq!(
                    sm.on_key_event_ext(vk, 0, false, true, false, false, false, enabled, false),
                    WinKeyDecision::VolumeKey(expected)
                );
                // Physical keyup -> Swallow
                assert_eq!(
                    sm.on_key_event_ext(vk, 0, false, false, false, false, false, enabled, false),
                    WinKeyDecision::Swallow
                );
                // Injected events pass through
                assert_eq!(
                    sm.on_key_event_ext(vk, 0, false, true, true, false, false, enabled, false),
                    WinKeyDecision::PassThrough
                );
            }
        }
    }

    #[test]
    fn win_plus_space_switches_input_language_and_ends_on_release() {
        let mut sm = WinKeyStateMachine::new();
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, true, false, false, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(sm.state_label(), "Swallowed");
        assert_eq!(sm.passed_through_win_vk(), None);

        assert_eq!(
            sm.on_key_event(VK_SPACE_U16, 0x39, false, true, false, false, true),
            WinKeyDecision::SwitchInputLanguage { backward: false }
        );
        assert_eq!(sm.state_label(), "ConsumedLangChord");
        assert_eq!(sm.passed_through_win_vk(), None);

        assert_eq!(
            sm.on_key_event(VK_SPACE_U16, 0x39, false, false, false, false, true),
            WinKeyDecision::Swallow
        );
        // Win release returns to Idle and emits EndInputLanguageSwitch (still LRESULT(1)).
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, false, false, false, true),
            WinKeyDecision::EndInputLanguageSwitch
        );
        assert_eq!(sm.state_label(), "Idle");
    }

    #[test]
    fn win_plus_shift_space_switches_backward() {
        let mut sm = WinKeyStateMachine::new();
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, true, false, false, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(
            sm.on_key_event(VK_SPACE_U16, 0x39, false, true, false, true, true),
            WinKeyDecision::SwitchInputLanguage { backward: true }
        );
        assert_eq!(sm.state_label(), "ConsumedLangChord");
        assert_eq!(
            sm.on_key_event(VK_SPACE_U16, 0x39, false, false, false, true, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, false, false, true, true),
            WinKeyDecision::EndInputLanguageSwitch
        );
        assert_eq!(sm.state_label(), "Idle");
    }

    #[test]
    fn repeated_win_space_space_cycles_multiple_times() {
        let mut sm = WinKeyStateMachine::new();
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, true, false, false, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(
            sm.on_key_event(VK_SPACE_U16, 0x39, false, true, false, false, true),
            WinKeyDecision::SwitchInputLanguage { backward: false }
        );
        assert_eq!(
            sm.on_key_event(VK_SPACE_U16, 0x39, false, false, false, false, true),
            WinKeyDecision::Swallow
        );
        // Win auto-repeat stays swallowed
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, true, false, false, true),
            WinKeyDecision::Swallow
        );
        // Second Space while holding Win cycles again
        assert_eq!(
            sm.on_key_event(VK_SPACE_U16, 0x39, false, true, false, false, true),
            WinKeyDecision::SwitchInputLanguage { backward: false }
        );
        assert_eq!(
            sm.on_key_event(VK_SPACE_U16, 0x39, false, false, false, false, true),
            WinKeyDecision::Swallow
        );
        // Other unrelated keys pass through while in ConsumedLangChord
        assert_eq!(
            sm.on_key_event(VK_LSHIFT.0, 0x2A, false, true, false, false, true),
            WinKeyDecision::PassThrough
        );
        assert_eq!(
            sm.on_key_event(VK_SPACE_U16, 0x39, false, true, false, true, true),
            WinKeyDecision::SwitchInputLanguage { backward: true }
        );
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, false, false, false, true),
            WinKeyDecision::EndInputLanguageSwitch
        );
        assert_eq!(sm.state_label(), "Idle");
    }

    #[test]
    fn print_screen_intercepts_even_when_win_hook_disabled_and_swallows_release() {
        let mut sm = WinKeyStateMachine::new();
        assert_eq!(
            sm.on_key_event_ext(VK_SNAPSHOT_U16, 0x37, true, true, false, false, false, false, true),
            WinKeyDecision::PrepareScreenshot {
                key: HeldKey {
                    vk: VK_SNAPSHOT_U16,
                    scan: 0x37,
                    extended: true,
                },
                with_win_shift: false,
            }
        );
        // Auto-repeat stays swallowed
        assert_eq!(
            sm.on_key_event_ext(VK_SNAPSHOT_U16, 0x37, true, true, false, false, false, false, true),
            WinKeyDecision::Swallow
        );
        // Injected PrintScreen passes through untouched
        assert_eq!(
            sm.on_key_event_ext(VK_SNAPSHOT_U16, 0x37, true, true, true, false, false, false, true),
            WinKeyDecision::PassThrough
        );
        assert_eq!(
            sm.on_key_event_ext(VK_SNAPSHOT_U16, 0x37, true, false, true, false, false, false, true),
            WinKeyDecision::PassThrough
        );
        // Physical release is swallowed once and clears swallow_release_vk
        assert_eq!(
            sm.on_key_event_ext(VK_SNAPSHOT_U16, 0x37, true, false, false, false, false, false, true),
            WinKeyDecision::Swallow
        );
        // Fullscreen paused stops screenshot interception
        assert_eq!(
            sm.on_key_event_ext(VK_SNAPSHOT_U16, 0x37, true, true, false, false, false, false, false),
            WinKeyDecision::PassThrough
        );
    }

    #[test]
    fn win_shift_s_intercepts_from_passed_through_and_swallowed_and_disabled() {
        // Path 1: Win -> Shift -> S (Shift replays Win+Shift -> PassedThrough -> S triggers screenshot)
        let mut sm = WinKeyStateMachine::new();
        assert_eq!(
            sm.on_key_event_ext(VK_LWIN_U16, 0x5B, true, true, false, false, false, true, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(
            sm.on_key_event_ext(VK_LSHIFT.0, 0x2A, false, true, false, false, false, true, true),
            WinKeyDecision::ReplayWinThenKey {
                win: HeldKey {
                    vk: VK_LWIN_U16,
                    scan: 0x5B,
                    extended: true,
                },
                key: HeldKey {
                    vk: VK_LSHIFT.0,
                    scan: 0x2A,
                    extended: false,
                },
            }
        );
        assert_eq!(sm.state_label(), "PassedThrough");
        assert_eq!(
            sm.on_key_event_ext(VK_S_U16, 0x1F, false, true, false, true, true, true, true),
            WinKeyDecision::PrepareScreenshot {
                key: HeldKey {
                    vk: VK_S_U16,
                    scan: 0x1F,
                    extended: false,
                },
                with_win_shift: true,
            }
        );
        assert_eq!(
            sm.on_key_event_ext(VK_S_U16, 0x1F, false, false, false, true, true, true, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(
            sm.on_key_event_ext(VK_LWIN_U16, 0x5B, true, false, false, false, false, true, true),
            WinKeyDecision::PassThrough
        );
        assert_eq!(sm.state_label(), "Idle");

        // Path 2: Direct Win+S while shift_held=true in Swallowed -> ConsumedChord
        assert_eq!(
            sm.on_key_event_ext(VK_LWIN_U16, 0x5B, true, true, false, false, false, true, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(
            sm.on_key_event_ext(VK_S_U16, 0x1F, false, true, false, true, true, true, true),
            WinKeyDecision::PrepareScreenshot {
                key: HeldKey {
                    vk: VK_S_U16,
                    scan: 0x1F,
                    extended: false,
                },
                with_win_shift: true,
            }
        );
        assert_eq!(sm.state_label(), "ConsumedChord");
        assert_eq!(
            sm.on_key_event_ext(VK_S_U16, 0x1F, false, false, false, true, true, true, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(
            sm.on_key_event_ext(VK_LWIN_U16, 0x5B, true, false, false, false, false, true, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(sm.state_label(), "Idle");

        // Path 3: Hook disabled (enabled=false, screenshot_enabled=true)
        assert_eq!(
            sm.on_key_event_ext(VK_LWIN_U16, 0x5B, true, true, false, false, false, false, true),
            WinKeyDecision::PassThrough
        );
        assert_eq!(
            sm.on_key_event_ext(VK_S_U16, 0x1F, false, true, false, true, true, false, true),
            WinKeyDecision::PrepareScreenshot {
                key: HeldKey {
                    vk: VK_S_U16,
                    scan: 0x1F,
                    extended: false,
                },
                with_win_shift: true,
            }
        );
        assert_eq!(
            sm.on_key_event_ext(VK_S_U16, 0x1F, false, false, false, true, true, false, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(
            sm.on_key_event_ext(VK_LWIN_U16, 0x5B, true, false, false, false, false, false, true),
            WinKeyDecision::PassThrough
        );
        assert_eq!(sm.state_label(), "Idle");
    }

    #[test]
    fn passed_through_win_vk_only_reports_passed_through_state() {
        let mut sm = WinKeyStateMachine::new();
        assert_eq!(sm.passed_through_win_vk(), None);

        // Swallowed -> None
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, true, false, false, true),
            WinKeyDecision::Swallow
        );
        assert_eq!(sm.passed_through_win_vk(), None);

        // ConsumedLangChord -> None
        assert_eq!(
            sm.on_key_event(VK_SPACE_U16, 0x39, false, true, false, false, true),
            WinKeyDecision::SwitchInputLanguage { backward: false }
        );
        assert_eq!(sm.passed_through_win_vk(), None);

        // Back to Idle
        let _ = sm.on_key_event(VK_LWIN_U16, 0x5B, true, false, false, false, true);
        assert_eq!(sm.passed_through_win_vk(), None);

        // PassedThrough -> Some(VK_LWIN)
        assert_eq!(
            sm.on_key_event(VK_LWIN_U16, 0x5B, true, true, false, true, true),
            WinKeyDecision::PassThrough
        );
        assert_eq!(sm.passed_through_win_vk(), Some(VK_LWIN_U16));

        // Released -> None
        let _ = sm.on_key_event(VK_LWIN_U16, 0x5B, true, false, false, false, true);
        assert_eq!(sm.passed_through_win_vk(), None);
    }
}
