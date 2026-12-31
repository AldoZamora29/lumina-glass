pub use crate::system::media_sessions::{
    is_ignored_smtc_source, pick_preferred_session_index, pretty_source_app, MediaSessionInfoDto,
    SessionCandidate,
};
use crate::system::media_timeline::{TimelineSample, TrackIdentity, TrackTimelineTracker};
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::{ExtendedColorType, GenericImageView, ImageEncoder};
use serde::Serialize;
use std::sync::{mpsc, Arc, RwLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use windows::core::Interface;
use windows::Foundation::{EventRegistrationToken, TypedEventHandler};
use windows::Media::Control::{
    CurrentSessionChangedEventArgs, GlobalSystemMediaTransportControlsSession,
    GlobalSystemMediaTransportControlsSessionManager,
    GlobalSystemMediaTransportControlsSessionMediaProperties,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus, MediaPropertiesChangedEventArgs,
    PlaybackInfoChangedEventArgs, SessionsChangedEventArgs, TimelinePropertiesChangedEventArgs,
};
use windows::Storage::Streams::{DataReader, IInputStream, InputStreamOptions};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

const TICKS_PER_SEC: f64 = 10_000_000.0;
const MAX_THUMB_READ_BYTES: usize = 8 * 1024 * 1024;
const THUMB_MAX_DIM: u32 = 256;
const MAX_THUMB_RETRY_ATTEMPTS: u8 = 12;
const WINDOWS_TO_UNIX_EPOCH_TICKS: i64 = 116_444_736_000_000_000;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaState {
    pub has_session: bool,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub source_app: String,
    #[serde(default)]
    pub source_aumid: String,
    pub is_playing: bool,
    pub position_sec: f64,
    pub duration_sec: f64,
    pub can_seek: bool,
    pub thumbnail_data_url: Option<String>,
    pub anchor_position_sec: f64,
    pub anchor_updated_unix_ms: f64,
    pub playback_rate: f64,
    pub seek_rejected: bool,
}

impl Default for MediaState {
    fn default() -> Self {
        Self {
            has_session: false,
            title: String::new(),
            artist: String::new(),
            album: String::new(),
            source_app: String::new(),
            source_aumid: String::new(),
            is_playing: false,
            position_sec: 0.0,
            duration_sec: 0.0,
            can_seek: false,
            thumbnail_data_url: None,
            anchor_position_sec: 0.0,
            anchor_updated_unix_ms: 0.0,
            playback_rate: 1.0,
            seek_rejected: false,
        }
    }
}

pub fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 0x3F) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 0x3F) as usize] as char
        } else {
            '='
        });
    }
    out
}

pub fn detect_image_mime(bytes: &[u8], winrt_content_type: &str) -> &'static str {
    let ct = winrt_content_type.to_ascii_lowercase();
    if ct.contains("png") {
        return "image/png";
    }
    if ct.contains("webp") {
        return "image/webp";
    }
    if ct.contains("jpeg") || ct.contains("jpg") {
        return "image/jpeg";
    }
    if ct.contains("gif") {
        return "image/gif";
    }
    if ct.contains("bmp") {
        return "image/bmp";
    }
    if ct.contains("avif") {
        return "image/avif";
    }
    if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
        "image/png"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        "image/webp"
    } else if bytes.starts_with(b"GIF8") {
        "image/gif"
    } else if bytes.starts_with(b"BM") {
        "image/bmp"
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.len() >= 12
        && &bytes[4..8] == b"ftyp"
        && (&bytes[8..12] == b"avif" || &bytes[8..12] == b"avis")
    {
        "image/avif"
    } else {
        "image/jpeg"
    }
}

fn is_known_raster_magic(bytes: &[u8]) -> bool {
    bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47])
        || bytes.starts_with(&[0xFF, 0xD8, 0xFF])
        || (bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"))
        || bytes.starts_with(b"GIF8")
        || bytes.starts_with(b"BM")
}

pub fn normalize_thumbnail_bytes(raw: &[u8], winrt_content_type: &str) -> Option<String> {
    if raw.len() < 16 || raw.len() > MAX_THUMB_READ_BYTES {
        return None;
    }

    let mime = detect_image_mime(raw, winrt_content_type);
    match image::load_from_memory(raw) {
        Ok(img) => {
            let (w, h) = img.dimensions();
            if w < 8 || h < 8 {
                return None;
            }
            if matches!(
                mime,
                "image/jpeg" | "image/png" | "image/webp" | "image/gif"
            ) && w <= THUMB_MAX_DIM
                && h <= THUMB_MAX_DIM
                && raw.len() <= 96 * 1024
            {
                return Some(format!("data:{mime};base64,{}", encode_base64(raw)));
            }

            let resized = if w > THUMB_MAX_DIM || h > THUMB_MAX_DIM {
                img.thumbnail(THUMB_MAX_DIM, THUMB_MAX_DIM)
            } else {
                img
            };
            let rgba = resized.to_rgba8();
            let has_transparency = rgba.pixels().any(|p| p.0[3] < 250);
            let mut out = Vec::new();
            if has_transparency {
                PngEncoder::new(&mut out)
                    .write_image(
                        rgba.as_raw(),
                        rgba.width(),
                        rgba.height(),
                        ExtendedColorType::Rgba8,
                    )
                    .ok()?;
                Some(format!("data:image/png;base64,{}", encode_base64(&out)))
            } else {
                let rgb = resized.to_rgb8();
                JpegEncoder::new_with_quality(&mut out, 86)
                    .encode(
                        rgb.as_raw(),
                        rgb.width(),
                        rgb.height(),
                        ExtendedColorType::Rgb8,
                    )
                    .ok()?;
                Some(format!("data:image/jpeg;base64,{}", encode_base64(&out)))
            }
        }
        Err(_) => {
            if is_known_raster_magic(raw) {
                None
            } else {
                Some(format!("data:{mime};base64,{}", encode_base64(raw)))
            }
        }
    }
}

pub fn ticks_to_secs(ticks: i64) -> f64 {
    if ticks <= 0 {
        0.0
    } else {
        ticks as f64 / TICKS_PER_SEC
    }
}

pub fn secs_to_ticks(secs: f64) -> i64 {
    if secs.is_nan() || secs <= 0.0 {
        0
    } else {
        (secs * TICKS_PER_SEC).round() as i64
    }
}

pub fn win_ticks_to_unix_ms(universal_time: i64) -> Option<f64> {
    if universal_time <= WINDOWS_TO_UNIX_EPOCH_TICKS {
        None
    } else {
        let unix_ticks = universal_time - WINDOWS_TO_UNIX_EPOCH_TICKS;
        Some(unix_ticks as f64 / 10_000.0)
    }
}

pub fn now_unix_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

pub fn extrapolate_position(
    anchor_pos_sec: f64,
    anchor_updated_unix_ms: f64,
    now_ms: f64,
    duration_sec: f64,
    is_playing: bool,
    playback_rate: f64,
) -> f64 {
    let base = anchor_pos_sec.max(0.0);
    let pos = if is_playing && anchor_updated_unix_ms > 0.0 && now_ms > anchor_updated_unix_ms {
        let elapsed_sec = (now_ms - anchor_updated_unix_ms) / 1000.0;
        base + elapsed_sec * playback_rate.clamp(0.25, 4.0)
    } else {
        base
    };
    if duration_sec > 0.0 {
        pos.clamp(0.0, duration_sec)
    } else {
        pos.max(0.0)
    }
}

pub fn clamp_seek_target_ticks(
    pos_sec: f64,
    start: i64,
    end: i64,
    min_seek: i64,
    max_seek: i64,
) -> i64 {
    let target = start.saturating_add(secs_to_ticks(pos_sec));
    if max_seek > min_seek {
        target.clamp(min_seek, max_seek)
    } else if end > start {
        target.clamp(start, end)
    } else {
        target.max(0)
    }
}

enum MediaCmd {
    RefreshNow,
    MediaPropertiesUpdated,
    SelectSession(Option<String>, mpsc::Sender<Result<MediaState, String>>),
    PlayPause(mpsc::Sender<Result<MediaState, String>>),
    Next(mpsc::Sender<Result<MediaState, String>>),
    Prev(mpsc::Sender<Result<MediaState, String>>),
    Seek(f64, mpsc::Sender<Result<MediaState, String>>),
}

type ThumbCacheKey = (String, String, String, String);

struct ThumbCache {
    key: ThumbCacheKey,
    data_url: Option<String>,
    attempts: u8,
    next_retry_at: Option<Instant>,
}

fn thumb_retry_delay(attempt: u8) -> Duration {
    match attempt {
        0 | 1 => Duration::from_millis(350),
        2 => Duration::from_millis(700),
        3 => Duration::from_millis(1200),
        4..=6 => Duration::from_millis(2000),
        _ => Duration::from_millis(3000),
    }
}

fn resolve_thumbnail<F>(
    thumb_cache: &mut Option<ThumbCache>,
    cache_key: ThumbCacheKey,
    now: Instant,
    force_refresh: bool,
    fetch: F,
) -> Option<String>
where
    F: FnOnce() -> Option<String>,
{
    if let Some(cached) = thumb_cache.as_mut() {
        if cached.key == cache_key {
            if let Some(existing) = cached.data_url.clone() {
                if !force_refresh {
                    return Some(existing);
                }
                if let Some(fresh) = fetch() {
                    cached.data_url = Some(fresh.clone());
                    cached.next_retry_at = None;
                    return Some(fresh);
                }
                return Some(existing);
            }

            let due = force_refresh
                || (cached.attempts < MAX_THUMB_RETRY_ATTEMPTS
                    && cached.next_retry_at.is_none_or(|t| now >= t));
            if !due {
                return None;
            }

            let fresh = fetch();
            let next_attempts = cached.attempts.saturating_add(1);
            cached.attempts = next_attempts;
            if let Some(url) = fresh {
                cached.data_url = Some(url.clone());
                cached.next_retry_at = None;
                return Some(url);
            }
            cached.next_retry_at = if next_attempts < MAX_THUMB_RETRY_ATTEMPTS {
                Some(now + thumb_retry_delay(next_attempts))
            } else {
                None
            };
            return None;
        }
    }

    let fresh = fetch();
    let next_retry_at = if fresh.is_some() {
        None
    } else {
        Some(now + thumb_retry_delay(1))
    };
    *thumb_cache = Some(ThumbCache {
        key: cache_key,
        data_url: fresh.clone(),
        attempts: if fresh.is_some() { 0 } else { 1 },
        next_retry_at,
    });
    fresh
}

struct OptimisticSeekHold {
    until: Instant,
    pre_seek_updated_ticks: i64,
    pre_seek_pos_sec: f64,
    target_pos_sec: f64,
    set_at_unix_ms: f64,
}

struct ManagerSubscription {
    manager: GlobalSystemMediaTransportControlsSessionManager,
    current_token: Option<EventRegistrationToken>,
    sessions_token: Option<EventRegistrationToken>,
}

impl ManagerSubscription {
    fn new(
        manager: GlobalSystemMediaTransportControlsSessionManager,
        tx: &mpsc::Sender<MediaCmd>,
    ) -> Self {
        let tx_cur = tx.clone();
        let current_token = manager
            .CurrentSessionChanged(&TypedEventHandler::<
                GlobalSystemMediaTransportControlsSessionManager,
                CurrentSessionChangedEventArgs,
            >::new(move |_, _| {
                let _ = tx_cur.send(MediaCmd::MediaPropertiesUpdated);
                Ok(())
            }))
            .ok();

        let tx_sess = tx.clone();
        let sessions_token = manager
            .SessionsChanged(&TypedEventHandler::<
                GlobalSystemMediaTransportControlsSessionManager,
                SessionsChangedEventArgs,
            >::new(move |_, _| {
                let _ = tx_sess.send(MediaCmd::RefreshNow);
                Ok(())
            }))
            .ok();

        Self {
            manager,
            current_token,
            sessions_token,
        }
    }
}

impl Drop for ManagerSubscription {
    fn drop(&mut self) {
        if let Some(tok) = self.current_token.take() {
            let _ = self.manager.RemoveCurrentSessionChanged(tok);
        }
        if let Some(tok) = self.sessions_token.take() {
            let _ = self.manager.RemoveSessionsChanged(tok);
        }
    }
}

struct SessionSubscription {
    session: GlobalSystemMediaTransportControlsSession,
    raw_ptr: usize,
    aumid: String,
    timeline_token: Option<EventRegistrationToken>,
    playback_token: Option<EventRegistrationToken>,
    media_token: Option<EventRegistrationToken>,
}

impl SessionSubscription {
    fn new(
        session: GlobalSystemMediaTransportControlsSession,
        aumid: String,
        tx: &mpsc::Sender<MediaCmd>,
    ) -> Self {
        let raw_ptr = session.as_raw() as usize;

        let tx_tl = tx.clone();
        let timeline_token = session
            .TimelinePropertiesChanged(&TypedEventHandler::<
                GlobalSystemMediaTransportControlsSession,
                TimelinePropertiesChangedEventArgs,
            >::new(move |_, _| {
                let _ = tx_tl.send(MediaCmd::RefreshNow);
                Ok(())
            }))
            .ok();

        let tx_pb = tx.clone();
        let playback_token = session
            .PlaybackInfoChanged(&TypedEventHandler::<
                GlobalSystemMediaTransportControlsSession,
                PlaybackInfoChangedEventArgs,
            >::new(move |_, _| {
                let _ = tx_pb.send(MediaCmd::RefreshNow);
                Ok(())
            }))
            .ok();

        let tx_md = tx.clone();
        let media_token = session
            .MediaPropertiesChanged(&TypedEventHandler::<
                GlobalSystemMediaTransportControlsSession,
                MediaPropertiesChangedEventArgs,
            >::new(move |_, _| {
                let _ = tx_md.send(MediaCmd::MediaPropertiesUpdated);
                Ok(())
            }))
            .ok();

        Self {
            session,
            raw_ptr,
            aumid,
            timeline_token,
            playback_token,
            media_token,
        }
    }
}

impl Drop for SessionSubscription {
    fn drop(&mut self) {
        if let Some(tok) = self.timeline_token.take() {
            let _ = self.session.RemoveTimelinePropertiesChanged(tok);
        }
        if let Some(tok) = self.playback_token.take() {
            let _ = self.session.RemovePlaybackInfoChanged(tok);
        }
        if let Some(tok) = self.media_token.take() {
            let _ = self.session.RemoveMediaPropertiesChanged(tok);
        }
    }
}

pub(crate) fn should_hold_prev_during_track_switch(prev: &MediaState, next: &MediaState) -> bool {
    let prev_valid = prev.has_session && (prev.is_playing || !prev.title.trim().is_empty());
    let next_empty =
        !next.has_session || (next.title.trim().is_empty() && next.artist.trim().is_empty());
    prev_valid && next_empty
}

fn session_aumid(session: &GlobalSystemMediaTransportControlsSession) -> String {
    session
        .SourceAppUserModelId()
        .map(|s| s.to_string_lossy())
        .unwrap_or_default()
}

fn session_is_playing(session: &GlobalSystemMediaTransportControlsSession) -> bool {
    session
        .GetPlaybackInfo()
        .and_then(|info| info.PlaybackStatus())
        .map(|st| st == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing)
        .unwrap_or(false)
}

fn pick_best_session(
    manager: &GlobalSystemMediaTransportControlsSessionManager,
) -> Option<GlobalSystemMediaTransportControlsSession> {
    pick_best_session_with_pin(manager, None)
}

fn pick_best_session_with_pin(
    manager: &GlobalSystemMediaTransportControlsSessionManager,
    pinned_aumid: Option<&str>,
) -> Option<GlobalSystemMediaTransportControlsSession> {
    let current_aumid = manager.GetCurrentSession().ok().map(|s| session_aumid(&s));
    let mut all_sessions: Vec<GlobalSystemMediaTransportControlsSession> = Vec::new();
    let mut candidates: Vec<SessionCandidate> = Vec::new();
    if let Ok(sessions) = manager.GetSessions() {
        let count = sessions.Size().unwrap_or(0);
        for i in 0..count {
            if let Ok(s) = sessions.GetAt(i) {
                candidates.push(SessionCandidate {
                    aumid: session_aumid(&s),
                    is_playing: session_is_playing(&s),
                });
                all_sessions.push(s);
            }
        }
    }
    if let Some(idx) =
        pick_preferred_session_index(&candidates, pinned_aumid, current_aumid.as_deref())
    {
        return all_sessions.into_iter().nth(idx);
    }
    manager
        .GetCurrentSession()
        .ok()
        .filter(|s| !is_ignored_smtc_source(&session_aumid(s)))
}

fn enumerate_media_sessions(
    manager: &GlobalSystemMediaTransportControlsSessionManager,
    selected_aumid: Option<&str>,
) -> Vec<MediaSessionInfoDto> {
    let Ok(sessions) = manager.GetSessions() else {
        return Vec::new();
    };
    let count = sessions.Size().unwrap_or(0);
    let sel_lower = selected_aumid
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());
    let mut out = Vec::with_capacity(count as usize);
    let mut seen_aumids = std::collections::HashSet::new();
    for i in 0..count {
        let Ok(s) = sessions.GetAt(i) else {
            continue;
        };
        let aumid = session_aumid(&s);
        if is_ignored_smtc_source(&aumid) {
            continue;
        }
        let key = aumid.trim().to_ascii_lowercase();
        if !seen_aumids.insert(key.clone()) {
            continue;
        }
        let props_opt = s.TryGetMediaPropertiesAsync().and_then(|op| op.get()).ok();
        let (title, artist) = match props_opt.as_ref() {
            Some(p) => (
                p.Title().map(|h| h.to_string_lossy()).unwrap_or_default(),
                p.Artist().map(|h| h.to_string_lossy()).unwrap_or_default(),
            ),
            None => (String::new(), String::new()),
        };
        let is_selected = sel_lower.as_deref() == Some(key.as_str());
        out.push(MediaSessionInfoDto {
            app_name: pretty_source_app(&aumid),
            aumid,
            title,
            artist,
            is_playing: session_is_playing(&s),
            is_selected,
        });
    }
    out
}

fn read_thumbnail_data_url(
    props: &GlobalSystemMediaTransportControlsSessionMediaProperties,
) -> Option<String> {
    let thumb_ref = props.Thumbnail().ok()?;
    let stream = thumb_ref.OpenReadAsync().ok()?.get().ok()?;
    let expected_size = stream.Size().ok().map(|s| s as usize).unwrap_or(0);
    if expected_size > MAX_THUMB_READ_BYTES {
        return None;
    }
    let content_type = stream
        .ContentType()
        .map(|s| s.to_string_lossy())
        .unwrap_or_default();
    let input_stream = stream.GetInputStreamAt(0).ok().or_else(|| {
        let _ = stream.Seek(0);
        stream.cast::<IInputStream>().ok()
    })?;
    let reader = DataReader::CreateDataReader(&input_stream).ok()?;
    let _ = reader.SetInputStreamOptions(InputStreamOptions::ReadAhead);

    let mut buf = Vec::with_capacity(expected_size.min(256 * 1024));
    loop {
        let remaining = if expected_size > 0 {
            expected_size.saturating_sub(buf.len())
        } else {
            MAX_THUMB_READ_BYTES.saturating_sub(buf.len())
        };
        if remaining == 0 || buf.len() >= MAX_THUMB_READ_BYTES {
            break;
        }
        let to_load = remaining.min(65_536) as u32;
        let loaded = reader.LoadAsync(to_load).ok()?.get().ok()? as usize;
        if loaded == 0 {
            break;
        }
        let start = buf.len();
        buf.resize(start + loaded, 0);
        reader.ReadBytes(&mut buf[start..]).ok()?;
    }

    if buf.is_empty() {
        return None;
    }
    normalize_thumbnail_bytes(&buf, &content_type)
}

fn read_session_state_from_session(
    session: &GlobalSystemMediaTransportControlsSession,
    thumb_cache: &mut Option<ThumbCache>,
    timeline_tracker: &mut TrackTimelineTracker,
    seek_hold: &mut Option<OptimisticSeekHold>,
    force_thumb_refresh: bool,
) -> MediaState {
    let raw_aumid = session_aumid(session);
    if is_ignored_smtc_source(&raw_aumid) {
        return MediaState::default();
    }
    let source_app = pretty_source_app(&raw_aumid);

    let props_opt = session
        .TryGetMediaPropertiesAsync()
        .and_then(|op| op.get())
        .ok();
    let (title, artist, album) = match props_opt.as_ref() {
        Some(props) => (
            props.Title().map(|s| s.to_string_lossy()).unwrap_or_default(),
            props.Artist().map(|s| s.to_string_lossy()).unwrap_or_default(),
            props
                .AlbumTitle()
                .map(|s| s.to_string_lossy())
                .unwrap_or_default(),
        ),
        None => (String::new(), String::new(), String::new()),
    };

    let (is_playing, playback_rate, controls_seek) = match session.GetPlaybackInfo() {
        Ok(info) => {
            let playing = info
                .PlaybackStatus()
                .map(|st| st == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing)
                .unwrap_or(false);
            let rate = info
                .PlaybackRate()
                .and_then(|r| r.Value())
                .unwrap_or(1.0)
                .clamp(0.25, 4.0);
            let can_pos = info
                .Controls()
                .and_then(|c| c.IsPlaybackPositionEnabled())
                .unwrap_or(false);
            (playing, rate, can_pos)
        }
        Err(_) => (false, 1.0, false),
    };

    let both_empty = title.trim().is_empty() && artist.trim().is_empty();
    if both_empty && (!is_playing || timeline_tracker.is_tracking_named_aumid(&raw_aumid)) {
        return MediaState::default();
    }

    let (raw_anchor_pos, duration_sec, last_updated_ticks) = match session.GetTimelineProperties() {
        Ok(tl) => {
            let start = tl.StartTime().map(|t| t.Duration).unwrap_or(0);
            let end = tl.EndTime().map(|t| t.Duration).unwrap_or(0);
            let pos = tl.Position().map(|t| t.Duration).unwrap_or(0);
            let updated = tl.LastUpdatedTime().map(|d| d.UniversalTime).unwrap_or(0);
            let dur = ticks_to_secs(end.saturating_sub(start));
            let raw_cur = ticks_to_secs(pos.saturating_sub(start));
            let cur = if dur > 0.0 {
                raw_cur.clamp(0.0, dur)
            } else {
                raw_cur.max(0.0)
            };
            (cur, dur, updated)
        }
        Err(_) => (0.0, 0.0, 0),
    };

    let now_ms = now_unix_ms();
    let track_id = TrackIdentity {
        aumid: raw_aumid.clone(),
        title: title.clone(),
        artist: artist.clone(),
    };
    let resolved_tl = timeline_tracker.resolve(
        track_id,
        TimelineSample {
            raw_pos_sec: raw_anchor_pos,
            duration_sec,
            last_updated_ticks,
            is_playing,
            playback_rate,
            now_ms,
        },
    );
    let mut anchor_position_sec = resolved_tl.anchor_pos_sec;
    let mut anchor_updated_unix_ms = resolved_tl.anchor_updated_unix_ms;
    let duration_sec = resolved_tl.effective_duration_sec;
    if resolved_tl.track_changed {
        *seek_hold = None;
    }

    // Keep optimistic seek target briefly until player settles near the target
    if let Some(hold) = seek_hold.as_ref() {
        let player_updated =
            last_updated_ticks != 0 && last_updated_ticks != hold.pre_seek_updated_ticks;
        let updated_extrap = extrapolate_position(
            raw_anchor_pos,
            win_ticks_to_unix_ms(last_updated_ticks).unwrap_or(now_ms),
            now_ms,
            duration_sec,
            is_playing,
            playback_rate,
        );
        let close_to_target = (updated_extrap - hold.target_pos_sec).abs() <= 3.5;
        let moved_toward_target = (updated_extrap - hold.target_pos_sec).abs()
            < (hold.pre_seek_pos_sec - hold.target_pos_sec).abs() - 0.5;
        let settled_after_seek = win_ticks_to_unix_ms(last_updated_ticks)
            .is_some_and(|ms| ms >= hold.set_at_unix_ms + 250.0)
            && moved_toward_target;
        if Instant::now() >= hold.until
            || (player_updated && (close_to_target || settled_after_seek))
        {
            *seek_hold = None;
        } else {
            anchor_position_sec = if duration_sec > 0.0 {
                hold.target_pos_sec.clamp(0.0, duration_sec)
            } else {
                hold.target_pos_sec.max(0.0)
            };
            anchor_updated_unix_ms = hold.set_at_unix_ms;
        }
    }

    let position_sec = extrapolate_position(
        anchor_position_sec,
        anchor_updated_unix_ms,
        now_ms,
        duration_sec,
        is_playing,
        playback_rate,
    );
    let can_seek = controls_seek && duration_sec > 1.0;

    let source_aumid = raw_aumid.clone();
    let cache_key = (raw_aumid, title.clone(), artist.clone(), album.clone());
    let thumbnail_data_url = resolve_thumbnail(
        thumb_cache,
        cache_key,
        Instant::now(),
        force_thumb_refresh,
        || props_opt.as_ref().and_then(read_thumbnail_data_url),
    );

    MediaState {
        has_session: true,
        title,
        artist,
        album,
        source_app,
        source_aumid,
        is_playing,
        position_sec,
        duration_sec,
        can_seek,
        thumbnail_data_url,
        anchor_position_sec,
        anchor_updated_unix_ms,
        playback_rate,
        seek_rejected: false,
    }
}

fn read_session_state(
    manager: &GlobalSystemMediaTransportControlsSessionManager,
    thumb_cache: &mut Option<ThumbCache>,
    timeline_tracker: &mut TrackTimelineTracker,
    seek_hold: &mut Option<OptimisticSeekHold>,
) -> MediaState {
    let Some(session) = pick_best_session(manager) else {
        *thumb_cache = None;
        timeline_tracker.reset();
        *seek_hold = None;
        return MediaState::default();
    };
    read_session_state_from_session(&session, thumb_cache, timeline_tracker, seek_hold, true)
}

fn states_meaningfully_different(a: &MediaState, b: &MediaState) -> bool {
    a.has_session != b.has_session
        || a.is_playing != b.is_playing
        || a.title != b.title
        || a.artist != b.artist
        || a.album != b.album
        || a.source_app != b.source_app
        || a.source_aumid != b.source_aumid
        || a.can_seek != b.can_seek
        || a.thumbnail_data_url != b.thumbnail_data_url
        || a.seek_rejected != b.seek_rejected
        || (a.anchor_position_sec - b.anchor_position_sec).abs() >= 0.15
        || ((a.is_playing || b.is_playing)
            && (a.anchor_updated_unix_ms - b.anchor_updated_unix_ms).abs() >= 80.0)
        || (a.duration_sec - b.duration_sec).abs() >= 0.5
        || (a.playback_rate - b.playback_rate).abs() >= 0.01
}

type OnSessionsChangeCallback = Box<dyn Fn(Vec<MediaSessionInfoDto>) + Send + Sync>;

pub struct MediaController {
    tx: mpsc::Sender<MediaCmd>,
    latest: Arc<RwLock<MediaState>>,
    sessions: Arc<RwLock<Vec<MediaSessionInfoDto>>>,
}

impl MediaController {
    pub fn new(on_change: Option<Box<dyn Fn(MediaState) + Send + Sync>>) -> Arc<Self> {
        Self::new_with_sessions(on_change, None)
    }

    pub fn new_with_sessions(
        on_change: Option<Box<dyn Fn(MediaState) + Send + Sync>>,
        on_sessions_change: Option<OnSessionsChangeCallback>,
    ) -> Arc<Self> {
        let (tx, rx) = mpsc::channel::<MediaCmd>();
        let tx_worker = tx.clone();
        let latest = Arc::new(RwLock::new(MediaState::default()));
        let latest_worker = Arc::clone(&latest);
        let sessions = Arc::new(RwLock::new(Vec::new()));
        let sessions_worker = Arc::clone(&sessions);

        thread::Builder::new()
            .name("media-smtc-worker".to_string())
            .spawn(move || unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);

                let mut mgr_sub: Option<ManagerSubscription> = None;
                let mut sess_sub: Option<SessionSubscription> = None;
                let mut thumb_cache: Option<ThumbCache> = None;
                let mut timeline_tracker = TrackTimelineTracker::new();
                let mut seek_hold: Option<OptimisticSeekHold> = None;
                let mut track_switch_hold_until: Option<Instant> = None;
                let mut prev_state = MediaState::default();
                let mut pinned_aumid: Option<String> = None;
                let mut prev_sessions: Vec<MediaSessionInfoDto> = Vec::new();

                let ensure_manager = |mgr_sub: &mut Option<ManagerSubscription>| {
                    if mgr_sub.is_none() {
                        if let Some(mgr) = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
                            .ok()
                            .and_then(|op| op.get().ok())
                        {
                            *mgr_sub = Some(ManagerSubscription::new(mgr, &tx_worker));
                        }
                    }
                };

                ensure_manager(&mut mgr_sub);
                if let Some(sub) = mgr_sub.as_ref() {
                    let st = Self::sync_and_read(
                        &sub.manager,
                        &tx_worker,
                        &mut sess_sub,
                        &mut thumb_cache,
                        &mut timeline_tracker,
                        &mut seek_hold,
                        &mut track_switch_hold_until,
                        &mut pinned_aumid,
                        &latest_worker,
                        &sessions_worker,
                        &mut prev_state,
                        &mut prev_sessions,
                        on_change.as_deref(),
                        on_sessions_change.as_deref(),
                        true,
                    );
                    *latest_worker.write().unwrap_or_else(|e| e.into_inner()) = st;
                }

                loop {
                    match rx.recv_timeout(Duration::from_millis(300)) {
                        Ok(cmd) => {
                            ensure_manager(&mut mgr_sub);
                            let mgr_opt = mgr_sub.as_ref().map(|s| &s.manager);
                            match cmd {
                                MediaCmd::RefreshNow | MediaCmd::MediaPropertiesUpdated => {
                                    let mut force_thumb =
                                        matches!(cmd, MediaCmd::MediaPropertiesUpdated);
                                    let mut handled_action = false;
                                    // Coalesce bursty WinRT events arriving within the same tick
                                    while let Ok(next) = rx.try_recv() {
                                        match next {
                                            MediaCmd::RefreshNow => {}
                                            MediaCmd::MediaPropertiesUpdated => {
                                                force_thumb = true;
                                            }
                                            other => {
                                                handled_action = true;
                                                Self::handle_action_cmd(
                                                    other,
                                                    mgr_opt,
                                                    &tx_worker,
                                                    &mut sess_sub,
                                                    &mut thumb_cache,
                                                    &mut timeline_tracker,
                                                    &mut seek_hold,
                                                    &mut track_switch_hold_until,
                                                    &mut pinned_aumid,
                                                    &latest_worker,
                                                    &sessions_worker,
                                                    &mut prev_state,
                                                    &mut prev_sessions,
                                                    on_change.as_deref(),
                                                    on_sessions_change.as_deref(),
                                                );
                                            }
                                        }
                                    }
                                    if !handled_action {
                                        if let Some(mgr) = mgr_opt {
                                            Self::sync_and_read(
                                                mgr,
                                                &tx_worker,
                                                &mut sess_sub,
                                                &mut thumb_cache,
                                                &mut timeline_tracker,
                                                &mut seek_hold,
                                                &mut track_switch_hold_until,
                                                &mut pinned_aumid,
                                                &latest_worker,
                                                &sessions_worker,
                                                &mut prev_state,
                                                &mut prev_sessions,
                                                on_change.as_deref(),
                                                on_sessions_change.as_deref(),
                                                force_thumb,
                                            );
                                        }
                                    }
                                }
                                other => {
                                    Self::handle_action_cmd(
                                        other,
                                        mgr_opt,
                                        &tx_worker,
                                        &mut sess_sub,
                                        &mut thumb_cache,
                                        &mut timeline_tracker,
                                        &mut seek_hold,
                                        &mut track_switch_hold_until,
                                        &mut pinned_aumid,
                                        &latest_worker,
                                        &sessions_worker,
                                        &mut prev_state,
                                        &mut prev_sessions,
                                        on_change.as_deref(),
                                        on_sessions_change.as_deref(),
                                    );
                                }
                            }
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => {
                            ensure_manager(&mut mgr_sub);
                            if let Some(sub) = mgr_sub.as_ref() {
                                Self::sync_and_read(
                                    &sub.manager,
                                    &tx_worker,
                                    &mut sess_sub,
                                    &mut thumb_cache,
                                    &mut timeline_tracker,
                                    &mut seek_hold,
                                    &mut track_switch_hold_until,
                                    &mut pinned_aumid,
                                    &latest_worker,
                                    &sessions_worker,
                                    &mut prev_state,
                                    &mut prev_sessions,
                                    on_change.as_deref(),
                                    on_sessions_change.as_deref(),
                                    false,
                                );
                            }
                        }
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                }

                drop(sess_sub);
                drop(mgr_sub);
                CoUninitialize();
            })
            .expect("Failed to spawn media-smtc-worker thread");

        Arc::new(Self {
            tx,
            latest,
            sessions,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_action_cmd(
        cmd: MediaCmd,
        mgr_opt: Option<&GlobalSystemMediaTransportControlsSessionManager>,
        tx_worker: &mpsc::Sender<MediaCmd>,
        sess_sub: &mut Option<SessionSubscription>,
        thumb_cache: &mut Option<ThumbCache>,
        timeline_tracker: &mut TrackTimelineTracker,
        seek_hold: &mut Option<OptimisticSeekHold>,
        track_switch_hold_until: &mut Option<Instant>,
        pinned_aumid: &mut Option<String>,
        latest_worker: &RwLock<MediaState>,
        sessions_worker: &RwLock<Vec<MediaSessionInfoDto>>,
        prev_state: &mut MediaState,
        prev_sessions: &mut Vec<MediaSessionInfoDto>,
        on_change: Option<&(dyn Fn(MediaState) + Send + Sync)>,
        on_sessions_change: Option<&(dyn Fn(Vec<MediaSessionInfoDto>) + Send + Sync)>,
    ) {
        match cmd {
            MediaCmd::RefreshNow | MediaCmd::MediaPropertiesUpdated => {}
            MediaCmd::SelectSession(target_aumid, reply) => {
                *pinned_aumid = target_aumid
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                *thumb_cache = None;
                timeline_tracker.reset();
                *seek_hold = None;
                *track_switch_hold_until = None;
                let st = Self::sync_and_read_opt(
                    mgr_opt,
                    tx_worker,
                    sess_sub,
                    thumb_cache,
                    timeline_tracker,
                    seek_hold,
                    track_switch_hold_until,
                    pinned_aumid,
                    latest_worker,
                    sessions_worker,
                    prev_state,
                    prev_sessions,
                    on_change,
                    on_sessions_change,
                    true,
                );
                let _ = reply.send(Ok(st));
            }
            MediaCmd::PlayPause(reply) => {
                let res = Self::exec_on_session(mgr_opt, pinned_aumid.as_deref(), |s| {
                    let _ = s.TryTogglePlayPauseAsync()?.get()?;
                    Ok(())
                });
                thread::sleep(Duration::from_millis(60));
                let st = Self::sync_and_read_opt(
                    mgr_opt,
                    tx_worker,
                    sess_sub,
                    thumb_cache,
                    timeline_tracker,
                    seek_hold,
                    track_switch_hold_until,
                    pinned_aumid,
                    latest_worker,
                    sessions_worker,
                    prev_state,
                    prev_sessions,
                    on_change,
                    on_sessions_change,
                    false,
                );
                let _ = reply.send(res.map(|_| st));
            }
            MediaCmd::Next(reply) => {
                *seek_hold = None;
                if prev_state.has_session
                    && (prev_state.is_playing || !prev_state.title.trim().is_empty())
                {
                    *track_switch_hold_until =
                        Some(Instant::now() + Duration::from_millis(1100));
                }
                let res = Self::exec_on_session(mgr_opt, pinned_aumid.as_deref(), |s| {
                    let _ = s.TrySkipNextAsync()?.get()?;
                    Ok(())
                });
                thread::sleep(Duration::from_millis(120));
                let st = Self::sync_and_read_opt(
                    mgr_opt,
                    tx_worker,
                    sess_sub,
                    thumb_cache,
                    timeline_tracker,
                    seek_hold,
                    track_switch_hold_until,
                    pinned_aumid,
                    latest_worker,
                    sessions_worker,
                    prev_state,
                    prev_sessions,
                    on_change,
                    on_sessions_change,
                    true,
                );
                let _ = reply.send(res.map(|_| st));
            }
            MediaCmd::Prev(reply) => {
                *seek_hold = None;
                if prev_state.has_session
                    && (prev_state.is_playing || !prev_state.title.trim().is_empty())
                {
                    *track_switch_hold_until =
                        Some(Instant::now() + Duration::from_millis(1100));
                }
                let res = Self::exec_on_session(mgr_opt, pinned_aumid.as_deref(), |s| {
                    let _ = s.TrySkipPreviousAsync()?.get()?;
                    Ok(())
                });
                thread::sleep(Duration::from_millis(120));
                let st = Self::sync_and_read_opt(
                    mgr_opt,
                    tx_worker,
                    sess_sub,
                    thumb_cache,
                    timeline_tracker,
                    seek_hold,
                    track_switch_hold_until,
                    pinned_aumid,
                    latest_worker,
                    sessions_worker,
                    prev_state,
                    prev_sessions,
                    on_change,
                    on_sessions_change,
                    true,
                );
                let _ = reply.send(res.map(|_| st));
            }
            MediaCmd::Seek(pos_sec, reply) => {
                let mut accepted = false;
                let res = Self::exec_on_session(mgr_opt, pinned_aumid.as_deref(), |s| {
                    let tl = s.GetTimelineProperties()?;
                    let start = tl.StartTime().map(|t| t.Duration).unwrap_or(0);
                    let end = tl.EndTime().map(|t| t.Duration).unwrap_or(0);
                    let pos = tl.Position().map(|t| t.Duration).unwrap_or(0);
                    let min_seek = tl.MinSeekTime().map(|t| t.Duration).unwrap_or(0);
                    let max_seek = tl.MaxSeekTime().map(|t| t.Duration).unwrap_or(0);
                    let pre_updated = tl.LastUpdatedTime().map(|d| d.UniversalTime).unwrap_or(0);

                    let clamped_target =
                        clamp_seek_target_ticks(pos_sec, start, end, min_seek, max_seek);
                    let ok = s.TryChangePlaybackPositionAsync(clamped_target)?.get()?;
                    accepted = ok;
                    if ok {
                        timeline_tracker.notify_user_seek();
                        *seek_hold = Some(OptimisticSeekHold {
                            until: Instant::now() + Duration::from_millis(1000),
                            pre_seek_updated_ticks: pre_updated,
                            pre_seek_pos_sec: ticks_to_secs(pos.saturating_sub(start)),
                            target_pos_sec: ticks_to_secs(clamped_target.saturating_sub(start)),
                            set_at_unix_ms: now_unix_ms(),
                        });
                    }
                    Ok(())
                });

                thread::sleep(Duration::from_millis(45));
                let mut st = Self::sync_and_read_opt(
                    mgr_opt,
                    tx_worker,
                    sess_sub,
                    thumb_cache,
                    timeline_tracker,
                    seek_hold,
                    track_switch_hold_until,
                    pinned_aumid,
                    latest_worker,
                    sessions_worker,
                    prev_state,
                    prev_sessions,
                    on_change,
                    on_sessions_change,
                    false,
                );
                if res.is_ok() && !accepted {
                    st.seek_rejected = true;
                }
                let _ = reply.send(res.map(|_| st));
            }
        }
    }

    fn exec_on_session<F>(
        manager: Option<&GlobalSystemMediaTransportControlsSessionManager>,
        pinned_aumid: Option<&str>,
        op: F,
    ) -> Result<(), String>
    where
        F: FnOnce(&GlobalSystemMediaTransportControlsSession) -> windows::core::Result<()>,
    {
        let mgr = manager.ok_or_else(|| "SMTC manager unavailable".to_string())?;
        let session = pick_best_session_with_pin(mgr, pinned_aumid)
            .ok_or_else(|| "No active media session".to_string())?;
        op(&session).map_err(|e| format!("SMTC command failed: {e:?}"))
    }

    #[allow(clippy::too_many_arguments)]
    fn sync_and_read_opt(
        manager: Option<&GlobalSystemMediaTransportControlsSessionManager>,
        tx_worker: &mpsc::Sender<MediaCmd>,
        sess_sub: &mut Option<SessionSubscription>,
        thumb_cache: &mut Option<ThumbCache>,
        timeline_tracker: &mut TrackTimelineTracker,
        seek_hold: &mut Option<OptimisticSeekHold>,
        track_switch_hold_until: &mut Option<Instant>,
        pinned_aumid: &mut Option<String>,
        latest: &RwLock<MediaState>,
        sessions_lock: &RwLock<Vec<MediaSessionInfoDto>>,
        prev_state: &mut MediaState,
        prev_sessions: &mut Vec<MediaSessionInfoDto>,
        on_change: Option<&(dyn Fn(MediaState) + Send + Sync)>,
        on_sessions_change: Option<&(dyn Fn(Vec<MediaSessionInfoDto>) + Send + Sync)>,
        force_thumb_refresh: bool,
    ) -> MediaState {
        match manager {
            Some(mgr) => Self::sync_and_read(
                mgr,
                tx_worker,
                sess_sub,
                thumb_cache,
                timeline_tracker,
                seek_hold,
                track_switch_hold_until,
                pinned_aumid,
                latest,
                sessions_lock,
                prev_state,
                prev_sessions,
                on_change,
                on_sessions_change,
                force_thumb_refresh,
            ),
            None => MediaState::default(),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn sync_and_read(
        manager: &GlobalSystemMediaTransportControlsSessionManager,
        tx_worker: &mpsc::Sender<MediaCmd>,
        sess_sub: &mut Option<SessionSubscription>,
        thumb_cache: &mut Option<ThumbCache>,
        timeline_tracker: &mut TrackTimelineTracker,
        seek_hold: &mut Option<OptimisticSeekHold>,
        track_switch_hold_until: &mut Option<Instant>,
        pinned_aumid: &mut Option<String>,
        latest: &RwLock<MediaState>,
        sessions_lock: &RwLock<Vec<MediaSessionInfoDto>>,
        prev_state: &mut MediaState,
        prev_sessions: &mut Vec<MediaSessionInfoDto>,
        on_change: Option<&(dyn Fn(MediaState) + Send + Sync)>,
        on_sessions_change: Option<&(dyn Fn(Vec<MediaSessionInfoDto>) + Send + Sync)>,
        force_thumb_refresh: bool,
    ) -> MediaState {
        let best = pick_best_session_with_pin(manager, pinned_aumid.as_deref());
        let selected_aumid = best.as_ref().map(session_aumid);
        let session_list = enumerate_media_sessions(manager, selected_aumid.as_deref());
        if let Some(ref pin) = *pinned_aumid {
            let pin_low = pin.trim().to_ascii_lowercase();
            let still_alive = session_list
                .iter()
                .any(|s| s.aumid.trim().to_ascii_lowercase() == pin_low);
            if !still_alive {
                *pinned_aumid = None;
            }
        }
        if session_list != *prev_sessions {
            *prev_sessions = session_list.clone();
            *sessions_lock.write().unwrap_or_else(|e| e.into_inner()) = session_list.clone();
            if let Some(cb) = on_sessions_change {
                cb(session_list);
            }
        }

        let raw_st = match best {
            Some(session) => {
                let raw_ptr = session.as_raw() as usize;
                let aumid = session_aumid(&session);
                let prev_aumid = sess_sub.as_ref().map(|sub| sub.aumid.as_str());
                let needs_resub = match sess_sub.as_ref() {
                    Some(sub) => sub.raw_ptr != raw_ptr || sub.aumid != aumid,
                    None => true,
                };
                if needs_resub {
                    if prev_aumid.is_some_and(|p| p != aumid) {
                        *seek_hold = None;
                    }
                    *sess_sub = Some(SessionSubscription::new(session.clone(), aumid, tx_worker));
                }
                read_session_state_from_session(
                    &session,
                    thumb_cache,
                    timeline_tracker,
                    seek_hold,
                    force_thumb_refresh || needs_resub,
                )
            }
            None => {
                *sess_sub = None;
                MediaState::default()
            }
        };

        let now = Instant::now();
        let st = if should_hold_prev_during_track_switch(prev_state, &raw_st) {
            let until = *track_switch_hold_until
                .get_or_insert_with(|| now + Duration::from_millis(1100));
            if now < until {
                prev_state.clone()
            } else {
                *track_switch_hold_until = None;
                *thumb_cache = None;
                timeline_tracker.reset();
                *seek_hold = None;
                raw_st
            }
        } else {
            *track_switch_hold_until = None;
            if !raw_st.has_session {
                *thumb_cache = None;
                timeline_tracker.reset();
                *seek_hold = None;
            }
            raw_st
        };

        if states_meaningfully_different(&st, prev_state) {
            *prev_state = st.clone();
            *latest.write().unwrap_or_else(|e| e.into_inner()) = st.clone();
            if let Some(cb) = on_change {
                cb(st.clone());
            }
        }
        st
    }

    pub fn get_state(&self) -> MediaState {
        self.latest
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn get_sessions(&self) -> Vec<MediaSessionInfoDto> {
        self.sessions
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn select_session(&self, aumid: Option<String>) -> Result<MediaState, String> {
        let (tx, rx) = mpsc::channel();
        self.tx
            .send(MediaCmd::SelectSession(aumid, tx))
            .map_err(|e| format!("Media worker closed: {e}"))?;
        rx.recv().map_err(|e| format!("Media reply error: {e}"))?
    }

    pub fn play_pause(&self) -> Result<MediaState, String> {
        let (tx, rx) = mpsc::channel();
        self.tx
            .send(MediaCmd::PlayPause(tx))
            .map_err(|e| format!("Media worker closed: {e}"))?;
        rx.recv().map_err(|e| format!("Media reply error: {e}"))?
    }

    pub fn next(&self) -> Result<MediaState, String> {
        let (tx, rx) = mpsc::channel();
        self.tx
            .send(MediaCmd::Next(tx))
            .map_err(|e| format!("Media worker closed: {e}"))?;
        rx.recv().map_err(|e| format!("Media reply error: {e}"))?
    }

    pub fn prev(&self) -> Result<MediaState, String> {
        let (tx, rx) = mpsc::channel();
        self.tx
            .send(MediaCmd::Prev(tx))
            .map_err(|e| format!("Media worker closed: {e}"))?;
        rx.recv().map_err(|e| format!("Media reply error: {e}"))?
    }

    pub fn seek(&self, position_sec: f64) -> Result<MediaState, String> {
        let (tx, rx) = mpsc::channel();
        self.tx
            .send(MediaCmd::Seek(position_sec.max(0.0), tx))
            .map_err(|e| format!("Media worker closed: {e}"))?;
        rx.recv().map_err(|e| format!("Media reply error: {e}"))?
    }

    /// One-shot hardware/WinRT probe for `--smoke-test`.
    pub fn probe_once() -> Result<MediaState, String> {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let mgr = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
                .map_err(|e| format!("SMTC RequestAsync failed: {e:?}"))?
                .get()
                .map_err(|e| format!("SMTC manager get failed: {e:?}"))?;
            let mut cache = None;
            let mut tracker = TrackTimelineTracker::new();
            let mut hold = None;
            let state = read_session_state(&mgr, &mut cache, &mut tracker, &mut hold);
            CoUninitialize();
            Ok(state)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_encodes_standard_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn pretty_app_maps_known_aumids() {
        assert_eq!(pretty_source_app("Spotify.exe"), "Spotify");
        assert_eq!(pretty_source_app("MSEdge"), "Edge");
        assert_eq!(pretty_source_app("Google.Chrome"), "Chrome");
        assert_eq!(
            pretty_source_app("AppleInc.AppleMusicWin_nzyj5cx40ttqa!App"),
            "Apple Music"
        );
    }

    #[test]
    fn mime_detection_handles_content_type_and_magic_bytes() {
        assert_eq!(detect_image_mime(&[], "image/png"), "image/png");
        assert_eq!(detect_image_mime(&[0x89, 0x50, 0x4E, 0x47, 0x0D], ""), "image/png");
        assert_eq!(detect_image_mime(b"RIFF1234WEBP", ""), "image/webp");
        assert_eq!(detect_image_mime(&[0xFF, 0xD8, 0xFF], ""), "image/jpeg");
    }

    #[test]
    fn ticks_and_secs_roundtrip_and_clamp() {
        assert_eq!(ticks_to_secs(-50), 0.0);
        assert_eq!(ticks_to_secs(25_000_000), 2.5);
        assert_eq!(secs_to_ticks(2.5), 25_000_000);
        assert_eq!(secs_to_ticks(-1.0), 0);
        assert_eq!(secs_to_ticks(f64::NAN), 0);
    }

    #[test]
    fn win_ticks_to_unix_ms_converts_epoch_cleanly() {
        assert_eq!(win_ticks_to_unix_ms(0), None);
        assert_eq!(win_ticks_to_unix_ms(WINDOWS_TO_UNIX_EPOCH_TICKS), None);
        // 1.5 seconds after Unix epoch
        let ticks = WINDOWS_TO_UNIX_EPOCH_TICKS + 15_000_000;
        assert_eq!(win_ticks_to_unix_ms(ticks), Some(1500.0));
    }

    #[test]
    fn extrapolate_position_advances_only_when_playing() {
        let p_playing = extrapolate_position(30.0, 10_000.0, 15_000.0, 180.0, true, 1.0);
        assert!((p_playing - 35.0).abs() < 1e-6);

        let p_fast = extrapolate_position(30.0, 10_000.0, 14_000.0, 180.0, true, 1.5);
        assert!((p_fast - 36.0).abs() < 1e-6);

        let p_paused = extrapolate_position(30.0, 10_000.0, 20_000.0, 180.0, false, 1.0);
        assert!((p_paused - 30.0).abs() < 1e-6);

        let p_clamped = extrapolate_position(175.0, 10_000.0, 25_000.0, 180.0, true, 1.0);
        assert!((p_clamped - 180.0).abs() < 1e-6);
    }

    #[test]
    fn clamp_seek_target_respects_min_max_and_end_bounds() {
        // Explicit min/max seek window
        let t1 = clamp_seek_target_ticks(500.0, 0, 2_000_000_000, 100_000_000, 1_800_000_000);
        assert_eq!(t1, 1_800_000_000);

        // Fallback to start/end when min_seek == max_seek == 0
        let t2 = clamp_seek_target_ticks(999.0, 100_000_000, 1_000_000_000, 0, 0);
        assert_eq!(t2, 1_000_000_000);

        // Valid middle seek relative to start
        let t3 = clamp_seek_target_ticks(12.0, 50_000_000, 2_000_000_000, 0, 0);
        assert_eq!(t3, 170_000_000);
    }

    #[test]
    fn thumb_cache_retries_until_delayed_artwork_arrives() {
        let mut cache = None;
        let key = (
            "BitChord.exe".to_string(),
            "Song A".to_string(),
            "Artist A".to_string(),
            "Album A".to_string(),
        );
        let t0 = Instant::now();

        // First read happens before player publishes Thumbnail -> returns None, not poisoned
        let first = resolve_thumbnail(&mut cache, key.clone(), t0, false, || None);
        assert_eq!(first, None);

        // MediaPropertiesChanged triggers immediate retry (force_refresh = true) -> gets art
        let second = resolve_thumbnail(
            &mut cache,
            key.clone(),
            t0 + Duration::from_millis(80),
            true,
            || Some("data:image/jpeg;base64,AAA".to_string()),
        );
        assert_eq!(second.as_deref(), Some("data:image/jpeg;base64,AAA"));

        // Subsequent timeline ticks hit cache without calling fetch
        let mut called = false;
        let third = resolve_thumbnail(&mut cache, key, t0 + Duration::from_millis(200), false, || {
            called = true;
            None
        });
        assert!(!called);
        assert_eq!(third.as_deref(), Some("data:image/jpeg;base64,AAA"));
    }

    #[test]
    fn thumb_cache_retries_on_backoff_without_event() {
        let mut cache = None;
        let key = (
            "Spotify.exe".to_string(),
            "Song B".to_string(),
            "Artist B".to_string(),
            String::new(),
        );
        let t0 = Instant::now();

        assert_eq!(resolve_thumbnail(&mut cache, key.clone(), t0, false, || None), None);

        // Too early (100ms < 350ms backoff) -> skipped
        let mut called_early = false;
        assert_eq!(
            resolve_thumbnail(&mut cache, key.clone(), t0 + Duration::from_millis(100), false, || {
                called_early = true;
                Some("data:image/jpeg;base64,BBB".to_string())
            }),
            None
        );
        assert!(!called_early);

        // After backoff expires -> retries automatically and caches art
        let after = resolve_thumbnail(&mut cache, key, t0 + Duration::from_millis(400), false, || {
            Some("data:image/jpeg;base64,BBB".to_string())
        });
        assert_eq!(after.as_deref(), Some("data:image/jpeg;base64,BBB"));
    }

    #[test]
    fn thumb_cache_preserves_existing_art_on_transient_none_and_updates_on_new_art() {
        let mut cache = None;
        let key = (
            "Chrome".to_string(),
            "Track".to_string(),
            "Band".to_string(),
            String::new(),
        );
        let t0 = Instant::now();

        let initial = resolve_thumbnail(&mut cache, key.clone(), t0, true, || {
            Some("data:image/jpeg;base64,FIRST".to_string())
        });
        assert_eq!(initial.as_deref(), Some("data:image/jpeg;base64,FIRST"));

        // Forced refresh where Thumbnail temporarily returns None preserves existing cover
        let transient =
            resolve_thumbnail(&mut cache, key.clone(), t0 + Duration::from_secs(1), true, || None);
        assert_eq!(transient.as_deref(), Some("data:image/jpeg;base64,FIRST"));

        // Forced refresh with updated cover replaces cached art
        let updated = resolve_thumbnail(&mut cache, key, t0 + Duration::from_secs(2), true, || {
            Some("data:image/jpeg;base64,SECOND".to_string())
        });
        assert_eq!(updated.as_deref(), Some("data:image/jpeg;base64,SECOND"));
    }

    #[test]
    fn normalize_thumbnail_downscales_large_images_and_rejects_truncated_jpeg() {
        // Truncated JPEG magic header must be rejected so retry can succeed later
        let truncated = [
            0xFFu8, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1,
        ];
        assert_eq!(normalize_thumbnail_bytes(&truncated, "image/jpeg"), None);

        // Oversized 600x600 opaque RGBA image gets normalized & downscaled to <= 256px JPEG data URL
        let rgba: Vec<u8> = std::iter::repeat([120u8, 140, 200, 255])
            .take(600 * 600)
            .flatten()
            .collect();
        let mut png_bytes = Vec::new();
        PngEncoder::new(&mut png_bytes)
            .write_image(&rgba, 600, 600, ExtendedColorType::Rgba8)
            .unwrap();
        let data_url = normalize_thumbnail_bytes(&png_bytes, "image/png").unwrap();
        assert!(data_url.starts_with("data:image/jpeg;base64,"));
        assert!(data_url.len() < 16_000);
    }

    #[test]
    fn ignored_smtc_sources_filter_system_utilities_only() {
        assert!(is_ignored_smtc_source("Microsoft.ScreenSketch_8wekyb3d8bbwe!App"));
        assert!(is_ignored_smtc_source("Microsoft.ScreenSketch"));
        assert!(is_ignored_smtc_source("Microsoft.Windows.ShellExperienceHost_cw5n1h2txyewy!App"));
        assert!(is_ignored_smtc_source("screenclippinghost.exe"));
        assert!(is_ignored_smtc_source("LockApp.exe"));
        assert!(is_ignored_smtc_source("SearchHost.exe"));
        assert!(is_ignored_smtc_source("ImmersiveControlPanel"));

        assert!(!is_ignored_smtc_source("Spotify.exe"));
        assert!(!is_ignored_smtc_source("msedge.exe"));
        assert!(!is_ignored_smtc_source("Google.Chrome"));
        assert!(!is_ignored_smtc_source("AppleInc.AppleMusicWin_nzyj5cx40ttqa!App"));
    }

    #[test]
    fn track_switch_hold_retains_prev_on_transient_empty_only() {
        let playing = MediaState {
            has_session: true,
            title: "Track One".to_string(),
            is_playing: true,
            ..Default::default()
        };
        let paused_titled = MediaState {
            has_session: true,
            title: "Track One".to_string(),
            is_playing: false,
            ..Default::default()
        };
        let empty_blip = MediaState::default();
        let blank_paused = MediaState {
            has_session: true,
            title: "   ".to_string(),
            is_playing: false,
            ..Default::default()
        };
        let next_track = MediaState {
            has_session: true,
            title: "Track Two".to_string(),
            is_playing: true,
            ..Default::default()
        };

        let blank_playing = MediaState {
            has_session: true,
            title: String::new(),
            artist: String::new(),
            is_playing: true,
            ..Default::default()
        };

        assert!(should_hold_prev_during_track_switch(&playing, &empty_blip));
        assert!(should_hold_prev_during_track_switch(&playing, &blank_paused));
        assert!(should_hold_prev_during_track_switch(&playing, &blank_playing));
        assert!(should_hold_prev_during_track_switch(&paused_titled, &empty_blip));
        assert!(!should_hold_prev_during_track_switch(&playing, &next_track));
        assert!(!should_hold_prev_during_track_switch(&empty_blip, &empty_blip));
    }
}
