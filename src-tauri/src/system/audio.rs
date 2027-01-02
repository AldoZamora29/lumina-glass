pub use crate::system::audio_reactive::{
    compute_fft_256, spawn_audio_reactive_worker, AudioBeatTracker, AudioReactiveSample,
    FftSpectrumAnalyzer,
};
use crate::dock::windows_enum::{friendly_app_name, normalize_app_key, query_process_exe_path};
use serde::Serialize;
use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Instant;
use windows::core::{implement, Interface, IUnknown, GUID, HRESULT, PCWSTR, PWSTR};
use windows::Win32::Foundation::S_OK;
use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
use windows::Win32::Media::Audio::{
    eCapture, eCommunications, eConsole, eMultimedia, eRender, AudioSessionStateActive,
    AudioSessionStateExpired, EDataFlow, ERole, IAudioSessionControl2, IAudioSessionManager2,
    IMMDeviceEnumerator, IMMNotificationClient, IMMNotificationClient_Impl, ISimpleAudioVolume,
    MMDeviceEnumerator, DEVICE_STATE, DEVICE_STATE_ACTIVE,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
    COINIT_MULTITHREADED, STGM_READ,
};
use windows::Win32::UI::Shell::PropertiesSystem::PROPERTYKEY;

const VT_BSTR: u16 = 8;
const VT_LPWSTR: u16 = 31;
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
    endpoint_generation: Arc<AtomicU64>,
}

#[implement(IMMNotificationClient)]
struct AudioNotificationClient {
    dirty: Arc<AtomicBool>,
    generation: Arc<AtomicU64>,
}

impl IMMNotificationClient_Impl for AudioNotificationClient_Impl {
    fn OnDeviceStateChanged(
        &self,
        _pwstrdeviceid: &PCWSTR,
        _dwnewstate: DEVICE_STATE,
    ) -> windows::core::Result<()> {
        self.dirty.store(true, Ordering::Release);
        self.generation.fetch_add(1, Ordering::AcqRel);
        Ok(())
    }

    fn OnDeviceAdded(&self, _pwstrdeviceid: &PCWSTR) -> windows::core::Result<()> {
        Ok(())
    }

    fn OnDeviceRemoved(&self, _pwstrdeviceid: &PCWSTR) -> windows::core::Result<()> {
        self.dirty.store(true, Ordering::Release);
        self.generation.fetch_add(1, Ordering::AcqRel);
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
            self.generation.fetch_add(1, Ordering::AcqRel);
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

pub(crate) unsafe fn create_device_enumerator() -> windows::core::Result<IMMDeviceEnumerator> {
    CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
}

pub(crate) unsafe fn query_default_device_id(enumerator: &IMMDeviceEnumerator) -> Option<String> {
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
        let endpoint_generation = Arc::new(AtomicU64::new(1));
        let worker_gen = Arc::clone(&endpoint_generation);

        thread::Builder::new()
            .name("core-audio-worker".to_string())
            .spawn(move || unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);

                let mut enumerator_opt: Option<IMMDeviceEnumerator> =
                    create_device_enumerator().ok();
                let notif_client: IMMNotificationClient = AudioNotificationClient {
                    dirty: Arc::clone(&worker_dirty),
                    generation: Arc::clone(&worker_gen),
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
                                        worker_gen.fetch_add(1, Ordering::AcqRel);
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
            endpoint_generation,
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
        self.endpoint_generation.fetch_add(1, Ordering::AcqRel);
    }

    #[allow(dead_code)]
    pub fn endpoint_dirty_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.endpoint_dirty)
    }

    pub fn endpoint_generation(&self) -> Arc<AtomicU64> {
        Arc::clone(&self.endpoint_generation)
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
        self.endpoint_generation.fetch_add(1, Ordering::AcqRel);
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
}
