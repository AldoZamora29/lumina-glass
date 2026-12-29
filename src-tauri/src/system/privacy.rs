use serde::Serialize;
use std::collections::HashSet;
use windows::core::{Interface, HSTRING, PWSTR};
use windows::Win32::Foundation::ERROR_SUCCESS;
use windows::Win32::Media::Audio::{
    eCapture, eConsole, AudioSessionStateActive, IAudioSessionControl2, IAudioSessionManager2,
    IMMDeviceEnumerator, MMDeviceEnumerator,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
};
use windows::Win32::System::Registry::{
    RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
    REG_QWORD, REG_VALUE_TYPE,
};

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PrivacyStateDto {
    pub mic_active: bool,
    pub cam_active: bool,
    pub mic_apps: Vec<String>,
    pub cam_apps: Vec<String>,
    pub mic_muted: bool,
}

const CONSENT_MIC_KEY: &str =
    r"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone";
const CONSENT_CAM_KEY: &str =
    r"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\webcam";

/// Formats a Windows CapabilityAccessManager registry subkey name into a concise human-readable
/// application name.
///
/// - `NonPackaged` keys use `#` as path separators (e.g. `C:#Program Files#Discord#Discord.exe`).
/// - Packaged UWP keys use `<PackageFamilyName>_<PublisherId>` (e.g. `Microsoft.WindowsCamera_8wekyb3d8bbwe`).
pub fn format_capability_app_name(raw_key: &str) -> String {
    let trimmed = raw_key.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    if trimmed.contains('#') {
        let last = trimmed
            .rsplit('#')
            .find(|seg| !seg.trim().is_empty())
            .unwrap_or(trimmed)
            .trim();
        let stripped = last
            .strip_suffix(".exe")
            .or_else(|| last.strip_suffix(".EXE"))
            .or_else(|| {
                let lower = last.to_ascii_lowercase();
                if lower.ends_with(".exe") && last.len() > 4 {
                    Some(&last[..last.len() - 4])
                } else {
                    None
                }
            })
            .unwrap_or(last)
            .trim();
        return if stripped.is_empty() {
            trimmed.to_string()
        } else {
            stripped.to_string()
        };
    }

    let without_pub = match trimmed.rsplit_once('_') {
        Some((prefix, suffix)) if !prefix.is_empty() && !suffix.is_empty() => prefix,
        _ => trimmed,
    };

    let without_ms = without_pub
        .strip_prefix("Microsoft.")
        .or_else(|| without_pub.strip_prefix("microsoft."))
        .unwrap_or(without_pub)
        .trim();

    if without_ms.is_empty() {
        without_pub.to_string()
    } else {
        without_ms.to_string()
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

unsafe fn read_reg_qword(key: HKEY, value_name: &str) -> Option<u64> {
    let h_name = HSTRING::from(value_name);
    let mut val_type = REG_VALUE_TYPE(0);
    let mut buf = [0u8; 8];
    let mut size = buf.len() as u32;
    let res = RegQueryValueExW(
        key,
        &h_name,
        None,
        Some(&mut val_type),
        Some(buf.as_mut_ptr()),
        Some(&mut size),
    );
    if res != ERROR_SUCCESS || val_type != REG_QWORD || size != 8 {
        return None;
    }
    Some(u64::from_le_bytes(buf))
}

unsafe fn is_entry_active(key: HKEY) -> bool {
    let start = read_reg_qword(key, "LastUsedTimeStart").unwrap_or(0);
    let stop = read_reg_qword(key, "LastUsedTimeStop").unwrap_or(0);
    start > 0 && stop == 0
}

unsafe fn scan_consent_subkey(root: HKEY, sub_path: &str, out: &mut Vec<String>, seen: &mut HashSet<String>) {
    let mut key = HKEY::default();
    let h_sub = HSTRING::from(sub_path);
    if RegOpenKeyExW(root, &h_sub, 0, KEY_READ, &mut key) != ERROR_SUCCESS {
        return;
    }
    let _guard = RegKeyGuard(key);

    let mut idx = 0u32;
    let mut name_buf = [0u16; 512];
    loop {
        let mut name_len = name_buf.len() as u32;
        let res = RegEnumKeyExW(
            key,
            idx,
            PWSTR(name_buf.as_mut_ptr()),
            &mut name_len,
            None,
            PWSTR::null(),
            None,
            None,
        );
        if res != ERROR_SUCCESS {
            break;
        }
        idx += 1;

        let child_name = String::from_utf16_lossy(&name_buf[..name_len as usize]);
        if child_name.eq_ignore_ascii_case("NonPackaged") {
            let nested = format!(r"{sub_path}\{child_name}");
            scan_consent_subkey(root, &nested, out, seen);
            continue;
        }

        let mut child_key = HKEY::default();
        let h_child = HSTRING::from(child_name.as_str());
        if RegOpenKeyExW(key, &h_child, 0, KEY_READ, &mut child_key) != ERROR_SUCCESS {
            continue;
        }
        let _child_guard = RegKeyGuard(child_key);

        if is_entry_active(child_key) {
            let friendly = format_capability_app_name(&child_name);
            if !friendly.is_empty() && seen.insert(friendly.to_ascii_lowercase()) {
                out.push(friendly);
            }
        }
    }
}

fn scan_consent_store(sub_path: &str) -> Vec<String> {
    let mut apps = Vec::new();
    let mut seen = HashSet::new();
    unsafe {
        scan_consent_subkey(HKEY_CURRENT_USER, sub_path, &mut apps, &mut seen);
    }
    apps.sort_by_key(|a| a.to_ascii_lowercase());
    apps
}

fn fallback_query_active_capture_sessions() -> Vec<String> {
    let mut apps = Vec::new();
    let mut seen = HashSet::new();
    let self_pid = std::process::id();

    unsafe {
        let init_hr = CoInitializeEx(None, COINIT_MULTITHREADED);
        let should_uninit = init_hr.is_ok();

        let result = (|| -> windows::core::Result<()> {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let device = enumerator.GetDefaultAudioEndpoint(eCapture, eConsole)?;
            let mgr: IAudioSessionManager2 = device.Activate(CLSCTX_ALL, None)?;
            let sessions = mgr.GetSessionEnumerator()?;
            let count = sessions.GetCount()?;

            for i in 0..count {
                let Ok(ctrl) = sessions.GetSession(i) else {
                    continue;
                };
                if ctrl.GetState().ok() != Some(AudioSessionStateActive) {
                    continue;
                }
                let Ok(ctrl2) = ctrl.cast::<IAudioSessionControl2>() else {
                    continue;
                };
                let Ok(pid) = ctrl2.GetProcessId() else {
                    continue;
                };
                if pid == 0 || pid == self_pid {
                    continue;
                }

                let exe_path =
                    crate::dock::windows_enum::query_process_exe_path(pid).unwrap_or_default();
                let name = if !exe_path.is_empty() {
                    crate::dock::windows_enum::friendly_app_name(&exe_path, "")
                } else {
                    format!("App {pid}")
                };

                if !name.is_empty() && seen.insert(name.to_ascii_lowercase()) {
                    apps.push(name);
                }
            }
            Ok(())
        })();

        let _ = result;
        if should_uninit {
            CoUninitialize();
        }
    }

    apps.sort_by_key(|a| a.to_ascii_lowercase());
    apps
}

pub fn query_privacy_state(mic_muted: bool) -> PrivacyStateDto {
    let mut mic_apps = scan_consent_store(CONSENT_MIC_KEY);
    if mic_apps.is_empty() {
        mic_apps = fallback_query_active_capture_sessions();
    }
    let cam_apps = scan_consent_store(CONSENT_CAM_KEY);

    PrivacyStateDto {
        mic_active: !mic_apps.is_empty(),
        cam_active: !cam_apps.is_empty(),
        mic_apps,
        cam_apps,
        mic_muted,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_capability_app_name_handles_non_packaged_paths() {
        assert_eq!(
            format_capability_app_name("C:#Program Files#Discord#Discord.exe"),
            "Discord"
        );
        assert_eq!(
            format_capability_app_name("C:#Users#alex#AppData#Local#Zoom#bin#Zoom.EXE"),
            "Zoom"
        );
        assert_eq!(format_capability_app_name("C:#Apps#ObsStudio.Exe"), "ObsStudio");
    }

    #[test]
    fn format_capability_app_name_handles_uwp_package_names() {
        assert_eq!(
            format_capability_app_name("Microsoft.WindowsCamera_8wekyb3d8bbwe"),
            "WindowsCamera"
        );
        assert_eq!(
            format_capability_app_name("Microsoft.SkypeApp_kzf8qxf38zg5c"),
            "SkypeApp"
        );
        assert_eq!(
            format_capability_app_name("5319275A.WhatsAppDesktop_cv1g1gvanyjgm"),
            "5319275A.WhatsAppDesktop"
        );
        assert_eq!(format_capability_app_name("   "), "");
    }
}
