use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::UI::Shell::{FOLDERID_Downloads, SHGetKnownFolderPath, KF_FLAG_DEFAULT};

const COMPLETED_RETENTION_MS: u64 = 15_000;
const MIN_TMP_BYTES: u64 = 1024;
const TEMP_EXTENSIONS: [&str; 4] = [".crdownload", ".part", ".opdownload", ".tmp"];

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ActiveDownloadDto {
    pub id: String,
    pub file_name: String,
    pub path: String,
    pub bytes: u64,
    pub speed_kbps: f64,
    pub completed: bool,
    pub finished_at_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DownloadsStateDto {
    pub active: Vec<ActiveDownloadDto>,
    pub recent_completed: Vec<ActiveDownloadDto>,
}

fn unix_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn resolve_downloads_dir() -> Option<PathBuf> {
    unsafe {
        if let Ok(pwstr) = SHGetKnownFolderPath(&FOLDERID_Downloads, KF_FLAG_DEFAULT, None) {
            if !pwstr.0.is_null() {
                let s = pwstr.to_string().ok();
                CoTaskMemFree(Some(pwstr.0 as _));
                if let Some(path_str) = s {
                    let trimmed = path_str.trim();
                    if !trimmed.is_empty() {
                        let p = PathBuf::from(trimmed);
                        if p.is_dir() {
                            return Some(p);
                        }
                    }
                }
            }
        }
    }

    let profile = std::env::var_os("USERPROFILE")?;
    let fallback = PathBuf::from(profile).join("Downloads");
    fallback.is_dir().then_some(fallback)
}

/// Returns `Some(cleaned_filename)` if `raw_name` looks like an active browser/OS download
/// temporary file (`.crdownload`, `.part`, `.opdownload`, `.tmp`), skipping Office lock files,
/// `desktop.ini`, and dotfiles.
pub fn clean_download_filename(raw_name: &str) -> Option<String> {
    let trimmed = raw_name.trim();
    if trimmed.is_empty()
        || trimmed.starts_with("~$")
        || trimmed.starts_with('.')
        || trimmed.eq_ignore_ascii_case("desktop.ini")
    {
        return None;
    }

    let lower = trimmed.to_ascii_lowercase();
    for ext in TEMP_EXTENSIONS {
        if lower.ends_with(ext) && trimmed.len() > ext.len() {
            let base = trimmed[..trimmed.len() - ext.len()].trim();
            if !base.is_empty() {
                return Some(base.to_string());
            }
        }
    }
    None
}

fn is_tmp_extension(name: &str) -> bool {
    name.trim().to_ascii_lowercase().ends_with(".tmp")
}

#[derive(Debug, Clone)]
struct TrackedEntry {
    file_name: String,
    target_path: String,
    bytes: u64,
    speed_kbps: f64,
    last_seen_ms: u64,
}

#[derive(Debug)]
pub struct DownloadsTracker {
    downloads_dir: Option<PathBuf>,
    tracked: HashMap<String, TrackedEntry>,
    recent_completed: Vec<ActiveDownloadDto>,
}

impl Default for DownloadsTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl DownloadsTracker {
    pub fn new() -> Self {
        Self {
            downloads_dir: resolve_downloads_dir(),
            tracked: HashMap::new(),
            recent_completed: Vec::new(),
        }
    }

    #[allow(dead_code)]
    pub fn downloads_dir(&self) -> Option<&Path> {
        self.downloads_dir.as_deref()
    }

    pub fn poll(&mut self) -> DownloadsStateDto {
        if self.downloads_dir.is_none() {
            self.downloads_dir = resolve_downloads_dir();
        }

        let now_ms = unix_now_ms();
        let mut entries: Vec<(String, String, u64)> = Vec::new();

        if let Some(ref dir) = self.downloads_dir {
            if let Ok(read_dir) = std::fs::read_dir(dir) {
                for item in read_dir.flatten() {
                    let path = item.path();
                    let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
                        continue;
                    };
                    if clean_download_filename(file_name).is_none() {
                        continue;
                    }
                    let Ok(meta) = item.metadata() else {
                        continue;
                    };
                    if !meta.is_file() {
                        continue;
                    }
                    entries.push((
                        file_name.to_string(),
                        path.to_string_lossy().to_string(),
                        meta.len(),
                    ));
                }
            }
        }

        self.poll_entries(&entries, now_ms, |target| Path::new(target).is_file())
    }

    /// Pure testable state transition method.
    /// Each entry is `(raw_file_name, full_temp_path, size_bytes)`.
    pub fn poll_entries(
        &mut self,
        entries: &[(String, String, u64)],
        now_ms: u64,
        target_exists: impl Fn(&str) -> bool,
    ) -> DownloadsStateDto {
        let mut seen_ids = HashSet::new();
        let mut active = Vec::new();

        for (raw_name, full_path, bytes) in entries {
            let Some(cleaned_name) = clean_download_filename(raw_name) else {
                continue;
            };
            if is_tmp_extension(raw_name) && *bytes < MIN_TMP_BYTES {
                continue;
            }

            let id = full_path.to_ascii_lowercase();
            seen_ids.insert(id.clone());

            let target_path = strip_temp_suffix(full_path, raw_name, &cleaned_name);

            let speed_kbps = if let Some(prev) = self.tracked.get_mut(&id) {
                let elapsed_ms = now_ms.saturating_sub(prev.last_seen_ms);
                let delta_bytes = bytes.saturating_sub(prev.bytes);
                let instant_kbps = if elapsed_ms > 0 {
                    (delta_bytes as f64 / 1024.0) / (elapsed_ms as f64 / 1000.0)
                } else {
                    prev.speed_kbps
                };
                let smoothed = if elapsed_ms > 0 {
                    if prev.speed_kbps > 0.0 && instant_kbps > 0.0 {
                        prev.speed_kbps * 0.45 + instant_kbps * 0.55
                    } else {
                        instant_kbps
                    }
                } else {
                    prev.speed_kbps
                };
                prev.bytes = *bytes;
                prev.speed_kbps = smoothed.max(0.0);
                prev.last_seen_ms = now_ms;
                prev.file_name = cleaned_name.clone();
                prev.target_path = target_path.clone();
                prev.speed_kbps
            } else {
                self.tracked.insert(
                    id.clone(),
                    TrackedEntry {
                        file_name: cleaned_name.clone(),
                        target_path: target_path.clone(),
                        bytes: *bytes,
                        speed_kbps: 0.0,
                        last_seen_ms: now_ms,
                    },
                );
                0.0
            };

            active.push(ActiveDownloadDto {
                id,
                file_name: cleaned_name,
                path: full_path.clone(),
                bytes: *bytes,
                speed_kbps: (speed_kbps * 10.0).round() / 10.0,
                completed: false,
                finished_at_ms: 0,
            });
        }

        let disappeared: Vec<String> = self
            .tracked
            .keys()
            .filter(|id| !seen_ids.contains(*id))
            .cloned()
            .collect();

        for id in disappeared {
            if let Some(prev) = self.tracked.remove(&id) {
                if target_exists(&prev.target_path) {
                    let completed_item = ActiveDownloadDto {
                        id: prev.target_path.to_ascii_lowercase(),
                        file_name: prev.file_name,
                        path: prev.target_path,
                        bytes: prev.bytes,
                        speed_kbps: 0.0,
                        completed: true,
                        finished_at_ms: now_ms,
                    };
                    self.recent_completed
                        .retain(|c| c.id != completed_item.id);
                    self.recent_completed.insert(0, completed_item);
                }
            }
        }

        self.recent_completed
            .retain(|c| now_ms.saturating_sub(c.finished_at_ms) < COMPLETED_RETENTION_MS);

        active.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.file_name.cmp(&b.file_name)));

        DownloadsStateDto {
            active,
            recent_completed: self.recent_completed.clone(),
        }
    }
}

fn strip_temp_suffix(full_temp_path: &str, raw_name: &str, cleaned_name: &str) -> String {
    if let Some(prefix_len) = full_temp_path.len().checked_sub(raw_name.len()) {
        if full_temp_path.is_char_boundary(prefix_len) && &full_temp_path[prefix_len..] == raw_name
        {
            return format!("{}{}", &full_temp_path[..prefix_len], cleaned_name);
        }
    }
    let p = Path::new(full_temp_path);
    match p.parent() {
        Some(parent) => parent.join(cleaned_name).to_string_lossy().to_string(),
        None => cleaned_name.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_download_filename_recognizes_temp_suffixes_and_skips_noise() {
        assert_eq!(
            clean_download_filename("installer.exe.crdownload"),
            Some("installer.exe".to_string())
        );
        assert_eq!(
            clean_download_filename("archive.zip.part"),
            Some("archive.zip".to_string())
        );
        assert_eq!(
            clean_download_filename("video.mp4.opdownload"),
            Some("video.mp4".to_string())
        );
        assert_eq!(
            clean_download_filename("report.pdf.TMP"),
            Some("report.pdf".to_string())
        );
        assert_eq!(clean_download_filename("~$document.docx.tmp"), None);
        assert_eq!(clean_download_filename(".hidden.crdownload"), None);
        assert_eq!(clean_download_filename("desktop.ini"), None);
        assert_eq!(clean_download_filename("normal.zip"), None);
        assert_eq!(clean_download_filename(".crdownload"), None);
    }

    #[test]
    fn poll_entries_tracks_speed_and_promotes_completed_downloads() {
        let mut tracker = DownloadsTracker::new();
        let dir = r"C:\Users\test\Downloads";
        let temp_path = format!(r"{dir}\setup.exe.crdownload");
        let final_path = format!(r"{dir}\setup.exe");

        // Ignore tiny .tmp files (< 1024 bytes)
        let s0 = tracker.poll_entries(
            &[(
                "tiny.tmp".to_string(),
                format!(r"{dir}\tiny.tmp"),
                512,
            )],
            1000,
            |_| false,
        );
        assert!(s0.active.is_empty());

        // Start download
        let s1 = tracker.poll_entries(
            &[("setup.exe.crdownload".to_string(), temp_path.clone(), 1024)],
            2000,
            |_| false,
        );
        assert_eq!(s1.active.len(), 1);
        assert_eq!(s1.active[0].file_name, "setup.exe");
        assert_eq!(s1.active[0].speed_kbps, 0.0);

        // Progress +100 KB over 1 second
        let s2 = tracker.poll_entries(
            &[(
                "setup.exe.crdownload".to_string(),
                temp_path,
                1024 + 1024 * 100,
            )],
            3000,
            |_| false,
        );
        assert_eq!(s2.active.len(), 1);
        assert!((s2.active[0].speed_kbps - 100.0).abs() < 0.2);

        // Temp file disappears and target file now exists -> promoted to recent_completed
        let s3 = tracker.poll_entries(&[], 4000, |p| p == final_path);
        assert!(s3.active.is_empty());
        assert_eq!(s3.recent_completed.len(), 1);
        assert_eq!(s3.recent_completed[0].file_name, "setup.exe");
        assert!(s3.recent_completed[0].completed);
        assert_eq!(s3.recent_completed[0].path, final_path);

        // Still present before 15s expiry
        let s4 = tracker.poll_entries(&[], 18_999, |_| true);
        assert_eq!(s4.recent_completed.len(), 1);

        // Expired at 15s
        let s5 = tracker.poll_entries(&[], 19_000, |_| true);
        assert!(s5.recent_completed.is_empty());
    }
}
