use crate::system::bt_audio::{
    read_audio_container_maps, set_bluetooth_device_connected_on_mta, BtAudioEndpointWatcher,
};
use crate::system::logger::log_warn;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::Emitter;
use windows::core::{implement, Error, IInspectable, Interface, GUID, HSTRING, PCWSTR};
use windows::Devices::Enumeration::{
    DeviceInformation, DeviceInformationKind, DeviceInformationUpdate, DeviceWatcher,
};
use windows::Devices::Radios::{Radio, RadioAccessStatus, RadioKind, RadioState};
use windows::Foundation::Collections::{IIterable, IIterable_Impl, IIterator, IIterator_Impl};
use windows::Foundation::{
    AsyncOperationCompletedHandler, AsyncStatus, EventRegistrationToken, IAsyncOperation,
    IPropertyValue, TypedEventHandler,
};
use windows::Win32::Foundation::{E_BOUNDS, HANDLE, S_FALSE, S_OK};
use windows::Win32::NetworkManagement::WiFi::{
    dot11_BSS_type_infrastructure, wlan_connection_mode_profile, WlanCloseHandle, WlanConnect,
    WlanDisconnect, WlanEnumInterfaces, WlanFreeMemory, WlanGetAvailableNetworkList,
    WlanGetProfileList, WlanOpenHandle, WlanScan, WlanSetProfile, DOT11_AUTH_ALGORITHM,
    DOT11_AUTH_ALGO_80211_OPEN, DOT11_AUTH_ALGO_RSNA, DOT11_AUTH_ALGO_RSNA_PSK,
    DOT11_AUTH_ALGO_WPA, DOT11_AUTH_ALGO_WPA3_SAE, WLAN_AVAILABLE_NETWORK,
    WLAN_AVAILABLE_NETWORK_CONNECTED, WLAN_AVAILABLE_NETWORK_HAS_PROFILE,
    WLAN_AVAILABLE_NETWORK_LIST, WLAN_CONNECTION_PARAMETERS, WLAN_INTERFACE_INFO_LIST,
    WLAN_PROFILE_INFO_LIST, WLAN_PROFILE_USER,
};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

// Must include IssueInquiry:=False so Windows returns paired endpoints from cache (~12-35ms)
// instead of running an active RF discovery scan that stalls for 30+ seconds.
const BT_AEP_AQS_FILTER: &str = r#"System.Devices.DevObjectType:=5 AND (System.Devices.Aep.ProtocolId:="{e0cbf06c-cd8b-4647-bb8a-263b43f0f974}" OR System.Devices.Aep.ProtocolId:="{bb7bb05e-5972-42b5-94fc-76eaa7084d49}") AND (System.Devices.Aep.IsPaired:=System.StructuredQueryType.Boolean#True OR System.Devices.Aep.Bluetooth.IssueInquiry:=System.StructuredQueryType.Boolean#False)"#;
const BT_AEP_PROPS: [&str; 5] = [
    "System.Devices.Aep.ContainerId",
    "System.Devices.Aep.IsConnected",
    "System.Devices.Aep.IsPresent",
    "System.Devices.Aep.IsPaired",
    "System.Devices.Aep.Category",
];
const BT_TOGGLE_GRACE: Duration = Duration::from_secs(5);
const BT_RECENT_CONNECT_BATTERY_WINDOW: Duration = Duration::from_secs(8);
const BT_WATCHER_DEBOUNCE_MS: u64 = 350;
const BT_AUDIO_WATCHER_DEBOUNCE_MS: u64 = 250;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WifiNetworkDto {
    pub ssid: String,
    pub signal: u32,
    pub secured: bool,
    pub connected: bool,
    pub has_profile: bool,
    pub auth: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WifiMenuStateDto {
    pub radio_on: bool,
    pub radio_available: bool,
    pub connected_ssid: String,
    pub networks: Vec<WifiNetworkDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BluetoothDeviceDto {
    pub id: String,
    pub container_id: String,
    pub name: String,
    pub category: String,
    pub connected: bool,
    pub battery_pct: Option<u8>,
    #[serde(default)]
    pub case_battery_pct: Option<u8>,
    pub is_audio: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BluetoothMenuStateDto {
    pub radio_on: bool,
    pub radio_available: bool,
    pub devices: Vec<BluetoothDeviceDto>,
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

fn with_mta<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    thread::Builder::new()
        .name("lumina-connectivity".to_string())
        .spawn(move || {
            let _com = ComMtaGuard::enter();
            f()
        })
        .map_err(|e| format!("Failed to spawn connectivity worker: {e}"))?
        .join()
        .map_err(|_| "Connectivity worker panicked".to_string())?
}

struct WlanHandleGuard(HANDLE);

impl Drop for WlanHandleGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = WlanCloseHandle(self.0, None);
            }
        }
    }
}

struct WlanMemGuard<T>(*mut T);

impl<T> Drop for WlanMemGuard<T> {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                WlanFreeMemory(self.0 as *const c_void);
            }
        }
    }
}

#[implement(IIterable<HSTRING>)]
struct StringListIterable {
    items: Vec<HSTRING>,
}

impl IIterable_Impl<HSTRING> for StringListIterable_Impl {
    fn First(&self) -> windows::core::Result<IIterator<HSTRING>> {
        let iter: IIterator<HSTRING> = StringListIterator {
            items: self.items.clone(),
            idx: AtomicUsize::new(0),
        }
        .into();
        Ok(iter)
    }
}

#[implement(IIterator<HSTRING>)]
struct StringListIterator {
    items: Vec<HSTRING>,
    idx: AtomicUsize,
}

impl IIterator_Impl<HSTRING> for StringListIterator_Impl {
    fn Current(&self) -> windows::core::Result<HSTRING> {
        let i = self.idx.load(Ordering::Relaxed);
        self.items
            .get(i)
            .cloned()
            .ok_or_else(|| Error::from(E_BOUNDS))
    }

    fn HasCurrent(&self) -> windows::core::Result<bool> {
        Ok(self.idx.load(Ordering::Relaxed) < self.items.len())
    }

    fn MoveNext(&self) -> windows::core::Result<bool> {
        let cur = self.idx.load(Ordering::Relaxed);
        if cur >= self.items.len() {
            return Ok(false);
        }
        let next = cur + 1;
        self.idx.store(next, Ordering::Relaxed);
        Ok(next < self.items.len())
    }

    fn GetMany(&self, items: &mut [HSTRING]) -> windows::core::Result<u32> {
        let start = self.idx.load(Ordering::Relaxed);
        let mut count = 0usize;
        for slot in items.iter_mut() {
            if let Some(val) = self.items.get(start + count) {
                *slot = val.clone();
                count += 1;
            } else {
                break;
            }
        }
        self.idx.store(start + count, Ordering::Relaxed);
        Ok(count as u32)
    }
}

fn make_string_iterable(props: &[&str]) -> IIterable<HSTRING> {
    let items: Vec<HSTRING> = props.iter().map(|&s| HSTRING::from(s)).collect();
    StringListIterable { items }.into()
}

fn utf16_z_to_string(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end]).trim().to_string()
}

pub(crate) fn format_guid_lower(g: &GUID) -> String {
    format!(
        "{{{:08x}-{:04x}-{:04x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}}}",
        g.data1,
        g.data2,
        g.data3,
        g.data4[0],
        g.data4[1],
        g.data4[2],
        g.data4[3],
        g.data4[4],
        g.data4[5],
        g.data4[6],
        g.data4[7],
    )
}

pub(crate) fn normalize_container_id(raw: &str) -> String {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with('{') && trimmed.ends_with('}') {
        trimmed
    } else {
        format!("{{{trimmed}}}")
    }
}

pub fn escape_xml(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            other => out.push(other),
        }
    }
    out
}

fn auth_algo_to_label(auth: DOT11_AUTH_ALGORITHM, secured: bool) -> &'static str {
    if !secured {
        return "open";
    }
    match auth {
        DOT11_AUTH_ALGO_80211_OPEN => "open",
        DOT11_AUTH_ALGO_WPA3_SAE => "WPA3SAE",
        DOT11_AUTH_ALGO_RSNA_PSK | DOT11_AUTH_ALGO_RSNA => "WPA2PSK",
        DOT11_AUTH_ALGO_WPA => "WPAPSK",
        _ => "WPA2PSK",
    }
}

pub fn build_wifi_profile_xml(ssid: &str, auth: &str, password: Option<&str>) -> String {
    let escaped_ssid = escape_xml(ssid);
    let auth_upper = auth.trim().to_ascii_uppercase();
    let (auth_xml, enc_xml, use_one_x, key_block) = match (auth_upper.as_str(), password) {
        ("OPEN", _) | (_, None) => (
            "open",
            "none",
            "false",
            String::new(),
        ),
        ("WPA3SAE", Some(pw)) => (
            "WPA3SAE",
            "AES",
            "false",
            format!(
                r#"<sharedKey><keyType>passPhrase</keyType><protected>false</protected><keyMaterial>{}</keyMaterial></sharedKey>"#,
                escape_xml(pw)
            ),
        ),
        ("WPAPSK", Some(pw)) => (
            "WPAPSK",
            "TKIP",
            "false",
            format!(
                r#"<sharedKey><keyType>passPhrase</keyType><protected>false</protected><keyMaterial>{}</keyMaterial></sharedKey>"#,
                escape_xml(pw)
            ),
        ),
        (_, Some(pw)) => (
            "WPA2PSK",
            "AES",
            "false",
            format!(
                r#"<sharedKey><keyType>passPhrase</keyType><protected>false</protected><keyMaterial>{}</keyMaterial></sharedKey>"#,
                escape_xml(pw)
            ),
        ),
    };

    format!(
        r#"<?xml version="1.0"?><WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1"><name>{escaped_ssid}</name><SSIDConfig><SSID><name>{escaped_ssid}</name></SSID></SSIDConfig><connectionType>ESS</connectionType><connectionMode>auto</connectionMode><MSM><security><authEncryption><authentication>{auth_xml}</authentication><encryption>{enc_xml}</encryption><useOneX>{use_one_x}</useOneX></authEncryption>{key_block}</security></MSM></WLANProfile>"#
    )
}

fn await_async_op<T>(op: IAsyncOperation<T>, timeout: Duration) -> Result<T, String>
where
    T: windows::core::RuntimeType + 'static,
{
    let (done_tx, done_rx) = mpsc::channel::<()>();
    let handler = AsyncOperationCompletedHandler::<T>::new(move |_, _| {
        let _ = done_tx.send(());
        Ok(())
    });
    op.SetCompleted(&handler)
        .map_err(|e| format!("Async SetCompleted failed: {e}"))?;

    if op.Status().ok() == Some(AsyncStatus::Started)
        && done_rx.recv_timeout(timeout).is_err()
    {
        let _ = op.Cancel();
        return Err("Async operation timed out".to_string());
    }

    match op.Status() {
        Ok(AsyncStatus::Completed) => op
            .GetResults()
            .map_err(|e| format!("Async GetResults failed: {e}")),
        Ok(AsyncStatus::Canceled) => Err("Async operation canceled".to_string()),
        Ok(AsyncStatus::Error) => Err(op
            .GetResults()
            .err()
            .map(|e| format!("Async operation failed: {e}"))
            .unwrap_or_else(|| "Async operation failed".to_string())),
        Ok(other) => Err(format!("Async operation ended in unexpected state: {other:?}")),
        Err(e) => Err(format!("Async Status failed: {e}")),
    }
}

fn find_radio_in_list(target: RadioKind, timeout: Duration) -> Result<Option<Radio>, String> {
    let op = Radio::GetRadiosAsync().map_err(|e| format!("Radio::GetRadiosAsync failed: {e}"))?;
    let radios = await_async_op(op, timeout)?;
    let count = radios
        .Size()
        .map_err(|e| format!("Radio list size failed: {e}"))?;
    for i in 0..count {
        let Ok(radio) = radios.GetAt(i) else {
            continue;
        };
        if radio.Kind().ok() == Some(target) {
            return Ok(Some(radio));
        }
    }
    Ok(None)
}

fn query_radio_state_checked(target: RadioKind) -> Result<Option<bool>, String> {
    match find_radio_in_list(target, Duration::from_secs(4))? {
        Some(radio) => Ok(Some(radio.State().ok() == Some(RadioState::On))),
        None => Ok(None),
    }
}

fn query_radio_state(target: RadioKind) -> (bool, bool) {
    match query_radio_state_checked(target) {
        Ok(Some(on)) => (true, on),
        _ => (false, false),
    }
}

pub(crate) fn resolve_radio_availability_with_grace(
    queried: Option<bool>,
    prev_available: bool,
    within_toggle_grace: bool,
) -> (bool, bool) {
    match queried {
        Some(on) => (true, on),
        None if prev_available && within_toggle_grace => (true, false),
        None => (false, false),
    }
}

fn poll_radio_state(radio: &Radio, desired: RadioState, max_wait: Duration) -> bool {
    let deadline = Instant::now() + max_wait;
    loop {
        if radio.State().ok() == Some(desired) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(80));
    }
}

fn set_radio_state(target: RadioKind, enabled: bool) -> Result<bool, String> {
    let access_op = Radio::RequestAccessAsync()
        .map_err(|e| format!("Radio::RequestAccessAsync failed: {e}"))?;
    let access = await_async_op(access_op, Duration::from_secs(4))
        .map_err(|e| format!("Radio access request failed: {e}"))?;
    if access != RadioAccessStatus::Allowed {
        return Err(format!("Radio access denied: {access:?}"));
    }

    let desired = if enabled {
        RadioState::On
    } else {
        RadioState::Off
    };

    let radio = find_radio_in_list(target, Duration::from_secs(4))?
        .ok_or_else(|| "Radio adapter not found".to_string())?;

    if radio.State().ok() == Some(desired) {
        return Ok(enabled);
    }

    let set_op = radio
        .SetStateAsync(desired)
        .map_err(|e| format!("Radio::SetStateAsync failed: {e}"))?;
    let status = await_async_op(set_op, Duration::from_secs(6))
        .map_err(|e| format!("Radio state transition failed: {e}"))?;
    if status != RadioAccessStatus::Allowed {
        return Err(format!("Radio state change denied: {status:?}"));
    }

    if poll_radio_state(&radio, desired, Duration::from_millis(2500)) {
        return Ok(enabled);
    }

    let mut final_radio = radio;
    if let Some(fresh_radio) = find_radio_in_list(target, Duration::from_secs(4))? {
        if fresh_radio.State().ok() == Some(desired) {
            return Ok(enabled);
        }
        let retry_op = fresh_radio
            .SetStateAsync(desired)
            .map_err(|e| format!("Radio::SetStateAsync retry failed: {e}"))?;
        let retry_status = await_async_op(retry_op, Duration::from_secs(6))
            .map_err(|e| format!("Radio state retry failed: {e}"))?;
        if retry_status != RadioAccessStatus::Allowed {
            return Err(format!("Radio state change denied: {retry_status:?}"));
        }
        let _ = poll_radio_state(&fresh_radio, desired, Duration::from_millis(2000));
        final_radio = fresh_radio;
    }

    let actual_on = final_radio.State().ok() == Some(RadioState::On);
    if actual_on != enabled {
        let msg = if target == RadioKind::Bluetooth {
            if enabled {
                "No se pudo activar Bluetooth."
            } else {
                "No se pudo desactivar Bluetooth."
            }
        } else if enabled {
            "No se pudo activar Wi-Fi."
        } else {
            "No se pudo desactivar Wi-Fi."
        };
        return Err(msg.to_string());
    }
    Ok(actual_on)
}

fn open_wlan_and_first_interface() -> Result<(WlanHandleGuard, GUID), String> {
    unsafe {
        let mut neg_ver = 0u32;
        let mut handle = HANDLE::default();
        let rc = WlanOpenHandle(2, None, &mut neg_ver, &mut handle);
        if rc != 0 || handle.is_invalid() {
            return Err(format!("WlanOpenHandle failed: {rc}"));
        }
        let guard = WlanHandleGuard(handle);

        let mut list_ptr: *mut WLAN_INTERFACE_INFO_LIST = std::ptr::null_mut();
        let enum_rc = WlanEnumInterfaces(guard.0, None, &mut list_ptr);
        if enum_rc != 0 || list_ptr.is_null() {
            return Err(format!("WlanEnumInterfaces failed: {enum_rc}"));
        }
        let _list_guard = WlanMemGuard(list_ptr);

        let count = (*list_ptr).dwNumberOfItems as usize;
        if count == 0 {
            return Err("No Wi-Fi interface found".to_string());
        }
        let iface = (*list_ptr).InterfaceInfo[0];
        Ok((guard, iface.InterfaceGuid))
    }
}

fn read_wlan_profiles(handle: HANDLE, iface_guid: &GUID) -> HashSet<String> {
    let mut profiles = HashSet::new();
    unsafe {
        let mut list_ptr: *mut WLAN_PROFILE_INFO_LIST = std::ptr::null_mut();
        let rc = WlanGetProfileList(handle, iface_guid, None, &mut list_ptr);
        if rc != 0 || list_ptr.is_null() {
            return profiles;
        }
        let _guard = WlanMemGuard(list_ptr);
        let count = (*list_ptr).dwNumberOfItems as usize;
        let items = std::slice::from_raw_parts((*list_ptr).ProfileInfo.as_ptr(), count);
        for item in items {
            let name = utf16_z_to_string(&item.strProfileName);
            if !name.is_empty() {
                profiles.insert(name);
            }
        }
    }
    profiles
}

pub fn get_wifi_state(rescan: bool) -> Result<WifiMenuStateDto, String> {
    let (radio_available, radio_on) = with_mta(|| Ok(query_radio_state(RadioKind::WiFi)))?;
    if !radio_available || !radio_on {
        return Ok(WifiMenuStateDto {
            radio_on,
            radio_available,
            connected_ssid: String::new(),
            networks: Vec::new(),
        });
    }

    let Ok((handle, iface_guid)) = open_wlan_and_first_interface() else {
        return Ok(WifiMenuStateDto {
            radio_on,
            radio_available,
            connected_ssid: String::new(),
            networks: Vec::new(),
        });
    };

    unsafe {
        if rescan {
            let _ = WlanScan(handle.0, &iface_guid, None, None, None);
        }

        let profiles = read_wlan_profiles(handle.0, &iface_guid);

        let mut net_list_ptr: *mut WLAN_AVAILABLE_NETWORK_LIST = std::ptr::null_mut();
        let rc = WlanGetAvailableNetworkList(handle.0, &iface_guid, 0, None, &mut net_list_ptr);
        if rc != 0 || net_list_ptr.is_null() {
            return Ok(WifiMenuStateDto {
                radio_on,
                radio_available,
                connected_ssid: String::new(),
                networks: Vec::new(),
            });
        }
        let _net_guard = WlanMemGuard(net_list_ptr);

        let count = (*net_list_ptr).dwNumberOfItems as usize;
        let slice = std::slice::from_raw_parts((*net_list_ptr).Network.as_ptr(), count);

        let mut by_ssid: HashMap<String, WifiNetworkDto> = HashMap::new();
        for net in slice {
            let len = (net.dot11Ssid.uSSIDLength as usize).min(net.dot11Ssid.ucSSID.len());
            if len == 0 {
                continue;
            }
            let ssid = String::from_utf8_lossy(&net.dot11Ssid.ucSSID[..len])
                .trim()
                .to_string();
            if ssid.is_empty() {
                continue;
            }
            let secured = net.bSecurityEnabled.as_bool();
            let connected = (net.dwFlags & WLAN_AVAILABLE_NETWORK_CONNECTED) != 0;
            let profile_name = utf16_z_to_string(&net.strProfileName);
            let has_profile = (net.dwFlags & WLAN_AVAILABLE_NETWORK_HAS_PROFILE) != 0
                || !profile_name.is_empty()
                || profiles.contains(&ssid);
            let signal = net.wlanSignalQuality.min(100);
            let auth = auth_algo_to_label(net.dot11DefaultAuthAlgorithm, secured).to_string();

            let candidate = WifiNetworkDto {
                ssid: ssid.clone(),
                signal,
                secured,
                connected,
                has_profile,
                auth,
            };

            by_ssid
                .entry(ssid)
                .and_modify(|existing| {
                    if candidate.connected && !existing.connected {
                        *existing = candidate.clone();
                    } else if candidate.connected == existing.connected {
                        if candidate.signal > existing.signal {
                            existing.signal = candidate.signal;
                            existing.auth = candidate.auth.clone();
                        }
                        existing.has_profile |= candidate.has_profile;
                        existing.secured |= candidate.secured;
                    }
                })
                .or_insert(candidate);
        }

        let mut networks: Vec<WifiNetworkDto> = by_ssid.into_values().collect();
        networks.sort_by(|a, b| {
            b.connected
                .cmp(&a.connected)
                .then_with(|| b.signal.cmp(&a.signal))
                .then_with(|| a.ssid.to_lowercase().cmp(&b.ssid.to_lowercase()))
        });

        let connected_ssid = networks
            .iter()
            .find(|n| n.connected)
            .map(|n| n.ssid.clone())
            .unwrap_or_default();

        Ok(WifiMenuStateDto {
            radio_on,
            radio_available,
            connected_ssid,
            networks,
        })
    }
}

pub fn set_wifi_radio(enabled: bool) -> Result<bool, String> {
    with_mta(move || set_radio_state(RadioKind::WiFi, enabled))
}

pub fn connect_wifi(ssid: &str, password: Option<&str>) -> Result<(), String> {
    let clean_ssid = ssid.trim();
    if clean_ssid.is_empty() {
        return Err("SSID vacío.".to_string());
    }

    let (handle, iface_guid) = open_wlan_and_first_interface()?;
    let profiles = read_wlan_profiles(handle.0, &iface_guid);
    let mut detected_auth = "WPA2PSK".to_string();
    let mut secured = true;

    unsafe {
        let mut net_list_ptr: *mut WLAN_AVAILABLE_NETWORK_LIST = std::ptr::null_mut();
        if WlanGetAvailableNetworkList(handle.0, &iface_guid, 0, None, &mut net_list_ptr) == 0
            && !net_list_ptr.is_null()
        {
            let _net_guard = WlanMemGuard(net_list_ptr);
            let count = (*net_list_ptr).dwNumberOfItems as usize;
            let slice: &[WLAN_AVAILABLE_NETWORK] =
                std::slice::from_raw_parts((*net_list_ptr).Network.as_ptr(), count);
            for net in slice {
                let len = (net.dot11Ssid.uSSIDLength as usize).min(net.dot11Ssid.ucSSID.len());
                let cur = String::from_utf8_lossy(&net.dot11Ssid.ucSSID[..len]);
                if cur.trim() == clean_ssid {
                    secured = net.bSecurityEnabled.as_bool();
                    detected_auth =
                        auth_algo_to_label(net.dot11DefaultAuthAlgorithm, secured).to_string();
                    break;
                }
            }
        }

        let pw_opt = password.map(|s| s.trim()).filter(|s| !s.is_empty());
        let need_profile = pw_opt.is_some() || !profiles.contains(clean_ssid);
        if need_profile {
            if secured && pw_opt.is_none() && !profiles.contains(clean_ssid) {
                return Err("Esta red requiere contraseña.".to_string());
            }
            let xml = build_wifi_profile_xml(
                clean_ssid,
                if secured { &detected_auth } else { "open" },
                if secured { pw_opt } else { None },
            );
            let h_xml = HSTRING::from(xml.as_str());
            let mut reason_code = 0u32;
            let set_rc = WlanSetProfile(
                handle.0,
                &iface_guid,
                WLAN_PROFILE_USER,
                &h_xml,
                None,
                true,
                None,
                &mut reason_code,
            );
            if set_rc != 0 {
                // Retry as all-user profile if per-user fails due to policy.
                let set_rc2 = WlanSetProfile(
                    handle.0,
                    &iface_guid,
                    0,
                    &h_xml,
                    None,
                    true,
                    None,
                    &mut reason_code,
                );
                if set_rc2 != 0 {
                    return Err(format!(
                        "WlanSetProfile failed: {set_rc2} (reason {reason_code})"
                    ));
                }
            }
        }

        let h_profile = HSTRING::from(clean_ssid);
        let params = WLAN_CONNECTION_PARAMETERS {
            wlanConnectionMode: wlan_connection_mode_profile,
            strProfile: PCWSTR(h_profile.as_ptr()),
            pDot11Ssid: std::ptr::null_mut(),
            pDesiredBssidList: std::ptr::null_mut(),
            dot11BssType: dot11_BSS_type_infrastructure,
            dwFlags: 0,
        };
        let conn_rc = WlanConnect(handle.0, &iface_guid, &params, None);
        if conn_rc != 0 {
            return Err(format!("WlanConnect failed: {conn_rc}"));
        }
    }
    Ok(())
}

pub fn disconnect_wifi() -> Result<(), String> {
    let (handle, iface_guid) = open_wlan_and_first_interface()?;
    let rc = unsafe { WlanDisconnect(handle.0, &iface_guid, None) };
    if rc != 0 {
        return Err(format!("WlanDisconnect failed: {rc}"));
    }
    Ok(())
}

fn read_prop_guid_str(props: &windows::Foundation::Collections::IMapView<HSTRING, windows::core::IInspectable>, key: &str) -> Option<String> {
    let val = props.Lookup(&HSTRING::from(key)).ok()?;
    let pv: IPropertyValue = val.cast().ok()?;
    if let Ok(g) = pv.GetGuid() {
        return Some(format_guid_lower(&g));
    }
    if let Ok(s) = pv.GetString() {
        let norm = normalize_container_id(&s.to_string_lossy());
        if !norm.is_empty() {
            return Some(norm);
        }
    }
    None
}

fn read_prop_bool(props: &windows::Foundation::Collections::IMapView<HSTRING, windows::core::IInspectable>, key: &str) -> bool {
    let Ok(val) = props.Lookup(&HSTRING::from(key)) else {
        return false;
    };
    let Ok(pv) = val.cast::<IPropertyValue>() else {
        return false;
    };
    pv.GetBoolean().unwrap_or(false)
}

fn read_prop_category(
    props: &windows::Foundation::Collections::IMapView<HSTRING, windows::core::IInspectable>,
    key: &str,
) -> String {
    let Ok(val) = props.Lookup(&HSTRING::from(key)) else {
        return String::new();
    };
    let Ok(pv) = val.cast::<IPropertyValue>() else {
        return String::new();
    };
    let mut arr = windows::core::Array::<HSTRING>::new();
    if pv.GetStringArray(&mut arr).is_ok() {
        let mut first_non_empty = String::new();
        for item in arr.as_slice() {
            let s = item.to_string_lossy().trim().to_string();
            if s.is_empty() {
                continue;
            }
            if !s.eq_ignore_ascii_case("unknown") {
                return s;
            }
            if first_non_empty.is_empty() {
                first_non_empty = s;
            }
        }
        if !first_non_empty.is_empty() {
            return first_non_empty;
        }
    }
    pv.GetString()
        .map(|h| h.to_string_lossy().trim().to_string())
        .unwrap_or_default()
}

fn read_prop_u8(props: &windows::Foundation::Collections::IMapView<HSTRING, windows::core::IInspectable>, key: &str) -> Option<u8> {
    let val = props.Lookup(&HSTRING::from(key)).ok()?;
    let pv: IPropertyValue = val.cast().ok()?;
    pv.GetUInt8().ok().map(|v| v.min(100))
}

/// Classifies all PnP battery readings belonging to the same Bluetooth `ContainerId`
/// into `(device_battery_pct, case_battery_pct)`.
/// Nodes whose display name hints at a charging case are routed to `case_battery_pct`;
/// otherwise, the first reading is the headset/device battery and a distinct secondary
/// reading (e.g., BLE multi-battery devices) becomes `case_battery_pct`.
pub fn classify_bt_batteries(entries: &[(String, u8)]) -> (Option<u8>, Option<u8>) {
    let mut device_pct: Option<u8> = None;
    let mut case_pct: Option<u8> = None;

    for (name, raw_pct) in entries {
        let pct = (*raw_pct).min(100);
        let low = name.to_ascii_lowercase();
        let is_case = low.contains("case")
            || low.contains("estuche")
            || low.contains("cradle")
            || low.contains("charging")
            || low.contains("box")
            || low.contains("dock");

        if is_case {
            if case_pct.is_none() {
                case_pct = Some(pct);
            }
        } else if device_pct.is_none() {
            device_pct = Some(pct);
        } else if case_pct.is_none() && device_pct != Some(pct) {
            case_pct = Some(pct);
        }
    }

    (device_pct, case_pct)
}

fn read_bt_battery_map() -> HashMap<String, (Option<u8>, Option<u8>)> {
    let mut grouped: HashMap<String, Vec<(String, u8)>> = HashMap::new();
    let battery_key = "{104EA319-6EE2-4701-BD47-8DDBF425BBE5} 2";
    let props = make_string_iterable(&[
        battery_key,
        "System.Devices.ContainerId",
        "System.ItemNameDisplay",
    ]);

    for filter in [
        r#"System.Devices.DeviceInstanceId:~~"BTHENUM\{0000111E-""#,
        r#"System.Devices.DeviceInstanceId:~~"BTHLEDEVICE\""#,
        r#"System.Devices.DeviceInstanceId:~~"BTHLE\""#,
    ] {
        let aqs = HSTRING::from(filter);
        let Ok(op) = DeviceInformation::FindAllAsyncWithKindAqsFilterAndAdditionalProperties(
            &aqs,
            &props,
            DeviceInformationKind::Device,
        ) else {
            continue;
        };
        let Ok(collection) = await_async_op(op, Duration::from_secs(4)) else {
            continue;
        };
        let Ok(count) = collection.Size() else {
            continue;
        };

        for i in 0..count {
            let Ok(info) = collection.GetAt(i) else {
                continue;
            };
            let Ok(p) = info.Properties() else {
                continue;
            };
            let Some(cid) = read_prop_guid_str(&p, "System.Devices.ContainerId") else {
                continue;
            };
            if let Some(pct) = read_prop_u8(&p, battery_key) {
                let name = info
                    .Name()
                    .map(|h| h.to_string_lossy().trim().to_string())
                    .unwrap_or_default();
                grouped.entry(cid).or_default().push((name, pct));
            }
        }
    }

    grouped
        .into_iter()
        .map(|(cid, entries)| (cid, classify_bt_batteries(&entries)))
        .collect()
}

fn is_meaningful_category(cat: &str) -> bool {
    let trimmed = cat.trim();
    !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("unknown")
}

fn is_classic_bt_id(id: &str) -> bool {
    let prefix = "bluetooth#";
    id.len() >= prefix.len() && id[..prefix.len()].eq_ignore_ascii_case(prefix)
}

pub fn resolve_bt_connected(aep_connected: bool, aep_present: bool, in_active_audio: bool) -> bool {
    (aep_connected && aep_present) || in_active_audio
}

pub fn dedupe_bluetooth_devices(raw: Vec<BluetoothDeviceDto>) -> Vec<BluetoothDeviceDto> {
    let mut by_container: HashMap<String, BluetoothDeviceDto> = HashMap::new();
    let mut without_container: Vec<BluetoothDeviceDto> = Vec::new();

    for dev in raw {
        let normalized_battery = if dev.connected { dev.battery_pct } else { None };
        let normalized_case_battery = if dev.connected {
            dev.case_battery_pct
        } else {
            None
        };
        let key = normalize_container_id(&dev.container_id);
        if key.is_empty() {
            without_container.push(BluetoothDeviceDto {
                battery_pct: normalized_battery,
                case_battery_pct: normalized_case_battery,
                ..dev
            });
            continue;
        }
        by_container
            .entry(key.clone())
            .and_modify(|existing| {
                let merged_connected = existing.connected || dev.connected;
                let merged_audio = existing.is_audio || dev.is_audio;
                let merged_battery = if merged_connected {
                    dev.battery_pct.or(existing.battery_pct)
                } else {
                    None
                };
                let merged_case_battery = if merged_connected {
                    dev.case_battery_pct.or(existing.case_battery_pct)
                } else {
                    None
                };
                let merged_category = if is_meaningful_category(&existing.category) {
                    existing.category.clone()
                } else if is_meaningful_category(&dev.category) {
                    dev.category.clone()
                } else if !existing.category.is_empty() {
                    existing.category.clone()
                } else {
                    dev.category.clone()
                };
                let merged_name = if !existing.name.is_empty() {
                    existing.name.clone()
                } else {
                    dev.name.clone()
                };
                let existing_classic = is_classic_bt_id(&existing.id);
                let dev_classic = is_classic_bt_id(&dev.id);
                let prefer_dev_id = (dev_classic && !existing_classic)
                    || (dev_classic == existing_classic && dev.connected && !existing.connected);
                let merged_id = if prefer_dev_id {
                    dev.id.clone()
                } else {
                    existing.id.clone()
                };

                *existing = BluetoothDeviceDto {
                    id: merged_id,
                    container_id: key.clone(),
                    name: merged_name,
                    category: merged_category,
                    connected: merged_connected,
                    battery_pct: merged_battery,
                    case_battery_pct: merged_case_battery,
                    is_audio: merged_audio,
                };
            })
            .or_insert_with(|| BluetoothDeviceDto {
                container_id: key,
                battery_pct: normalized_battery,
                case_battery_pct: normalized_case_battery,
                ..dev
            });
    }

    let mut out: Vec<BluetoothDeviceDto> = by_container.into_values().collect();
    out.extend(without_container);
    out.sort_by(|a, b| {
        b.connected
            .cmp(&a.connected)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    out
}

const BT_CACHE_STALE_MS: u64 = 1500;

fn fetch_bluetooth_state_on_mta(
    prev_available: bool,
    within_toggle_grace: bool,
) -> Result<BluetoothMenuStateDto, String> {
    let mut queried = query_radio_state_checked(RadioKind::Bluetooth)?;
    if queried.is_none() && prev_available {
        thread::sleep(Duration::from_millis(250));
        queried = query_radio_state_checked(RadioKind::Bluetooth)?;
    }
    let (radio_available, radio_on) =
        resolve_radio_availability_with_grace(queried, prev_available, within_toggle_grace);
    if !radio_available || !radio_on {
        return Ok(BluetoothMenuStateDto {
            radio_on: false,
            radio_available,
            devices: Vec::new(),
        });
    }

    let (all_audio_containers, active_audio_containers) = read_audio_container_maps();
    let battery_map = read_bt_battery_map();

    let aqs = HSTRING::from(BT_AEP_AQS_FILTER);
    let props = make_string_iterable(&BT_AEP_PROPS);

    let op = DeviceInformation::FindAllAsyncWithKindAqsFilterAndAdditionalProperties(
        &aqs,
        &props,
        DeviceInformationKind::AssociationEndpoint,
    )
    .map_err(|e| {
        log_warn("bluetooth", &format!("BT FindAllAsync failed: {e}"));
        format!("Bluetooth enumeration failed: {e}")
    })?;
    let collection = await_async_op(op, Duration::from_secs(5)).map_err(|e| {
        log_warn("bluetooth", &format!("BT enumeration wait failed: {e}"));
        format!("Bluetooth enumeration result failed: {e}")
    })?;
    let count = collection.Size().unwrap_or(0);

    let mut raw_devices = Vec::new();
    for i in 0..count {
        let Ok(info) = collection.GetAt(i) else {
            continue;
        };
        let id = info.Id().map(|h| h.to_string_lossy()).unwrap_or_default();
        let name = info
            .Name()
            .map(|h| h.to_string_lossy().trim().to_string())
            .unwrap_or_default();
        if name.is_empty() {
            continue;
        }
        let Ok(p) = info.Properties() else {
            continue;
        };
        if !read_prop_bool(&p, "System.Devices.Aep.IsPaired") {
            continue;
        }
        let container_id =
            read_prop_guid_str(&p, "System.Devices.Aep.ContainerId").unwrap_or_default();
        let aep_connected = read_prop_bool(&p, "System.Devices.Aep.IsConnected");
        let aep_present = read_prop_bool(&p, "System.Devices.Aep.IsPresent");
        let category = read_prop_category(&p, "System.Devices.Aep.Category");
        let is_audio = !container_id.is_empty() && all_audio_containers.contains(&container_id);
        let in_active_audio =
            !container_id.is_empty() && active_audio_containers.contains(&container_id);
        let connected = resolve_bt_connected(aep_connected, aep_present, in_active_audio);
        let (battery_pct, case_battery_pct) = if connected {
            battery_map.get(&container_id).copied().unwrap_or((None, None))
        } else {
            (None, None)
        };

        raw_devices.push(BluetoothDeviceDto {
            id,
            container_id,
            name,
            category,
            connected,
            battery_pct,
            case_battery_pct,
            is_audio,
        });
    }

    let devices = dedupe_bluetooth_devices(raw_devices);
    Ok(BluetoothMenuStateDto {
        radio_on,
        radio_available,
        devices,
    })
}

pub fn get_bluetooth_state() -> Result<BluetoothMenuStateDto, String> {
    with_mta(|| fetch_bluetooth_state_on_mta(false, false))
}

pub fn set_bluetooth_radio(enabled: bool) -> Result<bool, String> {
    with_mta(move || set_radio_state(RadioKind::Bluetooth, enabled))
}

pub fn set_bluetooth_device_connected(container_id: &str, connect: bool) -> Result<(), String> {
    let target = normalize_container_id(container_id);
    if target.is_empty() {
        return Err("ContainerId vacío.".to_string());
    }
    with_mta(move || set_bluetooth_device_connected_on_mta(&target, connect))
}

#[derive(Default)]
struct BluetoothCache {
    snapshot: Option<BluetoothMenuStateDto>,
    last_refresh_at: Option<Instant>,
    refresh_in_flight: bool,
    recent_connects: HashMap<String, Instant>,
}

enum ConnectivityCmd {
    GetBluetooth(mpsc::Sender<Result<BluetoothMenuStateDto, String>>),
    RefreshBluetoothSilent,
    Shutdown,
}

pub fn should_refresh_bt_cache(
    force_refresh: bool,
    has_snapshot: bool,
    elapsed_ms: Option<u64>,
    in_flight: bool,
) -> bool {
    if force_refresh || !has_snapshot {
        return true;
    }
    !in_flight && elapsed_ms.is_none_or(|ms| ms > BT_CACHE_STALE_MS)
}

pub(crate) fn should_debounce_watcher_event(now_ms: u64, last_emit_ms: u64, min_gap_ms: u64) -> bool {
    now_ms.saturating_sub(last_emit_ms) < min_gap_ms
}

fn unix_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn find_bluetooth_radio() -> Option<Radio> {
    find_radio_in_list(RadioKind::Bluetooth, Duration::from_secs(4))
        .ok()
        .flatten()
}

fn subscribe_bt_radio_state_changed(
    tx: mpsc::Sender<ConnectivityCmd>,
) -> Option<(Radio, EventRegistrationToken)> {
    let radio = find_bluetooth_radio()?;
    let handler = TypedEventHandler::<Radio, IInspectable>::new(move |_, _| {
        let _ = tx.send(ConnectivityCmd::RefreshBluetoothSilent);
        Ok(())
    });
    let token = radio.StateChanged(&handler).ok()?;
    Some((radio, token))
}

fn trigger_debounced_bt_refresh(
    tx: &mpsc::Sender<ConnectivityCmd>,
    enum_done: &AtomicBool,
    last_emit_ms: &AtomicU64,
    shutdown: &AtomicBool,
) {
    if shutdown.load(Ordering::Acquire) || !enum_done.load(Ordering::Acquire) {
        return;
    }
    let now = unix_now_ms();
    let prev = last_emit_ms.load(Ordering::Acquire);
    if should_debounce_watcher_event(now, prev, BT_WATCHER_DEBOUNCE_MS) {
        return;
    }
    if last_emit_ms
        .compare_exchange(prev, now, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
    {
        let _ = tx.send(ConnectivityCmd::RefreshBluetoothSilent);
    }
}

fn subscribe_bt_device_watcher(
    tx: mpsc::Sender<ConnectivityCmd>,
    shutdown: Arc<AtomicBool>,
) -> Option<DeviceWatcher> {
    let aqs = HSTRING::from(BT_AEP_AQS_FILTER);
    let props = make_string_iterable(&BT_AEP_PROPS);
    let watcher = DeviceInformation::CreateWatcherWithKindAqsFilterAndAdditionalProperties(
        &aqs,
        &props,
        DeviceInformationKind::AssociationEndpoint,
    )
    .ok()?;

    let enum_done = Arc::new(AtomicBool::new(false));
    let last_emit_ms = Arc::new(AtomicU64::new(0));

    {
        let ed = Arc::clone(&enum_done);
        let handler = TypedEventHandler::<DeviceWatcher, IInspectable>::new(move |_, _| {
            ed.store(true, Ordering::Release);
            Ok(())
        });
        watcher.EnumerationCompleted(&handler).ok()?;
    }
    {
        let tx_a = tx.clone();
        let ed = Arc::clone(&enum_done);
        let le = Arc::clone(&last_emit_ms);
        let sd = Arc::clone(&shutdown);
        let handler = TypedEventHandler::<DeviceWatcher, DeviceInformation>::new(move |_, _| {
            trigger_debounced_bt_refresh(&tx_a, &ed, &le, &sd);
            Ok(())
        });
        watcher.Added(&handler).ok()?;
    }
    {
        let tx_u = tx.clone();
        let ed = Arc::clone(&enum_done);
        let le = Arc::clone(&last_emit_ms);
        let sd = Arc::clone(&shutdown);
        let handler =
            TypedEventHandler::<DeviceWatcher, DeviceInformationUpdate>::new(move |_, _| {
                trigger_debounced_bt_refresh(&tx_u, &ed, &le, &sd);
                Ok(())
            });
        watcher.Updated(&handler).ok()?;
    }
    {
        let tx_r = tx;
        let ed = Arc::clone(&enum_done);
        let le = Arc::clone(&last_emit_ms);
        let sd = shutdown;
        let handler =
            TypedEventHandler::<DeviceWatcher, DeviceInformationUpdate>::new(move |_, _| {
                trigger_debounced_bt_refresh(&tx_r, &ed, &le, &sd);
                Ok(())
            });
        watcher.Removed(&handler).ok()?;
    }

    watcher.Start().ok()?;
    Some(watcher)
}

fn read_grace_context(
    cache: &Arc<Mutex<BluetoothCache>>,
    last_toggle_at: &Arc<Mutex<Option<Instant>>>,
) -> (bool, bool, bool) {
    let (prev_available, prev_radio_on) = {
        let guard = cache.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .snapshot
            .as_ref()
            .map(|s| (s.radio_available, s.radio_on))
            .unwrap_or((false, false))
    };
    let within_toggle_grace = last_toggle_at
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_some_and(|t| t.elapsed() <= BT_TOGGLE_GRACE);
    (prev_available, prev_radio_on, within_toggle_grace)
}

fn store_bt_snapshot_and_emit(
    app: &tauri::AppHandle,
    cache: &Arc<Mutex<BluetoothCache>>,
    next: BluetoothMenuStateDto,
    force_emit: bool,
) -> bool {
    let (should_emit, live_events, newly_connected) = {
        let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        guard
            .recent_connects
            .retain(|_, ts| now.saturating_duration_since(*ts) <= BT_RECENT_CONNECT_BATTERY_WINDOW);
        let active_recent_keys: HashSet<String> = guard.recent_connects.keys().cloned().collect();

        let changed = guard.snapshot.as_ref() != Some(&next);
        let events = guard
            .snapshot
            .as_ref()
            .map(|prev| {
                crate::system::bt_live::diff_bt_live_events(
                    &prev.devices,
                    &next.devices,
                    &active_recent_keys,
                )
            })
            .unwrap_or_default();

        let mut any_new_connect = false;
        let mut newly_conn_keys: Vec<String> = Vec::new();
        let mut disc_keys: Vec<String> = Vec::new();
        if let Some(prev) = guard.snapshot.as_ref() {
            for dev in &next.devices {
                let key = if !dev.container_id.is_empty() {
                    dev.container_id.as_str()
                } else {
                    dev.id.as_str()
                };
                let was_connected = prev
                    .devices
                    .iter()
                    .find(|d| {
                        let dk = if !d.container_id.is_empty() {
                            d.container_id.as_str()
                        } else {
                            d.id.as_str()
                        };
                        dk == key
                    })
                    .is_some_and(|d| d.connected);
                if dev.connected && !was_connected {
                    newly_conn_keys.push(key.to_string());
                    any_new_connect = true;
                } else if !dev.connected {
                    disc_keys.push(key.to_string());
                }
            }
        }
        for key in newly_conn_keys {
            guard.recent_connects.insert(key, now);
        }
        for key in disc_keys {
            guard.recent_connects.remove(&key);
        }

        guard.snapshot = Some(next.clone());
        guard.last_refresh_at = Some(now);
        guard.refresh_in_flight = false;
        (changed || force_emit, events, any_new_connect)
    };
    if should_emit {
        let _ = app.emit("bluetooth:changed", next);
    }
    for ev in live_events {
        let _ = app.emit("live:bluetooth-device", ev);
    }
    newly_connected
}

fn schedule_delayed_bt_refreshes(
    tx: mpsc::Sender<ConnectivityCmd>,
    refresh_gen: Arc<AtomicU64>,
    expected_gen: u64,
    shutdown_flag: Arc<AtomicBool>,
    delays_ms: &'static [u64],
) {
    let _ = thread::Builder::new()
        .name("lumina-bt-refresh-sched".to_string())
        .spawn(move || {
            let mut prev_ms = 0u64;
            for &delay_ms in delays_ms {
                let wait_ms = delay_ms.saturating_sub(prev_ms);
                prev_ms = delay_ms;
                let mut waited = 0u64;
                while waited < wait_ms {
                    if shutdown_flag.load(Ordering::Acquire)
                        || refresh_gen.load(Ordering::Acquire) != expected_gen
                    {
                        return;
                    }
                    let slice = (wait_ms - waited).min(100);
                    thread::sleep(Duration::from_millis(slice));
                    waited += slice;
                }
                if shutdown_flag.load(Ordering::Acquire)
                    || refresh_gen.load(Ordering::Acquire) != expected_gen
                {
                    return;
                }
                if tx.send(ConnectivityCmd::RefreshBluetoothSilent).is_err() {
                    return;
                }
            }
        });
}

pub struct ConnectivityController {
    app: tauri::AppHandle,
    tx: mpsc::Sender<ConnectivityCmd>,
    cache: Arc<Mutex<BluetoothCache>>,
    shutdown_flag: Arc<AtomicBool>,
    refresh_gen: Arc<AtomicU64>,
    last_toggle_at: Arc<Mutex<Option<Instant>>>,
}

impl ConnectivityController {
    pub fn new(app: tauri::AppHandle) -> Arc<Self> {
        let (tx, rx) = mpsc::channel::<ConnectivityCmd>();
        let worker_tx = tx.clone();
        let worker_app = app.clone();
        let cache = Arc::new(Mutex::new(BluetoothCache::default()));
        let worker_cache = Arc::clone(&cache);
        let shutdown_flag = Arc::new(AtomicBool::new(false));
        let worker_shutdown = Arc::clone(&shutdown_flag);
        let refresh_gen = Arc::new(AtomicU64::new(0));
        let last_toggle_at = Arc::new(Mutex::new(None));
        let worker_refresh_gen = Arc::clone(&refresh_gen);
        let worker_last_toggle = Arc::clone(&last_toggle_at);

        thread::Builder::new()
            .name("lumina-connectivity-mta".to_string())
            .spawn(move || {
                let _com = ComMtaGuard::enter();
                let mut bt_sub = subscribe_bt_radio_state_changed(worker_tx.clone());
                let mut bt_watcher =
                    subscribe_bt_device_watcher(worker_tx.clone(), Arc::clone(&worker_shutdown));
                let audio_last_emit_ms = Arc::new(AtomicU64::new(0));
                let audio_tx = worker_tx.clone();
                let audio_shutdown = Arc::clone(&worker_shutdown);
                let _bt_audio_watcher = BtAudioEndpointWatcher::register(move || {
                    if audio_shutdown.load(Ordering::Acquire) {
                        return;
                    }
                    let now = unix_now_ms();
                    let prev = audio_last_emit_ms.load(Ordering::Acquire);
                    if should_debounce_watcher_event(now, prev, BT_AUDIO_WATCHER_DEBOUNCE_MS) {
                        return;
                    }
                    if audio_last_emit_ms
                        .compare_exchange(prev, now, Ordering::AcqRel, Ordering::Acquire)
                        .is_ok()
                    {
                        let _ = audio_tx.send(ConnectivityCmd::RefreshBluetoothSilent);
                    }
                });
                let mut warmed_up = false;
                let mut pending_cmd: Option<ConnectivityCmd> = None;

                loop {
                    let next_cmd = if let Some(cmd) = pending_cmd.take() {
                        Some(cmd)
                    } else if !warmed_up {
                        match rx.recv_timeout(Duration::from_millis(1200)) {
                            Ok(cmd) => Some(cmd),
                            Err(mpsc::RecvTimeoutError::Timeout) => {
                                warmed_up = true;
                                Some(ConnectivityCmd::RefreshBluetoothSilent)
                            }
                            Err(mpsc::RecvTimeoutError::Disconnected) => None,
                        }
                    } else if read_grace_context(&worker_cache, &worker_last_toggle).1 {
                        // Gentle safety poll when radio is on in case Windows DeviceWatcher goes
                        // quiet after sleep/resume or driver resets.
                        let poll_wait = if bt_watcher.is_none() {
                            Duration::from_secs(6)
                        } else {
                            Duration::from_secs(8)
                        };
                        match rx.recv_timeout(poll_wait) {
                            Ok(cmd) => Some(cmd),
                            Err(mpsc::RecvTimeoutError::Timeout) => {
                                Some(ConnectivityCmd::RefreshBluetoothSilent)
                            }
                            Err(mpsc::RecvTimeoutError::Disconnected) => None,
                        }
                    } else {
                        rx.recv().ok()
                    };

                    let Some(cmd) = next_cmd else {
                        break;
                    };
                    if worker_shutdown.load(Ordering::Acquire)
                        && !matches!(cmd, ConnectivityCmd::Shutdown)
                    {
                        continue;
                    }

                    match cmd {
                        ConnectivityCmd::GetBluetooth(reply) => {
                            warmed_up = true;
                            let (prev_available, _, within_toggle_grace) =
                                read_grace_context(&worker_cache, &worker_last_toggle);
                            let res =
                                fetch_bluetooth_state_on_mta(prev_available, within_toggle_grace);
                            if let Ok(ref dto) = res {
                                let newly_connected = store_bt_snapshot_and_emit(
                                    &worker_app,
                                    &worker_cache,
                                    dto.clone(),
                                    false,
                                );
                                if newly_connected {
                                    let next_gen =
                                        worker_refresh_gen.fetch_add(1, Ordering::AcqRel) + 1;
                                    schedule_delayed_bt_refreshes(
                                        worker_tx.clone(),
                                        Arc::clone(&worker_refresh_gen),
                                        next_gen,
                                        Arc::clone(&worker_shutdown),
                                        &[1600, 3600],
                                    );
                                }
                            } else {
                                worker_cache
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .refresh_in_flight = false;
                            }
                            let _ = reply.send(res);
                        }
                        ConnectivityCmd::RefreshBluetoothSilent => {
                            warmed_up = true;
                            // Coalesce consecutive RefreshBluetoothSilent commands without dropping others.
                            while let Ok(queued) = rx.try_recv() {
                                if !matches!(queued, ConnectivityCmd::RefreshBluetoothSilent) {
                                    pending_cmd = Some(queued);
                                    break;
                                }
                            }
                            if bt_sub.is_none() {
                                bt_sub = subscribe_bt_radio_state_changed(worker_tx.clone());
                            }
                            if bt_watcher.is_none() {
                                bt_watcher = subscribe_bt_device_watcher(
                                    worker_tx.clone(),
                                    Arc::clone(&worker_shutdown),
                                );
                            }
                            let (prev_available, _, within_toggle_grace) =
                                read_grace_context(&worker_cache, &worker_last_toggle);
                            match fetch_bluetooth_state_on_mta(prev_available, within_toggle_grace)
                            {
                                Ok(dto) => {
                                    let newly_connected = store_bt_snapshot_and_emit(
                                        &worker_app,
                                        &worker_cache,
                                        dto,
                                        false,
                                    );
                                    if newly_connected {
                                        let next_gen =
                                            worker_refresh_gen.fetch_add(1, Ordering::AcqRel) + 1;
                                        schedule_delayed_bt_refreshes(
                                            worker_tx.clone(),
                                            Arc::clone(&worker_refresh_gen),
                                            next_gen,
                                            Arc::clone(&worker_shutdown),
                                            &[1600, 3600],
                                        );
                                    }
                                }
                                Err(_) => {
                                    let mut guard =
                                        worker_cache.lock().unwrap_or_else(|e| e.into_inner());
                                    guard.refresh_in_flight = false;
                                }
                            }
                        }
                        ConnectivityCmd::Shutdown => {
                            break;
                        }
                    }
                }

                if let Some(watcher) = bt_watcher.take() {
                    let _ = watcher.Stop();
                }
                if let Some((radio, token)) = bt_sub.take() {
                    let _ = radio.RemoveStateChanged(token);
                }
            })
            .expect("Failed to spawn lumina-connectivity-mta thread");

        Arc::new(Self {
            app,
            tx,
            cache,
            shutdown_flag,
            refresh_gen,
            last_toggle_at,
        })
    }

    pub fn get_bluetooth_state_cached(
        &self,
        force_refresh: bool,
    ) -> Result<BluetoothMenuStateDto, String> {
        if !force_refresh {
            let mut guard = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(snapshot) = guard.snapshot.clone() {
                let elapsed_ms = guard
                    .last_refresh_at
                    .map(|t| t.elapsed().as_millis() as u64);
                let queue_bg = should_refresh_bt_cache(
                    false,
                    true,
                    elapsed_ms,
                    guard.refresh_in_flight,
                );
                if queue_bg {
                    guard.refresh_in_flight = true;
                    drop(guard);
                    if self.tx.send(ConnectivityCmd::RefreshBluetoothSilent).is_err() {
                        self.cache
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .refresh_in_flight = false;
                    }
                }
                return Ok(snapshot);
            }
        }

        let (reply_tx, reply_rx) = mpsc::channel();
        self.tx
            .send(ConnectivityCmd::GetBluetooth(reply_tx))
            .map_err(|e| format!("Connectivity worker closed: {e}"))?;
        match reply_rx.recv_timeout(Duration::from_secs(6)) {
            Ok(res) => res,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                let cached = self
                    .cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .snapshot
                    .clone();
                if let Some(snapshot) = cached {
                    Ok(snapshot)
                } else {
                    Err("Tiempo de espera agotado al consultar Bluetooth.".to_string())
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err("Connectivity worker reply error: channel closed".to_string())
            }
        }
    }

    pub fn set_bluetooth_radio(&self, enabled: bool) -> Result<bool, String> {
        *self.last_toggle_at.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());

        let (reply_tx, reply_rx) = mpsc::channel();
        thread::Builder::new()
            .name("lumina-bt-radio-op".to_string())
            .spawn(move || {
                let _com = ComMtaGuard::enter();
                let res = set_radio_state(RadioKind::Bluetooth, enabled);
                let _ = reply_tx.send(res);
            })
            .map_err(|e| format!("Failed to spawn Bluetooth radio thread: {e}"))?;

        let result = match reply_rx.recv_timeout(Duration::from_secs(9)) {
            Ok(res) => res,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                let _ = self.tx.send(ConnectivityCmd::RefreshBluetoothSilent);
                return Err("Tiempo de espera agotado al cambiar Bluetooth.".to_string());
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                let _ = self.tx.send(ConnectivityCmd::RefreshBluetoothSilent);
                return Err("Error interno al cambiar Bluetooth.".to_string());
            }
        };

        match result {
            Ok(actual) => {
                let next_gen = self.refresh_gen.fetch_add(1, Ordering::AcqRel) + 1;
                if !actual {
                    store_bt_snapshot_and_emit(
                        &self.app,
                        &self.cache,
                        BluetoothMenuStateDto {
                            radio_on: false,
                            radio_available: true,
                            devices: Vec::new(),
                        },
                        true,
                    );
                    schedule_delayed_bt_refreshes(
                        self.tx.clone(),
                        Arc::clone(&self.refresh_gen),
                        next_gen,
                        Arc::clone(&self.shutdown_flag),
                        &[1800],
                    );
                } else {
                    let prev_devices = self
                        .cache
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .snapshot
                        .as_ref()
                        .map(|s| s.devices.clone())
                        .unwrap_or_default();
                    store_bt_snapshot_and_emit(
                        &self.app,
                        &self.cache,
                        BluetoothMenuStateDto {
                            radio_on: true,
                            radio_available: true,
                            devices: prev_devices,
                        },
                        true,
                    );
                    let _ = self.tx.send(ConnectivityCmd::RefreshBluetoothSilent);
                    schedule_delayed_bt_refreshes(
                        self.tx.clone(),
                        Arc::clone(&self.refresh_gen),
                        next_gen,
                        Arc::clone(&self.shutdown_flag),
                        &[700, 2000, 4000, 6500],
                    );
                }
                Ok(actual)
            }
            Err(e) => {
                let _ = self.tx.send(ConnectivityCmd::RefreshBluetoothSilent);
                Err(e)
            }
        }
    }

    pub fn set_bluetooth_device_connected(
        &self,
        container_id: &str,
        connect: bool,
    ) -> Result<(), String> {
        let target = normalize_container_id(container_id);
        if target.is_empty() {
            return Err("ContainerId vacío.".to_string());
        }

        let (reply_tx, reply_rx) = mpsc::channel();
        thread::Builder::new()
            .name("lumina-bt-dev-op".to_string())
            .spawn(move || {
                let _com = ComMtaGuard::enter();
                let res = set_bluetooth_device_connected_on_mta(&target, connect);
                let _ = reply_tx.send(res);
            })
            .map_err(|e| format!("Failed to spawn Bluetooth device thread: {e}"))?;

        let result = match reply_rx.recv_timeout(Duration::from_secs(15)) {
            Ok(res) => res,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                let _ = self.tx.send(ConnectivityCmd::RefreshBluetoothSilent);
                return Err(
                    "Tiempo de espera agotado al cambiar la conexión Bluetooth.".to_string(),
                );
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                let _ = self.tx.send(ConnectivityCmd::RefreshBluetoothSilent);
                return Err("Error interno al cambiar la conexión Bluetooth.".to_string());
            }
        };

        if result.is_ok() {
            let next_gen = self.refresh_gen.fetch_add(1, Ordering::AcqRel) + 1;
            schedule_delayed_bt_refreshes(
                self.tx.clone(),
                Arc::clone(&self.refresh_gen),
                next_gen,
                Arc::clone(&self.shutdown_flag),
                &[500, 1500, 3200, 5500],
            );
        }
        result
    }

    pub fn shutdown(&self) {
        self.shutdown_flag.store(true, Ordering::Release);
        self.refresh_gen.fetch_add(1, Ordering::AcqRel);
        let _ = self.tx.send(ConnectivityCmd::Shutdown);
    }
}

impl Drop for ConnectivityController {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_xml_special_characters() {
        assert_eq!(
            escape_xml(r#"A&B<C>"D"'E'"#),
            "A&amp;B&lt;C&gt;&quot;D&quot;&apos;E&apos;"
        );
    }

    #[test]
    fn builds_wifi_profile_xml_for_wpa3_wpa2_and_open() {
        let wpa3 = build_wifi_profile_xml("Mi & Red", "WPA3SAE", Some("clave<123>"));
        assert!(wpa3.contains("<name>Mi &amp; Red</name>"));
        assert!(wpa3.contains("<authentication>WPA3SAE</authentication>"));
        assert!(wpa3.contains("<encryption>AES</encryption>"));
        assert!(wpa3.contains("<keyMaterial>clave&lt;123&gt;</keyMaterial>"));

        let wpa2 = build_wifi_profile_xml("Casa", "WPA2PSK", Some("secreto"));
        assert!(wpa2.contains("<authentication>WPA2PSK</authentication>"));
        assert!(wpa2.contains("<keyMaterial>secreto</keyMaterial>"));

        let open = build_wifi_profile_xml("Cafe", "open", None);
        assert!(open.contains("<authentication>open</authentication>"));
        assert!(open.contains("<encryption>none</encryption>"));
        assert!(!open.contains("<sharedKey>"));
    }

    #[test]
    fn classifies_device_and_case_batteries() {
        assert_eq!(
            classify_bt_batteries(&[("realme Buds Air 5 Pro".to_string(), 40)]),
            (Some(40), None)
        );
        assert_eq!(
            classify_bt_batteries(&[
                ("Buds Pro".to_string(), 65),
                ("Charging Case".to_string(), 92),
            ]),
            (Some(65), Some(92))
        );
        assert_eq!(
            classify_bt_batteries(&[
                ("Estuche de carga".to_string(), 80),
                ("Earbuds".to_string(), 100),
            ]),
            (Some(100), Some(80))
        );
        assert_eq!(
            classify_bt_batteries(&[
                ("BLE Battery 1".to_string(), 55),
                ("BLE Battery 2".to_string(), 88),
            ]),
            (Some(55), Some(88))
        );
    }

    #[test]
    fn dedupes_bluetooth_devices_by_container_id() {
        let raw = vec![
            BluetoothDeviceDto {
                id: "ble-1".to_string(),
                container_id: "11111111-2222-3333-4444-555555555555".to_string(),
                name: "WH-1000XM5".to_string(),
                category: String::new(),
                connected: false,
                battery_pct: None,
                case_battery_pct: None,
                is_audio: false,
            },
            BluetoothDeviceDto {
                id: "classic-1".to_string(),
                container_id: "{11111111-2222-3333-4444-555555555555}".to_string(),
                name: "WH-1000XM5".to_string(),
                category: "Audio.Headphones".to_string(),
                connected: true,
                battery_pct: Some(85),
                case_battery_pct: Some(90),
                is_audio: true,
            },
            BluetoothDeviceDto {
                id: "mouse-1".to_string(),
                container_id: "{aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee}".to_string(),
                name: "MX Master 3S".to_string(),
                category: "Input.Mouse".to_string(),
                connected: false,
                battery_pct: Some(60),
                case_battery_pct: None,
                is_audio: false,
            },
        ];

        let deduped = dedupe_bluetooth_devices(raw);
        assert_eq!(deduped.len(), 2);
        assert_eq!(deduped[0].id, "classic-1");
        assert!(deduped[0].connected);
        assert!(deduped[0].is_audio);
        assert_eq!(deduped[0].battery_pct, Some(85));
        assert_eq!(deduped[1].name, "MX Master 3S");
        assert_eq!(deduped[1].battery_pct, None);
    }

    #[test]
    fn dedupe_ignores_unknown_category_and_prefers_classic_id() {
        let raw = vec![
            BluetoothDeviceDto {
                id: "BluetoothLE#BluetoothLE00:11:22:33:44:55".to_string(),
                container_id: "{22222222-3333-4444-5555-666666666666}".to_string(),
                name: "Buds Pro".to_string(),
                category: "Unknown".to_string(),
                connected: true,
                battery_pct: Some(72),
                case_battery_pct: None,
                is_audio: false,
            },
            BluetoothDeviceDto {
                id: "Bluetooth#Bluetooth00:11:22:33:44:55".to_string(),
                container_id: "22222222-3333-4444-5555-666666666666".to_string(),
                name: "Buds Pro".to_string(),
                category: "Communication.Headset.Bluetooth".to_string(),
                connected: false,
                battery_pct: None,
                case_battery_pct: None,
                is_audio: true,
            },
        ];

        let deduped = dedupe_bluetooth_devices(raw);
        assert_eq!(deduped.len(), 1);
        assert_eq!(deduped[0].id, "Bluetooth#Bluetooth00:11:22:33:44:55");
        assert_eq!(deduped[0].category, "Communication.Headset.Bluetooth");
        assert!(deduped[0].connected);
        assert!(deduped[0].is_audio);
        assert_eq!(deduped[0].battery_pct, Some(72));
    }

    #[test]
    fn resolve_bt_connected_requires_present_or_active_audio() {
        assert!(!resolve_bt_connected(true, false, false));
        assert!(!resolve_bt_connected(false, true, false));
        assert!(resolve_bt_connected(true, true, false));
        assert!(resolve_bt_connected(false, false, true));
        assert!(resolve_bt_connected(true, false, true));
    }

    #[test]
    fn bt_cache_refresh_policy_respects_force_staleness_and_in_flight() {
        assert!(should_refresh_bt_cache(true, true, Some(100), true));
        assert!(should_refresh_bt_cache(false, false, None, false));
        assert!(!should_refresh_bt_cache(false, true, Some(500), false));
        assert!(!should_refresh_bt_cache(false, true, Some(5000), true));
        assert!(should_refresh_bt_cache(false, true, Some(1501), false));
    }

    #[test]
    fn resolve_radio_availability_with_grace_holds_available_during_toggle() {
        assert_eq!(
            resolve_radio_availability_with_grace(Some(true), false, false),
            (true, true)
        );
        assert_eq!(
            resolve_radio_availability_with_grace(Some(false), true, false),
            (true, false)
        );
        assert_eq!(
            resolve_radio_availability_with_grace(None, true, true),
            (true, false)
        );
        assert_eq!(
            resolve_radio_availability_with_grace(None, true, false),
            (false, false)
        );
        assert_eq!(
            resolve_radio_availability_with_grace(None, false, true),
            (false, false)
        );
    }

    #[test]
    fn watcher_debounce_enforces_minimum_gap() {
        assert!(!should_debounce_watcher_event(1000, 0, 350));
        assert!(should_debounce_watcher_event(1200, 1000, 350));
        assert!(should_debounce_watcher_event(1349, 1000, 350));
        assert!(!should_debounce_watcher_event(1350, 1000, 350));
        assert!(!should_debounce_watcher_event(2000, 1000, 350));
    }

    #[test]
    #[ignore = "Live Windows Bluetooth hardware probe"]
    fn live_bluetooth_state_enumerates_fast() {
        let start = Instant::now();
        let res = get_bluetooth_state();
        let elapsed = start.elapsed();
        println!("live_bluetooth_state elapsed={elapsed:?} res={res:?}");
        let state = res.expect("get_bluetooth_state should succeed");
        assert!(
            elapsed < Duration::from_millis(2000),
            "expected fast Bluetooth enumeration (<2000ms), got {elapsed:?}"
        );
        assert!(state.radio_available, "expected Bluetooth radio available");
    }
}
