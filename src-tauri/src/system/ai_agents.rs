use crate::system::ai_agents_antigravity::AntigravityTranscriptWatcher;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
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

const MAX_TREE_PIDS: usize = 48;

fn is_worker_process(exe_name: &str) -> bool {
    let low = exe_name.trim().to_ascii_lowercase();
    let stem = low.strip_suffix(".exe").unwrap_or(&low);
    if stem.is_empty() {
        return false;
    }
    if stem.contains("language_server") {
        return true;
    }
    const WORKER_STEMS: &[&str] = &[
        "node",
        "python",
        "python3",
        "cargo",
        "rustc",
        "git",
        "powershell",
        "pwsh",
        "cmd",
        "bash",
        "sh",
        "language_server",
        "agent",
        "claude",
        "codex",
        "esbuild",
        "tsc",
        "vite",
        "rg",
        "fd",
        "go",
        "dotnet",
        "java",
        "bun",
        "deno",
        "uv",
        "pip",
        "npm",
        "pnpm",
        "yarn",
    ];
    WORKER_STEMS.contains(&stem)
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct PidSample {
    pid: u32,
    cpu_100ns: u64,
    disk_io_bytes: u64,
    is_worker: bool,
    is_child: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ProcessActivityDelta {
    pub tree_cpu_delta_100ns: u64,
    pub tree_disk_io_delta_bytes: u64,
    pub worker_cpu_delta_100ns: u64,
    pub worker_disk_io_delta_bytes: u64,
    pub active_worker_count: u32,
    pub dt_ms: u64,
    pub is_foreground: bool,
}

fn is_filename_token_char(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '-' | '.' | '/' | '\\')
}

fn token_has_file_extension(token: &str) -> bool {
    let bytes = token.as_bytes();
    for i in 0..bytes.len().saturating_sub(1) {
        if bytes[i] == b'.' && bytes[i + 1].is_ascii_alphanumeric() {
            return true;
        }
    }
    false
}

fn contains_status_keyword(title_low: &str, keyword: &str) -> bool {
    let mut start = 0;
    while let Some(pos) = title_low[start..].find(keyword) {
        let abs = start + pos;
        let end = abs + keyword.len();

        let prev_char = title_low[..abs].chars().next_back();
        let next_char = title_low[end..].chars().next();

        let before_ok = prev_char.map(|c| !c.is_alphanumeric()).unwrap_or(true);
        let after_ok = next_char.map(|c| !c.is_alphanumeric()).unwrap_or(true);

        if before_ok && after_ok {
            let preceded_by_slash = matches!(prev_char, Some('/' | '\\'));
            let followed_by_dot_alnum = next_char == Some('.')
                && title_low[end..]
                    .chars()
                    .nth(1)
                    .map(|c| c.is_ascii_alphanumeric())
                    .unwrap_or(false);

            if !preceded_by_slash && !followed_by_dot_alnum {
                let mut tok_start = abs;
                for (idx, c) in title_low[..abs].char_indices().rev() {
                    if is_filename_token_char(c) {
                        tok_start = idx;
                    } else {
                        break;
                    }
                }
                let mut tok_end = end;
                for (rel_idx, c) in title_low[end..].char_indices() {
                    if is_filename_token_char(c) {
                        tok_end = end + rel_idx + c.len_utf8();
                    } else {
                        break;
                    }
                }
                let token = &title_low[tok_start..tok_end];
                let looks_like_path = token.contains('/') || token.contains('\\');
                let looks_like_file = token_has_file_extension(token);
                if !looks_like_path && !looks_like_file {
                    return true;
                }
            }
        }

        start = abs + keyword.len();
    }
    false
}

/// Strips braille spinners and redundant agent name segments from a window title.
pub fn clean_agent_detail(title: &str, agent_name: &str) -> String {
    let no_braille: String = title
        .chars()
        .filter(|c| !BRAILLE_SPINNERS.contains(c))
        .collect();
    let normalized = no_braille
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if normalized.is_empty() {
        return String::new();
    }

    let agent_trim = agent_name.trim();
    if !agent_trim.is_empty() && normalized.eq_ignore_ascii_case(agent_trim) {
        return String::new();
    }

    let mut segments: Vec<&str> = Vec::new();
    let mut rest = normalized.as_str();
    loop {
        let next_sep = [" — ", " – ", " - ", " | "]
            .iter()
            .filter_map(|sep| rest.find(sep).map(|idx| (idx, sep.len())))
            .min_by_key(|(idx, _)| *idx);
        if let Some((idx, sep_len)) = next_sep {
            let part = rest[..idx].trim();
            if !part.is_empty()
                && (agent_trim.is_empty() || !part.eq_ignore_ascii_case(agent_trim))
            {
                segments.push(part);
            }
            rest = &rest[idx + sep_len..];
        } else {
            let part = rest.trim();
            if !part.is_empty()
                && (agent_trim.is_empty() || !part.eq_ignore_ascii_case(agent_trim))
            {
                segments.push(part);
            }
            break;
        }
    }

    let joined = segments.join(" - ");
    if joined.is_empty() || (!agent_trim.is_empty() && joined.eq_ignore_ascii_case(agent_trim)) {
        return String::new();
    }
    truncate_detail(&joined, 72)
}

/// Detects `"thinking"`, `"working"`, or `"idle"` from window title and process activity deltas.
/// Returns `(status, detail, is_explicit)`.
pub fn detect_status_from_signals(
    title: &str,
    agent_name: &str,
    delta: Option<ProcessActivityDelta>,
) -> (&'static str, String, bool) {
    let trimmed = title.trim();
    let detail = clean_agent_detail(trimmed, agent_name);

    if has_braille_spinner(trimmed) {
        return ("thinking", detail, true);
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
    if THINKING_KEYWORDS
        .iter()
        .any(|k| contains_status_keyword(&low, k))
    {
        return ("thinking", detail, true);
    }

    const WORKING_KEYWORDS: &[&str] = &[
        "working",
        "running",
        "building",
        "compiling",
        "testing",
        "executing",
        "trabajando",
        "ejecutando",
        "compilando",
    ];
    if WORKING_KEYWORDS
        .iter()
        .any(|k| contains_status_keyword(&low, k))
    {
        return ("working", detail, true);
    }

    if let Some(d) = delta {
        let dt_scale = (d.dt_ms.max(400) as f64) / 1000.0;
        let tree_cpu_ms_per_sec = (d.tree_cpu_delta_100ns as f64 / 10_000.0) / dt_scale;
        let tree_io_kb_per_sec = (d.tree_disk_io_delta_bytes as f64 / 1024.0) / dt_scale;
        let worker_cpu_ms_per_sec = (d.worker_cpu_delta_100ns as f64 / 10_000.0) / dt_scale;
        let worker_io_kb_per_sec = (d.worker_disk_io_delta_bytes as f64 / 1024.0) / dt_scale;

        if worker_cpu_ms_per_sec >= 250.0
            || worker_io_kb_per_sec >= 1024.0
            || (tree_cpu_ms_per_sec >= 480.0
                && (d.active_worker_count > 0 || tree_io_kb_per_sec >= 1024.0))
        {
            return ("working", detail, false);
        }
        if worker_cpu_ms_per_sec >= 130.0 || (d.is_foreground && tree_cpu_ms_per_sec >= 260.0) {
            return ("thinking", detail, false);
        }
    }

    ("idle", detail, false)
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
    consecutive_heuristic_polls: u8,
    pending_agent_id: String,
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
            consecutive_heuristic_polls: 0,
            pending_agent_id: String::new(),
        }
    }

    pub fn reset(&mut self) -> AiAgentActivityDto {
        self.current = AiAgentActivityDto::idle();
        self.last_active_signal_ms = 0;
        self.last_status_change_ms = 0;
        self.done_until_ms = 0;
        self.consecutive_heuristic_polls = 0;
        self.pending_agent_id.clear();
        self.current.clone()
    }

    pub fn update(
        &mut self,
        observation: Option<AiAgentActivityDto>,
        now_unix_ms: u64,
    ) -> AiAgentActivityDto {
        self.update_with_confidence(observation, true, now_unix_ms)
    }

    pub fn update_with_confidence(
        &mut self,
        observation: Option<AiAgentActivityDto>,
        is_explicit: bool,
        now_unix_ms: u64,
    ) -> AiAgentActivityDto {
        let active_obs = observation.filter(|o| o.active && o.status != "idle");

        if let Some(obs) = active_obs {
            if !self.current.active && !is_explicit {
                if self.pending_agent_id == obs.agent_id {
                    self.consecutive_heuristic_polls =
                        self.consecutive_heuristic_polls.saturating_add(1);
                } else {
                    self.pending_agent_id = obs.agent_id.clone();
                    self.consecutive_heuristic_polls = 1;
                }
                if self.consecutive_heuristic_polls < 2 {
                    return self.current.clone();
                }
            }
            self.consecutive_heuristic_polls = 0;
            self.pending_agent_id.clear();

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

        // No active observation right now: clear any pending heuristic streak.
        self.consecutive_heuristic_polls = 0;
        self.pending_agent_id.clear();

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
    // Exclude OtherTransferCount so Chromium/Electron IPC pipe chatter doesn't inflate I/O deltas.
    let disk_io_bytes = if io_ok {
        io.ReadTransferCount.saturating_add(io.WriteTransferCount)
    } else {
        0
    };

    if !cpu_ok && !io_ok {
        None
    } else {
        Some((cpu_100ns, disk_io_bytes))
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

fn collect_tree_sample(
    root_pid: u32,
    children_map: &HashMap<u32, Vec<u32>>,
    exe_cache: &mut HashMap<u32, String>,
) -> Vec<PidSample> {
    let mut out = Vec::with_capacity(16);
    let mut stack = vec![(root_pid, 0u8)];
    let mut visited = HashSet::with_capacity(16);

    while let Some((cur, depth)) = stack.pop() {
        if out.len() >= MAX_TREE_PIDS || !visited.insert(cur) {
            continue;
        }

        if let Some((cpu_100ns, disk_io_bytes)) = query_process_cpu_and_io(cur) {
            let exe = exe_cache
                .entry(cur)
                .or_insert_with(|| query_process_image_name(cur).unwrap_or_default());
            out.push(PidSample {
                pid: cur,
                cpu_100ns,
                disk_io_bytes,
                is_worker: is_worker_process(exe),
                is_child: depth > 0,
            });
        }

        if depth < 2 {
            if let Some(kids) = children_map.get(&cur) {
                for &kid in kids {
                    if !visited.contains(&kid) {
                        stack.push((kid, depth + 1));
                    }
                }
            }
        }
    }
    out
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
    prev_pids: HashMap<u32, (u64, u64)>,
    prev_roots: HashMap<u32, u64>,
}

impl ProcessSampler {
    fn sample_tree_delta(
        &mut self,
        root_pid: u32,
        samples: &[PidSample],
        now_ms: u64,
    ) -> Option<ProcessActivityDelta> {
        let prev_ts = self.prev_roots.insert(root_pid, now_ms);
        let dt_ms = prev_ts.map(|t| now_ms.saturating_sub(t)).unwrap_or(0);
        let dt_scale = (dt_ms.max(400) as f64) / 1000.0;

        let mut tree_cpu_delta_100ns = 0u64;
        let mut tree_disk_io_delta_bytes = 0u64;
        let mut worker_cpu_delta_100ns = 0u64;
        let mut worker_disk_io_delta_bytes = 0u64;
        let mut active_worker_count = 0u32;

        for s in samples {
            if let Some((prev_cpu, prev_io)) =
                self.prev_pids.insert(s.pid, (s.cpu_100ns, s.disk_io_bytes))
            {
                if dt_ms > 0 {
                    let d_cpu = s.cpu_100ns.saturating_sub(prev_cpu);
                    let d_io = s.disk_io_bytes.saturating_sub(prev_io);
                    tree_cpu_delta_100ns = tree_cpu_delta_100ns.saturating_add(d_cpu);
                    tree_disk_io_delta_bytes = tree_disk_io_delta_bytes.saturating_add(d_io);
                    if s.is_worker {
                        worker_cpu_delta_100ns = worker_cpu_delta_100ns.saturating_add(d_cpu);
                        worker_disk_io_delta_bytes =
                            worker_disk_io_delta_bytes.saturating_add(d_io);
                        if s.is_child {
                            let child_cpu_ms_per_sec = (d_cpu as f64 / 10_000.0) / dt_scale;
                            let child_io_kb_per_sec = (d_io as f64 / 1024.0) / dt_scale;
                            if child_cpu_ms_per_sec >= 80.0 || child_io_kb_per_sec >= 512.0 {
                                active_worker_count = active_worker_count.saturating_add(1);
                            }
                        }
                    }
                }
            }
        }

        if dt_ms == 0 {
            return None;
        }

        Some(ProcessActivityDelta {
            tree_cpu_delta_100ns,
            tree_disk_io_delta_bytes,
            worker_cpu_delta_100ns,
            worker_disk_io_delta_bytes,
            active_worker_count,
            dt_ms,
            is_foreground: false,
        })
    }

    fn retain_pids(&mut self, live_pids: &HashSet<u32>, live_roots: &HashSet<u32>) {
        self.prev_pids.retain(|pid, _| live_pids.contains(pid));
        self.prev_roots.retain(|pid, _| live_roots.contains(pid));
    }
}

fn is_antigravity_exe(exe_name: &str) -> bool {
    let low = exe_name.trim().to_ascii_lowercase();
    let stem = low.strip_suffix(".exe").unwrap_or(&low);
    stem.contains("antigravity") || stem == "agy"
}

fn is_antigravity_process_running() -> bool {
    let Ok(snap) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
        return false;
    };
    let _guard = HandleGuard(snap);

    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };

    if unsafe { Process32FirstW(snap, &mut entry) }.is_ok() {
        loop {
            let nul_pos = entry
                .szExeFile
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(entry.szExeFile.len());
            let exe = String::from_utf16_lossy(&entry.szExeFile[..nul_pos]);
            let low = exe.trim().to_ascii_lowercase();
            let stem = low.strip_suffix(".exe").unwrap_or(&low);
            if is_antigravity_exe(stem) || stem.starts_with("language_server") {
                return true;
            }
            if unsafe { Process32NextW(snap, &mut entry) }.is_err() {
                break;
            }
        }
    }
    false
}

fn scan_windows_for_active_agent(
    sampler: &mut ProcessSampler,
    agy_watcher: &mut AntigravityTranscriptWatcher,
    now_unix_ms: u64,
) -> Option<(AiAgentActivityDto, bool)> {
    let self_pid = std::process::id();
    let windows = enum_visible_titled_windows();
    let fg_hwnd = unsafe { GetForegroundWindow().0 as isize };
    let mut exe_cache: HashMap<u32, String> = HashMap::new();
    let mut matched: Vec<(EnumWindowCandidate, AgentProfile)> = Vec::new();
    let mut agy_window: Option<(isize, String, bool)> = None;

    for win in windows {
        if win.pid == self_pid {
            continue;
        }
        let exe = exe_cache
            .entry(win.pid)
            .or_insert_with(|| query_process_image_name(win.pid).unwrap_or_default());
        if let Some(profile) = classify_agent(exe, &win.title) {
            if profile.id == "antigravity" {
                if is_antigravity_exe(exe) {
                    let is_foreground = win.hwnd == fg_hwnd;
                    let detail = clean_agent_detail(&win.title, profile.name);
                    let replace = match &agy_window {
                        None => true,
                        Some((_, prev_detail, prev_fg)) => {
                            (is_foreground && !*prev_fg)
                                || (is_foreground == *prev_fg
                                    && !detail.is_empty()
                                    && prev_detail.is_empty())
                        }
                    };
                    if replace {
                        agy_window = Some((win.hwnd, detail, is_foreground));
                    }
                }
            } else {
                matched.push((win, profile));
            }
        }
    }

    let mut best: Option<(i32, AiAgentActivityDto, bool)> = None;
    if let Some(status) = agy_watcher.detect(now_unix_ms) {
        if agy_window.is_some() || is_antigravity_process_running() {
            let (hwnd, detail, is_foreground) = agy_window.unwrap_or((0, String::new(), false));
            let mut score = if status == "working" { 30 } else { 20 };
            score += 15; // explicit authoritative transcript state
            if is_foreground {
                score += 15;
            }
            best = Some((
                score,
                AiAgentActivityDto {
                    active: true,
                    agent_id: "antigravity".to_string(),
                    agent_name: "Antigravity".to_string(),
                    status: status.to_string(),
                    detail,
                    accent_hex: "#38bdf8".to_string(),
                    started_at_unix_ms: now_unix_ms,
                    hwnd,
                },
                true,
            ));
        }
    }

    if matched.is_empty() {
        let empty = HashSet::new();
        sampler.retain_pids(&empty, &empty);
        return best.map(|(_, dto, is_explicit)| (dto, is_explicit));
    }

    let children_map = snapshot_process_children();
    let mut live_pids: HashSet<u32> = HashSet::new();
    let mut live_roots: HashSet<u32> = HashSet::new();

    let mut sampled_deltas: HashMap<u32, Option<ProcessActivityDelta>> = HashMap::new();

    for (win, profile) in matched {
        let is_foreground = win.hwnd == fg_hwnd;
        live_roots.insert(win.pid);
        let base_delta = *sampled_deltas.entry(win.pid).or_insert_with(|| {
            let tree_samples = collect_tree_sample(win.pid, &children_map, &mut exe_cache);
            for s in &tree_samples {
                live_pids.insert(s.pid);
            }
            sampler.sample_tree_delta(win.pid, &tree_samples, now_unix_ms)
        });
        let delta = base_delta.map(|mut d| {
            d.is_foreground = is_foreground;
            d
        });
        let (status, detail, is_explicit) =
            detect_status_from_signals(&win.title, profile.name, delta);
        if status == "idle" {
            continue;
        }
        let mut score = if status == "working" { 30 } else { 20 };
        if is_explicit {
            score += 15;
        }
        if is_foreground {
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
            Some((bs, _, _)) if score <= *bs => {}
            _ => best = Some((score, dto, is_explicit)),
        }
    }

    sampler.retain_pids(&live_pids, &live_roots);
    best.map(|(_, dto, is_explicit)| (dto, is_explicit))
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
                let mut agy_watcher = AntigravityTranscriptWatcher::new();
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
                        let (observation, is_explicit) =
                            match read_hook_file(&app_data_dir, now_ms) {
                                Some(hook_dto) => (Some(hook_dto), true),
                                None => match scan_windows_for_active_agent(
                                    &mut sampler,
                                    &mut agy_watcher,
                                    now_ms,
                                ) {
                                    Some((dto, explicit)) => (Some(dto), explicit),
                                    None => (None, false),
                                },
                            };
                        let next =
                            tracker.update_with_confidence(observation, is_explicit, now_ms);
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
        let (st_braille, detail, exp_braille) =
            detect_status_from_signals("⠋ Claude Code - reading files", "Claude", None);
        assert_eq!(st_braille, "thinking");
        assert!(exp_braille);
        assert_eq!(detail, "Claude Code - reading files");

        let (st_think, d_think, exp_think) =
            detect_status_from_signals("Gemini — Thinking...", "Gemini", None);
        assert_eq!(st_think, "thinking");
        assert!(exp_think);
        assert_eq!(d_think, "Thinking...");

        let (st_work, d_work, exp_work) =
            detect_status_from_signals("Cursor - Running tests", "Cursor", None);
        assert_eq!(st_work, "working");
        assert!(exp_work);
        assert_eq!(d_work, "Running tests");

        // Idle Electron IDE: moderate background tree CPU & disk I/O with 0 active workers -> idle
        let idle_electron = ProcessActivityDelta {
            tree_cpu_delta_100ns: 650_000, // 65 ms/s
            tree_disk_io_delta_bytes: 80 * 1024, // 80 KB/s
            worker_cpu_delta_100ns: 0,
            worker_disk_io_delta_bytes: 0,
            active_worker_count: 0,
            dt_ms: 1_000,
            is_foreground: true,
        };
        let (st_idle_el, d_idle_el, exp_idle_el) = detect_status_from_signals(
            "desarrollo - Lumina Glass - Antigravity",
            "Antigravity",
            Some(idle_electron),
        );
        assert_eq!(st_idle_el, "idle");
        assert!(!exp_idle_el);
        assert_eq!(d_idle_el, "desarrollo - Lumina Glass");
        assert!(!d_idle_el.contains("subprocess active"));

        // Heavy worker CPU/IO triggers working (heuristic) and never emits "subprocess active"
        let heavy_worker = ProcessActivityDelta {
            tree_cpu_delta_100ns: 3_000_000,
            tree_disk_io_delta_bytes: 1_536 * 1024,
            worker_cpu_delta_100ns: 2_600_000, // 260 ms/s
            worker_disk_io_delta_bytes: 1_536 * 1024, // 1536 KB/s
            active_worker_count: 2,
            dt_ms: 1_000,
            is_foreground: false,
        };
        let (st_io, d_io, exp_io) =
            detect_status_from_signals("Codex", "Codex", Some(heavy_worker));
        assert_eq!(st_io, "working");
        assert!(!exp_io);
        assert_eq!(d_io, "");
        assert!(!d_io.contains("subprocess active"));

        // Moderate worker CPU -> thinking (heuristic)
        let mod_worker_cpu = ProcessActivityDelta {
            tree_cpu_delta_100ns: 1_500_000,
            tree_disk_io_delta_bytes: 0,
            worker_cpu_delta_100ns: 1_400_000, // 140 ms/s
            worker_disk_io_delta_bytes: 0,
            active_worker_count: 1,
            dt_ms: 1_000,
            is_foreground: false,
        };
        let (st_cpu, _, exp_cpu) =
            detect_status_from_signals("Claude", "Claude", Some(mod_worker_cpu));
        assert_eq!(st_cpu, "thinking");
        assert!(!exp_cpu);

        let idle_delta = ProcessActivityDelta {
            tree_cpu_delta_100ns: 10_000,
            tree_disk_io_delta_bytes: 128,
            worker_cpu_delta_100ns: 0,
            worker_disk_io_delta_bytes: 0,
            active_worker_count: 0,
            dt_ms: 1_000,
            is_foreground: false,
        };
        let (st_idle, _, _) = detect_status_from_signals("Claude", "Claude", Some(idle_delta));
        assert_eq!(st_idle, "idle");
    }

    #[test]
    fn filename_guard_ignores_keywords_in_filenames_and_paths() {
        for title in [
            "thinking.ts - Antigravity",
            "working.rs - Cursor",
            "src/planning/notes.md - Antigravity",
            "working_notes.md - Antigravity",
            "src\\executing\\runner.rs - Cursor",
            "my-testing-helper.spec.ts - Antigravity",
        ] {
            let (status, detail, is_explicit) =
                detect_status_from_signals(title, "Antigravity", None);
            assert_eq!(status, "idle", "expected idle for title: {title}");
            assert!(!is_explicit, "expected non-explicit for title: {title}");
            assert!(!detail.contains("subprocess active"));
        }
    }

    #[test]
    fn clean_agent_detail_strips_redundant_name_and_subprocess_text() {
        assert_eq!(
            clean_agent_detail("desarrollo - Lumina Glass - Antigravity", "Antigravity"),
            "desarrollo - Lumina Glass"
        );
        assert_eq!(clean_agent_detail("Antigravity", "Antigravity"), "");
        assert_eq!(
            clean_agent_detail("Cursor — Refactoring", "Cursor"),
            "Refactoring"
        );
        assert_eq!(
            clean_agent_detail("Claude | Building UI", "Claude"),
            "Building UI"
        );
        assert!(!clean_agent_detail("desarrollo - Lumina Glass - Antigravity", "Antigravity")
            .contains("subprocess active"));
    }

    #[test]
    fn tracker_requires_two_consecutive_heuristic_polls_but_activates_explicit_immediately() {
        let mut tracker = AgentActivityTracker::new();
        let make_obs = |agent_id: &str, status: &str| AiAgentActivityDto {
            active: true,
            agent_id: agent_id.to_string(),
            agent_name: agent_id.to_string(),
            status: status.to_string(),
            detail: "Lumina Glass".to_string(),
            accent_hex: "#38bdf8".to_string(),
            started_at_unix_ms: 0,
            hwnd: 100,
        };

        // Single heuristic spike is ignored
        let h1 = tracker.update_with_confidence(Some(make_obs("antigravity", "thinking")), false, 1_000);
        assert!(!h1.active);
        assert_eq!(h1.status, "idle");

        // Idle resets streak
        let _ = tracker.update_with_confidence(None, false, 2_000);
        let h2 = tracker.update_with_confidence(Some(make_obs("antigravity", "thinking")), false, 3_000);
        assert!(!h2.active);

        // Different agent resets streak
        let h3 = tracker.update_with_confidence(Some(make_obs("cursor", "working")), false, 4_000);
        assert!(!h3.active);

        // Second consecutive poll for the same agent activates
        let h4 = tracker.update_with_confidence(Some(make_obs("cursor", "working")), false, 5_000);
        assert!(h4.active);
        assert_eq!(h4.agent_id, "cursor");
        assert_eq!(h4.status, "working");

        // Explicit signal activates immediately on poll 1
        let mut explicit_tracker = AgentActivityTracker::new();
        let e1 = explicit_tracker.update_with_confidence(
            Some(make_obs("claude", "thinking")),
            true,
            10_000,
        );
        assert!(e1.active);
        assert_eq!(e1.agent_id, "claude");
        assert_eq!(e1.status, "thinking");
    }

    #[test]
    fn worker_process_classification_excludes_ide_and_browser_helpers() {
        for worker in [
            "node.exe",
            "python.exe",
            "python3",
            "cargo.exe",
            "rustc.exe",
            "git.exe",
            "powershell.exe",
            "pwsh.exe",
            "cmd.exe",
            "bash.exe",
            "language_server_windows_x64.exe",
            "claude.exe",
            "codex.exe",
            "esbuild.exe",
            "rg.exe",
        ] {
            assert!(is_worker_process(worker), "expected worker: {worker}");
        }
        for helper in [
            "Antigravity.exe",
            "Cursor.exe",
            "Windsurf.exe",
            "chrome.exe",
            "brave.exe",
            "msedge.exe",
            "firefox.exe",
            "electron.exe",
            "crashpad_handler.exe",
            "msedgewebview2.exe",
            "conhost.exe",
            "",
        ] {
            assert!(!is_worker_process(helper), "expected non-worker: {helper}");
        }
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

    #[test]
    fn recognizes_antigravity_executables_only() {
        assert!(is_antigravity_exe("Antigravity.exe"));
        assert!(is_antigravity_exe("antigravity"));
        assert!(is_antigravity_exe("agy.exe"));
        assert!(is_antigravity_exe("AGY"));
        assert!(!is_antigravity_exe("chrome.exe"));
        assert!(!is_antigravity_exe("Code.exe"));
        assert!(!is_antigravity_exe("msedge.exe"));
        assert!(!is_antigravity_exe("Cursor.exe"));
    }
}
