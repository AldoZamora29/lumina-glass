pub mod taskbar;
pub mod win_key;
pub mod windows_enum;

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::thread;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::{
    GetClassNameW, GetForegroundWindow, GetWindowLongW, GetWindowThreadProcessId, GWL_EXSTYLE,
    WS_EX_TOOLWINDOW,
};
use windows_enum::{
    activate_or_toggle_windows, capture_window_preview_data_url, close_background_app_windows,
    close_windows, enumerate_hidden_app_windows, enumerate_notify_icon_settings,
    enumerate_visible_windows, extract_icon_data_url, friendly_app_name, is_excluded_shell_host,
    launch_path, normalize_app_key, pids_from_hwnds, read_window_preview_meta,
    resolve_app_exec_link, scan_installed_apps, snapshot_current_session_processes,
    InstalledAppEntry, RunningWindow,
};
pub use windows_enum::AppWindowPreviewDto;

const ICON_RETRY_INTERVAL: Duration = Duration::from_secs(12);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedApp {
    pub id: String,
    pub name: String,
    pub exe_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DockItemDto {
    pub id: String,
    pub name: String,
    pub exe_path: String,
    pub icon_data_url: Option<String>,
    pub pinned: bool,
    pub running: bool,
    pub active: bool,
    pub minimized: bool,
    pub window_count: usize,
    pub hwnds: Vec<isize>,
    pub elevated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundAppDto {
    pub id: String,
    pub name: String,
    pub tooltip: String,
    pub exe_path: String,
    pub icon_data_url: Option<String>,
    pub pids: Vec<u32>,
    pub hwnds: Vec<isize>,
    pub has_visible_window: bool,
    pub is_tray_registered: bool,
    pub elevated: bool,
    pub is_self: bool,
}

pub fn default_pinned_apps() -> Vec<PinnedApp> {
    let win_dir = std::env::var("WINDIR").unwrap_or_else(|_| r"C:\Windows".to_string());
    let local_app = std::env::var("LOCALAPPDATA").unwrap_or_default();
    let app_data = std::env::var("APPDATA").unwrap_or_default();
    let pf = std::env::var("ProgramFiles").unwrap_or_else(|_| r"C:\Program Files".to_string());
    let pf86 =
        std::env::var("ProgramFiles(x86)").unwrap_or_else(|_| r"C:\Program Files (x86)".to_string());

    let mut candidates = vec![
        format!(r"{win_dir}\explorer.exe"),
        format!(r"{pf86}\Microsoft\Edge\Application\msedge.exe"),
        format!(r"{pf}\Google\Chrome\Application\chrome.exe"),
        format!(r"{local_app}\Programs\Microsoft VS Code\Code.exe"),
        format!(r"{local_app}\Microsoft\WindowsApps\wt.exe"),
        format!(r"{win_dir}\System32\notepad.exe"),
        format!(r"{app_data}\Spotify\Spotify.exe"),
    ];

    // If neither Edge nor Chrome was in standard locations, keep System32 PowerShell as fallback
    candidates.push(format!(
        r"{win_dir}\System32\WindowsPowerShell\v1.0\powershell.exe"
    ));

    let mut pins = Vec::new();
    let mut has_terminal = false;
    for raw in candidates {
        if raw.is_empty() || !Path::new(&raw).exists() {
            continue;
        }
        let lower = raw.to_ascii_lowercase();
        if lower.ends_with("wt.exe") {
            has_terminal = true;
        }
        if lower.ends_with("powershell.exe") && has_terminal {
            continue;
        }
        let id = normalize_app_key(&raw);
        let name = friendly_app_name(&raw, "");
        pins.push(PinnedApp {
            id,
            name,
            exe_path: raw,
        });
        if pins.len() >= 6 {
            break;
        }
    }
    pins
}

pub fn merge_pins_and_running(
    pins: &[PinnedApp],
    running: &[RunningWindow],
    icon_lookup: &mut dyn FnMut(&str, Option<&str>, Option<isize>) -> Option<String>,
) -> Vec<DockItemDto> {
    merge_pins_and_running_with_aliases(pins, running, &mut |_| None, icon_lookup)
}

pub fn merge_pins_and_running_with_aliases(
    pins: &[PinnedApp],
    running: &[RunningWindow],
    alias_lookup: &mut dyn FnMut(&str) -> Option<(String, String)>,
    icon_lookup: &mut dyn FnMut(&str, Option<&str>, Option<isize>) -> Option<String>,
) -> Vec<DockItemDto> {
    struct RunningGroup {
        key: String,
        exe_path: String,
        title: String,
        active: bool,
        all_minimized: bool,
        elevated: bool,
        aumid: Option<String>,
        hwnds: Vec<isize>,
    }

    let mut group_order: Vec<String> = Vec::new();
    let mut groups: HashMap<String, RunningGroup> = HashMap::new();

    for w in running {
        let key = normalize_app_key(&w.exe_path);
        if let Some(g) = groups.get_mut(&key) {
            g.hwnds.push(w.hwnd);
            if w.active {
                g.active = true;
            }
            if !w.minimized {
                g.all_minimized = false;
            }
            if w.elevated {
                g.elevated = true;
            }
            if g.aumid.is_none() && w.aumid.is_some() {
                g.aumid = w.aumid.clone();
            }
        } else {
            group_order.push(key.clone());
            groups.insert(
                key.clone(),
                RunningGroup {
                    key,
                    exe_path: w.exe_path.clone(),
                    title: w.title.clone(),
                    active: w.active,
                    all_minimized: w.minimized,
                    elevated: w.elevated,
                    aumid: w.aumid.clone(),
                    hwnds: vec![w.hwnd],
                },
            );
        }
    }

    let mut out = Vec::with_capacity(pins.len() + group_order.len());
    let mut consumed = HashMap::<String, bool>::new();

    for pin in pins {
        let pin_key = normalize_app_key(&pin.exe_path);
        let pin_name_low = pin.name.trim().to_ascii_lowercase();
        let resolved_alias = alias_lookup(&pin.exe_path);
        let grp = groups
            .get(&pin_key)
            .or_else(|| {
                let (ref alias_aumid, ref alias_target) = resolved_alias.as_ref()?;
                if !alias_target.is_empty() {
                    let target_key = normalize_app_key(alias_target);
                    if let Some(g) = groups.get(&target_key) {
                        return Some(g);
                    }
                }
                if !alias_aumid.is_empty() {
                    let aumid_low = alias_aumid.to_ascii_lowercase();
                    return group_order.iter().find_map(|k| {
                        let candidate = groups.get(k)?;
                        let cand_aumid = candidate.aumid.as_deref()?;
                        if cand_aumid.eq_ignore_ascii_case(&aumid_low) {
                            Some(candidate)
                        } else {
                            None
                        }
                    });
                }
                None
            })
            .or_else(|| {
                if !pin_name_low.is_empty() {
                    group_order.iter().find_map(|k| {
                        let candidate = groups.get(k)?;
                        let cand_name = friendly_app_name(&candidate.exe_path, &candidate.title)
                            .trim()
                            .to_ascii_lowercase();
                        if cand_name == pin_name_low
                            && (pin_key.starts_with("shell:appsfolder\\")
                                || pin_key.contains("taskmgr.exe")
                                || candidate.key.contains("taskmgr.exe")
                                || pin_key.contains("\\windowsapps\\"))
                        {
                            Some(candidate)
                        } else {
                            None
                        }
                    })
                } else {
                    None
                }
            });
        if let Some(matched) = grp {
            consumed.insert(matched.key.clone(), true);
        }
        let first_hwnd = grp.and_then(|g| g.hwnds.first().copied());
        let alias_aumid = resolved_alias
            .as_ref()
            .map(|(a, _)| a.as_str())
            .filter(|s| !s.is_empty());
        let aumid = grp
            .and_then(|g| g.aumid.as_deref())
            .or(alias_aumid)
            .or_else(|| {
                pin.exe_path
                    .strip_prefix(r"shell:AppsFolder\")
                    .or_else(|| pin.exe_path.strip_prefix(r"SHELL:APPSFOLDER\"))
            });
        let icon_data_url = icon_lookup(&pin.exe_path, aumid, first_hwnd).or_else(|| {
            let matched = grp?;
            icon_lookup(&matched.exe_path, aumid, first_hwnd)
        });
        let hwnds = grp.map(|g| g.hwnds.clone()).unwrap_or_default();
        let window_count = hwnds.len();
        out.push(DockItemDto {
            id: pin.id.clone(),
            name: pin.name.clone(),
            exe_path: pin.exe_path.clone(),
            icon_data_url,
            pinned: true,
            running: window_count > 0,
            active: grp.is_some_and(|g| g.active),
            minimized: grp.is_some_and(|g| g.all_minimized),
            window_count,
            hwnds,
            elevated: grp.is_some_and(|g| g.elevated),
        });
    }

    for key in group_order {
        if consumed.contains_key(&key) {
            continue;
        }
        if let Some(g) = groups.get(&key) {
            let first_hwnd = g.hwnds.first().copied();
            let icon_data_url = icon_lookup(&g.exe_path, g.aumid.as_deref(), first_hwnd);
            out.push(DockItemDto {
                id: g.key.clone(),
                name: friendly_app_name(&g.exe_path, &g.title),
                exe_path: g.exe_path.clone(),
                icon_data_url,
                pinned: false,
                running: true,
                active: g.active,
                minimized: g.all_minimized,
                window_count: g.hwnds.len(),
                hwnds: g.hwnds.clone(),
                elevated: g.elevated,
            });
        }
    }

    out
}

pub fn stabilize_unpinned_items(existing_order: &mut Vec<String>, items: &mut [DockItemDto]) {
    let mut unpinned_keys: Vec<String> = Vec::new();
    let mut unpinned_set: HashSet<String> = HashSet::new();
    for item in items.iter() {
        if !item.pinned {
            if unpinned_set.insert(item.id.clone()) {
                unpinned_keys.push(item.id.clone());
            }
        }
    }

    existing_order.retain(|id| unpinned_set.contains(id));
    for key in unpinned_keys {
        if !existing_order.iter().any(|existing| existing == &key) {
            existing_order.push(key);
        }
    }

    let Some(first_unpinned) = items.iter().position(|item| !item.pinned) else {
        return;
    };
    let rank: HashMap<&str, usize> = existing_order
        .iter()
        .enumerate()
        .map(|(idx, id)| (id.as_str(), idx))
        .collect();
    items[first_unpinned..].sort_by_key(|item| {
        rank.get(item.id.as_str())
            .copied()
            .unwrap_or(usize::MAX)
    });
}

pub(crate) fn build_initial_pinned_items(pins: &[PinnedApp]) -> Vec<DockItemDto> {
    pins.iter()
        .map(|p| DockItemDto {
            id: p.id.clone(),
            name: p.name.clone(),
            exe_path: p.exe_path.clone(),
            icon_data_url: None,
            pinned: true,
            running: false,
            active: false,
            minimized: false,
            window_count: 0,
            hwnds: Vec::new(),
            elevated: false,
        })
        .collect()
}

pub struct DockController {
    pins_path: PathBuf,
    pins: Arc<Mutex<Vec<PinnedApp>>>,
    unpinned_order: Arc<Mutex<Vec<String>>>,
    icon_cache: Arc<Mutex<HashMap<String, (Option<String>, Instant)>>>,
    aumid_icon_fallback: Arc<Mutex<HashMap<String, String>>>,
    app_exec_cache: Arc<Mutex<HashMap<String, Option<(String, String)>>>>,
    last_external_fg_hwnd: AtomicIsize,
    latest: Arc<RwLock<Vec<DockItemDto>>>,
    installed_apps_cache: Arc<Mutex<Option<Vec<InstalledAppEntry>>>>,
    paused: Arc<AtomicBool>,
    power_saver: Arc<AtomicBool>,
    on_change: Option<Arc<dyn Fn(Vec<DockItemDto>) + Send + Sync>>,
}

impl DockController {
    pub fn new(
        app_data_dir: PathBuf,
        on_change: Option<Box<dyn Fn(Vec<DockItemDto>) + Send + Sync>>,
    ) -> Arc<Self> {
        let _ = std::fs::create_dir_all(&app_data_dir);
        let pins_path = app_data_dir.join("dock_pins.json");

        let pins_loaded = std::fs::read_to_string(&pins_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Vec<PinnedApp>>(&raw).ok())
            .unwrap_or_else(|| {
                let defaults = default_pinned_apps();
                if let Ok(json) = serde_json::to_string_pretty(&defaults) {
                    let _ = std::fs::write(&pins_path, json);
                }
                defaults
            });

        let initial_items = build_initial_pinned_items(&pins_loaded);
        let ctrl = Arc::new(Self {
            pins_path,
            pins: Arc::new(Mutex::new(pins_loaded)),
            unpinned_order: Arc::new(Mutex::new(Vec::new())),
            icon_cache: Arc::new(Mutex::new(HashMap::new())),
            aumid_icon_fallback: Arc::new(Mutex::new(HashMap::new())),
            app_exec_cache: Arc::new(Mutex::new(HashMap::new())),
            last_external_fg_hwnd: AtomicIsize::new(0),
            latest: Arc::new(RwLock::new(initial_items)),
            installed_apps_cache: Arc::new(Mutex::new(None)),
            paused: Arc::new(AtomicBool::new(false)),
            power_saver: Arc::new(AtomicBool::new(false)),
            on_change: on_change.map(Arc::from),
        });

        let bg = Arc::clone(&ctrl);
        thread::Builder::new()
            .name("dock-window-watcher".to_string())
            .spawn(move || {
                // Trigger initial refresh off the setup thread so DXGI startup is never blocked.
                bg.refresh_now(true);
                loop {
                    let sleep_ms = if bg.power_saver.load(Ordering::Relaxed) {
                        1200
                    } else {
                        650
                    };
                    thread::sleep(Duration::from_millis(sleep_ms));
                    if bg.paused.load(Ordering::Relaxed) {
                        continue;
                    }
                    bg.refresh_now(true);
                }
            })
            .expect("Failed to spawn dock-window-watcher thread");

        let warmup = Arc::clone(&ctrl);
        thread::Builder::new()
            .name("dock-apps-warmup".to_string())
            .spawn(move || {
                thread::sleep(Duration::from_millis(1200));
                let _ = warmup.get_installed_apps(false);
                warmup.refresh_now(true);
            })
            .expect("Failed to spawn dock-apps-warmup thread");

        ctrl
    }

    fn persist_pins_locked(&self, pins: &[PinnedApp]) {
        if let Some(parent) = self.pins_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(pins) {
            let _ = std::fs::write(&self.pins_path, json);
        }
    }

    pub fn track_foreground_window(&self) {
        unsafe {
            let fg = GetForegroundWindow();
            if fg.0.is_null() {
                return;
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(fg, Some(&mut pid));
            if pid == 0 || pid == std::process::id() {
                return;
            }
            let mut cls_buf = [0u16; 128];
            let cls_len = GetClassNameW(fg, &mut cls_buf);
            if cls_len > 0 {
                let cls_name = String::from_utf16_lossy(&cls_buf[..cls_len as usize]);
                if matches!(
                    cls_name.as_str(),
                    "Shell_TrayWnd" | "Shell_SecondaryTrayWnd" | "NotifyIconOverflowWindow"
                ) {
                    return;
                }
                if matches!(cls_name.as_str(), "Progman" | "WorkerW") {
                    self.last_external_fg_hwnd.store(0, Ordering::Relaxed);
                    return;
                }
            }
            let ex_style = GetWindowLongW(fg, GWL_EXSTYLE) as u32;
            if (ex_style & WS_EX_TOOLWINDOW.0) != 0 {
                return;
            }
            self.last_external_fg_hwnd
                .store(fg.0 as isize, Ordering::Relaxed);
        }
    }

    fn last_external_fg(&self) -> Option<HWND> {
        let raw = self.last_external_fg_hwnd.load(Ordering::Relaxed);
        (raw != 0).then_some(HWND(raw as _))
    }

    fn resolve_app_exec_cached(&self, exe_path: &str) -> Option<(String, String)> {
        let key = normalize_app_key(exe_path);
        if !key.contains(r"\windowsapps\") {
            return None;
        }
        if let Some(cached) = self
            .app_exec_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .cloned()
        {
            return cached;
        }
        let resolved = resolve_app_exec_link(exe_path).map(|(_, aumid, target)| (aumid, target));
        self.app_exec_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key, resolved.clone());
        resolved
    }

    fn lookup_icon(
        &self,
        exe_path: &str,
        aumid: Option<&str>,
        fallback_hwnd: Option<isize>,
    ) -> Option<String> {
        let key = normalize_app_key(exe_path);

        if let Some((cached, ts)) = self
            .icon_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .cloned()
        {
            if cached.is_some() {
                return cached;
            }
            // Never cache None permanently: retry after 12s OR immediately when AUMID/HWND is provided.
            if ts.elapsed() < ICON_RETRY_INTERVAL && aumid.is_none() && fallback_hwnd.is_none() {
                return None;
            }
        }

        let extracted = extract_icon_data_url(exe_path, aumid, fallback_hwnd).or_else(|| {
            let id = aumid.map(str::trim).filter(|s| !s.is_empty())?;
            self.aumid_icon_fallback
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&id.to_ascii_lowercase())
                .cloned()
        });
        let mut cache = self.icon_cache.lock().unwrap_or_else(|e| e.into_inner());
        if extracted.is_some() || cache.get(&key).and_then(|(v, _)| v.as_ref()).is_none() {
            cache.insert(key, (extracted.clone(), Instant::now()));
        }
        extracted
    }

    fn seed_icon_cache_from_installed(&self, apps: &[InstalledAppEntry]) {
        let now = Instant::now();
        let mut cache = self.icon_cache.lock().unwrap_or_else(|e| e.into_inner());
        let mut aumid_map = self
            .aumid_icon_fallback
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for app in apps {
            if let Some(ref url) = app.icon_data_url {
                let key = normalize_app_key(&app.target_path);
                let has_some = cache.get(&key).is_some_and(|(v, _)| v.is_some());
                if !has_some {
                    cache.insert(key.clone(), (Some(url.clone()), now));
                }
                if let Some(aumid) = key.strip_prefix(r"shell:appsfolder\") {
                    aumid_map
                        .entry(aumid.to_string())
                        .or_insert_with(|| url.clone());
                }
            }
        }
    }

    fn refresh_now(&self, notify: bool) -> Vec<DockItemDto> {
        let running = enumerate_visible_windows(self.last_external_fg());
        let pins = self.pins.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let mut items = merge_pins_and_running_with_aliases(
            &pins,
            &running,
            &mut |path| self.resolve_app_exec_cached(path),
            &mut |path, aumid, hwnd| self.lookup_icon(path, aumid, hwnd),
        );
        {
            let mut order = self
                .unpinned_order
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            stabilize_unpinned_items(&mut order, &mut items);
        }

        let changed = {
            let mut latest_guard = self.latest.write().unwrap_or_else(|e| e.into_inner());
            if *latest_guard != items {
                *latest_guard = items.clone();
                true
            } else {
                false
            }
        };

        if notify && changed {
            if let Some(cb) = self.on_change.as_ref() {
                cb(items.clone());
            }
        }

        items
    }

    pub fn get_items(&self) -> Vec<DockItemDto> {
        let items = self
            .latest
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if !items.is_empty() {
            return items;
        }
        let pins = self.pins.lock().unwrap_or_else(|e| e.into_inner());
        if !pins.is_empty() {
            return build_initial_pinned_items(&pins);
        }
        items
    }

    pub fn activate_item(&self, id: &str) -> Result<Vec<DockItemDto>, String> {
        let item = self
            .latest
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .find(|i| i.id == id)
            .cloned();

        if let Some(found) = item {
            if !found.hwnds.is_empty() {
                let minimized = activate_or_toggle_windows(
                    &found.hwnds,
                    &found.exe_path,
                    found.elevated,
                    self.last_external_fg(),
                )?;
                if minimized {
                    self.last_external_fg_hwnd.store(0, Ordering::Relaxed);
                }
            } else {
                launch_path(&found.exe_path)?;
            }
        } else {
            let pin = self
                .pins
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .find(|p| p.id == id)
                .cloned()
                .ok_or_else(|| "Aplicación no encontrada en el Dock".to_string())?;
            launch_path(&pin.exe_path)?;
        }

        Ok(self.refresh_now(true))
    }

    pub fn launch_new(&self, id_or_path: &str) -> Result<Vec<DockItemDto>, String> {
        let exe_path = {
            let guard = self.latest.read().unwrap_or_else(|e| e.into_inner());
            guard
                .iter()
                .find(|i| i.id == id_or_path)
                .map(|i| i.exe_path.clone())
                .unwrap_or_else(|| id_or_path.to_string())
        };
        launch_path(&exe_path)?;
        Ok(self.refresh_now(true))
    }

    pub fn close_item(&self, id: &str) -> Result<Vec<DockItemDto>, String> {
        let item = self
            .latest
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .find(|i| i.id == id)
            .cloned();
        if let Some(found) = item {
            if !found.hwnds.is_empty() {
                let pids = pids_from_hwnds(&found.hwnds);
                close_windows(&found.hwnds, &pids, found.elevated, false)?;
                thread::sleep(Duration::from_millis(120));
            }
        }
        Ok(self.refresh_now(true))
    }

    pub fn get_background_tray_apps(&self) -> Vec<BackgroundAppDto> {
        let my_pid = std::process::id();
        let visible_dock = self.get_items();
        let mut visible_by_key: HashMap<String, &DockItemDto> = HashMap::new();
        for item in &visible_dock {
            if item.running && !item.hwnds.is_empty() {
                visible_by_key.insert(normalize_app_key(&item.exe_path), item);
            }
        }

        // Layer 1: Running current-session processes matching HKCU\Control Panel\NotifyIconSettings
        let running_procs = snapshot_current_session_processes();
        let mut procs_by_key: HashMap<String, (String, Vec<u32>, bool)> = HashMap::new();
        for proc_entry in running_procs {
            if proc_entry.pid == my_pid {
                continue;
            }
            let key = normalize_app_key(&proc_entry.exe_path);
            let slot = procs_by_key
                .entry(key)
                .or_insert_with(|| (proc_entry.exe_path.clone(), Vec::new(), false));
            slot.1.push(proc_entry.pid);
            if proc_entry.elevated {
                slot.2 = true;
            }
        }

        // Enumerate hidden top-level windows once and reuse for both Layer 1 and Layer 2
        let hidden_windows = enumerate_hidden_app_windows(my_pid);
        let mut hidden_by_pid: HashMap<u32, Vec<isize>> = HashMap::new();
        for hw in &hidden_windows {
            hidden_by_pid.entry(hw.pid).or_default().push(hw.hwnd);
        }

        let mut layer1: HashMap<String, BackgroundAppDto> = HashMap::new();
        for reg_entry in enumerate_notify_icon_settings() {
            if is_excluded_shell_host(&reg_entry.exe_path) {
                continue;
            }
            let key = normalize_app_key(&reg_entry.exe_path);
            let Some((exe_path, pids, elevated)) = procs_by_key.get(&key) else {
                continue;
            };
            if let Some(existing) = layer1.get_mut(&key) {
                if existing.tooltip.is_empty() && !reg_entry.tooltip.is_empty() {
                    existing.tooltip = reg_entry.tooltip;
                }
                if *elevated {
                    existing.elevated = true;
                }
                continue;
            }
            let visible_item = visible_by_key.get(&key).copied();
            let name = friendly_app_name(exe_path, &reg_entry.tooltip);
            let tooltip = if reg_entry.tooltip.trim().is_empty() {
                name.clone()
            } else {
                reg_entry.tooltip.trim().to_string()
            };
            let mut hwnds = visible_item
                .map(|i| i.hwnds.clone())
                .unwrap_or_default();
            for &pid in pids {
                if let Some(pid_hwnds) = hidden_by_pid.get(&pid) {
                    for &h in pid_hwnds {
                        if !hwnds.contains(&h) {
                            hwnds.push(h);
                        }
                    }
                }
            }
            let first_hwnd = hwnds.first().copied();
            let icon_data_url = self.lookup_icon(exe_path, None, first_hwnd);
            layer1.insert(
                key.clone(),
                BackgroundAppDto {
                    id: key,
                    name,
                    tooltip,
                    exe_path: exe_path.clone(),
                    icon_data_url,
                    pids: pids.clone(),
                    hwnds,
                    has_visible_window: visible_item.is_some(),
                    is_tray_registered: true,
                    elevated: *elevated || visible_item.is_some_and(|i| i.elevated),
                    is_self: false,
                },
            );
        }

        // Layer 2: Hidden top-level windows for current-session user apps not in Layer 1 or visible Dock
        let mut layer2: HashMap<String, BackgroundAppDto> = HashMap::new();
        for hw in hidden_windows {
            let key = normalize_app_key(&hw.exe_path);
            if layer1.contains_key(&key) || visible_by_key.contains_key(&key) {
                continue;
            }
            let entry = layer2.entry(key.clone()).or_insert_with(|| {
                let name = friendly_app_name(&hw.exe_path, &hw.title);
                let tooltip = if hw.title.is_empty() {
                    name.clone()
                } else {
                    hw.title.clone()
                };
                BackgroundAppDto {
                    id: key,
                    name,
                    tooltip,
                    exe_path: hw.exe_path.clone(),
                    icon_data_url: None,
                    pids: Vec::new(),
                    hwnds: Vec::new(),
                    has_visible_window: false,
                    is_tray_registered: false,
                    elevated: hw.elevated,
                    is_self: false,
                }
            });
            if !entry.pids.contains(&hw.pid) {
                entry.pids.push(hw.pid);
            }
            if !entry.hwnds.contains(&hw.hwnd) {
                entry.hwnds.push(hw.hwnd);
            }
            if hw.elevated {
                entry.elevated = true;
            }
            if entry.tooltip == entry.name && !hw.title.is_empty() {
                entry.tooltip = hw.title;
            }
        }

        // Merge any additional PIDs from running snapshot into Layer 2 entries
        for (key, entry) in &mut layer2 {
            if let Some((_, pids, elevated)) = procs_by_key.get(key) {
                let mut seen: HashSet<u32> = entry.pids.iter().copied().collect();
                for &p in pids {
                    if seen.insert(p) {
                        entry.pids.push(p);
                    }
                }
                if *elevated {
                    entry.elevated = true;
                }
            }
            let first_hwnd = entry.hwnds.first().copied();
            entry.icon_data_url = self.lookup_icon(&entry.exe_path, None, first_hwnd);
        }

        let mut list1: Vec<BackgroundAppDto> = layer1.into_values().collect();
        list1.sort_by(|a, b| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()));

        let mut list2: Vec<BackgroundAppDto> = layer2.into_values().collect();
        list2.sort_by(|a, b| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()));

        let mut out = Vec::with_capacity(list1.len() + list2.len() + 1);
        out.extend(list1);
        out.extend(list2);

        // Always append a clean entry for Lumina Glass itself
        let self_exe = std::env::current_exe()
            .map(|p| crate::system::file_shelf::normalize_windows_path(&p.to_string_lossy()))
            .unwrap_or_default();
        let self_icon = if !self_exe.is_empty() {
            self.lookup_icon(&self_exe, None, None)
        } else {
            None
        };
        out.push(BackgroundAppDto {
            id: "lumina-glass-self".to_string(),
            name: "Lumina Glass".to_string(),
            tooltip: "Lumina Glass — Ajustes".to_string(),
            exe_path: self_exe,
            icon_data_url: self_icon,
            pids: vec![my_pid],
            hwnds: Vec::new(),
            has_visible_window: true,
            is_tray_registered: true,
            elevated: false,
            is_self: true,
        });

        out
    }

    pub fn activate_background_app(
        &self,
        exe_path: &str,
        hwnds: &[isize],
        elevated: bool,
    ) -> Result<(), String> {
        let matched = if !hwnds.is_empty() {
            self.latest
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .find(|item| item.hwnds.iter().any(|h| hwnds.contains(h)))
                .cloned()
        } else {
            None
        };

        if let Some(item) = matched {
            let minimized = activate_or_toggle_windows(
                &item.hwnds,
                &item.exe_path,
                elevated || item.elevated,
                self.last_external_fg(),
            )?;
            if minimized {
                self.last_external_fg_hwnd.store(0, Ordering::Relaxed);
            }
            Ok(())
        } else {
            launch_path(exe_path)
        }
    }

    pub fn close_background_app(
        &self,
        pids: &[u32],
        hwnds: &[isize],
        force: bool,
        elevated: bool,
    ) -> Result<(), String> {
        close_background_app_windows(hwnds, pids, elevated, force)
    }

    pub fn pin_app(&self, path: &str, name_opt: Option<String>) -> Result<Vec<DockItemDto>, String> {
        let clean_path = crate::system::file_shelf::normalize_windows_path(path);
        let is_apps_folder = clean_path
            .to_ascii_lowercase()
            .starts_with(r"shell:appsfolder\");
        if clean_path.is_empty() || (!is_apps_folder && !Path::new(&clean_path).exists()) {
            return Err("La ruta de la aplicación no existe".to_string());
        }

        let id = normalize_app_key(&clean_path);
        let name = name_opt
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| friendly_app_name(&clean_path, ""));

        {
            let mut guard = self.pins.lock().unwrap_or_else(|e| e.into_inner());
            if !guard.iter().any(|p| p.id == id) {
                guard.push(PinnedApp {
                    id,
                    name,
                    exe_path: clean_path,
                });
                self.persist_pins_locked(&guard);
            }
        }

        Ok(self.refresh_now(true))
    }

    pub fn unpin_app(&self, id: &str) -> Vec<DockItemDto> {
        {
            let mut guard = self.pins.lock().unwrap_or_else(|e| e.into_inner());
            guard.retain(|p| p.id != id);
            self.persist_pins_locked(&guard);
        }
        self.refresh_now(true)
    }

    pub fn reorder_pins(&self, ids: Vec<String>) -> Vec<DockItemDto> {
        {
            let mut guard = self.pins.lock().unwrap_or_else(|e| e.into_inner());
            let mut reordered = Vec::with_capacity(guard.len());
            for id in ids {
                if let Some(pos) = guard.iter().position(|p| p.id == id) {
                    reordered.push(guard.remove(pos));
                }
            }
            reordered.append(&mut *guard);
            *guard = reordered;
            self.persist_pins_locked(&guard);
        }
        self.refresh_now(true)
    }

    pub fn set_paused(&self, paused: bool) {
        self.paused.store(paused, Ordering::Relaxed);
    }

    pub fn set_power_saver(&self, enabled: bool) {
        self.power_saver.store(enabled, Ordering::Relaxed);
    }

    pub fn clear_installed_apps_cache(&self) {
        *self
            .installed_apps_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
    }

    pub fn get_installed_apps(&self, force_refresh: bool) -> Vec<InstalledAppEntry> {
        if !force_refresh {
            if let Some(cached) = self
                .installed_apps_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
            {
                return cached;
            }
        }
        let scanned = scan_installed_apps();
        self.seed_icon_cache_from_installed(&scanned);
        *self
            .installed_apps_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(scanned.clone());
        scanned
    }

    /// Returns live metadata and JPEG preview thumbnails for all windows belonging to `app_id`.
    pub fn get_app_window_previews(&self, app_id: &str) -> Vec<AppWindowPreviewDto> {
        let hwnds: Vec<isize> = self
            .latest
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .find(|item| item.id == app_id)
            .map(|item| item.hwnds.clone())
            .unwrap_or_default();

        let last_fg = self.last_external_fg();
        let mut previews = Vec::with_capacity(hwnds.len());
        for hwnd in hwnds {
            let Some((title, minimized, active)) = read_window_preview_meta(hwnd, last_fg) else {
                continue;
            };
            let thumbnail_data_url = if minimized {
                None
            } else {
                capture_window_preview_data_url(hwnd)
            };
            previews.push(AppWindowPreviewDto {
                hwnd,
                title,
                minimized,
                active,
                thumbnail_data_url,
            });
        }
        previews
    }

    /// Lists up to 24 most-recently-modified entries inside `folder_path`, skipping
    /// dotfiles, `desktop.ini`, and `thumbs.db`, enriched via `inspect_shelf_paths`.
    pub fn list_stack_entries(folder_path: &str) -> Vec<crate::system::file_shelf::ShelfFileInfo> {
        let clean = crate::system::file_shelf::normalize_windows_path(folder_path);
        let dir_path = Path::new(&clean);
        if clean.is_empty() || !dir_path.is_dir() {
            return Vec::new();
        }

        let Ok(read_dir) = std::fs::read_dir(dir_path) else {
            return Vec::new();
        };

        let mut entries: Vec<(std::time::SystemTime, String)> = Vec::new();
        for entry in read_dir.flatten() {
            let file_name = entry.file_name().to_string_lossy().to_string();
            let lower = file_name.to_ascii_lowercase();
            if lower.starts_with('.') || lower == "desktop.ini" || lower == "thumbs.db" {
                continue;
            }
            let modified = entry
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            entries.push((modified, entry.path().to_string_lossy().to_string()));
        }

        entries.sort_by(|a, b| b.0.cmp(&a.0));
        let paths: Vec<String> = entries.into_iter().take(24).map(|(_, p)| p).collect();
        crate::system::file_shelf::inspect_shelf_paths(paths)
    }

    /// One-shot probe for `--smoke-test` returning `(running_windows, default_pinned)`.
    pub fn probe_once() -> (usize, usize) {
        let running = enumerate_visible_windows(None);
        let pins = default_pinned_apps();
        (running.len(), pins.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_combines_pinned_and_running_apps_cleanly() {
        let pins = vec![
            PinnedApp {
                id: r"c:\windows\explorer.exe".to_string(),
                name: "Explorador".to_string(),
                exe_path: r"C:\Windows\explorer.exe".to_string(),
            },
            PinnedApp {
                id: r"c:\apps\code.exe".to_string(),
                name: "VS Code".to_string(),
                exe_path: r"C:\Apps\Code.exe".to_string(),
            },
        ];
        let running = vec![
            RunningWindow {
                hwnd: 101,
                pid: 10,
                exe_path: r"C:\Windows\explorer.exe".to_string(),
                title: "Documentos".to_string(),
                active: false,
                minimized: true,
                aumid: None,
                elevated: false,
            },
            RunningWindow {
                hwnd: 202,
                pid: 20,
                exe_path: r"C:\Apps\Spotify.exe".to_string(),
                title: "Spotify".to_string(),
                active: true,
                minimized: false,
                aumid: None,
                elevated: false,
            },
            RunningWindow {
                hwnd: 203,
                pid: 20,
                exe_path: r"C:\Apps\Spotify.exe".to_string(),
                title: "Mini".to_string(),
                active: false,
                minimized: false,
                aumid: None,
                elevated: true,
            },
        ];

        let items = merge_pins_and_running(&pins, &running, &mut |path, _, _| {
            Some(format!("icon:{path}"))
        });
        assert_eq!(items.len(), 3);

        // Explorer: pinned + running (1 minimized window)
        assert_eq!(items[0].name, "Explorador");
        assert!(items[0].pinned);
        assert!(items[0].running);
        assert!(items[0].minimized);
        assert!(!items[0].elevated);
        assert_eq!(items[0].window_count, 1);

        // VS Code: pinned + not running
        assert_eq!(items[1].name, "VS Code");
        assert!(items[1].pinned);
        assert!(!items[1].running);
        assert!(!items[1].elevated);
        assert_eq!(items[1].window_count, 0);

        // Spotify: unpinned + running (grouped 2 windows, active, elevated propagated)
        assert_eq!(items[2].name, "Spotify");
        assert!(!items[2].pinned);
        assert!(items[2].running);
        assert!(items[2].active);
        assert!(!items[2].minimized);
        assert!(items[2].elevated);
        assert_eq!(items[2].window_count, 2);
        assert_eq!(items[2].hwnds, vec![202, 203]);
    }

    #[test]
    fn friendly_app_name_formats_known_and_unknown_paths() {
        assert_eq!(
            friendly_app_name(r"C:\Windows\explorer.exe", ""),
            "Explorador"
        );
        assert_eq!(
            friendly_app_name(r"C:\Program Files\Code.exe", ""),
            "VS Code"
        );
        assert_eq!(
            friendly_app_name(r"C:\Windows\System32\Taskmgr.exe", ""),
            "Administrador de tareas"
        );
        assert_eq!(friendly_app_name(r"D:\Tools\blender.exe", ""), "Blender");
        assert_eq!(friendly_app_name("", "My Custom App"), "My Custom App");
    }

    #[test]
    fn unpinned_order_stays_stable_across_z_order_changes_close_and_pin() {
        let mk_pin = |id: &str, name: &str| PinnedApp {
            id: id.to_string(),
            name: name.to_string(),
            exe_path: id.to_string(),
        };
        let mk_win = |hwnd: isize, path: &str, active: bool| RunningWindow {
            hwnd,
            pid: hwnd as u32,
            exe_path: path.to_string(),
            title: path.to_string(),
            active,
            minimized: false,
            aumid: None,
            elevated: false,
        };

        let pins = vec![mk_pin(r"c:\windows\explorer.exe", "Explorador")];
        let mut order = Vec::new();

        // Initial appearance: A then B
        let running_1 = vec![
            mk_win(1, r"C:\Apps\Alpha.exe", false),
            mk_win(2, r"C:\Apps\Beta.exe", true),
        ];
        let mut items_1 = merge_pins_and_running(&pins, &running_1, &mut |_, _, _| None);
        stabilize_unpinned_items(&mut order, &mut items_1);
        let ids_1: Vec<_> = items_1.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(
            ids_1,
            vec![
                r"c:\windows\explorer.exe",
                r"c:\apps\alpha.exe",
                r"c:\apps\beta.exe"
            ]
        );

        // Z-order flips (Beta before Alpha), plus Gamma opens -> order stays Alpha, Beta, Gamma
        let running_2 = vec![
            mk_win(2, r"C:\Apps\Beta.exe", true),
            mk_win(3, r"C:\Apps\Gamma.exe", false),
            mk_win(1, r"C:\Apps\Alpha.exe", false),
        ];
        let mut items_2 = merge_pins_and_running(&pins, &running_2, &mut |_, _, _| None);
        stabilize_unpinned_items(&mut order, &mut items_2);
        let ids_2: Vec<_> = items_2.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(
            ids_2,
            vec![
                r"c:\windows\explorer.exe",
                r"c:\apps\alpha.exe",
                r"c:\apps\beta.exe",
                r"c:\apps\gamma.exe"
            ]
        );

        // Alpha closes and Beta gets pinned -> only Gamma remains in unpinned_order
        let pins_after = vec![
            mk_pin(r"c:\windows\explorer.exe", "Explorador"),
            mk_pin(r"c:\apps\beta.exe", "Beta"),
        ];
        let running_3 = vec![
            mk_win(3, r"C:\Apps\Gamma.exe", false),
            mk_win(2, r"C:\Apps\Beta.exe", true),
        ];
        let mut items_3 = merge_pins_and_running(&pins_after, &running_3, &mut |_, _, _| None);
        stabilize_unpinned_items(&mut order, &mut items_3);
        let ids_3: Vec<_> = items_3.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(
            ids_3,
            vec![
                r"c:\windows\explorer.exe",
                r"c:\apps\beta.exe",
                r"c:\apps\gamma.exe"
            ]
        );
        assert_eq!(order, vec![r"c:\apps\gamma.exe".to_string()]);
    }

    #[test]
    fn initial_pinned_items_populated_before_first_refresh() {
        let pins = vec![
            PinnedApp {
                id: r"c:\windows\explorer.exe".to_string(),
                name: "Explorador".to_string(),
                exe_path: r"C:\Windows\explorer.exe".to_string(),
            },
            PinnedApp {
                id: r"c:\apps\code.exe".to_string(),
                name: "VS Code".to_string(),
                exe_path: r"C:\Apps\Code.exe".to_string(),
            },
        ];
        let items = build_initial_pinned_items(&pins);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].id, pins[0].id);
        assert_eq!(items[0].name, pins[0].name);
        assert_eq!(items[0].exe_path, pins[0].exe_path);
        assert!(items[0].pinned);
        assert!(!items[0].running);
        assert_eq!(items[1].id, pins[1].id);
        assert_eq!(items[1].name, pins[1].name);
        assert_eq!(items[1].exe_path, pins[1].exe_path);
        assert!(items[1].pinned);
        assert!(!items[1].running);
    }
}
