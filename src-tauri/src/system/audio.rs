use crate::dock::windows_enum::{friendly_app_name, normalize_app_key, query_process_exe_path};
use serde::Serialize;
use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use windows::core::{implement, Interface, IUnknown, GUID, HRESULT, PCWSTR, PWSTR};
use windows::Win32::Foundation::S_OK;
use windows::Win32::Media::Audio::Endpoints::{IAudioEndpointVolume, IAudioMeterInformation};
use windows::Win32::Media::Audio::{
    eCapture, eCommunications, eConsole, eMultimedia, eRender, AudioSessionStateActive,
    AudioSessionStateExpired, EDataFlow, ERole, IAudioCaptureClient, IAudioClient,
    IAudioSessionControl2, IAudioSessionManager2, IMMDeviceEnumerator, IMMNotificationClient,
    IMMNotificationClient_Impl, ISimpleAudioVolume, MMDeviceEnumerator,
    AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK,
    DEVICE_STATE, DEVICE_STATE_ACTIVE, WAVEFORMATEX, WAVEFORMATEXTENSIBLE, WAVE_FORMAT_PCM,
};
use windows::Win32::Media::KernelStreaming::{KSDATAFORMAT_SUBTYPE_PCM, WAVE_FORMAT_EXTENSIBLE};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
    COINIT_MULTITHREADED, STGM_READ,
};
use windows::Win32::UI::Shell::PropertiesSystem::PROPERTYKEY;

const VT_BSTR: u16 = 8;
const VT_LPWSTR: u16 = 31;
const WAVE_FORMAT_IEEE_FLOAT_TAG: u16 = 3;
const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT_GUID: GUID =
    GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);
const PKEY_DEVICE_FRIENDLY_NAME: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID::from_u128(0xa45c254e_df1c_4efd_8020_67d146a850e0),
    pid: 14,
};
const CLSID_POLICY_CONFIG_CLIENT: GUID =
    GUID::from_u128(0x870af99c_171d_4f9e_af0d_e63df40c2bc9);
const IID_IPOLICY_CONFIG: GUID = GUID::from_u128(0xf8679f50_850a_41cf_9c72_430f290290c8);

#[repr(C)]
struct IPolicyConfigVtbl {
    base__: [usize; 3],
    _unused: [usize; 10],
    set_default_endpoint:
        unsafe extern "system" fn(this: *mut c_void, wsz_device_id: PCWSTR, role: ERole) -> HRESULT,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioState {
    pub volume: f32,
    pub muted: bool,
}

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

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MicState {
    pub muted: bool,
    pub available: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceDto {
    pub id: String,
    pub name: String,
    pub flow: String, // "render" | "capture"
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AudioDevicesMenuDto {
    pub outputs: Vec<AudioDeviceDto>,
    pub inputs: Vec<AudioDeviceDto>,
    pub mic_muted: bool,
    pub mic_available: bool,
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

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppAudioSessionDto {
    pub id: String,
    pub name: String,
    pub volume: f32,
    pub muted: bool,
    pub active: bool,
}

enum AudioCmd {
    Get(mpsc::Sender<Result<AudioState, String>>),
    SetVolume(f32, mpsc::Sender<Result<AudioState, String>>),
    StepVolume(f32, mpsc::Sender<Result<AudioState, String>>),
    SetMute(bool, mpsc::Sender<Result<AudioState, String>>),
    ToggleMute(mpsc::Sender<Result<AudioState, String>>),
    GetAppSessions(mpsc::Sender<Result<Vec<AppAudioSessionDto>, String>>),
    SetAppVolume(
        String,
        f32,
        mpsc::Sender<Result<Vec<AppAudioSessionDto>, String>>,
    ),
    SetAppMute(
        String,
        bool,
        mpsc::Sender<Result<Vec<AppAudioSessionDto>, String>>,
    ),
    GetMicState(mpsc::Sender<MicState>),
    SetMicMute(bool, mpsc::Sender<Result<MicState, String>>),
    ToggleMicMute(mpsc::Sender<Result<MicState, String>>),
    ListAudioDevices(mpsc::Sender<Result<AudioDevicesMenuDto, String>>),
    SetDefaultAudioDevice(String, mpsc::Sender<Result<AudioDevicesMenuDto, String>>),
}

type AudioChangeCallback = Arc<dyn Fn(AudioState) + Send + Sync>;

pub struct AudioController {
    tx: mpsc::Sender<AudioCmd>,
    last_polled: Mutex<Option<AudioState>>,
    on_change: Mutex<Option<AudioChangeCallback>>,
    endpoint_dirty: Arc<AtomicBool>,
}

#[implement(IMMNotificationClient)]
struct AudioNotificationClient {
    dirty: Arc<AtomicBool>,
}

impl IMMNotificationClient_Impl for AudioNotificationClient_Impl {
    fn OnDeviceStateChanged(
        &self,
        _pwstrdeviceid: &PCWSTR,
        _dwnewstate: DEVICE_STATE,
    ) -> windows::core::Result<()> {
        self.dirty.store(true, Ordering::Release);
        Ok(())
    }

    fn OnDeviceAdded(&self, _pwstrdeviceid: &PCWSTR) -> windows::core::Result<()> {
        Ok(())
    }

    fn OnDeviceRemoved(&self, _pwstrdeviceid: &PCWSTR) -> windows::core::Result<()> {
        self.dirty.store(true, Ordering::Release);
        Ok(())
    }

    fn OnDefaultDeviceChanged(
        &self,
        flow: EDataFlow,
        _role: ERole,
        _pwstrdefaultdeviceid: &PCWSTR,
    ) -> windows::core::Result<()> {
        if flow == eRender {
            self.dirty.store(true, Ordering::Release);
        }
        Ok(())
    }

    fn OnPropertyValueChanged(
        &self,
        _pwstrdeviceid: &PCWSTR,
        _key: &PROPERTYKEY,
    ) -> windows::core::Result<()> {
        Ok(())
    }
}

struct CachedEndpoint {
    endpoint: Option<IAudioEndpointVolume>,
    device_id: Option<String>,
    last_id_check: Option<Instant>,
}

impl CachedEndpoint {
    fn empty() -> Self {
        Self {
            endpoint: None,
            device_id: None,
            last_id_check: None,
        }
    }

    fn clear(&mut self) {
        self.endpoint = None;
        self.device_id = None;
        self.last_id_check = None;
    }
}

pub fn should_verify_device_id(
    dirty: bool,
    elapsed_since_check_ms: u64,
    max_id_age_ms: u64,
) -> bool {
    dirty || elapsed_since_check_ms >= max_id_age_ms
}

pub fn should_refresh_endpoint(
    dirty: bool,
    cached_id: Option<&str>,
    current_id: Option<&str>,
    has_endpoint: bool,
) -> bool {
    if !has_endpoint || dirty {
        return true;
    }
    match (cached_id, current_id) {
        (Some(c), Some(cur)) => !c.eq_ignore_ascii_case(cur),
        (None, Some(_)) | (Some(_), None) => true,
        (None, None) => false,
    }
}

unsafe fn pwstr_to_owned_and_free(pw: PWSTR) -> Option<String> {
    if pw.0.is_null() {
        return None;
    }
    let s = pw.to_string().ok();
    CoTaskMemFree(Some(pw.0 as _));
    s.map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

pub fn audio_state_differs(prev: Option<AudioState>, current: AudioState) -> bool {
    match prev {
        None => true,
        Some(p) => (p.volume - current.volume).abs() > 0.005 || p.muted != current.muted,
    }
}

pub fn clamp_volume(v: f32) -> f32 {
    if v.is_nan() {
        0.0
    } else {
        v.clamp(0.0, 1.0)
    }
}

pub fn compute_stepped_volume(current: f32, delta: f32) -> f32 {
    let base = (clamp_volume(current) * 50.0).round() / 50.0;
    if delta.is_nan() {
        base
    } else {
        clamp_volume(base + delta)
    }
}

unsafe fn create_device_enumerator() -> windows::core::Result<IMMDeviceEnumerator> {
    CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
}

unsafe fn query_default_device_id(enumerator: &IMMDeviceEnumerator) -> Option<String> {
    let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole).ok()?;
    let pw = device.GetId().ok()?;
    pwstr_to_owned_and_free(pw)
}

unsafe fn acquire_default_endpoint(
    enumerator: &IMMDeviceEnumerator,
) -> windows::core::Result<(IAudioEndpointVolume, Option<String>)> {
    let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?;
    let device_id = device.GetId().ok().and_then(|pw| pwstr_to_owned_and_free(pw));
    let endpoint: IAudioEndpointVolume = device.Activate(CLSCTX_ALL, None)?;
    Ok((endpoint, device_id))
}

unsafe fn read_audio_state(endpoint: &IAudioEndpointVolume) -> windows::core::Result<AudioState> {
    let volume = clamp_volume(endpoint.GetMasterVolumeLevelScalar()?);
    let muted = endpoint.GetMute()?.as_bool();
    Ok(AudioState { volume, muted })
}

unsafe fn query_mic_endpoint(
    enumerator_opt: &mut Option<IMMDeviceEnumerator>,
) -> Option<IAudioEndpointVolume> {
    if enumerator_opt.is_none() {
        *enumerator_opt = create_device_enumerator().ok();
    }
    let enumerator = enumerator_opt.as_ref()?;
    let device = enumerator.GetDefaultAudioEndpoint(eCapture, eConsole).ok()?;
    device.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None).ok()
}

unsafe fn read_mic_state_with_enumerator(
    enumerator_opt: &mut Option<IMMDeviceEnumerator>,
) -> MicState {
    let Some(ep) = query_mic_endpoint(enumerator_opt) else {
        return MicState {
            muted: false,
            available: false,
        };
    };
    match ep.GetMute() {
        Ok(b) => MicState {
            muted: b.as_bool(),
            available: true,
        },
        Err(_) => MicState {
            muted: false,
            available: false,
        },
    }
}

unsafe fn set_mic_mute_with_enumerator(
    enumerator_opt: &mut Option<IMMDeviceEnumerator>,
    muted: bool,
) -> Result<MicState, String> {
    let ep = query_mic_endpoint(enumerator_opt)
        .ok_or_else(|| "No microphone input device available".to_string())?;
    ep.SetMute(muted, std::ptr::null())
        .map_err(|e| format!("SetMute failed on microphone: {e:?}"))?;
    let actual = ep.GetMute().map(|b| b.as_bool()).unwrap_or(muted);
    Ok(MicState {
        muted: actual,
        available: true,
    })
}

unsafe fn toggle_mic_mute_with_enumerator(
    enumerator_opt: &mut Option<IMMDeviceEnumerator>,
) -> Result<MicState, String> {
    let ep = query_mic_endpoint(enumerator_opt)
        .ok_or_else(|| "No microphone input device available".to_string())?;
    let cur = ep
        .GetMute()
        .map_err(|e| format!("GetMute failed on microphone: {e:?}"))?
        .as_bool();
    let target = !cur;
    ep.SetMute(target, std::ptr::null())
        .map_err(|e| format!("SetMute failed on microphone: {e:?}"))?;
    let actual = ep.GetMute().map(|b| b.as_bool()).unwrap_or(target);
    Ok(MicState {
        muted: actual,
        available: true,
    })
}

unsafe fn enumerate_flow_devices(
    enumerator: &IMMDeviceEnumerator,
    flow: EDataFlow,
    flow_label: &str,
) -> Vec<AudioDeviceDto> {
    let default_id = enumerator
        .GetDefaultAudioEndpoint(flow, eConsole)
        .ok()
        .and_then(|d| d.GetId().ok())
        .and_then(|pw| pwstr_to_owned_and_free(pw));

    let Ok(collection) = enumerator.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE) else {
        return Vec::new();
    };
    let Ok(count) = collection.GetCount() else {
        return Vec::new();
    };

    let mut out = Vec::with_capacity(count as usize);
    for i in 0..count {
        let Ok(device) = collection.Item(i) else {
            continue;
        };
        let Some(id) = device.GetId().ok().and_then(|pw| pwstr_to_owned_and_free(pw)) else {
            continue;
        };

        let mut name = String::new();
        if let Ok(store) = device.OpenPropertyStore(STGM_READ) {
            if let Ok(pv) = store.GetValue(&PKEY_DEVICE_FRIENDLY_NAME) {
                let raw = pv.as_raw();
                let vt = raw.Anonymous.Anonymous.vt;
                if vt == VT_LPWSTR || vt == VT_BSTR {
                    let s = pv.to_string();
                    let trimmed = s.trim();
                    if !trimmed.is_empty() {
                        name = trimmed.to_string();
                    }
                }
            }
        }
        if name.is_empty() {
            name = if flow_label == "render" {
                "Speakers".to_string()
            } else {
                "Microphone".to_string()
            };
        }

        let is_default = default_id
            .as_deref()
            .map(|def| def.eq_ignore_ascii_case(&id))
            .unwrap_or(false);

        out.push(AudioDeviceDto {
            id,
            name,
            flow: flow_label.to_string(),
            is_default,
        });
    }

    out.sort_by(|a, b| b.is_default.cmp(&a.is_default).then_with(|| a.name.cmp(&b.name)));
    out
}

unsafe fn list_audio_devices_with_enumerator(
    enumerator_opt: &mut Option<IMMDeviceEnumerator>,
) -> Result<AudioDevicesMenuDto, String> {
    if enumerator_opt.is_none() {
        *enumerator_opt = Some(
            create_device_enumerator().map_err(|e| format!("Audio enumerator error: {e:?}"))?,
        );
    }
    let enumerator = enumerator_opt.as_ref().unwrap();
    let outputs = enumerate_flow_devices(enumerator, eRender, "render");
    let inputs = enumerate_flow_devices(enumerator, eCapture, "capture");
    let mic = read_mic_state_with_enumerator(enumerator_opt);
    Ok(AudioDevicesMenuDto {
        outputs,
        inputs,
        mic_muted: mic.muted,
        mic_available: mic.available,
    })
}

unsafe fn set_default_endpoint_policy_config(device_id: &str) -> Result<(), String> {
    let trimmed = device_id.trim();
    if trimmed.is_empty() {
        return Err("Empty audio device id".to_string());
    }
    let unk: IUnknown = CoCreateInstance(&CLSID_POLICY_CONFIG_CLIENT, None, CLSCTX_ALL)
        .map_err(|e| format!("CPolicyConfigClient CoCreateInstance failed: {e:?}"))?;

    let mut raw: *mut c_void = std::ptr::null_mut();
    let hr = unk.query(&IID_IPOLICY_CONFIG, &mut raw);
    if hr.is_err() || raw.is_null() {
        return Err(format!("QueryInterface(IPolicyConfig) failed: {hr:?}"));
    }

    // Wrap in IUnknown so Release() is guaranteed on drop when returning.
    let _owned_policy = IUnknown::from_raw(raw);
    let vtbl = *(raw as *const *const IPolicyConfigVtbl);
    let wide: Vec<u16> = trimmed.encode_utf16().chain(std::iter::once(0)).collect();
    let pcwstr = PCWSTR(wide.as_ptr());

    for role in [eConsole, eMultimedia, eCommunications] {
        let res = ((*vtbl).set_default_endpoint)(raw, pcwstr, role);
        if res.is_err() {
            return Err(format!(
                "SetDefaultEndpoint failed for role {:?}: {res:?}",
                role
            ));
        }
    }
    Ok(())
}

unsafe fn acquire_session_manager() -> windows::core::Result<IAudioSessionManager2> {
    let enumerator: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
    let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?;
    let mgr: IAudioSessionManager2 = device.Activate(CLSCTX_ALL, None)?;
    Ok(mgr)
}

unsafe fn enumerate_app_audio_sessions() -> windows::core::Result<Vec<AppAudioSessionDto>> {
    let mgr = acquire_session_manager()?;
    let enumerator = mgr.GetSessionEnumerator()?;
    let count = enumerator.GetCount()?;

    let mut order: Vec<String> = Vec::new();
    let mut grouped: HashMap<String, AppAudioSessionDto> = HashMap::new();

    for i in 0..count {
        let Ok(ctrl) = enumerator.GetSession(i) else {
            continue;
        };
        let state = ctrl.GetState().unwrap_or(AudioSessionStateExpired);
        if state == AudioSessionStateExpired {
            continue;
        }
        let Ok(ctrl2) = ctrl.cast::<IAudioSessionControl2>() else {
            continue;
        };
        if ctrl2.IsSystemSoundsSession() == S_OK {
            continue;
        }
        let Ok(pid) = ctrl2.GetProcessId() else {
            continue;
        };
        if pid == 0 {
            continue;
        }
        let Ok(simple) = ctrl.cast::<ISimpleAudioVolume>() else {
            continue;
        };
        let vol = clamp_volume(simple.GetMasterVolume().unwrap_or(1.0));
        let muted = simple.GetMute().map(|b| b.as_bool()).unwrap_or(false);
        let is_active = state == AudioSessionStateActive;

        let exe_path = query_process_exe_path(pid).unwrap_or_default();
        let display = ctrl
            .GetDisplayName()
            .ok()
            .and_then(|pw| {
                let s = pw.to_string().unwrap_or_default();
                windows::Win32::System::Com::CoTaskMemFree(Some(pw.0 as _));
                let trimmed = s.trim().to_string();
                if trimmed.is_empty() || trimmed.starts_with('@') {
                    None
                } else {
                    Some(trimmed)
                }
            })
            .unwrap_or_default();

        let (id, name) = if !exe_path.is_empty() {
            (
                normalize_app_key(&exe_path),
                friendly_app_name(&exe_path, &display),
            )
        } else if !display.is_empty() {
            (format!("name:{}", display.to_ascii_lowercase()), display)
        } else {
            (format!("pid:{pid}"), format!("App {pid}"))
        };

        if let Some(existing) = grouped.get_mut(&id) {
            existing.volume = existing.volume.max(vol);
            existing.muted = existing.muted && muted;
            existing.active = existing.active || is_active;
        } else {
            order.push(id.clone());
            grouped.insert(
                id.clone(),
                AppAudioSessionDto {
                    id,
                    name,
                    volume: vol,
                    muted,
                    active: is_active,
                },
            );
        }
    }

    let mut out = Vec::with_capacity(order.len());
    for id in order {
        if let Some(item) = grouped.remove(&id) {
            out.push(item);
        }
    }
    out.sort_by(|a, b| b.active.cmp(&a.active).then_with(|| a.name.cmp(&b.name)));
    Ok(out)
}

unsafe fn mutate_app_audio_session(
    target_id: &str,
    new_volume: Option<f32>,
    new_muted: Option<bool>,
) -> windows::core::Result<Vec<AppAudioSessionDto>> {
    let mgr = acquire_session_manager()?;
    let enumerator = mgr.GetSessionEnumerator()?;
    let count = enumerator.GetCount()?;

    for i in 0..count {
        let Ok(ctrl) = enumerator.GetSession(i) else {
            continue;
        };
        let state = ctrl.GetState().unwrap_or(AudioSessionStateExpired);
        if state == AudioSessionStateExpired {
            continue;
        }
        let Ok(ctrl2) = ctrl.cast::<IAudioSessionControl2>() else {
            continue;
        };
        if ctrl2.IsSystemSoundsSession() == S_OK {
            continue;
        }
        let Ok(pid) = ctrl2.GetProcessId() else {
            continue;
        };
        if pid == 0 {
            continue;
        }
        let exe_path = query_process_exe_path(pid).unwrap_or_default();
        let display = ctrl
            .GetDisplayName()
            .ok()
            .and_then(|pw| {
                let s = pw.to_string().unwrap_or_default();
                windows::Win32::System::Com::CoTaskMemFree(Some(pw.0 as _));
                let trimmed = s.trim().to_string();
                if trimmed.is_empty() || trimmed.starts_with('@') {
                    None
                } else {
                    Some(trimmed)
                }
            })
            .unwrap_or_default();

        let id = if !exe_path.is_empty() {
            normalize_app_key(&exe_path)
        } else if !display.is_empty() {
            format!("name:{}", display.to_ascii_lowercase())
        } else {
            format!("pid:{pid}")
        };

        if id == target_id {
            if let Ok(simple) = ctrl.cast::<ISimpleAudioVolume>() {
                if let Some(v) = new_volume {
                    let clamped = clamp_volume(v);
                    if clamped > 0.005 {
                        let _ = simple.SetMute(false, std::ptr::null());
                    }
                    let _ = simple.SetMasterVolume(clamped, std::ptr::null());
                }
                if let Some(m) = new_muted {
                    let _ = simple.SetMute(m, std::ptr::null());
                }
            }
        }
    }

    enumerate_app_audio_sessions()
}

impl AudioController {
    pub fn new() -> Arc<Self> {
        let (tx, rx) = mpsc::channel::<AudioCmd>();
        let endpoint_dirty = Arc::new(AtomicBool::new(false));
        let worker_dirty = Arc::clone(&endpoint_dirty);

        thread::Builder::new()
            .name("core-audio-worker".to_string())
            .spawn(move || unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);

                let mut enumerator_opt: Option<IMMDeviceEnumerator> =
                    create_device_enumerator().ok();
                let notif_client: IMMNotificationClient = AudioNotificationClient {
                    dirty: Arc::clone(&worker_dirty),
                }
                .into();
                if let Some(ref enumerator) = enumerator_opt {
                    let _ = enumerator.RegisterEndpointNotificationCallback(&notif_client);
                }

                let mut cached = CachedEndpoint::empty();
                if let Some(ref enumerator) = enumerator_opt {
                    if let Ok((ep, dev_id)) = acquire_default_endpoint(enumerator) {
                        cached.endpoint = Some(ep);
                        cached.device_id = dev_id;
                        cached.last_id_check = Some(Instant::now());
                    }
                }

                while let Ok(first_cmd) = rx.recv() {
                    // Drain bursts of SetVolume so rapid dragging only commits the latest value
                    let mut cmds = vec![first_cmd];
                    while let Ok(next) = rx.try_recv() {
                        cmds.push(next);
                    }

                    // Coalesce consecutive SetVolume commands, keeping the last reply or replying cleanly
                    let i = 0;
                    while i < cmds.len() {
                        let cmd = cmds.remove(i);
                        match cmd {
                            AudioCmd::Get(reply) => {
                                let res = execute_with_recovery(
                                    &mut enumerator_opt,
                                    &notif_client,
                                    &mut cached,
                                    &worker_dirty,
                                    2000,
                                    |ep| read_audio_state(ep),
                                );
                                let _ = reply.send(res);
                            }
                            AudioCmd::SetVolume(mut target, reply) => {
                                let mut replies = vec![reply];
                                while i < cmds.len() {
                                    if matches!(cmds[i], AudioCmd::SetVolume(_, _)) {
                                        if let AudioCmd::SetVolume(v, r) = cmds.remove(i) {
                                            target = v;
                                            replies.push(r);
                                        }
                                    } else {
                                        break;
                                    }
                                }
                                let clamped = clamp_volume(target);
                                let res = execute_with_recovery(
                                    &mut enumerator_opt,
                                    &notif_client,
                                    &mut cached,
                                    &worker_dirty,
                                    500,
                                    |ep| {
                                        if clamped > 0.005 {
                                            let _ = ep.SetMute(false, std::ptr::null());
                                        }
                                        ep.SetMasterVolumeLevelScalar(clamped, std::ptr::null())?;
                                        read_audio_state(ep)
                                    },
                                );
                                for r in replies {
                                    let _ = r.send(res.clone());
                                }
                            }
                            AudioCmd::StepVolume(mut total_delta, reply) => {
                                let mut replies = vec![reply];
                                while i < cmds.len() {
                                    if matches!(cmds[i], AudioCmd::StepVolume(_, _)) {
                                        if let AudioCmd::StepVolume(d, r) = cmds.remove(i) {
                                            total_delta += d;
                                            replies.push(r);
                                        }
                                    } else {
                                        break;
                                    }
                                }
                                let res = execute_with_recovery(
                                    &mut enumerator_opt,
                                    &notif_client,
                                    &mut cached,
                                    &worker_dirty,
                                    500,
                                    |ep| {
                                        let cur = read_audio_state(ep)?;
                                        let next = compute_stepped_volume(cur.volume, total_delta);
                                        if total_delta > 0.0 {
                                            let _ = ep.SetMute(false, std::ptr::null());
                                        }
                                        ep.SetMasterVolumeLevelScalar(next, std::ptr::null())?;
                                        read_audio_state(ep)
                                    },
                                );
                                for r in replies {
                                    let _ = r.send(res.clone());
                                }
                            }
                            AudioCmd::SetMute(muted, reply) => {
                                let res = execute_with_recovery(
                                    &mut enumerator_opt,
                                    &notif_client,
                                    &mut cached,
                                    &worker_dirty,
                                    0,
                                    |ep| {
                                        ep.SetMute(muted, std::ptr::null())?;
                                        read_audio_state(ep)
                                    },
                                );
                                let _ = reply.send(res);
                            }
                            AudioCmd::ToggleMute(reply) => {
                                let res = execute_with_recovery(
                                    &mut enumerator_opt,
                                    &notif_client,
                                    &mut cached,
                                    &worker_dirty,
                                    0,
                                    |ep| {
                                        let cur_muted = ep.GetMute()?.as_bool();
                                        ep.SetMute(!cur_muted, std::ptr::null())?;
                                        read_audio_state(ep)
                                    },
                                );
                                let _ = reply.send(res);
                            }
                            AudioCmd::GetAppSessions(reply) => {
                                let res = enumerate_app_audio_sessions()
                                    .map_err(|e| format!("Audio session enum failed: {e:?}"));
                                let _ = reply.send(res);
                            }
                            AudioCmd::SetAppVolume(mut app_id, mut vol, reply) => {
                                let mut replies = vec![reply];
                                while i < cmds.len() {
                                    if matches!(&cmds[i], AudioCmd::SetAppVolume(id, _, _) if id == &app_id)
                                    {
                                        if let AudioCmd::SetAppVolume(id2, v2, r2) = cmds.remove(i)
                                        {
                                            app_id = id2;
                                            vol = v2;
                                            replies.push(r2);
                                        }
                                    } else {
                                        break;
                                    }
                                }
                                let res = mutate_app_audio_session(&app_id, Some(vol), None)
                                    .map_err(|e| format!("SetAppVolume failed: {e:?}"));
                                for r in replies {
                                    let _ = r.send(res.clone());
                                }
                            }
                            AudioCmd::SetAppMute(app_id, muted, reply) => {
                                let res = mutate_app_audio_session(&app_id, None, Some(muted))
                                    .map_err(|e| format!("SetAppMute failed: {e:?}"));
                                let _ = reply.send(res);
                            }
                            AudioCmd::GetMicState(reply) => {
                                let mic = read_mic_state_with_enumerator(&mut enumerator_opt);
                                let _ = reply.send(mic);
                            }
                            AudioCmd::SetMicMute(muted, reply) => {
                                let res = set_mic_mute_with_enumerator(&mut enumerator_opt, muted);
                                let _ = reply.send(res);
                            }
                            AudioCmd::ToggleMicMute(reply) => {
                                let res = toggle_mic_mute_with_enumerator(&mut enumerator_opt);
                                let _ = reply.send(res);
                            }
                            AudioCmd::ListAudioDevices(reply) => {
                                let res = list_audio_devices_with_enumerator(&mut enumerator_opt);
                                let _ = reply.send(res);
                            }
                            AudioCmd::SetDefaultAudioDevice(device_id, reply) => {
                                let res = set_default_endpoint_policy_config(&device_id).and_then(
                                    |()| {
                                        worker_dirty.store(true, Ordering::Release);
                                        cached.clear();
                                        list_audio_devices_with_enumerator(&mut enumerator_opt)
                                    },
                                );
                                let _ = reply.send(res);
                            }
                        }
                    }
                }

                // Release all COM references before CoUninitialize
                cached.clear();
                if let Some(ref enumerator) = enumerator_opt {
                    let _ = enumerator.UnregisterEndpointNotificationCallback(&notif_client);
                }
                drop(enumerator_opt);
                drop(notif_client);
                CoUninitialize();
            })
            .expect("Failed to spawn core-audio-worker thread");

        Arc::new(Self {
            tx,
            last_polled: Mutex::new(None),
            on_change: Mutex::new(None),
            endpoint_dirty,
        })
    }

    pub fn set_on_change(&self, cb: impl Fn(AudioState) + Send + Sync + 'static) {
        *self.on_change.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(cb));
    }

    fn notify_change(&self, state: AudioState) {
        let cb = self
            .on_change
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(f) = cb {
            f(state);
        }
    }

    fn query_state_raw(&self) -> Result<AudioState, String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.tx
            .send(AudioCmd::Get(reply_tx))
            .map_err(|e| format!("Audio channel closed: {e}"))?;
        reply_rx
            .recv()
            .map_err(|e| format!("Audio reply error: {e}"))?
    }

    pub fn get_state(&self) -> Result<AudioState, String> {
        let state = self.query_state_raw()?;
        *self.last_polled.lock().unwrap_or_else(|e| e.into_inner()) = Some(state);
        Ok(state)
    }

    pub fn set_volume(&self, volume: f32) -> Result<AudioState, String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.tx
            .send(AudioCmd::SetVolume(clamp_volume(volume), reply_tx))
            .map_err(|e| format!("Audio channel closed: {e}"))?;
        let state = reply_rx
            .recv()
            .map_err(|e| format!("Audio reply error: {e}"))??;
        *self.last_polled.lock().unwrap_or_else(|e| e.into_inner()) = Some(state);
        self.notify_change(state);
        Ok(state)
    }

    pub fn step_volume(&self, delta: f32) -> Result<AudioState, String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.tx
            .send(AudioCmd::StepVolume(delta, reply_tx))
            .map_err(|e| format!("Audio channel closed: {e}"))?;
        let state = reply_rx
            .recv()
            .map_err(|e| format!("Audio reply error: {e}"))??;
        *self.last_polled.lock().unwrap_or_else(|e| e.into_inner()) = Some(state);
        self.notify_change(state);
        Ok(state)
    }

    pub fn set_mute(&self, muted: bool) -> Result<AudioState, String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.tx
            .send(AudioCmd::SetMute(muted, reply_tx))
            .map_err(|e| format!("Audio channel closed: {e}"))?;
        let state = reply_rx
            .recv()
            .map_err(|e| format!("Audio reply error: {e}"))??;
        *self.last_polled.lock().unwrap_or_else(|e| e.into_inner()) = Some(state);
        self.notify_change(state);
        Ok(state)
    }

    pub fn toggle_mute(&self) -> Result<AudioState, String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.tx
            .send(AudioCmd::ToggleMute(reply_tx))
            .map_err(|e| format!("Audio channel closed: {e}"))?;
        let state = reply_rx
            .recv()
            .map_err(|e| format!("Audio reply error: {e}"))??;
        *self.last_polled.lock().unwrap_or_else(|e| e.into_inner()) = Some(state);
        self.notify_change(state);
        Ok(state)
    }

    pub fn poll_if_changed(&self) -> Option<AudioState> {
        let current = self.query_state_raw().ok()?;
        let mut last = self.last_polled.lock().unwrap_or_else(|e| e.into_inner());
        if audio_state_differs(*last, current) {
            *last = Some(current);
            Some(current)
        } else {
            None
        }
    }

    #[allow(dead_code)]
    pub fn mark_endpoint_dirty(&self) {
        self.endpoint_dirty.store(true, Ordering::Release);
    }

    pub fn endpoint_dirty_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.endpoint_dirty)
    }

    pub fn get_app_sessions(&self) -> Result<Vec<AppAudioSessionDto>, String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.tx
            .send(AudioCmd::GetAppSessions(reply_tx))
            .map_err(|e| format!("Audio channel closed: {e}"))?;
        reply_rx
            .recv()
            .map_err(|e| format!("Audio reply error: {e}"))?
    }

    pub fn set_app_volume(
        &self,
        app_id: String,
        volume: f32,
    ) -> Result<Vec<AppAudioSessionDto>, String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.tx
            .send(AudioCmd::SetAppVolume(
                app_id,
                clamp_volume(volume),
                reply_tx,
            ))
            .map_err(|e| format!("Audio channel closed: {e}"))?;
        reply_rx
            .recv()
            .map_err(|e| format!("Audio reply error: {e}"))?
    }

    pub fn set_app_mute(
        &self,
        app_id: String,
        muted: bool,
    ) -> Result<Vec<AppAudioSessionDto>, String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.tx
            .send(AudioCmd::SetAppMute(app_id, muted, reply_tx))
            .map_err(|e| format!("Audio channel closed: {e}"))?;
        reply_rx
            .recv()
            .map_err(|e| format!("Audio reply error: {e}"))?
    }

    pub fn get_mic_state(&self) -> MicState {
        let (reply_tx, reply_rx) = mpsc::channel();
        if self.tx.send(AudioCmd::GetMicState(reply_tx)).is_err() {
            return MicState {
                muted: false,
                available: false,
            };
        }
        reply_rx.recv().unwrap_or(MicState {
            muted: false,
            available: false,
        })
    }

    pub fn set_mic_mute(&self, muted: bool) -> Result<MicState, String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.tx
            .send(AudioCmd::SetMicMute(muted, reply_tx))
            .map_err(|e| format!("Audio channel closed: {e}"))?;
        reply_rx
            .recv()
            .map_err(|e| format!("Audio reply error: {e}"))?
    }

    pub fn toggle_mic_mute(&self) -> Result<MicState, String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.tx
            .send(AudioCmd::ToggleMicMute(reply_tx))
            .map_err(|e| format!("Audio channel closed: {e}"))?;
        reply_rx
            .recv()
            .map_err(|e| format!("Audio reply error: {e}"))?
    }

    pub fn list_audio_devices(&self) -> Result<AudioDevicesMenuDto, String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.tx
            .send(AudioCmd::ListAudioDevices(reply_tx))
            .map_err(|e| format!("Audio channel closed: {e}"))?;
        reply_rx
            .recv()
            .map_err(|e| format!("Audio reply error: {e}"))?
    }

    pub fn set_default_audio_device(
        &self,
        device_id: &str,
    ) -> Result<AudioDevicesMenuDto, String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.tx
            .send(AudioCmd::SetDefaultAudioDevice(
                device_id.to_string(),
                reply_tx,
            ))
            .map_err(|e| format!("Audio channel closed: {e}"))?;
        let dto = reply_rx
            .recv()
            .map_err(|e| format!("Audio reply error: {e}"))??;
        self.endpoint_dirty.store(true, Ordering::Release);
        Ok(dto)
    }
}

unsafe fn ensure_enumerator<'a>(
    enumerator_opt: &'a mut Option<IMMDeviceEnumerator>,
    notif_client: &IMMNotificationClient,
) -> windows::core::Result<&'a IMMDeviceEnumerator> {
    if enumerator_opt.is_none() {
        let fresh = create_device_enumerator()?;
        let _ = fresh.RegisterEndpointNotificationCallback(notif_client);
        *enumerator_opt = Some(fresh);
    }
    Ok(enumerator_opt.as_ref().unwrap())
}

unsafe fn execute_with_recovery<F>(
    enumerator_opt: &mut Option<IMMDeviceEnumerator>,
    notif_client: &IMMNotificationClient,
    cached: &mut CachedEndpoint,
    dirty: &AtomicBool,
    max_id_age_ms: u64,
    op: F,
) -> Result<AudioState, String>
where
    F: Fn(&IAudioEndpointVolume) -> windows::core::Result<AudioState>,
{
    let was_dirty = dirty.swap(false, Ordering::AcqRel);
    let elapsed_ms = cached
        .last_id_check
        .map(|t| t.elapsed().as_millis() as u64)
        .unwrap_or(u64::MAX);

    let needs_reacquire = if was_dirty || cached.endpoint.is_none() {
        true
    } else if should_verify_device_id(was_dirty, elapsed_ms, max_id_age_ms) {
        let current_id = ensure_enumerator(enumerator_opt, notif_client)
            .ok()
            .and_then(|en| query_default_device_id(en));
        cached.last_id_check = Some(Instant::now());
        should_refresh_endpoint(
            was_dirty,
            cached.device_id.as_deref(),
            current_id.as_deref(),
            cached.endpoint.is_some(),
        )
    } else {
        false
    };

    if needs_reacquire {
        cached.clear();
    }

    if let Some(ep) = cached.endpoint.as_ref() {
        if let Ok(state) = op(ep) {
            return Ok(state);
        }
        cached.clear();
    }

    // Re-acquire default endpoint (e.g. headphones plugged/unplugged or device switched) and retry
    let en = ensure_enumerator(enumerator_opt, notif_client)
        .map_err(|e| format!("Audio enumerator error: {e:?}"))?;
    let (fresh, dev_id) = match acquire_default_endpoint(en) {
        Ok(pair) => pair,
        Err(_) => {
            // Audio service may have restarted; rebuild persistent enumerator once
            if let Some(old_en) = enumerator_opt.take() {
                let _ = old_en.UnregisterEndpointNotificationCallback(notif_client);
            }
            let new_en = ensure_enumerator(enumerator_opt, notif_client)
                .map_err(|e| format!("Audio enumerator error: {e:?}"))?;
            acquire_default_endpoint(new_en)
                .map_err(|e| format!("Audio endpoint error: {e:?}"))?
        }
    };

    let state = op(&fresh).map_err(|e| format!("Audio operation error: {e:?}"))?;
    cached.endpoint = Some(fresh);
    cached.device_id = dev_id;
    cached.last_id_check = Some(Instant::now());
    Ok(state)
}

unsafe fn acquire_audio_meter(
    enumerator_opt: &mut Option<IMMDeviceEnumerator>,
) -> windows::core::Result<IAudioMeterInformation> {
    if enumerator_opt.is_none() {
        *enumerator_opt = Some(create_device_enumerator()?);
    }
    let enumerator = enumerator_opt.as_ref().unwrap();
    let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?;
    let meter: IAudioMeterInformation = device.Activate(CLSCTX_ALL, None)?;
    Ok(meter)
}

unsafe fn read_audio_meter_peaks(meter: &IAudioMeterInformation) -> windows::core::Result<(f32, f32, f32)> {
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
) -> windows::core::Result<LoopbackCapture> {
    if enumerator_opt.is_none() {
        *enumerator_opt = Some(create_device_enumerator()?);
    }
    let enumerator = enumerator_opt.as_ref().unwrap();
    let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?;
    let client: IAudioClient = device.Activate(CLSCTX_ALL, None)?;
    let pwfx = client.GetMixFormat()?;
    let parsed = parse_loopback_format(pwfx);
    let Some((kind, channels, sample_rate, block_align)) = parsed else {
        CoTaskMemFree(Some(pwfx as _));
        return Err(windows::core::Error::from_hresult(windows::Win32::Foundation::E_FAIL));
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
    Ok(LoopbackCapture {
        client,
        capture,
        kind,
        channels,
        sample_rate,
        block_align,
    })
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

    Ok((total_frames, clamp_volume(peak), clamp_volume(left_peak), clamp_volume(right_peak)))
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
/// `IAudioMeterInformation` when loopback initialization fails.
pub fn spawn_audio_reactive_worker(
    enabled: Arc<AtomicBool>,
    endpoint_dirty: Arc<AtomicBool>,
    on_sample: impl Fn(AudioReactiveSample) + Send + 'static,
) {
    let _ = thread::Builder::new()
        .name("lumina-audio-reactive".to_string())
        .spawn(move || unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);

            let mut enumerator_opt: Option<IMMDeviceEnumerator> = None;
            let mut loopback_opt: Option<LoopbackCapture> = None;
            let mut meter_opt: Option<IAudioMeterInformation> = None;
            let mut ring = RingBuffer256::new();
            let mut fft = FftSpectrumAnalyzer::new();
            let mut tracker = AudioBeatTracker::new();
            let mut last_tick = Instant::now();
            let mut was_active = false;
            let mut silent_ticks = 0u32;

            while !crate::window_mgr::overlay::is_app_shutting_down() {
                if !enabled.load(Ordering::Acquire) {
                    if loopback_opt.is_some() || meter_opt.is_some() {
                        loopback_opt = None;
                        meter_opt = None;
                    }
                    if was_active {
                        was_active = false;
                        ring.reset();
                        fft.reset();
                        tracker.reset();
                        on_sample(AudioReactiveSample::ZERO);
                    }
                    silent_ticks = 0;
                    thread::sleep(Duration::from_millis(250));
                    last_tick = Instant::now();
                    continue;
                }

                if endpoint_dirty.swap(false, Ordering::AcqRel) {
                    loopback_opt = None;
                    meter_opt = None;
                    ring.reset();
                    fft.reset();
                }

                if loopback_opt.is_none() && meter_opt.is_none() {
                    match acquire_loopback_capture(&mut enumerator_opt) {
                        Ok(lb) => loopback_opt = Some(lb),
                        Err(_) => {
                            meter_opt = acquire_audio_meter(&mut enumerator_opt).ok();
                        }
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
                        }
                        Err(_) => {
                            loopback_opt = None;
                            meter_opt = acquire_audio_meter(&mut enumerator_opt).ok();
                        }
                    }
                }

                if !used_loopback {
                    let mut read_result = None;
                    if let Some(ref meter) = meter_opt {
                        match read_audio_meter_peaks(meter) {
                            Ok(peaks) => read_result = Some(peaks),
                            Err(_) => {
                                meter_opt = acquire_audio_meter(&mut enumerator_opt).ok();
                                if let Some(ref fresh_meter) = meter_opt {
                                    read_result = read_audio_meter_peaks(fresh_meter).ok();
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
            drop(enumerator_opt);
            CoUninitialize();
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn volume_clamping_handles_bounds_and_nan() {
        assert_eq!(clamp_volume(-0.2), 0.0);
        assert_eq!(clamp_volume(1.5), 1.0);
        assert_eq!(clamp_volume(0.42), 0.42);
        assert_eq!(clamp_volume(f32::NAN), 0.0);
    }

    #[test]
    fn compute_stepped_volume_rounds_to_two_percent_steps() {
        assert!((compute_stepped_volume(0.50, 0.02) - 0.52).abs() < 1e-5);
        assert!((compute_stepped_volume(0.50, -0.02) - 0.48).abs() < 1e-5);
        assert!((compute_stepped_volume(0.509, 0.02) - 0.52).abs() < 1e-5);
        assert!((compute_stepped_volume(0.511, 0.02) - 0.54).abs() < 1e-5);
        assert!((compute_stepped_volume(0.99, 0.04) - 1.0).abs() < 1e-5);
        assert!((compute_stepped_volume(0.01, -0.04) - 0.0).abs() < 1e-5);
        assert!((compute_stepped_volume(0.40, f32::NAN) - 0.40).abs() < 1e-5);
    }

    #[test]
    fn audio_state_differs_detects_real_changes_only() {
        let s50 = AudioState {
            volume: 0.50,
            muted: false,
        };
        assert!(audio_state_differs(None, s50));
        assert!(!audio_state_differs(Some(s50), s50));
        assert!(!audio_state_differs(
            Some(s50),
            AudioState {
                volume: 0.504,
                muted: false
            }
        ));
        assert!(audio_state_differs(
            Some(s50),
            AudioState {
                volume: 0.51,
                muted: false
            }
        ));
        assert!(audio_state_differs(
            Some(s50),
            AudioState {
                volume: 0.50,
                muted: true
            }
        ));
    }

    #[test]
    fn should_refresh_endpoint_detects_dirty_missing_and_id_change() {
        assert!(should_refresh_endpoint(false, Some("a"), Some("a"), false));
        assert!(should_refresh_endpoint(true, Some("a"), Some("a"), true));
        assert!(!should_refresh_endpoint(
            false,
            Some("{Dev-1}"),
            Some("{dev-1}"),
            true
        ));
        assert!(should_refresh_endpoint(
            false,
            Some("{dev-1}"),
            Some("{dev-2}"),
            true
        ));
        assert!(should_refresh_endpoint(false, None, Some("{dev-1}"), true));
        assert!(should_refresh_endpoint(false, Some("{dev-1}"), None, true));
        assert!(!should_refresh_endpoint(false, None, None, true));
    }

    #[test]
    fn should_verify_device_id_respects_dirty_and_max_age() {
        assert!(should_verify_device_id(true, 10, 2000));
        assert!(!should_verify_device_id(false, 1999, 2000));
        assert!(should_verify_device_id(false, 2000, 2000));
        assert!(should_verify_device_id(false, 0, 0));
    }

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
}
