use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::thread;
use std::time::Duration;
use windows::core::w;
use windows::Win32::Foundation::FILETIME;
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE,
};
use windows::Win32::System::Performance::{
    PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW,
    PdhOpenQueryW, PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE, PDH_MORE_DATA,
};
use windows::Win32::System::SystemInformation::{
    GetTickCount64, GlobalMemoryStatusEx, MEMORYSTATUSEX,
};
use windows::Win32::System::Threading::GetSystemTimes;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuMetric {
    pub name: String,
    pub utilization_pct: f32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemMetrics {
    pub cpu_pct: f32,
    pub ram_pct: f32,
    pub ram_used_gb: f32,
    pub ram_total_gb: f32,
    pub gpus: Vec<GpuMetric>,
    pub uptime_sec: u64,
    pub net_rx_kbps: f32,
    pub net_tx_kbps: f32,
}

impl Default for SystemMetrics {
    fn default() -> Self {
        Self {
            cpu_pct: 0.0,
            ram_pct: 0.0,
            ram_used_gb: 0.0,
            ram_total_gb: 0.0,
            gpus: Vec::new(),
            uptime_sec: 0,
            net_rx_kbps: 0.0,
            net_tx_kbps: 0.0,
        }
    }
}

pub fn is_physical_network_instance(name: &str) -> bool {
    let low = name.trim().to_ascii_lowercase();
    if low.is_empty() {
        return false;
    }
    !low.contains("loopback")
        && !low.contains("isatap")
        && !low.contains("teredo")
        && !low.contains("6to4")
        && !low.contains("pseudo-interface")
        && !low.contains("wan miniport")
        && !low.contains("kernel debug")
}

fn filetime_to_u64(ft: FILETIME) -> u64 {
    ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64)
}

pub fn compute_cpu_pct(
    prev_idle: u64,
    prev_kernel: u64,
    prev_user: u64,
    idle: u64,
    kernel: u64,
    user: u64,
) -> f32 {
    let d_idle = idle.saturating_sub(prev_idle);
    let d_kernel = kernel.saturating_sub(prev_kernel);
    let d_user = user.saturating_sub(prev_user);
    // Win32 GetSystemTimes kernel time includes idle time
    let total = d_kernel.saturating_add(d_user);
    if total == 0 {
        return 0.0;
    }
    let busy = total.saturating_sub(d_idle);
    ((busy as f64 / total as f64) * 100.0).clamp(0.0, 100.0) as f32
}

pub fn parse_pdh_gpu_instance(instance: &str) -> Option<(i32, u32, String)> {
    let low = instance.to_ascii_lowercase();
    let luid_pos = low.find("_luid_")?;
    let after_luid = &low[luid_pos + 6..];
    let mut parts = after_luid.split('_');
    let high_hex = parts.next()?.strip_prefix("0x")?;
    let low_hex = parts.next()?.strip_prefix("0x")?;

    let high_u32 = u32::from_str_radix(high_hex, 16).ok()?;
    let low_u32 = u32::from_str_radix(low_hex, 16).ok()?;

    let eng_pos = low.find("_engtype_")?;
    let eng_type = low[eng_pos + 9..].to_string();
    Some((high_u32 as i32, low_u32, eng_type))
}

pub fn short_gpu_name(raw: &str) -> String {
    let trimmed = raw.trim();
    let clean = trimmed
        .replace("NVIDIA GeForce ", "")
        .replace(" Laptop GPU", "")
        .replace("AMD ", "")
        .replace("(TM)", "")
        .replace("(R)", "")
        .replace("Graphics", "")
        .trim()
        .to_string();
    if clean.is_empty() {
        trimmed.to_string()
    } else {
        clean
    }
}

fn utf16_z_to_string(slice: &[u16]) -> String {
    let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
    String::from_utf16_lossy(&slice[..end]).trim().to_string()
}

fn enumerate_gpu_adapters() -> Vec<((i32, u32), String)> {
    let mut out = Vec::new();
    unsafe {
        let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() else {
            return out;
        };
        let mut idx = 0u32;
        while let Ok(adapter) = factory.EnumAdapters1(idx) {
            idx += 1;
            if let Ok(desc) = adapter.GetDesc1() {
                if (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32) != 0 {
                    continue;
                }
                let raw_name = utf16_z_to_string(&desc.Description);
                let luid = (desc.AdapterLuid.HighPart, desc.AdapterLuid.LowPart);
                if !out.iter().any(|(existing_luid, _)| *existing_luid == luid) {
                    out.push((luid, short_gpu_name(&raw_name)));
                }
            }
        }
    }
    out
}

fn read_system_times() -> Option<(u64, u64, u64)> {
    unsafe {
        let mut idle = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        GetSystemTimes(Some(&mut idle), Some(&mut kernel), Some(&mut user)).ok()?;
        Some((
            filetime_to_u64(idle),
            filetime_to_u64(kernel),
            filetime_to_u64(user),
        ))
    }
}

pub fn read_total_system_ram_gb() -> f32 {
    let (_, _, total) = read_ram_metrics();
    (total * 10.0).round() / 10.0
}

fn read_ram_metrics() -> (f32, f32, f32) {
    unsafe {
        let mut mem = MEMORYSTATUSEX {
            dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
            ..Default::default()
        };
        if GlobalMemoryStatusEx(&mut mem).is_ok() && mem.ullTotalPhys > 0 {
            let gib = 1024.0_f64 * 1024.0 * 1024.0;
            let total_gb = (mem.ullTotalPhys as f64 / gib) as f32;
            let used_bytes = mem.ullTotalPhys.saturating_sub(mem.ullAvailPhys);
            let used_gb = (used_bytes as f64 / gib) as f32;
            let pct = ((used_bytes as f64 / mem.ullTotalPhys as f64) * 100.0).clamp(0.0, 100.0)
                as f32;
            (pct, used_gb, total_gb)
        } else {
            (0.0, 0.0, 0.0)
        }
    }
}

struct PdhGpuCollector {
    query: isize,
    counter: Option<isize>,
    net_rx_counter: Option<isize>,
    net_tx_counter: Option<isize>,
}

impl PdhGpuCollector {
    fn open() -> Option<Self> {
        unsafe {
            let mut query: isize = 0;
            if PdhOpenQueryW(None, 0, &mut query) != 0 {
                return None;
            }
            let mut gpu_counter: isize = 0;
            let counter = if PdhAddEnglishCounterW(
                query,
                w!(r"\GPU Engine(*)\Utilization Percentage"),
                0,
                &mut gpu_counter,
            ) == 0
            {
                Some(gpu_counter)
            } else {
                None
            };

            let mut rx_counter: isize = 0;
            let net_rx_counter = if PdhAddEnglishCounterW(
                query,
                w!(r"\Network Interface(*)\Bytes Received/sec"),
                0,
                &mut rx_counter,
            ) == 0
            {
                Some(rx_counter)
            } else {
                None
            };

            let mut tx_counter: isize = 0;
            let net_tx_counter = if PdhAddEnglishCounterW(
                query,
                w!(r"\Network Interface(*)\Bytes Sent/sec"),
                0,
                &mut tx_counter,
            ) == 0
            {
                Some(tx_counter)
            } else {
                None
            };

            if counter.is_none() && net_rx_counter.is_none() && net_tx_counter.is_none() {
                let _ = PdhCloseQuery(query);
                return None;
            }

            // Prime initial sample
            let _ = PdhCollectQueryData(query);
            Some(Self {
                query,
                counter,
                net_rx_counter,
                net_tx_counter,
            })
        }
    }

    unsafe fn sum_network_counter_kbps(counter: isize) -> f32 {
        let mut buf_size = 0u32;
        let mut item_count = 0u32;
        let st = PdhGetFormattedCounterArrayW(
            counter,
            PDH_FMT_DOUBLE,
            &mut buf_size,
            &mut item_count,
            None,
        );
        if st != PDH_MORE_DATA || buf_size == 0 {
            return 0.0;
        }
        let mut buf = vec![0u8; buf_size as usize];
        let ptr = buf.as_mut_ptr() as *mut PDH_FMT_COUNTERVALUE_ITEM_W;
        let st2 = PdhGetFormattedCounterArrayW(
            counter,
            PDH_FMT_DOUBLE,
            &mut buf_size,
            &mut item_count,
            Some(ptr),
        );
        if st2 != 0 {
            return 0.0;
        }
        let mut total_bps = 0.0_f64;
        let items = std::slice::from_raw_parts(ptr, item_count as usize);
        for item in items {
            if item.FmtValue.CStatus != 0 {
                continue;
            }
            let val = item.FmtValue.Anonymous.doubleValue;
            if val <= 0.0 || !val.is_finite() {
                continue;
            }
            if let Ok(inst_name) = item.szName.to_string() {
                if is_physical_network_instance(&inst_name) {
                    total_bps += val;
                }
            }
        }
        ((total_bps / 1024.0) * 10.0).round() as f32 / 10.0
    }

    fn collect_all(&self, adapters: &[((i32, u32), String)]) -> (Vec<GpuMetric>, f32, f32) {
        let mut per_luid_engines: HashMap<(i32, u32), HashMap<String, f64>> = HashMap::new();
        let mut net_rx_kbps = 0.0_f32;
        let mut net_tx_kbps = 0.0_f32;

        unsafe {
            if PdhCollectQueryData(self.query) == 0 {
                if let Some(counter) = self.counter {
                    let mut buf_size = 0u32;
                    let mut item_count = 0u32;
                    let st = PdhGetFormattedCounterArrayW(
                        counter,
                        PDH_FMT_DOUBLE,
                        &mut buf_size,
                        &mut item_count,
                        None,
                    );
                    if st == PDH_MORE_DATA && buf_size > 0 {
                        let mut buf = vec![0u8; buf_size as usize];
                        let ptr = buf.as_mut_ptr() as *mut PDH_FMT_COUNTERVALUE_ITEM_W;
                        let st2 = PdhGetFormattedCounterArrayW(
                            counter,
                            PDH_FMT_DOUBLE,
                            &mut buf_size,
                            &mut item_count,
                            Some(ptr),
                        );
                        if st2 == 0 {
                            let items = std::slice::from_raw_parts(ptr, item_count as usize);
                            for item in items {
                                if item.FmtValue.CStatus != 0 {
                                    continue;
                                }
                                let val = item.FmtValue.Anonymous.doubleValue;
                                if val <= 0.0 || val.is_nan() {
                                    continue;
                                }
                                if let Ok(inst_name) = item.szName.to_string() {
                                    if let Some((h, l, eng)) = parse_pdh_gpu_instance(&inst_name) {
                                        let eng_map = per_luid_engines.entry((h, l)).or_default();
                                        *eng_map.entry(eng).or_insert(0.0) += val;
                                    }
                                }
                            }
                        }
                    }
                }

                if let Some(rx_counter) = self.net_rx_counter {
                    net_rx_kbps = Self::sum_network_counter_kbps(rx_counter);
                }
                if let Some(tx_counter) = self.net_tx_counter {
                    net_tx_kbps = Self::sum_network_counter_kbps(tx_counter);
                }
            }
        }

        let gpus = adapters
            .iter()
            .map(|(luid, name)| {
                let pct = per_luid_engines
                    .get(luid)
                    .and_then(|engines| engines.values().copied().reduce(f64::max))
                    .unwrap_or(0.0)
                    .clamp(0.0, 100.0) as f32;
                GpuMetric {
                    name: name.clone(),
                    utilization_pct: (pct * 10.0).round() / 10.0,
                }
            })
            .collect();

        (gpus, net_rx_kbps, net_tx_kbps)
    }
}

impl Drop for PdhGpuCollector {
    fn drop(&mut self) {
        unsafe {
            let _ = PdhCloseQuery(self.query);
        }
    }
}

pub struct MetricsController {
    latest: Arc<RwLock<SystemMetrics>>,
    paused: Arc<AtomicBool>,
    power_saver: Arc<AtomicBool>,
}

impl MetricsController {
    pub fn new(on_change: Option<Box<dyn Fn(SystemMetrics) + Send + Sync>>) -> Arc<Self> {
        let latest = Arc::new(RwLock::new(SystemMetrics::default()));
        let paused = Arc::new(AtomicBool::new(false));
        let power_saver = Arc::new(AtomicBool::new(false));
        let latest_worker = Arc::clone(&latest);
        let paused_worker = Arc::clone(&paused);
        let power_saver_worker = Arc::clone(&power_saver);

        thread::Builder::new()
            .name("system-metrics-worker".to_string())
            .spawn(move || {
                let adapters = enumerate_gpu_adapters();
                let pdh = PdhGpuCollector::open();
                let mut prev_cpu = read_system_times().unwrap_or((0, 0, 0));

                // Initial quick sample after priming
                thread::sleep(Duration::from_millis(250));

                loop {
                    if !paused_worker.load(Ordering::Relaxed) {
                        let cur_cpu = read_system_times().unwrap_or(prev_cpu);
                        let cpu_pct = compute_cpu_pct(
                            prev_cpu.0, prev_cpu.1, prev_cpu.2, cur_cpu.0, cur_cpu.1, cur_cpu.2,
                        );
                        prev_cpu = cur_cpu;

                        let (ram_pct, ram_used_gb, ram_total_gb) = read_ram_metrics();
                        let (gpus, net_rx_kbps, net_tx_kbps) = match pdh.as_ref() {
                            Some(col) => col.collect_all(&adapters),
                            None => (
                                adapters
                                    .iter()
                                    .map(|(_, name)| GpuMetric {
                                        name: name.clone(),
                                        utilization_pct: 0.0,
                                    })
                                    .collect(),
                                0.0,
                                0.0,
                            ),
                        };
                        let uptime_sec = unsafe { GetTickCount64() / 1000 };

                        let metrics = SystemMetrics {
                            cpu_pct: (cpu_pct * 10.0).round() / 10.0,
                            ram_pct: (ram_pct * 10.0).round() / 10.0,
                            ram_used_gb: (ram_used_gb * 10.0).round() / 10.0,
                            ram_total_gb: (ram_total_gb * 10.0).round() / 10.0,
                            gpus,
                            uptime_sec,
                            net_rx_kbps,
                            net_tx_kbps,
                        };

                        *latest_worker.write().unwrap_or_else(|e| e.into_inner()) = metrics.clone();
                        if let Some(cb) = on_change.as_ref() {
                            cb(metrics);
                        }
                    }

                    let sleep_ms = if power_saver_worker.load(Ordering::Relaxed) {
                        3000
                    } else {
                        1500
                    };
                    thread::sleep(Duration::from_millis(sleep_ms));
                }
            })
            .expect("Failed to spawn system-metrics-worker thread");

        Arc::new(Self {
            latest,
            paused,
            power_saver,
        })
    }

    pub fn set_paused(&self, paused: bool) {
        self.paused.store(paused, Ordering::Relaxed);
    }

    pub fn set_power_saver(&self, enabled: bool) {
        self.power_saver.store(enabled, Ordering::Relaxed);
    }

    pub fn get_latest(&self) -> SystemMetrics {
        self.latest
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn probe_once() -> Result<SystemMetrics, String> {
        let adapters = enumerate_gpu_adapters();
        let pdh = PdhGpuCollector::open();
        let prev_cpu = read_system_times().unwrap_or((0, 0, 0));
        thread::sleep(Duration::from_millis(250));
        let cur_cpu = read_system_times().unwrap_or(prev_cpu);
        let cpu_pct = compute_cpu_pct(
            prev_cpu.0, prev_cpu.1, prev_cpu.2, cur_cpu.0, cur_cpu.1, cur_cpu.2,
        );
        let (ram_pct, ram_used_gb, ram_total_gb) = read_ram_metrics();
        let (gpus, net_rx_kbps, net_tx_kbps) = match pdh.as_ref() {
            Some(col) => col.collect_all(&adapters),
            None => (Vec::new(), 0.0, 0.0),
        };
        let uptime_sec = unsafe { GetTickCount64() / 1000 };

        Ok(SystemMetrics {
            cpu_pct: (cpu_pct * 10.0).round() / 10.0,
            ram_pct: (ram_pct * 10.0).round() / 10.0,
            ram_used_gb: (ram_used_gb * 10.0).round() / 10.0,
            ram_total_gb: (ram_total_gb * 10.0).round() / 10.0,
            gpus,
            uptime_sec,
            net_rx_kbps,
            net_tx_kbps,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compute_cpu_pct_excludes_idle_from_kernel() {
        // total = 1000 + 500 = 1500, idle = 750 -> busy = 750 -> 50%
        let pct = compute_cpu_pct(100, 200, 300, 850, 1200, 800);
        assert!((pct - 50.0).abs() < 1e-4);
        assert_eq!(compute_cpu_pct(10, 10, 10, 10, 10, 10), 0.0);
    }

    #[test]
    fn parse_pdh_gpu_instance_extracts_luid_and_engine() {
        let s = "pid_12904_luid_0x00000000_0x0000f441_phys_0_eng_0_engtype_3D";
        let parsed = parse_pdh_gpu_instance(s);
        assert_eq!(parsed, Some((0, 0xf441, "3d".to_string())));
        assert_eq!(parse_pdh_gpu_instance("invalid"), None);
    }

    #[test]
    fn short_gpu_name_cleans_vendor_noise() {
        assert_eq!(
            short_gpu_name("NVIDIA GeForce RTX 4060 Laptop GPU"),
            "RTX 4060"
        );
        assert_eq!(short_gpu_name("AMD Radeon(TM) 780M"), "Radeon 780M");
    }

    #[test]
    fn is_physical_network_instance_filters_virtual_adapters() {
        assert!(is_physical_network_instance("Intel[R] Wi-Fi 6 AX201 160MHz"));
        assert!(is_physical_network_instance("Realtek PCIe GbE Family Controller"));
        assert!(!is_physical_network_instance("Loopback Pseudo-Interface 1"));
        assert!(!is_physical_network_instance("isatap.{12345678-1234-1234-1234-1234567890AB}"));
        assert!(!is_physical_network_instance("Teredo Tunneling Pseudo-Interface"));
        assert!(!is_physical_network_instance("Microsoft 6to4 Adapter"));
        assert!(!is_physical_network_instance("WAN Miniport (IPv6)"));
        assert!(!is_physical_network_instance("Microsoft Kernel Debug Network Adapter"));
        assert!(!is_physical_network_instance("   "));
    }
}
