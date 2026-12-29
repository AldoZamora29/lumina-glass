pub mod dxgi_capture;

use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::Duration;

/// Size in bytes of the little-endian binary frame header prepended to every backdrop payload.
pub const FRAME_HEADER_LEN: usize = 36;

/// Physical-pixel screen rectangle to capture behind a given overlay window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CaptureRegion {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
    pub active: bool,
    pub dirty: bool,
    /// Optional window-local physical-pixel sub-rect `(dx, dy, rw, rh)`.
    pub roi: Option<(i32, i32, u32, u32)>,
}

/// Latest encoded binary frame for one overlay window.
/// Header layout (36 bytes, little-endian):
/// - [0..8]   seq: u64
/// - [8..12]  width: u32
/// - [12..16] height: u32
/// - [16..20] avg_luma: f32 (0.0..=1.0)
/// - [20..24] roi_x: f32 (normalized 0.0..=1.0 left inside window)
/// - [24..28] roi_y: f32 (normalized 0.0..=1.0 top inside window)
/// - [28..32] roi_w: f32 (normalized 0.0..=1.0 width inside window)
/// - [32..36] roi_h: f32 (normalized 0.0..=1.0 height inside window)
/// - [36..]   raw BGRA pixel bytes (width * height * 4)
#[derive(Debug, Clone)]
pub struct BackdropFrame {
    pub seq: u64,
    pub payload: Arc<Vec<u8>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DxgiProbeResult {
    pub backend: String,
    pub adapter_name: String,
    pub monitor_width: u32,
    pub monitor_height: u32,
    pub sample_luma: f32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlassDiagnostics {
    pub backend: String,
    pub adapter_name: String,
    pub monitor_width: u32,
    pub monitor_height: u32,
    pub active_regions: usize,
}

#[derive(Default)]
struct StoreInner {
    regions: HashMap<String, CaptureRegion>,
    frames: HashMap<String, BackdropFrame>,
}

/// Thread-safe store shared between the DXGI capture producer thread and Tauri IPC commands.
pub struct BackdropStore {
    inner: Mutex<StoreInner>,
    seq_counter: AtomicU64,
    wake_lock: Mutex<u64>,
    wake_cv: Condvar,
    reload_requested: AtomicBool,
    fullscreen_paused: AtomicBool,
    capture_paused: AtomicBool,
    solid_mode: AtomicBool,
    power_saver: AtomicBool,
    backend_label: RwLock<String>,
    adapter_name: RwLock<String>,
    monitor_dims: RwLock<(u32, u32)>,
}

impl BackdropStore {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(StoreInner::default()),
            seq_counter: AtomicU64::new(0),
            wake_lock: Mutex::new(0),
            wake_cv: Condvar::new(),
            reload_requested: AtomicBool::new(false),
            fullscreen_paused: AtomicBool::new(false),
            capture_paused: AtomicBool::new(false),
            solid_mode: AtomicBool::new(false),
            power_saver: AtomicBool::new(false),
            backend_label: RwLock::new("Initializing".to_string()),
            adapter_name: RwLock::new("Detecting...".to_string()),
            monitor_dims: RwLock::new((1920, 1080)),
        })
    }

    fn notify_wake(&self) {
        let mut guard = self.wake_lock.lock().unwrap_or_else(|e| e.into_inner());
        *guard = guard.wrapping_add(1);
        self.wake_cv.notify_all();
    }

    /// Blocks up to `timeout` while paused or idle with no active regions, waking immediately
    /// when a region becomes active, fullscreen pause ends, or a reload is requested.
    pub fn wait_for_wake(&self, timeout: Duration) {
        let guard = self.wake_lock.lock().unwrap_or_else(|e| e.into_inner());
        let seen = *guard;
        if self.reload_requested.load(Ordering::SeqCst)
            || (!self.solid_mode.load(Ordering::Relaxed)
                && !self.active_regions_snapshot().is_empty())
        {
            return;
        }
        let _ = self
            .wake_cv
            .wait_timeout_while(guard, timeout, |g| *g == seen);
    }

    pub fn set_region(&self, window_id: &str, x: i32, y: i32, w: u32, h: u32, active: bool) {
        let should_wake = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let was_active = guard.regions.get(window_id).is_some_and(|r| r.active);
            let entry = guard
                .regions
                .entry(window_id.to_string())
                .or_insert(CaptureRegion {
                    x,
                    y,
                    w,
                    h,
                    active,
                    dirty: true,
                    roi: None,
                });
            if entry.x != x
                || entry.y != y
                || entry.w != w
                || entry.h != h
                || entry.active != active
            {
                let size_changed = entry.w != w || entry.h != h;
                entry.x = x;
                entry.y = y;
                entry.w = w;
                entry.h = h;
                entry.active = active;
                if size_changed {
                    entry.roi = None;
                }
                entry.dirty = true;
            }
            active && !was_active
        };
        if should_wake {
            self.notify_wake();
        }
    }

    pub fn set_region_roi(&self, window_id: &str, roi: Option<(i32, i32, u32, u32)>) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(region) = guard.regions.get_mut(window_id) {
            if region.roi != roi {
                region.roi = roi;
                region.dirty = true;
            }
        }
    }

    pub fn set_region_active(&self, window_id: &str, active: bool) {
        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(region) = guard.regions.get_mut(window_id) {
                if region.active != active {
                    region.active = active;
                    if active {
                        region.dirty = true;
                    }
                }
            }
        }
        if active {
            self.notify_wake();
        }
    }

    pub fn remove_region(&self, window_id: &str) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.regions.remove(window_id);
        guard.frames.remove(window_id);
    }

    pub fn mark_all_active_dirty(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        for region in guard.regions.values_mut() {
            if region.active {
                region.dirty = true;
            }
        }
    }

    pub fn active_regions_snapshot(&self) -> Vec<(String, CaptureRegion)> {
        if self.fullscreen_paused.load(Ordering::Relaxed)
            || self.capture_paused.load(Ordering::Relaxed)
            || self.solid_mode.load(Ordering::Relaxed)
        {
            return Vec::new();
        }
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .regions
            .iter()
            .filter(|(_, r)| r.active && r.w > 0 && r.h > 0)
            .map(|(k, v)| (k.clone(), *v))
            .collect()
    }

    pub fn clear_dirty(&self, window_id: &str) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(region) = guard.regions.get_mut(window_id) {
            region.dirty = false;
        }
    }

    pub fn clear_frames(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.frames.clear();
    }

    /// Writes the 36-byte LE header directly into `&mut payload[0..FRAME_HEADER_LEN]`
    /// with zero secondary allocation or pixel copy.
    /// Returns `(seq, recycled_prev_buffer)` so the capture thread can reuse the previous
    /// heap allocation whenever no IPC reader still holds an `Arc` clone.
    pub fn publish_frame_in_place(
        &self,
        window_id: &str,
        width: u32,
        height: u32,
        avg_luma: f32,
        roi_norm: [f32; 4],
        mut payload: Vec<u8>,
    ) -> (u64, Option<Vec<u8>>) {
        let expected_len = FRAME_HEADER_LEN + (width as usize * height as usize * 4);
        debug_assert!(payload.len() >= expected_len);
        if payload.len() < FRAME_HEADER_LEN {
            return (0, Some(payload));
        }
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let next_seq = self.seq_counter.fetch_add(1, Ordering::Relaxed) + 1;

        payload[0..8].copy_from_slice(&next_seq.to_le_bytes());
        payload[8..12].copy_from_slice(&width.to_le_bytes());
        payload[12..16].copy_from_slice(&height.to_le_bytes());
        payload[16..20].copy_from_slice(&avg_luma.to_le_bytes());
        payload[20..24].copy_from_slice(&roi_norm[0].to_le_bytes());
        payload[24..28].copy_from_slice(&roi_norm[1].to_le_bytes());
        payload[28..32].copy_from_slice(&roi_norm[2].to_le_bytes());
        payload[32..36].copy_from_slice(&roi_norm[3].to_le_bytes());

        let prev = guard.frames.insert(
            window_id.to_string(),
            BackdropFrame {
                seq: next_seq,
                payload: Arc::new(payload),
            },
        );
        let recycled = prev.and_then(|old| Arc::try_unwrap(old.payload).ok());
        (next_seq, recycled)
    }

    pub fn get_frame_if_newer(&self, window_id: &str, last_seq: u64) -> Option<Arc<Vec<u8>>> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let frame = guard.frames.get(window_id)?;
        if frame.seq > last_seq {
            Some(Arc::clone(&frame.payload))
        } else {
            None
        }
    }

    pub fn request_reload(&self) {
        self.reload_requested.store(true, Ordering::SeqCst);
        self.notify_wake();
    }

    pub fn take_reload_requested(&self) -> bool {
        self.reload_requested.swap(false, Ordering::SeqCst)
    }

    pub fn set_fullscreen_paused(&self, paused: bool) {
        let prev = self.fullscreen_paused.swap(paused, Ordering::SeqCst);
        if prev && !paused && !self.capture_paused.load(Ordering::Relaxed) {
            self.mark_all_active_dirty();
            self.notify_wake();
        }
    }

    pub fn set_capture_mode(&self, paused: bool) {
        let prev = self.capture_paused.swap(paused, Ordering::SeqCst);
        if prev && !paused && !self.fullscreen_paused.load(Ordering::Relaxed) {
            self.mark_all_active_dirty();
            self.notify_wake();
        }
    }

    pub fn is_capture_paused(&self) -> bool {
        self.capture_paused.load(Ordering::Relaxed)
    }

    pub fn set_solid_mode(&self, enabled: bool) {
        let prev = self.solid_mode.swap(enabled, Ordering::SeqCst);
        if enabled {
            self.clear_frames();
            self.set_backend_info("Disabled (Solid Mode)", "None (0% GPU)", 0, 0);
            self.notify_wake();
        } else if prev {
            self.reload_requested.store(true, Ordering::SeqCst);
            self.mark_all_active_dirty();
            self.notify_wake();
        }
    }

    pub fn is_solid_mode(&self) -> bool {
        self.solid_mode.load(Ordering::Relaxed)
    }

    pub fn set_power_saver(&self, enabled: bool) {
        let prev = self.power_saver.swap(enabled, Ordering::SeqCst);
        if prev != enabled {
            self.mark_all_active_dirty();
        }
    }

    pub fn is_power_saver(&self) -> bool {
        self.power_saver.load(Ordering::Relaxed)
    }

    pub fn set_backend_info(&self, backend: &str, adapter: &str, width: u32, height: u32) {
        *self.backend_label.write().unwrap_or_else(|e| e.into_inner()) = backend.to_string();
        *self.adapter_name.write().unwrap_or_else(|e| e.into_inner()) = adapter.to_string();
        *self.monitor_dims.write().unwrap_or_else(|e| e.into_inner()) = (width, height);
    }

    pub fn diagnostics(&self) -> GlassDiagnostics {
        let (monitor_width, monitor_height) = *self.monitor_dims.read().unwrap_or_else(|e| e.into_inner());
        let active_regions = self.active_regions_snapshot().len();
        GlassDiagnostics {
            backend: self
                .backend_label
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .clone(),
            adapter_name: self
                .adapter_name
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .clone(),
            monitor_width,
            monitor_height,
            active_regions,
        }
    }
}

/// Computes the effective screen-space capture sub-rectangle for a region with an optional
/// window-local ROI `(dx, dy, rw, rh)` and its normalized `[roi_x, roi_y, roi_w, roi_h]`
/// coordinates inside the window. Falls back to the full window when `roi` is `None` or
/// does not intersect the window bounds.
pub fn compute_effective_capture_rect(region: CaptureRegion) -> (CaptureRegion, [f32; 4]) {
    let full = CaptureRegion {
        roi: None,
        ..region
    };
    let Some((dx, dy, rw, rh)) = region.roi else {
        return (full, [0.0, 0.0, 1.0, 1.0]);
    };
    if region.w == 0 || region.h == 0 || rw == 0 || rh == 0 {
        return (full, [0.0, 0.0, 1.0, 1.0]);
    }

    let win_w = region.w as i64;
    let win_h = region.h as i64;
    let x0 = (dx as i64).clamp(0, win_w);
    let y0 = (dy as i64).clamp(0, win_h);
    let x1 = (dx as i64).saturating_add(rw as i64).clamp(0, win_w);
    let y1 = (dy as i64).saturating_add(rh as i64).clamp(0, win_h);

    if x1 <= x0 || y1 <= y0 {
        return (full, [0.0, 0.0, 1.0, 1.0]);
    }

    let cw = (x1 - x0) as u32;
    let ch = (y1 - y0) as u32;
    let sub_region = CaptureRegion {
        x: region.x.saturating_add(x0 as i32),
        y: region.y.saturating_add(y0 as i32),
        w: cw,
        h: ch,
        active: region.active,
        dirty: region.dirty,
        roi: None,
    };
    let roi_norm = [
        x0 as f32 / region.w as f32,
        y0 as f32 / region.h as f32,
        cw as f32 / region.w as f32,
        ch as f32 / region.h as f32,
    ];
    (sub_region, roi_norm)
}

/// Clamps a physical-pixel capture region to monitor bounds `(0..mon_w, 0..mon_h)`.
/// Returns `None` if the region has zero overlap with the monitor.
pub fn clamp_region_to_monitor(
    region: CaptureRegion,
    mon_x: i32,
    mon_y: i32,
    mon_w: u32,
    mon_h: u32,
) -> Option<(u32, u32, u32, u32)> {
    if region.w == 0 || region.h == 0 || mon_w == 0 || mon_h == 0 {
        return None;
    }

    let rel_left = region.x - mon_x;
    let rel_top = region.y - mon_y;
    let rel_right = rel_left.saturating_add(region.w as i32);
    let rel_bottom = rel_top.saturating_add(region.h as i32);

    let left = rel_left.clamp(0, mon_w as i32) as u32;
    let top = rel_top.clamp(0, mon_h as i32) as u32;
    let right = rel_right.clamp(0, mon_w as i32) as u32;
    let bottom = rel_bottom.clamp(0, mon_h as i32) as u32;

    if right <= left || bottom <= top {
        return None;
    }

    Some((left, top, right - left, bottom - top))
}

/// Checks whether a monitor-local dirty/move rect `(left, top, right, bottom)` overlaps a
/// monitor-local clamped region `(left, top, width, height)`.
pub fn rect_intersects_region(rect: (i32, i32, i32, i32), region: (u32, u32, u32, u32)) -> bool {
    let (rl, rt, rr, rb) = rect;
    if rr <= rl || rb <= rt || region.2 == 0 || region.3 == 0 {
        return false;
    }
    let gl = region.0 as i32;
    let gt = region.1 as i32;
    let gr = gl.saturating_add(region.2 as i32);
    let gb = gt.saturating_add(region.3 as i32);
    rl < gr && rr > gl && rt < gb && rb > gt
}

pub fn region_intersects_any_rect(
    region: (u32, u32, u32, u32),
    rects: &[(i32, i32, i32, i32)],
) -> bool {
    rects.iter().any(|&r| rect_intersects_region(r, region))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_partially_offscreen_region() {
        let r = CaptureRegion {
            x: -20,
            y: 100,
            w: 200,
            h: 300,
            active: true,
            dirty: true,
            roi: None,
        };
        assert_eq!(clamp_region_to_monitor(r, 0, 0, 1920, 1080), Some((0, 100, 180, 300)));
    }

    #[test]
    fn clamps_right_edge_flush_region() {
        let r = CaptureRegion {
            x: 1764,
            y: 385,
            w: 156,
            h: 310,
            active: true,
            dirty: true,
            roi: None,
        };
        assert_eq!(
            clamp_region_to_monitor(r, 0, 0, 1920, 1080),
            Some((1764, 385, 156, 310))
        );
    }

    #[test]
    fn rejects_completely_offscreen_or_empty() {
        let off = CaptureRegion {
            x: 2000,
            y: 0,
            w: 100,
            h: 100,
            active: true,
            dirty: false,
            roi: None,
        };
        assert_eq!(clamp_region_to_monitor(off, 0, 0, 1920, 1080), None);
    }

    #[test]
    fn effective_capture_rect_full_window_when_roi_none() {
        let r = CaptureRegion {
            x: 500,
            y: 0,
            w: 980,
            h: 648,
            active: true,
            dirty: true,
            roi: None,
        };
        let (eff, norm) = compute_effective_capture_rect(r);
        assert_eq!((eff.x, eff.y, eff.w, eff.h), (500, 0, 980, 648));
        assert_eq!(norm, [0.0, 0.0, 1.0, 1.0]);
    }

    #[test]
    fn effective_capture_rect_clamps_sub_rect_to_window() {
        let r = CaptureRegion {
            x: 100,
            y: 200,
            w: 500,
            h: 400,
            active: true,
            dirty: true,
            roi: Some((-50, 100, 300, 400)),
        };
        let (eff, norm) = compute_effective_capture_rect(r);
        assert_eq!((eff.x, eff.y, eff.w, eff.h), (100, 300, 250, 300));
        assert!((norm[0] - 0.0).abs() < 1e-6);
        assert!((norm[1] - 0.25).abs() < 1e-6);
        assert!((norm[2] - 0.5).abs() < 1e-6);
        assert!((norm[3] - 0.75).abs() < 1e-6);
    }

    #[test]
    fn effective_capture_rect_falls_back_when_roi_out_of_bounds() {
        let r = CaptureRegion {
            x: 100,
            y: 200,
            w: 500,
            h: 400,
            active: true,
            dirty: true,
            roi: Some((600, 500, 100, 100)),
        };
        let (eff, norm) = compute_effective_capture_rect(r);
        assert_eq!((eff.x, eff.y, eff.w, eff.h), (100, 200, 500, 400));
        assert_eq!(norm, [0.0, 0.0, 1.0, 1.0]);
    }

    #[test]
    fn publish_frame_in_place_writes_36_byte_header_and_evicts_on_deactivate() {
        let store = BackdropStore::new();
        store.set_region("dock", 0, 0, 100, 100, true);
        let mut payload = vec![0u8; FRAME_HEADER_LEN + 4];
        payload[FRAME_HEADER_LEN..].copy_from_slice(&[10, 20, 30, 255]);
        let roi_norm = [0.25, 0.5, 0.5, 0.25];
        let (seq, recycled) = store.publish_frame_in_place("dock", 1, 1, 0.42, roi_norm, payload);
        assert_eq!(seq, 1);
        assert!(recycled.is_none());

        let frame = store
            .get_frame_if_newer("dock", 0)
            .expect("frame must exist");
        assert_eq!(frame.len(), FRAME_HEADER_LEN + 4);
        assert_eq!(u64::from_le_bytes(frame[0..8].try_into().unwrap()), 1);
        assert_eq!(u32::from_le_bytes(frame[8..12].try_into().unwrap()), 1);
        assert_eq!(u32::from_le_bytes(frame[12..16].try_into().unwrap()), 1);
        assert!((f32::from_le_bytes(frame[16..20].try_into().unwrap()) - 0.42).abs() < 1e-6);
        assert!((f32::from_le_bytes(frame[20..24].try_into().unwrap()) - 0.25).abs() < 1e-6);
        assert!((f32::from_le_bytes(frame[24..28].try_into().unwrap()) - 0.5).abs() < 1e-6);
        assert!((f32::from_le_bytes(frame[28..32].try_into().unwrap()) - 0.5).abs() < 1e-6);
        assert!((f32::from_le_bytes(frame[32..36].try_into().unwrap()) - 0.25).abs() < 1e-6);
        assert_eq!(&frame[36..40], &[10, 20, 30, 255]);

        store.set_region_active("dock", false);
        assert!(store.get_frame_if_newer("dock", 0).is_some());

        store.remove_region("dock");
        assert!(store.get_frame_if_newer("dock", 0).is_none());
    }

    #[test]
    fn frame_seq_strictly_increases_across_deactivate_reactivate() {
        let store = BackdropStore::new();
        store.set_region("dock", 0, 0, 100, 100, true);
        let p1 = vec![0u8; FRAME_HEADER_LEN + 4];
        store.publish_frame_in_place("dock", 1, 1, 0.2, [0.0, 0.0, 1.0, 1.0], p1);
        let f1 = store.get_frame_if_newer("dock", 0).expect("first frame");
        let seq1 = u64::from_le_bytes(f1[0..8].try_into().unwrap());

        store.set_region_active("dock", false);
        assert!(store.get_frame_if_newer("dock", 0).is_some());

        store.set_region_active("dock", true);
        let p2 = vec![0u8; FRAME_HEADER_LEN + 4];
        let (seq2_pub, recycled2) = store.publish_frame_in_place("dock", 1, 1, 0.3, [0.0, 0.0, 1.0, 1.0], p2);
        assert!(recycled2.is_none(), "f1 is still held so buffer must not recycle");
        let f2 = store.get_frame_if_newer("dock", seq1).expect("second frame must be newer");
        let seq2 = u64::from_le_bytes(f2[0..8].try_into().unwrap());
        assert_eq!(seq2, seq2_pub);
        assert!(seq2 > seq1, "expected seq2 ({seq2}) > seq1 ({seq1})");

        drop(f1);
        drop(f2);
        let p3 = vec![0u8; FRAME_HEADER_LEN + 4];
        let (_seq3, recycled3) = store.publish_frame_in_place("dock", 1, 1, 0.4, [0.0, 0.0, 1.0, 1.0], p3);
        assert!(recycled3.is_some(), "unreferenced previous buffer should be recycled");
    }

    #[test]
    fn rect_intersection_checks_overlap_and_adjacent_edges() {
        let region = (100, 200, 300, 100); // [100..400, 200..300]
        assert!(rect_intersects_region((50, 180, 120, 220), region));
        assert!(rect_intersects_region((150, 210, 200, 250), region));
        assert!(!rect_intersects_region((0, 0, 100, 300), region)); // touching edge only
        assert!(!rect_intersects_region((400, 200, 600, 300), region));
        assert!(!region_intersects_any_rect(region, &[]));
        assert!(region_intersects_any_rect(
            region,
            &[(0, 0, 50, 50), (399, 299, 410, 310)]
        ));
    }

    #[test]
    fn capture_paused_flag_toggles_cleanly() {
        let store = BackdropStore::new();
        assert!(!store.is_capture_paused());
        store.set_capture_mode(true);
        assert!(store.is_capture_paused());
        store.set_capture_mode(false);
        assert!(!store.is_capture_paused());
    }

    #[test]
    fn solid_mode_clears_frames_and_requests_reload_on_exit() {
        let store = BackdropStore::new();
        store.set_region("notch", 0, 0, 100, 100, true);
        let p = vec![0u8; FRAME_HEADER_LEN + 4];
        store.publish_frame_in_place("notch", 1, 1, 0.3, [0.0, 0.0, 1.0, 1.0], p);
        assert!(store.get_frame_if_newer("notch", 0).is_some());

        store.set_solid_mode(true);
        assert!(store.is_solid_mode());
        assert!(store.get_frame_if_newer("notch", 0).is_none());
        assert!(store.active_regions_snapshot().is_empty());
        assert_eq!(store.diagnostics().backend, "Disabled (Solid Mode)");

        store.set_solid_mode(false);
        assert!(!store.is_solid_mode());
        assert!(store.take_reload_requested());
        assert_eq!(store.active_regions_snapshot().len(), 1);
    }
}
