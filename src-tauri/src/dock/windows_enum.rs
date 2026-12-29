use crate::system::file_shelf::{bgra_to_rgba_fix_opaque, hbitmap_to_rgba, normalize_windows_path};
use crate::system::media_smtc::encode_base64;
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::imageops::{resize as resize_image, FilterType};
use image::{ExtendedColorType, ImageEncoder, RgbImage};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::mem::size_of;
use std::path::Path;
use std::time::{Duration, Instant};
use windows::core::{w, Interface, HSTRING, PWSTR};
use windows::Win32::Foundation::{
    BOOL, COLORREF, CloseHandle, ERROR_ACCESS_DENIED, ERROR_INSUFFICIENT_BUFFER,
    ERROR_NO_MORE_ITEMS, ERROR_SUCCESS, E_ACCESSDENIED, HANDLE, HWND, LPARAM, RECT, SIZE,
    WAIT_OBJECT_0, WAIT_TIMEOUT, WPARAM,
};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, CreateSolidBrush, DeleteDC, DeleteObject, FillRect,
    SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HBRUSH, HDC,
    HGDIOBJ,
};
use windows::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, GetFileAttributesW, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE, FILE_SHARE_READ,
    FILE_SHARE_WRITE, INVALID_FILE_ATTRIBUTES, OPEN_EXISTING, WIN32_FIND_DATAW,
};
use windows::Win32::Storage::Packaging::Appx::GetApplicationUserModelId;
use windows::Win32::System::Com::{
    CLSIDFromString, CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IPersistFile,
    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, STGM_READ,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Environment::ExpandEnvironmentStringsW;
use windows::Win32::System::IO::DeviceIoControl;
use windows::Win32::System::Ioctl::FSCTL_GET_REPARSE_POINT;
use windows::Win32::System::Registry::{
    RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
    REG_EXPAND_SZ, REG_SZ, REG_VALUE_TYPE,
};
use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentProcessId, GetCurrentThreadId, OpenProcess, OpenProcessToken,
    QueryFullProcessImageNameW, TerminateProcess, WaitForSingleObject, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
};
use windows::Win32::UI::Controls::{IImageList, ILD_TRANSPARENT};
use windows::Win32::UI::Shell::PropertiesSystem::PROPERTYKEY;
use windows::Win32::UI::Shell::{
    BHID_EnumItems, ExtractIconExW, FOLDERID_AppsFolder, IEnumShellItems, IShellItem, IShellItem2,
    IShellItemImageFactory, IShellLinkW, SHCreateItemFromParsingName, SHGetFileInfoW,
    SHGetImageList, SHGetKnownFolderItem, SHGetKnownFolderPath, ShellExecuteW, ShellLink,
    KF_FLAG_DEFAULT, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON, SHGFI_SYSICONINDEX,
    SHGFI_USEFILEATTRIBUTES, SHIL_EXTRALARGE, SHIL_JUMBO, SIGDN_NORMALDISPLAY,
    SIGDN_PARENTRELATIVEPARSING, SIIGBF_BIGGERSIZEOK, SIIGBF_ICONONLY, SIIGBF_RESIZETOFIT,
    SLGP_RAWPATH, SLGP_SHORTPATH,
};
use windows::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, BringWindowToTop, DestroyIcon, DrawIconEx, EnumChildWindows,
    EnumWindows, GetAncestor, GetClassLongPtrW, GetClassNameW, GetForegroundWindow, GetWindow,
    GetWindowLongW, GetWindowRect, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId,
    IsIconic, IsWindow, IsWindowVisible, PostMessageW, PrivateExtractIconsW, SendMessageTimeoutW,
    SetForegroundWindow, ShowWindow, ShowWindowAsync, SwitchToThisWindow, ASFW_ANY, DI_NORMAL,
    GA_ROOT, GA_ROOTOWNER, GCLP_HICON, GCLP_HICONSM, GWL_EXSTYLE, GWL_STYLE, GW_OWNER, HICON,
    ICON_BIG, ICON_SMALL, ICON_SMALL2, SC_CLOSE, SC_MINIMIZE, SC_RESTORE, SMTO_ABORTIFHUNG,
    SW_MINIMIZE, SW_RESTORE, SW_SHOWNORMAL, WM_CLOSE, WM_GETICON, WM_SYSCOMMAND, WS_EX_APPWINDOW,
    WS_EX_TOOLWINDOW, WS_MINIMIZEBOX,
};

const PW_RENDERFULLCONTENT: u32 = 2;

#[link(name = "user32")]
extern "system" {
    fn PrintWindow(hwnd: HWND, hdcblt: HDC, nflags: u32) -> BOOL;
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppWindowPreviewDto {
    pub hwnd: isize,
    pub title: String,
    pub minimized: bool,
    pub active: bool,
    pub thumbnail_data_url: Option<String>,
}

#[derive(Debug, Clone)]
pub struct RunningWindow {
    pub hwnd: isize,
    pub pid: u32,
    pub exe_path: String,
    pub title: String,
    pub active: bool,
    pub minimized: bool,
    pub aumid: Option<String>,
    pub elevated: bool,
}

#[derive(Debug, Clone)]
pub struct ProcessInfo {
    pub exe_path: String,
    pub aumid: Option<String>,
    pub elevated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledAppEntry {
    pub name: String,
    pub target_path: String,
    pub icon_data_url: Option<String>,
}

#[derive(Debug, Clone)]
pub struct RunningProcessSnapshot {
    pub pid: u32,
    pub exe_path: String,
    pub elevated: bool,
}

#[derive(Debug, Clone)]
pub struct NotifyIconRegistryEntry {
    pub exe_path: String,
    pub tooltip: String,
}

#[derive(Debug, Clone)]
pub struct HiddenWindowEntry {
    pub hwnd: isize,
    pub pid: u32,
    pub exe_path: String,
    pub title: String,
    pub elevated: bool,
}

pub fn normalize_app_key(path: &str) -> String {
    normalize_windows_path(path).to_ascii_lowercase()
}

pub fn exe_file_name_lower(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

pub fn friendly_app_name(exe_path: &str, window_title: &str) -> String {
    let file_name = exe_file_name_lower(exe_path);

    match file_name.as_str() {
        "explorer.exe" => return "Explorador".to_string(),
        "msedge.exe" => return "Edge".to_string(),
        "chrome.exe" => return "Chrome".to_string(),
        "firefox.exe" => return "Firefox".to_string(),
        "brave.exe" => return "Brave".to_string(),
        "code.exe" => return "VS Code".to_string(),
        "windowsterminal.exe" | "wt.exe" => return "Terminal".to_string(),
        "notepad.exe" => return "Bloc de notas".to_string(),
        "spotify.exe" => return "Spotify".to_string(),
        "discord.exe" => return "Discord".to_string(),
        "bitchord.exe" => return "BitChord".to_string(),
        "steam.exe" => return "Steam".to_string(),
        "slack.exe" => return "Slack".to_string(),
        "vlc.exe" => return "VLC".to_string(),
        "calculatorapp.exe" => return "Calculadora".to_string(),
        "systemsettings.exe" => return "Configuración".to_string(),
        "powershell.exe" | "pwsh.exe" => return "PowerShell".to_string(),
        "obsidian.exe" => return "Obsidian".to_string(),
        "taskmgr.exe" => return "Administrador de tareas".to_string(),
        _ => {}
    }

    let stem = Path::new(exe_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .trim();
    if !stem.is_empty() {
        let mut chars = stem.chars();
        if let Some(first) = chars.next() {
            return format!("{}{}", first.to_uppercase(), chars.as_str());
        }
        return stem.to_string();
    }

    let wt = window_title.trim();
    if wt.is_empty() {
        "Aplicación".to_string()
    } else {
        wt.to_string()
    }
}

pub fn is_auto_elevate_utility(exe_path: &str) -> bool {
    matches!(
        exe_file_name_lower(exe_path).as_str(),
        "taskmgr.exe" | "resmon.exe" | "perfmon.exe"
    )
}

pub fn is_excluded_shell_host(exe_path: &str) -> bool {
    matches!(
        exe_file_name_lower(exe_path).as_str(),
        "explorer.exe"
            | "shellhost.exe"
            | "startmenuexperiencehost.exe"
            | "searchhost.exe"
            | "textinputhost.exe"
            | "sihost.exe"
            | "runtimebroker.exe"
            | "applicationframehost.exe"
            | "msedgewebview2.exe"
            | "svchost.exe"
            | "ctfmon.exe"
            | "conhost.exe"
            | "dllhost.exe"
            | "taskhostw.exe"
            | "backgroundtaskhost.exe"
            | "lumina-glass.exe"
    )
}

pub fn is_excluded_background_helper(exe_path: &str) -> bool {
    let fname = exe_file_name_lower(exe_path);
    if fname.starts_with("language_server") {
        return true;
    }
    matches!(
        fname.as_str(),
        "cmd.exe"
            | "powershell.exe"
            | "python.exe"
            | "node.exe"
            | "uv.exe"
            | "crashpad_handler.exe"
    )
}

fn is_excluded_system_dir_path(exe_path: &str) -> bool {
    if exe_file_name_lower(exe_path) == "taskmgr.exe" {
        return false;
    }
    let lower = normalize_windows_path(exe_path).to_ascii_lowercase();
    lower.contains(r"\windows\system32\")
        || lower.contains(r"\windows\syswow64\")
        || lower.contains(r"\windows\systemapps\")
        || lower.contains(r"\windows\immersivecontrolpanel\")
}

fn is_hidden_helper_window_class(class_name: &str) -> bool {
    matches!(
        class_name,
        "MSCTFIME UI" | "IME" | "Default IME" | "OleMainThreadWndClass"
    ) || class_name.starts_with("GDI+ Window")
}

unsafe fn is_process_handle_elevated_or_higher_il(handle: HANDLE) -> bool {
    let mut token = HANDLE::default();
    match OpenProcessToken(handle, TOKEN_QUERY, &mut token) {
        Ok(()) => {
            let mut elev = TOKEN_ELEVATION::default();
            let mut ret_len = 0u32;
            let ok = GetTokenInformation(
                token,
                TokenElevation,
                Some(&mut elev as *mut TOKEN_ELEVATION as *mut _),
                size_of::<TOKEN_ELEVATION>() as u32,
                &mut ret_len,
            )
            .is_ok();
            let _ = CloseHandle(token);
            ok && elev.TokenIsElevated != 0
        }
        Err(err) => {
            err.code() == E_ACCESSDENIED || (err.code().0 as u32) == ERROR_ACCESS_DENIED.0
        }
    }
}

pub fn is_process_elevated_or_higher_il(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    unsafe {
        match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
            Ok(handle) => {
                let res = is_process_handle_elevated_or_higher_il(handle);
                let _ = CloseHandle(handle);
                res
            }
            Err(err) => {
                err.code() == E_ACCESSDENIED || (err.code().0 as u32) == ERROR_ACCESS_DENIED.0
            }
        }
    }
}

unsafe fn query_aumid_from_handle(handle: HANDLE) -> Option<String> {
    let mut len = 0u32;
    let err = GetApplicationUserModelId(handle, &mut len, PWSTR::null());
    if err != ERROR_INSUFFICIENT_BUFFER || len == 0 {
        return None;
    }
    let mut buf = vec![0u16; len as usize];
    let err2 = GetApplicationUserModelId(handle, &mut len, PWSTR(buf.as_mut_ptr()));
    if err2 != ERROR_SUCCESS || len == 0 {
        return None;
    }
    let actual_len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let s = String::from_utf16_lossy(&buf[..actual_len])
        .trim()
        .to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

pub fn query_process_info(pid: u32) -> Option<ProcessInfo> {
    if pid == 0 {
        return None;
    }
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 1024];
        let mut size = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut size,
        )
        .is_ok();
        let aumid = query_aumid_from_handle(handle);
        let elevated = is_process_handle_elevated_or_higher_il(handle);
        let _ = CloseHandle(handle);
        if ok && size > 0 {
            Some(ProcessInfo {
                exe_path: normalize_windows_path(&String::from_utf16_lossy(&buf[..size as usize])),
                aumid,
                elevated,
            })
        } else {
            None
        }
    }
}

pub fn query_process_exe_path(pid: u32) -> Option<String> {
    query_process_info(pid).map(|i| i.exe_path)
}

pub fn pids_from_hwnds(hwnds: &[isize]) -> Vec<u32> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    unsafe {
        for &raw in hwnds {
            let hwnd = HWND(raw as _);
            if !hwnd.0.is_null() && IsWindow(hwnd).as_bool() {
                let mut pid = 0u32;
                GetWindowThreadProcessId(hwnd, Some(&mut pid));
                if pid != 0 && seen.insert(pid) {
                    out.push(pid);
                }
            }
        }
    }
    out
}

fn expand_env_strings(input: &str) -> String {
    if !input.contains('%') {
        return input.to_string();
    }
    let h = HSTRING::from(input);
    unsafe {
        let needed = ExpandEnvironmentStringsW(&h, None);
        if needed == 0 {
            return input.to_string();
        }
        let mut buf = vec![0u16; needed as usize + 1];
        let written = ExpandEnvironmentStringsW(&h, Some(&mut buf));
        if written == 0 {
            return input.to_string();
        }
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..end])
    }
}

pub(crate) fn expand_known_folder_and_env(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"');
    let env_expanded = expand_env_strings(trimmed);
    let normalized = normalize_windows_path(&env_expanded);

    if let Some(rest) = normalized.strip_prefix('{') {
        if let Some(close_idx) = rest.find('}') {
            let guid_str = format!("{{{}}}", &rest[..close_idx]);
            let suffix = rest[close_idx + 1..].trim_start_matches('\\');
            unsafe {
                if let Ok(guid) = CLSIDFromString(&HSTRING::from(guid_str.as_str())) {
                    if let Ok(pwstr) = SHGetKnownFolderPath(&guid, KF_FLAG_DEFAULT, None) {
                        let base = pwstr.to_string().ok();
                        CoTaskMemFree(Some(pwstr.0 as _));
                        if let Some(base_dir) = base {
                            let clean_base =
                                normalize_windows_path(&base_dir).trim_end_matches('\\').to_string();
                            if suffix.is_empty() {
                                return clean_base;
                            }
                            return format!(r"{clean_base}\{suffix}");
                        }
                    }
                }
            }
        }
    }

    normalized
}

struct ChildPidSearch {
    host_pid: u32,
    found_pid: Option<u32>,
}

unsafe extern "system" fn find_uwp_child_pid_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let state = &mut *(lparam.0 as *mut ChildPidSearch);
    let mut child_pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut child_pid));
    if child_pid != 0 && child_pid != state.host_pid {
        state.found_pid = Some(child_pid);
        return BOOL(0);
    }
    BOOL(1)
}

fn resolve_uwp_child_info(host_hwnd: HWND, host_pid: u32) -> Option<(u32, ProcessInfo)> {
    let mut search = ChildPidSearch {
        host_pid,
        found_pid: None,
    };
    unsafe {
        let ptr = &mut search as *mut ChildPidSearch as isize;
        let _ = EnumChildWindows(host_hwnd, Some(find_uwp_child_pid_proc), LPARAM(ptr));
    }
    let child_pid = search.found_pid?;
    let info = query_process_info(child_pid)?;
    Some((child_pid, info))
}

fn is_shell_excluded_class(class_name: &str) -> bool {
    matches!(
        class_name,
        "Progman"
            | "WorkerW"
            | "Shell_TrayWnd"
            | "Shell_SecondaryTrayWnd"
            | "NotifyIconOverflowWindow"
            | "Windows.UI.Core.CoreWindow"
    )
}

pub fn hwnd_matches_foreground(candidate: HWND, fg: HWND) -> bool {
    if candidate.0.is_null() || fg.0.is_null() {
        return false;
    }
    unsafe {
        candidate == fg
            || GetAncestor(fg, GA_ROOTOWNER) == candidate
            || GetAncestor(fg, GA_ROOT) == candidate
    }
}

struct EnumWindowsCtx {
    my_pid: u32,
    fg_hwnd: HWND,
    items: Vec<RunningWindow>,
}

unsafe extern "system" fn enum_visible_windows_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam.0 as *mut EnumWindowsCtx);

    if !IsWindowVisible(hwnd).as_bool() {
        return BOOL(1);
    }

    let title_len = GetWindowTextLengthW(hwnd);
    if title_len <= 0 {
        return BOOL(1);
    }

    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == 0 || pid == ctx.my_pid {
        return BOOL(1);
    }

    let mut cls_buf = [0u16; 128];
    let cls_len = GetClassNameW(hwnd, &mut cls_buf);
    if cls_len > 0 {
        let cls_name = String::from_utf16_lossy(&cls_buf[..cls_len as usize]);
        if is_shell_excluded_class(&cls_name) {
            return BOOL(1);
        }
    }

    let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
    let is_app_window = (ex_style & WS_EX_APPWINDOW.0) != 0;
    if (ex_style & WS_EX_TOOLWINDOW.0) != 0 && !is_app_window {
        return BOOL(1);
    }

    if !is_app_window {
        if let Ok(owner) = GetWindow(hwnd, GW_OWNER) {
            if !owner.0.is_null() {
                return BOOL(1);
            }
        }
    }

    let mut cloaked: u32 = 0;
    if DwmGetWindowAttribute(
        hwnd,
        DWMWA_CLOAKED,
        &mut cloaked as *mut u32 as *mut _,
        size_of::<u32>() as u32,
    )
    .is_ok()
        && cloaked != 0
    {
        return BOOL(1);
    }

    let mut title_buf = vec![0u16; (title_len as usize) + 2];
    let actual_len = GetWindowTextW(hwnd, &mut title_buf);
    let title = if actual_len > 0 {
        String::from_utf16_lossy(&title_buf[..actual_len as usize])
    } else {
        return BOOL(1);
    };

    let Some(mut info) = query_process_info(pid) else {
        return BOOL(1);
    };
    let mut effective_pid = pid;
    if info
        .exe_path
        .to_ascii_lowercase()
        .ends_with("applicationframehost.exe")
    {
        if let Some((real_pid, real_info)) = resolve_uwp_child_info(hwnd, pid) {
            effective_pid = real_pid;
            info = real_info;
        } else {
            return BOOL(1);
        }
    }

    if info.exe_path.is_empty() {
        return BOOL(1);
    }

    ctx.items.push(RunningWindow {
        hwnd: hwnd.0 as isize,
        pid: effective_pid,
        exe_path: info.exe_path,
        title,
        active: hwnd_matches_foreground(hwnd, ctx.fg_hwnd),
        minimized: IsIconic(hwnd).as_bool(),
        aumid: info.aumid,
        elevated: info.elevated,
    });

    BOOL(1)
}

pub fn enumerate_visible_windows(last_external_fg: Option<HWND>) -> Vec<RunningWindow> {
    unsafe {
        let my_pid = GetCurrentProcessId();
        let raw_fg = GetForegroundWindow();
        let mut fg_pid = 0u32;
        if !raw_fg.0.is_null() {
            GetWindowThreadProcessId(raw_fg, Some(&mut fg_pid));
        }
        let fg_hwnd = if fg_pid == my_pid {
            last_external_fg.unwrap_or_default()
        } else {
            raw_fg
        };
        let mut ctx = EnumWindowsCtx {
            my_pid,
            fg_hwnd,
            items: Vec::new(),
        };
        let ptr = &mut ctx as *mut EnumWindowsCtx as isize;
        let _ = EnumWindows(Some(enum_visible_windows_proc), LPARAM(ptr));
        ctx.items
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

fn read_reg_string(hkey: HKEY, value_name: &str) -> Option<String> {
    unsafe {
        let h_name = HSTRING::from(value_name);
        let mut val_type = REG_VALUE_TYPE::default();
        let mut byte_len = 0u32;
        let err = RegQueryValueExW(
            hkey,
            &h_name,
            None,
            Some(&mut val_type),
            None,
            Some(&mut byte_len),
        );
        if err != ERROR_SUCCESS || byte_len < 2 {
            return None;
        }
        if val_type != REG_SZ && val_type != REG_EXPAND_SZ {
            return None;
        }
        let mut raw = vec![0u8; byte_len as usize];
        let err2 = RegQueryValueExW(
            hkey,
            &h_name,
            None,
            Some(&mut val_type),
            Some(raw.as_mut_ptr()),
            Some(&mut byte_len),
        );
        if err2 != ERROR_SUCCESS {
            return None;
        }
        let u16_len = (byte_len as usize) / 2;
        let mut wide = Vec::with_capacity(u16_len);
        for chunk in raw[..u16_len * 2].chunks_exact(2) {
            wide.push(u16::from_le_bytes([chunk[0], chunk[1]]));
        }
        let end = wide.iter().position(|&c| c == 0).unwrap_or(wide.len());
        let text = String::from_utf16_lossy(&wide[..end]).trim().to_string();
        if text.is_empty() {
            None
        } else {
            Some(text)
        }
    }
}

pub fn snapshot_current_session_processes() -> Vec<RunningProcessSnapshot> {
    let mut out = Vec::new();
    unsafe {
        let mut my_session = 0u32;
        if ProcessIdToSessionId(GetCurrentProcessId(), &mut my_session).is_err() {
            return out;
        }
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return out;
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                let pid = entry.th32ProcessID;
                if pid != 0 && pid != 4 {
                    let mut proc_session = 0u32;
                    if ProcessIdToSessionId(pid, &mut proc_session).is_ok()
                        && proc_session == my_session
                    {
                        if let Some(info) = query_process_info(pid) {
                            if !info.exe_path.is_empty() {
                                out.push(RunningProcessSnapshot {
                                    pid,
                                    exe_path: info.exe_path,
                                    elevated: info.elevated,
                                });
                            }
                        }
                    }
                }
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
    }
    out
}

pub fn enumerate_notify_icon_settings() -> Vec<NotifyIconRegistryEntry> {
    let mut out = Vec::new();
    unsafe {
        let mut root = HKEY::default();
        if RegOpenKeyExW(
            HKEY_CURRENT_USER,
            w!(r"Control Panel\NotifyIconSettings"),
            0,
            KEY_READ,
            &mut root,
        ) != ERROR_SUCCESS
        {
            return out;
        }
        let _root_guard = RegKeyGuard(root);

        let mut index = 0u32;
        loop {
            let mut name_buf = [0u16; 256];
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
            let subkey_name = String::from_utf16_lossy(&name_buf[..name_len as usize]);
            let mut sub = HKEY::default();
            if RegOpenKeyExW(
                root,
                &HSTRING::from(subkey_name.as_str()),
                0,
                KEY_READ,
                &mut sub,
            ) != ERROR_SUCCESS
            {
                continue;
            }
            let _sub_guard = RegKeyGuard(sub);

            let Some(raw_exe) = read_reg_string(sub, "ExecutablePath") else {
                continue;
            };
            let exe_path = expand_known_folder_and_env(&raw_exe);
            if exe_path.is_empty() {
                continue;
            }
            let tooltip = read_reg_string(sub, "InitialTooltip").unwrap_or_default();
            out.push(NotifyIconRegistryEntry { exe_path, tooltip });
        }
    }
    out
}

struct EnumHiddenCtx {
    my_pid: u32,
    my_session: u32,
    pid_cache: HashMap<u32, Option<ProcessInfo>>,
    items: Vec<HiddenWindowEntry>,
}

unsafe extern "system" fn enum_hidden_windows_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam.0 as *mut EnumHiddenCtx);

    if IsWindowVisible(hwnd).as_bool() {
        return BOOL(1);
    }

    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == 0 || pid == ctx.my_pid {
        return BOOL(1);
    }

    let mut proc_session = 0u32;
    if ProcessIdToSessionId(pid, &mut proc_session).is_err() || proc_session != ctx.my_session {
        return BOOL(1);
    }

    let mut cls_buf = [0u16; 128];
    let cls_len = GetClassNameW(hwnd, &mut cls_buf);
    if cls_len > 0 {
        let cls_name = String::from_utf16_lossy(&cls_buf[..cls_len as usize]);
        if is_hidden_helper_window_class(&cls_name) || is_shell_excluded_class(&cls_name) {
            return BOOL(1);
        }
    }

    let info_opt = ctx
        .pid_cache
        .entry(pid)
        .or_insert_with(|| query_process_info(pid))
        .clone();
    let Some(info) = info_opt else {
        return BOOL(1);
    };
    if info.exe_path.is_empty()
        || is_excluded_shell_host(&info.exe_path)
        || is_excluded_background_helper(&info.exe_path)
        || is_excluded_system_dir_path(&info.exe_path)
    {
        return BOOL(1);
    }

    let title_len = GetWindowTextLengthW(hwnd);
    let title = if title_len > 0 {
        let mut title_buf = vec![0u16; (title_len as usize) + 2];
        let actual_len = GetWindowTextW(hwnd, &mut title_buf);
        if actual_len > 0 {
            String::from_utf16_lossy(&title_buf[..actual_len as usize])
                .trim()
                .to_string()
        } else {
            String::new()
        }
    } else {
        String::new()
    };

    ctx.items.push(HiddenWindowEntry {
        hwnd: hwnd.0 as isize,
        pid,
        exe_path: info.exe_path,
        title,
        elevated: info.elevated,
    });

    BOOL(1)
}

pub fn enumerate_hidden_app_windows(my_pid: u32) -> Vec<HiddenWindowEntry> {
    unsafe {
        let mut my_session = 0u32;
        if ProcessIdToSessionId(my_pid, &mut my_session).is_err() {
            return Vec::new();
        }
        let mut ctx = EnumHiddenCtx {
            my_pid,
            my_session,
            pid_cache: HashMap::new(),
            items: Vec::new(),
        };
        let ptr = &mut ctx as *mut EnumHiddenCtx as isize;
        let _ = EnumWindows(Some(enum_hidden_windows_proc), LPARAM(ptr));
        ctx.items
    }
}

fn rgba_has_visible_pixel(rgba: &[u8]) -> bool {
    rgba.chunks_exact(4).any(|px| px[3] != 0)
}

fn encode_rgba_png_data_url(w: u32, h: u32, rgba: &[u8]) -> Option<String> {
    if w == 0 || h == 0 || !rgba_has_visible_pixel(rgba) {
        return None;
    }
    let mut png_buf = Vec::new();
    PngEncoder::new(&mut png_buf)
        .write_image(rgba, w, h, ExtendedColorType::Rgba8)
        .ok()?;
    Some(format!(
        "data:image/png;base64,{}",
        encode_base64(&png_buf)
    ))
}

unsafe fn render_hbitmap_to_png_data_url(hbm: HBITMAP) -> Option<String> {
    let (w, h, rgba) = hbitmap_to_rgba(hbm)?;
    encode_rgba_png_data_url(w, h, &rgba)
}

unsafe fn draw_icon_on_solid_bg(
    mem_dc: windows::Win32::Graphics::Gdi::HDC,
    bits: *const std::ffi::c_void,
    size: i32,
    byte_len: usize,
    hicon: HICON,
    bg_color: COLORREF,
) -> Option<Vec<u8>> {
    let brush = CreateSolidBrush(bg_color);
    let rect = RECT {
        left: 0,
        top: 0,
        right: size,
        bottom: size,
    };
    let _ = FillRect(mem_dc, &rect, brush);
    let _ = DeleteObject(brush);
    let ok = DrawIconEx(
        mem_dc,
        0,
        0,
        hicon,
        size,
        size,
        0,
        HBRUSH::default(),
        DI_NORMAL,
    )
    .is_ok();
    if !ok {
        return None;
    }
    Some(std::slice::from_raw_parts(bits as *const u8, byte_len).to_vec())
}

unsafe fn render_hicon_to_png_data_url(hicon: HICON) -> Option<String> {
    if hicon.0.is_null() {
        return None;
    }

    let size = 64i32;
    let bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: size,
            biHeight: -size,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };

    let mem_dc = CreateCompatibleDC(None);
    if mem_dc.is_invalid() {
        return None;
    }

    let mut bits: *mut std::ffi::c_void = std::ptr::null_mut();
    let hbm = match CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits, None, 0) {
        Ok(h) if !h.is_invalid() && !bits.is_null() => h,
        _ => {
            let _ = DeleteDC(mem_dc);
            return None;
        }
    };

    let byte_len = (size * size * 4) as usize;
    std::ptr::write_bytes(bits as *mut u8, 0, byte_len);

    let prev_obj = SelectObject(mem_dc, HGDIOBJ(hbm.0));
    let draw_ok = DrawIconEx(
        mem_dc,
        0,
        0,
        hicon,
        size,
        size,
        0,
        HBRUSH::default(),
        DI_NORMAL,
    )
    .is_ok();

    if !draw_ok {
        SelectObject(mem_dc, prev_obj);
        let _ = DeleteDC(mem_dc);
        let _ = DeleteObject(hbm);
        return None;
    }

    let bgra = std::slice::from_raw_parts(bits as *const u8, byte_len).to_vec();
    let has_alpha = bgra.chunks_exact(4).any(|px| px[3] != 0);

    let rgba = if has_alpha {
        bgra_to_rgba_fix_opaque(&bgra)
    } else {
        // Legacy 1/4/8/24-bpp AND-masked icon: render on solid black & white to recover true alpha.
        let black = draw_icon_on_solid_bg(mem_dc, bits, size, byte_len, hicon, COLORREF(0x0000_0000));
        let white = draw_icon_on_solid_bg(mem_dc, bits, size, byte_len, hicon, COLORREF(0x00FF_FFFF));
        match (black, white) {
            (Some(b_buf), Some(w_buf)) => {
                let mut recovered = Vec::with_capacity(byte_len);
                for (bp, wp) in b_buf.chunks_exact(4).zip(w_buf.chunks_exact(4)) {
                    let dr = wp[2] as i32 - bp[2] as i32;
                    let dg = wp[1] as i32 - bp[1] as i32;
                    let db = wp[0] as i32 - bp[0] as i32;
                    let max_diff = dr.max(dg).max(db).clamp(0, 255);
                    let a = (255 - max_diff) as u8;
                    if a == 0 {
                        recovered.extend_from_slice(&[0, 0, 0, 0]);
                    } else if a == 255 {
                        recovered.extend_from_slice(&[bp[2], bp[1], bp[0], 255]);
                    } else {
                        let a_u32 = a as u32;
                        let half = a_u32 / 2;
                        let r = ((bp[2] as u32 * 255 + half) / a_u32).min(255) as u8;
                        let g = ((bp[1] as u32 * 255 + half) / a_u32).min(255) as u8;
                        let b = ((bp[0] as u32 * 255 + half) / a_u32).min(255) as u8;
                        recovered.extend_from_slice(&[r, g, b, a]);
                    }
                }
                recovered
            }
            _ => bgra_to_rgba_fix_opaque(&bgra),
        }
    };

    SelectObject(mem_dc, prev_obj);
    let _ = DeleteDC(mem_dc);
    let _ = DeleteObject(hbm);

    encode_rgba_png_data_url(size as u32, size as u32, &rgba)
}

unsafe fn extract_hicon_from_hwnd(hwnd: HWND) -> Option<HICON> {
    if !IsWindow(hwnd).as_bool() {
        return None;
    }
    for kind in [ICON_BIG, ICON_SMALL2, ICON_SMALL] {
        let mut result = 0usize;
        let sent = SendMessageTimeoutW(
            hwnd,
            WM_GETICON,
            WPARAM(kind as usize),
            LPARAM(0),
            SMTO_ABORTIFHUNG,
            80,
            Some(&mut result),
        );
        if sent.0 != 0 && result != 0 {
            return Some(HICON(result as *mut _));
        }
    }
    for idx in [GCLP_HICON, GCLP_HICONSM] {
        let ptr = GetClassLongPtrW(hwnd, idx);
        if ptr != 0 {
            return Some(HICON(ptr as *mut _));
        }
    }
    None
}

unsafe fn try_shell_item_image_factory(parsing_name: &str) -> Option<String> {
    if parsing_name.is_empty() {
        return None;
    }
    let h_path = HSTRING::from(parsing_name);
    let factory = SHCreateItemFromParsingName::<_, _, IShellItemImageFactory>(&h_path, None).ok()?;
    for flags in [
        SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK,
        SIIGBF_BIGGERSIZEOK,
        SIIGBF_RESIZETOFIT,
    ] {
        if let Ok(hbm) = factory.GetImage(SIZE { cx: 64, cy: 64 }, flags) {
            if let Some(url) = render_hbitmap_to_png_data_url(hbm) {
                return Some(url);
            }
        }
    }
    None
}

unsafe fn try_private_or_extract_icon(file_path: &str, icon_index: i32) -> Option<String> {
    if file_path.is_empty() {
        return None;
    }
    let wide: Vec<u16> = file_path.encode_utf16().collect();
    if wide.len() < 260 {
        let mut fixed = [0u16; 260];
        fixed[..wide.len()].copy_from_slice(&wide);
        let mut hicons = [HICON::default(); 1];
        let mut icon_id = 0u32;
        let count = PrivateExtractIconsW(
            &fixed,
            icon_index,
            64,
            64,
            Some(&mut hicons),
            Some(&mut icon_id),
            0,
        );
        if count > 0 && count != u32::MAX && !hicons[0].0.is_null() {
            let url = render_hicon_to_png_data_url(hicons[0]);
            let _ = DestroyIcon(hicons[0]);
            if url.is_some() {
                return url;
            }
        }
    }

    let h_path = HSTRING::from(file_path);
    let mut large = HICON::default();
    let mut small = HICON::default();
    let count = ExtractIconExW(
        &h_path,
        icon_index,
        Some(&mut large),
        Some(&mut small),
        1,
    );
    let mut url = None;
    if count > 0 {
        if !large.0.is_null() {
            url = render_hicon_to_png_data_url(large);
        }
        if url.is_none() && !small.0.is_null() {
            url = render_hicon_to_png_data_url(small);
        }
    }
    if !large.0.is_null() {
        let _ = DestroyIcon(large);
    }
    if !small.0.is_null() {
        let _ = DestroyIcon(small);
    }
    url
}

unsafe fn try_lnk_shortcut_icon(lnk_path: &str) -> Option<String> {
    let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
    let persist: IPersistFile = link.cast().ok()?;
    persist
        .Load(&HSTRING::from(lnk_path), STGM_READ)
        .ok()?;

    let mut icon_buf = [0u16; 1024];
    let mut icon_idx = 0i32;
    if link.GetIconLocation(&mut icon_buf, &mut icon_idx).is_ok() {
        let end = icon_buf.iter().position(|&c| c == 0).unwrap_or(icon_buf.len());
        let raw_loc = String::from_utf16_lossy(&icon_buf[..end]).trim().to_string();
        if !raw_loc.is_empty() {
            let expanded = expand_known_folder_and_env(&raw_loc);
            if let Some(url) = try_private_or_extract_icon(&expanded, icon_idx) {
                return Some(url);
            }
        }
    }

    for flags in [SLGP_RAWPATH.0 as u32, SLGP_SHORTPATH.0 as u32] {
        let mut target_buf = [0u16; 1024];
        let mut find_data = WIN32_FIND_DATAW::default();
        if link.GetPath(&mut target_buf, &mut find_data, flags).is_ok() {
            let end = target_buf
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(target_buf.len());
            let raw_target = String::from_utf16_lossy(&target_buf[..end])
                .trim()
                .to_string();
            if !raw_target.is_empty() {
                let expanded = expand_known_folder_and_env(&raw_target);
                if let Some(url) = try_private_or_extract_icon(&expanded, 0) {
                    return Some(url);
                }
                if let Some(url) = try_shell_item_image_factory(&expanded) {
                    return Some(url);
                }
            }
        }
    }

    None
}

const IO_REPARSE_TAG_APPEXECLINK: u32 = 0x8000_001B;

/// Parses an `IO_REPARSE_TAG_APPEXECLINK` buffer into `(package_family_name, aumid, target_exe)`.
pub fn parse_app_exec_link_buffer(buf: &[u8]) -> Option<(String, String, String)> {
    if buf.len() < 12 {
        return None;
    }
    let tag = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]);
    if tag != IO_REPARSE_TAG_APPEXECLINK {
        return None;
    }
    let data_len = u16::from_le_bytes([buf[4], buf[5]]) as usize;
    let end = (8 + data_len).min(buf.len());
    // Skip 8-byte reparse header + 4-byte version u32.
    let mut pos = 12usize;
    let mut parts: Vec<String> = Vec::with_capacity(3);
    for _ in 0..3 {
        if pos + 2 > end {
            return None;
        }
        let mut units = Vec::new();
        while pos + 2 <= end {
            let unit = u16::from_le_bytes([buf[pos], buf[pos + 1]]);
            pos += 2;
            if unit == 0 {
                break;
            }
            units.push(unit);
        }
        parts.push(String::from_utf16_lossy(&units).trim().to_string());
    }
    if parts.len() != 3 {
        return None;
    }
    let pfn = parts[0].clone();
    let aumid = parts[1].clone();
    let target = normalize_windows_path(&parts[2]);
    if aumid.is_empty() && target.is_empty() {
        return None;
    }
    Some((pfn, aumid, target))
}

/// Resolves a Windows App Execution Alias (`AppExecLink` reparse point such as `wt.exe`)
/// into `(package_family_name, aumid, target_exe)`.
pub fn resolve_app_exec_link(path: &str) -> Option<(String, String, String)> {
    let trimmed = path.trim().trim_matches('"');
    if trimmed.is_empty() {
        return None;
    }
    let h_path = HSTRING::from(trimmed);
    unsafe {
        let attrs = GetFileAttributesW(&h_path);
        if attrs == INVALID_FILE_ATTRIBUTES || (attrs & FILE_ATTRIBUTE_REPARSE_POINT.0) == 0 {
            return None;
        }
        let handle = CreateFileW(
            &h_path,
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
            HANDLE::default(),
        )
        .ok()?;
        let mut buf = vec![0u8; 4096];
        let mut bytes_returned = 0u32;
        let ok = DeviceIoControl(
            handle,
            FSCTL_GET_REPARSE_POINT,
            None,
            0,
            Some(buf.as_mut_ptr() as *mut std::ffi::c_void),
            buf.len() as u32,
            Some(&mut bytes_returned),
            None,
        )
        .is_ok();
        let _ = CloseHandle(handle);
        if !ok || bytes_returned == 0 {
            return None;
        }
        parse_app_exec_link_buffer(&buf[..bytes_returned as usize])
    }
}

fn extract_xml_attr(xml: &str, attr_name: &str) -> Option<String> {
    let needle = format!("{attr_name}=\"");
    let start = xml.find(&needle)? + needle.len();
    let end = xml[start..].find('"')? + start;
    let val = xml[start..end].trim();
    (!val.is_empty()).then(|| val.to_string())
}

fn extract_xml_tag_text(xml: &str, tag_name: &str) -> Option<String> {
    let open = format!("<{tag_name}>");
    let close = format!("</{tag_name}>");
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)? + start;
    let val = xml[start..end].trim();
    (!val.is_empty()).then(|| val.to_string())
}

pub fn extract_manifest_logo_rel_path(xml: &str) -> Option<String> {
    extract_xml_attr(xml, "Square44x44Logo")
        .or_else(|| extract_xml_attr(xml, "Square150x150Logo"))
        .or_else(|| extract_xml_tag_text(xml, "Logo"))
}

pub fn score_mrt_logo_variant(file_name_lower: &str, stem_lower: &str) -> Option<i32> {
    if !file_name_lower.ends_with(".png") {
        return None;
    }
    if file_name_lower.contains("contrast-black") || file_name_lower.contains("contrast-white") {
        return None;
    }
    let exact = format!("{stem_lower}.png");
    let prefix = format!("{stem_lower}.");
    if file_name_lower != exact && !file_name_lower.starts_with(&prefix) {
        return None;
    }

    let mut score = 10i32;
    if file_name_lower.contains("altform-unplated") {
        score += 1000;
    } else if file_name_lower.contains("altform-lightunplated") {
        score -= 100;
    }

    if file_name_lower.contains("targetsize-64") {
        score += 300;
    } else if file_name_lower.contains("targetsize-96") {
        score += 260;
    } else if file_name_lower.contains("targetsize-48") {
        score += 240;
    } else if file_name_lower.contains("targetsize-256") {
        score += 220;
    } else if file_name_lower.contains("targetsize-32") {
        score += 150;
    } else if file_name_lower.contains("targetsize-24") {
        score += 100;
    } else if file_name_lower.contains("targetsize-16") {
        score += 50;
    } else if file_name_lower.contains("scale-200") {
        score += 180;
    } else if file_name_lower.contains("scale-400") {
        score += 160;
    } else if file_name_lower.contains("scale-150") {
        score += 140;
    } else if file_name_lower.contains("scale-125") {
        score += 110;
    } else if file_name_lower.contains("scale-100") {
        score += 90;
    }

    Some(score)
}

pub fn try_appx_manifest_logo(exe_path: &str) -> Option<String> {
    let mut dir = Path::new(exe_path).parent()?;
    let mut manifest_path = None;
    for _ in 0..=3 {
        let candidate = dir.join("AppxManifest.xml");
        if candidate.is_file() {
            manifest_path = Some((dir.to_path_buf(), candidate));
            break;
        }
        dir = dir.parent()?;
    }
    let (pkg_dir, manifest_file) = manifest_path?;
    let xml = std::fs::read_to_string(&manifest_file).ok()?;
    let rel = extract_manifest_logo_rel_path(&xml)?.replace('/', "\\");
    let full_rel = pkg_dir.join(&rel);
    let assets_dir = full_rel.parent()?;
    let stem_lower = full_rel
        .file_stem()
        .and_then(|s| s.to_str())?
        .to_ascii_lowercase();

    let mut best: Option<(i32, std::path::PathBuf)> = None;
    if let Ok(read_dir) = std::fs::read_dir(assets_dir) {
        for entry in read_dir.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let Some(name_lower) = p.file_name().and_then(|n| n.to_str()).map(|s| s.to_ascii_lowercase()) else {
                continue;
            };
            if let Some(score) = score_mrt_logo_variant(&name_lower, &stem_lower) {
                if best.as_ref().map_or(true, |(s, _)| score > *s) {
                    best = Some((score, p));
                }
            }
        }
    }

    let chosen = best.map(|(_, p)| p).or_else(|| full_rel.is_file().then_some(full_rel))?;
    let img = image::open(&chosen).ok()?;
    let resized = img.resize_exact(64, 64, image::imageops::FilterType::Lanczos3);
    let rgba = resized.to_rgba8();
    encode_rgba_png_data_url(rgba.width(), rgba.height(), rgba.as_raw())
}

fn file_byte_len(path: &str) -> u64 {
    std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

unsafe fn try_shell_image_list_icon(file_path: &str, allow_extension_fallback: bool) -> Option<String> {
    if file_path.is_empty() {
        return None;
    }
    let h_path = HSTRING::from(file_path);
    let mut sfi = SHFILEINFOW::default();
    let res = SHGetFileInfoW(
        &h_path,
        FILE_ATTRIBUTE_NORMAL,
        Some(&mut sfi),
        size_of::<SHFILEINFOW>() as u32,
        SHGFI_SYSICONINDEX,
    );
    if res != 0 && sfi.iIcon >= 0 {
        for shil in [SHIL_JUMBO as i32, SHIL_EXTRALARGE as i32] {
            if let Ok(ilist) = SHGetImageList::<IImageList>(shil) {
                if let Ok(hicon) = ilist.GetIcon(sfi.iIcon, ILD_TRANSPARENT.0) {
                    let url = render_hicon_to_png_data_url(hicon);
                    let _ = DestroyIcon(hicon);
                    if url.is_some() {
                        return url;
                    }
                }
            }
        }
    }

    let mut sfi_icon = SHFILEINFOW::default();
    let res_icon = SHGetFileInfoW(
        &h_path,
        FILE_ATTRIBUTE_NORMAL,
        Some(&mut sfi_icon),
        size_of::<SHFILEINFOW>() as u32,
        SHGFI_ICON | SHGFI_LARGEICON,
    );
    let res_icon = if res_icon != 0 && !sfi_icon.hIcon.0.is_null() {
        res_icon
    } else if allow_extension_fallback {
        SHGetFileInfoW(
            &h_path,
            FILE_ATTRIBUTE_NORMAL,
            Some(&mut sfi_icon),
            size_of::<SHFILEINFOW>() as u32,
            SHGFI_ICON | SHGFI_LARGEICON | SHGFI_USEFILEATTRIBUTES,
        )
    } else {
        0
    };
    if res_icon != 0 && !sfi_icon.hIcon.0.is_null() {
        let url = render_hicon_to_png_data_url(sfi_icon.hIcon);
        let _ = DestroyIcon(sfi_icon.hIcon);
        if url.is_some() {
            return url;
        }
    }
    None
}

unsafe fn extract_icon_from_resolved_path(
    expanded_path: &str,
    aumid: Option<&str>,
    fallback_hwnd: Option<isize>,
) -> Option<String> {
    let lower_path = expanded_path.to_ascii_lowercase();
    let is_apps_folder = lower_path.starts_with(r"shell:appsfolder\");
    let is_exe = lower_path.ends_with(".exe");
    let file_len = if is_apps_folder || expanded_path.is_empty() {
        0
    } else {
        file_byte_len(expanded_path)
    };

    // Tier 1: UWP/MSIX AUMID via shell:AppsFolder\<aumid>
    if let Some(id) = aumid.map(str::trim).filter(|s| !s.is_empty()) {
        let apps_uri = format!(r"shell:AppsFolder\{id}");
        if let Some(url) = try_shell_item_image_factory(&apps_uri) {
            return Some(url);
        }
    }
    if is_apps_folder {
        if let Some(url) = try_shell_item_image_factory(expanded_path) {
            return Some(url);
        }
    }

    // Tier 1b: UWP/Store packages under WindowsApps / SystemApps or carrying AppxManifest.xml
    if !is_apps_folder
        && !expanded_path.is_empty()
        && (lower_path.contains(r"\windowsapps\")
            || lower_path.contains(r"\systemapps\")
            || is_exe)
    {
        if let Some(url) = try_appx_manifest_logo(expanded_path) {
            return Some(url);
        }
    }

    // Tier 2: .lnk shortcuts via IShellLinkW + IPersistFile
    if lower_path.ends_with(".lnk") {
        if let Some(url) = try_lnk_shortcut_icon(expanded_path) {
            return Some(url);
        }
    }

    // Tier 3: PrivateExtractIconsW / ExtractIconExW directly on PE/ICO (bypasses UIPI)
    if file_len > 0 && (is_exe || lower_path.ends_with(".dll") || lower_path.ends_with(".ico")) {
        if let Some(url) = try_private_or_extract_icon(expanded_path, 0) {
            return Some(url);
        }
    }

    // Tier 4: IShellItemImageFactory directly on non-empty path
    if file_len > 0 {
        if let Some(url) = try_shell_item_image_factory(expanded_path) {
            return Some(url);
        }
    }

    // Tier 5: Borrowed HWND icon (never destroy!)
    if let Some(raw_hwnd) = fallback_hwnd {
        if let Some(hicon) = extract_hicon_from_hwnd(HWND(raw_hwnd as _)) {
            if let Some(url) = render_hicon_to_png_data_url(hicon) {
                return Some(url);
            }
        }
    }

    // Tier 6: SHGetFileInfoW / SHGetImageList (never use SHGFI_USEFILEATTRIBUTES for .exe)
    if file_len > 0 || (!is_exe && !is_apps_folder && !expanded_path.is_empty()) {
        if let Some(url) = try_shell_image_list_icon(expanded_path, !is_exe) {
            return Some(url);
        }
    }

    None
}

pub fn extract_icon_data_url(
    path: &str,
    aumid: Option<&str>,
    fallback_hwnd: Option<isize>,
) -> Option<String> {
    let _com = ComStaGuard::enter();
    unsafe {
        let expanded_path = if !path.is_empty() {
            expand_known_folder_and_env(path)
        } else {
            String::new()
        };

        // Tier 0: AppExecLink stub (e.g. WindowsApps\wt.exe) — never feed the 0-byte stub to shell APIs.
        if !expanded_path.is_empty() {
            if let Some((_pfn, link_aumid, target_exe)) = resolve_app_exec_link(&expanded_path) {
                let effective_aumid = aumid
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or_else(|| (!link_aumid.is_empty()).then_some(link_aumid.as_str()));
                if let Some(id) = effective_aumid {
                    let apps_uri = format!(r"shell:AppsFolder\{id}");
                    if let Some(url) = try_shell_item_image_factory(&apps_uri) {
                        return Some(url);
                    }
                }
                if !target_exe.is_empty() {
                    if let Some(url) = try_appx_manifest_logo(&target_exe) {
                        return Some(url);
                    }
                    if let Some(url) =
                        extract_icon_from_resolved_path(&target_exe, effective_aumid, fallback_hwnd)
                    {
                        return Some(url);
                    }
                }
                if let Some(raw_hwnd) = fallback_hwnd {
                    if let Some(hicon) = extract_hicon_from_hwnd(HWND(raw_hwnd as _)) {
                        return render_hicon_to_png_data_url(hicon);
                    }
                }
                return None;
            }
        }

        extract_icon_from_resolved_path(&expanded_path, aumid, fallback_hwnd)
    }
}

/// Returns `Ok(true)` if the active window(s) were minimized, `Ok(false)` if activated/restored.
pub fn activate_or_toggle_windows(
    hwnds: &[isize],
    exe_path: &str,
    elevated: bool,
    last_external_fg: Option<HWND>,
) -> Result<bool, String> {
    unsafe {
        let valid: Vec<HWND> = hwnds
            .iter()
            .map(|&h| HWND(h as _))
            .filter(|&h| !h.0.is_null() && IsWindow(h).as_bool())
            .collect();
        if valid.is_empty() {
            return Err("No active windows for item".to_string());
        }

        let my_pid = GetCurrentProcessId();
        let raw_fg = GetForegroundWindow();
        let mut fg_pid = 0u32;
        if !raw_fg.0.is_null() {
            GetWindowThreadProcessId(raw_fg, Some(&mut fg_pid));
        }
        let fg = if fg_pid == my_pid {
            last_external_fg.unwrap_or_default()
        } else {
            raw_fg
        };

        let active_idx = valid.iter().position(|&h| hwnd_matches_foreground(h, fg));
        let any_non_minimized = valid.iter().any(|&h| !IsIconic(h).as_bool());

        if active_idx.is_some() && any_non_minimized {
            if elevated {
                return Err(
                    "No se puede minimizar esta aplicación elevada sin permisos de administrador."
                        .to_string(),
                );
            }
            for &h in &valid {
                if !IsIconic(h).as_bool() {
                    let has_minimize_box =
                        (GetWindowLongW(h, GWL_STYLE) as u32 & WS_MINIMIZEBOX.0) != 0;
                    if has_minimize_box {
                        if PostMessageW(h, WM_SYSCOMMAND, WPARAM(SC_MINIMIZE as usize), LPARAM(0))
                            .is_err()
                        {
                            let _ = ShowWindowAsync(h, SW_MINIMIZE);
                        }
                    } else {
                        let _ = ShowWindowAsync(h, SW_MINIMIZE);
                    }
                }
            }
            return Ok(true);
        }

        let target = valid[0];
        let mut target_pid = 0u32;
        GetWindowThreadProcessId(target, Some(&mut target_pid));

        if target_pid != 0 {
            let _ = AllowSetForegroundWindow(target_pid);
        }

        // Elevated single-instance autoElevate utilities (Task Manager, Resource Monitor, PerfMon):
        // ShellExecuteW("open") auto-elevates with zero UAC prompt and focuses/unminimizes them cleanly.
        if elevated && is_auto_elevate_utility(exe_path) {
            launch_path(exe_path)?;
            return Ok(false);
        }

        if IsIconic(target).as_bool() {
            if PostMessageW(target, WM_SYSCOMMAND, WPARAM(SC_RESTORE as usize), LPARAM(0)).is_err() {
                let _ = ShowWindowAsync(target, SW_RESTORE);
            }
        }

        let _ = BringWindowToTop(target);
        let mut fg_ok = SetForegroundWindow(target).as_bool();

        if !fg_ok {
            SwitchToThisWindow(target, true);
            std::thread::yield_now();
            fg_ok = GetForegroundWindow() == target;
        }

        // Use AttachThreadInput only as a last resort.
        if !fg_ok {
            let cur_tid = GetCurrentThreadId();
            let fg_tid = if !raw_fg.0.is_null() {
                GetWindowThreadProcessId(raw_fg, None)
            } else {
                0
            };
            let attached = if fg_tid != 0 && fg_tid != cur_tid {
                AttachThreadInput(cur_tid, fg_tid, true).as_bool()
            } else {
                false
            };
            let _ = BringWindowToTop(target);
            let _ = SetForegroundWindow(target);
            if attached {
                let _ = AttachThreadInput(cur_tid, fg_tid, false);
            }
        }

        if elevated && (IsIconic(target).as_bool() || GetForegroundWindow() != target) {
            return Err(
                "Ventana con permisos de administrador: usa Alt+Tab para traerla al frente"
                    .to_string(),
            );
        }

        Ok(false)
    }
}

pub fn launch_path(path: &str) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("Empty executable path".to_string());
    }
    let h_path = HSTRING::from(path);
    let res = unsafe {
        let _ = AllowSetForegroundWindow(ASFW_ANY);
        ShellExecuteW(
            HWND::default(),
            w!("open"),
            &h_path,
            None,
            None,
            SW_SHOWNORMAL,
        )
    };
    if (res.0 as isize) > 32 {
        Ok(())
    } else {
        Err(format!("ShellExecuteW failed ({:?}) for {}", res.0, path))
    }
}

const ELEVATED_CLOSE_ERR_ES: &str =
    "Esta aplicación se ejecuta como administrador; ciérrala desde su ventana o el Administrador de tareas.";
const STILL_RUNNING_BG_ERR_ES: &str =
    "La aplicación permaneció en segundo plano; usa «Forzar cierre» para terminarla.";

fn is_access_denied_error(err: &windows::core::Error) -> bool {
    err.code() == E_ACCESSDENIED || (err.code().0 as u32) == ERROR_ACCESS_DENIED.0
}

struct EnumPidWindowsCtx {
    my_pid: u32,
    target_pids: HashSet<u32>,
    hwnds: Vec<isize>,
}

unsafe extern "system" fn enum_windows_for_pids_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam.0 as *mut EnumPidWindowsCtx);
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid != 0 && pid != ctx.my_pid && ctx.target_pids.contains(&pid) {
        ctx.hwnds.push(hwnd.0 as isize);
    }
    BOOL(1)
}

pub fn close_background_app_windows(
    hwnds: &[isize],
    pids: &[u32],
    elevated: bool,
    force: bool,
) -> Result<(), String> {
    if elevated {
        return Err(ELEVATED_CLOSE_ERR_ES.to_string());
    }

    unsafe {
        let my_pid = GetCurrentProcessId();
        let mut target_pids: HashSet<u32> = pids
            .iter()
            .copied()
            .filter(|&pid| pid != 0 && pid != my_pid)
            .collect();

        let mut candidate_hwnds: Vec<isize> = Vec::new();
        let mut seen_hwnds: HashSet<isize> = HashSet::new();

        for &raw in hwnds {
            let hwnd = HWND(raw as _);
            if !hwnd.0.is_null() && IsWindow(hwnd).as_bool() {
                let mut pid = 0u32;
                GetWindowThreadProcessId(hwnd, Some(&mut pid));
                if pid == my_pid {
                    continue;
                }
                if pid != 0 {
                    target_pids.insert(pid);
                }
                if seen_hwnds.insert(raw) {
                    candidate_hwnds.push(raw);
                }
            }
        }

        if force {
            let mut terminated_any = false;
            let mut denied = false;
            for pid in target_pids {
                match OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, false, pid) {
                    Ok(handle) => {
                        match TerminateProcess(handle, 1) {
                            Ok(()) => {
                                let _ = WaitForSingleObject(handle, 150);
                                terminated_any = true;
                            }
                            Err(err) => {
                                if is_access_denied_error(&err) {
                                    denied = true;
                                }
                            }
                        }
                        let _ = CloseHandle(handle);
                    }
                    Err(err) => {
                        if is_access_denied_error(&err) {
                            denied = true;
                        }
                    }
                }
            }
            if terminated_any {
                return Ok(());
            }
            if denied {
                return Err(ELEVATED_CLOSE_ERR_ES.to_string());
            }
            return Ok(());
        }

        // Soft close: enumerate all top-level windows (visible and hidden) for target PIDs
        if !target_pids.is_empty() {
            let mut ctx = EnumPidWindowsCtx {
                my_pid,
                target_pids: target_pids.clone(),
                hwnds: Vec::new(),
            };
            let ptr = &mut ctx as *mut EnumPidWindowsCtx as isize;
            let _ = EnumWindows(Some(enum_windows_for_pids_proc), LPARAM(ptr));
            for raw in ctx.hwnds {
                if seen_hwnds.insert(raw) {
                    candidate_hwnds.push(raw);
                }
            }
        }

        let mut posted_count = 0usize;
        let mut access_denied = false;
        for raw in candidate_hwnds {
            let hwnd = HWND(raw as _);
            if hwnd.0.is_null() || !IsWindow(hwnd).as_bool() {
                continue;
            }
            let is_vis = IsWindowVisible(hwnd).as_bool();
            if is_vis {
                match PostMessageW(hwnd, WM_SYSCOMMAND, WPARAM(SC_CLOSE as usize), LPARAM(0)) {
                    Ok(()) => posted_count += 1,
                    Err(err) => {
                        if is_access_denied_error(&err) {
                            access_denied = true;
                        } else {
                            match PostMessageW(hwnd, WM_CLOSE, WPARAM(0), LPARAM(0)) {
                                Ok(()) => posted_count += 1,
                                Err(err2) => {
                                    if is_access_denied_error(&err2) {
                                        access_denied = true;
                                    }
                                }
                            }
                        }
                    }
                }
            } else {
                match PostMessageW(hwnd, WM_CLOSE, WPARAM(0), LPARAM(0)) {
                    Ok(()) => posted_count += 1,
                    Err(err) => {
                        if is_access_denied_error(&err) {
                            access_denied = true;
                        }
                    }
                }
            }
        }

        if posted_count == 0 {
            if access_denied {
                return Err(ELEVATED_CLOSE_ERR_ES.to_string());
            }
            return Err(STILL_RUNNING_BG_ERR_ES.to_string());
        }

        let deadline = Instant::now() + Duration::from_millis(220);
        let mut remaining_pids: Vec<u32> = target_pids.into_iter().collect();
        while !remaining_pids.is_empty() && Instant::now() < deadline {
            let mut still_alive = Vec::new();
            for pid in remaining_pids {
                let rem_ms = deadline
                    .saturating_duration_since(Instant::now())
                    .as_millis() as u32;
                let wait_ms = rem_ms.min(40);
                match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, false, pid)
                {
                    Ok(handle) => {
                        let wait = WaitForSingleObject(handle, wait_ms);
                        let _ = CloseHandle(handle);
                        if wait != WAIT_OBJECT_0 && wait == WAIT_TIMEOUT {
                            still_alive.push(pid);
                        }
                    }
                    Err(err) => {
                        if is_access_denied_error(&err) {
                            access_denied = true;
                            still_alive.push(pid);
                        }
                    }
                }
            }
            remaining_pids = still_alive;
        }

        if remaining_pids.is_empty() {
            Ok(())
        } else if access_denied {
            Err(ELEVATED_CLOSE_ERR_ES.to_string())
        } else {
            Err(STILL_RUNNING_BG_ERR_ES.to_string())
        }
    }
}

pub fn close_windows(
    hwnds: &[isize],
    _pids: &[u32],
    elevated: bool,
    _force: bool,
) -> Result<(), String> {
    if elevated {
        return Err(ELEVATED_CLOSE_ERR_ES.to_string());
    }

    unsafe {
        let mut access_denied = false;
        for &raw in hwnds {
            let hwnd = HWND(raw as _);
            if !hwnd.0.is_null() && IsWindow(hwnd).as_bool() {
                if let Err(err) =
                    PostMessageW(hwnd, WM_SYSCOMMAND, WPARAM(SC_CLOSE as usize), LPARAM(0))
                {
                    if err.code() == E_ACCESSDENIED
                        || (err.code().0 as u32) == ERROR_ACCESS_DENIED.0
                    {
                        access_denied = true;
                    } else if let Err(err2) = PostMessageW(hwnd, WM_CLOSE, WPARAM(0), LPARAM(0)) {
                        if err2.code() == E_ACCESSDENIED
                            || (err2.code().0 as u32) == ERROR_ACCESS_DENIED.0
                        {
                            access_denied = true;
                        }
                    }
                }
            }
        }

        if access_denied {
            return Err(ELEVATED_CLOSE_ERR_ES.to_string());
        }

        Ok(())
    }
}

const PKEY_LINK_TARGET_PARSING_PATH: PROPERTYKEY = PROPERTYKEY {
    fmtid: windows::core::GUID::from_u128(0xb9b4b3fc_2b51_4a42_b5d8_324146afcf25),
    pid: 2,
};

const PKEY_LINK_ARGUMENTS: PROPERTYKEY = PROPERTYKEY {
    fmtid: windows::core::GUID::from_u128(0x436f2667_14e2_4feb_b30a_146c53b5b674),
    pid: 100,
};

fn should_skip_shortcut_name(name_lower: &str) -> bool {
    const IGNORED: &[&str] = &[
        "uninstall",
        "desinstalar",
        "help",
        "ayuda",
        "readme",
        "website",
        "documentation",
        "manual",
        "license",
        "licencia",
        "release notes",
        "novedades",
        "what's new",
        "faq",
        "support",
        "soporte",
        "samples",
        "reference",
        "reset preferences",
        "en la web",
        "on the web",
        "remove",
        "quitar",
        "reparar",
        "repair",
        "install additional tools",
        "command prompt for vs",
        "native tools",
        "cross tools",
    ];
    IGNORED.iter().any(|kw| name_lower.contains(kw))
}

fn is_web_scheme(s_lower: &str) -> bool {
    s_lower.starts_with("http://")
        || s_lower.starts_with("https://")
        || s_lower.starts_with("mailto:")
        || s_lower.starts_with("ftp://")
        || s_lower.starts_with("file://")
}

fn is_allowed_game_scheme(s_lower: &str) -> bool {
    s_lower.starts_with("steam://rungameid/") || s_lower.starts_with("com.epicgames.launcher://")
}

fn has_disallowed_extension(path_lower: &str) -> bool {
    const DISALLOWED_EXTS: &[&str] = &[
        ".url", ".html", ".htm", ".pdf", ".txt", ".rtf", ".doc", ".docx", ".chm", ".hlp", ".md",
        ".bat", ".cmd", ".vbs", ".ps1", ".msc", ".cpl", ".inf", ".reg", ".log", ".ini",
    ];
    DISALLOWED_EXTS.iter().any(|ext| path_lower.ends_with(ext))
}

fn has_disallowed_args(args_lower: &str) -> bool {
    if args_lower.is_empty() {
        return false;
    }
    if args_lower.contains("--uninstall") || args_lower.contains("--reset-config") {
        return true;
    }
    args_lower.split_whitespace().any(|tok| {
        let clean = tok.trim_matches('"');
        clean == "/x" || clean.starts_with("/x{")
    })
}

fn is_disallowed_exe_name(fname_lower: &str) -> bool {
    fname_lower == "msiexec.exe"
        || fname_lower == "icloudweb.exe"
        || fname_lower.starts_with("unins")
        || fname_lower.starts_with("uninstall")
        || fname_lower.starts_with("uninst")
}

fn looks_like_local_path(s: &str) -> bool {
    let bytes = s.as_bytes();
    (bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && (bytes[2] == b'\\' || bytes[2] == b'/'))
        || s.starts_with(r"\\")
}

pub fn is_launchpad_app_allowed(
    name: &str,
    rel_id: &str,
    target: &str,
    args: &str,
    file_exists: impl Fn(&str) -> bool,
) -> bool {
    let name_clean = name.trim();
    if name_clean.is_empty() || should_skip_shortcut_name(&name_clean.to_ascii_lowercase()) {
        return false;
    }

    let rel_clean = rel_id.trim().trim_matches('"');
    let rel_lower = rel_clean.to_ascii_lowercase();
    let target_clean = target.trim().trim_matches('"');
    let target_lower = target_clean.to_ascii_lowercase();
    let args_clean = args.trim();
    let args_lower = args_clean.to_ascii_lowercase();

    if is_web_scheme(&rel_lower) || is_web_scheme(&target_lower) {
        return false;
    }

    if has_disallowed_args(&args_lower) {
        return false;
    }

    // Explicitly allow installed Steam/Epic game entries.
    if is_allowed_game_scheme(&rel_lower) || is_allowed_game_scheme(&target_lower) {
        return true;
    }

    if !target_clean.is_empty() {
        if has_disallowed_extension(&target_lower) {
            return false;
        }
        let fname = exe_file_name_lower(target_clean);
        if is_disallowed_exe_name(&fname) {
            return false;
        }
        if fname == "cmd.exe" && (args_lower.contains(".bat") || args_lower.contains(".cmd")) {
            return false;
        }
        if fname == "explorer.exe" && !args_clean.is_empty() {
            return false;
        }
        if looks_like_local_path(target_clean) {
            if !file_exists(target_clean) {
                return false;
            }
            return target_lower.ends_with(".exe");
        }
        // Non-local target that isn't an allowed game scheme: accept only MSIX/UWP AUMIDs.
        return target_clean.contains('!') || rel_clean.contains('!');
    }

    // Empty target: check rel_id (common for MSIX/UWP apps in shell:AppsFolder).
    if rel_clean.is_empty() {
        return false;
    }
    if has_disallowed_extension(&rel_lower) {
        return false;
    }
    if rel_clean.contains('!') {
        return true;
    }
    let rel_fname = exe_file_name_lower(rel_clean);
    if is_disallowed_exe_name(&rel_fname) {
        return false;
    }
    if looks_like_local_path(rel_clean) {
        return file_exists(rel_clean) && rel_lower.ends_with(".exe");
    }
    if rel_lower.ends_with('\\') || rel_lower.ends_with('/') {
        return false;
    }
    // Allow plain installed AppUserModelIDs (e.g. non-path Win32 AUMIDs) only when they aren't
    // obvious URL/script/doc entries (already filtered above).
    true
}

unsafe fn shell_item_property_string(item2: &IShellItem2, key: &PROPERTYKEY) -> Option<String> {
    let pwstr = item2.GetString(key).ok()?;
    let text = pwstr.to_string().ok();
    CoTaskMemFree(Some(pwstr.0 as _));
    text.map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

unsafe fn resolve_lnk_target_and_args(lnk_path: &str) -> (String, String) {
    let Ok(link) = CoCreateInstance::<_, IShellLinkW>(&ShellLink, None, CLSCTX_INPROC_SERVER) else {
        return (String::new(), String::new());
    };
    let Ok(persist) = link.cast::<IPersistFile>() else {
        return (String::new(), String::new());
    };
    if persist.Load(&HSTRING::from(lnk_path), STGM_READ).is_err() {
        return (String::new(), String::new());
    }

    let mut target = String::new();
    for flags in [SLGP_RAWPATH.0 as u32, SLGP_SHORTPATH.0 as u32] {
        let mut target_buf = [0u16; 1024];
        let mut find_data = WIN32_FIND_DATAW::default();
        if link.GetPath(&mut target_buf, &mut find_data, flags).is_ok() {
            let end = target_buf
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(target_buf.len());
            let raw = String::from_utf16_lossy(&target_buf[..end])
                .trim()
                .to_string();
            if !raw.is_empty() {
                target = expand_known_folder_and_env(&raw);
                break;
            }
        }
    }

    let mut args_buf = [0u16; 1024];
    let args = if link.GetArguments(&mut args_buf).is_ok() {
        let end = args_buf
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(args_buf.len());
        String::from_utf16_lossy(&args_buf[..end])
            .trim()
            .to_string()
    } else {
        String::new()
    };

    (target, args)
}

fn collect_shortcuts_recursive(dir: &Path, depth: usize, out: &mut Vec<(String, String)>) {
    if depth > 3 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            collect_shortcuts_recursive(&p, depth + 1, out);
        } else if p
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("lnk"))
        {
            if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                let clean = stem.trim();
                if !clean.is_empty() && !should_skip_shortcut_name(&clean.to_ascii_lowercase()) {
                    out.push((
                        clean.to_string(),
                        normalize_windows_path(&p.to_string_lossy()),
                    ));
                }
            }
        }
    }
}

unsafe fn shell_item_to_icon_data_url(item: &IShellItem) -> Option<String> {
    let factory: IShellItemImageFactory = item.cast().ok()?;
    for flags in [
        SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK,
        SIIGBF_BIGGERSIZEOK,
        SIIGBF_RESIZETOFIT,
    ] {
        if let Ok(hbm) = factory.GetImage(SIZE { cx: 64, cy: 64 }, flags) {
            if let Some(url) = render_hbitmap_to_png_data_url(hbm) {
                return Some(url);
            }
        }
    }
    None
}

unsafe fn shell_display_name(
    item: &IShellItem,
    sigdn: windows::Win32::UI::Shell::SIGDN,
) -> Option<String> {
    let pwstr = item.GetDisplayName(sigdn).ok()?;
    let text = pwstr.to_string().ok();
    CoTaskMemFree(Some(pwstr.0 as _));
    text.map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub fn scan_apps_folder() -> Vec<InstalledAppEntry> {
    let _com = ComStaGuard::enter();
    let mut entries = Vec::new();
    let mut seen = HashSet::new();

    unsafe {
        let Ok(folder): windows::core::Result<IShellItem> =
            SHGetKnownFolderItem(&FOLDERID_AppsFolder, KF_FLAG_DEFAULT, None)
        else {
            return entries;
        };
        let Ok(enum_items): windows::core::Result<IEnumShellItems> =
            folder.BindToHandler(None, &BHID_EnumItems)
        else {
            return entries;
        };

        loop {
            let mut batch: [Option<IShellItem>; 1] = [None];
            let mut fetched = 0u32;
            let hr = enum_items.Next(&mut batch, Some(&mut fetched));
            if hr.is_err() || fetched == 0 {
                break;
            }
            let Some(item) = batch[0].take() else {
                continue;
            };
            let Some(name) = shell_display_name(&item, SIGDN_NORMALDISPLAY) else {
                continue;
            };
            if should_skip_shortcut_name(&name.to_ascii_lowercase()) {
                continue;
            }
            let Some(rel_id) = shell_display_name(&item, SIGDN_PARENTRELATIVEPARSING) else {
                continue;
            };
            let (target, args) = if let Ok(item2) = item.cast::<IShellItem2>() {
                let raw_target = shell_item_property_string(&item2, &PKEY_LINK_TARGET_PARSING_PATH)
                    .unwrap_or_default();
                let expanded_target = if raw_target.is_empty() {
                    String::new()
                } else {
                    expand_known_folder_and_env(&raw_target)
                };
                let link_args =
                    shell_item_property_string(&item2, &PKEY_LINK_ARGUMENTS).unwrap_or_default();
                (expanded_target, link_args)
            } else {
                (String::new(), String::new())
            };
            if !is_launchpad_app_allowed(&name, &rel_id, &target, &args, |p| {
                Path::new(p).is_file()
            }) {
                continue;
            }
            if !seen.insert(name.to_ascii_lowercase()) {
                continue;
            }
            let icon_data_url = shell_item_to_icon_data_url(&item)
                .or_else(|| extract_icon_data_url(&rel_id, Some(&rel_id), None));
            entries.push(InstalledAppEntry {
                name,
                target_path: format!(r"shell:AppsFolder\{rel_id}"),
                icon_data_url,
            });
        }
    }

    entries.sort_by(|a, b| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()));
    entries
}

pub fn scan_installed_apps() -> Vec<InstalledAppEntry> {
    // Dedicated STA thread so Tokio MTA workers never break Shell icon extraction.
    std::thread::Builder::new()
        .name("dock-installed-apps-sta".to_string())
        .spawn(|| {
            let _com = ComStaGuard::enter();
            let apps_folder = scan_apps_folder();
            if !apps_folder.is_empty() {
                apps_folder
            } else {
                scan_start_menu_apps()
            }
        })
        .ok()
        .and_then(|h| h.join().ok())
        .unwrap_or_default()
}

pub fn scan_start_menu_apps() -> Vec<InstalledAppEntry> {
    let _com = ComStaGuard::enter();
    let mut raw_entries = Vec::new();
    if let Ok(appdata) = std::env::var("APPDATA") {
        let user_menu = Path::new(&appdata)
            .join("Microsoft")
            .join("Windows")
            .join("Start Menu")
            .join("Programs");
        collect_shortcuts_recursive(&user_menu, 0, &mut raw_entries);
    }
    if let Ok(progdata) = std::env::var("ProgramData") {
        let common_menu = Path::new(&progdata)
            .join("Microsoft")
            .join("Windows")
            .join("Start Menu")
            .join("Programs");
        collect_shortcuts_recursive(&common_menu, 0, &mut raw_entries);
    }

    let mut seen = HashSet::new();
    let mut deduped = Vec::new();
    for (name, path) in raw_entries {
        if seen.insert(name.to_ascii_lowercase()) {
            deduped.push((name, path));
        }
    }
    deduped.sort_by(|a, b| a.0.to_ascii_lowercase().cmp(&b.0.to_ascii_lowercase()));

    let mut out = Vec::with_capacity(deduped.len());
    for (name, target_path) in deduped {
        let (resolved_target, resolved_args) =
            unsafe { resolve_lnk_target_and_args(&target_path) };
        if !is_launchpad_app_allowed(&name, "", &resolved_target, &resolved_args, |p| {
            Path::new(p).is_file()
        }) {
            continue;
        }
        let icon_data_url = extract_icon_data_url(&target_path, None, None);
        if icon_data_url.is_none() && !Path::new(&target_path).exists() {
            continue;
        }
        out.push(InstalledAppEntry {
            name,
            target_path,
            icon_data_url,
        });
    }
    out
}

/// Captures a live JPEG thumbnail of a single non-minimized window via `PrintWindow`
/// (`PW_RENDERFULLCONTENT`) scaled cleanly to fit within `220x126`.
pub fn capture_window_preview_data_url(hwnd_raw: isize) -> Option<String> {
    if hwnd_raw == 0 {
        return None;
    }
    let hwnd = HWND(hwnd_raw as _);
    unsafe {
        if !IsWindow(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
            return None;
        }
        let mut rc = RECT::default();
        if GetWindowRect(hwnd, &mut rc).is_err() {
            return None;
        }
        let w = rc.right - rc.left;
        let h = rc.bottom - rc.top;
        if w <= 0 || h <= 0 || w > 16384 || h > 16384 {
            return None;
        }

        let mem_dc = CreateCompatibleDC(HDC::default());
        if mem_dc.is_invalid() {
            return None;
        }

        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h, // top-down DIB
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };

        let mut bits: *mut std::ffi::c_void = std::ptr::null_mut();
        let Ok(hbm) = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits, None, 0) else {
            let _ = DeleteDC(mem_dc);
            return None;
        };
        if hbm.is_invalid() || bits.is_null() {
            if !hbm.is_invalid() {
                let _ = DeleteObject(HGDIOBJ(hbm.0));
            }
            let _ = DeleteDC(mem_dc);
            return None;
        }

        let prev_obj = SelectObject(mem_dc, HGDIOBJ(hbm.0));
        let ok = PrintWindow(hwnd, mem_dc, PW_RENDERFULLCONTENT).as_bool();

        let bgra = if ok {
            let byte_len = (w as usize).saturating_mul(h as usize).saturating_mul(4);
            Some(std::slice::from_raw_parts(bits as *const u8, byte_len).to_vec())
        } else {
            None
        };

        SelectObject(mem_dc, prev_obj);
        let _ = DeleteObject(HGDIOBJ(hbm.0));
        let _ = DeleteDC(mem_dc);

        let bgra = bgra?;
        let mut rgb = Vec::with_capacity((w as usize).saturating_mul(h as usize).saturating_mul(3));
        for px in bgra.chunks_exact(4) {
            rgb.push(px[2]);
            rgb.push(px[1]);
            rgb.push(px[0]);
        }

        let img = RgbImage::from_raw(w as u32, h as u32, rgb)?;
        let scale = (220.0 / w as f64).min(126.0 / h as f64).min(1.0);
        let tw = ((w as f64 * scale).round() as u32).max(1);
        let th = ((h as f64 * scale).round() as u32).max(1);
        let resized = if tw != w as u32 || th != h as u32 {
            resize_image(&img, tw, th, FilterType::Triangle)
        } else {
            img
        };

        let mut jpeg_buf = Vec::new();
        let mut encoder = JpegEncoder::new_with_quality(&mut jpeg_buf, 76);
        encoder
            .encode(resized.as_raw(), tw, th, ExtendedColorType::Rgb8)
            .ok()?;

        Some(format!(
            "data:image/jpeg;base64,{}",
            encode_base64(&jpeg_buf)
        ))
    }
}

/// Restores a single window if minimized and attempts to bring it to the foreground.
pub fn focus_single_window(hwnd_raw: isize) {
    if hwnd_raw == 0 {
        return;
    }
    let hwnd = HWND(hwnd_raw as _);
    unsafe {
        if !IsWindow(hwnd).as_bool() {
            return;
        }
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        let _ = SetForegroundWindow(hwnd);
    }
}

/// Posts `WM_CLOSE` to a single window handle.
pub fn close_single_window(hwnd_raw: isize) {
    if hwnd_raw == 0 {
        return;
    }
    let hwnd = HWND(hwnd_raw as _);
    unsafe {
        if !IsWindow(hwnd).as_bool() {
            return;
        }
        let _ = PostMessageW(hwnd, WM_CLOSE, WPARAM(0), LPARAM(0));
    }
}

/// Reads metadata `(title, minimized, active)` for a single live window handle.
pub fn read_window_preview_meta(
    hwnd_raw: isize,
    last_external_fg: Option<HWND>,
) -> Option<(String, bool, bool)> {
    if hwnd_raw == 0 {
        return None;
    }
    let hwnd = HWND(hwnd_raw as _);
    unsafe {
        if !IsWindow(hwnd).as_bool() {
            return None;
        }
        let title_len = GetWindowTextLengthW(hwnd);
        let title = if title_len > 0 {
            let mut buf = vec![0u16; title_len as usize + 2];
            let written = GetWindowTextW(hwnd, &mut buf);
            if written > 0 {
                String::from_utf16_lossy(&buf[..written as usize])
            } else {
                String::new()
            }
        } else {
            String::new()
        };
        let minimized = IsIconic(hwnd).as_bool();
        let my_pid = GetCurrentProcessId();
        let raw_fg = GetForegroundWindow();
        let mut fg_pid = 0u32;
        if !raw_fg.0.is_null() {
            GetWindowThreadProcessId(raw_fg, Some(&mut fg_pid));
        }
        let effective_fg = if fg_pid == my_pid {
            last_external_fg.unwrap_or_default()
        } else {
            raw_fg
        };
        let active = hwnd_matches_foreground(hwnd, effective_fg);
        Some((title, minimized, active))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_app_exec_link_buffer_extracts_three_utf16_strings() {
        let pfn = "Microsoft.WindowsTerminal_8wekyb3d8bbwe";
        let aumid = "Microsoft.WindowsTerminal_8wekyb3d8bbwe!App";
        let target = r"C:\Program Files\WindowsApps\Microsoft.WindowsTerminal_1.20\WindowsTerminal.exe";

        let mut payload = Vec::new();
        // version = 3 (u32 LE)
        payload.extend_from_slice(&3u32.to_le_bytes());
        for s in [pfn, aumid, target] {
            for u in s.encode_utf16() {
                payload.extend_from_slice(&u.to_le_bytes());
            }
            payload.extend_from_slice(&0u16.to_le_bytes());
        }

        let mut buf = Vec::new();
        buf.extend_from_slice(&IO_REPARSE_TAG_APPEXECLINK.to_le_bytes());
        buf.extend_from_slice(&(payload.len() as u16).to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&payload);

        let parsed = parse_app_exec_link_buffer(&buf).expect("should parse valid AppExecLink");
        assert_eq!(parsed.0, pfn);
        assert_eq!(parsed.1, aumid);
        assert_eq!(parsed.2, target);

        // Wrong tag must return None
        buf[0] = 0;
        assert!(parse_app_exec_link_buffer(&buf).is_none());
    }

    #[test]
    fn score_mrt_logo_variant_prefers_unplated_targetsize_and_rejects_contrast() {
        let stem = "square44x44logo";
        let unplated_64 =
            score_mrt_logo_variant("square44x44logo.targetsize-64_altform-unplated.png", stem)
                .unwrap();
        let plated_64 =
            score_mrt_logo_variant("square44x44logo.targetsize-64.png", stem).unwrap();
        let unplated_24 =
            score_mrt_logo_variant("square44x44logo.targetsize-24_altform-unplated.png", stem)
                .unwrap();
        let scale_200 = score_mrt_logo_variant("square44x44logo.scale-200.png", stem).unwrap();
        let exact = score_mrt_logo_variant("square44x44logo.png", stem).unwrap();

        assert!(unplated_64 > unplated_24);
        assert!(unplated_64 > plated_64);
        assert!(plated_64 > scale_200);
        assert!(scale_200 > exact);
        assert!(
            score_mrt_logo_variant("square44x44logo.targetsize-64_contrast-black.png", stem)
                .is_none()
        );
        assert!(
            score_mrt_logo_variant("square44x44logo.targetsize-64_contrast-white.png", stem)
                .is_none()
        );
        assert!(score_mrt_logo_variant("otherlogo.targetsize-64.png", stem).is_none());
    }

    #[test]
    fn extract_manifest_logo_rel_path_prioritizes_square44_then_150_then_logo() {
        let xml_full = r#"<Package><Properties><Logo>Assets\Store.png</Logo></Properties><Applications><Application><uap:VisualElements Square150x150Logo="Assets\Med.png" Square44x44Logo="Assets\AppList.png" /></Application></Applications></Package>"#;
        assert_eq!(
            extract_manifest_logo_rel_path(xml_full).as_deref(),
            Some(r"Assets\AppList.png")
        );

        let xml_150 = r#"<Package><Properties><Logo>Assets\Store.png</Logo></Properties><Applications><Application><uap:VisualElements Square150x150Logo="Assets\Med.png" /></Application></Applications></Package>"#;
        assert_eq!(
            extract_manifest_logo_rel_path(xml_150).as_deref(),
            Some(r"Assets\Med.png")
        );

        let xml_store = r#"<Package><Properties><Logo>Assets\Store.png</Logo></Properties></Package>"#;
        assert_eq!(
            extract_manifest_logo_rel_path(xml_store).as_deref(),
            Some(r"Assets\Store.png")
        );
    }

    #[test]
    fn launchpad_filter_keeps_real_apps_and_rejects_junk() {
        let existing = |p: &str| {
            matches!(
                p.to_ascii_lowercase().as_str(),
                r"c:\program files\app\myapp.exe"
                    | r"c:\windows\explorer.exe"
                    | r"c:\windows\system32\cmd.exe"
                    | r"c:\windows\system32\msiexec.exe"
                    | r"c:\program files\app\unins000.exe"
                    | r"c:\program files\icloud\icloudweb.exe"
            )
        };

        // Allowed real apps
        assert!(is_launchpad_app_allowed(
            "MyApp",
            "MyApp.ID",
            r"C:\Program Files\App\MyApp.exe",
            "",
            existing
        ));
        assert!(is_launchpad_app_allowed(
            "Explorador",
            "Microsoft.Windows.Explorer",
            r"C:\Windows\explorer.exe",
            "",
            existing
        ));
        assert!(is_launchpad_app_allowed(
            "Calculadora",
            "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
            "",
            "",
            existing
        ));
        assert!(is_launchpad_app_allowed(
            "Portal 2",
            "steam://rungameid/620",
            "",
            "",
            existing
        ));
        assert!(is_launchpad_app_allowed(
            "Fortnite",
            "com.epicgames.launcher://apps/fn",
            "",
            "",
            existing
        ));

        // Rejected web schemes and extensions
        assert!(!is_launchpad_app_allowed(
            "Docs",
            "https://example.com",
            "https://example.com",
            "",
            existing
        ));
        assert!(!is_launchpad_app_allowed(
            "Mail",
            "mailto:test@example.com",
            "",
            "",
            existing
        ));
        assert!(!is_launchpad_app_allowed(
            "Link",
            "app.url",
            r"C:\Program Files\App\site.url",
            "",
            existing
        ));
        assert!(!is_launchpad_app_allowed(
            "Guide",
            "guide.pdf",
            r"C:\Program Files\App\guide.pdf",
            "",
            existing
        ));
        assert!(!is_launchpad_app_allowed(
            "Script",
            "run.ps1",
            r"C:\Program Files\App\run.ps1",
            "",
            existing
        ));

        // Rejected installers, uninstallers, wrappers, broken paths, directories
        assert!(!is_launchpad_app_allowed(
            "Installer",
            "id",
            r"C:\Windows\System32\msiexec.exe",
            "/x {1234}",
            existing
        ));
        assert!(!is_launchpad_app_allowed(
            "AppUninst",
            "id",
            r"C:\Program Files\App\unins000.exe",
            "",
            existing
        ));
        assert!(!is_launchpad_app_allowed(
            "iCloud Web",
            "id",
            r"C:\Program Files\iCloud\iCloudWeb.exe",
            "",
            existing
        ));
        assert!(!is_launchpad_app_allowed(
            "Dev Shell",
            "id",
            r"C:\Windows\System32\cmd.exe",
            r"/k C:\Tools\vcvars.bat",
            existing
        ));
        assert!(!is_launchpad_app_allowed(
            "Logs",
            "id",
            r"C:\Windows\explorer.exe",
            r"C:\Program Files\App",
            existing
        ));
        assert!(!is_launchpad_app_allowed(
            "ResetApp",
            "id",
            r"C:\Program Files\App\MyApp.exe",
            "--reset-config",
            existing
        ));
        assert!(!is_launchpad_app_allowed(
            "UninstallApp",
            "id",
            r"C:\Program Files\App\MyApp.exe",
            "--uninstall",
            existing
        ));
        assert!(!is_launchpad_app_allowed(
            "Broken",
            "id",
            r"C:\Program Files\Missing\Gone.exe",
            "",
            existing
        ));
        assert!(!is_launchpad_app_allowed(
            "Folder",
            "id",
            r"C:\Program Files\App",
            "",
            existing
        ));

        // Rejected EN/ES shortcut names
        assert!(!is_launchpad_app_allowed(
            "Release Notes",
            "id!App",
            "",
            "",
            existing
        ));
        assert!(!is_launchpad_app_allowed(
            "Novedades",
            "id!App",
            "",
            "",
            existing
        ));
        assert!(!is_launchpad_app_allowed(
            "App en la web",
            "id!App",
            "",
            "",
            existing
        ));
        assert!(!is_launchpad_app_allowed(
            "Developer Command Prompt for VS 2022",
            "id!App",
            "",
            "",
            existing
        ));
        assert!(!is_launchpad_app_allowed(
            "Reparar Herramienta",
            "id!App",
            "",
            "",
            existing
        ));
    }
}
