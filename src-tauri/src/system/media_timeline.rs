use crate::system::media_smtc::{extrapolate_position, win_ticks_to_unix_ms};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrackIdentity {
    pub aumid: String,
    pub title: String,
    pub artist: String,
}

impl TrackIdentity {
    pub fn is_named(&self) -> bool {
        !self.title.trim().is_empty() || !self.artist.trim().is_empty()
    }
}

#[derive(Debug, Clone, Copy)]
pub struct TimelineSample {
    pub raw_pos_sec: f64,
    pub duration_sec: f64,
    pub last_updated_ticks: i64,
    pub is_playing: bool,
    pub playback_rate: f64,
    pub now_ms: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ResolvedTimeline {
    pub anchor_pos_sec: f64,
    pub anchor_updated_unix_ms: f64,
    pub effective_duration_sec: f64,
    pub track_changed: bool,
}

struct SyntheticAnchor {
    track: TrackIdentity,
    is_playing: bool,
    raw_pos_sec: f64,
    updated_unix_ms: f64,
}

/// Guards against players that emit `MediaPropertiesChanged` on track change
/// while leaving stale `TimelineProperties` (or flushing a late end-of-track
/// timestamp for the previous track) in SMTC.
#[derive(Default)]
pub struct TrackTimelineTracker {
    last_track: Option<TrackIdentity>,
    last_updated_ticks: i64,
    last_raw_pos_sec: f64,
    last_duration_sec: f64,
    last_anchor_pos_sec: f64,
    last_anchor_updated_ms: f64,
    last_is_playing: bool,
    last_playback_rate: f64,
    last_timeline_reset_ms: Option<f64>,
    awaiting_fresh_timeline: bool,
    stale_updated_ticks: i64,
    stale_raw_pos_sec: f64,
    stale_duration_sec: f64,
    prev_track_duration_sec: f64,
    track_started_at_ms: f64,
    awaiting_paused_pos_sec: Option<f64>,
    awaiting_paused_at_ms: Option<f64>,
    synth_anchor: Option<SyntheticAnchor>,
}

impl TrackTimelineTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reset(&mut self) {
        *self = Self::default();
    }

    pub fn is_tracking_named_aumid(&self, aumid: &str) -> bool {
        self.last_track
            .as_ref()
            .is_some_and(|t| t.is_named() && t.aumid == aumid)
    }

    pub fn notify_user_seek(&mut self) {
        self.awaiting_fresh_timeline = false;
        self.awaiting_paused_pos_sec = None;
        self.awaiting_paused_at_ms = None;
        self.synth_anchor = None;
    }

    pub fn resolve(&mut self, track: TrackIdentity, sample: TimelineSample) -> ResolvedTimeline {
        let mut track_changed = false;
        let rate = if sample.playback_rate.is_finite() && sample.playback_rate > 0.0 {
            sample.playback_rate
        } else {
            1.0
        };
        let prev_rate = if self.last_playback_rate.is_finite() && self.last_playback_rate > 0.0 {
            self.last_playback_rate
        } else {
            1.0
        };

        let sample_ticks_ms = win_ticks_to_unix_ms(sample.last_updated_ticks);
        let sample_extrapolated = extrapolate_position(
            sample.raw_pos_sec,
            sample_ticks_ms.unwrap_or(0.0),
            sample.now_ms,
            sample.duration_sec,
            sample.is_playing,
            rate,
        );
        let effective_sample_pos = sample.raw_pos_sec.max(sample_extrapolated);

        let prev_extrapolated_pos = extrapolate_position(
            self.last_anchor_pos_sec,
            self.last_anchor_updated_ms,
            sample.now_ms,
            self.last_duration_sec,
            self.last_is_playing,
            prev_rate,
        );

        let cross_app_switch = self
            .last_track
            .as_ref()
            .is_some_and(|prev_track| prev_track.aumid != track.aumid);
        if cross_app_switch {
            self.reset();
            track_changed = true;
        } else if let Some(prev_track) = self.last_track.as_ref() {
            if prev_track != &track && (prev_track.is_named() || track.is_named()) {
                track_changed = true;
                self.synth_anchor = None;

                let at_track_end =
                    sample.duration_sec > 5.0 && effective_sample_pos >= sample.duration_sec - 2.5;
                let same_duration_nonzero = effective_sample_pos > 3.0
                    && sample.duration_sec > 0.0
                    && (sample.duration_sec - self.last_duration_sec).abs() < 1.0;
                let near_prev_extrapolated = effective_sample_pos > 3.0
                    && (effective_sample_pos - prev_extrapolated_pos).abs() < 4.5;
                let old_timestamp = sample_ticks_ms.is_some_and(|ms| ms < sample.now_ms - 1500.0)
                    && effective_sample_pos > 3.0;
                let same_ticks = sample.last_updated_ticks != 0
                    && sample.last_updated_ticks == self.last_updated_ticks
                    && (effective_sample_pos > 1.5 || old_timestamp);

                let timeline_already_reset = self.last_timeline_reset_ms.is_some_and(|reset_ms| {
                    let since_reset = sample.now_ms - reset_ms;
                    (0.0..=3000.0).contains(&since_reset)
                        && sample_ticks_ms.is_some_and(|ms| sample.now_ms - ms <= 4000.0)
                        && !at_track_end
                        && effective_sample_pos <= since_reset / 1000.0 + 2.5
                });
                self.last_timeline_reset_ms = None;

                if !timeline_already_reset
                    && (at_track_end
                        || same_duration_nonzero
                        || near_prev_extrapolated
                        || old_timestamp
                        || same_ticks)
                {
                    self.awaiting_fresh_timeline = true;
                    self.stale_updated_ticks = sample.last_updated_ticks;
                    self.stale_raw_pos_sec = effective_sample_pos;
                    self.stale_duration_sec = if at_track_end
                        || (sample.duration_sec > 0.0
                            && (sample.duration_sec - self.last_duration_sec).abs() < 1.0)
                    {
                        sample.duration_sec
                    } else {
                        self.last_duration_sec
                    };
                    self.prev_track_duration_sec = self.last_duration_sec;
                    self.track_started_at_ms = sample.now_ms;
                    self.awaiting_paused_pos_sec = if sample.is_playing { None } else { Some(0.0) };
                    self.awaiting_paused_at_ms = if sample.is_playing {
                        None
                    } else {
                        Some(sample.now_ms)
                    };
                    self.last_track = Some(track);
                    self.last_anchor_pos_sec = 0.0;
                    self.last_anchor_updated_ms = sample.now_ms;
                    self.last_is_playing = sample.is_playing;
                    self.last_playback_rate = rate;

                    let suppress_dur = at_track_end
                        || (sample.duration_sec > 0.0
                            && (sample.duration_sec - self.last_duration_sec).abs() < 1.0);
                    return ResolvedTimeline {
                        anchor_pos_sec: 0.0,
                        anchor_updated_unix_ms: sample.now_ms,
                        effective_duration_sec: if suppress_dur {
                            0.0
                        } else {
                            sample.duration_sec
                        },
                        track_changed: true,
                    };
                }
                self.awaiting_fresh_timeline = false;
                self.awaiting_paused_pos_sec = None;
                self.awaiting_paused_at_ms = None;
            }
        }

        if self.awaiting_fresh_timeline {
            let elapsed_ms = (sample.now_ms - self.track_started_at_ms).max(0.0);
            let matches_old_dur = sample.duration_sec > 0.0
                && ((sample.duration_sec - self.stale_duration_sec).abs() < 1.0
                    || (sample.duration_sec - self.prev_track_duration_sec).abs() < 1.0);
            let still_at_old_end = sample.duration_sec > 5.0
                && effective_sample_pos >= sample.duration_sec - 2.5
                && matches_old_dur;
            let still_same_dur_far_in = matches_old_dur && effective_sample_pos > 4.0;
            let still_same_ticks_far_in = sample.last_updated_ticks != 0
                && sample.last_updated_ticks == self.stale_updated_ticks
                && effective_sample_pos > 3.5;

            let still_stale =
                still_at_old_end || still_same_dur_far_in || still_same_ticks_far_in;

            let reset_to_start = effective_sample_pos <= 3.5
                && !still_at_old_end
                && (sample.last_updated_ticks == 0
                    || sample.last_updated_ticks != self.stale_updated_ticks
                    || sample_ticks_ms.is_some_and(|ms| ms >= self.track_started_at_ms - 500.0));
            let new_real_duration = sample.duration_sec > 5.0
                && (sample.duration_sec - self.stale_duration_sec).abs() >= 1.0
                && (sample.duration_sec - self.prev_track_duration_sec).abs() >= 1.0
                && effective_sample_pos < sample.duration_sec - 2.5;
            let genuine_user_seek = sample.last_updated_ticks != 0
                && sample.last_updated_ticks != self.stale_updated_ticks
                && sample_ticks_ms.is_some_and(|ms| ms >= self.track_started_at_ms + 300.0)
                && sample.duration_sec > 5.0
                && effective_sample_pos < sample.duration_sec - 2.5
                && !still_at_old_end;

            let timed_out_guard = elapsed_ms >= 3500.0
                && sample.duration_sec > 1.0
                && !still_at_old_end
                && !still_same_ticks_far_in;

            if (!still_stale && (reset_to_start || new_real_duration))
                || genuine_user_seek
                || timed_out_guard
            {
                self.awaiting_fresh_timeline = false;
                self.awaiting_paused_pos_sec = None;
                self.awaiting_paused_at_ms = None;
            } else {
                let (anchor_pos, anchor_ms) = if sample.is_playing {
                    if let Some(paused_pos) = self.awaiting_paused_pos_sec.take() {
                        self.track_started_at_ms = sample.now_ms - paused_pos * 1000.0;
                    }
                    self.awaiting_paused_at_ms = None;
                    (0.0, self.track_started_at_ms)
                } else {
                    let frozen = match self.awaiting_paused_pos_sec {
                        Some(p) => p,
                        None => {
                            let elapsed = ((sample.now_ms - self.track_started_at_ms) / 1000.0)
                                .max(0.0);
                            self.awaiting_paused_pos_sec = Some(elapsed);
                            elapsed
                        }
                    };
                    let paused_at = *self.awaiting_paused_at_ms.get_or_insert(sample.now_ms);
                    (frozen, paused_at)
                };

                self.last_track = Some(track);
                self.last_anchor_pos_sec = anchor_pos;
                self.last_anchor_updated_ms = anchor_ms;
                self.last_is_playing = sample.is_playing;
                self.last_playback_rate = rate;

                let suppress_dur = sample.duration_sec <= 1.0
                    || (still_at_old_end && elapsed_ms < 2500.0)
                    || (matches_old_dur && elapsed_ms < 1600.0);

                return ResolvedTimeline {
                    anchor_pos_sec: anchor_pos,
                    anchor_updated_unix_ms: anchor_ms,
                    effective_duration_sec: if suppress_dur {
                        0.0
                    } else {
                        sample.duration_sec
                    },
                    track_changed,
                };
            }
        }

        let anchor_updated_unix_ms = match sample_ticks_ms {
            Some(ms) => {
                self.synth_anchor = None;
                ms
            }
            None => match self.synth_anchor.as_ref() {
                Some(prev)
                    if prev.track == track
                        && prev.is_playing == sample.is_playing
                        && (prev.raw_pos_sec - sample.raw_pos_sec).abs() < 0.05 =>
                {
                    prev.updated_unix_ms
                }
                _ => {
                    self.synth_anchor = Some(SyntheticAnchor {
                        track: track.clone(),
                        is_playing: sample.is_playing,
                        raw_pos_sec: sample.raw_pos_sec,
                        updated_unix_ms: sample.now_ms,
                    });
                    sample.now_ms
                }
            },
        };

        let at_end = sample.duration_sec > 5.0 && effective_sample_pos >= sample.duration_sec - 2.5;
        let reset_by_pos = sample.raw_pos_sec <= 2.5
            && sample_ticks_ms.is_some_and(|ms| (sample.now_ms - ms).abs() < 3500.0);
        let reset_by_dur = self.last_duration_sec > 0.0
            && sample.duration_sec > 1.0
            && (sample.duration_sec - self.last_duration_sec).abs() >= 1.0
            && !at_end;
        if reset_by_pos || reset_by_dur {
            self.last_timeline_reset_ms = Some(sample.now_ms);
        }

        self.last_track = Some(track);
        self.last_updated_ticks = sample.last_updated_ticks;
        self.last_raw_pos_sec = sample.raw_pos_sec;
        self.last_duration_sec = sample.duration_sec;
        self.last_anchor_pos_sec = sample.raw_pos_sec;
        self.last_anchor_updated_ms = anchor_updated_unix_ms;
        self.last_is_playing = sample.is_playing;
        self.last_playback_rate = rate;

        ResolvedTimeline {
            anchor_pos_sec: sample.raw_pos_sec,
            anchor_updated_unix_ms,
            effective_duration_sec: sample.duration_sec,
            track_changed,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE_TICKS: i64 = 116_444_736_000_000_000;

    fn unix_ms_to_win_ticks(ms: f64) -> i64 {
        BASE_TICKS + (ms * 10_000.0).round() as i64
    }

    fn track(title: &str) -> TrackIdentity {
        TrackIdentity {
            aumid: "Spotify.exe".to_string(),
            title: title.to_string(),
            artist: "Artist".to_string(),
        }
    }

    fn sample(raw_pos_sec: f64, duration_sec: f64, last_updated_ticks: i64, is_playing: bool, now_ms: f64) -> TimelineSample {
        TimelineSample {
            raw_pos_sec,
            duration_sec,
            last_updated_ticks,
            is_playing,
            playback_rate: 1.0,
            now_ms,
        }
    }

    fn track_app(aumid: &str, title: &str) -> TrackIdentity {
        TrackIdentity {
            aumid: aumid.to_string(),
            title: title.to_string(),
            artist: "Artist".to_string(),
        }
    }

    #[test]
    fn guards_stale_timeline_carryover_until_fresh_update_arrives() {
        let mut tracker = TrackTimelineTracker::new();
        let t0 = 1_700_000_000_000.0;
        let ticks_old = unix_ms_to_win_ticks(t0 - 500.0);

        let r0 = tracker.resolve(track("Song A"), sample(152.0, 186.0, ticks_old, true, t0));
        assert!(!r0.track_changed);
        assert!((r0.anchor_pos_sec - 152.0).abs() < 1e-6);

        let t1 = t0 + 1000.0;
        let r1 = tracker.resolve(track("Song B"), sample(152.0, 186.0, ticks_old, true, t1));
        assert!(r1.track_changed);
        assert_eq!(r1.anchor_pos_sec, 0.0);
        assert_eq!(r1.effective_duration_sec, 0.0);
        assert!((r1.anchor_updated_unix_ms - t1).abs() < 1e-6);

        let t2 = t1 + 400.0;
        let r2 = tracker.resolve(track("Song B"), sample(152.0, 186.0, ticks_old, true, t2));
        assert!(!r2.track_changed);
        assert_eq!(r2.anchor_pos_sec, 0.0);
        assert_eq!(r2.effective_duration_sec, 0.0);

        let t3 = t1 + 1200.0;
        let ticks_fresh = unix_ms_to_win_ticks(t3);
        let r3 = tracker.resolve(track("Song B"), sample(1.2, 210.0, ticks_fresh, true, t3));
        assert!((r3.anchor_pos_sec - 1.2).abs() < 1e-6);
        assert!((r3.effective_duration_sec - 210.0).abs() < 1e-6);
        assert!((r3.anchor_updated_unix_ms - t3).abs() < 1.0);
    }

    #[test]
    fn rejects_late_end_of_track_flush_even_with_brand_new_timestamp() {
        let mut tracker = TrackTimelineTracker::new();
        let t0 = 1_700_000_000_000.0;

        // Song A (1:36 = 96s) ends
        tracker.resolve(
            track("Prev Track"),
            sample(95.5, 96.0, unix_ms_to_win_ticks(t0), true, t0),
        );

        // Song B ("Stop Waiting", 6:02) begins, player flushes Song A's 96/96 with fresh ticks
        let t1 = t0 + 300.0;
        let r1 = tracker.resolve(
            track("Stop Waiting"),
            sample(96.0, 96.0, unix_ms_to_win_ticks(t1), true, t1),
        );
        assert!(r1.track_changed);
        assert_eq!(r1.anchor_pos_sec, 0.0);
        assert_eq!(r1.effective_duration_sec, 0.0);

        // 800ms later, player STILL flushes 96/96 with an even newer timestamp!
        let t2 = t1 + 800.0;
        let r2 = tracker.resolve(
            track("Stop Waiting"),
            sample(96.0, 96.0, unix_ms_to_win_ticks(t2), true, t2),
        );
        assert_eq!(r2.anchor_pos_sec, 0.0);
        assert_eq!(r2.effective_duration_sec, 0.0);

        // Finally Song B pushes real timeline 0.5s / 362.0s
        let t3 = t1 + 1200.0;
        let r3 = tracker.resolve(
            track("Stop Waiting"),
            sample(0.5, 362.0, unix_ms_to_win_ticks(t3), true, t3),
        );
        assert!((r3.anchor_pos_sec - 0.5).abs() < 1e-6);
        assert!((r3.effective_duration_sec - 362.0).abs() < 1e-6);
    }

    #[test]
    fn guards_when_player_never_pushes_new_ticks_on_auto_advance() {
        let mut tracker = TrackTimelineTracker::new();
        let t0 = 1_700_000_000_000.0;
        let stale_ticks = unix_ms_to_win_ticks(t0 - 200.0);

        tracker.resolve(track("Track 1"), sample(95.0, 200.0, stale_ticks, true, t0));

        let t1 = t0 + 5000.0;
        let r1 = tracker.resolve(
            track("Track 2"),
            sample(100.0, 200.0, unix_ms_to_win_ticks(t0 - 3000.0), true, t1),
        );
        assert!(r1.track_changed);
        assert_eq!(r1.anchor_pos_sec, 0.0);
        assert_eq!(r1.effective_duration_sec, 0.0);
    }

    #[test]
    fn user_seek_clears_stale_guard_immediately() {
        let mut tracker = TrackTimelineTracker::new();
        let t0 = 1_700_000_000_000.0;
        let ticks_a = unix_ms_to_win_ticks(t0);

        tracker.resolve(track("A"), sample(60.0, 180.0, ticks_a, true, t0));

        let t1 = t0 + 500.0;
        let r1 = tracker.resolve(track("B"), sample(60.0, 180.0, ticks_a, true, t1));
        assert_eq!(r1.anchor_pos_sec, 0.0);

        tracker.notify_user_seek();
        let t2 = t1 + 300.0;
        let r2 = tracker.resolve(
            track("B"),
            sample(45.0, 180.0, unix_ms_to_win_ticks(t2), true, t2),
        );
        assert!((r2.anchor_pos_sec - 45.0).abs() < 1e-6);
        assert!((r2.effective_duration_sec - 180.0).abs() < 1e-6);
    }

    #[test]
    fn synthetic_anchor_preserves_timestamp_when_pos_unchanged() {
        let mut tracker = TrackTimelineTracker::new();
        let t0 = 1_700_000_000_000.0;
        let r0 = tracker.resolve(track("Synth"), sample(10.0, 100.0, 0, true, t0));
        let r1 = tracker.resolve(track("Synth"), sample(10.02, 100.0, 0, true, t0 + 500.0));
        assert!((r0.anchor_updated_unix_ms - r1.anchor_updated_unix_ms).abs() < 1e-6);
    }

    #[test]
    fn lazy_electron_player_old_ticks_caught_and_duration_recovers() {
        let mut tracker = TrackTimelineTracker::new();
        let t0 = 1_700_000_000_000.0;
        let old_ticks = unix_ms_to_win_ticks(t0 - 42_000.0);

        tracker.resolve(
            track_app("in.bitchord.desktop", "Song A"),
            sample(0.0, 214.679, old_ticks, true, t0),
        );

        let t1 = t0 + 300.0;
        let r1 = tracker.resolve(
            track_app("in.bitchord.desktop", "Song B"),
            sample(0.0, 214.679, old_ticks, true, t1),
        );
        assert!(r1.track_changed);
        assert_eq!(r1.anchor_pos_sec, 0.0);
        assert_eq!(r1.effective_duration_sec, 0.0);

        // After 1.6s grace window, duration MUST recover even while ticks stay stale
        let t2 = t1 + 1700.0;
        let r2 = tracker.resolve(
            track_app("in.bitchord.desktop", "Song B"),
            sample(0.0, 214.679, old_ticks, true, t2),
        );
        assert_eq!(r2.anchor_pos_sec, 0.0);
        assert!((r2.anchor_updated_unix_ms - t1).abs() < 1e-6);
        assert!((r2.effective_duration_sec - 214.679).abs() < 1e-6);
    }

    #[test]
    fn stale_duration_not_poisoned_when_new_end_time_arrives_before_position() {
        let mut tracker = TrackTimelineTracker::new();
        let t0 = 1_700_000_000_000.0;
        let ticks_a = unix_ms_to_win_ticks(t0);

        tracker.resolve(track("Track A"), sample(152.0, 186.0, ticks_a, true, t0));

        // Track B arrives with new EndTime (240s) but stale Position (152s) and old ticks
        let t1 = t0 + 400.0;
        let r1 = tracker.resolve(track("Track B"), sample(152.0, 240.0, ticks_a, true, t1));
        assert!(r1.track_changed);
        assert_eq!(r1.anchor_pos_sec, 0.0);
        assert!((r1.effective_duration_sec - 240.0).abs() < 1e-6);

        // Next frame still carries 240s and fresh pos 0.8s -> must exit guard immediately
        let t2 = t1 + 400.0;
        let r2 = tracker.resolve(
            track("Track B"),
            sample(0.8, 240.0, unix_ms_to_win_ticks(t2), true, t2),
        );
        assert!((r2.anchor_pos_sec - 0.8).abs() < 1e-6);
        assert!((r2.effective_duration_sec - 240.0).abs() < 1e-6);
    }

    #[test]
    fn similar_duration_tracks_allow_genuine_seek_and_recover_duration() {
        let mut tracker = TrackTimelineTracker::new();
        let t0 = 1_700_000_000_000.0;
        let ticks_a = unix_ms_to_win_ticks(t0);

        tracker.resolve(track("Track A"), sample(120.0, 200.0, ticks_a, true, t0));

        let t1 = t0 + 300.0;
        let r1 = tracker.resolve(track("Track B"), sample(120.0, 200.5, ticks_a, true, t1));
        assert_eq!(r1.anchor_pos_sec, 0.0);
        assert_eq!(r1.effective_duration_sec, 0.0);

        // Genuine user seek (new ticks >= track_started_at_ms + 300ms) exits even with |durB - durA| < 1.0
        let t2 = t1 + 450.0;
        let r2 = tracker.resolve(
            track("Track B"),
            sample(45.0, 200.5, unix_ms_to_win_ticks(t2), true, t2),
        );
        assert!((r2.anchor_pos_sec - 45.0).abs() < 1e-6);
        assert!((r2.effective_duration_sec - 200.5).abs() < 1e-6);
    }

    #[test]
    fn out_of_order_timeline_before_title_is_accepted_as_fresh() {
        let mut tracker = TrackTimelineTracker::new();
        let t0 = 1_700_000_000_000.0;

        tracker.resolve(
            track("Song A"),
            sample(195.0, 200.0, unix_ms_to_win_ticks(t0), true, t0),
        );

        // Timeline resets to 0.2s / 240s BEFORE MediaPropertiesChanged updates title
        let t1 = t0 + 300.0;
        tracker.resolve(
            track("Song A"),
            sample(0.2, 240.0, unix_ms_to_win_ticks(t1), true, t1),
        );

        // Title updates 1800ms later with the same reset ticks
        let t2 = t1 + 1800.0;
        let r2 = tracker.resolve(
            track("Song B"),
            sample(0.2, 240.0, unix_ms_to_win_ticks(t1), true, t2),
        );
        assert!(r2.track_changed);
        assert!((r2.anchor_pos_sec - 0.2).abs() < 1e-6);
        assert!((r2.effective_duration_sec - 240.0).abs() < 1e-6);
    }

    #[test]
    fn cross_app_switch_accepts_new_app_timeline_directly() {
        let mut tracker = TrackTimelineTracker::new();
        let t0 = 1_700_000_000_000.0;

        tracker.resolve(
            track_app("Spotify.exe", "Song A"),
            sample(120.0, 200.0, unix_ms_to_win_ticks(t0), true, t0),
        );

        let t1 = t0 + 500.0;
        let r1 = tracker.resolve(
            track_app("Chrome", "Video B"),
            sample(120.0, 200.0, unix_ms_to_win_ticks(t0), true, t1),
        );
        assert!(r1.track_changed);
        assert!((r1.anchor_pos_sec - 120.0).abs() < 1e-6);
        assert!((r1.effective_duration_sec - 200.0).abs() < 1e-6);
    }

    #[test]
    fn paused_state_inside_awaiting_keeps_constant_anchor_timestamp() {
        let mut tracker = TrackTimelineTracker::new();
        let t0 = 1_700_000_000_000.0;
        let ticks_a = unix_ms_to_win_ticks(t0);

        tracker.resolve(track("Song A"), sample(100.0, 200.0, ticks_a, true, t0));

        let t1 = t0 + 300.0;
        let r1 = tracker.resolve(track("Song B"), sample(100.0, 200.0, ticks_a, false, t1));
        let r2 = tracker.resolve(
            track("Song B"),
            sample(100.0, 200.0, ticks_a, false, t1 + 300.0),
        );
        let r3 = tracker.resolve(
            track("Song B"),
            sample(100.0, 200.0, ticks_a, false, t1 + 600.0),
        );
        assert_eq!(r1.anchor_pos_sec, 0.0);
        assert_eq!(r2.anchor_pos_sec, 0.0);
        assert_eq!(r3.anchor_pos_sec, 0.0);
        assert!((r1.anchor_updated_unix_ms - t1).abs() < 1e-6);
        assert!((r2.anchor_updated_unix_ms - t1).abs() < 1e-6);
        assert!((r3.anchor_updated_unix_ms - t1).abs() < 1e-6);
    }
}
