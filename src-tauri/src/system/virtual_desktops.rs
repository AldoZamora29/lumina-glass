use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use windows::core::{w, PCWSTR};
use windows::Win32::System::Registry::{
    RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ, REG_BINARY,
    REG_SZ, REG_VALUE_TYPE,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP,
    VIRTUAL_KEY, VK_LCONTROL, VK_LEFT, VK_LWIN, VK_RIGHT,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VirtualDesktopStateDto {
    pub current_index: usize,
    pub total_count: usize,
    pub current_name: String,
    pub available: bool,
}

impl Default for VirtualDesktopStateDto {
    fn default() -> Self {
        Self {
            current_index: 1,
            total_count: 1,
            current_name: String::new(),
            available: false,
        }
    }
}

pub fn parse_virtual_desktop_guids(bytes: &[u8]) -> Vec<[u8; 16]> {
    bytes
        .chunks_exact(16)
        .map(|chunk| {
            let mut guid = [0u8; 16];
            guid.copy_from_slice(chunk);
            guid
        })
        .collect()
}

/// Formats a little-endian Windows binary GUID into `{XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX}`.
pub fn format_guid_braced(raw: &[u8; 16]) -> String {
    let d1 = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]);
    let d2 = u16::from_le_bytes([raw[4], raw[5]]);
    let d3 = u16::from_le_bytes([raw[6], raw[7]]);
    format!(
        "{{{d1:08X}-{d2:04X}-{d3:04X}-{:02X}{:02X}-{:02X}{:02X}{:02X}{:02X}{:02X}{:02X}}}",
        raw[8], raw[9], raw[10], raw[11], raw[12], raw[13], raw[14], raw[15]
    )
}

pub fn compute_virtual_desktop_state(
    all_ids_bytes: Option<&[u8]>,
    current_id_bytes: Option<&[u8]>,
    name_lookup: impl Fn(&str) -> String,
) -> VirtualDesktopStateDto {
    let Some(ids_raw) = all_ids_bytes else {
        return VirtualDesktopStateDto::default();
    };
    let ids = parse_virtual_desktop_guids(ids_raw);
    if ids.is_empty() {
        return VirtualDesktopStateDto::default();
    }
    let Some(cur_raw) = current_id_bytes.filter(|b| b.len() >= 16) else {
        return VirtualDesktopStateDto {
            current_index: 1,
            total_count: ids.len(),
            current_name: String::new(),
            available: false,
        };
    };
    let mut cur_guid = [0u8; 16];
    cur_guid.copy_from_slice(&cur_raw[..16]);

    let Some(pos) = ids.iter().position(|g| g == &cur_guid) else {
        return VirtualDesktopStateDto {
            current_index: 1,
            total_count: ids.len(),
            current_name: String::new(),
            available: false,
        };
    };
    let guid_str = format_guid_braced(&cur_guid);
    let current_name = name_lookup(&guid_str);
    VirtualDesktopStateDto {
        current_index: pos + 1,
        total_count: ids.len(),
        current_name,
        available: true,
    }
}

pub fn compute_switch_steps(current_index: usize, total_count: usize, target_index: usize) -> i32 {
    if total_count <= 1 {
        return 0;
    }
    let cur = current_index.clamp(1, total_count) as i32;
    let tgt = target_index.clamp(1, total_count) as i32;
    (tgt - cur).clamp(-8, 8)
}

fn read_reg_binary(hkey: HKEY, value_name: PCWSTR) -> Option<Vec<u8>> {
    let mut val_type = REG_VALUE_TYPE(0);
    let mut len = 0u32;
    let probe = unsafe {
        RegQueryValueExW(
            hkey,
            value_name,
            None,
            Some(&mut val_type),
            None,
            Some(&mut len),
        )
    };
    if probe.is_err() || val_type != REG_BINARY || len == 0 || len > 16 * 1024 {
        return None;
    }
    let mut buf = vec![0u8; len as usize];
    let res = unsafe {
        RegQueryValueExW(
            hkey,
            value_name,
            None,
            Some(&mut val_type),
            Some(buf.as_mut_ptr()),
            Some(&mut len),
        )
    };
    if res.is_ok() {
        buf.truncate(len as usize);
        Some(buf)
    } else {
        None
    }
}

fn read_desktop_name(guid_braced: &str) -> String {
    let subkey = format!(
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\VirtualDesktops\Desktops\{guid_braced}"
    );
    let subkey_w: Vec<u16> = subkey.encode_utf16().chain(std::iter::once(0)).collect();
    let mut hkey = HKEY::default();
    let open = unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey_w.as_ptr()),
            0,
            KEY_READ,
            &mut hkey,
        )
    };
    if open.is_err() {
        return String::new();
    }
    let mut val_type = REG_VALUE_TYPE(0);
    let mut len = 0u32;
    let name = if unsafe {
        RegQueryValueExW(hkey, w!("Name"), None, Some(&mut val_type), None, Some(&mut len))
    }
    .is_ok()
        && val_type == REG_SZ
        && (2..=512).contains(&len)
    {
        let mut buf = vec![0u8; len as usize];
        if unsafe {
            RegQueryValueExW(
                hkey,
                w!("Name"),
                None,
                Some(&mut val_type),
                Some(buf.as_mut_ptr()),
                Some(&mut len),
            )
        }
        .is_ok()
        {
            let u16s: Vec<u16> = buf
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            let end = u16s.iter().position(|&c| c == 0).unwrap_or(u16s.len());
            String::from_utf16_lossy(&u16s[..end]).trim().to_string()
        } else {
            String::new()
        }
    } else {
        String::new()
    };
    unsafe {
        let _ = RegCloseKey(hkey);
    }
    name
}

pub fn query_virtual_desktop_state() -> VirtualDesktopStateDto {
    let mut hkey = HKEY::default();
    let open = unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            w!(r"Software\Microsoft\Windows\CurrentVersion\Explorer\VirtualDesktops"),
            0,
            KEY_READ,
            &mut hkey,
        )
    };
    if open.is_err() {
        return VirtualDesktopStateDto::default();
    }
    let all_ids = read_reg_binary(hkey, w!("VirtualDesktopIDs"));
    let cur_id = read_reg_binary(hkey, w!("CurrentVirtualDesktop"));
    unsafe {
        let _ = RegCloseKey(hkey);
    }
    compute_virtual_desktop_state(all_ids.as_deref(), cur_id.as_deref(), read_desktop_name)
}

fn make_key_input(vk: VIRTUAL_KEY, key_up: bool, extended: bool) -> INPUT {
    let mut flags = KEYEVENTF_EXTENDEDKEY;
    if !extended {
        flags = Default::default();
    }
    if key_up {
        flags |= KEYEVENTF_KEYUP;
    }
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn send_virtual_desktop_step(direction: i32) {
    let arrow = if direction >= 0 { VK_RIGHT } else { VK_LEFT };
    let inputs = [
        make_key_input(VK_LCONTROL, false, false),
        make_key_input(VK_LWIN, false, true),
        make_key_input(arrow, false, true),
        make_key_input(arrow, true, true),
        make_key_input(VK_LWIN, true, true),
        make_key_input(VK_LCONTROL, true, false),
    ];
    unsafe {
        let _ = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
    }
}

pub struct VirtualDesktopController {
    latest: Arc<RwLock<VirtualDesktopStateDto>>,
    shutdown_flag: Arc<AtomicBool>,
}

impl VirtualDesktopController {
    pub fn new(app: AppHandle) -> Arc<Self> {
        let initial = query_virtual_desktop_state();
        let latest = Arc::new(RwLock::new(initial.clone()));
        let shutdown_flag = Arc::new(AtomicBool::new(false));

        let latest_worker = Arc::clone(&latest);
        let shutdown_worker = Arc::clone(&shutdown_flag);
        let _ = thread::Builder::new()
            .name("lumina-vdesktop-watcher".to_string())
            .spawn(move || {
                let mut prev = initial;
                while !shutdown_worker.load(Ordering::Acquire) {
                    thread::sleep(Duration::from_millis(220));
                    if shutdown_worker.load(Ordering::Acquire) {
                        break;
                    }
                    let next = query_virtual_desktop_state();
                    let switched = next.available
                        && ((prev.available && next.current_index != prev.current_index)
                            || (next.total_count > 1 && next.total_count != prev.total_count));
                    let changed = next != prev;
                    prev = next.clone();
                    if changed {
                        *latest_worker.write().unwrap_or_else(|e| e.into_inner()) = next.clone();
                    }
                    if switched {
                        let _ = app.emit("live:virtual-desktop", next);
                    }
                }
            });

        Arc::new(Self {
            latest,
            shutdown_flag,
        })
    }

    pub fn get_state(&self) -> VirtualDesktopStateDto {
        self.latest
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn switch_by_delta(&self, delta: i32) -> Result<VirtualDesktopStateDto, String> {
        let clamped = delta.clamp(-8, 8);
        if clamped == 0 {
            return Ok(self.get_state());
        }
        let dir = if clamped > 0 { 1 } else { -1 };
        let steps = clamped.unsigned_abs();
        for i in 0..steps {
            send_virtual_desktop_step(dir);
            if i + 1 < steps {
                thread::sleep(Duration::from_millis(35));
            }
        }
        thread::sleep(Duration::from_millis(90));
        let next = query_virtual_desktop_state();
        *self.latest.write().unwrap_or_else(|e| e.into_inner()) = next.clone();
        Ok(next)
    }

    pub fn shutdown(&self) {
        self.shutdown_flag.store(true, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_guids_and_formats_braced_windows_guid() {
        let g1: [u8; 16] = [
            0xA3, 0x47, 0x51, 0x11, 0x60, 0xDD, 0x1C, 0x48, 0x81, 0xE6, 0x5F, 0x29, 0x31, 0x0A,
            0x0B, 0x73,
        ];
        assert_eq!(
            format_guid_braced(&g1),
            "{115147A3-DD60-481C-81E6-5F29310A0B73}"
        );

        let g2: [u8; 16] = [0x11; 16];
        let mut combined = Vec::new();
        combined.extend_from_slice(&g1);
        combined.extend_from_slice(&g2);
        combined.push(0xFF); // trailing partial byte ignored cleanly

        let parsed = parse_virtual_desktop_guids(&combined);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0], g1);
        assert_eq!(parsed[1], g2);
    }

    #[test]
    fn computes_state_and_handles_missing_registry_fallback() {
        let g1: [u8; 16] = [1; 16];
        let g2: [u8; 16] = [2; 16];
        let mut all = Vec::new();
        all.extend_from_slice(&g1);
        all.extend_from_slice(&g2);

        let st = compute_virtual_desktop_state(Some(&all), Some(&g2), |_| "Work".to_string());
        assert!(st.available);
        assert_eq!(st.current_index, 2);
        assert_eq!(st.total_count, 2);
        assert_eq!(st.current_name, "Work");

        let fallback = compute_virtual_desktop_state(None, None, |_| String::new());
        assert!(!fallback.available);
        assert_eq!(fallback.current_index, 1);
        assert_eq!(fallback.total_count, 1);
    }

    #[test]
    fn computes_switch_steps_with_clamping() {
        assert_eq!(compute_switch_steps(1, 4, 3), 2);
        assert_eq!(compute_switch_steps(4, 4, 1), -3);
        assert_eq!(compute_switch_steps(1, 1, 5), 0);
        assert_eq!(compute_switch_steps(2, 20, 15), 8);
    }
}
