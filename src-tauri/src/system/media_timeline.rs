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
    awaiting_fresh_timeline: bool,
    stale_updated_ticks: i64,
    stale_raw_pos_sec: f64,
    stale_duration_sec: f64,
    prev_track_duration_sec: f64,
    track_started_at_ms: f64,
    awaiting_paused_pos_sec: Option<f64>,
    synth_anchor: Option<SyntheticAnchor>,
}

impl TrackTimelineTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reset(&mut self) {
        *self = Self::default();
    }

    pub fn notify_user_seek(&mut self) {
        self.awaiting_fresh_timeline = false;
        self.awaiting_paused_pos_sec = None;
        self.synth_anchor = None;
    }

    pub fn resolve(&mut self, track: TrackIdentity, sample: TimelineSample) -> ResolvedTimeline {
        let mut track_changed = false;

        let prev_extrapolated_pos = extrapolate_position(
            self.last_anchor_pos_sec,
            self.last_anchor_updated_ms,
            sample.now_ms,
            self.last_duration_sec,
            self.last_is_playing,
            1.0,
        );

        if let Some(prev_track) = self.last_track.as_ref() {
            if prev_track != &track && (prev_track.is_named() || track.is_named()) {
                track_changed = true;
                self.synth_anchor = None;

                let at_track_end =
                    sample.duration_sec > 5.0 && sample.raw_pos_sec >= sample.duration_sec - 2.5;
                let same_duration_nonzero = sample.raw_pos_sec > 3.0
                    && sample.duration_sec > 0.0
                    && (sample.duration_sec - self.last_duration_sec).abs() < 1.0;
                let near_prev_extrapolated = sample.raw_pos_sec > 3.0
                    && (sample.raw_pos_sec - prev_extrapolated_pos).abs() < 4.5;
                let old_timestamp = win_ticks_to_unix_ms(sample.last_updated_ticks)
                    .is_some_and(|ms| ms < sample.now_ms - 1500.0)
                    && sample.raw_pos_sec > 3.0;
                let same_ticks = sample.last_updated_ticks != 0
                    && sample.last_updated_ticks == self.last_updated_ticks
                    && (sample.raw_pos_sec > 1.5 || old_timestamp);

                if at_track_end
                    || same_duration_nonzero
                    || near_prev_extrapolated
                    || old_timestamp
                    || same_ticks
                {
                    self.awaiting_fresh_timeline = true;
                    self.stale_updated_ticks = sample.last_updated_ticks;
                    self.stale_raw_pos_sec = sample.raw_pos_sec;
                    self.stale_duration_sec = sample.duration_sec;
                    self.prev_track_duration_sec = self.last_duration_sec;
                    self.track_started_at_ms = sample.now_ms;
                    self.awaiting_paused_pos_sec = if sample.is_playing { None } else { Some(0.0) };
                    self.last_track = Some(track);
                    self.last_anchor_pos_sec = 0.0;
                    self.last_anchor_updated_ms = sample.now_ms;
                    self.last_is_playing = sample.is_playing;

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
            }
        }

        if self.awaiting_fresh_timeline {
            let matches_old_dur = sample.duration_sec > 0.0
                && ((sample.duration_sec - self.stale_duration_sec).abs() < 1.0
                    || (sample.duration_sec - self.prev_track_duration_sec).abs() < 1.0);
            let still_at_old_end = sample.duration_sec > 5.0
                && sample.raw_pos_sec >= sample.duration_sec - 2.5
                && matches_old_dur;
            let still_same_dur_far_in = matches_old_dur && sample.raw_pos_sec > 4.0;
            let still_same_ticks_far_in = sample.last_updated_ticks != 0
                && sample.last_updated_ticks == self.stale_updated_ticks
                && sample.raw_pos_sec > 3.5;

            let still_stale =
                still_at_old_end || still_same_dur_far_in || still_same_ticks_far_in;

            let reset_to_start = sample.raw_pos_sec <= 3.5 && !still_at_old_end;
            let new_real_duration = sample.duration_sec > 5.0
                && (sample.duration_sec - self.stale_duration_sec).abs() >= 1.5
                && (sample.duration_sec - self.prev_track_duration_sec).abs() >= 1.5
                && sample.raw_pos_sec < sample.duration_sec - 2.5;
            let genuine_user_seek = sample.last_updated_ticks != 0
                && sample.last_updated_ticks != self.stale_updated_ticks
                && win_ticks_to_unix_ms(sample.last_updated_ticks)
                    .is_some_and(|ms| ms >= self.track_started_at_ms + 400.0)
                && sample.duration_sec > 5.0
                && sample.raw_pos_sec < sample.duration_sec - 2.5;

            if !still_stale && (reset_to_start || new_real_duration || genuine_user_seek) {
                self.awaiting_fresh_timeline = false;
                self.awaiting_paused_pos_sec = None;
            } else {
                let (anchor_pos, anchor_ms) = if sample.is_playing {
                    if let Some(paused_pos) = self.awaiting_paused_pos_sec.take() {
                        self.track_started_at_ms = sample.now_ms - paused_pos * 1000.0;
                    }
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
                    (frozen, sample.now_ms)
                };

                self.last_track = Some(track);
                self.last_anchor_pos_sec = anchor_pos;
                self.last_anchor_updated_ms = anchor_ms;
                self.last_is_playing = sample.is_playing;

                return ResolvedTimeline {
                    anchor_pos_sec: anchor_pos,
                    anchor_updated_unix_ms: anchor_ms,
                    effective_duration_sec: if matches_old_dur || still_at_old_end {
                        0.0
                    } else {
                        sample.duration_sec
                    },
                    track_changed,
                };
            }
        }

        let anchor_updated_unix_ms = match win_ticks_to_unix_ms(sample.last_updated_ticks) {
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

        self.last_track = Some(track);
        self.last_updated_ticks = sample.last_updated_ticks;
        self.last_raw_pos_sec = sample.raw_pos_sec;
        self.last_duration_sec = sample.duration_sec;
        self.last_anchor_pos_sec = sample.raw_pos_sec;
        self.last_anchor_updated_ms = anchor_updated_unix_ms;
        self.last_is_playing = sample.is_playing;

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

    #[test]
    fn guards_stale_timeline_carryover_until_fresh_update_arrives() {
        let mut tracker = TrackTimelineTracker::new();
        let t0 = 1_700_000_000_000.0;
        let ticks_old = unix_ms_to_win_ticks(t0 - 500.0);

        let r0 = tracker.resolve(
            track("Song A"),
            TimelineSample {
                raw_pos_sec: 152.0,
                duration_sec: 186.0,
                last_updated_ticks: ticks_old,
                is_playing: true,
                now_ms: t0,
            },
        );
        assert!(!r0.track_changed);
        assert!((r0.anchor_pos_sec - 152.0).abs() < 1e-6);

        let t1 = t0 + 1000.0;
        let r1 = tracker.resolve(
            track("Song B"),
            TimelineSample {
                raw_pos_sec: 152.0,
                duration_sec: 186.0,
                last_updated_ticks: ticks_old,
                is_playing: true,
                now_ms: t1,
            },
        );
        assert!(r1.track_changed);
        assert_eq!(r1.anchor_pos_sec, 0.0);
        assert_eq!(r1.effective_duration_sec, 0.0);
        assert!((r1.anchor_updated_unix_ms - t1).abs() < 1e-6);

        let t2 = t1 + 400.0;
        let r2 = tracker.resolve(
            track("Song B"),
            TimelineSample {
                raw_pos_sec: 152.0,
                duration_sec: 186.0,
                last_updated_ticks: ticks_old,
                is_playing: true,
                now_ms: t2,
            },
        );
        assert!(!r2.track_changed);
        assert_eq!(r2.anchor_pos_sec, 0.0);
        assert_eq!(r2.effective_duration_sec, 0.0);

        let t3 = t1 + 1200.0;
        let ticks_fresh = unix_ms_to_win_ticks(t3);
        let r3 = tracker.resolve(
            track("Song B"),
            TimelineSample {
                raw_pos_sec: 1.2,
                duration_sec: 210.0,
                last_updated_ticks: ticks_fresh,
                is_playing: true,
                now_ms: t3,
            },
        );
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
            TimelineSample {
                raw_pos_sec: 95.5,
                duration_sec: 96.0,
                last_updated_ticks: unix_ms_to_win_ticks(t0),
                is_playing: true,
                now_ms: t0,
            },
        );

        // Song B ("Stop Waiting", 6:02) begins, player flushes Song A's 96/96 with fresh ticks
        let t1 = t0 + 300.0;
        let r1 = tracker.resolve(
            track("Stop Waiting"),
            TimelineSample {
                raw_pos_sec: 96.0,
                duration_sec: 96.0,
                last_updated_ticks: unix_ms_to_win_ticks(t1),
                is_playing: true,
                now_ms: t1,
            },
        );
        assert!(r1.track_changed);
        assert_eq!(r1.anchor_pos_sec, 0.0);
        assert_eq!(r1.effective_duration_sec, 0.0);

        // 800ms later, player STILL flushes 96/96 with an even newer timestamp!
        let t2 = t1 + 800.0;
        let r2 = tracker.resolve(
            track("Stop Waiting"),
            TimelineSample {
                raw_pos_sec: 96.0,
                duration_sec: 96.0,
                last_updated_ticks: unix_ms_to_win_ticks(t2),
                is_playing: true,
                now_ms: t2,
            },
        );
        assert_eq!(r2.anchor_pos_sec, 0.0);
        assert_eq!(r2.effective_duration_sec, 0.0);

        // Finally Song B pushes real timeline 0.5s / 362.0s
        let t3 = t1 + 1200.0;
        let r3 = tracker.resolve(
            track("Stop Waiting"),
            TimelineSample {
                raw_pos_sec: 0.5,
                duration_sec: 362.0,
                last_updated_ticks: unix_ms_to_win_ticks(t3),
                is_playing: true,
                now_ms: t3,
            },
        );
        assert!((r3.anchor_pos_sec - 0.5).abs() < 1e-6);
        assert!((r3.effective_duration_sec - 362.0).abs() < 1e-6);
    }

    #[test]
    fn guards_when_player_never_pushes_new_ticks_on_auto_advance() {
        let mut tracker = TrackTimelineTracker::new();
        let t0 = 1_700_000_000_000.0;
        let stale_ticks = unix_ms_to_win_ticks(t0 - 200.0);

        tracker.resolve(
            track("Track 1"),
            TimelineSample {
                raw_pos_sec: 95.0,
                duration_sec: 200.0,
                last_updated_ticks: stale_ticks,
                is_playing: true,
                now_ms: t0,
            },
        );

        let t1 = t0 + 5000.0;
        let r1 = tracker.resolve(
            track("Track 2"),
            TimelineSample {
                raw_pos_sec: 100.0,
                duration_sec: 200.0,
                last_updated_ticks: unix_ms_to_win_ticks(t0 - 3000.0),
                is_playing: true,
                now_ms: t1,
            },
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

        tracker.resolve(
            track("A"),
            TimelineSample {
                raw_pos_sec: 60.0,
                duration_sec: 180.0,
                last_updated_ticks: ticks_a,
                is_playing: true,
                now_ms: t0,
            },
        );

        let t1 = t0 + 500.0;
        let r1 = tracker.resolve(
            track("B"),
            TimelineSample {
                raw_pos_sec: 60.0,
                duration_sec: 180.0,
                last_updated_ticks: ticks_a,
                is_playing: true,
                now_ms: t1,
            },
        );
        assert_eq!(r1.anchor_pos_sec, 0.0);

        tracker.notify_user_seek();
        let t2 = t1 + 300.0;
        let r2 = tracker.resolve(
            track("B"),
            TimelineSample {
                raw_pos_sec: 45.0,
                duration_sec: 180.0,
                last_updated_ticks: unix_ms_to_win_ticks(t2),
                is_playing: true,
                now_ms: t2,
            },
        );
        assert!((r2.anchor_pos_sec - 45.0).abs() < 1e-6);
        assert!((r2.effective_duration_sec - 180.0).abs() < 1e-6);
    }

    #[test]
    fn synthetic_anchor_preserves_timestamp_when_pos_unchanged() {
        let mut tracker = TrackTimelineTracker::new();
        let t0 = 1_700_000_000_000.0;
        let r0 = tracker.resolve(
            track("Synth"),
            TimelineSample {
                raw_pos_sec: 10.0,
                duration_sec: 100.0,
                last_updated_ticks: 0,
                is_playing: true,
                now_ms: t0,
            },
        );
        let r1 = tracker.resolve(
            track("Synth"),
            TimelineSample {
                raw_pos_sec: 10.02,
                duration_sec: 100.0,
                last_updated_ticks: 0,
                is_playing: true,
                now_ms: t0 + 500.0,
            },
        );
        assert!((r0.anchor_updated_unix_ms - r1.anchor_updated_unix_ms).abs() < 1e-6);
    }
}
