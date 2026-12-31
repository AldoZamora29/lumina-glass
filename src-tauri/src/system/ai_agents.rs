use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
use windows::core::PWSTR;
use windows::Win32::Foundation::{CloseHandle, BOOL, FILETIME, HANDLE, HWND, LPARAM};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentThreadId, GetProcessIoCounters, GetProcessTimes, OpenProcess,
    QueryFullProcessImageNameW, IO_COUNTERS, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, BringWindowToTop, EnumWindows, GetForegroundWindow,
    GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindow,
    IsWindowVisible, SetForegroundWindow, ShowWindow, ASFW_ANY, SW_RESTORE,
};

const HOOK_FILE_NAME: &str = "agent_activity.json";
const HOOK_FRESH_MS: u64 = 15_000;
const POLL_INTERVAL_NORMAL_MS: u64 = 1_200;
const POLL_INTERVAL_ECO_MS: u64 = 2_500;
const SLEEP_SLICE_MS: u64 = 200;

const ACTIVE_HOLD_MS: u64 = 3_500;
const DONE_DISPLAY_MS: u64 = 4_000;
const STATUS_SWITCH_MIN_MS: u64 = 1_500;

const BRAILLE_SPINNERS: [char; 10] = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiAgentActivityDto {
    pub active: bool,
    pub agent_id: String,
    pub agent_name: String,
    pub status: String, // "thinking" | "working" | "done" | "idle"
    pub detail: String,
    pub accent_hex: String,
    pub started_at_unix_ms: u64,
    pub hwnd: isize,
}

impl AiAgentActivityDto {
    pub fn idle() -> Self {
        Self {
            active: false,
            agent_id: String::new(),
            agent_name: String::new(),
            status: "idle".to_string(),
            detail: String::new(),
            accent_hex: "#38bdf8".to_string(),
            started_at_unix_ms: 0,
            hwnd: 0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentProfile {
    pub id: &'static str,
    pub name: &'static str,
    pub accent_hex: &'static str,
}

const KNOWN_AGENTS: &[AgentProfile] = &[
    AgentProfile {
        id: "antigravity",
        name: "Antigravity",
        accent_hex: "#38bdf8",
    },
    AgentProfile {
        id: "claude",
        name: "Claude",
        accent_hex: "#d97757",
    },
    AgentProfile {
        id: "chatgpt",
        name: "ChatGPT",
        accent_hex: "#10a37f",
    },
    AgentProfile {
        id: "gemini",
        name: "Gemini",
        accent_hex: "#60a5fa",
    },
    AgentProfile {
        id: "cursor",
        name: "Cursor",
        accent_hex: "#a78bfa",
    },
    AgentProfile {
        id: "codex",
        name: "Codex",
        accent_hex: "#22d3ee",
    },
    AgentProfile {
        id: "windsurf",
        name: "Windsurf",
        accent_hex: "#06b6d4",
    },
    AgentProfile {
        id: "perplexity",
        name: "Perplexity",
        accent_hex: "#20b8cd",
    },
    AgentProfile {
        id: "copilot",
        name: "Copilot",
        accent_hex: "#818cf8",
    },
    AgentProfile {
        id: "deepseek",
        name: "DeepSeek",
        accent_hex: "#4f46e5",
    },
    AgentProfile {
        id: "grok",
        name: "Grok",
        accent_hex: "#f43f5e",
    },
];

pub fn agent_profile_by_id(id: &str) -> Option<AgentProfile> {
    let low = id.trim().to_ascii_lowercase();
    KNOWN_AGENTS.iter().copied().find(|p| p.id == low)
}

/// Classifies a window/process pair into a known AI agent profile.
pub fn classify_agent(exe_name: &str, window_title: &str) -> Option<AgentProfile> {
    let exe_low = exe_name.trim().to_ascii_lowercase();
    let exe_stem = exe_low.strip_suffix(".exe").unwrap_or(&exe_low);
    let title_low = window_title.trim().to_ascii_lowercase();

    // 1. Direct executable name matches (highest precision).
    let exe_match = match exe_stem {
        s if s.contains("antigravity") || s == "agy" => Some("antigravity"),
        s if s.contains("claude") => Some("claude"),
        s if s.contains("chatgpt") || s.contains("openai") => Some("chatgpt"),
        s if s.contains("gemini") => Some("gemini"),
        s if s.contains("cursor") => Some("cursor"),
        s if s.contains("codex") => Some("codex"),
        s if s.contains("windsurf") => Some("windsurf"),
        s if s.contains("perplexity") => Some("perplexity"),
        s if s.contains("copilot") => Some("copilot"),
        s if s.contains("deepseek") => Some("deepseek"),
        s if s.contains("grok") => Some("grok"),
        _ => None,
    };
    if let Some(id) = exe_match {
        return agent_profile_by_id(id);
    }

    if title_low.is_empty() {
        return None;
    }

    // 2. Window title keyword matches (covers browsers, terminals, web apps, VS Code extensions).
    let title_rules: &[(&str, &[&str])] = &[
        ("antigravity", &["antigravity"]),
        ("claude", &["claude code", "claude"]),
        ("chatgpt", &["chatgpt"]),
        ("gemini", &["google gemini", "gemini"]),
        ("cursor", &["cursor"]),
        ("codex", &["codex"]),
        ("windsurf", &["windsurf"]),
        ("perplexity", &["perplexity"]),
        ("copilot", &["github copilot", "copilot"]),
        ("deepseek", &["deepseek"]),
        ("grok", &["grok"]),
    ];

    for (id, keywords) in title_rules {
        for kw in *keywords {
            if contains_word_like(&title_low, kw) {
                return agent_profile_by_id(id);
            }
        }
    }

    None
}

fn contains_word_like(haystack: &str, needle: &str) -> bool {
    let mut start = 0;
    while let Some(pos) = haystack[start..].find(needle) {
        let abs = start + pos;
        let end = abs + needle.len();
        let before_ok = haystack[..abs]
            .chars()
            .next_back()
            .map(|c| !c.is_alphanumeric())
            .unwrap_or(true);
        let after_ok = haystack[end..]
            .chars()
            .next()
            .map(|c| !c.is_alphanumeric())
            .unwrap_or(true);
        if before_ok && after_ok {
            return true;
        }
        start = abs + needle.len();
    }
    false
}

pub fn has_braille_spinner(text: &str) -> bool {
    text.chars().any(|c| BRAILLE_SPINNERS.contains(&c))
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ProcessActivitySample {
    pub cpu_100ns: u64,
    pub io_bytes: u64,
    pub active_child_count: u32,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ProcessActivityDelta {
    pub cpu_delta_100ns: u64,
    pub io_delta_bytes: u64,
    pub active_child_count: u32,
    pub dt_ms: u64,
}

/// Detects `"thinking"`, `"working"`, or `"idle"` from window title and process activity deltas.
pub fn detect_status_from_signals(
    title: &str,
    delta: Option<ProcessActivityDelta>,
) -> (&'static str, String) {
    let trimmed = title.trim();
    if has_braille_spinner(trimmed) {
        let clean: String = trimmed
            .chars()
            .filter(|c| !BRAILLE_SPINNERS.contains(c))
            .collect();
        return ("thinking", truncate_detail(clean.trim(), 96));
    }

    let low = trimmed.to_ascii_lowercase();
    const THINKING_KEYWORDS: &[&str] = &[
        "thinking",
        "reasoning",
        "analyzing",
        "analysing",
        "planning",
        "generating",
        "pensando",
        "analizando",
    ];
    if THINKING_KEYWORDS.iter().any(|k| low.contains(k)) {
        return ("thinking", truncate_detail(trimmed, 96));
    }

    const WORKING_KEYWORDS: &[&str] = &[
        "working",
        "running",
        "building",
        "compiling",
        "testing",
        "editing",
        "writing",
        "searching",
        "reading",
        "executing",
        "trabajando",
        "ejecutando",
        "compilando",
    ];
    if WORKING_KEYWORDS.iter().any(|k| low.contains(k)) {
        return ("working", truncate_detail(trimmed, 96));
    }

    if let Some(d) = delta {
        let dt_scale = (d.dt_ms.max(400) as f64) / 1000.0;
        let cpu_ms_per_sec = (d.cpu_delta_100ns as f64 / 10_000.0) / dt_scale;
        let io_kb_per_sec = (d.io_delta_bytes as f64 / 1024.0) / dt_scale;

        if io_kb_per_sec >= 96.0 || (d.active_child_count > 0 && (cpu_ms_per_sec >= 35.0 || io_kb_per_sec >= 24.0)) {
            let detail = if d.active_child_count > 0 {
                format!("{} subprocess active", d.active_child_count)
            } else {
                truncate_detail(trimmed, 96)
            };
            return ("working", detail);
        }
        if cpu_ms_per_sec >= 80.0 {
            return ("working", truncate_detail(trimmed, 96));
        }
        if cpu_ms_per_sec >= 28.0 {
            return ("thinking", truncate_detail(trimmed, 96));
        }
    }

    ("idle", truncate_detail(trimmed, 96))
}

fn truncate_detail(s: &str, max_chars: usize) -> String {
    let normalized = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if normalized.chars().count() <= max_chars {
        normalized
    } else {
        let mut out: String = normalized.chars().take(max_chars.saturating_sub(1)).collect();
        out.push('…');
        out
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawHookPayload {
    #[serde(default)]
    active: Option<bool>,
    #[serde(default)]
    agent_id: Option<String>,
    #[serde(default)]
    agent_name: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    detail: Option<String>,
    #[serde(default)]
    accent_hex: Option<String>,
    #[serde(default)]
    started_at_unix_ms: Option<u64>,
    #[serde(default)]
    hwnd: Option<isize>,
}

/// Parses optional `<app_data_dir>/agent_activity.json` payload when fresh (`age_ms < 15_000`).
pub fn parse_hook_payload(raw: &str, age_ms: u64, now_unix_ms: u64) -> Option<AiAgentActivityDto> {
    if age_ms >= HOOK_FRESH_MS {
        return None;
    }
    let parsed: RawHookPayload = serde_json::from_str(raw).ok()?;
    let raw_status = parsed
        .status
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let status = match raw_status.as_str() {
        "thinking" | "working" | "done" | "idle" => raw_status.as_str(),
        "" if parsed.active == Some(false) => "idle",
        _ => "working",
    };

    let active = parsed.active.unwrap_or(status != "idle");
    if !active || status == "idle" {
        return Some(AiAgentActivityDto::idle());
    }

    let agent_id = parsed
        .agent_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("ai-agent")
        .to_ascii_lowercase();
    let profile = agent_profile_by_id(&agent_id);
    let agent_name = parsed
        .agent_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| profile.map(|p| p.name.to_string()))
        .unwrap_or_else(|| agent_id.clone());
    let accent_hex = parsed
        .accent_hex
        .as_deref()
        .map(str::trim)
        .filter(|s| is_valid_hex_color(s))
        .map(|s| s.to_ascii_lowercase())
        .or_else(|| profile.map(|p| p.accent_hex.to_string()))
        .unwrap_or_else(|| "#38bdf8".to_string());
    let detail = truncate_detail(parsed.detail.as_deref().unwrap_or(""), 96);
    let started_at_unix_ms = parsed
        .started_at_unix_ms
        .filter(|&ts| ts > 0)
        .unwrap_or(now_unix_ms);

    Some(AiAgentActivityDto {
        active: true,
        agent_id,
        agent_name,
        status: status.to_string(),
        detail,
        accent_hex,
        started_at_unix_ms,
        hwnd: parsed.hwnd.unwrap_or(0),
    })
}

fn is_valid_hex_color(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(|b| b.is_ascii_hexdigit())
}

fn read_hook_file(app_data_dir: &Path, now_unix_ms: u64) -> Option<AiAgentActivityDto> {
    let path = app_data_dir.join(HOOK_FILE_NAME);
    let meta = std::fs::metadata(&path).ok()?;
    let modified = meta.modified().ok()?;
    let age_ms = SystemTime::now()
        .duration_since(modified)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    if age_ms >= HOOK_FRESH_MS {
        return None;
    }
    let raw = std::fs::read_to_string(&path).ok()?;
    parse_hook_payload(&raw, age_ms, now_unix_ms)
}

/// Stateful hysteresis tracker preventing rapid flickering between agent states.
#[derive(Debug, Clone)]
pub struct AgentActivityTracker {
    current: AiAgentActivityDto,
    last_active_signal_ms: u64,
    last_status_change_ms: u64,
    done_until_ms: u64,
    active_hold_ms: u64,
    done_display_ms: u64,
    status_switch_min_ms: u64,
}

impl Default for AgentActivityTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl AgentActivityTracker {
    pub fn new() -> Self {
        Self {
            current: AiAgentActivityDto::idle(),
            last_active_signal_ms: 0,
            last_status_change_ms: 0,
            done_until_ms: 0,
            active_hold_ms: ACTIVE_HOLD_MS,
            done_display_ms: DONE_DISPLAY_MS,
            status_switch_min_ms: STATUS_SWITCH_MIN_MS,
        }
    }

    pub fn reset(&mut self) -> AiAgentActivityDto {
        self.current = AiAgentActivityDto::idle();
        self.last_active_signal_ms = 0;
        self.last_status_change_ms = 0;
        self.done_until_ms = 0;
        self.current.clone()
    }

    pub fn update(
        &mut self,
        observation: Option<AiAgentActivityDto>,
        now_unix_ms: u64,
    ) -> AiAgentActivityDto {
        let active_obs = observation.filter(|o| o.active && o.status != "idle");

        if let Some(obs) = active_obs {
            if obs.status == "done" {
                let mut done_dto = obs;
                if self.current.active && self.current.agent_id == done_dto.agent_id {
                    done_dto.started_at_unix_ms = self.current.started_at_unix_ms;
                }
                done_dto.status = "done".to_string();
                self.current = done_dto;
                self.last_status_change_ms = now_unix_ms;
                self.done_until_ms = now_unix_ms.saturating_add(self.done_display_ms);
                return self.current.clone();
            }

            let same_agent = self.current.active
                && self.current.status != "done"
                && self.current.agent_id == obs.agent_id;

            self.last_active_signal_ms = now_unix_ms;
            self.done_until_ms = 0;

            if same_agent {
                let elapsed_status = now_unix_ms.saturating_sub(self.last_status_change_ms);
                if obs.status != self.current.status && elapsed_status >= self.status_switch_min_ms
                {
                    self.current.status = obs.status;
                    self.last_status_change_ms = now_unix_ms;
                }
                if !obs.detail.is_empty() {
                    self.current.detail = obs.detail;
                }
                if obs.hwnd != 0 {
                    self.current.hwnd = obs.hwnd;
                }
                self.current.accent_hex = obs.accent_hex;
                self.current.agent_name = obs.agent_name;
            } else {
                self.current = AiAgentActivityDto {
                    started_at_unix_ms: if obs.started_at_unix_ms > 0 {
                        obs.started_at_unix_ms
                    } else {
                        now_unix_ms
                    },
                    ..obs
                };
                self.last_status_change_ms = now_unix_ms;
            }

            return self.current.clone();
        }

        // No active observation right now.
        if !self.current.active || self.current.status == "idle" {
            self.current = AiAgentActivityDto::idle();
            return self.current.clone();
        }

        if self.current.status == "done" {
            if now_unix_ms >= self.done_until_ms {
                self.current = AiAgentActivityDto::idle();
                self.done_until_ms = 0;
            }
            return self.current.clone();
        }

        // Currently thinking/working: apply hold window, then transition to brief "done".
        if now_unix_ms.saturating_sub(self.last_active_signal_ms) >= self.active_hold_ms {
            self.current.status = "done".to_string();
            self.last_status_change_ms = now_unix_ms;
            self.done_until_ms = now_unix_ms.saturating_add(self.done_display_ms);
        }

        self.current.clone()
    }
}

fn unix_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

struct HandleGuard(HANDLE);

impl Drop for HandleGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() && !self.0.0.is_null() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

fn filetime_to_u64(ft: FILETIME) -> u64 {
    ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64)
}

fn query_process_image_name(pid: u32) -> Option<String> {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()? };
    let _guard = HandleGuard(handle);
    let mut buf = vec![0u16; 512];
    let mut size = buf.len() as u32;
    let ok = unsafe {
        QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut size)
            .is_ok()
    };
    if !ok || size == 0 {
        return None;
    }
    let full = String::from_utf16_lossy(&buf[..size as usize]);
    full.rsplit(['\\', '/']).next().map(ToString::to_string)
}

fn query_process_cpu_and_io(pid: u32) -> Option<(u64, u64)> {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()? };
    let _guard = HandleGuard(handle);

    let mut creation = FILETIME::default();
    let mut exit = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    let cpu_ok = unsafe {
        GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user).is_ok()
    };
    let cpu_100ns = if cpu_ok {
        filetime_to_u64(kernel).saturating_add(filetime_to_u64(user))
    } else {
        0
    };

    let mut io = IO_COUNTERS::default();
    let io_ok = unsafe { GetProcessIoCounters(handle, &mut io).is_ok() };
    let io_bytes = if io_ok {
        io.ReadTransferCount
            .saturating_add(io.WriteTransferCount)
            .saturating_add(io.OtherTransferCount)
    } else {
        0
    };

    if !cpu_ok && !io_ok {
        None
    } else {
        Some((cpu_100ns, io_bytes))
    }
}

fn snapshot_process_children() -> HashMap<u32, Vec<u32>> {
    let mut map: HashMap<u32, Vec<u32>> = HashMap::new();
    let Ok(snap) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
        return map;
    };
    let _guard = HandleGuard(snap);

    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };

    if unsafe { Process32FirstW(snap, &mut entry) }.is_ok() {
        loop {
            map.entry(entry.th32ParentProcessID)
                .or_default()
                .push(entry.th32ProcessID);
            if unsafe { Process32NextW(snap, &mut entry) }.is_err() {
                break;
            }
        }
    }
    map
}

fn collect_tree_sample(pid: u32, children_map: &HashMap<u32, Vec<u32>>) -> ProcessActivitySample {
    let mut sample = ProcessActivitySample::default();
    let mut stack = vec![(pid, 0u8)];
    let mut visited = Vec::with_capacity(16);

    while let Some((cur, depth)) = stack.pop() {
        if visited.contains(&cur) || visited.len() >= 32 {
            continue;
        }
        visited.push(cur);

        if let Some((cpu, io)) = query_process_cpu_and_io(cur) {
            sample.cpu_100ns = sample.cpu_100ns.saturating_add(cpu);
            sample.io_bytes = sample.io_bytes.saturating_add(io);
        }

        if depth > 0 {
            sample.active_child_count = sample.active_child_count.saturating_add(1);
        }

        if depth < 2 {
            if let Some(kids) = children_map.get(&cur) {
                for &kid in kids {
                    stack.push((kid, depth + 1));
                }
            }
        }
    }
    sample
}

struct EnumWindowCandidate {
    hwnd: isize,
    pid: u32,
    title: String,
}

unsafe extern "system" fn enum_windows_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let out = &mut *(lparam.0 as *mut Vec<EnumWindowCandidate>);
    if !IsWindowVisible(hwnd).as_bool() {
        return true.into();
    }
    let len = GetWindowTextLengthW(hwnd);
    if len <= 0 {
        return true.into();
    }
    let mut buf = vec![0u16; (len as usize) + 1];
    let copied = GetWindowTextW(hwnd, &mut buf);
    if copied <= 0 {
        return true.into();
    }
    let title = String::from_utf16_lossy(&buf[..copied as usize]);
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid != 0 {
        out.push(EnumWindowCandidate {
            hwnd: hwnd.0 as isize,
            pid,
            title,
        });
    }
    true.into()
}

fn enum_visible_titled_windows() -> Vec<EnumWindowCandidate> {
    let mut out = Vec::new();
    let ptr = &mut out as *mut Vec<EnumWindowCandidate>;
    unsafe {
        let _ = EnumWindows(Some(enum_windows_proc), LPARAM(ptr as isize));
    }
    out
}

#[derive(Default)]
struct ProcessSampler {
    prev: HashMap<u32, (ProcessActivitySample, u64)>,
}

impl ProcessSampler {
    fn sample_delta(
        &mut self,
        pid: u32,
        sample: ProcessActivitySample,
        now_ms: u64,
    ) -> Option<ProcessActivityDelta> {
        let prev = self.prev.insert(pid, (sample, now_ms))?;
        let dt_ms = now_ms.saturating_sub(prev.1);
        if dt_ms == 0 {
            return None;
        }
        Some(ProcessActivityDelta {
            cpu_delta_100ns: sample.cpu_100ns.saturating_sub(prev.0.cpu_100ns),
            io_delta_bytes: sample.io_bytes.saturating_sub(prev.0.io_bytes),
            active_child_count: sample.active_child_count,
            dt_ms,
        })
    }

    fn retain_pids(&mut self, live_pids: &[u32]) {
        self.prev.retain(|pid, _| live_pids.contains(pid));
    }
}

fn scan_windows_for_active_agent(
    sampler: &mut ProcessSampler,
    now_unix_ms: u64,
) -> Option<AiAgentActivityDto> {
    let self_pid = std::process::id();
    let windows = enum_visible_titled_windows();
    let fg_hwnd = unsafe { GetForegroundWindow().0 as isize };
    let mut exe_cache: HashMap<u32, String> = HashMap::new();
    let mut matched: Vec<(EnumWindowCandidate, AgentProfile)> = Vec::new();

    for win in windows {
        if win.pid == self_pid {
            continue;
        }
        let exe = exe_cache
            .entry(win.pid)
            .or_insert_with(|| query_process_image_name(win.pid).unwrap_or_default());
        if let Some(profile) = classify_agent(exe, &win.title) {
            matched.push((win, profile));
        }
    }

    if matched.is_empty() {
        sampler.retain_pids(&[]);
        return None;
    }

    let children_map = snapshot_process_children();
    let live_pids: Vec<u32> = matched.iter().map(|(w, _)| w.pid).collect();
    sampler.retain_pids(&live_pids);

    let mut best: Option<(i32, AiAgentActivityDto)> = None;
    let mut sampled_deltas: HashMap<u32, Option<ProcessActivityDelta>> = HashMap::new();

    for (win, profile) in matched {
        let delta = *sampled_deltas.entry(win.pid).or_insert_with(|| {
            let sample = collect_tree_sample(win.pid, &children_map);
            sampler.sample_delta(win.pid, sample, now_unix_ms)
        });
        let (status, detail) = detect_status_from_signals(&win.title, delta);
        if status == "idle" {
            continue;
        }
        let mut score = if status == "working" { 30 } else { 20 };
        if win.hwnd == fg_hwnd {
            score += 15;
        }
        if has_braille_spinner(&win.title) {
            score += 10;
        }
        let dto = AiAgentActivityDto {
            active: true,
            agent_id: profile.id.to_string(),
            agent_name: profile.name.to_string(),
            status: status.to_string(),
            detail,
            accent_hex: profile.accent_hex.to_string(),
            started_at_unix_ms: now_unix_ms,
            hwnd: win.hwnd,
        };
        match &best {
            Some((bs, _)) if score <= *bs => {}
            _ => best = Some((score, dto)),
        }
    }

    best.map(|(_, dto)| dto)
}

/// Brings a detected AI agent window to the foreground, restoring it if minimized.
pub fn focus_agent_hwnd(hwnd: isize) -> bool {
    if hwnd == 0 {
        return false;
    }
    let target = HWND(hwnd as *mut c_void);
    unsafe {
        if !IsWindow(target).as_bool() {
            return false;
        }
        if IsIconic(target).as_bool() {
            let _ = ShowWindow(target, SW_RESTORE);
        }
        let _ = AllowSetForegroundWindow(ASFW_ANY);
        let fg = GetForegroundWindow();
        let cur_tid = GetCurrentThreadId();
        let fg_tid = if !fg.0.is_null() {
            GetWindowThreadProcessId(fg, None)
        } else {
            0
        };
        let target_tid = GetWindowThreadProcessId(target, None);
        let attached_fg = fg_tid != 0
            && fg_tid != cur_tid
            && AttachThreadInput(cur_tid, fg_tid, true).as_bool();
        let attached_target = target_tid != 0
            && target_tid != cur_tid
            && target_tid != fg_tid
            && AttachThreadInput(cur_tid, target_tid, true).as_bool();
        let _ = BringWindowToTop(target);
        let ok = SetForegroundWindow(target).as_bool();
        if attached_target {
            let _ = AttachThreadInput(cur_tid, target_tid, false);
        }
        if attached_fg {
            let _ = AttachThreadInput(cur_tid, fg_tid, false);
        }
        ok
    }
}

pub struct AiAgentsController {
    enabled: Arc<AtomicBool>,
    power_saver: Arc<AtomicBool>,
    shutdown_flag: Arc<AtomicBool>,
    latest: Arc<RwLock<AiAgentActivityDto>>,
}

impl AiAgentsController {
    pub fn new(app: AppHandle, app_data_dir: PathBuf, initial_enabled: bool) -> Arc<Self> {
        let enabled = Arc::new(AtomicBool::new(initial_enabled));
        let power_saver = Arc::new(AtomicBool::new(false));
        let shutdown_flag = Arc::new(AtomicBool::new(false));
        let latest = Arc::new(RwLock::new(AiAgentActivityDto::idle()));

        let enabled_worker = Arc::clone(&enabled);
        let eco_worker = Arc::clone(&power_saver);
        let shutdown_worker = Arc::clone(&shutdown_flag);
        let latest_worker = Arc::clone(&latest);

        let _ = thread::Builder::new()
            .name("lumina-ai-agents".to_string())
            .spawn(move || {
                let mut tracker = AgentActivityTracker::new();
                let mut sampler = ProcessSampler::default();
                let mut last_emitted = AiAgentActivityDto::idle();

                while !shutdown_worker.load(Ordering::Acquire) {
                    let is_enabled = enabled_worker.load(Ordering::Acquire);
                    if !is_enabled {
                        let idle = tracker.reset();
                        if last_emitted != idle {
                            last_emitted = idle.clone();
                            *latest_worker.write().unwrap_or_else(|e| e.into_inner()) = idle.clone();
                            let _ = app.emit("live:ai-agent", &idle);
                        }
                    } else {
                        let now_ms = unix_now_ms();
                        let observation = read_hook_file(&app_data_dir, now_ms)
                            .or_else(|| scan_windows_for_active_agent(&mut sampler, now_ms));
                        let next = tracker.update(observation, now_ms);
                        if last_emitted != next {
                            last_emitted = next.clone();
                            *latest_worker.write().unwrap_or_else(|e| e.into_inner()) = next.clone();
                            let _ = app.emit("live:ai-agent", &next);
                        }
                    }

                    let wait_ms = if eco_worker.load(Ordering::Acquire) {
                        POLL_INTERVAL_ECO_MS
                    } else {
                        POLL_INTERVAL_NORMAL_MS
                    };
                    let mut slept = 0u64;
                    while slept < wait_ms && !shutdown_worker.load(Ordering::Acquire) {
                        thread::sleep(Duration::from_millis(SLEEP_SLICE_MS));
                        slept = slept.saturating_add(SLEEP_SLICE_MS);
                    }
                }
            });

        Arc::new(Self {
            enabled,
            power_saver,
            shutdown_flag,
            latest,
        })
    }

    pub fn current(&self) -> AiAgentActivityDto {
        self.latest
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn set_enabled(&self, enabled: bool) {
        self.enabled.store(enabled, Ordering::Release);
        if !enabled {
            let idle = AiAgentActivityDto::idle();
            *self.latest.write().unwrap_or_else(|e| e.into_inner()) = idle;
        }
    }

    pub fn set_power_saver(&self, enabled: bool) {
        self.power_saver.store(enabled, Ordering::Release);
    }

    pub fn shutdown(&self) {
        self.shutdown_flag.store(true, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_known_ai_agents_from_exe_and_title() {
        assert_eq!(
            classify_agent("Cursor.exe", "main.rs").map(|p| p.id),
            Some("cursor")
        );
        assert_eq!(
            classify_agent("Antigravity.exe", "Workspace").map(|p| p.id),
            Some("antigravity")
        );
        assert_eq!(
            classify_agent("chrome.exe", "Claude - Anthropic").map(|p| p.id),
            Some("claude")
        );
        assert_eq!(
            classify_agent("msedge.exe", "ChatGPT - Browser").map(|p| p.id),
            Some("chatgpt")
        );
        assert_eq!(
            classify_agent("chrome.exe", "Google Gemini").map(|p| p.id),
            Some("gemini")
        );
        assert_eq!(
            classify_agent("codex.exe", "Terminal").map(|p| p.id),
            Some("codex")
        );
        assert_eq!(
            classify_agent("Windsurf.exe", "Editor").map(|p| p.id),
            Some("windsurf")
        );
        assert_eq!(
            classify_agent("firefox.exe", "Perplexity AI Search").map(|p| p.id),
            Some("perplexity")
        );
        assert_eq!(
            classify_agent("Code.exe", "GitHub Copilot Chat").map(|p| p.id),
            Some("copilot")
        );
        assert_eq!(
            classify_agent("chrome.exe", "DeepSeek Chat").map(|p| p.id),
            Some("deepseek")
        );
        assert_eq!(
            classify_agent("chrome.exe", "Grok / X").map(|p| p.id),
            Some("grok")
        );
        assert_eq!(classify_agent("notepad.exe", "notes.txt"), None);
    }

    #[test]
    fn detects_status_from_braille_keywords_and_process_deltas() {
        let (st_braille, detail) = detect_status_from_signals("⠋ Claude Code - reading files", None);
        assert_eq!(st_braille, "thinking");
        assert_eq!(detail, "Claude Code - reading files");

        let (st_think, _) = detect_status_from_signals("Gemini — Thinking...", None);
        assert_eq!(st_think, "thinking");

        let (st_work, _) = detect_status_from_signals("Cursor - Running tests", None);
        assert_eq!(st_work, "working");

        let heavy_io = ProcessActivityDelta {
            cpu_delta_100ns: 100_000,
            io_delta_bytes: 256 * 1024,
            active_child_count: 2,
            dt_ms: 1_000,
        };
        let (st_io, d_io) = detect_status_from_signals("Codex", Some(heavy_io));
        assert_eq!(st_io, "working");
        assert!(d_io.contains("2 subprocess"));

        let mod_cpu = ProcessActivityDelta {
            cpu_delta_100ns: 400_000, // 40ms/s
            io_delta_bytes: 0,
            active_child_count: 0,
            dt_ms: 1_000,
        };
        let (st_cpu, _) = detect_status_from_signals("Claude", Some(mod_cpu));
        assert_eq!(st_cpu, "thinking");

        let idle_delta = ProcessActivityDelta {
            cpu_delta_100ns: 10_000, // 1ms/s
            io_delta_bytes: 128,
            active_child_count: 0,
            dt_ms: 1_000,
        };
        let (st_idle, _) = detect_status_from_signals("Claude", Some(idle_delta));
        assert_eq!(st_idle, "idle");
    }

    #[test]
    fn tracker_applies_hysteresis_and_done_transition() {
        let mut tracker = AgentActivityTracker::new();
        let make_obs = |status: &str, detail: &str| AiAgentActivityDto {
            active: true,
            agent_id: "claude".to_string(),
            agent_name: "Claude".to_string(),
            status: status.to_string(),
            detail: detail.to_string(),
            accent_hex: "#d97757".to_string(),
            started_at_unix_ms: 0,
            hwnd: 42,
        };

        // Enter thinking
        let s1 = tracker.update(Some(make_obs("thinking", "Planning")), 10_000);
        assert!(s1.active);
        assert_eq!(s1.status, "thinking");
        assert_eq!(s1.started_at_unix_ms, 10_000);

        // Rapid flip to working within STATUS_SWITCH_MIN_MS is suppressed
        let s2 = tracker.update(Some(make_obs("working", "Editing")), 10_500);
        assert_eq!(s2.status, "thinking");
        assert_eq!(s2.detail, "Editing");
        assert_eq!(s2.started_at_unix_ms, 10_000);

        // After STATUS_SWITCH_MIN_MS, switches to working
        let s3 = tracker.update(Some(make_obs("working", "Building")), 12_000);
        assert_eq!(s3.status, "working");

        // Brief signal drop holds active
        let s4 = tracker.update(None, 14_000);
        assert!(s4.active);
        assert_eq!(s4.status, "working");

        // After ACTIVE_HOLD_MS without signal, transitions to done
        let s5 = tracker.update(None, 16_000);
        assert!(s5.active);
        assert_eq!(s5.status, "done");

        // Still done within DONE_DISPLAY_MS
        let s6 = tracker.update(None, 19_000);
        assert!(s6.active);
        assert_eq!(s6.status, "done");

        // After DONE_DISPLAY_MS, transitions to idle
        let s7 = tracker.update(None, 20_500);
        assert!(!s7.active);
        assert_eq!(s7.status, "idle");
    }

    #[test]
    fn parses_hook_payload_and_rejects_stale_or_corrupt() {
        let valid = r#"{"agentId":"codex","status":"working","detail":"Running cargo test"}"#;
        let dto = parse_hook_payload(valid, 2_000, 99_000).expect("fresh hook should parse");
        assert!(dto.active);
        assert_eq!(dto.agent_id, "codex");
        assert_eq!(dto.agent_name, "Codex");
        assert_eq!(dto.accent_hex, "#22d3ee");
        assert_eq!(dto.status, "working");
        assert_eq!(dto.detail, "Running cargo test");
        assert_eq!(dto.started_at_unix_ms, 99_000);

        assert!(parse_hook_payload(valid, 15_000, 99_000).is_none());
        assert!(parse_hook_payload("{not-json", 100, 99_000).is_none());

        let idle = parse_hook_payload(r#"{"status":"idle"}"#, 100, 99_000).unwrap();
        assert!(!idle.active);
        assert_eq!(idle.status, "idle");
    }
}
