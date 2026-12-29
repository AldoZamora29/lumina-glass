use std::collections::VecDeque;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use windows::core::{w, HSTRING};
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

const MAX_LOG_FILE_BYTES: u64 = 1_572_864; // 1.5 MiB active + 1.5 MiB backup = 3 MiB max
const MAX_LINE_CHARS: usize = 2000;
const ACTIVE_LOG_NAME: &str = "lumina-glass.log";
const BACKUP_LOG_NAME: &str = "lumina-glass.log.1";

struct LoggerInner {
    dir: PathBuf,
    max_bytes: u64,
}

static LOGGER: OnceLock<Mutex<LoggerInner>> = OnceLock::new();

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Converts Unix epoch seconds to `(year, month, day, hour, minute, second)` in UTC
/// using Howard Hinnant's civil-from-days algorithm (zero external crates).
fn epoch_secs_to_utc(secs: u64) -> (i32, u32, u32, u32, u32, u32) {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = (rem / 3_600) as u32;
    let minute = ((rem % 3_600) / 60) as u32;
    let second = (rem % 60) as u32;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32; // [1, 12]
    let year = (y + if m <= 2 { 1 } else { 0 }) as i32;
    (year, m, d, hour, minute, second)
}

pub fn format_utc_timestamp(secs: u64) -> String {
    let (y, m, d, hh, mm, ss) = epoch_secs_to_utc(secs);
    format!("{y:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}Z")
}

pub fn format_filename_timestamp(secs: u64) -> String {
    let (y, m, d, hh, mm, ss) = epoch_secs_to_utc(secs);
    format!("{y:04}{m:02}{d:02}-{hh:02}{mm:02}{ss:02}")
}

fn sanitize_message(msg: &str) -> String {
    let cleaned: String = msg
        .chars()
        .map(|c| if c == '\n' || c == '\r' || c == '\0' { ' ' } else { c })
        .take(MAX_LINE_CHARS)
        .collect();
    cleaned.trim().to_string()
}

fn write_rotating_line(
    dir: &Path,
    max_bytes: u64,
    level: &str,
    tag: &str,
    msg: &str,
) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    let active_path = dir.join(ACTIVE_LOG_NAME);
    let backup_path = dir.join(BACKUP_LOG_NAME);

    if let Ok(meta) = fs::metadata(&active_path) {
        if meta.len() >= max_bytes {
            if backup_path.exists() {
                let _ = fs::remove_file(&backup_path);
            }
            let _ = fs::rename(&active_path, &backup_path);
        }
    }

    let ts = format_utc_timestamp(now_epoch_secs());
    let clean = sanitize_message(msg);
    let line = format!("[{ts}] [{level}] [{tag}] {clean}\n");

    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&active_path)?;
    file.write_all(line.as_bytes())?;
    Ok(())
}

pub fn init_logger(logs_dir: PathBuf) {
    let _ = fs::create_dir_all(&logs_dir);
    let cell = LOGGER.get_or_init(|| {
        Mutex::new(LoggerInner {
            dir: logs_dir.clone(),
            max_bytes: MAX_LOG_FILE_BYTES,
        })
    });
    if let Ok(mut guard) = cell.lock() {
        guard.dir = logs_dir;
    }
    log_info(
        "startup",
        &format!("Lumina Glass v{} initialized", env!("CARGO_PKG_VERSION")),
    );
}

pub fn get_logs_dir() -> Option<PathBuf> {
    LOGGER
        .get()
        .map(|m| m.lock().unwrap_or_else(|e| e.into_inner()).dir.clone())
}

pub fn log_line(level: &str, tag: &str, msg: &str) {
    let Some(cell) = LOGGER.get() else {
        return;
    };
    let guard = cell.lock().unwrap_or_else(|e| e.into_inner());
    let _ = write_rotating_line(&guard.dir, guard.max_bytes, level, tag, msg);
}

pub fn log_info(tag: &str, msg: &str) {
    log_line("INFO", tag, msg);
}

pub fn log_warn(tag: &str, msg: &str) {
    log_line("WARN", tag, msg);
}

pub fn log_error(tag: &str, msg: &str) {
    log_line("ERROR", tag, msg);
}

fn push_file_lines_bounded(path: &Path, ring: &mut VecDeque<String>, max_lines: usize) {
    let Ok(file) = File::open(path) else {
        return;
    };
    let reader = BufReader::new(file);
    for line in reader.lines().map_while(Result::ok) {
        if ring.len() >= max_lines {
            ring.pop_front();
        }
        ring.push_back(line);
    }
}

pub fn read_recent_logs_from_dir(dir: &Path, max_lines: usize) -> Vec<String> {
    if max_lines == 0 {
        return Vec::new();
    }
    let mut ring: VecDeque<String> = VecDeque::with_capacity(max_lines.min(512));
    let backup = dir.join(BACKUP_LOG_NAME);
    let active = dir.join(ACTIVE_LOG_NAME);
    if backup.is_file() {
        push_file_lines_bounded(&backup, &mut ring, max_lines);
    }
    if active.is_file() {
        push_file_lines_bounded(&active, &mut ring, max_lines);
    }
    ring.into_iter().collect()
}

pub fn read_recent_logs(max_lines: usize) -> Vec<String> {
    let Some(dir) = get_logs_dir() else {
        return Vec::new();
    };
    read_recent_logs_from_dir(&dir, max_lines)
}

pub fn default_export_dir() -> PathBuf {
    if let Ok(profile) = std::env::var("USERPROFILE") {
        let base = PathBuf::from(&profile);
        let desktop = base.join("Desktop");
        if desktop.is_dir() {
            return desktop;
        }
        let onedrive_desktop = base.join("OneDrive").join("Desktop");
        if onedrive_desktop.is_dir() {
            return onedrive_desktop;
        }
        if base.is_dir() {
            return base;
        }
    }
    std::env::temp_dir()
}

pub fn write_diagnostic_report(
    output_dir: &Path,
    summary: &str,
    logs_dir: Option<&Path>,
    max_log_lines: usize,
) -> Result<PathBuf, String> {
    fs::create_dir_all(output_dir)
        .map_err(|e| format!("No se pudo crear carpeta de exportación: {e}"))?;
    let ts_file = format_filename_timestamp(now_epoch_secs());
    let ts_iso = format_utc_timestamp(now_epoch_secs());
    let mut out_path = output_dir.join(format!("lumina-glass-diag-{ts_file}.txt"));
    if out_path.exists() {
        let mut idx = 2u32;
        loop {
            let candidate = output_dir.join(format!("lumina-glass-diag-{ts_file}-{idx}.txt"));
            if !candidate.exists() {
                out_path = candidate;
                break;
            }
            idx += 1;
        }
    }

    let mut content = String::new();
    content.push_str("=== Lumina Glass Diagnostic Report ===\n");
    content.push_str(&format!("Generated (UTC): {ts_iso}\n"));
    content.push_str(&format!("App Version: {}\n", env!("CARGO_PKG_VERSION")));
    content.push_str(&format!(
        "OS / Arch: {} / {}\n",
        std::env::consts::OS,
        std::env::consts::ARCH
    ));
    content.push_str("\n--- System Summary ---\n");
    content.push_str(summary.trim());
    content.push_str("\n\n--- Recent Logs ---\n");

    let lines = match logs_dir {
        Some(d) => read_recent_logs_from_dir(d, max_log_lines),
        None => Vec::new(),
    };
    if lines.is_empty() {
        content.push_str("(Sin entradas de log recientes)\n");
    } else {
        for line in lines {
            content.push_str(&line);
            content.push('\n');
        }
    }

    fs::write(&out_path, content.as_bytes())
        .map_err(|e| format!("No se pudo guardar el reporte de diagnóstico: {e}"))?;
    Ok(out_path)
}

pub fn open_logs_folder() -> Result<(), String> {
    let dir = get_logs_dir().ok_or_else(|| "El sistema de logs no está inicializado.".to_string())?;
    let _ = fs::create_dir_all(&dir);
    let h_dir = HSTRING::from(dir.to_string_lossy().to_string());
    let res = unsafe {
        ShellExecuteW(
            HWND::default(),
            w!("open"),
            &h_dir,
            None,
            None,
            SW_SHOWNORMAL,
        )
    };
    if (res.0 as isize) > 32 {
        Ok(())
    } else {
        Err("No se pudo abrir la carpeta de logs.".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unique_temp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("lumina_{prefix}_{nanos}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn utc_timestamp_formats_known_epoch_dates() {
        assert_eq!(format_utc_timestamp(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_utc_timestamp(1_767_000_000), "2025-12-29T09:20:00Z");
        assert_eq!(format_filename_timestamp(1_767_000_000), "20251229-092000");
    }

    #[test]
    fn logger_rotates_file_when_exceeding_max_bytes() {
        let dir = unique_temp_dir("log_rotate");
        for i in 0..8 {
            write_rotating_line(
                &dir,
                128,
                "INFO",
                "test",
                &format!("message payload number {i} padding-padding-padding"),
            )
            .unwrap();
        }
        let active = dir.join(ACTIVE_LOG_NAME);
        let backup = dir.join(BACKUP_LOG_NAME);
        assert!(active.is_file(), "active log must exist");
        assert!(backup.is_file(), "rotated backup log must exist");
        let active_len = fs::metadata(&active).unwrap().len();
        assert!(
            active_len < 300,
            "active log should stay bounded after rotation, got {active_len}"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_recent_logs_returns_tail_in_chronological_order() {
        let dir = unique_temp_dir("log_tail");
        fs::write(dir.join(BACKUP_LOG_NAME), "line-1\nline-2\nline-3\n").unwrap();
        fs::write(dir.join(ACTIVE_LOG_NAME), "line-4\nline-5\n").unwrap();

        let tail = read_recent_logs_from_dir(&dir, 3);
        assert_eq!(tail, vec!["line-3", "line-4", "line-5"]);

        let all = read_recent_logs_from_dir(&dir, 10);
        assert_eq!(all, vec!["line-1", "line-2", "line-3", "line-4", "line-5"]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_diagnostic_report_includes_summary_and_recent_logs() {
        let logs = unique_temp_dir("diag_logs");
        let out = unique_temp_dir("diag_out");
        write_rotating_line(&logs, 4096, "WARN", "dxgi", "fallback invoked").unwrap();

        let report = write_diagnostic_report(&out, "GPU: Test Adapter\nMonitors: 2", Some(&logs), 20)
            .expect("report write should succeed");
        assert!(report.is_file());
        let text = fs::read_to_string(&report).unwrap();
        assert!(text.contains("Lumina Glass Diagnostic Report"));
        assert!(text.contains("GPU: Test Adapter"));
        assert!(text.contains("fallback invoked"));

        let _ = fs::remove_dir_all(&logs);
        let _ = fs::remove_dir_all(&out);
    }
}
