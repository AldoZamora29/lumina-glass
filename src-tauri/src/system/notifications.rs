use crate::dock::windows_enum::{
    enumerate_visible_windows, exe_file_name_lower, expand_known_folder_and_env,
    extract_icon_data_url, friendly_app_name, launch_path, normalize_app_key, scan_apps_folder,
    score_mrt_logo_variant, try_appx_manifest_logo, InstalledAppEntry,
};
use crate::system::media_smtc::{detect_image_mime, encode_base64};
use crate::system::settings::SettingsStore;
use image::codecs::png::PngEncoder;
use image::{ExtendedColorType, ImageEncoder};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use windows::core::{GUID, HRESULT, HSTRING, Interface, PCWSTR, PWSTR};
use windows::Foundation::Size;
use windows::Storage::Streams::{DataReader, IInputStream, InputStreamOptions};
use windows::UI::Notifications::Management::{
    UserNotificationListener, UserNotificationListenerAccessStatus,
};
use windows::UI::Notifications::{KnownNotificationBindings, NotificationKinds};
use windows::Win32::Foundation::{
    CloseHandle, ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS, HANDLE, HWND, S_FALSE, S_OK,
    WAIT_OBJECT_0,
};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, ReadDirectoryChangesW, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OVERLAPPED,
    FILE_LIST_DIRECTORY, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE,
    FILE_NOTIFY_CHANGE_SIZE, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows::Win32::Storage::Packaging::Appx::{
    GetPackagePathByFullName, GetPackagesByPackageFamily,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_LOCAL_SERVER,
    COINIT_MULTITHREADED,
};
use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows::Win32::System::Registry::{
    RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE,
    KEY_READ, REG_EXPAND_SZ, REG_SZ, REG_VALUE_TYPE,
};
use windows::Win32::System::Threading::{
    AttachThreadInput, CreateEventW, GetCurrentThreadId, ResetEvent, SetEvent,
    WaitForMultipleObjects,
};
use windows::Win32::UI::Shell::SHLoadIndirectString;
use windows::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, BringWindowToTop, GetForegroundWindow, GetWindowThreadProcessId,
    IsIconic, SetForegroundWindow, ShowWindow, ASFW_ANY, SW_RESTORE,
};

const WINDOWS_TO_UNIX_EPOCH_TICKS: i64 = 116_444_736_000_000_000;
const MAX_ITEMS: usize = 50;
const MAX_LOGO_BYTES: usize = 512 * 1024;
const LOGO_NEGATIVE_TTL: Duration = Duration::from_secs(60);
const LOGO_MAX_NEGATIVE_ATTEMPTS: u8 = 3;
const POLL_FALLBACK_MS: u32 = 4000;
const DEBOUNCE_MS: u64 = 80;
const DND_LOCKFILE_NAME: &str = "notif_dnd.lock";
const QUIET_HOURS_UNRESTRICTED: &str = "Microsoft.QuietHoursProfile.Unrestricted";
const QUIET_HOURS_PRIORITY_ONLY: &str = "Microsoft.QuietHoursProfile.PriorityOnly";
const DND_POLL_INTERVAL: Duration = Duration::from_secs(2);
const DND_WRITE_GRACE: Duration = Duration::from_millis(1200);
const HR_ERROR_IO_PENDING: i32 = (0x8007_0000u32 | 997u32) as i32;

// {F53321FA-34F8-4B7F-B9A3-361877CB94CF}
const CLSID_QUIET_HOURS_SETTINGS: GUID = GUID::from_u128(0xf53321fa_34f8_4b7f_b9a3_361877cb94cf);
// {6BFF4732-81EC-4FFB-AE67-B6C1BC29631F}
const IID_QUIET_HOURS_SETTINGS: GUID = GUID::from_u128(0x6bff4732_81ec_4ffb_ae67_b6c1bc29631f);

#[repr(C)]
struct QuietHoursSettingsVtbl {
    query_interface:
        unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> HRESULT,
    add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    release: unsafe extern "system" fn(*mut c_void) -> u32,
    get_user_selected_profile: unsafe extern "system" fn(*mut c_void, *mut PWSTR) -> HRESULT,
    put_user_selected_profile: unsafe extern "system" fn(*mut c_void, PCWSTR) -> HRESULT,
}

#[repr(transparent)]
#[derive(Clone, Copy)]
struct IQuietHoursSettingsRaw(*mut c_void);

unsafe impl Interface for IQuietHoursSettingsRaw {
    type Vtable = QuietHoursSettingsVtbl;
    const IID: GUID = IID_QUIET_HOURS_SETTINGS;
}

impl IQuietHoursSettingsRaw {
    unsafe fn get_user_selected_profile(&self) -> Result<String, HRESULT> {
        let mut out = PWSTR::null();
        let hr = (self.vtable().get_user_selected_profile)(self.as_raw(), &mut out);
        if hr.is_err() {
            return Err(hr);
        }
        if out.0.is_null() {
            return Ok(String::new());
        }
        let s = out.to_string().unwrap_or_default();
        CoTaskMemFree(Some(out.0 as *const c_void));
        Ok(s)
    }

    unsafe fn put_user_selected_profile(&self, profile_id: &str) -> Result<(), HRESULT> {
        let h = HSTRING::from(profile_id);
        let hr = (self.vtable().put_user_selected_profile)(self.as_raw(), PCWSTR(h.as_ptr()));
        if hr.is_err() {
            Err(hr)
        } else {
            Ok(())
        }
    }
}

struct ComMtaGuard(bool);

impl ComMtaGuard {
    fn enter() -> Self {
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        Self(hr == S_OK || hr == S_FALSE)
    }
}

impl Drop for ComMtaGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe {
                CoUninitialize();
            }
        }
    }
}

struct HandleGuard(HANDLE);

unsafe impl Send for HandleGuard {}
unsafe impl Sync for HandleGuard {}

impl Drop for HandleGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

fn create_quiet_hours_settings() -> Option<IQuietHoursSettingsRaw> {
    unsafe {
        CoCreateInstance::<_, IQuietHoursSettingsRaw>(
            &CLSID_QUIET_HOURS_SETTINGS,
            None,
            CLSCTX_LOCAL_SERVER,
        )
        .ok()
    }
}

fn release_quiet_hours_settings(ptr: IQuietHoursSettingsRaw) {
    unsafe {
        let _ = (ptr.vtable().release)(ptr.as_raw());
    }
}

pub(crate) fn parse_windows_dnd_profile(profile: &str) -> bool {
    let trimmed = profile.trim();
    if trimmed.is_empty() {
        return false;
    }
    !trimmed.eq_ignore_ascii_case(QUIET_HOURS_UNRESTRICTED)
}

pub(crate) fn windows_dnd_profile_for_enabled(enabled: bool) -> &'static str {
    if enabled {
        QUIET_HOURS_PRIORITY_ONLY
    } else {
        QUIET_HOURS_UNRESTRICTED
    }
}

pub fn get_windows_dnd_state() -> Option<bool> {
    let _com = ComMtaGuard::enter();
    let qh = create_quiet_hours_settings()?;
    let res = unsafe { qh.get_user_selected_profile() };
    release_quiet_hours_settings(qh);
    res.ok().map(|p| parse_windows_dnd_profile(&p))
}

pub fn set_windows_dnd_state(enabled: bool) -> Result<bool, String> {
    let _com = ComMtaGuard::enter();
    let Some(qh) = create_quiet_hours_settings() else {
        return Err("IQuietHoursSettings COM interface unavailable".to_string());
    };
    let target = windows_dnd_profile_for_enabled(enabled);
    let res = unsafe { qh.put_user_selected_profile(target) };
    release_quiet_hours_settings(qh);
    match res {
        Ok(()) => Ok(enabled),
        Err(hr) => Err(format!("Failed to set Windows DND profile '{target}': {hr:?}")),
    }
}

fn restore_quiet_hours_from_lockfile(lock_path: &Path) -> bool {
    let Ok(saved_profile) = std::fs::read_to_string(lock_path) else {
        return false;
    };
    let profile = saved_profile.trim();
    if profile.is_empty() {
        let _ = std::fs::remove_file(lock_path);
        return true;
    }
    let _com = ComMtaGuard::enter();
    let Some(qh) = create_quiet_hours_settings() else {
        return false;
    };
    let ok = unsafe { qh.put_user_selected_profile(profile) }.is_ok();
    release_quiet_hours_settings(qh);
    if ok {
        let _ = std::fs::remove_file(lock_path);
    }
    ok
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationItemDto {
    pub id: u32,
    pub app_name: String,
    pub aumid: String,
    pub title: String,
    pub body: String,
    pub icon_data_url: Option<String>,
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationsStateDto {
    pub access_status: String,
    pub items: Vec<NotificationItemDto>,
    pub latest_new: Option<NotificationItemDto>,
    pub suppress_active: bool,
}

impl Default for NotificationsStateDto {
    fn default() -> Self {
        Self {
            access_status: "unspecified".to_string(),
            items: Vec::new(),
            latest_new: None,
            suppress_active: false,
        }
    }
}

struct NotifConfig {
    enabled: bool,
    shutdown: bool,
}

fn access_status_to_str(status: UserNotificationListenerAccessStatus) -> &'static str {
    match status {
        UserNotificationListenerAccessStatus::Allowed => "allowed",
        UserNotificationListenerAccessStatus::Denied => "denied",
        _ => "unspecified",
    }
}

fn winrt_datetime_to_unix_ms(universal_time_100ns: i64) -> u64 {
    let diff = universal_time_100ns.saturating_sub(WINDOWS_TO_UNIX_EPOCH_TICKS);
    if diff <= 0 {
        0
    } else {
        (diff / 10_000) as u64
    }
}

#[derive(Debug, Clone)]
struct CachedLogo {
    url: Option<String>,
    expires_at: Option<Instant>,
    attempts: u8,
}

impl CachedLogo {
    fn resolved(url: String) -> Self {
        Self {
            url: Some(url),
            expires_at: None,
            attempts: 0,
        }
    }

    fn missing(now: Instant, prev_attempts: u8) -> Self {
        let attempts = prev_attempts.saturating_add(1);
        let expires_at = if attempts < LOGO_MAX_NEGATIVE_ATTEMPTS {
            Some(now + LOGO_NEGATIVE_TTL)
        } else {
            None
        };
        Self {
            url: None,
            expires_at,
            attempts,
        }
    }

    fn should_retry(&self, now: Instant) -> bool {
        self.url.is_none()
            && self.attempts < LOGO_MAX_NEGATIVE_ATTEMPTS
            && self.expires_at.is_some_and(|exp| now >= exp)
    }
}

fn logo_cache_key(aumid: &str, app_name: &str) -> Option<String> {
    let clean_aumid = aumid.trim();
    if !clean_aumid.is_empty() {
        Some(clean_aumid.to_ascii_lowercase())
    } else {
        let clean_name = app_name.trim();
        if !clean_name.is_empty() {
            Some(format!("name:{}", clean_name.to_ascii_lowercase()))
        } else {
            None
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

fn read_reg_sz_value(root: HKEY, subkey: &str, value_name: &str) -> Option<String> {
    unsafe {
        let mut hkey = HKEY::default();
        if RegOpenKeyExW(
            root,
            &HSTRING::from(subkey),
            0,
            KEY_READ,
            &mut hkey,
        ) != ERROR_SUCCESS
        {
            return None;
        }
        let _guard = RegKeyGuard(hkey);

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
        {
            return None;
        }
        if val_type != REG_SZ && val_type != REG_EXPAND_SZ {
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

fn load_indirect_string(src: &str) -> Option<String> {
    let mut buf = vec![0u16; 1024];
    let h_src = HSTRING::from(src);
    unsafe {
        SHLoadIndirectString(&h_src, &mut buf, None).ok()?;
    }
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let out = String::from_utf16_lossy(&buf[..end]).trim().to_string();
    (!out.is_empty()).then_some(out)
}

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn file_uri_to_windows_path(uri: &str) -> Option<String> {
    let trimmed = uri.trim().trim_matches('"');
    let prefix = "file:///";
    if trimmed.len() <= prefix.len() || !trimmed[..prefix.len()].eq_ignore_ascii_case(prefix) {
        return None;
    }
    let rest = &trimmed[prefix.len()..];
    let without_frag = rest
        .split('#')
        .next()
        .unwrap_or(rest)
        .split('?')
        .next()
        .unwrap_or(rest);
    let decoded = percent_decode_utf8(without_frag).replace('/', "\\");
    let clean = decoded.trim().to_string();
    (!clean.is_empty()).then_some(clean)
}

fn map_ms_resource_to_system_resources(uri: &str) -> Option<String> {
    let trimmed = uri.trim().trim_matches('"');
    let prefix = "ms-resource://";
    if trimmed.len() <= prefix.len() || !trimmed[..prefix.len()].eq_ignore_ascii_case(prefix) {
        return None;
    }
    let rest = &trimmed[prefix.len()..];
    let (pkg, after_pkg) = rest.split_once('/')?;
    let pkg_clean = pkg.trim();
    if pkg_clean.is_empty() || pkg_clean.contains("..") {
        return None;
    }
    let files_prefix = "files/";
    let rel = if after_pkg.len() > files_prefix.len()
        && after_pkg[..files_prefix.len()].eq_ignore_ascii_case(files_prefix)
    {
        &after_pkg[files_prefix.len()..]
    } else {
        return None;
    };
    let rel_clean = percent_decode_utf8(rel)
        .replace('/', "\\")
        .trim_start_matches('\\')
        .trim()
        .to_string();
    if rel_clean.is_empty() || rel_clean.contains("..") {
        return None;
    }
    Some(format!(r"C:\Windows\SystemResources\{pkg_clean}\{rel_clean}"))
}

fn extract_notify_icon_generated_id(aumid: &str) -> Option<&str> {
    let trimmed = aumid.trim();
    let prefix = "NotifyIconGeneratedAumid_";
    if trimmed.len() <= prefix.len() || !trimmed[..prefix.len()].eq_ignore_ascii_case(prefix) {
        return None;
    }
    let id = trimmed[prefix.len()..].trim();
    (!id.is_empty()).then_some(id)
}

fn extract_icon_on_sta(path: String, aumid: Option<String>) -> Option<String> {
    thread::Builder::new()
        .name("lumina-notif-icon-sta".to_string())
        .spawn(move || extract_icon_data_url(&path, aumid.as_deref(), None))
        .ok()?
        .join()
        .ok()?
}

fn load_raster_or_mrt_data_url(raw_path: &str) -> Option<String> {
    let path = Path::new(raw_path);
    let mut chosen: Option<PathBuf> = None;

    if let (Some(parent), Some(stem)) = (
        path.parent(),
        path.file_stem().and_then(|s| s.to_str()),
    ) {
        let stem_lower = stem.to_ascii_lowercase();
        let mut best: Option<(i32, PathBuf)> = None;
        if let Ok(read_dir) = std::fs::read_dir(parent) {
            for entry in read_dir.flatten() {
                let candidate = entry.path();
                if !candidate.is_file() {
                    continue;
                }
                let Some(name_lower) = candidate
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(|s| s.to_ascii_lowercase())
                else {
                    continue;
                };
                if let Some(score) = score_mrt_logo_variant(&name_lower, &stem_lower) {
                    if best.as_ref().is_none_or(|(s, _)| score > *s) {
                        best = Some((score, candidate));
                    }
                }
            }
        }
        chosen = best.map(|(_, p)| p);
    }

    let final_path = chosen.or_else(|| path.is_file().then(|| path.to_path_buf()))?;
    let img = image::open(&final_path).ok()?;
    let resized = if img.width() > 64 || img.height() > 64 {
        img.resize(64, 64, image::imageops::FilterType::Lanczos3)
    } else {
        img
    };
    let rgba = resized.to_rgba8();
    let mut png_buf = Vec::new();
    PngEncoder::new(&mut png_buf)
        .write_image(
            rgba.as_raw(),
            rgba.width(),
            rgba.height(),
            ExtendedColorType::Rgba8,
        )
        .ok()?;
    Some(format!(
        "data:image/png;base64,{}",
        encode_base64(&png_buf)
    ))
}

fn read_app_logo_data_url(app_info: &windows::ApplicationModel::AppInfo) -> Option<String> {
    let display_info = app_info.DisplayInfo().ok()?;
    let stream_ref = display_info
        .GetLogo(Size {
            Width: 64.0,
            Height: 64.0,
        })
        .ok()?;
    let stream = stream_ref.OpenReadAsync().ok()?.get().ok()?;
    let expected_size = stream.Size().ok().map(|s| s as usize).unwrap_or(0);
    if expected_size > MAX_LOGO_BYTES {
        return None;
    }
    let content_type = stream
        .ContentType()
        .map(|h| h.to_string_lossy())
        .unwrap_or_default();
    let input_stream = stream.GetInputStreamAt(0).ok().or_else(|| {
        let _ = stream.Seek(0);
        stream.cast::<IInputStream>().ok()
    })?;
    let reader = DataReader::CreateDataReader(&input_stream).ok()?;
    let _ = reader.SetInputStreamOptions(InputStreamOptions::None);

    let mut bytes = Vec::with_capacity(expected_size.min(64 * 1024));
    loop {
        let remaining = if expected_size > 0 {
            expected_size.saturating_sub(bytes.len())
        } else {
            MAX_LOGO_BYTES.saturating_sub(bytes.len())
        };
        if remaining == 0 || bytes.len() >= MAX_LOGO_BYTES {
            break;
        }
        let to_load = remaining.min(65_536) as u32;
        let loaded = reader.LoadAsync(to_load).ok()?.get().ok()? as usize;
        if loaded == 0 {
            break;
        }
        let start = bytes.len();
        bytes.resize(start + loaded, 0);
        reader.ReadBytes(&mut bytes[start..]).ok()?;
    }

    if bytes.is_empty() {
        return None;
    }
    let mime = detect_image_mime(&bytes, &content_type);
    Some(format!("data:{mime};base64,{}", encode_base64(&bytes)))
}

fn resolve_registry_icon_uri(aumid: &str) -> Option<String> {
    let subkey = format!(r"SOFTWARE\Classes\AppUserModelId\{aumid}");
    let raw_uri = read_reg_sz_value(HKEY_CURRENT_USER, &subkey, "IconUri")
        .or_else(|| read_reg_sz_value(HKEY_LOCAL_MACHINE, &subkey, "IconUri"))?;

    let resolved_uri = if raw_uri.starts_with("@{") {
        load_indirect_string(&raw_uri).unwrap_or(raw_uri)
    } else if raw_uri.len() > 14 && raw_uri[..14].eq_ignore_ascii_case("ms-resource://") {
        let indirect = format!("@{{Windows?{raw_uri}}}");
        load_indirect_string(&indirect)
            .or_else(|| map_ms_resource_to_system_resources(&raw_uri))?
    } else {
        raw_uri
    };

    let local_raw = file_uri_to_windows_path(&resolved_uri).unwrap_or(resolved_uri);
    let expanded = expand_known_folder_and_env(&local_raw);
    if expanded.is_empty() {
        return None;
    }

    let path_for_ext = expanded
        .split_once(',')
        .map(|(p, _)| p.trim())
        .unwrap_or(expanded.as_str());
    let ext = Path::new(path_for_ext)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    match ext.as_str() {
        "ico" | "exe" | "dll" => extract_icon_on_sta(path_for_ext.to_string(), None),
        "png" | "jpg" | "jpeg" | "webp" | "bmp" | "gif" | "" => {
            load_raster_or_mrt_data_url(&expanded)
        }
        _ => load_raster_or_mrt_data_url(&expanded)
            .or_else(|| extract_icon_on_sta(path_for_ext.to_string(), None)),
    }
}

fn resolve_package_path_by_family(pfn: &str) -> Option<String> {
    if pfn.is_empty() {
        return None;
    }
    unsafe {
        let h_pfn = HSTRING::from(pfn);
        let mut count = 0u32;
        let mut buf_len = 0u32;
        let rc = GetPackagesByPackageFamily(&h_pfn, &mut count, None, &mut buf_len, PWSTR::null());
        if rc != ERROR_INSUFFICIENT_BUFFER || count == 0 || buf_len == 0 {
            return None;
        }
        let mut ptrs = vec![PWSTR::null(); count as usize];
        let mut buf = vec![0u16; buf_len as usize];
        let rc2 = GetPackagesByPackageFamily(
            &h_pfn,
            &mut count,
            Some(ptrs.as_mut_ptr()),
            &mut buf_len,
            PWSTR(buf.as_mut_ptr()),
        );
        if rc2 != ERROR_SUCCESS || count == 0 {
            return None;
        }
        for full_name_pwstr in ptrs.iter().take(count as usize) {
            if full_name_pwstr.0.is_null() {
                continue;
            }
            let mut path_len = 0u32;
            let prc = GetPackagePathByFullName(
                PCWSTR(full_name_pwstr.0),
                &mut path_len,
                PWSTR::null(),
            );
            if prc != ERROR_INSUFFICIENT_BUFFER || path_len == 0 {
                continue;
            }
            let mut path_buf = vec![0u16; path_len as usize];
            let prc2 = GetPackagePathByFullName(
                PCWSTR(full_name_pwstr.0),
                &mut path_len,
                PWSTR(path_buf.as_mut_ptr()),
            );
            if prc2 == ERROR_SUCCESS {
                let end = path_buf
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(path_buf.len());
                let pkg_dir = String::from_utf16_lossy(&path_buf[..end])
                    .trim()
                    .to_string();
                if !pkg_dir.is_empty() {
                    return Some(pkg_dir);
                }
            }
        }
    }
    None
}

fn scan_apps_folder_on_sta() -> Vec<InstalledAppEntry> {
    thread::Builder::new()
        .name("lumina-notif-apps-sta".to_string())
        .spawn(scan_apps_folder)
        .ok()
        .and_then(|h| h.join().ok())
        .unwrap_or_default()
}

fn resolve_notification_icon(
    app_info: Option<&windows::ApplicationModel::AppInfo>,
    aumid: &str,
    app_name: &str,
    apps_cache: &mut Option<Vec<InstalledAppEntry>>,
) -> Option<String> {
    let clean_aumid = aumid.trim();
    let clean_name = app_name.trim();

    // Tier 1: WinRT AppDisplayInfo::GetLogo
    if let Some(info) = app_info {
        if let Some(url) = read_app_logo_data_url(info) {
            return Some(url);
        }
    }

    // Tier 2: shell:AppsFolder\<aumid> via STA
    if !clean_aumid.is_empty() {
        if let Some(url) = extract_icon_on_sta(String::new(), Some(clean_aumid.to_string())) {
            return Some(url);
        }
    }

    // Tier 3: Registry AppUserModelId\IconUri (HKCU then HKLM)
    if !clean_aumid.is_empty() {
        if let Some(url) = resolve_registry_icon_uri(clean_aumid) {
            return Some(url);
        }
    }

    // Tier 4: NotifyIconGeneratedAumid_<id> -> NotifyIconSettings\<id>\ExecutablePath
    if let Some(id) = extract_notify_icon_generated_id(clean_aumid) {
        let subkey = format!(r"Control Panel\NotifyIconSettings\{id}");
        if let Some(raw_exe) = read_reg_sz_value(HKEY_CURRENT_USER, &subkey, "ExecutablePath") {
            let exe = expand_known_folder_and_env(&raw_exe);
            if !exe.is_empty() {
                if let Some(url) = extract_icon_on_sta(exe, None) {
                    return Some(url);
                }
            }
        }
    }

    // Tier 5: Direct path / <PFN>!<subId>
    if !clean_aumid.is_empty() {
        if clean_aumid.contains('\\') || clean_aumid.to_ascii_lowercase().ends_with(".exe") {
            let expanded = expand_known_folder_and_env(clean_aumid);
            if !expanded.is_empty() {
                if let Some(url) = extract_icon_on_sta(expanded, None) {
                    return Some(url);
                }
            }
        } else if let Some((pfn, _)) = clean_aumid.split_once('!') {
            let pfn_clean = pfn.trim();
            if let Some(pkg_dir) = resolve_package_path_by_family(pfn_clean) {
                let manifest_hint = format!(r"{}\AppxManifest.xml", pkg_dir.trim_end_matches('\\'));
                if let Some(url) = try_appx_manifest_logo(&manifest_hint) {
                    return Some(url);
                }
            }
        }
    }

    // Tier 6: Fallback by app_name against cached scan_apps_folder()
    if !clean_name.is_empty() && !clean_name.eq_ignore_ascii_case("Windows") {
        let table = apps_cache.get_or_insert_with(scan_apps_folder_on_sta);
        let needle = clean_name.to_ascii_lowercase();
        if let Some(entry) = table
            .iter()
            .find(|e| e.name.trim().eq_ignore_ascii_case(clean_name) && e.icon_data_url.is_some())
        {
            return entry.icon_data_url.clone();
        }
        if needle.len() >= 4 {
            if let Some(entry) = table.iter().find(|e| {
                if e.icon_data_url.is_none() {
                    return false;
                }
                let en = e.name.trim().to_ascii_lowercase();
                en.len() >= 4 && (en.starts_with(&needle) || needle.starts_with(&en))
            }) {
                return entry.icon_data_url.clone();
            }
        }
    }

    None
}

fn fetch_notifications(
    listener: &UserNotificationListener,
    logo_cache: &mut HashMap<String, CachedLogo>,
    apps_cache: &mut Option<Vec<InstalledAppEntry>>,
) -> Option<Vec<NotificationItemDto>> {
    let list = listener
        .GetNotificationsAsync(NotificationKinds::Toast)
        .ok()?
        .get()
        .ok()?;
    let count = list.Size().ok()?;
    let toast_binding_name = KnownNotificationBindings::ToastGeneric().ok();
    let now = Instant::now();

    let mut items = Vec::with_capacity(count as usize);
    for i in 0..count {
        let Ok(user_notif) = list.GetAt(i) else {
            continue;
        };
        let Ok(id) = user_notif.Id() else {
            continue;
        };
        let timestamp_ms = user_notif
            .CreationTime()
            .map(|dt| winrt_datetime_to_unix_ms(dt.UniversalTime))
            .unwrap_or(0);

        let app_info_opt = user_notif.AppInfo().ok();
        let (app_name, aumid) = match app_info_opt.as_ref() {
            Some(info) => {
                let aumid = info
                    .AppUserModelId()
                    .map(|h| h.to_string_lossy())
                    .unwrap_or_default();
                let name = info
                    .DisplayInfo()
                    .and_then(|d| d.DisplayName())
                    .map(|h| h.to_string_lossy().trim().to_string())
                    .unwrap_or_else(|_| aumid.clone());
                (name, aumid)
            }
            None => ("Windows".to_string(), String::new()),
        };

        let icon_data_url = match logo_cache_key(&aumid, &app_name) {
            Some(key) => {
                let prev_attempts = if let Some(cached) = logo_cache.get(&key) {
                    if !cached.should_retry(now) {
                        Some(Err(cached.url.clone()))
                    } else {
                        Some(Ok(cached.attempts))
                    }
                } else {
                    None
                };
                match prev_attempts {
                    Some(Err(cached_url)) => cached_url,
                    Some(Ok(attempts)) => {
                        let loaded = resolve_notification_icon(
                            app_info_opt.as_ref(),
                            &aumid,
                            &app_name,
                            apps_cache,
                        );
                        let entry = match &loaded {
                            Some(url) => CachedLogo::resolved(url.clone()),
                            None => CachedLogo::missing(now, attempts),
                        };
                        logo_cache.insert(key, entry);
                        loaded
                    }
                    None => {
                        let loaded = resolve_notification_icon(
                            app_info_opt.as_ref(),
                            &aumid,
                            &app_name,
                            apps_cache,
                        );
                        let entry = match &loaded {
                            Some(url) => CachedLogo::resolved(url.clone()),
                            None => CachedLogo::missing(now, 0),
                        };
                        logo_cache.insert(key, entry);
                        loaded
                    }
                }
            }
            None => None,
        };

        let mut title = String::new();
        let mut body = String::new();
        if let (Ok(notif), Some(b_name)) = (user_notif.Notification(), toast_binding_name.as_ref()) {
            if let Ok(visual) = notif.Visual() {
                if let Ok(binding) = visual.GetBinding(b_name) {
                    if let Ok(texts) = binding.GetTextElements() {
                        let t_count = texts.Size().unwrap_or(0);
                        for t_idx in 0..t_count {
                            if let Ok(el) = texts.GetAt(t_idx) {
                                let txt = el
                                    .Text()
                                    .map(|h| h.to_string_lossy().trim().to_string())
                                    .unwrap_or_default();
                                if txt.is_empty() {
                                    continue;
                                }
                                if title.is_empty() {
                                    title = txt;
                                } else if body.is_empty() {
                                    body = txt;
                                } else {
                                    body.push(' ');
                                    body.push_str(&txt);
                                }
                            }
                        }
                    }
                }
            }
        }

        if title.is_empty() && body.is_empty() {
            continue;
        }

        items.push(NotificationItemDto {
            id,
            app_name,
            aumid,
            title,
            body,
            icon_data_url,
            timestamp_ms,
        });
    }

    items.sort_by(|a, b| {
        b.timestamp_ms
            .cmp(&a.timestamp_ms)
            .then_with(|| b.id.cmp(&a.id))
    });
    items.truncate(MAX_ITEMS);
    Some(items)
}

fn notifications_dir() -> Option<PathBuf> {
    let local_app_data = std::env::var_os("LOCALAPPDATA")?;
    let path = PathBuf::from(local_app_data)
        .join("Microsoft")
        .join("Windows")
        .join("Notifications");
    path.exists().then_some(path)
}

fn open_watch_dir(dir: &Path) -> Option<HandleGuard> {
    let h_dir = HSTRING::from(dir.as_os_str());
    let handle = unsafe {
        CreateFileW(
            &h_dir,
            FILE_LIST_DIRECTORY.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
            None,
        )
        .ok()?
    };
    Some(HandleGuard(handle))
}

pub(crate) fn filter_and_prune_dismissed(
    items: Vec<NotificationItemDto>,
    dismissed: &mut HashSet<u32>,
) -> Vec<NotificationItemDto> {
    let live_ids: HashSet<u32> = items.iter().map(|i| i.id).collect();
    dismissed.retain(|id| live_ids.contains(id));
    items
        .into_iter()
        .filter(|i| !dismissed.contains(&i.id))
        .collect()
}

pub(crate) fn bring_window_to_foreground(hwnd_raw: isize) {
    let hwnd = HWND(hwnd_raw as *mut c_void);
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        let _ = AllowSetForegroundWindow(ASFW_ANY);
        let fg = GetForegroundWindow();
        let cur_tid = GetCurrentThreadId();
        let fg_tid = if !fg.0.is_null() {
            GetWindowThreadProcessId(fg, None)
        } else {
            0
        };
        let target_tid = GetWindowThreadProcessId(hwnd, None);
        let attached_fg = fg_tid != 0
            && fg_tid != cur_tid
            && AttachThreadInput(cur_tid, fg_tid, true).as_bool();
        let attached_target = target_tid != 0
            && target_tid != cur_tid
            && target_tid != fg_tid
            && AttachThreadInput(cur_tid, target_tid, true).as_bool();
        let _ = BringWindowToTop(hwnd);
        let _ = SetForegroundWindow(hwnd);
        if attached_target {
            let _ = AttachThreadInput(cur_tid, target_tid, false);
        }
        if attached_fg {
            let _ = AttachThreadInput(cur_tid, fg_tid, false);
        }
    }
}

pub fn open_notification_app(
    aumid: &str,
    app_name: &str,
    installed_apps: &[InstalledAppEntry],
) -> Result<(), String> {
    let aumid = aumid.trim();
    let app_name = app_name.trim();

    // Tier 1: Focus already-running visible window (never minimize).
    let running = enumerate_visible_windows(None);
    let aumid_lower = aumid.to_ascii_lowercase();
    let matched_hwnd = if !aumid.is_empty() {
        running
            .iter()
            .find(|w| {
                w.aumid
                    .as_deref()
                    .is_some_and(|wa| !wa.trim().is_empty() && wa.trim().eq_ignore_ascii_case(aumid))
            })
            .or_else(|| {
                running.iter().find(|w| {
                    let exe_key = normalize_app_key(&w.exe_path);
                    let fname = exe_file_name_lower(&w.exe_path);
                    (!exe_key.is_empty() && aumid_lower == exe_key)
                        || (!fname.is_empty()
                            && (aumid_lower == fname
                                || aumid_lower.ends_with(&format!("\\{fname}"))
                                || aumid_lower.ends_with(&format!("/{fname}"))
                                || aumid_lower.ends_with(&format!(".{fname}"))))
                })
            })
            .or_else(|| {
                if app_name.is_empty() || app_name.eq_ignore_ascii_case("Windows") {
                    None
                } else {
                    running
                        .iter()
                        .find(|w| friendly_app_name(&w.exe_path, &w.title).eq_ignore_ascii_case(app_name))
                }
            })
            .map(|w| w.hwnd)
    } else if !app_name.is_empty() && !app_name.eq_ignore_ascii_case("Windows") {
        running
            .iter()
            .find(|w| friendly_app_name(&w.exe_path, &w.title).eq_ignore_ascii_case(app_name))
            .map(|w| w.hwnd)
    } else {
        None
    };

    if let Some(hwnd) = matched_hwnd {
        bring_window_to_foreground(hwnd);
        return Ok(());
    }

    // Tier 2: Direct file path.
    if !aumid.is_empty() && Path::new(aumid).exists() {
        return launch_path(aumid);
    }

    // Tier 3: Installed apps exact AUMID / shell:AppsFolder\{aumid}.
    if !aumid.is_empty() {
        let apps_folder_target = format!(r"shell:AppsFolder\{aumid}");
        if let Some(entry) = installed_apps
            .iter()
            .find(|e| e.target_path.trim().eq_ignore_ascii_case(&apps_folder_target))
        {
            if launch_path(&entry.target_path).is_ok() {
                return Ok(());
            }
        }
        if launch_path(&apps_folder_target).is_ok() {
            return Ok(());
        }
    }

    // Tier 4: Fallback by app_name in installed_apps (or scan_apps_folder_on_sta if empty).
    if !app_name.is_empty() && !app_name.eq_ignore_ascii_case("Windows") {
        let scanned;
        let table: &[InstalledAppEntry] = if installed_apps.is_empty() {
            scanned = scan_apps_folder_on_sta();
            &scanned
        } else {
            installed_apps
        };
        let needle = app_name.to_ascii_lowercase();
        if let Some(entry) = table
            .iter()
            .find(|e| e.name.trim().eq_ignore_ascii_case(app_name))
        {
            if launch_path(&entry.target_path).is_ok() {
                return Ok(());
            }
        }
        if needle.len() >= 4 {
            if let Some(entry) = table.iter().find(|e| {
                let en = e.name.trim().to_ascii_lowercase();
                en.len() >= 4 && (en.starts_with(&needle) || needle.starts_with(&en))
            }) {
                if launch_path(&entry.target_path).is_ok() {
                    return Ok(());
                }
            }
        }
    }

    Err("No se pudo abrir la aplicación de la notificación.".to_string())
}

pub struct NotificationsController {
    app: AppHandle,
    lock_path: PathBuf,
    dnd_last_written_at: Arc<Mutex<Option<Instant>>>,
    state: Arc<RwLock<NotificationsStateDto>>,
    dismissed_ids: Arc<Mutex<HashSet<u32>>>,
    config: Arc<Mutex<NotifConfig>>,
    wake_event: Arc<HandleGuard>,
}

impl NotificationsController {
    pub fn new(
        app: AppHandle,
        app_data_dir: PathBuf,
        settings: Arc<SettingsStore>,
        enabled: bool,
        _suppress_toasts: bool,
    ) -> Arc<Self> {
        let _ = std::fs::create_dir_all(&app_data_dir);
        let lock_path = app_data_dir.join(DND_LOCKFILE_NAME);

        // Recover Quiet Hours profile left over by legacy builds (<= v2.8.0).
        if lock_path.exists() {
            let _ = restore_quiet_hours_from_lockfile(&lock_path);
        }

        // Mirror Windows 11's actual Do Not Disturb state on startup.
        let initial_dnd = get_windows_dnd_state().unwrap_or_else(|| settings.get().dnd_enabled);
        {
            let mut cur = settings.get();
            if cur.dnd_enabled != initial_dnd {
                cur.dnd_enabled = initial_dnd;
                if let Ok(saved) = settings.update(cur) {
                    let _ = app.emit("settings:changed", &saved);
                }
            }
        }

        let state = Arc::new(RwLock::new(NotificationsStateDto {
            suppress_active: initial_dnd,
            ..NotificationsStateDto::default()
        }));
        let dismissed_ids = Arc::new(Mutex::new(HashSet::new()));
        let config = Arc::new(Mutex::new(NotifConfig {
            enabled,
            shutdown: false,
        }));
        let dnd_last_written_at: Arc<Mutex<Option<Instant>>> = Arc::new(Mutex::new(None));
        let wake_handle = unsafe { CreateEventW(None, false, false, None) }
            .unwrap_or(HANDLE::default());
        let wake_event = Arc::new(HandleGuard(wake_handle));

        let app_bg = app.clone();
        let lock_path_bg = lock_path.clone();
        let settings_bg = Arc::clone(&settings);
        let dnd_written_bg = Arc::clone(&dnd_last_written_at);
        let state_bg = Arc::clone(&state);
        let dismissed_bg = Arc::clone(&dismissed_ids);
        let config_bg = Arc::clone(&config);
        let wake_bg = Arc::clone(&wake_event);

        let _ = thread::Builder::new()
            .name("lumina-notifications".to_string())
            .spawn(move || {
                let _com = ComMtaGuard::enter();
                let mut logo_cache: HashMap<String, CachedLogo> = HashMap::new();
                let mut apps_cache: Option<Vec<InstalledAppEntry>> = None;
                let mut seen_ids: HashSet<u32> = HashSet::new();
                let mut has_initial_snapshot = false;
                let mut requested_access_once = false;
                let mut suppress_active = initial_dnd;
                let mut last_dnd_poll = Instant::now();

                let dir_guard = notifications_dir().and_then(|p| open_watch_dir(&p));
                let dir_event = unsafe { CreateEventW(None, true, false, None) }
                    .ok()
                    .map(HandleGuard);
                let mut watch_buf = vec![0u8; 4096];
                let mut overlapped = OVERLAPPED::default();
                let mut watch_pending = false;

                loop {
                    let (cfg_enabled, cfg_shutdown) = {
                        let g = config_bg.lock().unwrap_or_else(|e| e.into_inner());
                        (g.enabled, g.shutdown)
                    };
                    if cfg_shutdown {
                        break;
                    }

                    // Bidirectionally mirror external Windows 11 Do Not Disturb toggles.
                    let in_write_grace = dnd_written_bg
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .is_some_and(|ts| ts.elapsed() < DND_WRITE_GRACE);
                    if !in_write_grace && last_dnd_poll.elapsed() >= DND_POLL_INTERVAL {
                        last_dnd_poll = Instant::now();
                        if let Some(os_dnd) = get_windows_dnd_state() {
                            suppress_active = os_dnd;
                            let mut cur = settings_bg.get();
                            if cur.dnd_enabled != os_dnd {
                                cur.dnd_enabled = os_dnd;
                                if let Ok(saved) = settings_bg.update(cur) {
                                    let _ = app_bg.emit("settings:changed", &saved);
                                }
                            }
                        }
                    } else if in_write_grace {
                        suppress_active = settings_bg.get().dnd_enabled;
                    }

                    let mut access_str = "unspecified".to_string();
                    let mut next_items: Vec<NotificationItemDto> = Vec::new();
                    let mut latest_new: Option<NotificationItemDto> = None;

                    if cfg_enabled {
                        if let Ok(listener) = UserNotificationListener::Current() {
                            let mut status = listener
                                .GetAccessStatus()
                                .unwrap_or(UserNotificationListenerAccessStatus::Unspecified);
                            if status == UserNotificationListenerAccessStatus::Unspecified
                                && !requested_access_once
                            {
                                requested_access_once = true;
                                if let Ok(op) = listener.RequestAccessAsync() {
                                    if let Ok(new_status) = op.get() {
                                        status = new_status;
                                    }
                                }
                            }
                            access_str = access_status_to_str(status).to_string();

                            if status == UserNotificationListenerAccessStatus::Allowed {
                                if let Some(raw_items) = fetch_notifications(
                                    &listener,
                                    &mut logo_cache,
                                    &mut apps_cache,
                                ) {
                                    let items = {
                                        let mut d =
                                            dismissed_bg.lock().unwrap_or_else(|e| e.into_inner());
                                        filter_and_prune_dismissed(raw_items, &mut d)
                                    };
                                    if !has_initial_snapshot {
                                        has_initial_snapshot = true;
                                        for item in &items {
                                            seen_ids.insert(item.id);
                                        }
                                    } else {
                                        for item in &items {
                                            if !seen_ids.contains(&item.id) {
                                                latest_new = Some(item.clone());
                                                break;
                                            }
                                        }
                                        for item in &items {
                                            seen_ids.insert(item.id);
                                        }
                                    }
                                    next_items = items;
                                }
                            }
                        }
                    }

                    let next_state = NotificationsStateDto {
                        access_status: access_str,
                        items: next_items,
                        latest_new,
                        suppress_active,
                    };
                    let changed = {
                        let mut g = state_bg.write().unwrap_or_else(|e| e.into_inner());
                        if *g != next_state {
                            *g = next_state.clone();
                            true
                        } else {
                            false
                        }
                    };
                    if changed {
                        let _ = app_bg.emit("notifications:changed", next_state);
                    }

                    // Arm ReadDirectoryChangesW if available.
                    if let (Some(ref dg), Some(ref de)) = (&dir_guard, &dir_event) {
                        if !watch_pending {
                            unsafe {
                                let _ = ResetEvent(de.0);
                            }
                            overlapped = OVERLAPPED::default();
                            overlapped.hEvent = de.0;
                            let res = unsafe {
                                ReadDirectoryChangesW(
                                    dg.0,
                                    watch_buf.as_mut_ptr() as *mut c_void,
                                    watch_buf.len() as u32,
                                    true,
                                    FILE_NOTIFY_CHANGE_FILE_NAME
                                        | FILE_NOTIFY_CHANGE_LAST_WRITE
                                        | FILE_NOTIFY_CHANGE_SIZE,
                                    None,
                                    Some(&mut overlapped),
                                    None,
                                )
                            };
                            match res {
                                Ok(()) => watch_pending = true,
                                Err(e) if e.code().0 == HR_ERROR_IO_PENDING => {
                                    watch_pending = true;
                                }
                                Err(_) => watch_pending = false,
                            }
                        }
                    }

                    // Wait for directory change, explicit wake, or 4s fallback poll.
                    if watch_pending {
                        if let (Some(ref dg), Some(ref de)) = (&dir_guard, &dir_event) {
                            let handles = [wake_bg.0, de.0];
                            let wait = unsafe {
                                WaitForMultipleObjects(&handles, false, POLL_FALLBACK_MS)
                            };
                            if wait == WAIT_OBJECT_0 {
                                // Explicit wake (config change / shutdown).
                                continue;
                            } else if wait.0 == WAIT_OBJECT_0.0 + 1 {
                                let mut bytes = 0u32;
                                let _ = unsafe {
                                    GetOverlappedResult(dg.0, &overlapped, &mut bytes, false)
                                };
                                watch_pending = false;
                                thread::sleep(Duration::from_millis(DEBOUNCE_MS));
                            }
                        }
                    } else if !wake_bg.0.is_invalid() {
                        let handles = [wake_bg.0];
                        let _ = unsafe {
                            WaitForMultipleObjects(&handles, false, POLL_FALLBACK_MS)
                        };
                    } else {
                        thread::sleep(Duration::from_millis(POLL_FALLBACK_MS as u64));
                    }
                }

                if watch_pending {
                    if let Some(ref dg) = dir_guard {
                        unsafe {
                            let _ = CancelIoEx(dg.0, Some(&overlapped));
                        }
                    }
                }
                if lock_path_bg.exists() {
                    let _ = restore_quiet_hours_from_lockfile(&lock_path_bg);
                }
            });

        Arc::new(Self {
            app,
            lock_path,
            dnd_last_written_at,
            state,
            dismissed_ids,
            config,
            wake_event,
        })
    }

    pub fn set_dnd(&self, enabled: bool) -> Result<bool, String> {
        let applied = set_windows_dnd_state(enabled)?;
        *self
            .dnd_last_written_at
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
        let next = {
            let mut g = self.state.write().unwrap_or_else(|e| e.into_inner());
            if g.suppress_active == applied {
                None
            } else {
                g.suppress_active = applied;
                Some(g.clone())
            }
        };
        if let Some(dto) = next {
            let _ = self.app.emit("notifications:changed", dto);
        }
        self.signal_wake();
        Ok(applied)
    }

    pub fn get_state(&self) -> NotificationsStateDto {
        self.state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn set_config(&self, enabled: bool, _suppress_toasts: bool) {
        {
            let mut g = self.config.lock().unwrap_or_else(|e| e.into_inner());
            g.enabled = enabled;
        }
        self.signal_wake();
    }

    pub fn dismiss(&self, id: u32) -> NotificationsStateDto {
        self.dismissed_ids
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id);
        let next = {
            let mut g = self.state.write().unwrap_or_else(|e| e.into_inner());
            g.items.retain(|item| item.id != id);
            if g.latest_new.as_ref().map(|n| n.id) == Some(id) {
                g.latest_new = None;
            }
            g.clone()
        };
        let _ = self.app.emit("notifications:changed", next.clone());

        let wake = Arc::clone(&self.wake_event);
        let _ = thread::Builder::new()
            .name("lumina-notif-dismiss".to_string())
            .spawn(move || {
                let _com = ComMtaGuard::enter();
                if let Ok(listener) = UserNotificationListener::Current() {
                    let _ = listener.RemoveNotification(id);
                }
                thread::sleep(Duration::from_millis(180));
                if !wake.0.is_invalid() {
                    unsafe {
                        let _ = SetEvent(wake.0);
                    }
                }
            });
        next
    }

    pub fn clear_all(&self) -> NotificationsStateDto {
        let (ids, next) = {
            let mut g = self.state.write().unwrap_or_else(|e| e.into_inner());
            let ids: Vec<u32> = g.items.iter().map(|i| i.id).collect();
            g.items.clear();
            g.latest_new = None;
            (ids, g.clone())
        };
        {
            let mut d = self
                .dismissed_ids
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            for &id in &ids {
                d.insert(id);
            }
        }
        let _ = self.app.emit("notifications:changed", next.clone());

        let dismissed = Arc::clone(&self.dismissed_ids);
        let wake = Arc::clone(&self.wake_event);
        let _ = thread::Builder::new()
            .name("lumina-notif-clear".to_string())
            .spawn(move || {
                let _com = ComMtaGuard::enter();
                let mut all_ids: HashSet<u32> = ids.into_iter().collect();
                if let Ok(listener) = UserNotificationListener::Current() {
                    if let Ok(op) = listener.GetNotificationsAsync(NotificationKinds::Toast) {
                        if let Ok(list) = op.get() {
                            let count = list.Size().unwrap_or(0);
                            let mut extra_ids = Vec::new();
                            for i in 0..count {
                                if let Ok(un) = list.GetAt(i) {
                                    if let Ok(id) = un.Id() {
                                        if all_ids.insert(id) {
                                            extra_ids.push(id);
                                        }
                                    }
                                }
                            }
                            if !extra_ids.is_empty() {
                                let mut d = dismissed.lock().unwrap_or_else(|e| e.into_inner());
                                for id in extra_ids {
                                    d.insert(id);
                                }
                            }
                        }
                    }
                    let _ = listener.ClearNotifications();
                    for id in all_ids {
                        let _ = listener.RemoveNotification(id);
                    }
                }
                thread::sleep(Duration::from_millis(220));
                if !wake.0.is_invalid() {
                    unsafe {
                        let _ = SetEvent(wake.0);
                    }
                }
            });
        next
    }

    pub fn restore_quiet_hours_now(&self) {
        if self.lock_path.exists() {
            let _ = restore_quiet_hours_from_lockfile(&self.lock_path);
        }
    }

    pub fn shutdown(&self) {
        {
            let mut g = self.config.lock().unwrap_or_else(|e| e.into_inner());
            g.shutdown = true;
        }
        self.restore_quiet_hours_now();
        self.signal_wake();
    }

    fn signal_wake(&self) {
        if !self.wake_event.0.is_invalid() {
            unsafe {
                let _ = SetEvent(self.wake_event.0);
            }
        }
    }
}

impl Drop for NotificationsController {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_winrt_datetime_to_unix_ms() {
        // 2026-12-23T00:00:00Z = 1797984000s
        let ticks = WINDOWS_TO_UNIX_EPOCH_TICKS + 1_797_984_000_i64 * 10_000_000;
        assert_eq!(winrt_datetime_to_unix_ms(ticks), 1_797_984_000_000);
        assert_eq!(winrt_datetime_to_unix_ms(0), 0);
    }

    #[test]
    fn extracts_notify_icon_generated_aumid_id() {
        assert_eq!(
            extract_notify_icon_generated_id("NotifyIconGeneratedAumid_1234567890"),
            Some("1234567890")
        );
        assert_eq!(
            extract_notify_icon_generated_id("notifyicongeneratedaumid_abc"),
            Some("abc")
        );
        assert_eq!(
            extract_notify_icon_generated_id("NotifyIconGeneratedAumid_"),
            None
        );
        assert_eq!(
            extract_notify_icon_generated_id("Microsoft.Windows.Explorer"),
            None
        );
    }

    #[test]
    fn maps_ms_resource_and_file_uris() {
        assert_eq!(
            map_ms_resource_to_system_resources(
                "ms-resource://Windows.Defender.SecurityCenter/Files/Assets/WindowsSecurityIcon.png"
            )
            .as_deref(),
            Some(r"C:\Windows\SystemResources\Windows.Defender.SecurityCenter\Assets\WindowsSecurityIcon.png")
        );
        assert_eq!(
            map_ms_resource_to_system_resources(
                "ms-resource://Pkg/files/Sub/My%20Icon.png"
            )
            .as_deref(),
            Some(r"C:\Windows\SystemResources\Pkg\Sub\My Icon.png")
        );
        assert!(map_ms_resource_to_system_resources("ms-resource://Pkg/Files/../secret").is_none());
        assert!(map_ms_resource_to_system_resources("http://example.com/a.png").is_none());

        assert_eq!(
            file_uri_to_windows_path("file:///C:/Program%20Files/App/icon.png").as_deref(),
            Some(r"C:\Program Files\App\icon.png")
        );
        assert_eq!(
            file_uri_to_windows_path("FILE:///C:/Icons/test.ico#frag").as_deref(),
            Some(r"C:\Icons\test.ico")
        );
        assert!(file_uri_to_windows_path("C:\\Icons\\test.ico").is_none());
    }

    #[test]
    fn negative_logo_cache_respects_ttl_and_max_retries() {
        let t0 = Instant::now();
        let pos = CachedLogo::resolved("data:image/png;base64,AAAA".to_string());
        assert!(!pos.should_retry(t0 + Duration::from_secs(3600)));

        let miss1 = CachedLogo::missing(t0, 0);
        assert_eq!(miss1.attempts, 1);
        assert!(!miss1.should_retry(t0 + Duration::from_secs(59)));
        assert!(miss1.should_retry(t0 + Duration::from_secs(60)));

        let miss2 = CachedLogo::missing(t0 + Duration::from_secs(60), miss1.attempts);
        assert_eq!(miss2.attempts, 2);
        assert!(miss2.should_retry(t0 + Duration::from_secs(120)));

        let miss3 = CachedLogo::missing(t0 + Duration::from_secs(120), miss2.attempts);
        assert_eq!(miss3.attempts, 3);
        assert!(!miss3.should_retry(t0 + Duration::from_secs(9999)));

        assert_eq!(
            logo_cache_key("  Chrome.App  ", "Chrome").as_deref(),
            Some("chrome.app")
        );
        assert_eq!(
            logo_cache_key("", "  Windows Update ").as_deref(),
            Some("name:windows update")
        );
        assert_eq!(logo_cache_key("  ", "  "), None);
    }

    #[test]
    fn filter_and_prune_dismissed_hides_active_and_prunes_deleted() {
        let make_item = |id: u32| NotificationItemDto {
            id,
            app_name: "Test".to_string(),
            aumid: "test.app".to_string(),
            title: format!("t{id}"),
            body: String::new(),
            icon_data_url: None,
            timestamp_ms: id as u64,
        };

        let mut dismissed: HashSet<u32> = [2, 3, 99].into_iter().collect();
        let raw = vec![make_item(1), make_item(2), make_item(4)];
        let filtered = filter_and_prune_dismissed(raw, &mut dismissed);

        // IDs 3 and 99 are no longer returned by Windows, so they are pruned.
        assert_eq!(dismissed, [2].into_iter().collect::<HashSet<u32>>());
        // ID 2 is still returned by Windows, so it stays hidden.
        let visible_ids: Vec<u32> = filtered.into_iter().map(|i| i.id).collect();
        assert_eq!(visible_ids, vec![1, 4]);

        // Once Windows finally removes ID 2, dismissed empties completely.
        let filtered_after = filter_and_prune_dismissed(vec![make_item(1), make_item(4)], &mut dismissed);
        assert!(dismissed.is_empty());
        assert_eq!(
            filtered_after.into_iter().map(|i| i.id).collect::<Vec<_>>(),
            vec![1, 4]
        );
    }

    #[test]
    fn windows_dnd_profile_mapping_and_parsing() {
        assert!(!parse_windows_dnd_profile(""));
        assert!(!parse_windows_dnd_profile("   "));
        assert!(!parse_windows_dnd_profile("Microsoft.QuietHoursProfile.Unrestricted"));
        assert!(!parse_windows_dnd_profile("  microsoft.quiethoursprofile.unrestricted  "));
        assert!(parse_windows_dnd_profile("Microsoft.QuietHoursProfile.PriorityOnly"));
        assert!(parse_windows_dnd_profile("Microsoft.QuietHoursProfile.AlarmsOnly"));

        assert_eq!(
            windows_dnd_profile_for_enabled(true),
            "Microsoft.QuietHoursProfile.PriorityOnly"
        );
        assert_eq!(
            windows_dnd_profile_for_enabled(false),
            "Microsoft.QuietHoursProfile.Unrestricted"
        );
    }
}
