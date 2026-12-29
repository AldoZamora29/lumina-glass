use super::{
    clamp_region_to_monitor, compute_effective_capture_rect, region_intersects_any_rect,
    BackdropStore, CaptureRegion, DxgiProbeResult, FRAME_HEADER_LEN,
};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use windows::core::Interface;
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0};
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_BOX,
    D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_CREATE_DEVICE_FLAG,
    D3D11_MAP_READ, D3D11_MAPPED_SUBRESOURCE, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC,
    D3D11_USAGE_DEFAULT, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIAdapter1, IDXGIFactory1, IDXGIOutput1, IDXGIOutputDuplication,
    DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_INVALID_CALL, DXGI_ERROR_WAIT_TIMEOUT,
    DXGI_OUTDUPL_FRAME_INFO, DXGI_OUTDUPL_MOVE_RECT,
};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, SRCCOPY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetSystemMetrics, SM_CXSCREEN, SM_CXVIRTUALSCREEN, SM_CYSCREEN, SM_CYVIRTUALSCREEN,
    SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
};

struct DxgiPipeline {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    duplication: IDXGIOutputDuplication,
    desktop_tex: ID3D11Texture2D,
    mon_x: i32,
    mon_y: i32,
    mon_w: u32,
    mon_h: u32,
    adapter_name: String,
    staging_cache: HashMap<String, (u32, u32, ID3D11Texture2D)>,
    recycled_bufs: HashMap<String, Vec<u8>>,
    dirty_rects_buf: Vec<RECT>,
    move_rects_buf: Vec<DXGI_OUTDUPL_MOVE_RECT>,
    has_initial_frame: bool,
    desktop_tex_stale: bool,
}

fn utf16_to_string(slice: &[u16]) -> String {
    let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
    String::from_utf16_lossy(&slice[..end]).trim().to_string()
}

/// Discovers the primary monitor's DXGI adapter and output, creates a D3D11 device
/// bound strictly to that adapter (`D3D_DRIVER_TYPE_UNKNOWN` for hybrid-GPU safety),
/// and opens `IDXGIOutputDuplication` (zero yellow capture border on Windows 11).
fn init_dxgi_primary() -> windows::core::Result<DxgiPipeline> {
    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1()?;

        let mut chosen: Option<(IDXGIAdapter1, IDXGIOutput1, String, RECT)> = None;
        let mut fallback: Option<(IDXGIAdapter1, IDXGIOutput1, String, RECT)> = None;

        let mut adapter_idx = 0;
        while let Ok(adapter) = factory.EnumAdapters1(adapter_idx) {
            adapter_idx += 1;
            let adapter_desc = adapter.GetDesc1()?;
            let adapter_name = utf16_to_string(&adapter_desc.Description);

            let mut output_idx = 0;
            while let Ok(output) = adapter.EnumOutputs(output_idx) {
                output_idx += 1;
                let out_desc = output.GetDesc()?;
                if !out_desc.AttachedToDesktop.as_bool() {
                    continue;
                }
                let rect = out_desc.DesktopCoordinates;
                let output1: IDXGIOutput1 = output.cast()?;
                let contains_origin =
                    rect.left <= 0 && rect.right > 0 && rect.top <= 0 && rect.bottom > 0;
                if contains_origin {
                    chosen = Some((adapter.clone(), output1, adapter_name.clone(), rect));
                    break;
                } else if fallback.is_none() {
                    fallback = Some((adapter.clone(), output1, adapter_name.clone(), rect));
                }
            }
            if chosen.is_some() {
                break;
            }
        }

        let (adapter, output1, adapter_name, rect) =
            chosen.or(fallback).ok_or_else(|| {
                windows::core::Error::new(
                    windows::Win32::Foundation::E_FAIL,
                    "No attached DXGI desktop output found",
                )
            })?;

        let mon_w = (rect.right - rect.left).max(1) as u32;
        let mon_h = (rect.bottom - rect.top).max(1) as u32;

        // IMPORTANT: When passing an explicit IDXGIAdapter, driver type MUST be UNKNOWN.
        let mut device_opt = None;
        let mut context_opt = None;
        let feature_levels = [D3D_FEATURE_LEVEL_11_0];
        D3D11CreateDevice(
            &adapter,
            D3D_DRIVER_TYPE_UNKNOWN,
            None,
            D3D11_CREATE_DEVICE_FLAG(D3D11_CREATE_DEVICE_BGRA_SUPPORT.0),
            Some(&feature_levels),
            D3D11_SDK_VERSION,
            Some(&mut device_opt),
            None,
            Some(&mut context_opt),
        )?;

        let device = device_opt.unwrap();
        let context = context_opt.unwrap();
        let duplication = output1.DuplicateOutput(&device)?;

        let tex_desc = D3D11_TEXTURE2D_DESC {
            Width: mon_w,
            Height: mon_h,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: 0,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let mut desktop_tex_opt = None;
        device.CreateTexture2D(&tex_desc, None, Some(&mut desktop_tex_opt))?;
        let desktop_tex = desktop_tex_opt.unwrap();

        Ok(DxgiPipeline {
            device,
            context,
            duplication,
            desktop_tex,
            mon_x: rect.left,
            mon_y: rect.top,
            mon_w,
            mon_h,
            adapter_name,
            staging_cache: HashMap::new(),
            recycled_bufs: HashMap::new(),
            dirty_rects_buf: Vec::new(),
            move_rects_buf: Vec::new(),
            has_initial_frame: false,
            desktop_tex_stale: false,
        })
    }
}

fn compute_downsample_step(w: u32, h: u32, power_saver: bool) -> usize {
    if power_saver {
        if w > 560 || h > 560 {
            3
        } else if w > 160 || h > 160 {
            2
        } else {
            1
        }
    } else if w > 320 || h > 320 {
        2
    } else {
        1
    }
}

impl DxgiPipeline {
    fn ensure_staging(&mut self, window_id: &str, w: u32, h: u32) -> windows::core::Result<ID3D11Texture2D> {
        if let Some((cw, ch, tex)) = self.staging_cache.get(window_id) {
            if *cw == w && *ch == h {
                return Ok(tex.clone());
            }
        }
        unsafe {
            let desc = D3D11_TEXTURE2D_DESC {
                Width: w,
                Height: h,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_STAGING,
                BindFlags: 0,
                CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                MiscFlags: 0,
            };
            let mut tex_opt = None;
            self.device.CreateTexture2D(&desc, None, Some(&mut tex_opt))?;
            let tex = tex_opt.unwrap();
            self.staging_cache.insert(window_id.to_string(), (w, h, tex.clone()));
            Ok(tex)
        }
    }

    fn crop_region_to_bgra(
        &mut self,
        window_id: &str,
        region: CaptureRegion,
        power_saver: bool,
    ) -> windows::core::Result<Option<CapturedFrameData>> {
        let (eff_region, roi_norm) = compute_effective_capture_rect(region);
        let Some((left, top, w, h)) =
            clamp_region_to_monitor(eff_region, self.mon_x, self.mon_y, self.mon_w, self.mon_h)
        else {
            return Ok(None);
        };

        let staging = self.ensure_staging(window_id, w, h)?;
        unsafe {
            let box_region = D3D11_BOX {
                left,
                top,
                front: 0,
                right: left + w,
                bottom: top + h,
                back: 1,
            };
            self.context.CopySubresourceRegion(
                &staging,
                0,
                0,
                0,
                0,
                &self.desktop_tex,
                0,
                Some(&box_region),
            );

            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            self.context
                .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;

            let pitch = mapped.RowPitch as usize;
            let src_ptr = mapped.pData as *const u8;

            let step = compute_downsample_step(w, h, power_saver);
            let out_w = (w as usize / step).max(1) as u32;
            let out_h = (h as usize / step).max(1) as u32;
            let needed = FRAME_HEADER_LEN + (out_w * out_h * 4) as usize;

            let mut out = match self.recycled_bufs.remove(window_id) {
                Some(mut recycled) => {
                    recycled.resize(needed, 0);
                    recycled
                }
                None => vec![0u8; needed],
            };
            let mut luma_sum = 0.0f64;
            let mut luma_count = 0u64;

            for oy in 0..out_h as usize {
                let sy = oy * step;
                let row_slice = std::slice::from_raw_parts(src_ptr.add(sy * pitch), w as usize * 4);
                if step == 1 {
                    let dst_offset = FRAME_HEADER_LEN + oy * out_w as usize * 4;
                    out[dst_offset..dst_offset + out_w as usize * 4]
                        .copy_from_slice(&row_slice[..out_w as usize * 4]);
                    if oy % 4 == 0 {
                        for ox in (0..out_w as usize).step_by(4) {
                            let p = ox * 4;
                            let b = row_slice[p] as f64;
                            let g = row_slice[p + 1] as f64;
                            let r = row_slice[p + 2] as f64;
                            luma_sum += (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255.0;
                            luma_count += 1;
                        }
                    }
                } else {
                    for ox in 0..out_w as usize {
                        let sp = ox * step * 4;
                        let dp = FRAME_HEADER_LEN + (oy * out_w as usize + ox) * 4;
                        let b = row_slice[sp];
                        let g = row_slice[sp + 1];
                        let r = row_slice[sp + 2];
                        out[dp] = b;
                        out[dp + 1] = g;
                        out[dp + 2] = r;
                        out[dp + 3] = 255;
                        if oy % 4 == 0 && ox % 4 == 0 {
                            luma_sum +=
                                (0.2126 * r as f64 + 0.7152 * g as f64 + 0.0722 * b as f64) / 255.0;
                            luma_count += 1;
                        }
                    }
                }
            }

            self.context.Unmap(&staging, 0);

            let avg_luma = if luma_count > 0 {
                (luma_sum / luma_count as f64) as f32
            } else {
                0.25
            };
            Ok(Some((out_w, out_h, avg_luma, roi_norm, out)))
        }
    }
}

type CapturedFrameData = (u32, u32, f32, [f32; 4], Vec<u8>);

/// Fallback / secondary-monitor GDI BitBlt capture over virtual desktop coordinates.
/// Also honors `WDA_EXCLUDEFROMCAPTURE` on Windows 10/11.
fn gdi_capture_region(
    region: CaptureRegion,
    power_saver: bool,
) -> Option<CapturedFrameData> {
    unsafe {
        let mut vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let mut vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let mut vw_i = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        let mut vh_i = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        if vw_i <= 0 || vh_i <= 0 {
            vx = 0;
            vy = 0;
            vw_i = GetSystemMetrics(SM_CXSCREEN).max(1);
            vh_i = GetSystemMetrics(SM_CYSCREEN).max(1);
        }
        let (eff_region, roi_norm) = compute_effective_capture_rect(region);
        let (rel_left, rel_top, w, h) =
            clamp_region_to_monitor(eff_region, vx, vy, vw_i as u32, vh_i as u32)?;
        let src_x = vx.saturating_add(rel_left as i32);
        let src_y = vy.saturating_add(rel_top as i32);

        let hdc_screen = GetDC(HWND::default());
        if hdc_screen.is_invalid() {
            return None;
        }
        let hdc_mem = CreateCompatibleDC(hdc_screen);
        let hbm = CreateCompatibleBitmap(hdc_screen, w as i32, h as i32);
        let old = SelectObject(hdc_mem, hbm);

        let _ = BitBlt(
            hdc_mem,
            0,
            0,
            w as i32,
            h as i32,
            hdc_screen,
            src_x,
            src_y,
            SRCCOPY,
        );

        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w as i32,
                biHeight: -(h as i32), // top-down DIB
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };

        let mut buf = vec![0u8; FRAME_HEADER_LEN + (w * h * 4) as usize];
        let lines = GetDIBits(
            hdc_mem,
            hbm,
            0,
            h,
            Some(buf[FRAME_HEADER_LEN..].as_mut_ptr() as *mut _),
            &mut bmi,
            DIB_RGB_COLORS,
        );

        SelectObject(hdc_mem, old);
        let _ = DeleteObject(hbm);
        let _ = DeleteDC(hdc_mem);
        ReleaseDC(HWND::default(), hdc_screen);

        if lines == 0 {
            return None;
        }

        let step = compute_downsample_step(w, h, power_saver);
        let (out_w, out_h, payload) = if step == 1 {
            (w, h, buf)
        } else {
            let ow = (w as usize / step).max(1) as u32;
            let oh = (h as usize / step).max(1) as u32;
            let mut out = vec![0u8; FRAME_HEADER_LEN + (ow * oh * 4) as usize];
            let src_stride = w as usize * 4;
            for oy in 0..oh as usize {
                let sy = oy * step;
                let src_row = &buf[FRAME_HEADER_LEN + sy * src_stride..];
                for ox in 0..ow as usize {
                    let sp = ox * step * 4;
                    let dp = FRAME_HEADER_LEN + (oy * ow as usize + ox) * 4;
                    out[dp] = src_row[sp];
                    out[dp + 1] = src_row[sp + 1];
                    out[dp + 2] = src_row[sp + 2];
                    out[dp + 3] = 255;
                }
            }
            (ow, oh, out)
        };

        let mut luma_sum = 0.0f64;
        let mut luma_count = 0u64;
        for px in payload[FRAME_HEADER_LEN..].as_chunks::<4>().0.iter().step_by(16) {
            let b = px[0] as f64;
            let g = px[1] as f64;
            let r = px[2] as f64;
            luma_sum += (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255.0;
            luma_count += 1;
        }
        let avg_luma = if luma_count > 0 {
            (luma_sum / luma_count as f64) as f32
        } else {
            0.25
        };

        Some((out_w, out_h, avg_luma, roi_norm, payload))
    }
}

/// Runs a one-shot hardware probe for `--smoke-test` to verify DXGI Desktop Duplication
/// succeeds on the active monitor/GPU without yellow borders.
pub fn probe_dxgi_once() -> Result<DxgiProbeResult, String> {
    let mut pipe = init_dxgi_primary()
        .map_err(|e| format!("DXGI Desktop Duplication init failed: {e:?}"))?;

    let deadline = Instant::now() + Duration::from_millis(600);
    while Instant::now() < deadline {
        let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource = None;
        let res = unsafe { pipe.duplication.AcquireNextFrame(50, &mut frame_info, &mut resource) };
        match res {
            Ok(()) => {
                if let Some(res_obj) = resource {
                    if let Ok(tex) = res_obj.cast::<ID3D11Texture2D>() {
                        unsafe {
                            pipe.context.CopyResource(&pipe.desktop_tex, &tex);
                            let _ = pipe.duplication.ReleaseFrame();
                        }
                        let sample_region = CaptureRegion {
                            x: pipe.mon_x,
                            y: pipe.mon_y,
                            w: 128.min(pipe.mon_w),
                            h: 64.min(pipe.mon_h),
                            active: true,
                            dirty: true,
                            roi: None,
                        };
                        let sample_luma = match pipe.crop_region_to_bgra("probe", sample_region, false) {
                            Ok(Some((_, _, luma, _, _))) => luma,
                            _ => 0.25,
                        };
                        return Ok(DxgiProbeResult {
                            backend: "DXGI Desktop Duplication".to_string(),
                            adapter_name: pipe.adapter_name,
                            monitor_width: pipe.mon_w,
                            monitor_height: pipe.mon_h,
                            sample_luma,
                        });
                    }
                }
                unsafe {
                    let _ = pipe.duplication.ReleaseFrame();
                }
            }
            Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => continue,
            Err(e) => return Err(format!("AcquireNextFrame error: {e:?}")),
        }
    }

    // Even if screen had zero dirty updates during 600ms, DXGI initialized cleanly.
    Ok(DxgiProbeResult {
        backend: "DXGI Desktop Duplication".to_string(),
        adapter_name: pipe.adapter_name,
        monitor_width: pipe.mon_w,
        monitor_height: pipe.mon_h,
        sample_luma: 0.25,
    })
}

/// Collects monitor-local dirty and move destination rects from the currently acquired DXGI frame.
/// Returns `None` if metadata is unavailable or querying fails (caller should treat whole frame as dirty).
fn collect_dxgi_updated_rects(
    pipe: &mut DxgiPipeline,
    total_metadata_bytes: u32,
) -> Option<Vec<(i32, i32, i32, i32)>> {
    if total_metadata_bytes == 0 {
        return None;
    }
    let mut out = Vec::new();

    let max_moves = (total_metadata_bytes as usize)
        .div_ceil(std::mem::size_of::<DXGI_OUTDUPL_MOVE_RECT>().max(1));
    pipe.move_rects_buf
        .resize(max_moves.max(1), DXGI_OUTDUPL_MOVE_RECT::default());
    let mut move_bytes_req = 0u32;
    let move_res = unsafe {
        pipe.duplication.GetFrameMoveRects(
            (pipe.move_rects_buf.len() * std::mem::size_of::<DXGI_OUTDUPL_MOVE_RECT>()) as u32,
            pipe.move_rects_buf.as_mut_ptr(),
            &mut move_bytes_req,
        )
    };
    if move_res.is_err() {
        return None;
    }
    let move_count =
        (move_bytes_req as usize) / std::mem::size_of::<DXGI_OUTDUPL_MOVE_RECT>().max(1);
    for mv in &pipe.move_rects_buf[..move_count.min(pipe.move_rects_buf.len())] {
        let dr = mv.DestinationRect;
        out.push((dr.left, dr.top, dr.right, dr.bottom));
    }

    let max_dirty = (total_metadata_bytes as usize).div_ceil(std::mem::size_of::<RECT>().max(1));
    pipe.dirty_rects_buf
        .resize(max_dirty.max(1), RECT::default());
    let mut dirty_bytes_req = 0u32;
    let dirty_res = unsafe {
        pipe.duplication.GetFrameDirtyRects(
            (pipe.dirty_rects_buf.len() * std::mem::size_of::<RECT>()) as u32,
            pipe.dirty_rects_buf.as_mut_ptr(),
            &mut dirty_bytes_req,
        )
    };
    if dirty_res.is_err() {
        return None;
    }
    let dirty_count = (dirty_bytes_req as usize) / std::mem::size_of::<RECT>().max(1);
    for r in &pipe.dirty_rects_buf[..dirty_count.min(pipe.dirty_rects_buf.len())] {
        out.push((r.left, r.top, r.right, r.bottom));
    }

    Some(out)
}

/// Spawns the shared background capture thread feeding all active Liquid Glass windows.
pub fn spawn_capture_thread(store: Arc<BackdropStore>, app: AppHandle) {
    thread::Builder::new()
        .name("dxgi-liquid-glass".to_string())
        .spawn(move || {
            let mut pipeline: Option<DxgiPipeline> = None;
            let mut last_init_attempt = Instant::now() - Duration::from_secs(10);
            let mut last_desktop_publish = Instant::now() - Duration::from_secs(1);
            let mut last_secondary_publish = Instant::now() - Duration::from_secs(1);
            let mut desktop_dirty_pending = false;
            let mut pending_all_windows = false;
            let mut pending_touched_windows: HashSet<String> = HashSet::new();
            let mut empty_since: Option<Instant> = None;

            loop {
                if store.is_solid_mode() {
                    if pipeline.is_some() {
                        pipeline = None;
                    }
                    store.clear_frames();
                    desktop_dirty_pending = false;
                    pending_all_windows = false;
                    pending_touched_windows.clear();
                    store.wait_for_wake(Duration::from_secs(2));
                    continue;
                }

                if store.take_reload_requested() {
                    pipeline = None;
                    desktop_dirty_pending = false;
                    pending_all_windows = false;
                    pending_touched_windows.clear();
                    last_init_attempt = Instant::now() - Duration::from_secs(10);
                }

                let active_regions = store.active_regions_snapshot();
                if active_regions.is_empty() {
                    let started = *empty_since.get_or_insert_with(Instant::now);
                    if started.elapsed() >= Duration::from_secs(5) {
                        if let Some(pipe) = pipeline.as_mut() {
                            pipe.staging_cache.clear();
                            pipe.recycled_bufs.clear();
                        }
                    }
                    desktop_dirty_pending = false;
                    pending_all_windows = false;
                    pending_touched_windows.clear();
                    store.wait_for_wake(Duration::from_millis(250));
                    continue;
                }
                empty_since = None;

                let power_saver = store.is_power_saver();
                let min_interval = if power_saver {
                    Duration::from_millis(66)
                } else {
                    Duration::from_millis(33)
                };

                if pipeline.is_none() && last_init_attempt.elapsed() >= Duration::from_millis(500) {
                    last_init_attempt = Instant::now();
                    match init_dxgi_primary() {
                        Ok(pipe) => {
                            if store.is_solid_mode() {
                                drop(pipe);
                                store.clear_frames();
                                continue;
                            }
                            store.set_backend_info(
                                "DXGI Desktop Duplication",
                                &pipe.adapter_name,
                                pipe.mon_w,
                                pipe.mon_h,
                            );
                            store.mark_all_active_dirty();
                            pipeline = Some(pipe);
                        }
                        Err(_) => {
                            if store.is_solid_mode() {
                                continue;
                            }
                            let mon_w = unsafe { GetSystemMetrics(SM_CXSCREEN).max(1) as u32 };
                            let mon_h = unsafe { GetSystemMetrics(SM_CYSCREEN).max(1) as u32 };
                            store.set_backend_info(
                                "GDI BitBlt Fallback",
                                "System Display",
                                mon_w,
                                mon_h,
                            );
                        }
                    }
                }

                if let Some(pipe) = pipeline.as_mut() {
                    pipe.staging_cache
                        .retain(|id, _| active_regions.iter().any(|(aid, _)| aid == id));
                    pipe.recycled_bufs
                        .retain(|id, _| active_regions.iter().any(|(aid, _)| aid == id));

                    let has_dirty_region = active_regions.iter().any(|(_, r)| r.dirty);
                    let acquire_timeout_ms =
                        if !pipe.has_initial_frame || desktop_dirty_pending || has_dirty_region {
                            16
                        } else {
                            180
                        };

                    let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
                    let mut resource = None;
                    let acquire_res = unsafe {
                        pipe.duplication.AcquireNextFrame(
                            acquire_timeout_ms,
                            &mut frame_info,
                            &mut resource,
                        )
                    };

                    let mut captured_new_desktop = false;
                    let mut should_drop_pipeline = false;
                    let mut need_gdi_bootstrap = false;

                    match acquire_res {
                        Ok(()) => {
                            let has_desktop_update =
                                frame_info.LastPresentTime != 0 || frame_info.AccumulatedFrames > 0;
                            if has_desktop_update {
                                if let Some(res_obj) = resource {
                                    if let Ok(acquired_tex) = res_obj.cast::<ID3D11Texture2D>() {
                                        if !pipe.has_initial_frame {
                                            unsafe {
                                                pipe.context
                                                    .CopyResource(&pipe.desktop_tex, &acquired_tex);
                                            }
                                            pipe.has_initial_frame = true;
                                            pipe.desktop_tex_stale = false;
                                            pending_all_windows = true;
                                            captured_new_desktop = true;
                                        } else {
                                            let updated_rects = collect_dxgi_updated_rects(
                                                pipe,
                                                frame_info.TotalMetadataBufferSize,
                                            );
                                            match updated_rects {
                                                None => {
                                                    unsafe {
                                                        pipe.context.CopyResource(
                                                            &pipe.desktop_tex,
                                                            &acquired_tex,
                                                        );
                                                    }
                                                    pipe.desktop_tex_stale = false;
                                                    pending_all_windows = true;
                                                    captured_new_desktop = true;
                                                }
                                                Some(rects) => {
                                                    let mut any_touched = false;
                                                    for (window_id, region) in &active_regions {
                                                        let (eff_region, _) =
                                                            compute_effective_capture_rect(*region);
                                                        if let Some(clamped) =
                                                            clamp_region_to_monitor(
                                                                eff_region,
                                                                pipe.mon_x,
                                                                pipe.mon_y,
                                                                pipe.mon_w,
                                                                pipe.mon_h,
                                                            )
                                                        {
                                                            if region_intersects_any_rect(
                                                                clamped, &rects,
                                                            ) {
                                                                any_touched = true;
                                                                pending_touched_windows
                                                                    .insert(window_id.clone());
                                                            }
                                                        }
                                                    }
                                                    if any_touched {
                                                        unsafe {
                                                            pipe.context.CopyResource(
                                                                &pipe.desktop_tex,
                                                                &acquired_tex,
                                                            );
                                                        }
                                                        pipe.desktop_tex_stale = false;
                                                        captured_new_desktop = true;
                                                    } else {
                                                        pipe.desktop_tex_stale = true;
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            } else if !pipe.has_initial_frame {
                                // Cursor-only frame before any real desktop present holds a black
                                // texture — release immediately and bootstrap via one-shot GDI.
                                need_gdi_bootstrap = true;
                            }
                            unsafe {
                                let _ = pipe.duplication.ReleaseFrame();
                            }
                        }
                        Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => {
                            // Idle desktop: if DXGI hasn't delivered its first frame yet, satisfy
                            // dirty regions via one-shot GDI BitBlt so overlays never stall black.
                            if !pipe.has_initial_frame {
                                need_gdi_bootstrap = true;
                            }
                        }
                        Err(e)
                            if e.code() == DXGI_ERROR_ACCESS_LOST
                                || e.code() == DXGI_ERROR_INVALID_CALL =>
                        {
                            should_drop_pipeline = true;
                        }
                        Err(_) => {
                            should_drop_pipeline = true;
                        }
                    }

                    if should_drop_pipeline {
                        pipeline = None;
                        desktop_dirty_pending = false;
                        pending_all_windows = false;
                        pending_touched_windows.clear();
                        thread::sleep(Duration::from_millis(250));
                        continue;
                    }

                    if need_gdi_bootstrap && !pipe.has_initial_frame {
                        for (window_id, region) in &active_regions {
                            if region.dirty {
                                if let Some((w, h, luma, roi_norm, payload)) =
                                    gdi_capture_region(*region, power_saver)
                                {
                                    let (seq, _) = store.publish_frame_in_place(
                                        window_id, w, h, luma, roi_norm, payload,
                                    );
                                    store.clear_dirty(window_id);
                                    if seq > 0 {
                                        let _ = app.emit_to(window_id, "backdrop:ready", seq);
                                    }
                                }
                            }
                        }
                    }

                    if captured_new_desktop {
                        desktop_dirty_pending = true;
                    }

                    let should_publish_desktop =
                        desktop_dirty_pending && last_desktop_publish.elapsed() >= min_interval;
                    let should_publish_secondary =
                        last_secondary_publish.elapsed() >= min_interval;
                    let mut published_any_desktop = false;
                    let mut published_any_secondary = false;

                    if pipe.has_initial_frame {
                        for (window_id, region) in &active_regions {
                            let (eff_region, _) = compute_effective_capture_rect(*region);
                            let inside_primary = eff_region.x >= pipe.mon_x
                                && eff_region.y >= pipe.mon_y
                                && eff_region.x.saturating_add(eff_region.w as i32)
                                    <= pipe.mon_x.saturating_add(pipe.mon_w as i32)
                                && eff_region.y.saturating_add(eff_region.h as i32)
                                    <= pipe.mon_y.saturating_add(pipe.mon_h as i32);

                            if !inside_primary {
                                // Secondary-monitor or straddling region: capture via virtual-screen GDI BitBlt.
                                if should_publish_secondary || region.dirty {
                                    if let Some((w, h, luma, roi_norm, payload)) =
                                        gdi_capture_region(*region, power_saver)
                                    {
                                        let (seq, _) = store.publish_frame_in_place(
                                            window_id, w, h, luma, roi_norm, payload,
                                        );
                                        store.clear_dirty(window_id);
                                        if seq > 0 {
                                            let _ = app.emit_to(window_id, "backdrop:ready", seq);
                                        }
                                        published_any_secondary = true;
                                    }
                                }
                                continue;
                            }

                            let touched_this_window = should_publish_desktop
                                && (pending_all_windows
                                    || pending_touched_windows.contains(window_id));

                            if region.dirty && pipe.desktop_tex_stale && !touched_this_window {
                                // Avoid serving stale desktop_tex when a window just moved/expanded
                                // after off-region dirty frames were skipped.
                                if let Some((w, h, luma, roi_norm, payload)) =
                                    gdi_capture_region(*region, power_saver)
                                {
                                    let (seq, _) = store.publish_frame_in_place(
                                        window_id, w, h, luma, roi_norm, payload,
                                    );
                                    store.clear_dirty(window_id);
                                    if seq > 0 {
                                        let _ = app.emit_to(window_id, "backdrop:ready", seq);
                                    }
                                }
                                continue;
                            }

                            if touched_this_window || region.dirty {
                                match pipe.crop_region_to_bgra(window_id, *region, power_saver) {
                                    Ok(Some((w, h, luma, roi_norm, payload))) => {
                                        let (seq, recycled) = store.publish_frame_in_place(
                                            window_id, w, h, luma, roi_norm, payload,
                                        );
                                        if let Some(buf) = recycled {
                                            pipe.recycled_bufs.insert(window_id.clone(), buf);
                                        }
                                        store.clear_dirty(window_id);
                                        if seq > 0 {
                                            let _ = app.emit_to(window_id, "backdrop:ready", seq);
                                        }
                                        if should_publish_desktop {
                                            published_any_desktop = true;
                                        }
                                    }
                                    Ok(None) => {}
                                    Err(_) => {
                                        pipeline = None;
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    if published_any_secondary {
                        last_secondary_publish = Instant::now();
                    }
                    if should_publish_desktop && (published_any_desktop || pipeline.is_some()) {
                        desktop_dirty_pending = false;
                        pending_all_windows = false;
                        pending_touched_windows.clear();
                        last_desktop_publish = Instant::now();
                    }
                } else {
                    // Fallback GDI BitBlt path
                    for (window_id, region) in &active_regions {
                        if let Some((w, h, luma, roi_norm, payload)) =
                            gdi_capture_region(*region, power_saver)
                        {
                            let (seq, _) = store.publish_frame_in_place(
                                window_id, w, h, luma, roi_norm, payload,
                            );
                            store.clear_dirty(window_id);
                            if seq > 0 {
                                let _ = app.emit_to(window_id, "backdrop:ready", seq);
                            }
                        }
                    }
                    thread::sleep(min_interval);
                }
            }
        })
        .expect("Failed to spawn DXGI capture thread");
}
