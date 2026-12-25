use serde::{Deserialize, Serialize};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

const MIN_TIMER_SECS: u32 = 1;
const MAX_TIMER_SECS: u32 = 12 * 60 * 60;
const POMODORO_FOCUS_SECS: u32 = 25 * 60;
const POMODORO_SHORT_SECS: u32 = 5 * 60;
const POMODORO_LONG_SECS: u32 = 15 * 60;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimerStateDto {
    pub kind: String,
    pub mode: String,
    pub label: String,
    pub total_sec: u32,
    pub remaining_sec: u32,
    pub running: bool,
    pub finished: bool,
    pub finished_seq: u64,
}

impl Default for TimerStateDto {
    fn default() -> Self {
        Self {
            kind: "pomodoro".to_string(),
            mode: "focus".to_string(),
            label: "Enfoque".to_string(),
            total_sec: POMODORO_FOCUS_SECS,
            remaining_sec: POMODORO_FOCUS_SECS,
            running: false,
            finished: false,
            finished_seq: 0,
        }
    }
}

struct TimerInner {
    dto: TimerStateDto,
    deadline: Option<Instant>,
    shutdown: bool,
}

impl TimerInner {
    fn remaining_from_deadline(&self, now: Instant) -> u32 {
        match self.deadline {
            Some(dl) => {
                if now >= dl {
                    0
                } else {
                    let rem = dl.saturating_duration_since(now);
                    rem.as_secs().saturating_add(u64::from(rem.subsec_nanos() > 0)) as u32
                }
            }
            None => self.dto.remaining_sec,
        }
    }

    fn apply_tick(&mut self, now: Instant) -> bool {
        if !self.dto.running {
            return false;
        }
        let next_rem = self.remaining_from_deadline(now);
        let prev_rem = self.dto.remaining_sec;
        let prev_running = self.dto.running;
        let prev_finished = self.dto.finished;

        if next_rem == 0 {
            self.dto.remaining_sec = 0;
            self.dto.running = false;
            self.dto.finished = true;
            self.dto.finished_seq = self.dto.finished_seq.saturating_add(1);
            self.deadline = None;
        } else {
            self.dto.remaining_sec = next_rem;
        }

        self.dto.remaining_sec != prev_rem
            || self.dto.running != prev_running
            || self.dto.finished != prev_finished
    }

    fn next_wait_duration(&self, now: Instant) -> Duration {
        let Some(dl) = self.deadline else {
            return Duration::from_secs(1);
        };
        if now >= dl {
            return Duration::ZERO;
        }
        let rem = dl.saturating_duration_since(now);
        let sub = rem.subsec_nanos();
        let to_boundary = if sub > 0 {
            Duration::from_nanos(sub as u64)
        } else {
            Duration::from_secs(1)
        };
        // Wake just after the integer second boundary to avoid busy spinning.
        to_boundary
            .saturating_add(Duration::from_millis(8))
            .min(rem.saturating_add(Duration::from_millis(8)))
            .max(Duration::from_millis(10))
    }

    fn start_quick(&mut self, seconds: u32, label: Option<String>, now: Instant) {
        let clamped = seconds.clamp(MIN_TIMER_SECS, MAX_TIMER_SECS);
        let clean_label = label
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Temporizador".to_string());
        self.dto.kind = "quick".to_string();
        self.dto.mode = "quick".to_string();
        self.dto.label = clean_label;
        self.dto.total_sec = clamped;
        self.dto.remaining_sec = clamped;
        self.dto.running = true;
        self.dto.finished = false;
        self.deadline = Some(now + Duration::from_secs(clamped as u64));
    }

    fn select_pomodoro(&mut self, mode: &str) {
        let (norm_mode, label, secs) = pomodoro_preset(mode);
        self.dto.kind = "pomodoro".to_string();
        self.dto.mode = norm_mode.to_string();
        self.dto.label = label.to_string();
        self.dto.total_sec = secs;
        self.dto.remaining_sec = secs;
        self.dto.running = false;
        self.dto.finished = false;
        self.deadline = None;
    }

    fn adjust_seconds(&mut self, delta_sec: i32, now: Instant) {
        let base_rem = if self.dto.running {
            self.remaining_from_deadline(now)
        } else {
            self.dto.remaining_sec
        };
        let next_rem = (base_rem as i64 + delta_sec as i64)
            .clamp(MIN_TIMER_SECS as i64, MAX_TIMER_SECS as i64) as u32;
        self.dto.remaining_sec = next_rem;
        if next_rem > self.dto.total_sec || !self.dto.running {
            self.dto.total_sec = self.dto.total_sec.max(next_rem);
            if !self.dto.running && self.dto.kind == "quick" {
                self.dto.total_sec = next_rem;
            }
        }
        self.dto.finished = false;
        if self.dto.running {
            self.deadline = Some(now + Duration::from_secs(next_rem as u64));
        }
    }

    fn toggle(&mut self, now: Instant) {
        if self.dto.running {
            let rem = self.remaining_from_deadline(now);
            self.dto.remaining_sec = rem;
            self.dto.running = false;
            self.deadline = None;
            if rem == 0 {
                self.dto.finished = true;
                self.dto.finished_seq = self.dto.finished_seq.saturating_add(1);
            }
        } else {
            if self.dto.remaining_sec == 0 || self.dto.finished {
                self.dto.remaining_sec = self.dto.total_sec.max(MIN_TIMER_SECS);
                self.dto.finished = false;
            }
            self.dto.running = true;
            self.deadline = Some(now + Duration::from_secs(self.dto.remaining_sec as u64));
        }
    }

    fn reset(&mut self) {
        self.dto.remaining_sec = self.dto.total_sec.max(MIN_TIMER_SECS);
        self.dto.running = false;
        self.dto.finished = false;
        self.deadline = None;
    }

    fn dismiss_finished(&mut self) {
        self.dto.finished = false;
    }
}

pub fn pomodoro_preset(mode: &str) -> (&'static str, &'static str, u32) {
    match mode.trim().to_ascii_lowercase().as_str() {
        "short" | "short_break" | "break" => ("short", "Descanso corto", POMODORO_SHORT_SECS),
        "long" | "long_break" => ("long", "Descanso largo", POMODORO_LONG_SECS),
        _ => ("focus", "Enfoque", POMODORO_FOCUS_SECS),
    }
}

pub struct TimerController {
    app: AppHandle,
    inner: Arc<(Mutex<TimerInner>, Condvar)>,
}

impl TimerController {
    pub fn new(app: AppHandle) -> Arc<Self> {
        let inner = Arc::new((
            Mutex::new(TimerInner {
                dto: TimerStateDto::default(),
                deadline: None,
                shutdown: false,
            }),
            Condvar::new(),
        ));

        let app_bg = app.clone();
        let inner_bg = Arc::clone(&inner);

        let _ = thread::Builder::new()
            .name("lumina-timer".to_string())
            .spawn(move || {
                let (lock, cvar) = &*inner_bg;
                loop {
                    let emit_dto = {
                        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                        if guard.shutdown {
                            break;
                        }
                        if !guard.dto.running {
                            let guard = cvar.wait(guard).unwrap_or_else(|e| e.into_inner());
                            if guard.shutdown {
                                break;
                            }
                            continue;
                        }
                        let now = Instant::now();
                        let changed = guard.apply_tick(now);
                        if changed {
                            Some(guard.dto.clone())
                        } else {
                            let wait_dur = guard.next_wait_duration(now);
                            let _ = cvar
                                .wait_timeout(guard, wait_dur)
                                .unwrap_or_else(|e| e.into_inner());
                            None
                        }
                    };

                    if let Some(dto) = emit_dto {
                        let _ = app_bg.emit("timer:changed", dto);
                    }
                }
            });

        Arc::new(Self { app, inner })
    }

    pub fn get_state(&self) -> TimerStateDto {
        let (lock, _) = &*self.inner;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let _ = guard.apply_tick(Instant::now());
        guard.dto.clone()
    }

    pub fn start_quick(&self, seconds: u32, label: Option<String>) -> TimerStateDto {
        let dto = self.mutate(|inner| inner.start_quick(seconds, label, Instant::now()));
        dto
    }

    pub fn select_pomodoro(&self, mode: &str) -> TimerStateDto {
        self.mutate(|inner| inner.select_pomodoro(mode))
    }

    pub fn adjust_seconds(&self, delta_sec: i32) -> TimerStateDto {
        self.mutate(|inner| inner.adjust_seconds(delta_sec, Instant::now()))
    }

    pub fn toggle(&self) -> TimerStateDto {
        self.mutate(|inner| inner.toggle(Instant::now()))
    }

    pub fn reset(&self) -> TimerStateDto {
        self.mutate(|inner| inner.reset())
    }

    pub fn dismiss_finished(&self) -> TimerStateDto {
        self.mutate(|inner| inner.dismiss_finished())
    }

    pub fn shutdown(&self) {
        let (lock, cvar) = &*self.inner;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        guard.shutdown = true;
        cvar.notify_all();
    }

    fn mutate<F>(&self, f: F) -> TimerStateDto
    where
        F: FnOnce(&mut TimerInner),
    {
        let (lock, cvar) = &*self.inner;
        let (changed, dto) = {
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            let prev = guard.dto.clone();
            f(&mut guard);
            let next = guard.dto.clone();
            cvar.notify_all();
            (prev != next, next)
        };
        if changed {
            let _ = self.app.emit("timer:changed", dto.clone());
        }
        dto
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn new_inner() -> TimerInner {
        TimerInner {
            dto: TimerStateDto::default(),
            deadline: None,
            shutdown: false,
        }
    }

    #[test]
    fn pomodoro_presets_match_contract() {
        assert_eq!(pomodoro_preset("focus"), ("focus", "Enfoque", 1500));
        assert_eq!(pomodoro_preset("short"), ("short", "Descanso corto", 300));
        assert_eq!(pomodoro_preset("long"), ("long", "Descanso largo", 900));
        assert_eq!(pomodoro_preset("other"), ("focus", "Enfoque", 1500));
    }

    #[test]
    fn quick_start_tick_and_finish_sequence() {
        let mut inner = new_inner();
        let t0 = Instant::now();
        inner.start_quick(10, Some("Té".to_string()), t0);
        assert!(inner.dto.running);
        assert_eq!(inner.dto.label, "Té");
        assert_eq!(inner.dto.remaining_sec, 10);

        assert!(inner.apply_tick(t0 + Duration::from_secs(3)));
        assert_eq!(inner.dto.remaining_sec, 7);
        assert!(!inner.apply_tick(t0 + Duration::from_millis(3200)));

        assert!(inner.apply_tick(t0 + Duration::from_secs(10)));
        assert!(!inner.dto.running);
        assert!(inner.dto.finished);
        assert_eq!(inner.dto.remaining_sec, 0);
        assert_eq!(inner.dto.finished_seq, 1);

        inner.dismiss_finished();
        assert!(!inner.dto.finished);
        assert_eq!(inner.dto.finished_seq, 1);
    }

    #[test]
    fn adjust_pause_resume_and_reset() {
        let mut inner = new_inner();
        let t0 = Instant::now();
        inner.select_pomodoro("short");
        assert_eq!(inner.dto.total_sec, 300);

        inner.adjust_seconds(60, t0);
        assert_eq!(inner.dto.remaining_sec, 360);
        assert_eq!(inner.dto.total_sec, 360);

        inner.toggle(t0);
        assert!(inner.dto.running);
        inner.toggle(t0 + Duration::from_secs(40));
        assert!(!inner.dto.running);
        assert_eq!(inner.dto.remaining_sec, 320);

        inner.reset();
        assert_eq!(inner.dto.remaining_sec, 360);
        assert!(!inner.dto.running);
        assert!(!inner.dto.finished);
    }
}
