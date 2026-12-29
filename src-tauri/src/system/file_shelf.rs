use image::codecs::png::PngEncoder;
use image::{ExtendedColorType, ImageEncoder, ImageFormat};
use serde::Serialize;
use std::collections::HashSet;
use std::mem::size_of;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::mpsc;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::AppHandle;
use windows::core::{implement, Interface, HSTRING, HRESULT};
use windows::Win32::Foundation::{
    BOOL, COLORREF, DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, DRAGDROP_S_USEDEFAULTCURSORS, HANDLE,
    HWND, POINT, SIZE, S_OK,
};
use windows::Win32::Graphics::Gdi::{
    CreateDIBSection, DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO,
    BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HDC,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, IDataObject, CLSCTX_INPROC_SERVER,
    COINIT_APARTMENTTHREADED,
};
use windows::Win32::System::Ole::{
    DoDragDrop, IDropSource, IDropSource_Impl, OleInitialize, OleUninitialize, DROPEFFECT,
    DROPEFFECT_COPY, DROPEFFECT_LINK,
};
use windows::Win32::System::SystemServices::{MK_LBUTTON, MODIFIERKEYS_FLAGS};
use windows::Win32::UI::Shell::Common::ITEMIDLIST;
use windows::Win32::UI::Shell::{
    BHID_DataObject, CLSID_DragDropHelper, DROPFILES, DSH_ALLOWDROPDESCRIPTIONTEXT,
    IDragSourceHelper, IDragSourceHelper2, ILCreateFromPathW, ILFree, IShellItemImageFactory,
    SHCreateItemFromParsingName, SHCreateShellItemArrayFromIDLists, SHDoDragDrop,
    SHOpenFolderAndSelectItems, SHDRAGIMAGE, SIIGBF_BIGGERSIZEOK, SIIGBF_THUMBNAILONLY,
};

const DRAG_CARD_CANVAS: usize = 104;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShelfFileInfo {
    pub path: String,
    pub name: String,
    pub ext: String,
    pub size_bytes: u64,
    pub size_label: String,
    pub is_dir: bool,
    pub exists: bool,
    pub thumbnail_data_url: Option<String>,
    pub is_visual_thumb: bool,
}

pub fn normalize_windows_path(path: &str) -> String {
    let trimmed = path.trim();
    let stripped = trimmed
        .strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{rest}"))
        .or_else(|| trimmed.strip_prefix(r"\\?\").map(|s| s.to_string()))
        .unwrap_or_else(|| trimmed.to_string());
    stripped.replace('/', "\\")
}

pub fn bgra_to_rgba_fix_opaque(bgra: &[u8]) -> Vec<u8> {
    let mut rgba = Vec::with_capacity(bgra.len());
    let mut any_non_zero_alpha = false;

    for px in bgra.as_chunks::<4>().0 {
        let a = px[3];
        if a != 0 {
            any_non_zero_alpha = true;
        }
        rgba.push(px[2]); // R
        rgba.push(px[1]); // G
        rgba.push(px[0]); // B
        rgba.push(a); // A
    }

    if !any_non_zero_alpha {
        for px in rgba.as_chunks_mut::<4>().0 {
            px[3] = 255;
        }
    }

    rgba
}

pub fn format_file_size(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else if bytes < 1024 * 1024 * 1024 {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    } else {
        format!("{:.2} GB", bytes as f64 / (1024.0 * 1024.0 * 1024.0))
    }
}

pub fn build_dropfiles_buffer(paths: &[String]) -> Vec<u8> {
    if paths.is_empty() {
        return Vec::new();
    }
    let header_size = size_of::<DROPFILES>();
    let mut wide_bytes: Vec<u8> = Vec::new();
    for p in paths {
        for unit in p.encode_utf16() {
            wide_bytes.extend_from_slice(&unit.to_le_bytes());
        }
        wide_bytes.extend_from_slice(&0u16.to_le_bytes());
    }
    // Double-null terminator for CF_HDROP
    wide_bytes.extend_from_slice(&0u16.to_le_bytes());

    let df = DROPFILES {
        pFiles: header_size as u32,
        pt: POINT { x: 0, y: 0 },
        fNC: BOOL(0),
        fWide: BOOL(1),
    };

    let mut out = Vec::with_capacity(header_size + wide_bytes.len());
    let df_bytes =
        unsafe { std::slice::from_raw_parts(&df as *const DROPFILES as *const u8, header_size) };
    out.extend_from_slice(df_bytes);
    out.extend_from_slice(&wide_bytes);
    out
}

struct ComStaGuard(bool);

impl ComStaGuard {
    fn enter() -> Self {
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        Self(hr.is_ok())
    }
}

impl Drop for ComStaGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe {
                CoUninitialize();
            }
        }
    }
}

pub(crate) unsafe fn hbitmap_to_rgba(hbm: HBITMAP) -> Option<(u32, u32, Vec<u8>)> {
    let mut bm = BITMAP::default();
    let res = GetObjectW(
        hbm,
        size_of::<BITMAP>() as i32,
        Some(&mut bm as *mut BITMAP as *mut _),
    );
    if res == 0 || bm.bmWidth <= 0 || bm.bmHeight <= 0 {
        let _ = DeleteObject(hbm);
        return None;
    }

    let w = bm.bmWidth as u32;
    let h = bm.bmHeight as u32;

    let mut bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w as i32,
            biHeight: -(h as i32), // top-down
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };

    let mut bgra = vec![0u8; (w * h * 4) as usize];
    let hdc = GetDC(HWND::default());
    let lines = if !hdc.is_invalid() {
        let n = GetDIBits(
            hdc,
            hbm,
            0,
            h,
            Some(bgra.as_mut_ptr() as *mut _),
            &mut bmi,
            DIB_RGB_COLORS,
        );
        ReleaseDC(HWND::default(), hdc);
        n
    } else {
        0
    };

    let _ = DeleteObject(hbm);
    if lines == 0 {
        return None;
    }

    Some((w, h, bgra_to_rgba_fix_opaque(&bgra)))
}

fn extract_shell_rgba(path: &str, max_size: i32) -> Option<(u32, u32, Vec<u8>, bool)> {
    let _com = ComStaGuard::enter();
    unsafe {
        let h_path = HSTRING::from(path);
        let factory =
            SHCreateItemFromParsingName::<_, _, IShellItemImageFactory>(&h_path, None).ok()?;

        // 1. Try real visual thumbnail first (photos, videos, PDFs, Office docs, etc.)
        if let Ok(hbm) = factory.GetImage(
            SIZE {
                cx: max_size,
                cy: max_size,
            },
            SIIGBF_THUMBNAILONLY | SIIGBF_BIGGERSIZEOK,
        ) {
            if let Some((w, h, rgba)) = hbitmap_to_rgba(hbm) {
                return Some((w, h, rgba, true));
            }
        }

        // 2. Fall back to native Windows 11 shell icon
        let icon_size = max_size.min(64);
        if let Ok(hbm) = factory.GetImage(
            SIZE {
                cx: icon_size,
                cy: icon_size,
            },
            SIIGBF_BIGGERSIZEOK,
        ) {
            if let Some((w, h, rgba)) = hbitmap_to_rgba(hbm) {
                return Some((w, h, rgba, false));
            }
        }
    }
    None
}

fn extract_shell_thumbnail(path: &str) -> (Option<String>, bool) {
    let Some((w, h, rgba, is_visual)) = extract_shell_rgba(path, 96) else {
        return (None, false);
    };
    let mut png_buf = Vec::new();
    let encoder = PngEncoder::new(&mut png_buf);
    if encoder
        .write_image(&rgba, w, h, ExtendedColorType::Rgba8)
        .is_err()
    {
        return (None, false);
    }
    (
        Some(format!(
            "data:image/png;base64,{}",
            crate::system::media_smtc::encode_base64(&png_buf)
        )),
        is_visual,
    )
}

fn sd_rounded_box(px: f32, py: f32, bx: f32, by: f32, r: f32) -> f32 {
    let qx = px.abs() - bx + r;
    let qy = py.abs() - by + r;
    qx.max(0.0).hypot(qy.max(0.0)) + qx.max(qy).min(0.0) - r
}

fn alpha_over(dst: &mut [f32; 4], src: [f32; 4]) {
    let sa = src[3].clamp(0.0, 1.0);
    let da = dst[3].clamp(0.0, 1.0);
    let out_a = sa + da * (1.0 - sa);
    if out_a <= 1e-6 {
        *dst = [0.0; 4];
        return;
    }
    for c in 0..3 {
        dst[c] = (src[c] * sa + dst[c] * da * (1.0 - sa)) / out_a;
    }
    dst[3] = out_a;
}

fn sample_rgba_bilinear(rgba: &[u8], w: u32, h: u32, u: f32, v: f32) -> [f32; 4] {
    let fx = (u * (w.saturating_sub(1)) as f32).clamp(0.0, (w.saturating_sub(1)) as f32);
    let fy = (v * (h.saturating_sub(1)) as f32).clamp(0.0, (h.saturating_sub(1)) as f32);
    let x0 = fx.floor() as u32;
    let y0 = fy.floor() as u32;
    let x1 = (x0 + 1).min(w - 1);
    let y1 = (y0 + 1).min(h - 1);
    let tx = fx - x0 as f32;
    let ty = fy - y0 as f32;

    let read = |x: u32, y: u32| -> [f32; 4] {
        let idx = ((y * w + x) * 4) as usize;
        [
            rgba[idx] as f32 / 255.0,
            rgba[idx + 1] as f32 / 255.0,
            rgba[idx + 2] as f32 / 255.0,
            rgba[idx + 3] as f32 / 255.0,
        ]
    };

    let p00 = read(x0, y0);
    let p10 = read(x1, y0);
    let p01 = read(x0, y1);
    let p11 = read(x1, y1);

    let mut out = [0.0f32; 4];
    for c in 0..4 {
        let top = p00[c] * (1.0 - tx) + p10[c] * tx;
        let bot = p01[c] * (1.0 - tx) + p11[c] * tx;
        out[c] = top * (1.0 - ty) + bot * ty;
    }
    out
}

/// Composites a Windows Explorer-style floating white rounded thumbnail card
/// into a `104x104` bottom-up premultiplied BGRA buffer for `SHDRAGIMAGE`.
pub fn render_explorer_drag_card(
    thumb: Option<(u32, u32, &[u8], bool)>,
    file_count: usize,
) -> Vec<u8> {
    let size = DRAG_CARD_CANVAS;
    let mut straight_rgba = vec![[0.0f32; 4]; size * size];

    let card_half = 47.0f32; // 94x94 card centered inside 104x104
    let card_rad = 9.0f32;
    let cx = size as f32 * 0.5;
    let cy = size as f32 * 0.5;

    // Fit thumbnail inside an 80x80 inner region preserving aspect ratio
    let inner_box = 80.0f32;
    let thumb_rect = thumb.map(|(tw, th, _, _)| {
        let aspect = tw.max(1) as f32 / th.max(1) as f32;
        let (dw, dh) = if aspect >= 1.0 {
            (inner_box, inner_box / aspect)
        } else {
            (inner_box * aspect, inner_box)
        };
        let x0 = cx - dw * 0.5;
        let y0 = cy - dh * 0.5;
        (x0, y0, dw, dh)
    });

    for y in 0..size {
        for x in 0..size {
            let px = x as f32 + 0.5;
            let py = y as f32 + 0.5;
            let mut acc = [0.0f32; 4];

            // Optional background stack card for multi-file drags
            if file_count > 1 {
                let sd_back = sd_rounded_box(
                    px - (cx + 4.0),
                    py - (cy - 3.0),
                    card_half - 1.0,
                    card_half - 1.0,
                    card_rad,
                );
                if sd_back < 2.0 {
                    let mask = (0.5 - sd_back).clamp(0.0, 1.0);
                    let border = ((-sd_back) >= 0.0 && (-sd_back) < 1.1) as i32 as f32;
                    let col = if border > 0.5 {
                        [0.78, 0.81, 0.87, mask * 0.88]
                    } else {
                        [0.92, 0.94, 0.97, mask * 0.88]
                    };
                    alpha_over(&mut acc, col);
                }
            }

            // Primary Explorer white rounded card + subtle drop shadow
            let sd = sd_rounded_box(px - cx, py - cy, card_half, card_half, card_rad);
            if sd > 0.5 {
                let sd_sh = sd_rounded_box(px - cx, py - (cy + 1.5), card_half, card_half, card_rad);
                if sd_sh > 0.0 && sd_sh < 5.0 {
                    let sh = (-sd_sh * 0.55).exp() * 0.24;
                    alpha_over(&mut acc, [0.0, 0.0, 0.0, sh]);
                }
            }
            if sd < 1.0 {
                let card_mask = (0.5 - sd).clamp(0.0, 1.0);
                let is_border = sd > -1.0;
                let base_col = if is_border {
                    [0.83, 0.85, 0.89, 0.96 * card_mask]
                } else {
                    [1.0, 1.0, 1.0, 0.96 * card_mask]
                };
                alpha_over(&mut acc, base_col);
            }

            // Composite centered thumbnail or icon
            if let (Some((tw, th, rgba, is_visual)), Some((rx, ry, rw, rh))) = (thumb, thumb_rect)
            {
                if px >= rx && px <= rx + rw && py >= ry && py <= ry + rh {
                    let u = ((px - rx) / rw).clamp(0.0, 1.0);
                    let v = ((py - ry) / rh).clamp(0.0, 1.0);
                    let sample = sample_rgba_bilinear(rgba, tw, th, u, v);
                    alpha_over(&mut acc, sample);

                    if is_visual {
                        let edge_dist = (px - rx)
                            .min(rx + rw - px)
                            .min(py - ry)
                            .min(ry + rh - py);
                        if edge_dist < 1.0 {
                            alpha_over(&mut acc, [0.0, 0.0, 0.0, 0.10]);
                        }
                    }
                }
            }

            straight_rgba[y * size + x] = acc;
        }
    }

    // Encode bottom-up premultiplied BGRA for Win32 IDragSourceHelper::InitializeFromBitmap
    let mut bgra_bottom_up = vec![0u8; size * size * 4];
    for y in 0..size {
        let dst_y = size - 1 - y;
        for x in 0..size {
            let p = straight_rgba[y * size + x];
            let a = p[3].clamp(0.0, 1.0);
            let idx = (dst_y * size + x) * 4;
            bgra_bottom_up[idx] = (p[2].clamp(0.0, 1.0) * a * 255.0).round() as u8;
            bgra_bottom_up[idx + 1] = (p[1].clamp(0.0, 1.0) * a * 255.0).round() as u8;
            bgra_bottom_up[idx + 2] = (p[0].clamp(0.0, 1.0) * a * 255.0).round() as u8;
            bgra_bottom_up[idx + 3] = (a * 255.0).round() as u8;
        }
    }
    bgra_bottom_up
}

fn create_explorer_drag_hbitmap(first_path: &str, file_count: usize) -> Option<(HBITMAP, i32, i32)> {
    let thumb_owned = extract_shell_rgba(first_path, 96);
    let thumb_ref = thumb_owned
        .as_ref()
        .map(|(w, h, buf, vis)| (*w, *h, buf.as_slice(), *vis));
    let bgra = render_explorer_drag_card(thumb_ref, file_count);

    let size = DRAG_CARD_CANVAS as i32;
    let bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: size,
            biHeight: size, // positive => bottom-up DIB matching render_explorer_drag_card
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };

    unsafe {
        let mut bits_ptr: *mut core::ffi::c_void = std::ptr::null_mut();
        let hbm = CreateDIBSection(
            HDC::default(),
            &bmi,
            DIB_RGB_COLORS,
            &mut bits_ptr,
            HANDLE::default(),
            0,
        )
        .ok()?;
        if bits_ptr.is_null() {
            let _ = DeleteObject(hbm);
            return None;
        }
        std::ptr::copy_nonoverlapping(bgra.as_ptr(), bits_ptr as *mut u8, bgra.len());
        Some((hbm, size, size))
    }
}

pub fn build_shelf_file_info(raw_path: &str) -> Option<ShelfFileInfo> {
    let clean = normalize_windows_path(raw_path);
    if clean.is_empty() {
        return None;
    }
    let p = Path::new(&clean);
    let meta = std::fs::metadata(p).ok()?;
    let is_dir = meta.is_dir();
    let size_bytes = if is_dir { 0 } else { meta.len() };
    let name = p
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| clean.clone());
    let ext = if is_dir {
        "DIR".to_string()
    } else {
        p.extension()
            .map(|e| e.to_string_lossy().to_ascii_uppercase())
            .filter(|e| !e.is_empty())
            .unwrap_or_else(|| "FILE".to_string())
    };
    let size_label = if is_dir {
        "Carpeta".to_string()
    } else {
        format_file_size(size_bytes)
    };

    let (thumbnail_data_url, is_visual_thumb) = extract_shell_thumbnail(&clean);

    Some(ShelfFileInfo {
        path: clean,
        name,
        ext,
        size_bytes,
        size_label,
        is_dir,
        exists: true,
        thumbnail_data_url,
        is_visual_thumb,
    })
}

pub fn inspect_shelf_paths(paths: Vec<String>) -> Vec<ShelfFileInfo> {
    let _com = ComStaGuard::enter();
    let mut seen = HashSet::new();
    let mut out = Vec::new();

    for raw in paths {
        let clean = normalize_windows_path(&raw);
        if clean.is_empty() || !seen.insert(clean.to_ascii_lowercase()) {
            continue;
        }
        if let Some(info) = build_shelf_file_info(&clean) {
            out.push(info);
        }
    }

    out
}

pub fn non_colliding_output_path(dir: &Path, stem: &str, ext: &str) -> PathBuf {
    let clean_ext = ext.trim().trim_start_matches('.');
    let make_name = |base: &str| {
        if clean_ext.is_empty() {
            base.to_string()
        } else {
            format!("{base}.{clean_ext}")
        }
    };

    let first = dir.join(make_name(stem));
    if !first.exists() {
        return first;
    }

    for idx in 1u32..=10_000 {
        let candidate = dir.join(make_name(&format!("{stem} ({idx})")));
        if !candidate.exists() {
            return candidate;
        }
    }

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    dir.join(make_name(&format!("{stem}_{stamp}")))
}

pub fn convert_shelf_image(path: &str, target_format: &str) -> Result<ShelfFileInfo, String> {
    let clean = normalize_windows_path(path);
    let src = Path::new(&clean);
    if !src.is_file() {
        return Err("El archivo de imagen no existe en disco".to_string());
    }

    let fmt_key = target_format.trim().trim_start_matches('.').to_ascii_lowercase();
    let (out_ext, fmt, force_rgb) = match fmt_key.as_str() {
        "png" => ("png", ImageFormat::Png, false),
        "jpg" | "jpeg" => ("jpg", ImageFormat::Jpeg, true),
        "webp" => ("webp", ImageFormat::WebP, false),
        other => {
            return Err(format!("Formato de imagen no soportado: {other}"));
        }
    };

    let img = image::open(src).map_err(|e| format!("No se pudo abrir la imagen: {e}"))?;
    let dir = src.parent().unwrap_or_else(|| Path::new("."));
    let stem = src
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "imagen".to_string());
    let out_path = non_colliding_output_path(dir, &stem, out_ext);

    if force_rgb {
        img.to_rgb8()
            .save_with_format(&out_path, fmt)
            .map_err(|e| format!("No se pudo guardar la imagen convertida: {e}"))?;
    } else {
        img.save_with_format(&out_path, fmt)
            .map_err(|e| format!("No se pudo guardar la imagen convertida: {e}"))?;
    }

    let out_str = out_path.to_string_lossy().to_string();
    build_shelf_file_info(&out_str)
        .ok_or_else(|| "No se pudo leer el archivo convertido".to_string())
}

pub fn resize_shelf_image(path: &str, scale_pct: u32) -> Result<ShelfFileInfo, String> {
    let clean = normalize_windows_path(path);
    let src = Path::new(&clean);
    if !src.is_file() {
        return Err("El archivo de imagen no existe en disco".to_string());
    }

    let pct = scale_pct.clamp(10, 200);
    let img = image::open(src).map_err(|e| format!("No se pudo abrir la imagen: {e}"))?;
    let new_w = ((img.width() as f64 * pct as f64) / 100.0).round().max(1.0) as u32;
    let new_h = ((img.height() as f64 * pct as f64) / 100.0).round().max(1.0) as u32;
    let resized = img.resize_exact(new_w, new_h, image::imageops::FilterType::Lanczos3);

    let src_ext = src
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let (out_ext, fmt, force_rgb) = match src_ext.as_str() {
        "jpg" | "jpeg" => ("jpg", ImageFormat::Jpeg, true),
        "png" => ("png", ImageFormat::Png, false),
        "gif" => ("gif", ImageFormat::Gif, false),
        _ => ("png", ImageFormat::Png, false),
    };

    let dir = src.parent().unwrap_or_else(|| Path::new("."));
    let stem = src
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "imagen".to_string());
    let out_path = non_colliding_output_path(dir, &format!("{stem}_{pct}pct"), out_ext);

    if force_rgb {
        resized
            .to_rgb8()
            .save_with_format(&out_path, fmt)
            .map_err(|e| format!("No se pudo guardar la imagen redimensionada: {e}"))?;
    } else {
        resized
            .save_with_format(&out_path, fmt)
            .map_err(|e| format!("No se pudo guardar la imagen redimensionada: {e}"))?;
    }

    let out_str = out_path.to_string_lossy().to_string();
    build_shelf_file_info(&out_str)
        .ok_or_else(|| "No se pudo leer la imagen redimensionada".to_string())
}

pub fn crc32_ieee(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

pub fn build_zip_bytes(entries: &[(String, Vec<u8>)]) -> Vec<u8> {
    const UTF8_FLAG: u16 = 0x0800;
    const DOS_DATE_1980: u16 = 0x0021;
    const VERSION_20: u16 = 20;

    struct CentralEntry {
        name: Vec<u8>,
        crc: u32,
        size: u32,
        local_offset: u32,
    }

    let mut out = Vec::new();
    let mut central = Vec::with_capacity(entries.len());

    for (raw_name, data) in entries {
        let name = raw_name.replace('\\', "/").into_bytes();
        let name_len = name.len().min(u16::MAX as usize);
        let name_slice = &name[..name_len];
        let crc = crc32_ieee(data);
        let size = data.len() as u32;
        let local_offset = out.len() as u32;

        // Local file header (PK\x03\x04)
        out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
        out.extend_from_slice(&VERSION_20.to_le_bytes()); // version needed
        out.extend_from_slice(&UTF8_FLAG.to_le_bytes()); // general purpose flags
        out.extend_from_slice(&0u16.to_le_bytes()); // STORE method
        out.extend_from_slice(&0u16.to_le_bytes()); // mod time
        out.extend_from_slice(&DOS_DATE_1980.to_le_bytes()); // mod date
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes()); // compressed size
        out.extend_from_slice(&size.to_le_bytes()); // uncompressed size
        out.extend_from_slice(&(name_len as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // extra len
        out.extend_from_slice(name_slice);
        out.extend_from_slice(data);

        central.push(CentralEntry {
            name: name_slice.to_vec(),
            crc,
            size,
            local_offset,
        });
    }

    let cd_offset = out.len() as u32;
    for entry in &central {
        // Central directory header (PK\x01\x02)
        out.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
        out.extend_from_slice(&VERSION_20.to_le_bytes()); // version made by
        out.extend_from_slice(&VERSION_20.to_le_bytes()); // version needed
        out.extend_from_slice(&UTF8_FLAG.to_le_bytes()); // general purpose flags
        out.extend_from_slice(&0u16.to_le_bytes()); // STORE method
        out.extend_from_slice(&0u16.to_le_bytes()); // mod time
        out.extend_from_slice(&DOS_DATE_1980.to_le_bytes()); // mod date
        out.extend_from_slice(&entry.crc.to_le_bytes());
        out.extend_from_slice(&entry.size.to_le_bytes());
        out.extend_from_slice(&entry.size.to_le_bytes());
        out.extend_from_slice(&(entry.name.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // extra len
        out.extend_from_slice(&0u16.to_le_bytes()); // comment len
        out.extend_from_slice(&0u16.to_le_bytes()); // disk number start
        out.extend_from_slice(&0u16.to_le_bytes()); // internal file attrs
        out.extend_from_slice(&0u32.to_le_bytes()); // external file attrs
        out.extend_from_slice(&entry.local_offset.to_le_bytes());
        out.extend_from_slice(&entry.name);
    }

    let cd_size = (out.len() as u32).saturating_sub(cd_offset);
    let count = central.len().min(u16::MAX as usize) as u16;

    // End of central directory (PK\x05\x06)
    out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    out.extend_from_slice(&0u16.to_le_bytes()); // disk number
    out.extend_from_slice(&0u16.to_le_bytes()); // central dir disk
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // comment len
    out
}

fn collect_zip_entries_recursive(
    path: &Path,
    rel_prefix: &str,
    total_bytes: &mut u64,
    max_bytes: u64,
    out: &mut Vec<(String, Vec<u8>)>,
) -> Result<(), String> {
    let meta = std::fs::metadata(path)
        .map_err(|e| format!("No se pudo leer '{}': {e}", path.display()))?;
    if meta.is_file() {
        let len = meta.len();
        *total_bytes = total_bytes.saturating_add(len);
        if *total_bytes > max_bytes {
            return Err("El tamaño total supera el límite seguro de 200 MB para ZIP".to_string());
        }
        let data = std::fs::read(path)
            .map_err(|e| format!("No se pudo leer el archivo '{}': {e}", path.display()))?;
        out.push((rel_prefix.to_string(), data));
        return Ok(());
    }

    if meta.is_dir() {
        let reader = std::fs::read_dir(path)
            .map_err(|e| format!("No se pudo leer la carpeta '{}': {e}", path.display()))?;
        for item in reader.flatten() {
            let child_path = item.path();
            let child_name = item.file_name().to_string_lossy().to_string();
            let child_rel = format!("{rel_prefix}/{child_name}");
            collect_zip_entries_recursive(&child_path, &child_rel, total_bytes, max_bytes, out)?;
        }
    }
    Ok(())
}

pub fn compress_shelf_paths_to_zip(paths: &[String]) -> Result<ShelfFileInfo, String> {
    const MAX_ZIP_BYTES: u64 = 200 * 1024 * 1024;

    let mut seen = HashSet::new();
    let mut valid = Vec::new();
    for raw in paths {
        let clean = normalize_windows_path(raw);
        if clean.is_empty() || !seen.insert(clean.to_ascii_lowercase()) {
            continue;
        }
        let p = PathBuf::from(&clean);
        if p.exists() {
            valid.push(p);
        }
    }

    if valid.is_empty() {
        return Err("No hay archivos válidos para comprimir".to_string());
    }

    let mut entries: Vec<(String, Vec<u8>)> = Vec::new();
    let mut total_bytes: u64 = 0;

    for p in &valid {
        let root_name = p
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| "archivo".to_string());
        collect_zip_entries_recursive(p, &root_name, &mut total_bytes, MAX_ZIP_BYTES, &mut entries)?;
    }

    if entries.is_empty() {
        return Err("No se encontraron archivos dentro de la selección".to_string());
    }

    let first = &valid[0];
    let dir = first.parent().unwrap_or_else(|| Path::new("."));
    let zip_stem = if valid.len() == 1 {
        if first.is_dir() {
            first.file_name()
        } else {
            first.file_stem()
        }
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "lumina-archivo".to_string())
    } else {
        "lumina-archivo".to_string()
    };

    let out_path = non_colliding_output_path(dir, &zip_stem, "zip");
    let zip_bytes = build_zip_bytes(&entries);
    std::fs::write(&out_path, zip_bytes)
        .map_err(|e| format!("No se pudo escribir el archivo ZIP: {e}"))?;

    let out_str = out_path.to_string_lossy().to_string();
    build_shelf_file_info(&out_str)
        .ok_or_else(|| "No se pudo leer el archivo ZIP generado".to_string())
}

pub fn copy_text_to_clipboard_win32(text: &str) -> Result<(), String> {
    use windows::Win32::Foundation::GlobalFree;
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
    };
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

    const CF_UNICODETEXT: u32 = 13;

    let mut opened = false;
    for _ in 0..3 {
        if unsafe { OpenClipboard(HWND::default()).is_ok() } {
            opened = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(12));
    }
    if !opened {
        return Err("No se pudo abrir el portapapeles de Windows".to_string());
    }

    struct CloseGuard;
    impl Drop for CloseGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseClipboard();
            }
        }
    }
    let _guard = CloseGuard;

    let mut utf16: Vec<u16> = text.encode_utf16().collect();
    utf16.push(0);
    let byte_len = utf16.len() * 2;

    unsafe {
        let hmem = GlobalAlloc(GMEM_MOVEABLE, byte_len)
            .map_err(|e| format!("GlobalAlloc failed: {e:?}"))?;
        let ptr = GlobalLock(hmem) as *mut u16;
        if ptr.is_null() {
            let _ = GlobalFree(hmem);
            return Err("GlobalLock returned null".to_string());
        }
        std::ptr::copy_nonoverlapping(utf16.as_ptr(), ptr, utf16.len());
        let _ = GlobalUnlock(hmem);

        if let Err(e) = EmptyClipboard() {
            let _ = GlobalFree(hmem);
            return Err(format!("EmptyClipboard failed: {e:?}"));
        }
        if SetClipboardData(CF_UNICODETEXT, HANDLE(hmem.0)).is_err() {
            let _ = GlobalFree(hmem);
            return Err("SetClipboardData failed".to_string());
        }
    }
    Ok(())
}

pub fn reveal_in_explorer(path: &str) -> Result<(), String> {
    let clean = normalize_windows_path(path);
    if !Path::new(&clean).exists() {
        return Err("El archivo ya no existe en disco".to_string());
    }

    let _com = ComStaGuard::enter();
    let shell_ok = unsafe {
        let h_path = HSTRING::from(clean.as_str());
        let pidl = ILCreateFromPathW(&h_path);
        if pidl.is_null() {
            false
        } else {
            let res = SHOpenFolderAndSelectItems(pidl, None, 0).is_ok();
            ILFree(Some(pidl as *const ITEMIDLIST));
            res
        }
    };

    if shell_ok {
        return Ok(());
    }

    Command::new("explorer.exe")
        .raw_arg(format!("/select,\"{clean}\""))
        .spawn()
        .map_err(|e| format!("No se pudo abrir el Explorador: {e}"))?;
    Ok(())
}

pub fn open_file_default(path: &str) -> Result<(), String> {
    let clean = normalize_windows_path(path);
    if !Path::new(&clean).exists() {
        return Err("El archivo ya no existe en disco".to_string());
    }
    Command::new("explorer.exe")
        .arg(&clean)
        .spawn()
        .map_err(|e| format!("No se pudo abrir el archivo: {e}"))?;
    Ok(())
}

#[implement(IDropSource)]
struct ShelfDropSource;

impl IDropSource_Impl for ShelfDropSource_Impl {
    fn QueryContinueDrag(
        &self,
        f_escape_pressed: BOOL,
        grf_key_state: MODIFIERKEYS_FLAGS,
    ) -> HRESULT {
        if f_escape_pressed.as_bool() {
            return DRAGDROP_S_CANCEL;
        }
        if (grf_key_state.0 & MK_LBUTTON.0) == 0 {
            return DRAGDROP_S_DROP;
        }
        S_OK
    }

    fn GiveFeedback(&self, _dw_effect: DROPEFFECT) -> HRESULT {
        DRAGDROP_S_USEDEFAULTCURSORS
    }
}

struct OleStaGuard(bool);

impl OleStaGuard {
    fn enter() -> Self {
        // `windows::core::Result::is_ok()` is true for both S_OK and S_FALSE (both require OleUninitialize).
        let hr = unsafe { OleInitialize(None) };
        Self(hr.is_ok())
    }
}

impl Drop for OleStaGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe {
                OleUninitialize();
            }
        }
    }
}

/// Runs a native Windows Shell `SHDoDragDrop` loop on the Tauri STA main thread with
/// an Explorer-style floating white thumbnail card (`IDragSourceHelper::InitializeFromBitmap`).
pub fn dispatch_native_file_drag(
    app: &AppHandle,
    paths: Vec<String>,
) -> Result<mpsc::Receiver<Result<String, String>>, String> {
    let valid_paths: Vec<String> = paths
        .into_iter()
        .map(|p| normalize_windows_path(&p))
        .filter(|p| Path::new(p).exists())
        .collect();
    if valid_paths.is_empty() {
        return Err("No hay archivos válidos en disco para arrastrar".to_string());
    }

    let (tx, rx) = mpsc::channel::<Result<String, String>>();
    app.run_on_main_thread(move || {
        let res = unsafe {
            let _ole = OleStaGuard::enter();

            let mut pidls: Vec<*mut ITEMIDLIST> = Vec::with_capacity(valid_paths.len());
            for p in &valid_paths {
                let h = HSTRING::from(p.as_str());
                let pidl = ILCreateFromPathW(&h);
                if !pidl.is_null() {
                    pidls.push(pidl);
                }
            }

            let result = if pidls.is_empty() {
                Err("No se pudieron resolver las rutas en Windows Shell".to_string())
            } else {
                let const_pidls: Vec<*const ITEMIDLIST> =
                    pidls.iter().map(|&p| p as *const ITEMIDLIST).collect();
                match SHCreateShellItemArrayFromIDLists(&const_pidls) {
                    Ok(arr) => match arr.BindToHandler::<_, IDataObject>(None, &BHID_DataObject) {
                        Ok(data_obj) => {
                            if let Ok(helper) = CoCreateInstance::<_, IDragSourceHelper>(
                                &CLSID_DragDropHelper,
                                None,
                                CLSCTX_INPROC_SERVER,
                            ) {
                                if let Ok(helper2) = helper.cast::<IDragSourceHelper2>() {
                                    let _ = helper2.SetFlags(DSH_ALLOWDROPDESCRIPTIONTEXT.0 as u32);
                                }
                                if let Some((hbm, w, h)) =
                                    create_explorer_drag_hbitmap(&valid_paths[0], valid_paths.len())
                                {
                                    let shdi = SHDRAGIMAGE {
                                        sizeDragImage: SIZE { cx: w, cy: h },
                                        ptOffset: POINT { x: w / 2, y: h / 2 },
                                        hbmpDragImage: hbm,
                                        crColorKey: COLORREF(0xFFFFFFFF),
                                    };
                                    if helper.InitializeFromBitmap(&shdi, &data_obj).is_err() {
                                        let _ = DeleteObject(hbm);
                                    }
                                }
                            }

                            let allowed = DROPEFFECT_COPY | DROPEFFECT_LINK;
                            match SHDoDragDrop(
                                HWND::default(),
                                &data_obj,
                                None::<&IDropSource>,
                                allowed,
                            ) {
                                Ok(effect) => {
                                    if effect.0 != 0 {
                                        Ok("dropped".to_string())
                                    } else {
                                        Ok("done".to_string())
                                    }
                                }
                                Err(e) if e.code() == DRAGDROP_S_CANCEL => {
                                    Ok("cancelled".to_string())
                                }
                                Err(_) => {
                                    let drop_source: IDropSource = ShelfDropSource.into();
                                    let mut effect = DROPEFFECT(0);
                                    let hr =
                                        DoDragDrop(&data_obj, &drop_source, allowed, &mut effect);
                                    if hr == DRAGDROP_S_DROP {
                                        Ok("dropped".to_string())
                                    } else if hr == DRAGDROP_S_CANCEL {
                                        Ok("cancelled".to_string())
                                    } else {
                                        Ok("done".to_string())
                                    }
                                }
                            }
                        }
                        Err(e) => Err(format!("BindToHandler IDataObject failed: {e:?}")),
                    },
                    Err(e) => Err(format!("SHCreateShellItemArrayFromIDLists failed: {e:?}")),
                }
            };

            for pidl in pidls {
                ILFree(Some(pidl as *const ITEMIDLIST));
            }

            result
        };
        let _ = tx.send(res);
    })
    .map_err(|e| format!("Main thread dispatch failed: {e}"))?;

    Ok(rx)
}

pub fn start_native_file_drag(app: &AppHandle, paths: Vec<String>) -> Result<String, String> {
    let rx = dispatch_native_file_drag(app, paths)?;
    rx.recv()
        .map_err(|e| format!("Drag-out channel error: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_windows_path_cleans_prefixes_and_slashes() {
        assert_eq!(
            normalize_windows_path(r" \\?\C:/Users/Test/My File.png "),
            r"C:\Users\Test\My File.png"
        );
        assert_eq!(
            normalize_windows_path(r"\\?\UNC\server\share\doc.pdf"),
            r"\\server\share\doc.pdf"
        );
    }

    #[test]
    fn bgra_to_rgba_preserves_alpha_and_fixes_all_zero_opaque_bitmaps() {
        let opaque = bgra_to_rgba_fix_opaque(&[10, 20, 30, 0, 40, 50, 60, 0]);
        assert_eq!(opaque, vec![30, 20, 10, 255, 60, 50, 40, 255]);

        let icon = bgra_to_rgba_fix_opaque(&[10, 20, 30, 0, 40, 50, 60, 128]);
        assert_eq!(icon, vec![30, 20, 10, 0, 60, 50, 40, 128]);
    }

    #[test]
    fn inspect_shelf_paths_extracts_png_thumbnail_for_real_file() {
        let sample = Path::new(env!("CARGO_MANIFEST_DIR")).join("icons/128x128.png");
        let items = inspect_shelf_paths(vec![sample.to_string_lossy().to_string()]);
        assert_eq!(items.len(), 1);
        let url = items[0]
            .thumbnail_data_url
            .as_deref()
            .expect("expected PNG thumbnail data URL");
        assert!(url.starts_with("data:image/png;base64,"));
        assert!(url.len() > 64);
    }

    #[test]
    fn render_explorer_drag_card_produces_valid_rounded_card_with_transparent_corners() {
        let buf = render_explorer_drag_card(None, 1);
        assert_eq!(buf.len(), DRAG_CARD_CANVAS * DRAG_CARD_CANVAS * 4);
        // Top-left corner (bottom row in bottom-up buffer) must be transparent
        let corner_alpha = buf[((DRAG_CARD_CANVAS - 1) * DRAG_CARD_CANVAS) * 4 + 3];
        assert_eq!(corner_alpha, 0);
        // Center of white card must be opaque bright white
        let center_idx = ((DRAG_CARD_CANVAS / 2) * DRAG_CARD_CANVAS + (DRAG_CARD_CANVAS / 2)) * 4;
        assert!(buf[center_idx + 3] >= 240);
        assert!(buf[center_idx] >= 230 && buf[center_idx + 1] >= 230 && buf[center_idx + 2] >= 230);
    }

    #[test]
    fn create_explorer_drag_hbitmap_builds_bitmap_for_real_file() {
        let sample = Path::new(env!("CARGO_MANIFEST_DIR")).join("icons/128x128.png");
        let (hbm, w, h) =
            create_explorer_drag_hbitmap(&sample.to_string_lossy(), 1).expect("expected HBITMAP");
        assert_eq!(w, DRAG_CARD_CANVAS as i32);
        assert_eq!(h, DRAG_CARD_CANVAS as i32);
        unsafe {
            let _ = DeleteObject(hbm);
        }
    }

    #[test]
    fn format_file_size_formats_human_units() {
        assert_eq!(format_file_size(512), "512 B");
        assert_eq!(format_file_size(2048), "2.0 KB");
        assert_eq!(format_file_size(5 * 1024 * 1024), "5.0 MB");
    }

    #[test]
    fn build_dropfiles_ends_with_double_utf16_null() {
        let buf = build_dropfiles_buffer(&["C:\\test.txt".to_string()]);
        let df_size = size_of::<DROPFILES>();
        assert!(buf.len() > df_size + 4);
        assert_eq!(u32::from_le_bytes(buf[0..4].try_into().unwrap()), df_size as u32);
        assert_eq!(&buf[buf.len() - 4..], &[0, 0, 0, 0]);
    }

    #[test]
    fn non_colliding_output_path_increments_suffix() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("lumina_shelf_test_{nonce}"));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let p0 = non_colliding_output_path(&dir, "photo", "png");
        assert_eq!(p0.file_name().unwrap().to_string_lossy(), "photo.png");
        std::fs::write(&p0, b"a").expect("write photo.png");

        let p1 = non_colliding_output_path(&dir, "photo", ".png");
        assert_eq!(p1.file_name().unwrap().to_string_lossy(), "photo (1).png");
        std::fs::write(&p1, b"b").expect("write photo (1).png");

        let p2 = non_colliding_output_path(&dir, "photo", "png");
        assert_eq!(p2.file_name().unwrap().to_string_lossy(), "photo (2).png");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn crc32_ieee_matches_standard_vectors() {
        assert_eq!(crc32_ieee(b""), 0x0000_0000);
        assert_eq!(crc32_ieee(b"123456789"), 0xCBF4_3926);
    }

    #[test]
    fn build_zip_bytes_contains_valid_signatures_and_entry_count() {
        let entries = vec![
            ("hola.txt".to_string(), b"hello world".to_vec()),
            ("carpeta\\niño.bin".to_string(), vec![1, 2, 3, 4]),
        ];
        let zip = build_zip_bytes(&entries);

        // First local file header signature PK\x03\x04
        assert_eq!(&zip[0..4], &[0x50, 0x4b, 0x03, 0x04]);
        // UTF-8 bit 11 flag set
        assert_eq!(u16::from_le_bytes([zip[6], zip[7]]), 0x0800);
        // Count local headers PK\x03\x04 and central headers PK\x01\x02
        let local_count = zip.windows(4).filter(|w| *w == [0x50, 0x4b, 0x03, 0x04]).count();
        let central_count = zip.windows(4).filter(|w| *w == [0x50, 0x4b, 0x01, 0x02]).count();
        assert_eq!(local_count, 2);
        assert_eq!(central_count, 2);

        // EOCD record is the last 22 bytes (no comment)
        let eocd = &zip[zip.len() - 22..];
        assert_eq!(&eocd[0..4], &[0x50, 0x4b, 0x05, 0x06]);
        let disk_entries = u16::from_le_bytes([eocd[8], eocd[9]]);
        let total_entries = u16::from_le_bytes([eocd[10], eocd[11]]);
        assert_eq!(disk_entries, 2);
        assert_eq!(total_entries, 2);
    }
}
