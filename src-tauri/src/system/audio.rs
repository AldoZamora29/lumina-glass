use crate::dock::windows_enum::{friendly_app_name, normalize_app_key, query_process_exe_path};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use windows::core::{implement, Interface, PCWSTR, PWSTR};
use windows::Win32::Foundation::S_OK;
use windows::Win32::Media::Audio::Endpoints::{IAudioEndpointVolume, IAudioMeterInformation};
use windows::Win32::Media::Audio::{
    eConsole, eRender, AudioSessionStateActive, AudioSessionStateExpired, EDataFlow, ERole,
    IAudioSessionControl2, IAudioSessionManager2, IMMDeviceEnumerator, IMMNotificationClient,
    IMMNotificationClient_Impl, ISimpleAudioVolume, MMDeviceEnumerator, DEVICE_STATE,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
    COINIT_MULTITHREADED,
};
use windows::Win32::UI::Shell::PropertiesSystem::PROPERTYKEY;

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
}

impl AudioReactiveSample {
    pub const ZERO: Self = Self {
        level: 0.0,
        beat: 0.0,
        left: 0.0,
        right: 0.0,
    };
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
        let p = clamp_volume(peak);
        let l = clamp_volume(left);
        let r = clamp_volume(right);
        let dt = if dt_sec.is_finite() {
            dt_sec.clamp(0.001, 0.25)
        } else {
            1.0 / 35.0
        };
        let frames = dt * 35.0;

        let lvl_coeff = if p > self.level { 0.55_f32 } else { 0.16_f32 };
        let lvl_alpha = 1.0 - (1.0 - lvl_coeff).powf(frames);
        self.level = (self.level + (p - self.level) * lvl_alpha).clamp(0.0, 1.0);

        let avg_alpha = 1.0 - (1.0 - 0.08_f32).powf(frames);
        self.avg_energy = (self.avg_energy + (p - self.avg_energy) * avg_alpha).clamp(0.0, 1.0);

        let flux = (p - self.avg_energy * 1.10).max(0.0);
        let raw_beat = (flux * 3.8).clamp(0.0, 1.0);
        let beat_decay = 0.72_f32.powf(frames);
        self.beat = (self.beat * beat_decay).max(raw_beat).clamp(0.0, 1.0);

        let l_coeff = if l > self.left { 0.58_f32 } else { 0.20_f32 };
        let r_coeff = if r > self.right { 0.58_f32 } else { 0.20_f32 };
        self.left = (self.left + (l - self.left) * (1.0 - (1.0 - l_coeff).powf(frames))).clamp(0.0, 1.0);
        self.right = (self.right + (r - self.right) * (1.0 - (1.0 - r_coeff).powf(frames))).clamp(0.0, 1.0);

        AudioReactiveSample {
            level: self.level,
            beat: self.beat,
            left: self.left,
            right: self.right,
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
}

pub struct AudioController {
    tx: mpsc::Sender<AudioCmd>,
    last_polled: Mutex<Option<AudioState>>,
    on_change: Mutex<Option<Arc<dyn Fn(AudioState) + Send + Sync>>>,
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

/// Dedicated low-CPU WASAPI real-time audio meter thread (`"lumina-audio-reactive"`).
/// Lazily activates `IAudioMeterInformation` only while `enabled` is true, gates silence at
/// 140ms intervals, and streams ~35 Hz samples during active playback.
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
            let mut meter_opt: Option<IAudioMeterInformation> = None;
            let mut tracker = AudioBeatTracker::new();
            let mut last_tick = Instant::now();
            let mut was_active = false;

            while !crate::window_mgr::overlay::is_app_shutting_down() {
                if !enabled.load(Ordering::Acquire) {
                    if meter_opt.is_some() {
                        meter_opt = None;
                    }
                    if was_active {
                        was_active = false;
                        tracker.reset();
                        on_sample(AudioReactiveSample::ZERO);
                    }
                    thread::sleep(Duration::from_millis(250));
                    last_tick = Instant::now();
                    continue;
                }

                if endpoint_dirty.swap(false, Ordering::AcqRel) || meter_opt.is_none() {
                    meter_opt = acquire_audio_meter(&mut enumerator_opt).ok();
                }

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

                let now = Instant::now();
                let dt = now.duration_since(last_tick).as_secs_f32();
                last_tick = now;

                let (peak, left, right) = read_result.unwrap_or((0.0, 0.0, 0.0));
                let sample = tracker.update(peak, left, right, dt);

                if peak < 0.004 && sample.level < 0.004 && sample.beat < 0.004 {
                    if was_active {
                        was_active = false;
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
}
