use image::codecs::png::PngEncoder;
use image::{ExtendedColorType, ImageEncoder};
use serde::Serialize;
use std::collections::HashSet;
use std::mem::size_of;
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::Command;
use std::sync::mpsc;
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

    for px in bgra.chunks_exact(4) {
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
        for px in rgba.chunks_exact_mut(4) {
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

pub fn inspect_shelf_paths(paths: Vec<String>) -> Vec<ShelfFileInfo> {
    let _com = ComStaGuard::enter();
    let mut seen = HashSet::new();
    let mut out = Vec::new();

    for raw in paths {
        let clean = normalize_windows_path(&raw);
        if clean.is_empty() || !seen.insert(clean.to_ascii_lowercase()) {
            continue;
        }
        let p = Path::new(&clean);
        let Ok(meta) = std::fs::metadata(p) else {
            continue;
        };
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

        out.push(ShelfFileInfo {
            path: clean,
            name,
            ext,
            size_bytes,
            size_label,
            is_dir,
            exists: true,
            thumbnail_data_url,
            is_visual_thumb,
        });
    }

    out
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
}
