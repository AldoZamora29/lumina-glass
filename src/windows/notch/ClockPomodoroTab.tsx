import { Bell, ChevronLeft, ChevronRight, Minus, Pause, Play, Plus, RotateCcw } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import {
  useLiquidPillSpring,
  useMeasuredPillTarget,
} from "../../components/useLiquidPillSpring";
import {
  createTranslator,
  getIntlLocale,
  type ResolvedLanguage,
} from "../../shared/i18n";
import { NOTCH_I18N } from "../../shared/i18n/notch";
import type { NotchLiquidUiStyle } from "../../shared/settings";

export type PomodoroMode = "focus" | "short" | "long";
export type TimerKind = "pomodoro" | "quick";
export type TimerMode = PomodoroMode | "custom";

export interface TimerStateDto {
  kind: TimerKind;
  mode: TimerMode;
  label: string;
  totalSec: number;
  remainingSec: number;
  running: boolean;
  finished: boolean;
  finishedSeq: number;
}

export const POMODORO_PRESETS: Record<PomodoroMode, { label: string; seconds: number }> = {
  focus: { label: "Enfoque", seconds: 25 * 60 },
  short: { label: "Pausa", seconds: 5 * 60 },
  long: { label: "Larga", seconds: 15 * 60 },
};

export const DEFAULT_TIMER_STATE: TimerStateDto = {
  kind: "pomodoro",
  mode: "focus",
  label: POMODORO_PRESETS.focus.label,
  totalSec: POMODORO_PRESETS.focus.seconds,
  remainingSec: POMODORO_PRESETS.focus.seconds,
  running: false,
  finished: false,
  finishedSeq: 0,
};

interface ClockPomodoroTabProps {
  lang?: ResolvedLanguage;
  liquidStyle?: NotchLiquidUiStyle;
  now: Date;
  clock24h: boolean;
  mode: TimerMode;
  kind?: TimerKind;
  label?: string;
  remainingSec: number;
  totalSec: number;
  running: boolean;
  finished?: boolean;
  onSelectMode: (mode: PomodoroMode) => void;
  onToggleRun: () => void;
  onReset: () => void;
  onAdjustMinutes: (delta: number) => void;
  onDismissFinished?: () => void;
}

export function ClockPomodoroTab({
  lang = "es",
  liquidStyle = "liquid",
  now,
  clock24h,
  mode,
  kind = "pomodoro",
  label,
  remainingSec,
  totalSec,
  running,
  finished = false,
  onSelectMode,
  onToggleRun,
  onReset,
  onAdjustMinutes,
  onDismissFinished,
}: ClockPomodoroTabProps) {
  const [monthOffset, setMonthOffset] = useState(0);
  const [monthDir, setMonthDir] = useState<1 | -1>(1);
  const pomoBtnRefs = useRef<Partial<Record<PomodoroMode, HTMLButtonElement | null>>>({});
  const t = useMemo(() => createTranslator(NOTCH_I18N, lang), [lang]);
  const activePomoKey = kind === "pomodoro" ? (mode as string) : null;
  const pomoPillTarget = useMeasuredPillTarget(
    activePomoKey,
    (k) => pomoBtnRefs.current[k as PomodoroMode],
    [lang],
    kind === "pomodoro"
  );
  const pomoPillRef = useLiquidPillSpring({
    target: pomoPillTarget,
    style: liquidStyle,
    enabled: kind === "pomodoro",
  });
  const intlLocale = getIntlLocale(lang);
  const weekDays = [
    t("clock.wd.0"),
    t("clock.wd.1"),
    t("clock.wd.2"),
    t("clock.wd.3"),
    t("clock.wd.4"),
    t("clock.wd.5"),
    t("clock.wd.6"),
  ];
  const presetLabels: Record<PomodoroMode, string> = {
    focus: t("clock.preset.focus"),
    short: t("clock.preset.short"),
    long: t("clock.preset.long"),
  };

  const curYear = now.getFullYear();
  const curMonth = now.getMonth();
  const curDay = now.getDate();

  const viewDate = useMemo(() => {
    return new Date(curYear, curMonth + monthOffset, 1);
  }, [curYear, curMonth, monthOffset]);

  const calendarCells = useMemo(() => {
    const year = viewDate.getFullYear();
    const month = viewDate.getMonth();
    const firstDow = (new Date(year, month, 1).getDay() + 6) % 7; // Monday = 0
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const prevMonthDays = new Date(year, month, 0).getDate();

    const cells: { day: number; currentMonth: boolean; isToday: boolean }[] = [];
    for (let i = firstDow - 1; i >= 0; i--) {
      cells.push({ day: prevMonthDays - i, currentMonth: false, isToday: false });
    }
    for (let d = 1; d <= daysInMonth; d++) {
      const isToday = year === curYear && month === curMonth && d === curDay;
      cells.push({ day: d, currentMonth: true, isToday });
    }
    while (cells.length < 42) {
      cells.push({
        day: cells.length - (firstDow + daysInMonth) + 1,
        currentMonth: false,
        isToday: false,
      });
    }
    return cells;
  }, [viewDate, curYear, curMonth, curDay]);

  const hhmm = now.toLocaleTimeString(intlLocale, {
    hour: clock24h ? "2-digit" : "numeric",
    minute: "2-digit",
    hour12: !clock24h,
  });
  const secs = now.getSeconds().toString().padStart(2, "0");
  const dateLabel = now.toLocaleDateString(intlLocale, {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
  const monthTitle = viewDate.toLocaleDateString(intlLocale, {
    month: "long",
    year: "numeric",
  });

  const pomoMin = Math.floor(Math.max(0, remainingSec) / 60)
    .toString()
    .padStart(2, "0");
  const pomoSec = (Math.max(0, remainingSec) % 60).toString().padStart(2, "0");
  const progress = totalSec > 0 ? Math.max(0, Math.min(1, remainingSec / totalSec)) : 0;
  const ringR = 34;
  const ringC = 2 * Math.PI * ringR;
  const ringOffset = ringC * (1 - progress);
  const isUrgent = running && remainingSec > 0 && remainingSec <= 10;
  const ringColor = finished
    ? "#34d399"
    : isUrgent
    ? "#f87171"
    : running
    ? "#fbbf24"
    : "var(--accent)";

  return (
    <div style={{ display: "grid", gridTemplateColumns: "1.08fr 0.92fr", gap: 10, flex: 1, height: 221 }}>
      {/* Left: Digital Clock + Monthly Calendar */}
      <div
        className="glass-tile"
        style={{
          padding: "10px 12px",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
        }}
      >
        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between" }}>
          <div className="tabular-nums" style={{ display: "flex", alignItems: "baseline", gap: 3 }}>
            <span style={{ fontSize: 20, fontWeight: 650, letterSpacing: "-0.02em" }}>{hhmm}</span>
            <span style={{ fontSize: 11, color: "rgba(255,255,255,0.45)", fontWeight: 600 }}>
              :{secs}
            </span>
          </div>
          <span
            style={{
              fontSize: 10.5,
              color: "var(--text-secondary)",
              textTransform: "capitalize",
            }}
          >
            {dateLabel}
          </span>
        </div>

        {/* Month header */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            marginTop: 2,
          }}
        >
          <span
            style={{
              fontSize: 11,
              fontWeight: 650,
              textTransform: "capitalize",
              color: "rgba(255,255,255,0.88)",
            }}
          >
            {monthTitle}
          </span>
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            {monthOffset !== 0 && (
              <button
                type="button"
                className="cal-nav-btn timer-pill-pop"
                onClick={() => {
                  setMonthDir(monthOffset > 0 ? -1 : 1);
                  setMonthOffset(0);
                }}
                title={t("clock.backToCurrentMonth")}
                style={{
                  width: "auto",
                  padding: "0 6px",
                  fontSize: 9.5,
                  fontWeight: 700,
                  color: "var(--accent)",
                }}
              >
                {t("clock.today")}
              </button>
            )}
            <button
              type="button"
              className="cal-nav-btn"
              onClick={() => {
                setMonthDir(-1);
                setMonthOffset((m) => m - 1);
              }}
              title={t("clock.prevMonth")}
            >
              <ChevronLeft size={12} />
            </button>
            <button
              type="button"
              className="cal-nav-btn"
              onClick={() => {
                setMonthDir(1);
                setMonthOffset((m) => m + 1);
              }}
              title={t("clock.nextMonth")}
            >
              <ChevronRight size={12} />
            </button>
          </div>
        </div>

        {/* Calendar Grid */}
        <div style={{ marginTop: 2, overflow: "hidden" }}>
          <div
            className="tabular-nums"
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(7, 1fr)",
              textAlign: "center",
              fontSize: 9.5,
            }}
          >
            {weekDays.map((wd, idx) => (
              <div
                key={idx}
                style={{
                  color: "rgba(255,255,255,0.4)",
                  fontWeight: 600,
                  paddingBottom: 2,
                }}
              >
                {wd}
              </div>
            ))}
          </div>
          <div
            key={monthOffset}
            className="tabular-nums cal-month-slide"
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(7, 1fr)",
              rowGap: 2,
              textAlign: "center",
              fontSize: 9.5,
              ["--cal-dir" as string]: monthDir,
            }}
          >
            {calendarCells.map((cell, idx) => (
              <div
                key={idx}
                className={cell.currentMonth ? "cal-day-cell" : undefined}
                style={{
                  height: 18,
                  lineHeight: "18px",
                  borderRadius: 6,
                  fontWeight: cell.isToday ? 700 : 500,
                  background: cell.isToday ? "rgba(255,255,255,0.94)" : "transparent",
                  color: cell.isToday
                    ? "#0f131a"
                    : cell.currentMonth
                    ? "rgba(255,255,255,0.84)"
                    : "rgba(255,255,255,0.24)",
                }}
              >
                {cell.day}
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Right: Pomodoro / Quick Timer */}
      <div
        className={`glass-tile ${finished ? "timer-finish-glow" : ""}`}
        style={{
          padding: "10px 12px",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "space-between",
          borderColor: finished
            ? "rgba(52, 211, 153, 0.55)"
            : isUrgent
            ? "rgba(248, 113, 113, 0.48)"
            : undefined,
          transition: "border-color 200ms ease",
        }}
      >
        <div className="pomo-seg-track">
          {pomoPillTarget.ready && kind === "pomodoro" && (
            <span
              ref={pomoPillRef}
              className="pomo-seg-indicator liquid-pill-indicator"
              aria-hidden="true"
            />
          )}
          {(Object.keys(POMODORO_PRESETS) as PomodoroMode[]).map((k) => (
            <button
              key={k}
              ref={(el) => {
                pomoBtnRefs.current[k] = el;
              }}
              type="button"
              className={`pomo-pill ${kind === "pomodoro" && mode === k ? "active" : ""}`}
              onClick={() => onSelectMode(k)}
            >
              {presetLabels[k]}
            </button>
          ))}
        </div>

        {(kind === "quick" || mode === "custom") && !finished && (
          <span
            style={{
              fontSize: 9.5,
              fontWeight: 650,
              color: "var(--accent)",
              letterSpacing: "0.03em",
              marginTop: -4,
            }}
          >
            {label && label !== "Temporizador" ? label : t("clock.timerFallback")}
          </span>
        )}

        {/* Progress Ring + Countdown / Finished Alert */}
        <div
          className={
            isUrgent
              ? "timer-urgent-pulse"
              : running && !finished
              ? "pomo-ring-breathing"
              : undefined
          }
          style={{
            position: "relative",
            width: 84,
            height: 84,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {finished && (
            <>
              <span className="pomo-finish-wave" aria-hidden="true" />
              <span className="pomo-finish-wave w2" aria-hidden="true" />
              <span className="pomo-finish-wave w3" aria-hidden="true" />
            </>
          )}
          <div
            key={mode}
            className="pomo-mode-pop"
            style={{
              position: "relative",
              width: 84,
              height: 84,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
          <svg width="84" height="84" style={{ transform: "rotate(-90deg)" }}>
            <circle
              cx="42"
              cy="42"
              r={ringR}
              fill="none"
              stroke="rgba(255,255,255,0.12)"
              strokeWidth="4.8"
            />
            <circle
              cx="42"
              cy="42"
              r={ringR}
              fill="none"
              stroke={ringColor}
              strokeWidth="4.8"
              strokeLinecap="round"
              strokeDasharray={ringC}
              strokeDashoffset={finished ? 0 : ringOffset}
              style={{ transition: "stroke-dashoffset 280ms ease, stroke 200ms ease" }}
            />
          </svg>
          {finished ? (
            <div
              style={{
                position: "absolute",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 2,
                color: "#6ee7b7",
              }}
            >
              <Bell size={18} className="timer-finish-bell" />
              <span style={{ fontSize: 12, fontWeight: 750 }}>{t("clock.done")}</span>
            </div>
          ) : (
            <span
              className="tabular-nums"
              style={{
                position: "absolute",
                fontSize: 16,
                fontWeight: 700,
                letterSpacing: "-0.02em",
                color: isUrgent ? "#fca5a5" : "#ffffff",
              }}
            >
              {pomoMin}:{pomoSec}
            </span>
          )}
          </div>
        </div>

        {/* Timer Controls */}
        <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
          {finished ? (
            <button
              type="button"
              className="pomo-primary-btn glass-press"
              onClick={() => {
                onDismissFinished?.();
              }}
              style={{
                border: "none",
                borderRadius: 999,
                padding: "6px 16px",
                background: "#34d399",
                color: "#052e16",
                fontSize: 11.5,
                fontWeight: 700,
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                cursor: "pointer",
              }}
            >
              {t("clock.accept")}
            </button>
          ) : (
            <>
              {!running && (
                <button
                  type="button"
                  className="cal-nav-btn"
                  onClick={() => onAdjustMinutes(-1)}
                  title="-1 min"
                >
                  <Minus size={11} />
                </button>
              )}

              <button
                type="button"
                className="pomo-primary-btn glass-press"
                onClick={onToggleRun}
                style={{
                  border: "none",
                  borderRadius: 999,
                  padding: "5px 14px",
                  background: running ? "rgba(251, 191, 36, 0.22)" : "rgba(255, 255, 255, 0.92)",
                  color: running ? "#fde68a" : "#0f131a",
                  fontSize: 11,
                  fontWeight: 650,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  cursor: "pointer",
                }}
              >
                {running ? (
                  <Pause size={12} fill="currentColor" />
                ) : (
                  <Play size={12} fill="currentColor" />
                )}
                {running ? t("clock.pause") : t("clock.start")}
              </button>

              {!running && (
                <button
                  type="button"
                  className="cal-nav-btn"
                  onClick={() => onAdjustMinutes(1)}
                  title="+1 min"
                >
                  <Plus size={11} />
                </button>
              )}

              <button
                type="button"
                className="cal-nav-btn"
                onClick={onReset}
                title={t("clock.reset")}
              >
                <RotateCcw size={11} />
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
