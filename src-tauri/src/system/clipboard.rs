use serde::Serialize;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const CF_DIB: u32 = 8;
const CF_UNICODETEXT: u32 = 13;
const CF_HDROP: u32 = 15;

const MAX_ENTRIES: usize = 30;
const MAX_IMAGE_ENTRIES: usize = 4;
const MAX_DIB_BYTES: usize = 16 * 1024 * 1024;
const MAX_TOTAL_PINNED_DIB_BYTES: usize = 16 * 1024 * 1024;
const MAX_TEXT_CHARS: usize = 64 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardEntryDto {
    pub id: u64,
    pub kind: String,
    pub preview: String,
    pub full_text: Option<String>,
    pub image_data_url: Option<String>,
    pub file_paths: Vec<String>,
    pub pinned: bool,
    pub timestamp_ms: u64,
}

#[derive(Clone)]
struct ClipboardItem {
    dto: ClipboardEntryDto,
    raw_dib: Option<Vec<u8>>,
    fingerprint: u64,
}

pub fn classify_text_kind(text: &str) -> &'static str {
    let t = text.trim();
    if (t.starts_with("http://") || t.starts_with("https://"))
        && !t.chars().any(|c| c.is_whitespace())
    {
        "link"
    } else {
        "text"
    }
}

fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

fn dib_pixel_offset(dib: &[u8]) -> Option<(usize, i32, i32, u16, u32)> {
    if dib.len() < 40 {
        return None;
    }
    let bi_size = u32::from_le_bytes(dib[0..4].try_into().ok()?) as usize;
    if bi_size < 40 || dib.len() < bi_size {
        return None;
    }
    let width = i32::from_le_bytes(dib[4..8].try_into().ok()?);
    let height = i32::from_le_bytes(dib[8..12].try_into().ok()?);
    let bpp = u16::from_le_bytes(dib[14..16].try_into().ok()?);
    let compression = u32::from_le_bytes(dib[16..20].try_into().ok()?);
    let clr_used = u32::from_le_bytes(dib[32..36].try_into().ok()?);

    let palette_entries = if clr_used > 0 {
        clr_used as usize
    } else if bpp <= 8 {
        1usize << bpp
    } else {
        0
    };
    // BI_BITFIELDS (3) with standard 40-byte BITMAPINFOHEADER stores 3 DWORD masks after header
    let bitfields_bytes = if bi_size == 40 && compression == 3 {
        12
    } else {
        0
    };
    let palette_bytes = palette_entries.checked_mul(4)?;
    let offset = 14usize
        .checked_add(bi_size)?
        .checked_add(palette_bytes)?
        .checked_add(bitfields_bytes)?;
    Some((offset, width, height, bpp, compression))
}

pub fn build_bmp_from_dib(dib: &[u8]) -> Option<Vec<u8>> {
    let (pixel_offset, _, _, _, _) = dib_pixel_offset(dib)?;
    let total_size = 14usize.checked_add(dib.len())? as u32;
    let mut out = Vec::with_capacity(total_size as usize);
    out.extend_from_slice(b"BM");
    out.extend_from_slice(&total_size.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&(pixel_offset as u32).to_le_bytes());
    out.extend_from_slice(dib);
    Some(out)
}

pub fn downsample_dib_to_bmp_preview(dib: &[u8], max_width: u32) -> Option<Vec<u8>> {
    let (bmp_pixel_off, w_raw, h_raw, bpp, compression) = dib_pixel_offset(dib)?;
    let dib_pixel_off = bmp_pixel_off.checked_sub(14)?;
    let w = w_raw.max(0) as u32;
    let top_down = h_raw < 0;
    let h = h_raw.unsigned_abs();

    if w == 0 || h == 0 {
        return None;
    }

    // Only attempt fast pixel downsample for uncompressed 24/32-bit DIBs
    if (compression == 0 || compression == 3) && (bpp == 24 || bpp == 32) && (w > max_width || dib.len() > 256 * 1024) {
        let bytes_per_px = (bpp / 8) as usize;
        let src_stride = (w as usize)
            .checked_mul(bpp as usize)?
            .checked_add(31)?
            / 32;
        let src_stride = src_stride.checked_mul(4)?;
        let src_pixel_bytes = src_stride.checked_mul(h as usize)?;
        let required_end = dib_pixel_off.checked_add(src_pixel_bytes)?;
        if dib.len() >= required_end {
            let scale_w = max_width.min(w).max(1);
            let scale_h = ((h as f64 * (scale_w as f64 / w as f64)).round() as u32).max(1);
            let dst_stride = ((scale_w as usize).checked_mul(24)?.checked_add(31)? / 32)
                .checked_mul(4)?;
            let pixel_bytes = dst_stride.checked_mul(scale_h as usize)?;
            let file_size = u32::try_from(54usize.checked_add(pixel_bytes)?).ok()?;

            let mut out = vec![0u8; file_size as usize];
            out[0..2].copy_from_slice(b"BM");
            out[2..6].copy_from_slice(&file_size.to_le_bytes());
            out[10..14].copy_from_slice(&54u32.to_le_bytes());

            // BITMAPINFOHEADER (40 bytes, 24-bit bottom-up BMP)
            out[14..18].copy_from_slice(&40u32.to_le_bytes());
            out[18..22].copy_from_slice(&(scale_w as i32).to_le_bytes());
            out[22..26].copy_from_slice(&(scale_h as i32).to_le_bytes());
            out[26..28].copy_from_slice(&1u16.to_le_bytes());
            out[28..30].copy_from_slice(&24u16.to_le_bytes());
            out[34..38].copy_from_slice(&(pixel_bytes as u32).to_le_bytes());

            for dy in 0..scale_h as usize {
                let sy_logical = ((dy as f64 / scale_h as f64) * h as f64) as usize;
                let sy_buf = if top_down {
                    (h as usize - 1).saturating_sub(sy_logical)
                } else {
                    sy_logical
                }
                .min(h as usize - 1);

                let src_row = &dib[dib_pixel_off + sy_buf * src_stride..];
                let dst_row = &mut out[54 + dy * dst_stride..];
                for dx in 0..scale_w as usize {
                    let sx = (((dx as f64 / scale_w as f64) * w as f64) as usize).min(w as usize - 1);
                    let sp = sx * bytes_per_px;
                    let dp = dx * 3;
                    dst_row[dp] = src_row[sp];
                    dst_row[dp + 1] = src_row[sp + 1];
                    dst_row[dp + 2] = src_row[sp + 2];
                }
            }
            return Some(out);
        }
    }

    build_bmp_from_dib(dib)
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn make_text_preview(text: &str) -> String {
    let collapsed: String = text
        .trim()
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let mut out = String::new();
    for (i, ch) in collapsed.chars().enumerate() {
        if i >= 110 {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    if out.is_empty() {
        "(texto vacío)".to_string()
    } else {
        out
    }
}

fn make_files_preview(paths: &[String]) -> String {
    let names: Vec<String> = paths
        .iter()
        .take(3)
        .map(|p| {
            std::path::Path::new(p)
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| p.clone())
        })
        .collect();
    if paths.len() > 3 {
        format!("{} (+{} más)", names.join(", "), paths.len() - 3)
    } else {
        names.join(", ")
    }
}

struct ClipboardGuard;

impl ClipboardGuard {
    fn open() -> Option<Self> {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::System::DataExchange::OpenClipboard;
        for _ in 0..3 {
            if unsafe { OpenClipboard(HWND::default()).is_ok() } {
                return Some(Self);
            }
            thread::sleep(Duration::from_millis(12));
        }
        None
    }
}

impl Drop for ClipboardGuard {
    fn drop(&mut self) {
        use windows::Win32::System::DataExchange::CloseClipboard;
        unsafe {
            let _ = CloseClipboard();
        }
    }
}

fn read_clipboard_item(next_id: u64) -> Option<ClipboardItem> {
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::System::DataExchange::{GetClipboardData, IsClipboardFormatAvailable};
    use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};
    use windows::Win32::UI::Shell::{DragQueryFileW, HDROP};

    let _guard = ClipboardGuard::open()?;
    unsafe {
        if IsClipboardFormatAvailable(CF_HDROP).is_ok() {
            if let Ok(handle) = GetClipboardData(CF_HDROP) {
                let hdrop = HDROP(handle.0);
                let count = DragQueryFileW(hdrop, u32::MAX, None);
                let mut paths = Vec::new();
                for idx in 0..count {
                    let len = DragQueryFileW(hdrop, idx, None);
                    if len > 0 {
                        let mut buf = vec![0u16; len as usize + 1];
                        let copied = DragQueryFileW(hdrop, idx, Some(&mut buf));
                        if copied > 0 {
                            paths.push(String::from_utf16_lossy(&buf[..copied as usize]));
                        }
                    }
                }
                if !paths.is_empty() {
                    let joined = paths.join("|");
                    let fp = fnv1a64(joined.as_bytes());
                    return Some(ClipboardItem {
                        dto: ClipboardEntryDto {
                            id: next_id,
                            kind: "files".to_string(),
                            preview: make_files_preview(&paths),
                            full_text: None,
                            image_data_url: None,
                            file_paths: paths,
                            pinned: false,
                            timestamp_ms: now_unix_ms(),
                        },
                        raw_dib: None,
                        fingerprint: fp,
                    });
                }
            }
        }

        if IsClipboardFormatAvailable(CF_UNICODETEXT).is_ok() {
            if let Ok(handle) = GetClipboardData(CF_UNICODETEXT) {
                let hglobal = HGLOBAL(handle.0);
                let ptr = GlobalLock(hglobal) as *const u16;
                if !ptr.is_null() {
                    let byte_len = GlobalSize(hglobal);
                    let max_u16 = (byte_len / 2).min(MAX_TEXT_CHARS);
                    let slice = std::slice::from_raw_parts(ptr, max_u16);
                    let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
                    let text = String::from_utf16_lossy(&slice[..end]);
                    let _ = GlobalUnlock(hglobal);

                    if !text.trim().is_empty() {
                        let kind = classify_text_kind(&text).to_string();
                        let fp = fnv1a64(text.as_bytes());
                        return Some(ClipboardItem {
                            dto: ClipboardEntryDto {
                                id: next_id,
                                kind,
                                preview: make_text_preview(&text),
                                full_text: Some(text),
                                image_data_url: None,
                                file_paths: Vec::new(),
                                pinned: false,
                                timestamp_ms: now_unix_ms(),
                            },
                            raw_dib: None,
                            fingerprint: fp,
                        });
                    }
                }
            }
        }

        if IsClipboardFormatAvailable(CF_DIB).is_ok() {
            if let Ok(handle) = GetClipboardData(CF_DIB) {
                let hglobal = HGLOBAL(handle.0);
                let size = GlobalSize(hglobal);
                if size >= 40 && size <= MAX_DIB_BYTES {
                    let ptr = GlobalLock(hglobal) as *const u8;
                    if !ptr.is_null() {
                        let dib = std::slice::from_raw_parts(ptr, size).to_vec();
                        let _ = GlobalUnlock(hglobal);

                        let fp = fnv1a64(&dib[..dib.len().min(32768)]);
                        let preview_bmp = downsample_dib_to_bmp_preview(&dib, 220)?;
                        let data_url = format!(
                            "data:image/bmp;base64,{}",
                            crate::system::media_smtc::encode_base64(&preview_bmp)
                        );
                        let dims_label = dib_pixel_offset(&dib)
                            .map(|(_, w, h, _, _)| format!("Imagen ({w}×{})", h.unsigned_abs()))
                            .unwrap_or_else(|| "Imagen copiada".to_string());

                        return Some(ClipboardItem {
                            dto: ClipboardEntryDto {
                                id: next_id,
                                kind: "image".to_string(),
                                preview: dims_label,
                                full_text: None,
                                image_data_url: Some(data_url),
                                file_paths: Vec::new(),
                                pinned: false,
                                timestamp_ms: now_unix_ms(),
                            },
                            raw_dib: Some(dib),
                            fingerprint: fp,
                        });
                    }
                }
            }
        }
    }

    None
}

unsafe fn write_global_bytes(format: u32, bytes: &[u8]) -> Result<(), String> {
    use windows::Win32::Foundation::{GlobalFree, HANDLE};
    use windows::Win32::System::DataExchange::{EmptyClipboard, SetClipboardData};
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

    let hmem = GlobalAlloc(GMEM_MOVEABLE, bytes.len())
        .map_err(|e| format!("GlobalAlloc failed: {e:?}"))?;
    let ptr = GlobalLock(hmem) as *mut u8;
    if ptr.is_null() {
        let _ = GlobalFree(hmem);
        return Err("GlobalLock returned null".to_string());
    }
    std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
    let _ = GlobalUnlock(hmem);

    EmptyClipboard().map_err(|e| format!("EmptyClipboard failed: {e:?}"))?;
    if SetClipboardData(format, HANDLE(hmem.0)).is_err() {
        let _ = GlobalFree(hmem);
        return Err("SetClipboardData failed".to_string());
    }
    Ok(())
}

pub fn write_files_to_clipboard_raw(paths: &[String]) -> Result<u32, String> {
    use windows::Win32::System::DataExchange::GetClipboardSequenceNumber;

    let drop_buf = crate::system::file_shelf::build_dropfiles_buffer(paths);
    if drop_buf.is_empty() {
        return Err("No valid files to copy".to_string());
    }
    let _guard = ClipboardGuard::open().ok_or_else(|| "Clipboard is busy".to_string())?;
    unsafe {
        write_global_bytes(CF_HDROP, &drop_buf)?;
        Ok(GetClipboardSequenceNumber())
    }
}

struct SharedClipboard {
    items: Vec<ClipboardItem>,
    next_id: u64,
    ignore_seq: Option<u32>,
    suppress_internal: bool,
}

fn trim_clipboard_items(items: &mut Vec<ClipboardItem>) {
    // Keep pinned items and preserve recency while trimming oldest unpinned entries.
    while items.len() > MAX_ENTRIES {
        if let Some(idx) = items.iter().rposition(|x| !x.dto.pinned) {
            items.remove(idx);
        } else {
            break;
        }
    }

    // Keep at most MAX_IMAGE_ENTRIES unpinned image entries, evicting the oldest ones.
    let mut unpinned_img_count = 0usize;
    items.retain(|x| {
        if x.dto.kind == "image" && !x.dto.pinned {
            unpinned_img_count += 1;
            unpinned_img_count <= MAX_IMAGE_ENTRIES
        } else {
            true
        }
    });
}

fn total_pinned_dib_bytes(items: &[ClipboardItem]) -> usize {
    items
        .iter()
        .filter(|i| i.dto.pinned)
        .filter_map(|i| i.raw_dib.as_ref().map(|d| d.len()))
        .fold(0usize, |acc, n| acc.saturating_add(n))
}

pub struct ClipboardController {
    shared: Arc<Mutex<SharedClipboard>>,
    on_change: Option<Arc<dyn Fn(Vec<ClipboardEntryDto>) + Send + Sync>>,
}

impl ClipboardController {
    pub fn new(on_change: Option<Box<dyn Fn(Vec<ClipboardEntryDto>) + Send + Sync>>) -> Arc<Self> {
        let shared = Arc::new(Mutex::new(SharedClipboard {
            items: Vec::new(),
            next_id: 1,
            ignore_seq: None,
            suppress_internal: false,
        }));
        let cb_arc: Option<Arc<dyn Fn(Vec<ClipboardEntryDto>) + Send + Sync>> =
            on_change.map(|f| Arc::from(f));

        let shared_worker = Arc::clone(&shared);
        let cb_worker = cb_arc.clone();

        thread::Builder::new()
            .name("clipboard-watcher".to_string())
            .spawn(move || {
                use windows::Win32::System::DataExchange::GetClipboardSequenceNumber;

                let mut last_seq = unsafe { GetClipboardSequenceNumber() };

                // Seed initial clipboard item if non-empty
                if let Some(initial) = read_clipboard_item(1) {
                    let mut g = shared_worker.lock().unwrap_or_else(|e| e.into_inner());
                    g.items.push(initial);
                    g.next_id = 2;
                    let dtos: Vec<ClipboardEntryDto> =
                        g.items.iter().map(|i| i.dto.clone()).collect();
                    drop(g);
                    if let Some(cb) = cb_worker.as_ref() {
                        cb(dtos);
                    }
                }

                loop {
                    thread::sleep(Duration::from_millis(350));
                    let seq = unsafe { GetClipboardSequenceNumber() };
                    if seq == 0 || seq == last_seq {
                        continue;
                    }

                    {
                        let mut g = shared_worker.lock().unwrap_or_else(|e| e.into_inner());
                        if g.suppress_internal {
                            continue;
                        }
                        last_seq = seq;
                        if g.ignore_seq == Some(seq) {
                            g.ignore_seq = None;
                            continue;
                        }
                    }

                    let id_candidate = {
                        shared_worker
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .next_id
                    };
                    if let Some(mut item) = read_clipboard_item(id_candidate) {
                        let mut g = shared_worker.lock().unwrap_or_else(|e| e.into_inner());
                        // Re-check in case an internal write raced while reading.
                        let post_seq = unsafe { GetClipboardSequenceNumber() };
                        if g.suppress_internal || g.ignore_seq == Some(post_seq) {
                            if g.ignore_seq == Some(post_seq) {
                                g.ignore_seq = None;
                            }
                            continue;
                        }
                        // Deduplicate by (kind, fingerprint), preserving pinned status
                        if let Some(pos) = g
                            .items
                            .iter()
                            .position(|x| x.dto.kind == item.dto.kind && x.fingerprint == item.fingerprint)
                        {
                            let existing = g.items.remove(pos);
                            item.dto.id = existing.dto.id;
                            item.dto.pinned = existing.dto.pinned;
                        } else {
                            g.next_id += 1;
                        }

                        g.items.insert(0, item);
                        trim_clipboard_items(&mut g.items);

                        let dtos: Vec<ClipboardEntryDto> =
                            g.items.iter().map(|i| i.dto.clone()).collect();
                        drop(g);
                        if let Some(cb) = cb_worker.as_ref() {
                            cb(dtos);
                        }
                    }
                }
            })
            .expect("Failed to spawn clipboard-watcher thread");

        Arc::new(Self {
            shared,
            on_change: cb_arc,
        })
    }

    fn snapshot_dtos(&self) -> Vec<ClipboardEntryDto> {
        self.shared
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .items
            .iter()
            .map(|i| i.dto.clone())
            .collect()
    }

    fn notify(&self, dtos: Vec<ClipboardEntryDto>) {
        if let Some(cb) = self.on_change.as_ref() {
            cb(dtos);
        }
    }

    pub fn get_history(&self) -> Vec<ClipboardEntryDto> {
        self.snapshot_dtos()
    }

    pub fn begin_internal_write(&self) {
        self.shared
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .suppress_internal = true;
    }

    pub fn end_internal_write(&self, seq: Option<u32>) {
        let mut g = self.shared.lock().unwrap_or_else(|e| e.into_inner());
        g.suppress_internal = false;
        if let Some(s) = seq {
            g.ignore_seq = Some(s);
        }
    }

    pub fn restore(&self, id: u64) -> Result<Vec<ClipboardEntryDto>, String> {
        use windows::Win32::System::DataExchange::GetClipboardSequenceNumber;

        let item = {
            let g = self.shared.lock().unwrap_or_else(|e| e.into_inner());
            g.items
                .iter()
                .find(|x| x.dto.id == id)
                .cloned()
                .ok_or_else(|| "Entrada no encontrada".to_string())?
        };

        self.begin_internal_write();
        let write_res = (|| -> Result<u32, String> {
            let _guard = ClipboardGuard::open().ok_or_else(|| "Portapapeles ocupado".to_string())?;
            unsafe {
                match item.dto.kind.as_str() {
                    "text" | "link" => {
                        let text = item.dto.full_text.as_deref().unwrap_or("");
                        let mut utf16: Vec<u16> = text.encode_utf16().collect();
                        utf16.push(0);
                        let bytes = std::slice::from_raw_parts(
                            utf16.as_ptr() as *const u8,
                            utf16.len() * 2,
                        );
                        write_global_bytes(CF_UNICODETEXT, bytes)?;
                    }
                    "image" => {
                        let dib = item
                            .raw_dib
                            .as_ref()
                            .ok_or_else(|| "Imagen sin datos DIB".to_string())?;
                        write_global_bytes(CF_DIB, dib)?;
                    }
                    "files" => {
                        let drop_buf =
                            crate::system::file_shelf::build_dropfiles_buffer(&item.dto.file_paths);
                        write_global_bytes(CF_HDROP, &drop_buf)?;
                    }
                    _ => return Err("Tipo no soportado".to_string()),
                }
                Ok(GetClipboardSequenceNumber())
            }
        })();

        match write_res {
            Ok(new_seq) => {
                self.end_internal_write(Some(new_seq));
                Ok(self.snapshot_dtos())
            }
            Err(err) => {
                self.end_internal_write(None);
                Err(err)
            }
        }
    }

    pub fn ignore_next_sequence(&self, seq: u32) {
        self.shared
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .ignore_seq = Some(seq);
    }

    pub fn toggle_pin(&self, id: u64) -> Vec<ClipboardEntryDto> {
        let mut g = self.shared.lock().unwrap_or_else(|e| e.into_inner());
        let current_pinned_bytes = total_pinned_dib_bytes(&g.items);
        if let Some(item) = g.items.iter_mut().find(|x| x.dto.id == id) {
            if item.dto.pinned {
                item.dto.pinned = false;
            } else {
                let extra = item.raw_dib.as_ref().map(|d| d.len()).unwrap_or(0);
                if extra == 0
                    || current_pinned_bytes.saturating_add(extra) <= MAX_TOTAL_PINNED_DIB_BYTES
                {
                    item.dto.pinned = true;
                }
            }
        }
        let dtos: Vec<ClipboardEntryDto> = g.items.iter().map(|i| i.dto.clone()).collect();
        drop(g);
        self.notify(dtos.clone());
        dtos
    }

    pub fn remove(&self, id: u64) -> Vec<ClipboardEntryDto> {
        let mut g = self.shared.lock().unwrap_or_else(|e| e.into_inner());
        g.items.retain(|x| x.dto.id != id);
        let dtos: Vec<ClipboardEntryDto> = g.items.iter().map(|i| i.dto.clone()).collect();
        drop(g);
        self.notify(dtos.clone());
        dtos
    }

    pub fn clear_unpinned(&self) -> Vec<ClipboardEntryDto> {
        let mut g = self.shared.lock().unwrap_or_else(|e| e.into_inner());
        g.items.retain(|x| x.dto.pinned);
        let dtos: Vec<ClipboardEntryDto> = g.items.iter().map(|i| i.dto.clone()).collect();
        drop(g);
        self.notify(dtos.clone());
        dtos
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_text_detects_urls_vs_plain_text() {
        assert_eq!(classify_text_kind("https://notchpixel.com/es/"), "link");
        assert_eq!(classify_text_kind("  http://localhost:1420  "), "link");
        assert_eq!(classify_text_kind("https://a.com texto extra"), "text");
        assert_eq!(classify_text_kind("hola mundo"), "text");
    }

    #[test]
    fn build_bmp_prepends_valid_header_to_dib() {
        // Minimal 40-byte 24-bit 1x1 DIB + 4 bytes pixel row
        let mut dib = vec![0u8; 44];
        dib[0..4].copy_from_slice(&40u32.to_le_bytes());
        dib[4..8].copy_from_slice(&1i32.to_le_bytes());
        dib[8..12].copy_from_slice(&1i32.to_le_bytes());
        dib[12..14].copy_from_slice(&1u16.to_le_bytes());
        dib[14..16].copy_from_slice(&24u16.to_le_bytes());

        let bmp = build_bmp_from_dib(&dib).expect("valid bmp");
        assert_eq!(&bmp[0..2], b"BM");
        assert_eq!(u32::from_le_bytes(bmp[2..6].try_into().unwrap()), 58);
        assert_eq!(u32::from_le_bytes(bmp[10..14].try_into().unwrap()), 54);
    }

    #[test]
    fn trim_keeps_at_most_4_unpinned_images_and_30_text_entries() {
        let make_item = |id: u64, kind: &str, pinned: bool| ClipboardItem {
            dto: ClipboardEntryDto {
                id,
                kind: kind.to_string(),
                preview: format!("item {id}"),
                full_text: None,
                image_data_url: None,
                file_paths: Vec::new(),
                pinned,
                timestamp_ms: id,
            },
            raw_dib: None,
            fingerprint: id,
        };

        let mut items = Vec::new();
        // Push 6 unpinned images (newest first: ids 1..=6) and 2 pinned images (ids 7, 8)
        for id in 1..=6 {
            items.push(make_item(id, "image", false));
        }
        items.push(make_item(7, "image", true));
        items.push(make_item(8, "image", true));
        trim_clipboard_items(&mut items);

        let unpinned_img_ids: Vec<u64> = items
            .iter()
            .filter(|i| i.dto.kind == "image" && !i.dto.pinned)
            .map(|i| i.dto.id)
            .collect();
        let pinned_img_ids: Vec<u64> = items
            .iter()
            .filter(|i| i.dto.kind == "image" && i.dto.pinned)
            .map(|i| i.dto.id)
            .collect();
        assert_eq!(unpinned_img_ids, vec![1, 2, 3, 4]);
        assert_eq!(pinned_img_ids, vec![7, 8]);

        let mut text_items: Vec<ClipboardItem> = (1..=35).map(|id| make_item(id, "text", false)).collect();
        trim_clipboard_items(&mut text_items);
        assert_eq!(text_items.len(), 30);
        assert_eq!(text_items.last().unwrap().dto.id, 30);
    }
}
