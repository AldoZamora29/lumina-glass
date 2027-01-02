use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

const CANDIDATE_WINDOW_MS: u64 = 300_000;
const THINKING_MAX_AGE_MS: u64 = 120_000;
const WORKING_MAX_AGE_MS: u64 = 180_000;
const BRAIN_FALLBACK_SCAN_INTERVAL_MS: u64 = 15_000;
const TAIL_INITIAL_BYTES: u64 = 65_536;
const TAIL_MAX_BYTES: u64 = 1_048_576;

#[derive(Debug, Deserialize)]
struct TranscriptLine {
    #[serde(default, rename = "type")]
    step_type: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    tool_calls: Vec<TranscriptToolCall>,
}

#[derive(Debug, Deserialize)]
struct TranscriptToolCall {
    #[serde(default)]
    name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TranscriptStepState {
    Idle,
    Thinking,
    Working,
}

fn is_user_waiting_tool(name: &str) -> bool {
    let low = name.trim().to_ascii_lowercase();
    matches!(low.as_str(), "ask_question" | "notify_user")
}

/// Parses a single `transcript.jsonl` entry into its age-independent step state.
/// Returns `None` if the line is invalid or incomplete JSON.
pub fn parse_transcript_step_state(raw_line: &str) -> Option<TranscriptStepState> {
    let parsed: TranscriptLine = serde_json::from_str(raw_line).ok()?;
    let step_type = parsed.step_type.trim().to_ascii_uppercase();
    let status = parsed.status.trim().to_ascii_uppercase();

    if matches!(status.as_str(), "CANCELED" | "CANCELLED") || step_type == "ERROR_MESSAGE" {
        return Some(TranscriptStepState::Idle);
    }

    if step_type == "PLANNER_RESPONSE" {
        if status == "ERROR" {
            return Some(TranscriptStepState::Idle);
        }
        if status == "DONE" {
            if parsed.tool_calls.is_empty()
                || parsed
                    .tool_calls
                    .iter()
                    .all(|tc| is_user_waiting_tool(&tc.name))
            {
                return Some(TranscriptStepState::Idle);
            }
            return Some(TranscriptStepState::Working);
        }
        if matches!(
            status.as_str(),
            "RUNNING" | "GENERATING" | "IN_PROGRESS" | "PENDING"
        ) {
            return Some(TranscriptStepState::Thinking);
        }
        return Some(TranscriptStepState::Idle);
    }

    if step_type == "GENERIC" {
        return Some(if matches!(status.as_str(), "RUNNING" | "IN_PROGRESS" | "PENDING") {
            TranscriptStepState::Working
        } else if matches!(status.as_str(), "DONE" | "ERROR") {
            TranscriptStepState::Thinking
        } else {
            TranscriptStepState::Idle
        });
    }

    if matches!(
        step_type.as_str(),
        "USER_INPUT" | "SYSTEM_MESSAGE" | "CHECKPOINT"
    ) {
        return Some(TranscriptStepState::Thinking);
    }

    Some(TranscriptStepState::Idle)
}

/// Applies staleness caps to a parsed transcript step state.
pub fn evaluate_step_with_age(state: TranscriptStepState, age_ms: u64) -> Option<&'static str> {
    match state {
        TranscriptStepState::Working if age_ms <= WORKING_MAX_AGE_MS => Some("working"),
        TranscriptStepState::Thinking if age_ms <= THINKING_MAX_AGE_MS => Some("thinking"),
        _ => None,
    }
}

/// Convenience wrapper combining parsing and staleness evaluation for a transcript line.
pub fn classify_transcript_line(raw_line: &str, age_ms: u64) -> Option<&'static str> {
    let state = parse_transcript_step_state(raw_line)?;
    evaluate_step_with_age(state, age_ms)
}

fn read_tail_step_state(path: &Path) -> Option<TranscriptStepState> {
    let mut file = File::open(path).ok()?;
    let file_len = file.metadata().ok()?.len();
    if file_len == 0 {
        return Some(TranscriptStepState::Idle);
    }

    let mut window = file_len.min(TAIL_INITIAL_BYTES);
    let mut buf = Vec::new();
    loop {
        let start = file_len.saturating_sub(window);
        if file.seek(SeekFrom::Start(start)).is_err() {
            return None;
        }
        buf.clear();
        buf.reserve(window as usize);
        if file.read_to_end(&mut buf).is_err() {
            return None;
        }

        let text = String::from_utf8_lossy(&buf);
        let slice = if start > 0 {
            match text.find('\n') {
                Some(idx) => &text[idx + 1..],
                None => "",
            }
        } else {
            &text
        };

        let mut checked = 0usize;
        for line in slice.lines().rev() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Some(state) = parse_transcript_step_state(trimmed) {
                return Some(state);
            }
            checked += 1;
            if checked >= 2 {
                break;
            }
        }

        if window >= file_len || window >= TAIL_MAX_BYTES {
            break;
        }
        window = window.saturating_mul(2).min(file_len).min(TAIL_MAX_BYTES);
    }

    None
}

/// Default Antigravity data roots under the current user's home directory.
pub fn default_antigravity_roots() -> Vec<PathBuf> {
    let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) else {
        return Vec::new();
    };
    let gemini = PathBuf::from(home).join(".gemini");
    vec![
        gemini.join("antigravity"),
        gemini.join("antigravity-ide"),
        gemini.join("antigravity-cli"),
    ]
}

fn extract_conv_id_from_filename(name: &str) -> Option<&str> {
    const SUFFIXES: &[&str] = &[".db-wal", ".db-shm", ".db", ".pb", ".jsonl"];
    let stem = SUFFIXES
        .iter()
        .find_map(|suffix| name.strip_suffix(suffix))?;
    if stem.is_empty() || stem.contains('.') || stem.contains('/') || stem.contains('\\') {
        return None;
    }
    Some(stem)
}

fn file_modified_unix_ms(meta: &fs::Metadata) -> Option<u64> {
    let modified = meta.modified().ok()?;
    let dur = modified.duration_since(UNIX_EPOCH).ok()?;
    Some(dur.as_millis() as u64)
}

fn transcript_path_for(brain_dir: &Path, conv_id: &str) -> PathBuf {
    brain_dir
        .join(conv_id)
        .join(".system_generated")
        .join("logs")
        .join("transcript.jsonl")
}

/// Watches Antigravity on-disk conversation transcripts to determine real model/tool activity.
pub struct AntigravityTranscriptWatcher {
    roots: Vec<PathBuf>,
    /// Maps transcript path -> `(modified_unix_ms, file_len, parsed_step_state)`.
    cache: HashMap<PathBuf, (u64, u64, TranscriptStepState)>,
    /// Active transcripts from the last poll; always re-checked so completion is detected promptly.
    active_paths: HashSet<PathBuf>,
    last_brain_scan_ms: u64,
}

impl Default for AntigravityTranscriptWatcher {
    fn default() -> Self {
        Self::new()
    }
}

impl AntigravityTranscriptWatcher {
    pub fn new() -> Self {
        Self::with_roots(default_antigravity_roots())
    }

    pub fn with_roots(roots: Vec<PathBuf>) -> Self {
        Self {
            roots,
            cache: HashMap::new(),
            active_paths: HashSet::new(),
            last_brain_scan_ms: 0,
        }
    }

    /// Returns `Some("working")` or `Some("thinking")` when at least one Antigravity
    /// conversation transcript shows active, non-stale work; otherwise `None`.
    pub fn detect(&mut self, now_unix_ms: u64) -> Option<&'static str> {
        let mut candidates: HashSet<PathBuf> = self.active_paths.iter().cloned().collect();
        let do_brain_fallback = self.last_brain_scan_ms == 0
            || now_unix_ms.saturating_sub(self.last_brain_scan_ms)
                >= BRAIN_FALLBACK_SCAN_INTERVAL_MS;

        for root in &self.roots {
            let brain_dir = root.join("brain");
            if !brain_dir.is_dir() {
                continue;
            }

            let conv_dir = root.join("conversations");
            let has_conv_dir = conv_dir.is_dir();
            if has_conv_dir {
                if let Ok(entries) = fs::read_dir(&conv_dir) {
                    for entry in entries.flatten() {
                        let Ok(meta) = entry.metadata() else {
                            continue;
                        };
                        let Some(mtime_ms) = file_modified_unix_ms(&meta) else {
                            continue;
                        };
                        if now_unix_ms.saturating_sub(mtime_ms) > CANDIDATE_WINDOW_MS {
                            continue;
                        }
                        let file_name = entry.file_name();
                        let Some(name_str) = file_name.to_str() else {
                            continue;
                        };
                        if let Some(conv_id) = extract_conv_id_from_filename(name_str) {
                            candidates.insert(transcript_path_for(&brain_dir, conv_id));
                        }
                    }
                }
            }

            if !has_conv_dir || do_brain_fallback {
                if let Ok(entries) = fs::read_dir(&brain_dir) {
                    for entry in entries.flatten() {
                        let path = entry
                            .path()
                            .join(".system_generated")
                            .join("logs")
                            .join("transcript.jsonl");
                        let Ok(meta) = fs::metadata(&path) else {
                            continue;
                        };
                        let Some(mtime_ms) = file_modified_unix_ms(&meta) else {
                            continue;
                        };
                        if now_unix_ms.saturating_sub(mtime_ms) <= WORKING_MAX_AGE_MS {
                            candidates.insert(path);
                        }
                    }
                }
            }
        }

        if do_brain_fallback {
            self.last_brain_scan_ms = now_unix_ms;
        }

        let mut next_active_paths = HashSet::new();
        let mut best: Option<(u64, bool, &'static str)> = None;

        for path in candidates {
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            let Some(mtime_ms) = file_modified_unix_ms(&meta) else {
                continue;
            };
            let age_ms = now_unix_ms.saturating_sub(mtime_ms);
            if age_ms > WORKING_MAX_AGE_MS {
                continue;
            }
            let file_len = meta.len();

            let state = match self.cache.get(&path) {
                Some(&(cached_mtime, cached_len, cached_state))
                    if cached_mtime == mtime_ms && cached_len == file_len =>
                {
                    cached_state
                }
                _ => {
                    let Some(parsed_state) = read_tail_step_state(&path) else {
                        continue;
                    };
                    self.cache
                        .insert(path.clone(), (mtime_ms, file_len, parsed_state));
                    parsed_state
                }
            };

            if let Some(status) = evaluate_step_with_age(state, age_ms) {
                next_active_paths.insert(path);
                let is_working = status == "working";
                let replace = match best {
                    None => true,
                    Some((best_mtime, best_working, _)) => {
                        (mtime_ms > best_mtime) || (mtime_ms == best_mtime && is_working && !best_working)
                    }
                };
                if replace {
                    best = Some((mtime_ms, is_working, status));
                }
            }
        }

        self.active_paths = next_active_paths;
        self.cache
            .retain(|_, (mtime, _, _)| now_unix_ms.saturating_sub(*mtime) <= CANDIDATE_WINDOW_MS);

        best.map(|(_, _, status)| status)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn make_temp_root(label: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "lumina_agy_test_{label}_{}_{id}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp root");
        dir
    }

    fn write_transcript(root: &Path, conv_id: &str, content: &str) -> (PathBuf, u64) {
        let path = transcript_path_for(&root.join("brain"), conv_id);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create logs dir");
        }
        fs::write(&path, content).expect("write transcript");
        let mtime = file_modified_unix_ms(&fs::metadata(&path).expect("metadata")).expect("mtime");
        (path, mtime)
    }

    fn touch_conv_file(root: &Path, file_name: &str) -> u64 {
        let conv_dir = root.join("conversations");
        fs::create_dir_all(&conv_dir).expect("create conversations dir");
        let path = conv_dir.join(file_name);
        fs::write(&path, b"wal").expect("write conv marker");
        file_modified_unix_ms(&fs::metadata(&path).expect("metadata")).expect("mtime")
    }

    #[test]
    fn classifies_terminal_and_idle_transcript_lines() {
        for line in [
            r#"{"step_index":10,"type":"PLANNER_RESPONSE","status":"DONE","content":"All set"}"#,
            r#"{"step_index":11,"type":"PLANNER_RESPONSE","status":"DONE","tool_calls":[]}"#,
            r#"{"step_index":12,"type":"PLANNER_RESPONSE","status":"CANCELED"}"#,
            r#"{"step_index":13,"type":"PLANNER_RESPONSE","status":"CANCELLED"}"#,
            r#"{"step_index":14,"type":"PLANNER_RESPONSE","status":"ERROR"}"#,
            r#"{"step_index":15,"type":"ERROR_MESSAGE","status":"DONE","content":"boom"}"#,
            r#"{"step_index":16,"type":"PLANNER_RESPONSE","status":"DONE","tool_calls":[{"name":"ask_question"}]}"#,
            r#"{"step_index":17,"type":"PLANNER_RESPONSE","status":"DONE","tool_calls":[{"name":"notify_user"}]}"#,
        ] {
            assert_eq!(
                classify_transcript_line(line, 0),
                None,
                "expected idle for line: {line}"
            );
        }
        assert_eq!(classify_transcript_line("{bad json", 0), None);
    }

    #[test]
    fn classifies_active_transcript_lines_with_staleness_caps() {
        let user_input = r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"hi"}"#;
        assert_eq!(classify_transcript_line(user_input, 0), Some("thinking"));
        assert_eq!(
            classify_transcript_line(user_input, THINKING_MAX_AGE_MS),
            Some("thinking")
        );
        assert_eq!(
            classify_transcript_line(user_input, THINKING_MAX_AGE_MS + 1),
            None
        );

        let tool_call = r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","tool_calls":[{"name":"run_command"}]}"#;
        assert_eq!(classify_transcript_line(tool_call, 0), Some("working"));
        assert_eq!(
            classify_transcript_line(tool_call, WORKING_MAX_AGE_MS),
            Some("working")
        );
        assert_eq!(
            classify_transcript_line(tool_call, WORKING_MAX_AGE_MS + 1),
            None
        );

        let mixed_tools = r#"{"step_index":3,"type":"PLANNER_RESPONSE","status":"DONE","tool_calls":[{"name":"ask_question"},{"name":"run_command"}]}"#;
        assert_eq!(classify_transcript_line(mixed_tools, 0), Some("working"));

        let planner_running = r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"RUNNING"}"#;
        assert_eq!(
            classify_transcript_line(planner_running, 0),
            Some("thinking")
        );

        let generic_running = r#"{"step_index":5,"type":"GENERIC","status":"RUNNING"}"#;
        assert_eq!(
            classify_transcript_line(generic_running, 0),
            Some("working")
        );
        assert_eq!(
            classify_transcript_line(generic_running, WORKING_MAX_AGE_MS + 1),
            None
        );

        let generic_done = r#"{"step_index":6,"type":"GENERIC","status":"DONE"}"#;
        assert_eq!(classify_transcript_line(generic_done, 0), Some("thinking"));
        assert_eq!(
            classify_transcript_line(generic_done, THINKING_MAX_AGE_MS + 1),
            None
        );

        let sys_msg = r#"{"step_index":7,"type":"SYSTEM_MESSAGE","status":"DONE"}"#;
        assert_eq!(classify_transcript_line(sys_msg, 0), Some("thinking"));

        let checkpoint = r#"{"step_index":8,"type":"CHECKPOINT","status":"DONE"}"#;
        assert_eq!(classify_transcript_line(checkpoint, 0), Some("thinking"));
    }

    #[test]
    fn extracts_conversation_ids_from_marker_filenames() {
        assert_eq!(
            extract_conv_id_from_filename("364adb02-1536.db-wal"),
            Some("364adb02-1536")
        );
        assert_eq!(
            extract_conv_id_from_filename("abc-123.db-shm"),
            Some("abc-123")
        );
        assert_eq!(extract_conv_id_from_filename("abc-123.db"), Some("abc-123"));
        assert_eq!(extract_conv_id_from_filename("abc-123.pb"), Some("abc-123"));
        assert_eq!(
            extract_conv_id_from_filename("abc-123.jsonl"),
            Some("abc-123")
        );
        assert_eq!(extract_conv_id_from_filename(".db"), None);
        assert_eq!(extract_conv_id_from_filename("foo.bar.db"), None);
        assert_eq!(extract_conv_id_from_filename("notes.txt"), None);
    }

    #[test]
    fn watcher_tracks_full_turn_lifecycle_via_conversations_fast_path() {
        let root = make_temp_root("lifecycle");
        let conv_id = "conv-lifecycle";
        let mut watcher = AntigravityTranscriptWatcher::with_roots(vec![root.clone()]);

        let (_, m0) = write_transcript(
            &root,
            conv_id,
            r#"{"step_index":0,"type":"PLANNER_RESPONSE","status":"DONE","content":"idle"}"#,
        );
        let c0 = touch_conv_file(&root, &format!("{conv_id}.db-wal"));
        assert_eq!(watcher.detect(m0.max(c0)), None);

        let (_, m1) = write_transcript(
            &root,
            conv_id,
            "{\"step_index\":0,\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\"}\n{\"step_index\":1,\"type\":\"USER_INPUT\",\"status\":\"DONE\"}\n",
        );
        assert_eq!(watcher.detect(m1), Some("thinking"));

        let (_, m2) = write_transcript(
            &root,
            conv_id,
            "{\"step_index\":1,\"type\":\"USER_INPUT\",\"status\":\"DONE\"}\n{\"step_index\":2,\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\",\"tool_calls\":[{\"name\":\"read_file\"}]}\n",
        );
        assert_eq!(watcher.detect(m2), Some("working"));

        let (_, m3) = write_transcript(
            &root,
            conv_id,
            "{\"step_index\":2,\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\",\"tool_calls\":[{\"name\":\"read_file\"}]}\n{\"step_index\":3,\"type\":\"GENERIC\",\"status\":\"DONE\"}\n",
        );
        assert_eq!(watcher.detect(m3), Some("thinking"));

        let (_, m4) = write_transcript(
            &root,
            conv_id,
            "{\"step_index\":3,\"type\":\"GENERIC\",\"status\":\"DONE\"}\n{\"step_index\":4,\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\",\"content\":\"Done!\"}\n",
        );
        assert_eq!(watcher.detect(m4), None);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn watcher_discovers_transcripts_via_brain_fallback_without_conversations_dir() {
        let root = make_temp_root("brain_fallback");
        let (_, mtime) = write_transcript(
            &root,
            "conv-only-brain",
            r#"{"step_index":0,"type":"USER_INPUT","status":"DONE","content":"hello"}"#,
        );
        let mut watcher = AntigravityTranscriptWatcher::with_roots(vec![root.clone()]);
        assert_eq!(watcher.detect(mtime), Some("thinking"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn watcher_reads_large_transcript_tail_and_handles_partial_trailing_line() {
        let root = make_temp_root("large_tail");
        let mut content = String::with_capacity(140_000);
        let filler = format!(
            "{{\"step_index\":0,\"type\":\"GENERIC\",\"status\":\"DONE\",\"content\":\"{}\"}}\n",
            "x".repeat(2000)
        );
        for _ in 0..60 {
            content.push_str(&filler);
        }
        assert!(content.len() > 100_000);
        content.push_str(
            "{\"step_index\":61,\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\",\"tool_calls\":[{\"name\":\"edit_file\"}]}\n",
        );
        // Simulate mid-write partial trailing JSON line
        content.push_str("{\"step_index\":62,\"type\":\"GEN");

        let (_, mtime) = write_transcript(&root, "conv-large", &content);
        let mut watcher = AntigravityTranscriptWatcher::with_roots(vec![root.clone()]);
        assert_eq!(watcher.detect(mtime), Some("working"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn watcher_expires_cached_active_transcript_when_time_advances() {
        let root = make_temp_root("cache_expiry");
        let (_, mtime) = write_transcript(
            &root,
            "conv-expiry",
            r#"{"step_index":0,"type":"USER_INPUT","status":"DONE"}"#,
        );
        let mut watcher = AntigravityTranscriptWatcher::with_roots(vec![root.clone()]);
        assert_eq!(watcher.detect(mtime + 500), Some("thinking"));
        assert_eq!(watcher.detect(mtime + THINKING_MAX_AGE_MS), Some("thinking"));
        assert_eq!(watcher.detect(mtime + THINKING_MAX_AGE_MS + 1), None);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn watcher_reports_active_if_any_conversation_is_active_then_idle_when_all_finish() {
        let root = make_temp_root("multi_conv");
        let (_, m_main) = write_transcript(
            &root,
            "conv-main",
            r#"{"step_index":5,"type":"PLANNER_RESPONSE","status":"DONE","content":"waiting"}"#,
        );
        let _ = touch_conv_file(&root, "conv-main.db-wal");

        let (_, m_sub) = write_transcript(
            &root,
            "conv-sub",
            r#"{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","tool_calls":[{"name":"run_command"}]}"#,
        );
        let c_sub = touch_conv_file(&root, "conv-sub.db-wal");

        let mut watcher = AntigravityTranscriptWatcher::with_roots(vec![root.clone()]);
        let now = m_main.max(m_sub).max(c_sub);
        assert_eq!(watcher.detect(now), Some("working"));

        let (_, m_sub_done) = write_transcript(
            &root,
            "conv-sub",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"subagent done"}"#,
        );
        assert_eq!(watcher.detect(now.max(m_sub_done)), None);

        let _ = fs::remove_dir_all(&root);
    }
}
