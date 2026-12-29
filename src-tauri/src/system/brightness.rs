use serde::Serialize;
use std::collections::HashMap;
use std::ffi::c_void;
use std::mem::size_of;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::thread;
use std::time::{Duration, Instant};
use windows::core::PCWSTR;
use windows::Win32::Devices::Display::{
    DestroyPhysicalMonitor, DisplayConfigGetDeviceInfo, GetDisplayConfigBufferSizes,
    GetNumberOfPhysicalMonitorsFromHMONITOR, GetPhysicalMonitorsFromHMONITOR,
    GetVCPFeatureAndVCPFeatureReply, QueryDisplayConfig, SetVCPFeature, DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME,
    DISPLAYCONFIG_MODE_INFO, DISPLAYCONFIG_MODE_INFO_TYPE_TARGET,
    DISPLAYCONFIG_OUTPUT_TECHNOLOGY_DISPLAYPORT_EMBEDDED,
    DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INTERNAL, DISPLAYCONFIG_OUTPUT_TECHNOLOGY_LVDS,
    DISPLAYCONFIG_OUTPUT_TECHNOLOGY_UDI_EMBEDDED, DISPLAYCONFIG_PATH_INFO,
    DISPLAYCONFIG_TARGET_DEVICE_NAME, DISPLAYCONFIG_VIDEO_OUTPUT_TECHNOLOGY, DISPLAYPOLICY_AC,
    DISPLAYPOLICY_DC, DISPLAY_BRIGHTNESS, IOCTL_VIDEO_QUERY_DISPLAY_BRIGHTNESS,
    IOCTL_VIDEO_QUERY_SUPPORTED_BRIGHTNESS, IOCTL_VIDEO_SET_DISPLAY_BRIGHTNESS,
    PHYSICAL_MONITOR, QDC_ONLY_ACTIVE_PATHS,
};
use windows::Win32::Foundation::{CloseHandle, BOOL, HANDLE, LPARAM, RECT};
use windows::Win32::Graphics::Gdi::{
    EnumDisplayDevicesW, EnumDisplayMonitors, GetMonitorInfoW, DISPLAY_DEVICEW,
    DISPLAY_DEVICE_ACTIVE, HDC, HMONITOR, MONITORINFO, MONITORINFOEXW,
};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    OPEN_EXISTING,
};
use windows::Win32::System::IO::DeviceIoControl;
use windows::Win32::UI::WindowsAndMessaging::{
    GetSystemMetrics, EDD_GET_DEVICE_INTERFACE_NAME, SM_CMONITORS,
};

const VCP_CODE_BRIGHTNESS: u8 = 0x10;
const MIN_MCCS_INTERVAL_MS: u64 = 40;
const DISPLAYPOLICY_BOTH: u8 = 3;
const OWN_WRITE_SUPPRESSION_MS: u64 = 850;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrightnessState {
    pub level: u32,
    pub supported: bool,
    pub source: String,
    pub wmi_count: usize,
    pub ddc_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrightnessSyncBenchmark {
    pub level: u32,
    pub wmi_count: usize,
    pub ddc_count: usize,
    pub ddc_write_ms: u64,
    pub internal_write_ms: u64,
    pub sync_elapsed_ms: u64,
    pub source: String,
}

pub fn clamp_brightness(level: u32) -> u32 {
    level.min(100)
}

pub fn nearest_supported_level(levels: &[u8], pct: u32) -> u8 {
    let clamped = clamp_brightness(pct) as i32;
    if levels.is_empty() {
        return clamped as u8;
    }
    levels
        .iter()
        .copied()
        .min_by_key(|&v| (v as i32 - clamped).abs())
        .unwrap_or(clamped as u8)
}

pub fn scale_vcp_brightness(pct: u32, max_val: u32) -> u32 {
    let clamped = clamp_brightness(pct);
    if max_val == 0 || max_val == 100 {
        clamped
    } else {
        ((clamped as f64 / 100.0) * max_val as f64).round() as u32
    }
}

pub fn compute_mccs_wait_ms(elapsed_ms: u64, min_interval_ms: u64) -> u64 {
    min_interval_ms.saturating_sub(elapsed_ms)
}

pub fn is_external_brightness_change(
    prev_observed: Option<u32>,
    observed: u32,
    _last_app_target: Option<u32>,
    elapsed_since_app_set_ms: Option<u64>,
) -> bool {
    if prev_observed == Some(observed) {
        return false;
    }
    // Suppress all intermediate hardware-ramp readings during our own recent writes.
    if elapsed_since_app_set_ms.is_some_and(|ms| ms < OWN_WRITE_SUPPRESSION_MS) {
        return false;
    }
    true
}

fn is_internal_technology(tech: DISPLAYCONFIG_VIDEO_OUTPUT_TECHNOLOGY) -> bool {
    tech == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INTERNAL
        || tech == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_DISPLAYPORT_EMBEDDED
        || tech == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_LVDS
        || tech == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_UDI_EMBEDDED
}

struct OwnedPhysicalMonitor(HANDLE);

impl Drop for OwnedPhysicalMonitor {
    fn drop(&mut self) {
        unsafe {
            let _ = DestroyPhysicalMonitor(self.0);
        }
    }
}

struct OwnedFileHandle(HANDLE);

impl Drop for OwnedFileHandle {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

struct InternalDisplay {
    file: OwnedFileHandle,
    supported_levels: Vec<u8>,
    name: String,
}

struct ExternalDdcDisplay {
    monitor: OwnedPhysicalMonitor,
    max_val: u32,
    name: String,
}

struct DiscoveredDisplays {
    internals: Vec<InternalDisplay>,
    externals: Vec<ExternalDdcDisplay>,
    initial_level: Option<u32>,
    source: String,
}

#[derive(Default)]
struct SyncState {
    target_seq: u64,
    target_level: u32,
    applied_seq: u64,
    last_ddc_write_ms: u64,
    last_internal_write_ms: u64,
    last_set_at: Option<Instant>,
}

type BrightnessChangeCallback = Arc<dyn Fn(BrightnessState) + Send + Sync>;

struct SyncHub {
    state: Mutex<SyncState>,
    cvar: Condvar,
    current_level: AtomicU32,
    internal_count: AtomicUsize,
    ddc_count: AtomicUsize,
    ready: AtomicBool,
    refresh_requested: AtomicBool,
    read_internal_requested: AtomicBool,
    power_saver: AtomicBool,
    source_label: RwLock<String>,
    on_external_change: Mutex<Option<BrightnessChangeCallback>>,
}

impl SyncHub {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(SyncState::default()),
            cvar: Condvar::new(),
            current_level: AtomicU32::new(70),
            internal_count: AtomicUsize::new(0),
            ddc_count: AtomicUsize::new(0),
            ready: AtomicBool::new(false),
            refresh_requested: AtomicBool::new(false),
            read_internal_requested: AtomicBool::new(false),
            power_saver: AtomicBool::new(false),
            source_label: RwLock::new("Detecting...".to_string()),
            on_external_change: Mutex::new(None),
        })
    }

    fn notify_external_change(&self, state: BrightnessState) {
        let cb = self
            .on_external_change
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(f) = cb {
            f(state);
        }
    }

    fn build_state(&self) -> BrightnessState {
        let wc = self.internal_count.load(Ordering::Relaxed);
        let dc = self.ddc_count.load(Ordering::Relaxed);
        BrightnessState {
            level: self.current_level.load(Ordering::Relaxed),
            supported: wc > 0 || dc > 0,
            source: self
                .source_label
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .clone(),
            wmi_count: wc,
            ddc_count: dc,
        }
    }
}

fn utf16_z_to_string(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end]).trim().to_string()
}

unsafe extern "system" fn collect_hmonitors(
    hmon: HMONITOR,
    _: HDC,
    _: *mut RECT,
    lparam: LPARAM,
) -> BOOL {
    let list = &mut *(lparam.0 as *mut Vec<HMONITOR>);
    list.push(hmon);
    BOOL(1)
}

fn enum_hmonitors() -> Vec<HMONITOR> {
    let mut list: Vec<HMONITOR> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(
            HDC::default(),
            None,
            Some(collect_hmonitors),
            LPARAM(&mut list as *mut _ as isize),
        );
    }
    list
}

fn normalize_device_id(buf: &[u16]) -> String {
    utf16_z_to_string(buf).to_ascii_uppercase()
}

unsafe fn query_target_device_map() -> HashMap<String, DISPLAYCONFIG_TARGET_DEVICE_NAME> {
    let mut map = HashMap::new();
    let mut path_count = 0u32;
    let mut mode_count = 0u32;
    if GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut path_count, &mut mode_count).is_err()
    {
        return map;
    }
    let mut paths = vec![DISPLAYCONFIG_PATH_INFO::default(); path_count as usize];
    let mut modes = vec![DISPLAYCONFIG_MODE_INFO::default(); mode_count as usize];
    if QueryDisplayConfig(
        QDC_ONLY_ACTIVE_PATHS,
        &mut path_count,
        paths.as_mut_ptr(),
        &mut mode_count,
        modes.as_mut_ptr(),
        None,
    )
    .is_err()
    {
        return map;
    }

    for mode in modes {
        if mode.infoType != DISPLAYCONFIG_MODE_INFO_TYPE_TARGET {
            continue;
        }
        let mut target_name = DISPLAYCONFIG_TARGET_DEVICE_NAME::default();
        target_name.header.size = size_of::<DISPLAYCONFIG_TARGET_DEVICE_NAME>() as u32;
        target_name.header.adapterId = mode.adapterId;
        target_name.header.id = mode.id;
        target_name.header.r#type = DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME;
        if DisplayConfigGetDeviceInfo(&mut target_name.header) == 0 {
            let key = normalize_device_id(&target_name.monitorDevicePath);
            if !key.is_empty() {
                map.insert(key, target_name);
            }
        }
    }
    map
}

unsafe fn get_display_devices_for_hmonitor(hmon: HMONITOR) -> Vec<DISPLAY_DEVICEW> {
    let mut mi = MONITORINFOEXW::default();
    mi.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    if !GetMonitorInfoW(hmon, &mut mi as *mut _ as *mut MONITORINFO).as_bool() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut idx = 0u32;
    loop {
        let mut dev = DISPLAY_DEVICEW {
            cb: size_of::<DISPLAY_DEVICEW>() as u32,
            ..Default::default()
        };
        if !EnumDisplayDevicesW(
            PCWSTR(mi.szDevice.as_ptr()),
            idx,
            &mut dev,
            EDD_GET_DEVICE_INTERFACE_NAME,
        )
        .as_bool()
        {
            break;
        }
        idx += 1;
        if (dev.StateFlags & DISPLAY_DEVICE_ACTIVE) != 0 {
            out.push(dev);
        }
    }
    out
}

unsafe fn ioctl_query_supported(handle: HANDLE) -> Vec<u8> {
    let mut bytes_returned = 0u32;
    let mut buf = [0u8; 256];
    let ok = DeviceIoControl(
        handle,
        IOCTL_VIDEO_QUERY_SUPPORTED_BRIGHTNESS,
        None,
        0,
        Some(buf.as_mut_ptr() as *mut c_void),
        buf.len() as u32,
        Some(&mut bytes_returned),
        None,
    )
    .is_ok();
    if ok && bytes_returned > 0 {
        buf[..(bytes_returned as usize).min(buf.len())].to_vec()
    } else {
        (0u8..=100u8).collect()
    }
}

unsafe fn ioctl_query_brightness(handle: HANDLE) -> Option<u32> {
    let mut bytes_returned = 0u32;
    let mut db = DISPLAY_BRIGHTNESS::default();
    DeviceIoControl(
        handle,
        IOCTL_VIDEO_QUERY_DISPLAY_BRIGHTNESS,
        None,
        0,
        Some(&mut db as *mut DISPLAY_BRIGHTNESS as *mut c_void),
        size_of::<DISPLAY_BRIGHTNESS>() as u32,
        Some(&mut bytes_returned),
        None,
    )
    .ok()?;

    match db.ucDisplayPolicy as u32 {
        DISPLAYPOLICY_AC => Some(clamp_brightness(db.ucACBrightness as u32)),
        DISPLAYPOLICY_DC => Some(clamp_brightness(db.ucDCBrightness as u32)),
        _ => Some(clamp_brightness(db.ucACBrightness as u32)),
    }
}

unsafe fn ioctl_set_brightness(handle: HANDLE, value: u8) -> bool {
    let mut db = DISPLAY_BRIGHTNESS {
        ucACBrightness: value,
        ucDCBrightness: value,
        ucDisplayPolicy: DISPLAYPOLICY_BOTH,
    };
    let mut bytes_returned = 0u32;
    DeviceIoControl(
        handle,
        IOCTL_VIDEO_SET_DISPLAY_BRIGHTNESS,
        Some(&mut db as *mut DISPLAY_BRIGHTNESS as *mut c_void),
        size_of::<DISPLAY_BRIGHTNESS>() as u32,
        None,
        0,
        Some(&mut bytes_returned),
        None,
    )
    .is_ok()
}

/// Discovers every active display ONCE and assigns exclusive ownership:
/// - Internal laptop panels -> cached IOCTL file handle (never touched by DDC/CI)
/// - External monitors -> cached PHYSICAL_MONITOR handle (probed via DDC/CI once; zero reads during drag)
fn discover_displays() -> DiscoveredDisplays {
    let mut internals: Vec<InternalDisplay> = Vec::new();
    let mut externals: Vec<ExternalDdcDisplay> = Vec::new();
    let mut initial_internal: Option<u32> = None;
    let mut initial_external: Option<u32> = None;

    unsafe {
        let target_map = query_target_device_map();

        for hmon in enum_hmonitors() {
            let mut count = 0u32;
            if GetNumberOfPhysicalMonitorsFromHMONITOR(hmon, &mut count).is_err() || count == 0 {
                continue;
            }
            let mut raw_pms = vec![PHYSICAL_MONITOR::default(); count as usize];
            if GetPhysicalMonitorsFromHMONITOR(hmon, &mut raw_pms).is_err() {
                continue;
            }
            // Immediately wrap all handles in RAII guards
            let pms: Vec<(OwnedPhysicalMonitor, String)> = raw_pms
                .into_iter()
                .map(|pm| {
                    let desc_buf = pm.szPhysicalMonitorDescription;
                    let desc = utf16_z_to_string(&desc_buf);
                    (OwnedPhysicalMonitor(pm.hPhysicalMonitor), desc)
                })
                .collect();

            let devs = get_display_devices_for_hmonitor(hmon);

            for (idx, (owned_pm, pm_desc)) in pms.into_iter().enumerate() {
                let mut handled_as_internal = false;
                let mut friendly_name = pm_desc.clone();

                if let Some(dev) = devs.get(idx) {
                    let dev_id_norm = normalize_device_id(&dev.DeviceID);
                    if let Some(info) = target_map.get(&dev_id_norm) {
                        let fn_name = utf16_z_to_string(&info.monitorFriendlyDeviceName);
                        if !fn_name.is_empty() {
                            friendly_name = fn_name;
                        }
                        if is_internal_technology(info.outputTechnology) {
                            if let Ok(file_h) = CreateFileW(
                                PCWSTR(dev.DeviceID.as_ptr()),
                                (FILE_GENERIC_READ | FILE_GENERIC_WRITE).0,
                                FILE_SHARE_READ | FILE_SHARE_WRITE,
                                None,
                                OPEN_EXISTING,
                                Default::default(),
                                None,
                            ) {
                                let levels = ioctl_query_supported(file_h);
                                if initial_internal.is_none() {
                                    initial_internal = ioctl_query_brightness(file_h);
                                }
                                let dev_name = utf16_z_to_string(&dev.DeviceName);
                                internals.push(InternalDisplay {
                                    file: OwnedFileHandle(file_h),
                                    supported_levels: levels,
                                    name: if friendly_name.is_empty() {
                                        dev_name
                                    } else {
                                        friendly_name.clone()
                                    },
                                });
                                handled_as_internal = true;
                                // `owned_pm` drops here -> DDC/CI never touches the internal panel
                            }
                        }
                    }
                }

                if handled_as_internal {
                    continue;
                }

                // External monitor path: probe DDC/CI VCP 0x10 ONCE during discovery
                let mut current = 0u32;
                let mut max_val = 100u32;
                if GetVCPFeatureAndVCPFeatureReply(
                    owned_pm.0,
                    VCP_CODE_BRIGHTNESS,
                    None,
                    &mut current,
                    Some(&mut max_val),
                ) != 0
                {
                    let safe_max = if max_val == 0 { 100 } else { max_val };
                    if initial_external.is_none() {
                        let pct = ((current as f64 / safe_max as f64) * 100.0).round() as u32;
                        initial_external = Some(clamp_brightness(pct));
                    }
                    externals.push(ExternalDdcDisplay {
                        monitor: owned_pm,
                        max_val: safe_max,
                        name: if friendly_name.is_empty() {
                            "DDC/CI Monitor".to_string()
                        } else {
                            friendly_name
                        },
                    });
                }
            }
        }
    }

    let source = match (!internals.is_empty(), !externals.is_empty()) {
        (true, true) => {
            let int_name = internals
                .first()
                .map(|d| d.name.as_str())
                .unwrap_or("Interna");
            let ext_name = externals
                .first()
                .map(|d| d.name.as_str())
                .unwrap_or("DDC/CI");
            format!("IOCTL: {int_name} + DDC/CI: {ext_name}")
        }
        (true, false) => format!(
            "IOCTL: {}",
            internals
                .first()
                .map(|d| d.name.as_str())
                .unwrap_or("Interna")
        ),
        (false, true) => format!(
            "DDC/CI: {}",
            externals
                .first()
                .map(|d| d.name.as_str())
                .unwrap_or("Externa")
        ),
        (false, false) => "Unsupported".to_string(),
    };

    DiscoveredDisplays {
        internals,
        externals,
        initial_level: initial_internal.or(initial_external),
        source,
    }
}

fn sync_hub_metadata(hub: &SyncHub, disp: &DiscoveredDisplays) {
    hub.internal_count
        .store(disp.internals.len(), Ordering::Relaxed);
    hub.ddc_count.store(disp.externals.len(), Ordering::Relaxed);
    *hub.source_label.write().unwrap_or_else(|e| e.into_inner()) = disp.source.clone();
}

/// Single dedicated worker owning ALL physical display handles (both IOCTL internal and DDC/CI external).
/// Eliminates cross-thread I2C contention and executes DDC/CI + Internal backlight writes in strict lockstep.
fn spawn_brightness_worker(hub: Arc<SyncHub>) {
    thread::Builder::new()
        .name("brightness-worker".to_string())
        .spawn(move || {
            let mut displays = discover_displays();
            sync_hub_metadata(&hub, &displays);
            if let Some(lvl) = displays.initial_level {
                hub.current_level.store(lvl, Ordering::Relaxed);
                let mut guard = hub.state.lock().unwrap_or_else(|e| e.into_inner());
                guard.target_level = lvl;
            }
            hub.ready.store(true, Ordering::Release);
            hub.cvar.notify_all();

            let mut last_cmons = unsafe { GetSystemMetrics(SM_CMONITORS) };
            let mut last_ddc_finished: Option<Instant> = None;
            let mut last_rediscover_at: Option<Instant> = None;
            let mut last_observed_internal: Option<u32> = displays
                .internals
                .first()
                .and_then(|d| unsafe { ioctl_query_brightness(d.file.0) });
            let mut last_app_set_at: Option<Instant> = None;
            let mut last_app_target: Option<u32> = None;
            const REDISCOVER_COOLDOWN: Duration = Duration::from_secs(5);

            loop {
                let cmons = unsafe { GetSystemMetrics(SM_CMONITORS) };
                if cmons != last_cmons || hub.refresh_requested.swap(false, Ordering::AcqRel) {
                    last_cmons = cmons;
                    displays = discover_displays();
                    sync_hub_metadata(&hub, &displays);
                    last_observed_internal = displays
                        .internals
                        .first()
                        .and_then(|d| unsafe { ioctl_query_brightness(d.file.0) });
                    last_rediscover_at = None;
                    hub.cvar.notify_all();
                }

                if hub.read_internal_requested.swap(false, Ordering::AcqRel) {
                    if let Some(first_int) = displays.internals.first() {
                        if let Some(lvl) = unsafe { ioctl_query_brightness(first_int.file.0) } {
                            hub.current_level.store(lvl, Ordering::Relaxed);
                            last_observed_internal = Some(lvl);
                        }
                    }
                    hub.cvar.notify_all();
                }

                let poll_interval = if !displays.internals.is_empty() {
                    Duration::from_millis(if hub.power_saver.load(Ordering::Relaxed) {
                        110
                    } else {
                        35
                    })
                } else {
                    Duration::from_millis(500)
                };

                let has_work = {
                    let mut guard = hub.state.lock().unwrap_or_else(|e| e.into_inner());
                    while guard.target_seq <= guard.applied_seq
                        && !hub.refresh_requested.load(Ordering::Relaxed)
                        && !hub.read_internal_requested.load(Ordering::Relaxed)
                    {
                        let (g, res) = hub
                            .cvar
                            .wait_timeout(guard, poll_interval)
                            .unwrap_or_else(|e| e.into_inner());
                        guard = g;
                        if res.timed_out() {
                            break;
                        }
                    }
                    guard.target_seq > guard.applied_seq
                };

                if !has_work {
                    // Instant external brightness key detection on internal panel IOCTL handle
                    if let Some(first_int) = displays.internals.first() {
                        if let Some(lvl) = unsafe { ioctl_query_brightness(first_int.file.0) } {
                            let elapsed_ms =
                                last_app_set_at.map(|t| t.elapsed().as_millis() as u64);
                            if lvl != last_observed_internal.unwrap_or(u32::MAX) {
                                if is_external_brightness_change(
                                    last_observed_internal,
                                    lvl,
                                    last_app_target,
                                    elapsed_ms,
                                ) {
                                    last_observed_internal = Some(lvl);
                                    hub.current_level.store(lvl, Ordering::Relaxed);
                                    {
                                        let mut guard =
                                            hub.state.lock().unwrap_or_else(|e| e.into_inner());
                                        guard.target_level = lvl;
                                    }

                                    // Notify immediately before synchronous DDC/CI writes so OSD suppression is instant
                                    let state = hub.build_state();
                                    hub.notify_external_change(state);

                                    // Sync external DDC/CI monitors respecting >= 40ms MCCS cadence
                                    let mut interrupted_by_app = false;
                                    if !displays.externals.is_empty() {
                                        if let Some(prev) = last_ddc_finished {
                                            let wait_ms = compute_mccs_wait_ms(
                                                prev.elapsed().as_millis() as u64,
                                                MIN_MCCS_INTERVAL_MS,
                                            );
                                            if wait_ms > 0 {
                                                let guard = hub
                                                    .state
                                                    .lock()
                                                    .unwrap_or_else(|e| e.into_inner());
                                                let (g, _) = hub
                                                    .cvar
                                                    .wait_timeout(
                                                        guard,
                                                        Duration::from_millis(wait_ms),
                                                    )
                                                    .unwrap_or_else(|e| e.into_inner());
                                                interrupted_by_app =
                                                    g.target_seq > g.applied_seq;
                                            }
                                        }
                                        if !interrupted_by_app {
                                            for ext in &displays.externals {
                                                let scaled = scale_vcp_brightness(lvl, ext.max_val);
                                                unsafe {
                                                    let _ = SetVCPFeature(
                                                        ext.monitor.0,
                                                        VCP_CODE_BRIGHTNESS,
                                                        scaled,
                                                    );
                                                }
                                            }
                                            last_ddc_finished = Some(Instant::now());
                                        }
                                    }
                                } else {
                                    last_observed_internal = Some(lvl);
                                }
                            }
                        }
                    }
                    continue;
                }

                // Pace DDC/CI I2C transactions to >= 40ms while coalescing any newer slider moves
                if !displays.externals.is_empty() {
                    if let Some(prev) = last_ddc_finished {
                        let wait_ms = compute_mccs_wait_ms(
                            prev.elapsed().as_millis() as u64,
                            MIN_MCCS_INTERVAL_MS,
                        );
                        if wait_ms > 0 {
                            let guard = hub.state.lock().unwrap_or_else(|e| e.into_inner());
                            let _ = hub
                                .cvar
                                .wait_timeout(guard, Duration::from_millis(wait_ms))
                                .unwrap_or_else(|e| e.into_inner());
                        }
                    }
                }

                // Snapshot the latest coalesced target right before writing hardware
                let (seq, level) = {
                    let guard = hub.state.lock().unwrap_or_else(|e| e.into_inner());
                    (guard.target_seq, guard.target_level)
                };

                // 1. Write external monitor(s) via cached DDC/CI first (zero reads, zero collisions)
                let t_ddc = Instant::now();
                let mut ddc_failed = false;
                for ext in &displays.externals {
                    let scaled = scale_vcp_brightness(level, ext.max_val);
                    let ok = unsafe {
                        SetVCPFeature(ext.monitor.0, VCP_CODE_BRIGHTNESS, scaled) != 0
                    };
                    if !ok {
                        ddc_failed = true;
                    }
                }
                let can_rediscover = last_rediscover_at
                    .map(|t| t.elapsed() >= REDISCOVER_COOLDOWN)
                    .unwrap_or(true);
                let mut rediscovered_this_cycle = false;
                if ddc_failed && can_rediscover {
                    last_rediscover_at = Some(Instant::now());
                    rediscovered_this_cycle = true;
                    displays = discover_displays();
                    sync_hub_metadata(&hub, &displays);
                    for ext in &displays.externals {
                        let scaled = scale_vcp_brightness(level, ext.max_val);
                        unsafe {
                            let _ = SetVCPFeature(ext.monitor.0, VCP_CODE_BRIGHTNESS, scaled);
                        }
                    }
                }
                let ddc_write_ms = if displays.externals.is_empty() {
                    0
                } else {
                    last_ddc_finished = Some(Instant::now());
                    t_ddc.elapsed().as_millis() as u64
                };

                // 2. Immediately apply the exact same level to internal laptop display(s) via IOCTL (<1ms)
                let t_int = Instant::now();
                let mut int_failed = false;
                let mut applied_internal_val: Option<u32> = None;
                for int_disp in &displays.internals {
                    let val = nearest_supported_level(&int_disp.supported_levels, level);
                    if applied_internal_val.is_none() {
                        applied_internal_val = Some(val as u32);
                    }
                    if !unsafe { ioctl_set_brightness(int_disp.file.0, val) } {
                        int_failed = true;
                    }
                }
                if int_failed && !rediscovered_this_cycle && can_rediscover {
                    last_rediscover_at = Some(Instant::now());
                    displays = discover_displays();
                    sync_hub_metadata(&hub, &displays);
                    for int_disp in &displays.internals {
                        let val = nearest_supported_level(&int_disp.supported_levels, level);
                        if applied_internal_val.is_none() {
                            applied_internal_val = Some(val as u32);
                        }
                        unsafe {
                            let _ = ioctl_set_brightness(int_disp.file.0, val);
                        }
                    }
                }
                let internal_write_ms = if displays.internals.is_empty() {
                    0
                } else {
                    t_int.elapsed().as_millis() as u64
                };

                last_app_set_at = Some(Instant::now());
                last_app_target = Some(level);
                if let Some(applied) = applied_internal_val {
                    last_observed_internal = Some(applied);
                }

                {
                    let mut guard = hub.state.lock().unwrap_or_else(|e| e.into_inner());
                    guard.applied_seq = seq;
                    guard.last_ddc_write_ms = ddc_write_ms;
                    guard.last_internal_write_ms = internal_write_ms;
                }
                hub.cvar.notify_all();
            }
        })
        .expect("Failed to spawn brightness-worker thread");
}

pub struct BrightnessController {
    hub: Arc<SyncHub>,
}

impl BrightnessController {
    pub fn new() -> Arc<Self> {
        let hub = SyncHub::new();
        spawn_brightness_worker(Arc::clone(&hub));
        Arc::new(Self { hub })
    }

    fn wait_until_ready(&self) {
        if self.hub.ready.load(Ordering::Acquire) {
            return;
        }
        let deadline = Instant::now() + Duration::from_millis(1500);
        let mut guard = self.hub.state.lock().unwrap_or_else(|e| e.into_inner());
        while !self.hub.ready.load(Ordering::Acquire) {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                break;
            }
            let (g, _) = self
                .hub
                .cvar
                .wait_timeout(guard, rem)
                .unwrap_or_else(|e| e.into_inner());
            guard = g;
        }
    }

    pub fn get_state(&self) -> Result<BrightnessState, String> {
        self.wait_until_ready();

        let should_poll_internal = {
            let guard = self.hub.state.lock().unwrap_or_else(|e| e.into_inner());
            let idle = guard
                .last_set_at
                .map(|t| t.elapsed() >= Duration::from_millis(600))
                .unwrap_or(true);
            idle && self.hub.internal_count.load(Ordering::Relaxed) > 0
        };

        if should_poll_internal {
            self.hub
                .read_internal_requested
                .store(true, Ordering::Release);
            self.hub.cvar.notify_all();
            let deadline = Instant::now() + Duration::from_millis(80);
            let mut guard = self.hub.state.lock().unwrap_or_else(|e| e.into_inner());
            while self.hub.read_internal_requested.load(Ordering::Acquire) {
                let rem = deadline.saturating_duration_since(Instant::now());
                if rem.is_zero() {
                    break;
                }
                let (g, _) = self
                    .hub
                    .cvar
                    .wait_timeout(guard, rem)
                    .unwrap_or_else(|e| e.into_inner());
                guard = g;
            }
        }

        Ok(self.hub.build_state())
    }

    /// Non-blocking brightness update (<0.05ms IPC): wakes the lockstep worker with latest-value coalescing.
    pub fn set_brightness(&self, level: u32) -> Result<BrightnessState, String> {
        self.wait_until_ready();
        let clamped = clamp_brightness(level);
        self.hub.current_level.store(clamped, Ordering::Relaxed);
        {
            let mut guard = self.hub.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.target_seq += 1;
            guard.target_level = clamped;
            guard.last_set_at = Some(Instant::now());
        }
        self.hub.cvar.notify_all();
        Ok(self.hub.build_state())
    }

    pub fn set_on_external_change(&self, cb: Box<dyn Fn(BrightnessState) + Send + Sync>) {
        *self
            .hub
            .on_external_change
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(Arc::from(cb));
    }

    pub fn set_power_saver(&self, enabled: bool) {
        self.hub.power_saver.store(enabled, Ordering::Relaxed);
        self.hub.cvar.notify_all();
    }

    pub fn request_refresh(&self) {
        self.hub.refresh_requested.store(true, Ordering::Release);
        self.hub.cvar.notify_all();
    }

    pub fn benchmark_same_level_sync(&self) -> Result<BrightnessSyncBenchmark, String> {
        let initial = self.get_state()?;
        let start = Instant::now();

        let seq = {
            let mut guard = self.hub.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.target_seq += 1;
            guard.target_level = initial.level;
            guard.last_set_at = Some(Instant::now());
            guard.target_seq
        };
        self.hub.cvar.notify_all();

        let (ddc_write_ms, internal_write_ms) = {
            let deadline = Instant::now() + Duration::from_millis(1500);
            let mut guard = self.hub.state.lock().unwrap_or_else(|e| e.into_inner());
            while guard.applied_seq < seq {
                let rem = deadline.saturating_duration_since(Instant::now());
                if rem.is_zero() {
                    break;
                }
                let (g, _) = self
                    .hub
                    .cvar
                    .wait_timeout(guard, rem)
                    .unwrap_or_else(|e| e.into_inner());
                guard = g;
            }
            (guard.last_ddc_write_ms, guard.last_internal_write_ms)
        };

        let elapsed = start.elapsed().as_millis() as u64;
        let state = self.hub.build_state();
        Ok(BrightnessSyncBenchmark {
            level: state.level,
            wmi_count: state.wmi_count,
            ddc_count: state.ddc_count,
            ddc_write_ms,
            internal_write_ms,
            sync_elapsed_ms: elapsed,
            source: state.source,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn brightness_clamping_caps_at_100() {
        assert_eq!(clamp_brightness(0), 0);
        assert_eq!(clamp_brightness(70), 70);
        assert_eq!(clamp_brightness(145), 100);
    }

    #[test]
    fn nearest_supported_selects_closest_step() {
        let steps = [0, 10, 25, 50, 75, 100];
        assert_eq!(nearest_supported_level(&steps, 27), 25);
        assert_eq!(nearest_supported_level(&steps, 70), 75);
        assert_eq!(nearest_supported_level(&[], 64), 64);
    }

    #[test]
    fn scale_vcp_maps_percentage_to_monitor_max() {
        assert_eq!(scale_vcp_brightness(50, 100), 50);
        assert_eq!(scale_vcp_brightness(50, 255), 128);
        assert_eq!(scale_vcp_brightness(100, 64), 64);
        assert_eq!(scale_vcp_brightness(140, 200), 200);
    }

    #[test]
    fn mccs_wait_enforces_minimum_spacing() {
        assert_eq!(compute_mccs_wait_ms(12, 40), 28);
        assert_eq!(compute_mccs_wait_ms(40, 40), 0);
        assert_eq!(compute_mccs_wait_ms(75, 40), 0);
    }

    #[test]
    fn external_brightness_detection_filters_own_recent_writes() {
        // Same value as before is never a change
        assert!(!is_external_brightness_change(Some(50), 50, None, None));
        // Real external change (no recent app write)
        assert!(is_external_brightness_change(Some(50), 60, None, None));
        // Echo of our own recent write (<850ms, matching target)
        assert!(!is_external_brightness_change(
            Some(50),
            60,
            Some(60),
            Some(120)
        ));
        // Intermediate AMD/driver hardware ramp value (56 != target 70) within <850ms -> suppressed
        assert!(!is_external_brightness_change(
            Some(50),
            56,
            Some(70),
            Some(35)
        ));
        assert!(!is_external_brightness_change(
            Some(56),
            64,
            Some(70),
            Some(500)
        ));
        assert!(!is_external_brightness_change(
            Some(64),
            69,
            Some(70),
            Some(OWN_WRITE_SUPPRESSION_MS - 1)
        ));
        // Real external change once cooldown expires (>=850ms)
        assert!(is_external_brightness_change(
            Some(50),
            60,
            Some(60),
            Some(OWN_WRITE_SUPPRESSION_MS)
        ));
        assert!(is_external_brightness_change(
            Some(70),
            55,
            Some(70),
            Some(900)
        ));
    }
}
