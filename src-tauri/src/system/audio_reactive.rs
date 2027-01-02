use super::audio::{clamp_volume, create_device_enumerator, query_default_device_id};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};
use windows::core::GUID;
use windows::Win32::Media::Audio::Endpoints::IAudioMeterInformation;
use windows::Win32::Media::Audio::{
    eConsole, eRender, IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator,
    AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK,
    WAVEFORMATEX, WAVEFORMATEXTENSIBLE, WAVE_FORMAT_PCM,
};
use windows::Win32::Media::KernelStreaming::{KSDATAFORMAT_SUBTYPE_PCM, WAVE_FORMAT_EXTENSIBLE};
use windows::Win32::System::Com::{
    CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
};

const WAVE_FORMAT_IEEE_FLOAT_TAG: u16 = 3;
const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT_GUID: GUID =
    GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);
const DEVICE_ID_VERIFY_INTERVAL_MS: u64 = 2000;
const SILENT_LOOPBACK_FALLBACK_TICKS: u32 = 6;
const METER_ACTIVE_PEAK_THRESHOLD: f32 = 0.008;

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AudioReactiveSample {
    pub level: f32,
    pub beat: f32,
    pub left: f32,
    pub right: f32,
    pub bass: f32,
    pub mid: f32,
    pub treble: f32,
    pub bands: [f32; 8],
}

impl AudioReactiveSample {
    pub const ZERO: Self = Self {
        level: 0.0,
        beat: 0.0,
        left: 0.0,
        right: 0.0,
        bass: 0.0,
        mid: 0.0,
        treble: 0.0,
        bands: [0.0; 8],
    };
}

/// Pure-Rust 256-point Radix-2 Cooley-Tukey FFT with Hann window.
/// Returns the 128-bin normalized magnitude spectrum (`0..128`).
pub fn compute_fft_256(input: &[f32; 256]) -> [f32; 128] {
    const N: usize = 256;
    const HALF: usize = N / 2;

    let mut re = [0.0_f32; N];
    let mut im = [0.0_f32; N];

    let two_pi_over_nm1 = std::f32::consts::TAU / ((N - 1) as f32);
    for i in 0..N {
        let w = 0.5 * (1.0 - (two_pi_over_nm1 * i as f32).cos());
        let s = if input[i].is_finite() { input[i] } else { 0.0 };
        re[i] = s * w;
    }

    // Bit-reversal permutation
    let mut j = 0usize;
    for i in 1..N {
        let mut bit = N >> 1;
        while (j & bit) != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }

    // Iterative Cooley-Tukey butterflies
    let mut len = 2usize;
    while len <= N {
        let half_len = len >> 1;
        let angle = -std::f32::consts::TAU / (len as f32);
        let w_len_re = angle.cos();
        let w_len_im = angle.sin();

        let mut start = 0usize;
        while start < N {
            let mut cur_re = 1.0_f32;
            let mut cur_im = 0.0_f32;
            for k in 0..half_len {
                let u_idx = start + k;
                let v_idx = u_idx + half_len;

                let u_re = re[u_idx];
                let u_im = im[u_idx];
                let v_re = re[v_idx] * cur_re - im[v_idx] * cur_im;
                let v_im = re[v_idx] * cur_im + im[v_idx] * cur_re;

                re[u_idx] = u_re + v_re;
                im[u_idx] = u_im + v_im;
                re[v_idx] = u_re - v_re;
                im[v_idx] = u_im - v_im;

                let next_re = cur_re * w_len_re - cur_im * w_len_im;
                let next_im = cur_re * w_len_im + cur_im * w_len_re;
                cur_re = next_re;
                cur_im = next_im;
            }
            start += len;
        }
        len <<= 1;
    }

    // Compensate for 256-pt FFT and Hann window coherent gain (0.5): 2 / (N * 0.5) = 1 / 64.
    let norm = 1.0_f32 / 64.0_f32;
    let mut mags = [0.0_f32; HALF];
    for i in 0..HALF {
        let mag = (re[i] * re[i] + im[i] * im[i]).sqrt() * norm;
        mags[i] = if mag.is_finite() { mag } else { 0.0 };
    }
    mags
}

#[derive(Debug, Clone, Copy, Default)]
pub struct FftSpectrumAnalyzer {
    bands: [f32; 8],
    bass: f32,
    mid: f32,
    treble: f32,
}

impl FftSpectrumAnalyzer {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reset(&mut self) {
        *self = Self::default();
    }

    fn band_energy(mags: &[f32; 128], bin_hz: f32, f_low: f32, f_high: f32) -> f32 {
        let lo = ((f_low / bin_hz).floor() as isize).clamp(1, 127) as usize;
        let hi = ((f_high / bin_hz).ceil() as isize).clamp(lo as isize, 127) as usize;
        let mut peak = 0.0_f32;
        let mut sum_sq = 0.0_f32;
        let count = (hi - lo + 1) as f32;
        for &m in &mags[lo..=hi] {
            if m > peak {
                peak = m;
            }
            sum_sq += m * m;
        }
        let rms = (sum_sq / count).sqrt();
        let combined = peak * 0.7 + rms * 0.3;
        // Mild perceptual boost so real music fills the visualizer without clipping loud tones.
        if combined <= 1e-5 {
            0.0
        } else {
            (combined * 1.35).sqrt().clamp(0.0, 1.0)
        }
    }

    /// Computes smoothed 8-band logarithmic spectrum and `(bass, mid, treble)` levels from mono PCM.
    pub fn analyze(
        &mut self,
        samples: &[f32],
        sample_rate: f32,
        dt_sec: f32,
    ) -> ([f32; 8], f32, f32, f32) {
        let mut buf = [0.0_f32; 256];
        if samples.len() >= 256 {
            buf.copy_from_slice(&samples[samples.len() - 256..]);
        } else if !samples.is_empty() {
            let offset = 256 - samples.len();
            buf[offset..].copy_from_slice(samples);
        }

        let sr = if sample_rate.is_finite() && sample_rate > 1000.0 {
            sample_rate
        } else {
            48_000.0
        };
        let dt = if dt_sec.is_finite() {
            dt_sec.clamp(0.001, 0.25)
        } else {
            1.0 / 35.0
        };
        let frames = dt * 35.0;

        let mags = compute_fft_256(&buf);
        let bin_hz = sr / 256.0;
        let f_min = 20.0_f32;
        let f_max = 16_000.0_f32.min(sr * 0.48).max(f_min * 2.0);
        let ratio = f_max / f_min;

        let smooth = |prev: f32, target: f32| -> f32 {
            let coeff = if target > prev { 0.62_f32 } else { 0.22_f32 };
            let alpha = 1.0 - (1.0 - coeff).powf(frames);
            let next = (prev + (target - prev) * alpha).clamp(0.0, 1.0);
            if next < 0.002 { 0.0 } else { next }
        };

        for (b, band) in self.bands.iter_mut().enumerate() {
            let lo = f_min * ratio.powf(b as f32 / 8.0);
            let hi = f_min * ratio.powf((b + 1) as f32 / 8.0);
            let target = Self::band_energy(&mags, bin_hz, lo, hi);
            *band = smooth(*band, target);
        }

        let raw_bass = Self::band_energy(&mags, bin_hz, 20.0, 250.0);
        let raw_mid = Self::band_energy(&mags, bin_hz, 250.0, 2_000.0);
        let raw_treble = Self::band_energy(&mags, bin_hz, 2_000.0, f_max);

        self.bass = smooth(self.bass, raw_bass);
        self.mid = smooth(self.mid, raw_mid);
        self.treble = smooth(self.treble, raw_treble);

        (self.bands, self.bass, self.mid, self.treble)
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct AudioBeatTracker {
    level: f32,
    avg_energy: f32,
    beat: f32,
    left: f32,
    right: f32,
}

impl AudioBeatTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reset(&mut self) {
        *self = Self::default();
    }

    pub fn update(&mut self, peak: f32, left: f32, right: f32, dt_sec: f32) -> AudioReactiveSample {
        self.update_with_spectrum(peak, left, right, 0.0, 0.0, 0.0, [0.0; 8], dt_sec)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_with_spectrum(
        &mut self,
        peak: f32,
        left: f32,
        right: f32,
        bass: f32,
        mid: f32,
        treble: f32,
        bands: [f32; 8],
        dt_sec: f32,
    ) -> AudioReactiveSample {
        let p = clamp_volume(peak);
        let l = clamp_volume(left);
        let r = clamp_volume(right);
        let b_norm = clamp_volume(bass);
        let m_norm = clamp_volume(mid);
        let t_norm = clamp_volume(treble);
        let dt = if dt_sec.is_finite() {
            dt_sec.clamp(0.001, 0.25)
        } else {
            1.0 / 35.0
        };
        let frames = dt * 35.0;

        let lvl_coeff = if p > self.level { 0.55_f32 } else { 0.16_f32 };
        let lvl_alpha = 1.0 - (1.0 - lvl_coeff).powf(frames);
        self.level = (self.level + (p - self.level) * lvl_alpha).clamp(0.0, 1.0);

        let beat_energy = if b_norm > 0.0 {
            (b_norm * 0.65 + p * 0.35).clamp(0.0, 1.0)
        } else {
            p
        };
        let avg_alpha = 1.0 - (1.0 - 0.08_f32).powf(frames);
        self.avg_energy =
            (self.avg_energy + (beat_energy - self.avg_energy) * avg_alpha).clamp(0.0, 1.0);

        let flux = (beat_energy - self.avg_energy * 1.10).max(0.0);
        let raw_beat = (flux * 3.8).clamp(0.0, 1.0);
        let beat_decay = 0.72_f32.powf(frames);
        self.beat = (self.beat * beat_decay).max(raw_beat).clamp(0.0, 1.0);

        let l_coeff = if l > self.left { 0.58_f32 } else { 0.20_f32 };
        let r_coeff = if r > self.right { 0.58_f32 } else { 0.20_f32 };
        self.left =
            (self.left + (l - self.left) * (1.0 - (1.0 - l_coeff).powf(frames))).clamp(0.0, 1.0);
        self.right =
            (self.right + (r - self.right) * (1.0 - (1.0 - r_coeff).powf(frames))).clamp(0.0, 1.0);

        AudioReactiveSample {
            level: self.level,
            beat: self.beat,
            left: self.left,
            right: self.right,
            bass: b_norm,
            mid: m_norm,
            treble: t_norm,
            bands,
        }
    }
}

/// Pure helper determining whether the reactive audio worker must drop and reacquire
/// its WASAPI endpoint due to a generation bump or default-device ID change.
pub fn should_reacquire_reactive_device(
    current_gen: u64,
    last_seen_gen: u64,
    cached_id: Option<&str>,
    current_id: Option<&str>,
) -> bool {
    if current_gen != last_seen_gen {
        return true;
    }
    match (cached_id, current_id) {
        (Some(a), Some(b)) => !a.eq_ignore_ascii_case(b),
        (None, Some(_)) | (Some(_), None) => true,
        (None, None) => false,
    }
}

/// Pure helper determining whether a stalled silent WASAPI loopback capture should
/// fall back to `IAudioMeterInformation` peak metering for the current endpoint.
pub fn should_fallback_to_meter(silent_loopback_ticks: u32, meter_peak: f32) -> bool {
    silent_loopback_ticks >= SILENT_LOOPBACK_FALLBACK_TICKS
        && meter_peak.is_finite()
        && meter_peak >= METER_ACTIVE_PEAK_THRESHOLD
}

unsafe fn acquire_audio_meter(
    enumerator_opt: &mut Option<IMMDeviceEnumerator>,
) -> windows::core::Result<(IAudioMeterInformation, Option<String>)> {
    if enumerator_opt.is_none() {
        *enumerator_opt = Some(create_device_enumerator()?);
    }
    let enumerator = enumerator_opt.as_ref().unwrap();
    let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?;
    let dev_id = device.GetId().ok().and_then(|pw| {
        let s = pw.to_string().ok();
        CoTaskMemFree(Some(pw.0 as _));
        s
    });
    let meter: IAudioMeterInformation = device.Activate(CLSCTX_ALL, None)?;
    Ok((meter, dev_id))
}

unsafe fn read_audio_meter_peaks(
    meter: &IAudioMeterInformation,
) -> windows::core::Result<(f32, f32, f32)> {
    let peak = clamp_volume(meter.GetPeakValue()?);
    let ch_count = meter.GetMeteringChannelCount().unwrap_or(1);
    if ch_count >= 2 {
        let mut peaks = [0.0_f32; 2];
        if meter.GetChannelsPeakValues(&mut peaks).is_ok() {
            return Ok((peak, clamp_volume(peaks[0]), clamp_volume(peaks[1])));
        }
    }
    Ok((peak, peak, peak))
}

#[derive(Clone, Copy)]
enum LoopbackSampleKind {
    Float32,
    Pcm16,
    Pcm24,
    Pcm32,
}

struct LoopbackCapture {
    client: IAudioClient,
    capture: IAudioCaptureClient,
    kind: LoopbackSampleKind,
    channels: usize,
    sample_rate: f32,
    block_align: usize,
}

impl Drop for LoopbackCapture {
    fn drop(&mut self) {
        unsafe {
            let _ = self.client.Stop();
        }
    }
}

unsafe fn parse_loopback_format(
    pwfx: *const WAVEFORMATEX,
) -> Option<(LoopbackSampleKind, usize, f32, usize)> {
    if pwfx.is_null() {
        return None;
    }
    let tag = std::ptr::addr_of!((*pwfx).wFormatTag).read_unaligned();
    let channels = std::ptr::addr_of!((*pwfx).nChannels).read_unaligned() as usize;
    let sample_rate = std::ptr::addr_of!((*pwfx).nSamplesPerSec).read_unaligned() as f32;
    let bits = std::ptr::addr_of!((*pwfx).wBitsPerSample).read_unaligned();
    let block_align = std::ptr::addr_of!((*pwfx).nBlockAlign).read_unaligned() as usize;

    if channels == 0 || block_align == 0 || sample_rate <= 0.0 {
        return None;
    }

    let kind = if tag == WAVE_FORMAT_IEEE_FLOAT_TAG && bits == 32 {
        LoopbackSampleKind::Float32
    } else if tag == WAVE_FORMAT_PCM as u16 && bits == 16 {
        LoopbackSampleKind::Pcm16
    } else if tag == WAVE_FORMAT_PCM as u16 && bits == 24 {
        LoopbackSampleKind::Pcm24
    } else if tag == WAVE_FORMAT_PCM as u16 && bits == 32 {
        LoopbackSampleKind::Pcm32
    } else if tag == WAVE_FORMAT_EXTENSIBLE as u16 {
        let cb_size = std::ptr::addr_of!((*pwfx).cbSize).read_unaligned();
        if (cb_size as usize) < 22 {
            return None;
        }
        let ext = pwfx as *const WAVEFORMATEXTENSIBLE;
        let sub_format = std::ptr::addr_of!((*ext).SubFormat).read_unaligned();
        if sub_format == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT_GUID && bits == 32 {
            LoopbackSampleKind::Float32
        } else if sub_format == KSDATAFORMAT_SUBTYPE_PCM && bits == 16 {
            LoopbackSampleKind::Pcm16
        } else if sub_format == KSDATAFORMAT_SUBTYPE_PCM && bits == 24 {
            LoopbackSampleKind::Pcm24
        } else if sub_format == KSDATAFORMAT_SUBTYPE_PCM && bits == 32 {
            LoopbackSampleKind::Pcm32
        } else {
            return None;
        }
    } else {
        return None;
    };

    Some((kind, channels, sample_rate, block_align))
}

unsafe fn acquire_loopback_capture(
    enumerator_opt: &mut Option<IMMDeviceEnumerator>,
) -> windows::core::Result<(LoopbackCapture, Option<String>)> {
    if enumerator_opt.is_none() {
        *enumerator_opt = Some(create_device_enumerator()?);
    }
    let enumerator = enumerator_opt.as_ref().unwrap();
    let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?;
    let dev_id = device.GetId().ok().and_then(|pw| {
        let s = pw.to_string().ok();
        CoTaskMemFree(Some(pw.0 as _));
        s
    });
    let client: IAudioClient = device.Activate(CLSCTX_ALL, None)?;
    let pwfx = client.GetMixFormat()?;
    let parsed = parse_loopback_format(pwfx);
    let Some((kind, channels, sample_rate, block_align)) = parsed else {
        CoTaskMemFree(Some(pwfx as _));
        return Err(windows::core::Error::from_hresult(
            windows::Win32::Foundation::E_FAIL,
        ));
    };

    // 100ms shared loopback buffer
    let init_res = client.Initialize(
        AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_LOOPBACK,
        1_000_000,
        0,
        pwfx,
        None,
    );
    CoTaskMemFree(Some(pwfx as _));
    init_res?;

    let capture: IAudioCaptureClient = client.GetService()?;
    client.Start()?;
    Ok((
        LoopbackCapture {
            client,
            capture,
            kind,
            channels,
            sample_rate,
            block_align,
        },
        dev_id,
    ))
}

fn decode_sample(frame_ptr: *const u8, ch: usize, kind: LoopbackSampleKind) -> f32 {
    unsafe {
        match kind {
            LoopbackSampleKind::Float32 => {
                let ptr = frame_ptr.add(ch * 4) as *const f32;
                let s = ptr.read_unaligned();
                if s.is_finite() { s.clamp(-1.0, 1.0) } else { 0.0 }
            }
            LoopbackSampleKind::Pcm16 => {
                let ptr = frame_ptr.add(ch * 2) as *const i16;
                (ptr.read_unaligned() as f32) / 32768.0
            }
            LoopbackSampleKind::Pcm24 => {
                let b0 = *frame_ptr.add(ch * 3) as i32;
                let b1 = *frame_ptr.add(ch * 3 + 1) as i32;
                let b2 = *frame_ptr.add(ch * 3 + 2) as i8 as i32;
                let val = (b2 << 16) | (b1 << 8) | b0;
                (val as f32) / 8_388_608.0
            }
            LoopbackSampleKind::Pcm32 => {
                let ptr = frame_ptr.add(ch * 4) as *const i32;
                (ptr.read_unaligned() as f32) / 2_147_483_648.0
            }
        }
    }
}

struct RingBuffer256 {
    buf: [f32; 256],
    pos: usize,
}

impl RingBuffer256 {
    fn new() -> Self {
        Self {
            buf: [0.0; 256],
            pos: 0,
        }
    }

    fn reset(&mut self) {
        self.buf = [0.0; 256];
        self.pos = 0;
    }

    fn push(&mut self, sample: f32) {
        self.buf[self.pos] = sample;
        self.pos = (self.pos + 1) & 255;
    }

    fn ordered(&self) -> [f32; 256] {
        let mut out = [0.0_f32; 256];
        let first_len = 256 - self.pos;
        out[..first_len].copy_from_slice(&self.buf[self.pos..]);
        out[first_len..].copy_from_slice(&self.buf[..self.pos]);
        out
    }
}

unsafe fn drain_loopback_packets(
    lb: &LoopbackCapture,
    ring: &mut RingBuffer256,
) -> windows::core::Result<(usize, f32, f32, f32)> {
    let mut total_frames = 0usize;
    let mut peak = 0.0_f32;
    let mut left_peak = 0.0_f32;
    let mut right_peak = 0.0_f32;
    let silent_flag = AUDCLNT_BUFFERFLAGS_SILENT.0 as u32;

    loop {
        let next_frames = lb.capture.GetNextPacketSize()?;
        if next_frames == 0 {
            break;
        }
        let mut data_ptr: *mut u8 = std::ptr::null_mut();
        let mut frames_read = 0u32;
        let mut flags = 0u32;
        lb.capture
            .GetBuffer(&mut data_ptr, &mut frames_read, &mut flags, None, None)?;

        let frames = frames_read as usize;
        if (flags & silent_flag) != 0 || data_ptr.is_null() {
            let zeros = frames.min(256);
            for _ in 0..zeros {
                ring.push(0.0);
            }
        } else {
            for f in 0..frames {
                let fp = data_ptr.add(f * lb.block_align);
                let l = decode_sample(fp, 0, lb.kind);
                let r = if lb.channels >= 2 {
                    decode_sample(fp, 1, lb.kind)
                } else {
                    l
                };
                let mono = (l + r) * 0.5;
                ring.push(mono);

                let al = l.abs();
                let ar = r.abs();
                if al > left_peak {
                    left_peak = al;
                }
                if ar > right_peak {
                    right_peak = ar;
                }
                let p = al.max(ar);
                if p > peak {
                    peak = p;
                }
            }
        }

        total_frames += frames;
        lb.capture.ReleaseBuffer(frames_read)?;
    }

    Ok((
        total_frames,
        clamp_volume(peak),
        clamp_volume(left_peak),
        clamp_volume(right_peak),
    ))
}

fn synthetic_bands_from_meter(level: f32, beat: f32) -> ([f32; 8], f32, f32, f32) {
    let weights: [f32; 8] = [0.78, 0.96, 1.0, 0.88, 0.74, 0.60, 0.48, 0.36];
    let mut bands = [0.0_f32; 8];
    for (i, w) in weights.iter().enumerate() {
        let beat_boost = if i < 3 { beat * 0.35 } else { beat * 0.12 };
        bands[i] = (level * w + beat_boost).clamp(0.0, 1.0);
    }
    let bass = (level * 0.92 + beat * 0.38).clamp(0.0, 1.0);
    let mid = (level * 0.78 + beat * 0.15).clamp(0.0, 1.0);
    let treble = (level * 0.46 + beat * 0.08).clamp(0.0, 1.0);
    (bands, bass, mid, treble)
}

/// Dedicated low-CPU WASAPI real-time audio reactive thread (`"lumina-audio-reactive"`).
/// Uses shared-mode WASAPI loopback capture with a 256-point Radix-2 Cooley-Tukey FFT for
/// real 8-band spectrum and bass-weighted beat detection, gracefully falling back to
/// `IAudioMeterInformation` when loopback initialization fails or stalls silently.
///
/// Tracks a monotonic `endpoint_generation` counter (never racing with `core-audio-worker`
/// clearing an `AtomicBool`) and periodically verifies the default device ID when idle.
pub fn spawn_audio_reactive_worker(
    enabled: Arc<AtomicBool>,
    endpoint_generation: Arc<AtomicU64>,
    on_sample: impl Fn(AudioReactiveSample) + Send + 'static,
) {
    let _ = thread::Builder::new()
        .name("lumina-audio-reactive".to_string())
        .spawn(move || unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);

            let mut enumerator_opt: Option<IMMDeviceEnumerator> = None;
            let mut loopback_opt: Option<LoopbackCapture> = None;
            let mut meter_opt: Option<IAudioMeterInformation> = None;
            let mut probe_meter_opt: Option<IAudioMeterInformation> = None;
            let mut active_device_id: Option<String> = None;
            let mut last_seen_gen: u64 = 0;
            let mut last_id_check = Instant::now();
            let mut prefer_meter_for_device = false;
            let mut silent_loopback_ticks = 0u32;

            let mut ring = RingBuffer256::new();
            let mut fft = FftSpectrumAnalyzer::new();
            let mut tracker = AudioBeatTracker::new();
            let mut last_tick = Instant::now();
            let mut was_active = false;
            let mut silent_ticks = 0u32;

            while !crate::window_mgr::overlay::is_app_shutting_down() {
                if !enabled.load(Ordering::Acquire) {
                    if loopback_opt.is_some()
                        || meter_opt.is_some()
                        || probe_meter_opt.is_some()
                    {
                        loopback_opt = None;
                        meter_opt = None;
                        probe_meter_opt = None;
                        active_device_id = None;
                    }
                    if was_active {
                        was_active = false;
                        ring.reset();
                        fft.reset();
                        tracker.reset();
                        on_sample(AudioReactiveSample::ZERO);
                    }
                    silent_ticks = 0;
                    silent_loopback_ticks = 0;
                    prefer_meter_for_device = false;
                    thread::sleep(Duration::from_millis(250));
                    last_tick = Instant::now();
                    continue;
                }

                let cur_gen = endpoint_generation.load(Ordering::Acquire);
                let mut must_reacquire = cur_gen != last_seen_gen;
                if must_reacquire {
                    last_seen_gen = cur_gen;
                    last_id_check = Instant::now();
                } else if !was_active
                    && last_id_check.elapsed().as_millis() as u64 >= DEVICE_ID_VERIFY_INTERVAL_MS
                {
                    last_id_check = Instant::now();
                    if enumerator_opt.is_none() {
                        enumerator_opt = create_device_enumerator().ok();
                    }
                    let current_id = enumerator_opt
                        .as_ref()
                        .and_then(|en| query_default_device_id(en));
                    if should_reacquire_reactive_device(
                        cur_gen,
                        last_seen_gen,
                        active_device_id.as_deref(),
                        current_id.as_deref(),
                    ) {
                        must_reacquire = true;
                    }
                }

                if must_reacquire {
                    loopback_opt = None;
                    meter_opt = None;
                    probe_meter_opt = None;
                    active_device_id = None;
                    prefer_meter_for_device = false;
                    silent_loopback_ticks = 0;
                    silent_ticks = 0;
                    ring.reset();
                    fft.reset();
                }

                if loopback_opt.is_none() && meter_opt.is_none() {
                    if !prefer_meter_for_device {
                        match acquire_loopback_capture(&mut enumerator_opt) {
                            Ok((lb, dev_id)) => {
                                loopback_opt = Some(lb);
                                active_device_id = dev_id;
                                last_id_check = Instant::now();
                            }
                            Err(_) => {
                                if let Ok((m, dev_id)) = acquire_audio_meter(&mut enumerator_opt) {
                                    meter_opt = Some(m);
                                    active_device_id = dev_id;
                                    last_id_check = Instant::now();
                                }
                            }
                        }
                    } else if let Ok((m, dev_id)) = acquire_audio_meter(&mut enumerator_opt) {
                        meter_opt = Some(m);
                        active_device_id = dev_id;
                        last_id_check = Instant::now();
                    }
                }

                let now = Instant::now();
                let dt = now.duration_since(last_tick).as_secs_f32();
                last_tick = now;

                let mut used_loopback = false;
                let mut sample = AudioReactiveSample::ZERO;
                let mut peak = 0.0_f32;

                if let Some(ref lb) = loopback_opt {
                    match drain_loopback_packets(lb, &mut ring) {
                        Ok((frames, p, l, r)) => {
                            used_loopback = true;
                            peak = p;
                            if frames > 0 {
                                silent_ticks = 0;
                                let ordered = ring.ordered();
                                let (bands, bass, mid, treble) =
                                    fft.analyze(&ordered, lb.sample_rate, dt);
                                sample = tracker.update_with_spectrum(
                                    p, l, r, bass, mid, treble, bands, dt,
                                );
                            } else {
                                silent_ticks = silent_ticks.saturating_add(1);
                                if silent_ticks > 2 {
                                    ring.push(0.0);
                                }
                                let ordered = ring.ordered();
                                let (bands, bass, mid, treble) =
                                    fft.analyze(&ordered, lb.sample_rate, dt);
                                sample = tracker.update_with_spectrum(
                                    0.0, 0.0, 0.0, bass, mid, treble, bands, dt,
                                );
                            }

                            if peak < 0.004 {
                                silent_loopback_ticks = silent_loopback_ticks.saturating_add(1);
                                if silent_loopback_ticks >= SILENT_LOOPBACK_FALLBACK_TICKS {
                                    if probe_meter_opt.is_none() {
                                        if let Ok((m, _)) =
                                            acquire_audio_meter(&mut enumerator_opt)
                                        {
                                            probe_meter_opt = Some(m);
                                        }
                                    }
                                    let probe_peak = probe_meter_opt
                                        .as_ref()
                                        .and_then(|m| read_audio_meter_peaks(m).ok())
                                        .map(|(mp, _, _)| mp)
                                        .unwrap_or(0.0);
                                    if should_fallback_to_meter(silent_loopback_ticks, probe_peak) {
                                        prefer_meter_for_device = true;
                                        loopback_opt = None;
                                        meter_opt = probe_meter_opt.take();
                                        used_loopback = false;
                                        silent_loopback_ticks = 0;
                                    }
                                }
                            } else {
                                silent_loopback_ticks = 0;
                            }
                        }
                        Err(_) => {
                            loopback_opt = None;
                            probe_meter_opt = None;
                            if let Ok((m, dev_id)) = acquire_audio_meter(&mut enumerator_opt) {
                                meter_opt = Some(m);
                                active_device_id = dev_id;
                            }
                        }
                    }
                }

                if !used_loopback {
                    let mut read_result = None;
                    if let Some(ref meter) = meter_opt {
                        match read_audio_meter_peaks(meter) {
                            Ok(peaks) => read_result = Some(peaks),
                            Err(_) => {
                                meter_opt = None;
                                if let Ok((fresh_meter, dev_id)) =
                                    acquire_audio_meter(&mut enumerator_opt)
                                {
                                    read_result = read_audio_meter_peaks(&fresh_meter).ok();
                                    meter_opt = Some(fresh_meter);
                                    active_device_id = dev_id;
                                }
                            }
                        }
                    }
                    let (p, l, r) = read_result.unwrap_or((0.0, 0.0, 0.0));
                    peak = p;
                    let base = tracker.update(p, l, r, dt);
                    let (bands, bass, mid, treble) =
                        synthetic_bands_from_meter(base.level, base.beat);
                    sample = AudioReactiveSample {
                        level: base.level,
                        beat: base.beat,
                        left: base.left,
                        right: base.right,
                        bass,
                        mid,
                        treble,
                        bands,
                    };
                }

                if peak < 0.004 && sample.level < 0.004 && sample.beat < 0.004 && sample.bass < 0.004
                {
                    if was_active {
                        was_active = false;
                        ring.reset();
                        fft.reset();
                        tracker.reset();
                        on_sample(AudioReactiveSample::ZERO);
                    }
                    thread::sleep(Duration::from_millis(140));
                } else {
                    was_active = true;
                    on_sample(sample);
                    thread::sleep(Duration::from_millis(28));
                }
            }

            drop(loopback_opt);
            drop(meter_opt);
            drop(probe_meter_opt);
            drop(enumerator_opt);
            CoUninitialize();
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audio_beat_tracker_handles_silence_spike_and_sustained_tone() {
        let mut tracker = AudioBeatTracker::new();
        for _ in 0..10 {
            let s = tracker.update(0.0, 0.0, 0.0, 1.0 / 35.0);
            assert_eq!(s, AudioReactiveSample::ZERO);
        }

        let spike = tracker.update(0.8, 0.85, 0.75, 1.0 / 35.0);
        assert!(spike.level > 0.3, "spike should raise level: {}", spike.level);
        assert!(spike.beat > 0.5, "sudden spike should raise beat: {}", spike.beat);
        assert!(spike.left > spike.right);

        // Sustained constant tone settles avg_energy and lets beat decay down smoothly
        let mut last = spike;
        for _ in 0..80 {
            last = tracker.update(0.5, 0.5, 0.5, 1.0 / 35.0);
        }
        assert!(
            (last.level - 0.5).abs() < 0.05,
            "sustained level should track steady input: {}",
            last.level
        );
        assert!(
            last.beat < 0.05,
            "sustained constant tone should settle beat down: {}",
            last.beat
        );
    }

    #[test]
    fn fft_256_and_spectrum_analyzer_separate_silence_bass_and_treble() {
        let silence = [0.0_f32; 256];
        let mags_silence = compute_fft_256(&silence);
        assert!(mags_silence.iter().all(|&m| m == 0.0));

        let mut analyzer = FftSpectrumAnalyzer::new();
        let (bands_zero, bass_zero, mid_zero, treble_zero) =
            analyzer.analyze(&silence, 48_000.0, 1.0 / 35.0);
        assert_eq!(bands_zero, [0.0; 8]);
        assert_eq!(bass_zero, 0.0);
        assert_eq!(mid_zero, 0.0);
        assert_eq!(treble_zero, 0.0);

        let sr = 48_000.0_f32;
        let mut low_sine = [0.0_f32; 256];
        for (i, s) in low_sine.iter_mut().enumerate() {
            *s = (std::f32::consts::TAU * 120.0 * (i as f32) / sr).sin();
        }
        let mut low_analyzer = FftSpectrumAnalyzer::new();
        let (_, bass_low, _, treble_low) = low_analyzer.analyze(&low_sine, sr, 1.0 / 35.0);
        assert!(
            bass_low > treble_low * 3.0 && bass_low > 0.2,
            "expected bass ({bass_low}) >> treble ({treble_low}) for 120 Hz sine"
        );

        let mut high_sine = [0.0_f32; 256];
        for (i, s) in high_sine.iter_mut().enumerate() {
            *s = (std::f32::consts::TAU * 6_000.0 * (i as f32) / sr).sin();
        }
        let mut high_analyzer = FftSpectrumAnalyzer::new();
        let (_, bass_high, _, treble_high) = high_analyzer.analyze(&high_sine, sr, 1.0 / 35.0);
        assert!(
            treble_high > bass_high * 3.0 && treble_high > 0.2,
            "expected treble ({treble_high}) >> bass ({bass_high}) for 6 kHz sine"
        );
    }

    #[test]
    fn reactive_device_reacquire_and_meter_fallback_helpers_work() {
        // Generation bump always reacquires even if device ID appears identical.
        assert!(should_reacquire_reactive_device(2, 1, Some("{dev-1}"), Some("{dev-1}")));
        // Same generation and same ID (case-insensitive) stays cached.
        assert!(!should_reacquire_reactive_device(2, 2, Some("{DEV-1}"), Some("{dev-1}")));
        // Device ID change reacquires even without generation bump.
        assert!(should_reacquire_reactive_device(2, 2, Some("{dev-1}"), Some("{dev-2}")));
        assert!(should_reacquire_reactive_device(2, 2, None, Some("{dev-1}")));
        assert!(should_reacquire_reactive_device(2, 2, Some("{dev-1}"), None));
        assert!(!should_reacquire_reactive_device(2, 2, None, None));

        // Silent loopback fallback triggers only after sustained silence + real meter signal.
        assert!(!should_fallback_to_meter(0, 0.5));
        assert!(!should_fallback_to_meter(5, 0.5));
        assert!(!should_fallback_to_meter(6, 0.002));
        assert!(!should_fallback_to_meter(6, f32::NAN));
        assert!(should_fallback_to_meter(6, 0.008));
        assert!(should_fallback_to_meter(10, 0.25));
    }
}
