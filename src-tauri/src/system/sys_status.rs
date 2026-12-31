use serde::Serialize;
use std::ffi::c_void;
use std::mem::size_of;
use std::os::windows::process::CommandExt;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::thread;
use std::time::{Duration, Instant};
use windows::core::{s, w, GUID, HSTRING};
use windows::Win32::Foundation::{LocalFree, HANDLE, HLOCAL, HWND};
use windows::Win32::NetworkManagement::WiFi::{
    wlan_intf_opcode_current_connection, wlan_interface_state_connected, WlanCloseHandle,
    WlanEnumInterfaces, WlanFreeMemory, WlanOpenHandle, WlanQueryInterface,
    WLAN_CONNECTION_ATTRIBUTES, WLAN_INTERFACE_INFO_LIST,
};
use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows::Win32::System::Power::{
    GetSystemPowerStatus, PowerGetActiveScheme, PowerReadACValueIndex, PowerReadDCValueIndex,
    PowerSetActiveScheme, PowerWriteACValueIndex, PowerWriteDCValueIndex, SetSuspendState,
    SYSTEM_POWER_STATUS,
};
use windows::Win32::System::Registry::HKEY;
use windows::Win32::System::Shutdown::{
    ExitWindowsEx, LockWorkStation, EWX_LOGOFF, SHTDN_REASON_MAJOR_OTHER,
};
use windows::Win32::UI::Input::KeyboardAndMouse::GetKeyboardLayout;
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindowThreadProcessId, SW_SHOWNORMAL,
};

// SUB_ENERGYSAVER / ESBATTTHRESHOLD
const GUID_ENERGY_SAVER_SUBGROUP: GUID = GUID::from_u128(0xde830923_a562_41af_a086_e3a2c6bad2da);
const GUID_ENERGY_SAVER_BATTERY_THRESHOLD: GUID =
    GUID::from_u128(0xe69653ca_cf7f_4f05_aa73_cb833fa90ad4);

// WNF_PO_ENERGY_SAVER_OVERRIDE (Win11 24H2/25H2: 1 = Force On, 0 = Force Off, 2 = Auto)
const WNF_PO_ENERGY_SAVER_OVERRIDE: u64 = 0x41C6_013D_A3BC_3075;
// WNF_PO_ENERGY_SAVER_STATE (u32: 0x00 = Off, 0x80 = Standard On, 0xF0 = High/Low-Battery On)
const WNF_PO_ENERGY_SAVER_STATE: u64 = 0x41C6_013D_A3BD_C875;
// WNF_PO_ENERGY_SAVER_STATUS_EX ([u32; 2]: active when (words[0] & 0x003F_C000) != 0)
const WNF_PO_ENERGY_SAVER_STATUS_EX: u64 = 0x4184_0B3E_A3BD_F075;

type NtUpdateWnfStateDataFn = unsafe extern "system" fn(
    state_name: *const u64,
    buffer: *const c_void,
    length: u32,
    type_id: *const c_void,
    explicit_scope: *const c_void,
    matching_change_stamp: u32,
    check_stamp: u32,
) -> i32;

type NtQueryWnfStateDataFn = unsafe extern "system" fn(
    state_name: *const u64,
    type_id: *const c_void,
    explicit_scope: *const c_void,
    change_stamp: *mut u32,
    buffer: *mut c_void,
    buffer_size: *mut u32,
) -> i32;

pub(crate) fn energy_saver_wnf_override_value(enabled: bool) -> u32 {
    if enabled { 1 } else { 0 }
}

pub(crate) fn parse_pop_es_state(val: u32) -> bool {
    val != 0
}

pub(crate) fn parse_es_status_ex(word0: u32) -> bool {
    (word0 & 0x003F_C000) != 0
}

fn query_energy_saver_wnf() -> Option<bool> {
    unsafe {
        let Ok(hmod) = GetModuleHandleW(w!("ntdll.dll")) else {
            return None;
        };
        if hmod.is_invalid() {
            return None;
        }
        let proc_addr = GetProcAddress(hmod, s!("NtQueryWnfStateData"))?;
        let query_fn: NtQueryWnfStateDataFn = std::mem::transmute(proc_addr);

        let mut stamp = 0u32;
        let mut val = 0u32;
        let mut len = size_of::<u32>() as u32;
        let state_name: u64 = WNF_PO_ENERGY_SAVER_STATE;
        let status = query_fn(
            &state_name,
            std::ptr::null(),
            std::ptr::null(),
            &mut stamp,
            &mut val as *mut u32 as *mut c_void,
            &mut len,
        );
        if status >= 0 && len >= size_of::<u32>() as u32 {
            return Some(parse_pop_es_state(val));
        }

        let mut words = [0u32; 2];
        let mut ex_len = size_of::<[u32; 2]>() as u32;
        let ex_state_name: u64 = WNF_PO_ENERGY_SAVER_STATUS_EX;
        let ex_status = query_fn(
            &ex_state_name,
            std::ptr::null(),
            std::ptr::null(),
            &mut stamp,
            words.as_mut_ptr() as *mut c_void,
            &mut ex_len,
        );
        if ex_status >= 0 && ex_len >= size_of::<u32>() as u32 {
            return Some(parse_es_status_ex(words[0]));
        }

        None
    }
}

fn publish_energy_saver_wnf(enabled: bool) -> bool {
    unsafe {
        let Ok(hmod) = GetModuleHandleW(w!("ntdll.dll")) else {
            return false;
        };
        if hmod.is_invalid() {
            return false;
        }
        let Some(proc_addr) = GetProcAddress(hmod, s!("NtUpdateWnfStateData")) else {
            return false;
        };
        let update_fn: NtUpdateWnfStateDataFn = std::mem::transmute(proc_addr);
        let state_name: u64 = WNF_PO_ENERGY_SAVER_OVERRIDE;
        let val: u32 = energy_saver_wnf_override_value(enabled);
        let status = update_fn(
            &state_name,
            &val as *const u32 as *const c_void,
            size_of::<u32>() as u32,
            std::ptr::null(),
            std::ptr::null(),
            0,
            0,
        );
        status >= 0
    }
}

fn sync_prev_if_stale(
    local_seq: &mut u64,
    current_seq: u64,
    prev: &mut SystemStatusDto,
    read_latest: impl FnOnce() -> SystemStatusDto,
) -> bool {
    if current_seq != *local_seq {
        *local_seq = current_seq;
        *prev = read_latest();
        true
    } else {
        false
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemStatusDto {
    pub keyboard_layout: String,
    pub has_battery: bool,
    pub battery_pct: u8,
    pub battery_charging: bool,
    pub energy_saver_on: bool,
    pub wifi_connected: bool,
    pub wifi_ssid: String,
    pub wifi_signal: u32,
    pub wifi_quality_label: String,
}

impl Default for SystemStatusDto {
    fn default() -> Self {
        Self {
            keyboard_layout: "ES".to_string(),
            has_battery: false,
            battery_pct: 100,
            battery_charging: false,
            energy_saver_on: false,
            wifi_connected: false,
            wifi_ssid: String::new(),
            wifi_signal: 0,
            wifi_quality_label: "Desconectado".to_string(),
        }
    }
}

pub fn lang_id_to_code(lang_id: u16) -> &'static str {
    match lang_id & 0x03FF {
        0x09 => "EN",
        0x0A => "ES",
        0x0C => "FR",
        0x07 => "DE",
        0x16 => "PT",
        0x10 => "IT",
        0x11 => "JA",
        0x12 => "KO",
        0x04 => "ZH",
        0x19 => "RU",
        0x13 => "NL",
        0x15 => "PL",
        _ => "US",
    }
}

pub fn wifi_quality_label(connected: bool, signal: u32) -> &'static str {
    if !connected {
        "Desconectado"
    } else if signal >= 75 {
        "Señal fuerte"
    } else if signal >= 45 {
        "Señal media"
    } else {
        "Señal débil"
    }
}

fn read_keyboard_layout() -> String {
    unsafe {
        let fg = GetForegroundWindow();
        let tid = if !fg.0.is_null() {
            GetWindowThreadProcessId(fg, None)
        } else {
            0
        };
        let hkl = GetKeyboardLayout(tid);
        let lang_id = (hkl.0 as usize & 0xFFFF) as u16;
        if lang_id == 0 {
            "ES".to_string()
        } else {
            lang_id_to_code(lang_id).to_string()
        }
    }
}

fn read_battery_status() -> (bool, u8, bool, bool) {
    let wnf_es = query_energy_saver_wnf();
    unsafe {
        let mut st = SYSTEM_POWER_STATUS::default();
        if GetSystemPowerStatus(&mut st).is_ok() {
            let has_battery = (st.BatteryFlag & 128) == 0 && st.BatteryLifePercent <= 100;
            let pct = st.BatteryLifePercent.min(100);
            let charging = st.ACLineStatus == 1;
            let energy_saver_on = wnf_es.unwrap_or(st.SystemStatusFlag != 0);
            (has_battery, pct, charging, energy_saver_on)
        } else {
            (false, 100, false, wnf_es.unwrap_or(false))
        }
    }
}

struct LocalFreeGuard(*mut GUID);

impl Drop for LocalFreeGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = LocalFree(HLOCAL(self.0 as *mut c_void));
            }
        }
    }
}

fn read_wifi_status() -> (bool, String, u32) {
    unsafe {
        let mut neg_ver = 0u32;
        let mut handle = HANDLE::default();
        if WlanOpenHandle(2, None, &mut neg_ver, &mut handle) != 0 || handle.is_invalid() {
            return (false, String::new(), 0);
        }

        let mut list_ptr: *mut WLAN_INTERFACE_INFO_LIST = std::ptr::null_mut();
        let enum_res = WlanEnumInterfaces(handle, None, &mut list_ptr);
        if enum_res != 0 || list_ptr.is_null() {
            let _ = WlanCloseHandle(handle, None);
            return (false, String::new(), 0);
        }

        let mut connected = false;
        let mut ssid = String::new();
        let mut signal = 0u32;

        let count = (*list_ptr).dwNumberOfItems as usize;
        let infos = std::slice::from_raw_parts((*list_ptr).InterfaceInfo.as_ptr(), count);
        for info in infos {
            if info.isState != wlan_interface_state_connected {
                continue;
            }
            let mut data_size = 0u32;
            let mut data_ptr: *mut c_void = std::ptr::null_mut();
            let q_res = WlanQueryInterface(
                handle,
                &info.InterfaceGuid,
                wlan_intf_opcode_current_connection,
                None,
                &mut data_size,
                &mut data_ptr,
                None,
            );
            if q_res == 0
                && !data_ptr.is_null()
                && (data_size as usize) >= size_of::<WLAN_CONNECTION_ATTRIBUTES>()
            {
                let attrs = &*(data_ptr as *const WLAN_CONNECTION_ATTRIBUTES);
                let dot11 = &attrs.wlanAssociationAttributes.dot11Ssid;
                let len = (dot11.uSSIDLength as usize).min(dot11.ucSSID.len());
                ssid = String::from_utf8_lossy(&dot11.ucSSID[..len]).to_string();
                signal = attrs.wlanAssociationAttributes.wlanSignalQuality.min(100);
                connected = true;
                WlanFreeMemory(data_ptr);
                break;
            }
            if !data_ptr.is_null() {
                WlanFreeMemory(data_ptr);
            }
        }

        WlanFreeMemory(list_ptr as *const _);
        let _ = WlanCloseHandle(handle, None);
        (connected, ssid, signal)
    }
}

pub fn read_system_status() -> SystemStatusDto {
    let keyboard_layout = read_keyboard_layout();
    let (has_battery, battery_pct, battery_charging, energy_saver_on) = read_battery_status();
    let (wifi_connected, wifi_ssid, wifi_signal) = read_wifi_status();
    let wifi_quality_label = wifi_quality_label(wifi_connected, wifi_signal).to_string();

    SystemStatusDto {
        keyboard_layout,
        has_battery,
        battery_pct,
        battery_charging,
        energy_saver_on,
        wifi_connected,
        wifi_ssid,
        wifi_signal,
        wifi_quality_label,
    }
}

pub fn trigger_power_action(action: &str) -> Result<(), String> {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    match action {
        "lock" => unsafe {
            LockWorkStation().map_err(|e| format!("LockWorkStation failed: {e:?}"))
        },
        "sleep" => {
            let ok = unsafe { SetSuspendState(false, false, false) };
            if ok.into() {
                Ok(())
            } else {
                Err("SetSuspendState failed".to_string())
            }
        }
        "signout" => unsafe {
            ExitWindowsEx(EWX_LOGOFF, SHTDN_REASON_MAJOR_OTHER)
                .map_err(|e| format!("ExitWindowsEx failed: {e:?}"))
        },
        "restart" => Command::new("shutdown")
            .args(["/r", "/t", "0"])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Restart failed: {e}")),
        "shutdown" => Command::new("shutdown")
            .args(["/s", "/t", "0"])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Shutdown failed: {e}")),
        other => Err(format!("Unsupported power action: {other}")),
    }
}

pub fn is_allowed_system_uri(uri: &str) -> bool {
    matches!(
        uri,
        "ms-screenclip:"
            | "ms-availablenetworks:"
            | "ms-settings:network-wifi"
            | "ms-settings:bluetooth"
            | "ms-settings:privacy-location"
            | "ms-settings:privacy-notifications"
            | "ms-settings:sound"
            | "ms-phone:"
            | "ms-settings:"
    )
}

pub fn open_system_uri(uri: &str) -> Result<(), String> {
    if !is_allowed_system_uri(uri) {
        return Err(format!("Disallowed system URI: {uri}"));
    }
    let h_uri = HSTRING::from(uri);
    let res = unsafe {
        ShellExecuteW(
            HWND::default(),
            w!("open"),
            &h_uri,
            None,
            None,
            SW_SHOWNORMAL,
        )
    };
    if (res.0 as isize) > 32 {
        Ok(())
    } else {
        Err(format!("ShellExecuteW failed for {uri}: {:?}", res.0))
    }
}

pub struct SystemStatusController {
    latest: Arc<RwLock<SystemStatusDto>>,
    sync_seq: Arc<AtomicU64>,
    paused: Arc<AtomicBool>,
    power_saver: Arc<AtomicBool>,
    saved_es_thresholds: Arc<Mutex<Option<(u32, u32)>>>,
    on_change: Option<Arc<dyn Fn(SystemStatusDto) + Send + Sync>>,
}

impl SystemStatusController {
    pub fn new(on_change: Option<Box<dyn Fn(SystemStatusDto) + Send + Sync>>) -> Arc<Self> {
        let initial = read_system_status();
        let latest = Arc::new(RwLock::new(initial.clone()));
        let sync_seq = Arc::new(AtomicU64::new(0));
        let paused = Arc::new(AtomicBool::new(false));
        let power_saver = Arc::new(AtomicBool::new(false));
        let saved_es_thresholds = Arc::new(Mutex::new(None));
        let on_change_arc: Option<Arc<dyn Fn(SystemStatusDto) + Send + Sync>> =
            on_change.map(Arc::from);
        let latest_bg = Arc::clone(&latest);
        let sync_seq_bg = Arc::clone(&sync_seq);
        let paused_bg = Arc::clone(&paused);
        let power_saver_bg = Arc::clone(&power_saver);
        let on_change_bg = on_change_arc.clone();

        thread::Builder::new()
            .name("sys-status-watcher".to_string())
            .spawn(move || {
                let mut prev = initial;
                let mut local_seq = 0u64;
                let mut last_full = Instant::now();
                loop {
                    let ps = power_saver_bg.load(Ordering::Relaxed);
                    let sleep_ms = if ps { 2000 } else { 1000 };
                    let full_interval = if ps {
                        Duration::from_secs(5)
                    } else {
                        Duration::from_secs(3)
                    };
                    thread::sleep(Duration::from_millis(sleep_ms));
                    if paused_bg.load(Ordering::Relaxed) {
                        continue;
                    }
                    let current_seq = sync_seq_bg.load(Ordering::Acquire);
                    sync_prev_if_stale(&mut local_seq, current_seq, &mut prev, || {
                        latest_bg.read().unwrap_or_else(|e| e.into_inner()).clone()
                    });
                    let next = if last_full.elapsed() >= full_interval {
                        last_full = Instant::now();
                        read_system_status()
                    } else {
                        let mut partial = prev.clone();
                        partial.keyboard_layout = read_keyboard_layout();
                        partial
                    };

                    if next != prev {
                        prev = next.clone();
                        *latest_bg.write().unwrap_or_else(|e| e.into_inner()) = next.clone();
                        if let Some(cb) = on_change_bg.as_ref() {
                            cb(next);
                        }
                    }
                }
            })
            .expect("Failed to spawn sys-status-watcher thread");

        Arc::new(Self {
            latest,
            sync_seq,
            paused,
            power_saver,
            saved_es_thresholds,
            on_change: on_change_arc,
        })
    }

    fn apply_energy_saver_threshold_fallback(&self, enabled: bool) -> Result<(), String> {
        let (has_battery, battery_pct, _, _) = read_battery_status();

        unsafe {
            let mut scheme_ptr: *mut GUID = std::ptr::null_mut();
            let err = PowerGetActiveScheme(HKEY::default(), &mut scheme_ptr);
            if err.0 != 0 || scheme_ptr.is_null() {
                return Err(format!("PowerGetActiveScheme failed: {}", err.0));
            }
            let _scheme_guard = LocalFreeGuard(scheme_ptr);

            if enabled {
                let mut saved = self
                    .saved_es_thresholds
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if saved.is_none() {
                    let mut dc_val = 30u32;
                    let mut ac_val = 0u32;
                    let r_dc = PowerReadDCValueIndex(
                        HKEY::default(),
                        Some(scheme_ptr),
                        Some(&GUID_ENERGY_SAVER_SUBGROUP),
                        Some(&GUID_ENERGY_SAVER_BATTERY_THRESHOLD),
                        &mut dc_val,
                    );
                    let r_ac = PowerReadACValueIndex(
                        HKEY::default(),
                        Some(scheme_ptr),
                        Some(&GUID_ENERGY_SAVER_SUBGROUP),
                        Some(&GUID_ENERGY_SAVER_BATTERY_THRESHOLD),
                        &mut ac_val,
                    );
                    if r_dc == 0 && r_ac.0 == 0 {
                        *saved = Some((dc_val.min(100), ac_val.min(100)));
                    } else {
                        *saved = Some((30, 0));
                    }
                }

                let w_dc = PowerWriteDCValueIndex(
                    HKEY::default(),
                    scheme_ptr,
                    Some(&GUID_ENERGY_SAVER_SUBGROUP),
                    Some(&GUID_ENERGY_SAVER_BATTERY_THRESHOLD),
                    100,
                );
                if w_dc != 0 {
                    return Err(format!("PowerWriteDCValueIndex failed: {w_dc}"));
                }
                let w_ac = PowerWriteACValueIndex(
                    HKEY::default(),
                    scheme_ptr,
                    Some(&GUID_ENERGY_SAVER_SUBGROUP),
                    Some(&GUID_ENERGY_SAVER_BATTERY_THRESHOLD),
                    100,
                );
                if w_ac.0 != 0 {
                    return Err(format!("PowerWriteACValueIndex failed: {}", w_ac.0));
                }
            } else {
                let (saved_dc, _saved_ac) = self
                    .saved_es_thresholds
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take()
                    .unwrap_or((30, 0));
                let target_dc = if has_battery && (battery_pct as u32) <= saved_dc {
                    0
                } else {
                    saved_dc.min(100)
                };

                let w_dc = PowerWriteDCValueIndex(
                    HKEY::default(),
                    scheme_ptr,
                    Some(&GUID_ENERGY_SAVER_SUBGROUP),
                    Some(&GUID_ENERGY_SAVER_BATTERY_THRESHOLD),
                    target_dc,
                );
                if w_dc != 0 {
                    return Err(format!("PowerWriteDCValueIndex failed: {w_dc}"));
                }
                let w_ac = PowerWriteACValueIndex(
                    HKEY::default(),
                    scheme_ptr,
                    Some(&GUID_ENERGY_SAVER_SUBGROUP),
                    Some(&GUID_ENERGY_SAVER_BATTERY_THRESHOLD),
                    0,
                );
                if w_ac.0 != 0 {
                    return Err(format!("PowerWriteACValueIndex failed: {}", w_ac.0));
                }
            }

            let apply = PowerSetActiveScheme(HKEY::default(), Some(scheme_ptr));
            if apply.0 != 0 {
                return Err(format!("PowerSetActiveScheme failed: {}", apply.0));
            }
        }
        Ok(())
    }

    pub fn set_energy_saver(&self, enabled: bool) -> Result<bool, String> {
        if !publish_energy_saver_wnf(enabled) {
            self.apply_energy_saver_threshold_fallback(enabled)?;
        }

        let mut actual_on = read_battery_status().3;
        for _ in 0..12 {
            if actual_on == enabled {
                break;
            }
            thread::sleep(Duration::from_millis(20));
            actual_on = read_battery_status().3;
        }

        let next = {
            let mut guard = self.latest.write().unwrap_or_else(|e| e.into_inner());
            guard.energy_saver_on = actual_on;
            guard.clone()
        };
        self.sync_seq.fetch_add(1, Ordering::Release);
        if let Some(cb) = self.on_change.as_ref() {
            cb(next);
        }
        Ok(actual_on)
    }

    pub fn set_keyboard_layout_immediate(&self, code: String) {
        let normalized: String = code
            .trim()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .take(4)
            .collect::<String>()
            .to_ascii_uppercase();
        if normalized.len() < 2 {
            return;
        }
        let updated = {
            let mut guard = self.latest.write().unwrap_or_else(|e| e.into_inner());
            if guard.keyboard_layout == normalized {
                None
            } else {
                guard.keyboard_layout = normalized;
                Some(guard.clone())
            }
        };
        if let Some(next) = updated {
            self.sync_seq.fetch_add(1, Ordering::Release);
            if let Some(cb) = self.on_change.as_ref() {
                cb(next);
            }
        }
    }

    pub fn set_paused(&self, paused: bool) {
        self.paused.store(paused, Ordering::Relaxed);
    }

    pub fn set_power_saver(&self, enabled: bool) {
        self.power_saver.store(enabled, Ordering::Relaxed);
    }

    pub fn get_latest(&self) -> SystemStatusDto {
        self.latest
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn probe_once() -> SystemStatusDto {
        read_system_status()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lang_id_maps_common_layouts() {
        assert_eq!(lang_id_to_code(0x0409), "EN");
        assert_eq!(lang_id_to_code(0x080A), "ES");
        assert_eq!(lang_id_to_code(0x040C), "FR");
        assert_eq!(lang_id_to_code(0x0407), "DE");
        assert_eq!(lang_id_to_code(0x0411), "JA");
    }

    #[test]
    fn system_uri_allowlist_blocks_arbitrary_schemes() {
        assert!(is_allowed_system_uri("ms-screenclip:"));
        assert!(is_allowed_system_uri("ms-availablenetworks:"));
        assert!(is_allowed_system_uri("ms-settings:bluetooth"));
        assert!(is_allowed_system_uri("ms-settings:privacy-location"));
        assert!(is_allowed_system_uri("ms-settings:privacy-notifications"));
        assert!(is_allowed_system_uri("ms-settings:sound"));
        assert!(!is_allowed_system_uri("cmd.exe"));
        assert!(!is_allowed_system_uri("https://example.com"));
    }

    #[test]
    fn wifi_quality_label_thresholds_hold() {
        assert_eq!(wifi_quality_label(false, 90), "Desconectado");
        assert_eq!(wifi_quality_label(true, 88), "Señal fuerte");
        assert_eq!(wifi_quality_label(true, 55), "Señal media");
        assert_eq!(wifi_quality_label(true, 20), "Señal débil");
    }

    #[test]
    fn sync_seq_refreshes_prev_before_partial_update() {
        let mut local_seq = 1u64;
        let mut prev = SystemStatusDto {
            keyboard_layout: "ES".to_string(),
            energy_saver_on: false,
            ..Default::default()
        };
        let mut latest = prev.clone();

        // Same sequence -> no refresh.
        let mut read_called = false;
        let synced_same = sync_prev_if_stale(&mut local_seq, 1, &mut prev, || {
            read_called = true;
            latest.clone()
        });
        assert!(!synced_same);
        assert!(!read_called);
        assert_eq!(local_seq, 1);

        // External energy_saver_on change increments sync_seq.
        latest.energy_saver_on = true;
        let current_seq = 2u64;
        let synced_changed = sync_prev_if_stale(&mut local_seq, current_seq, &mut prev, || {
            latest.clone()
        });
        assert!(synced_changed);
        assert_eq!(local_seq, 2);
        assert!(prev.energy_saver_on);

        // Subsequent partial keyboard layout poll keeps energy_saver_on = true.
        let mut partial = prev.clone();
        partial.keyboard_layout = "EN".to_string();
        assert!(partial.energy_saver_on);
        assert_eq!(partial.keyboard_layout, "EN");
    }

    #[test]
    fn energy_saver_wnf_override_maps_force_on_and_off() {
        assert_eq!(energy_saver_wnf_override_value(true), 1);
        assert_eq!(energy_saver_wnf_override_value(false), 0);
    }

    #[test]
    fn parse_pop_es_state_recognizes_off_standard_and_high() {
        assert!(!parse_pop_es_state(0x00));
        assert!(parse_pop_es_state(0x80));
        assert!(parse_pop_es_state(0xF0));
    }

    #[test]
    fn parse_es_status_ex_masks_active_bits() {
        assert!(!parse_es_status_ex(0x0000_0001));
        assert!(parse_es_status_ex(0x0020_0001));
        assert!(parse_es_status_ex(0x003C_0001));
    }
}
