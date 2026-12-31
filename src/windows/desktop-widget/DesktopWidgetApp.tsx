import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ArrowDown,
  ArrowUp,
  Bell,
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  Cpu,
  GripHorizontal,
  LocateFixed,
  Lock,
  Music2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  SkipBack,
  SkipForward,
  Sparkles,
  Trash2,
  Unlock,
  Wifi,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { BackdropSurface } from "../../engine/BackdropSurface";
import {
  applyOpticsFromSettings,
  loadSavedOptics,
  type GlassCapsule,
  type GlassOptics,
} from "../../engine/LiquidGlassCanvas";
import {
  createTranslator,
  getIntlLocale,
  pickLang,
  useResolvedLanguage,
} from "../../shared/i18n";
import { APPS_I18N } from "../../shared/i18n/apps";
import {
  applyAccentColor,
  resolvePerformanceMode,
  type AppLanguage,
  type AppSettings,
  type PerformanceMode,
} from "../../shared/settings";
import {
  DEFAULT_TIMER_STATE,
  POMODORO_PRESETS,
  type PomodoroMode,
  type TimerStateDto,
} from "../notch/ClockPomodoroTab";
import { EMPTY_METRICS, type SystemMetrics } from "../notch/MetricsTab";
import { EMPTY_MEDIA_STATE, type MediaState } from "../notch/MusicTab";
import {
  EMPTY_WEATHER,
  renderWeatherIcon,
  type WeatherStateDto,
} from "../notch/NotchWeatherTab";

export interface DesktopWidgetConfig {
  id: string;
  kind: string;
  x: number;
  y: number;
  scale: "sm" | "md" | "lg" | string;
  locked: boolean;
  style: "glass" | "minimal" | string;
  noteText: string;
  visible: boolean;
}

export interface PomodoroSyncState {
  mode: PomodoroMode;
  remainingSec: number;
  totalSec: number;
  running: boolean;
}

interface Props {
  widgetId: string;
  kind: string;
}

interface AudioReactiveSampleDto {
  level?: number;
  beat?: number;
  bands?: number[];
}

interface ExtendedSystemMetrics extends SystemMetrics {
  netRxKbps?: number;
  netTxKbps?: number;
}

interface TodoItem {
  id: string;
  text: string;
  done: boolean;
}

interface NetPoint {
  rx: number;
  tx: number;
}

const ZERO_BANDS = [0, 0, 0, 0, 0, 0, 0, 0];
const MAX_NET_POINTS = 24;
const WEEKDAYS_ES = ["L", "M", "X", "J", "V", "S", "D"];
const WEEKDAYS_EN = ["M", "T", "W", "T", "F", "S", "S"];

function formatNetSpeed(kbps: number): string {
  const safe = Number.isFinite(kbps) && kbps > 0 ? kbps : 0;
  if (safe >= 1024) return `${(safe / 1024).toFixed(safe >= 10240 ? 0 : 1)} MB/s`;
  if (safe >= 100) return `${safe.toFixed(0)} KB/s`;
  return `${safe.toFixed(1)} KB/s`;
}

function loadTodoItems(widgetId: string): TodoItem[] {
  try {
    const raw = window.localStorage.getItem(`lumina-widget-todo-${widgetId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is TodoItem =>
          Boolean(item) &&
          typeof item.id === "string" &&
          typeof item.text === "string" &&
          typeof item.done === "boolean"
      )
      .slice(0, 80);
  } catch {
    return [];
  }
}

function saveTodoItems(widgetId: string, items: TodoItem[]): void {
  try {
    window.localStorage.setItem(`lumina-widget-todo-${widgetId}`, JSON.stringify(items));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function NetworkSparkline({ history }: { history: NetPoint[] }) {
  const pts =
    history.length >= 2
      ? history
      : history.length === 1
      ? [history[0], history[0]]
      : [
          { rx: 0, tx: 0 },
          { rx: 0, tx: 0 },
        ];
  const w = 180;
  const h = 48;
  const peak = Math.max(
    10,
    ...pts.map((p) => Math.max(Number.isFinite(p.rx) ? p.rx : 0, Number.isFinite(p.tx) ? p.tx : 0))
  );
  const stepX = w / Math.max(1, pts.length - 1);

  const buildPath = (pick: (p: NetPoint) => number) =>
    pts
      .map((p, i) => {
        const val = Math.max(0, Number.isFinite(pick(p)) ? pick(p) : 0);
        const x = i * stepX;
        const y = h - 4 - (val / peak) * (h - 9);
        return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");

  const rxLine = buildPath((p) => p.rx);
  const txLine = buildPath((p) => p.tx);
  const rxArea = `${rxLine} L${w},${h} L0,${h} Z`;
  const txArea = `${txLine} L${w},${h} L0,${h} Z`;

  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="none"
      style={{ width: "100%", height: "100%", minHeight: 36, display: "block" }}
    >
      <defs>
        <linearGradient id="w-net-rx-grad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#38bdf8" stopOpacity="0.34" />
          <stop offset="100%" stopColor="#38bdf8" stopOpacity="0.02" />
        </linearGradient>
        <linearGradient id="w-net-tx-grad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#34d399" stopOpacity="0.26" />
          <stop offset="100%" stopColor="#34d399" stopOpacity="0.02" />
        </linearGradient>
      </defs>
      <path d={rxArea} fill="url(#w-net-rx-grad)" />
      <path d={txArea} fill="url(#w-net-tx-grad)" />
      <path
        d={rxLine}
        fill="none"
        stroke="#38bdf8"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d={txLine}
        fill="none"
        stroke="#34d399"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

const STARTUP_RETRY_DELAYS_MS = [60, 120, 250, 400, 600];

async function invokeWithRetry<T>(cmd: string, isCancelled: () => boolean): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= STARTUP_RETRY_DELAYS_MS.length; attempt++) {
    if (isCancelled()) throw new Error("cancelled");
    try {
      return await invoke<T>(cmd);
    } catch (err) {
      lastErr = err;
      if (attempt === STARTUP_RETRY_DELAYS_MS.length || isCancelled()) break;
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, STARTUP_RETRY_DELAYS_MS[attempt]);
      });
    }
  }
  throw lastErr;
}

export function DesktopWidgetApp({ widgetId, kind }: Props) {
  const [config, setConfig] = useState<DesktopWidgetConfig>({
    id: widgetId,
    kind,
    x: 60,
    y: 80,
    scale: "md",
    locked: false,
    style: "glass",
    noteText: "",
    visible: true,
  });
  const [hovered, setHovered] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [clock24h, setClock24h] = useState(false);
  const [powerSaverMode, setPowerSaverMode] = useState(false);
  const [performanceMode, setPerformanceMode] = useState<PerformanceMode>("full");
  const [languagePref, setLanguagePref] = useState<AppLanguage>("auto");
  const lang = useResolvedLanguage(languagePref);
  const t = createTranslator(APPS_I18N, lang);
  const intlLocale = getIntlLocale(lang);
  const [now, setNow] = useState(() => new Date());
  const [media, setMedia] = useState<MediaState>(EMPTY_MEDIA_STATE);
  const [metrics, setMetrics] = useState<ExtendedSystemMetrics>(EMPTY_METRICS);
  const [pomo, setPomo] = useState<TimerStateDto>(DEFAULT_TIMER_STATE);
  const [noteDraft, setNoteDraft] = useState("");
  const [brokenThumbUrl, setBrokenThumbUrl] = useState<string | null>(null);
  const [audioBands, setAudioBands] = useState<number[]>(ZERO_BANDS);
  const [weather, setWeather] = useState<WeatherStateDto>(EMPTY_WEATHER);
  const [weatherRefreshing, setWeatherRefreshing] = useState(false);
  const [weatherLocating, setWeatherLocating] = useState(false);
  const [weatherError, setWeatherError] = useState<string | null>(null);
  const [todoItems, setTodoItems] = useState<TodoItem[]>(() =>
    kind === "todo" ? loadTodoItems(widgetId) : []
  );
  const [todoDraft, setTodoDraft] = useState("");
  const [calMonth, setCalMonth] = useState(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });
  const [calDir, setCalDir] = useState<1 | -1>(1);
  const [netHistory, setNetHistory] = useState<NetPoint[]>([]);
  const noteLoadedRef = useRef(false);
  const noteSaveTimerRef = useRef<number | null>(null);
  const noteDraftRef = useRef("");
  const noteDirtyRef = useRef(false);
  const validThumb =
    media.thumbnailDataUrl && brokenThumbUrl !== media.thumbnailDataUrl
      ? media.thumbnailDataUrl
      : null;
  const [prevThumb, setPrevThumb] = useState<string | null>(null);
  const lastThumbRef = useRef<string | null>(validThumb);
  const thumbTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (kind !== "music") return;
    const prev = lastThumbRef.current;
    if (prev === validThumb) return;
    if (thumbTimerRef.current !== null) {
      window.clearTimeout(thumbTimerRef.current);
      thumbTimerRef.current = null;
    }
    if (prev) {
      setPrevThumb(prev);
      thumbTimerRef.current = window.setTimeout(() => {
        thumbTimerRef.current = null;
        setPrevThumb(null);
      }, 320);
    } else {
      setPrevThumb(null);
    }
    lastThumbRef.current = validThumb;
  }, [kind, validThumb]);

  useEffect(() => {
    return () => {
      if (thumbTimerRef.current !== null) {
        window.clearTimeout(thumbTimerRef.current);
        thumbTimerRef.current = null;
      }
    };
  }, []);

  const opticsRef = useRef<GlassOptics>(loadSavedOptics());
  const capsulesRef = useRef<GlassCapsule[]>([]);
  const animatingRef = useRef(false);
  const requestRenderRef = useRef<(() => void) | null>(null);

  const isGlass = config.style !== "minimal";

  // Reveal minimal widgets (where LiquidGlassCanvas is inactive) after 3 painted frames
  useEffect(() => {
    if (isGlass) return;
    let cancelled = false;
    let rafId = 0;
    const waitFrames = (frames: number) => {
      if (cancelled) return;
      if (frames <= 0) {
        rafId = 0;
        void invoke("mark_overlay_ready", { windowId: widgetId }).catch(() => {});
        return;
      }
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        waitFrames(frames - 1);
      });
    };
    waitFrames(3);
    return () => {
      cancelled = true;
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };
  }, [isGlass, widgetId]);

  // Keep WebGL2 SDF capsule aligned to window size with 8px margin for soft shadow
  useEffect(() => {
    const syncCapsule = () => {
      if (isGlass) {
        const w = Math.max(40, window.innerWidth - 16);
        const h = Math.max(40, window.innerHeight - 16);
        capsulesRef.current = [{ x: 8, y: 8, w, h, radius: 22 }];
      } else {
        capsulesRef.current = [];
      }
      requestRenderRef.current?.();
    };
    syncCapsule();
    window.addEventListener("resize", syncCapsule);
    return () => window.removeEventListener("resize", syncCapsule);
  }, [isGlass, isFullscreen]);

  useEffect(() => {
    if (kind !== "clock" && kind !== "calendar") return;
    setNow(new Date());
    const intervalMs = kind === "clock" ? 1000 : 60_000;
    const id = window.setInterval(() => setNow(new Date()), intervalMs);
    return () => clearInterval(id);
  }, [kind]);

  useEffect(() => {
    if (kind !== "todo") return;
    setTodoItems(loadTodoItems(widgetId));
  }, [kind, widgetId]);

  useEffect(() => {
    if (kind !== "todo") return;
    saveTodoItems(widgetId, todoItems);
  }, [kind, widgetId, todoItems]);

  useEffect(() => {
    let cancelled = false;
    let settingsEventReceived = false;

    const cleanups: Promise<() => void>[] = [];

    const unlistenSettings = listen<AppSettings>("settings:changed", (ev) => {
      if (cancelled) return;
      settingsEventReceived = true;
      applyAccentColor(ev.payload.accentColor);
      setClock24h(Boolean(ev.payload.dockClock24h));
      setPowerSaverMode(Boolean(ev.payload.powerSaverMode));
      setPerformanceMode(resolvePerformanceMode(ev.payload));
      if (ev.payload.language) setLanguagePref(ev.payload.language);
      if (ev.payload.glassOptics) {
        opticsRef.current = applyOpticsFromSettings(ev.payload.glassOptics);
        requestRenderRef.current?.();
      }
    });
    cleanups.push(unlistenSettings);

    const hydrateSettings = async () => {
      await Promise.allSettled([unlistenSettings]);
      if (cancelled) return;
      invokeWithRetry<AppSettings>("get_app_settings", () => cancelled)
        .then((s) => {
          if (cancelled || settingsEventReceived) return;
          applyAccentColor(s.accentColor);
          setClock24h(Boolean(s.dockClock24h));
          setPowerSaverMode(Boolean(s.powerSaverMode));
          setPerformanceMode(resolvePerformanceMode(s));
          if (s.language) setLanguagePref(s.language);
          opticsRef.current = applyOpticsFromSettings(s.glassOptics);
          requestRenderRef.current?.();
        })
        .catch(() => {});
    };
    void hydrateSettings();

    invoke<DesktopWidgetConfig[]>("get_desktop_widgets")
      .then((list) => {
        if (cancelled) return;
        const found = list.find((w) => w.id === widgetId);
        if (found) {
          setConfig(found);
          if (!noteLoadedRef.current) {
            noteLoadedRef.current = true;
            const text = found.noteText ?? "";
            noteDraftRef.current = text;
            setNoteDraft(text);
          }
        }
      })
      .catch(() => {});

    cleanups.push(
      listen<DesktopWidgetConfig[]>("widgets:changed", (ev) => {
        const found = ev.payload.find((w) => w.id === widgetId);
        if (found) {
          setConfig(found);
          if (!noteLoadedRef.current) {
            noteLoadedRef.current = true;
            const text = found.noteText ?? "";
            noteDraftRef.current = text;
            setNoteDraft(text);
          }
        }
      })
    );

    cleanups.push(
      listen<GlassOptics>("glass:optics", (ev) => {
        opticsRef.current = ev.payload;
        requestRenderRef.current?.();
      })
    );

    cleanups.push(
      listen<boolean>("overlay:fullscreen", (ev) => {
        setIsFullscreen(Boolean(ev.payload));
      })
    );

    if (kind === "music") {
      invoke<MediaState>("get_media_state")
        .then((m) => {
          if (!cancelled) setMedia(m);
        })
        .catch(() => {});
      cleanups.push(
        listen<MediaState>("media:changed", (ev) => {
          setMedia(ev.payload);
        })
      );
      cleanups.push(
        listen<AudioReactiveSampleDto>("audio:reactive", (ev) => {
          const rawBands = ev.payload?.bands;
          if (Array.isArray(rawBands) && rawBands.length > 0) {
            setAudioBands(
              Array.from({ length: 8 }, (_, idx) => {
                const v = rawBands[idx] ?? 0;
                return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
              })
            );
          } else {
            const lvl = Number.isFinite(ev.payload?.level) ? ev.payload!.level! : 0;
            const clamped = Math.max(0, Math.min(1, lvl));
            setAudioBands([
              clamped * 0.85,
              clamped * 1.0,
              clamped * 0.92,
              clamped * 0.78,
              clamped * 0.88,
              clamped * 0.7,
              clamped * 0.62,
              clamped * 0.5,
            ]);
          }
        })
      );
    } else if (kind === "metrics") {
      invoke<ExtendedSystemMetrics>("get_system_metrics")
        .then((m) => {
          if (!cancelled) setMetrics(m);
        })
        .catch(() => {});
      cleanups.push(
        listen<ExtendedSystemMetrics>("metrics:changed", (ev) => {
          setMetrics(ev.payload);
        })
      );
    } else if (kind === "network") {
      const pushSample = (m: ExtendedSystemMetrics) => {
        const rx = Number.isFinite(m.netRxKbps) ? Math.max(0, m.netRxKbps!) : 0;
        const tx = Number.isFinite(m.netTxKbps) ? Math.max(0, m.netTxKbps!) : 0;
        setMetrics(m);
        setNetHistory((prev) => [...prev.slice(-(MAX_NET_POINTS - 1)), { rx, tx }]);
      };
      invoke<ExtendedSystemMetrics>("get_system_metrics")
        .then((m) => {
          if (!cancelled && m) pushSample(m);
        })
        .catch(() => {});
      cleanups.push(
        listen<ExtendedSystemMetrics>("metrics:changed", (ev) => {
          if (ev.payload) pushSample(ev.payload);
        })
      );
    } else if (kind === "weather") {
      invoke<WeatherStateDto>("get_weather_state")
        .then((w) => {
          if (!cancelled && w) setWeather(w);
        })
        .catch(() => {});
      cleanups.push(
        listen<WeatherStateDto>("weather:changed", (ev) => {
          if (ev.payload) setWeather(ev.payload);
        })
      );
    } else if (kind === "pomodoro") {
      invoke<TimerStateDto>("get_timer_state")
        .then((t) => {
          if (!cancelled && t) setPomo(t);
        })
        .catch(() => {});
      cleanups.push(
        listen<TimerStateDto>("timer:changed", (ev) => {
          if (ev.payload) setPomo(ev.payload);
        })
      );
    }

    const flushPendingNote = () => {
      if (kind !== "notes" || !noteDirtyRef.current) return;
      if (noteSaveTimerRef.current) {
        window.clearTimeout(noteSaveTimerRef.current);
        noteSaveTimerRef.current = null;
      }
      noteDirtyRef.current = false;
      void invoke("update_desktop_widget", {
        id: widgetId,
        scale: null,
        locked: null,
        style: null,
        noteText: noteDraftRef.current,
      }).catch(() => {});
    };

    window.addEventListener("beforeunload", flushPendingNote);

    return () => {
      cancelled = true;
      window.removeEventListener("beforeunload", flushPendingNote);
      flushPendingNote();
      if (noteSaveTimerRef.current) {
        window.clearTimeout(noteSaveTimerRef.current);
        noteSaveTimerRef.current = null;
      }
      for (const p of cleanups) {
        void p.then((f) => f()).catch(() => {});
      }
    };
  }, [widgetId, kind]);

  const patchWidget = (patch: Partial<{ scale: string; locked: boolean; style: string; noteText: string }>) => {
    void invoke<DesktopWidgetConfig[]>("update_desktop_widget", {
      id: widgetId,
      scale: patch.scale ?? null,
      locked: patch.locked ?? null,
      style: patch.style ?? null,
      noteText: patch.noteText ?? null,
    }).catch(() => {});
  };

  const cycleScale = () => {
    const order = ["sm", "md", "lg"];
    const next = order[(order.indexOf(config.scale) + 1) % order.length];
    patchWidget({ scale: next });
  };

  const startDrag = () => {
    if (config.locked) return;
    void getCurrentWindow().startDragging().catch(() => {});
  };

  const scaleFactor = config.scale === "sm" ? 0.88 : config.scale === "lg" ? 1.14 : 1;

  const calendarCells = useMemo(() => {
    const year = calMonth.getFullYear();
    const month = calMonth.getMonth();
    const first = new Date(year, month, 1);
    const startOffset = (first.getDay() + 6) % 7; // Monday = 0
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const cells: Array<{ day: number; inMonth: boolean }> = [];
    for (let i = 0; i < startOffset; i++) {
      cells.push({ day: 0, inMonth: false });
    }
    for (let d = 1; d <= daysInMonth; d++) {
      cells.push({ day: d, inMonth: true });
    }
    while (cells.length % 7 !== 0) {
      cells.push({ day: 0, inMonth: false });
    }
    return cells;
  }, [calMonth]);

  const addTodo = () => {
    const text = todoDraft.trim();
    if (!text) return;
    setTodoItems((prev) => [
      { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, text, done: false },
      ...prev,
    ]);
    setTodoDraft("");
  };

  const toggleTodo = (id: string) => {
    setTodoItems((prev) => prev.map((it) => (it.id === id ? { ...it, done: !it.done } : it)));
  };

  const removeTodo = (id: string) => {
    setTodoItems((prev) => prev.filter((it) => it.id !== id));
  };

  const handleWeatherRefresh = async () => {
    if (weatherRefreshing || weatherLocating) return;
    setWeatherRefreshing(true);
    setWeatherError(null);
    const minSpin = new Promise<void>((resolve) => window.setTimeout(resolve, 480));
    try {
      const [res] = await Promise.allSettled([
        invoke<WeatherStateDto>("refresh_weather"),
        minSpin,
      ]);
      if (res.status === "fulfilled" && res.value) {
        setWeather(res.value);
      } else {
        setWeatherError(t("widget.weatherRefreshError"));
      }
    } finally {
      setWeatherRefreshing(false);
    }
  };

  const handleWeatherLocate = async () => {
    if (weatherLocating || weatherRefreshing) return;
    setWeatherLocating(true);
    setWeatherError(null);
    const minSpin = new Promise<void>((resolve) => window.setTimeout(resolve, 450));
    try {
      const [res] = await Promise.allSettled([
        invoke<WeatherStateDto>("detect_weather_location"),
        minSpin,
      ]);
      if (res.status === "fulfilled" && res.value) {
        setWeather(res.value);
      } else {
        setWeatherError(t("widget.weatherRefreshError"));
      }
    } finally {
      setWeatherLocating(false);
    }
  };

  return (
    <div
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        position: "relative",
        width: "100vw",
        height: "100vh",
        overflow: "hidden",
      }}
    >
      <BackdropSurface
        windowId={widgetId}
        active={isGlass && !isFullscreen}
        capsulesRef={capsulesRef}
        opticsRef={opticsRef}
        performanceMode={performanceMode}
        powerSaver={powerSaverMode}
        animatingRef={animatingRef}
        requestRenderRef={requestRenderRef}
      />

      {/* Widget Content Container aligned to SDF capsule */}
      <div
        onPointerDown={(e) => {
          if (config.locked || kind === "notes") return;
          if ((e.target as HTMLElement).closest("button, textarea, input, select")) return;
          if (e.button === 0) startDrag();
        }}
        style={{
          position: "absolute",
          inset: 8,
          borderRadius: 22,
          padding: "13px 15px",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          zIndex: 2,
          cursor: config.locked ? "default" : kind === "notes" ? "default" : "grab",
          textShadow: isGlass ? "none" : "0 2px 10px rgba(0, 0, 0, 0.72)",
        }}
      >
        {/* Hover Micro-Toolbar */}
        <div
          style={{
            position: "absolute",
            top: 7,
            right: 8,
            display: "flex",
            alignItems: "center",
            gap: 3,
            padding: "2px 5px",
            borderRadius: 999,
            background: "rgba(12, 15, 22, 0.72)",
            border: "1px solid rgba(255, 255, 255, 0.14)",
            opacity: hovered ? 1 : 0,
            transform: hovered ? "translateY(0) scale(1)" : "translateY(-3px) scale(0.96)",
            pointerEvents: hovered ? "auto" : "none",
            transition: "opacity 160ms ease, transform 180ms cubic-bezier(0.22, 1, 0.36, 1)",
            zIndex: 5,
          }}
        >
          {!config.locked && (
            <button
              type="button"
              className="shelf-icon-btn"
              title={t("widget.drag")}
              onPointerDown={(e) => {
                e.stopPropagation();
                if (e.button === 0) startDrag();
              }}
              style={{ cursor: "grab" }}
            >
              <GripHorizontal size={12} />
            </button>
          )}
          <button
            type="button"
            className="shelf-icon-btn"
            title={t("widget.scale")}
            onClick={cycleScale}
            style={{ fontSize: 9.5, fontWeight: 700, width: "auto", padding: "0 4px" }}
          >
            {config.scale.toUpperCase()}
          </button>
          <button
            type="button"
            className="shelf-icon-btn"
            title={isGlass ? t("widget.styleMinimal") : t("widget.styleGlass")}
            onClick={() => patchWidget({ style: isGlass ? "minimal" : "glass" })}
            style={{ color: isGlass ? "var(--accent)" : "#fde68a" }}
          >
            <Sparkles size={11} />
          </button>
          <button
            type="button"
            className="shelf-icon-btn"
            title={config.locked ? t("widget.unlock") : t("widget.lock")}
            onClick={() => patchWidget({ locked: !config.locked })}
            style={{ color: config.locked ? "#fbbf24" : undefined }}
          >
            {config.locked ? <Lock size={11} /> : <Unlock size={11} />}
          </button>
          <button
            type="button"
            className="shelf-icon-btn"
            title={t("widget.remove")}
            onClick={() => {
              void invoke("remove_desktop_widget", { id: widgetId }).catch(() => {});
            }}
          >
            <X size={11} />
          </button>
        </div>

        {/* CLOCK WIDGET */}
        {kind === "clock" && (
          <div
            style={{
              flex: 1,
              display: "flex",
              flexDirection: "column",
              justifyContent: "center",
              gap: 4,
            }}
          >
            <div
              className="tabular-nums"
              style={{
                fontSize: Math.round(38 * scaleFactor),
                fontWeight: 700,
                letterSpacing: "-0.03em",
                lineHeight: 1.02,
              }}
            >
              {now.toLocaleTimeString(intlLocale, {
                hour: clock24h ? "2-digit" : "numeric",
                minute: "2-digit",
                hour12: !clock24h,
              })}
              <span
                style={{
                  fontSize: Math.round(16 * scaleFactor),
                  opacity: 0.52,
                  marginLeft: 4,
                }}
              >
                {now.getSeconds().toString().padStart(2, "0")}
              </span>
            </div>
            <div
              style={{
                fontSize: Math.round(12.5 * scaleFactor),
                color: "rgba(255,255,255,0.75)",
                textTransform: "capitalize",
                fontWeight: 550,
              }}
            >
              {now.toLocaleDateString(intlLocale, {
                weekday: "long",
                day: "numeric",
                month: "long",
              })}
            </div>
          </div>
        )}

        {/* MUSIC WIDGET */}
        {kind === "music" && (
          <div style={{ flex: 1, display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
            <button
              type="button"
              disabled={!media.hasSession}
              aria-label={
                media.hasSession
                  ? media.sourceApp
                    ? t("cc.openPlayerNamed", { app: media.sourceApp })
                    : t("cc.openPlayer")
                  : undefined
              }
              title={
                media.hasSession
                  ? media.sourceApp
                    ? t("cc.openPlayerNamed", { app: media.sourceApp })
                    : t("cc.openPlayer")
                  : undefined
              }
              onClick={(e) => {
                if (!media.hasSession) return;
                e.stopPropagation();
                void invoke("open_media_source_app").catch(() => {});
              }}
              onMouseEnter={(e) => {
                if (media.hasSession) {
                  e.currentTarget.style.transform = "scale(1.05)";
                }
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.transform = "scale(1)";
              }}
              style={{
                appearance: "none",
                padding: 0,
                position: "relative",
                width: Math.round(64 * scaleFactor),
                height: Math.round(64 * scaleFactor),
                borderRadius: 14,
                overflow: "hidden",
                background: "rgba(255,255,255,0.08)",
                border: "1px solid rgba(255,255,255,0.16)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
                cursor: media.hasSession ? "pointer" : "default",
                transition: "transform 180ms cubic-bezier(0.22, 1, 0.36, 1)",
              }}
            >
              {prevThumb && (
                <img
                  src={prevThumb}
                  alt=""
                  draggable={false}
                  style={{
                    position: "absolute",
                    inset: 0,
                    width: "100%",
                    height: "100%",
                    objectFit: "cover",
                  }}
                />
              )}
              {validThumb ? (
                <img
                  key={validThumb}
                  src={validThumb}
                  alt=""
                  draggable={false}
                  className={prevThumb ? "media-art-swap" : undefined}
                  onError={() => setBrokenThumbUrl(media.thumbnailDataUrl)}
                  style={{
                    position: "absolute",
                    inset: 0,
                    width: "100%",
                    height: "100%",
                    objectFit: "cover",
                  }}
                />
              ) : (
                !prevThumb && <Music2 size={24} opacity={0.55} />
              )}
            </button>
            <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
              <div
                style={{
                  fontSize: Math.round(13 * scaleFactor),
                  fontWeight: 650,
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {media.hasSession ? media.title || media.sourceApp : t("widget.noMusic")}
              </div>
              <div
                style={{
                  fontSize: Math.round(11 * scaleFactor),
                  color: "rgba(255,255,255,0.68)",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {media.hasSession ? media.artist || media.sourceApp : t("widget.playSomething")}
              </div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 2 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <button
                    type="button"
                    className="media-btn"
                    style={{ width: 24, height: 24 }}
                    title={t("widget.prev")}
                    aria-label={t("widget.prev")}
                    onClick={() => void invoke("media_prev").catch(() => {})}
                  >
                    <SkipBack size={13} fill="currentColor" />
                  </button>
                  <button
                    type="button"
                    className="media-play-btn"
                    style={{ width: 28, height: 28 }}
                    title={media.isPlaying ? t("cc.pause") : t("cc.play")}
                    aria-label={media.isPlaying ? t("cc.pause") : t("cc.play")}
                    onClick={() => void invoke("media_play_pause").catch(() => {})}
                  >
                    {media.isPlaying ? (
                      <Pause size={13} fill="currentColor" />
                    ) : (
                      <Play size={13} fill="currentColor" style={{ marginLeft: 1 }} />
                    )}
                  </button>
                  <button
                    type="button"
                    className="media-btn"
                    style={{ width: 24, height: 24 }}
                    title={t("widget.next")}
                    aria-label={t("widget.next")}
                    onClick={() => void invoke("media_next").catch(() => {})}
                  >
                    <SkipForward size={13} fill="currentColor" />
                  </button>
                </div>

                {/* Live 8-band FFT Spectrum Visualizer */}
                <div
                  className="fft-spectrum"
                  aria-hidden="true"
                  style={{ height: Math.round(18 * scaleFactor), opacity: media.isPlaying ? 0.95 : 0.32 }}
                >
                  {audioBands.map((band, idx) => {
                    const level = media.isPlaying ? Math.max(0.14, Math.min(1, band)) : 0.14;
                    return (
                      <span
                        key={idx}
                        className="fft-bar"
                        style={{
                          transform: `scaleY(${level.toFixed(3)})`,
                        }}
                      />
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* METRICS WIDGET */}
        {kind === "metrics" && (
          <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, fontWeight: 650, color: "rgba(255,255,255,0.72)" }}>
              <Cpu size={13} color="var(--accent)" /> {t("widget.systemLive")}
            </div>
            <div className="tabular-nums" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <div>
                <div style={{ fontSize: 10, color: "rgba(255,255,255,0.55)" }}>CPU</div>
                <div style={{ fontSize: Math.round(20 * scaleFactor), fontWeight: 700, color: "var(--accent)" }}>
                  {metrics.cpuPct.toFixed(0)}%
                </div>
              </div>
              <div>
                <div style={{ fontSize: 10, color: "rgba(255,255,255,0.55)" }}>RAM</div>
                <div style={{ fontSize: Math.round(20 * scaleFactor), fontWeight: 700, color: "#a78bfa" }}>
                  {metrics.ramPct.toFixed(0)}%
                </div>
              </div>
            </div>
            <div
              className="tabular-nums"
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 2,
                fontSize: 10.5,
                color: "rgba(255,255,255,0.72)",
                minWidth: 0,
              }}
            >
              {metrics.gpus.length > 0 ? (
                metrics.gpus.slice(0, 2).map((g, idx) => (
                  <div
                    key={`${g.name}-${idx}`}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 6,
                      minWidth: 0,
                    }}
                  >
                    <span
                      title={g.name}
                      style={{
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        minWidth: 0,
                      }}
                    >
                      {g.name}
                    </span>
                    <b style={{ flexShrink: 0 }}>{g.utilizationPct.toFixed(0)}%</b>
                  </div>
                ))
              ) : (
                <span style={{ color: "rgba(255,255,255,0.48)" }}>{t("widget.noGpuData")}</span>
              )}
            </div>
          </div>
        )}

        {/* POMODORO WIDGET */}
        {kind === "pomodoro" && (() => {
          const isUrgent = pomo.running && pomo.remainingSec > 0 && pomo.remainingSec <= 10;
          const badgeLabel =
            pomo.mode === "focus"
              ? t("widget.pomoFocus")
              : pomo.mode === "short"
              ? t("widget.pomoShort")
              : pomo.mode === "long"
              ? t("widget.pomoLong")
              : pomo.label ||
                (pomo.mode !== "custom"
                  ? POMODORO_PRESETS[pomo.mode as PomodoroMode]?.label
                  : undefined) ||
                t("widget.pomoFocus");
          return (
            <div
              className={pomo.finished ? "timer-finish-glow" : undefined}
              style={{
                flex: 1,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "space-between",
                borderRadius: 14,
              }}
            >
              <span
                style={{
                  fontSize: 10.5,
                  fontWeight: 650,
                  color: pomo.finished ? "#6ee7b7" : isUrgent ? "#fca5a5" : "#fde68a",
                  textTransform: "uppercase",
                  letterSpacing: "0.06em",
                }}
              >
                {badgeLabel}
              </span>
              {pomo.finished ? (
                <div
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    fontSize: Math.round(24 * scaleFactor),
                    fontWeight: 750,
                    color: "#6ee7b7",
                  }}
                >
                  <Bell size={Math.round(20 * scaleFactor)} className="timer-finish-bell" />
                  <span>{t("widget.pomoDone")}</span>
                </div>
              ) : (
                <div
                  className={`tabular-nums ${isUrgent ? "timer-urgent-pulse" : ""}`}
                  style={{
                    fontSize: Math.round(32 * scaleFactor),
                    fontWeight: 700,
                    letterSpacing: "-0.02em",
                    color: isUrgent ? "#fca5a5" : undefined,
                  }}
                >
                  {Math.floor(Math.max(0, pomo.remainingSec) / 60).toString().padStart(2, "0")}:
                  {(Math.max(0, pomo.remainingSec) % 60).toString().padStart(2, "0")}
                </div>
              )}
              <div style={{ display: "flex", gap: 8 }}>
                {pomo.finished ? (
                  <button
                    type="button"
                    className="pomo-primary-btn"
                    onClick={() => {
                      void invoke<TimerStateDto>("timer_dismiss_finished")
                        .then((t) => t && setPomo(t))
                        .catch(() => {});
                    }}
                    style={{
                      border: "none",
                      borderRadius: 999,
                      padding: "4px 14px",
                      background: "#34d399",
                      color: "#052e16",
                      fontSize: 11,
                      fontWeight: 700,
                      cursor: "pointer",
                    }}
                  >
                    {t("widget.pomoAccept")}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="pomo-primary-btn"
                      onClick={() => {
                        void invoke<TimerStateDto>("timer_toggle")
                          .then((t) => t && setPomo(t))
                          .catch(() => {});
                      }}
                      style={{
                        border: "none",
                        borderRadius: 999,
                        padding: "4px 12px",
                        background: pomo.running ? "rgba(251,191,36,0.22)" : "rgba(255,255,255,0.92)",
                        color: pomo.running ? "#fde68a" : "#0f131a",
                        fontSize: 11,
                        fontWeight: 650,
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                      }}
                    >
                      {pomo.running ? (
                        <Pause size={11} fill="currentColor" />
                      ) : (
                        <Play size={11} fill="currentColor" />
                      )}
                      {pomo.running ? t("cc.pause") : t("widget.pomoStart")}
                    </button>
                    <button
                      type="button"
                      className="cal-nav-btn"
                      onClick={() => {
                        void invoke<TimerStateDto>("timer_reset")
                          .then((t) => t && setPomo(t))
                          .catch(() => {});
                      }}
                      title={t("widget.pomoReset")}
                    >
                      <RotateCcw size={11} />
                    </button>
                  </>
                )}
              </div>
            </div>
          );
        })()}

        {/* NOTES WIDGET */}
        {kind === "notes" && (
          <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 6, minHeight: 0 }}>
            <div
              onPointerDown={(e) => {
                if (!config.locked && e.button === 0) startDrag();
              }}
              style={{
                fontSize: 10.5,
                fontWeight: 650,
                color: "rgba(255,255,255,0.62)",
                letterSpacing: "0.05em",
                textTransform: "uppercase",
                cursor: config.locked ? "default" : "grab",
              }}
            >
              {t("widget.notesTitle")}
            </div>
            <textarea
              value={noteDraft}
              placeholder={t("widget.notesPlaceholder")}
              onChange={(e) => {
                const next = e.target.value;
                noteDraftRef.current = next;
                noteDirtyRef.current = true;
                setNoteDraft(next);
                if (noteSaveTimerRef.current) {
                  window.clearTimeout(noteSaveTimerRef.current);
                }
                noteSaveTimerRef.current = window.setTimeout(() => {
                  noteSaveTimerRef.current = null;
                  noteDirtyRef.current = false;
                  patchWidget({ noteText: next });
                }, 400);
              }}
              style={{
                flex: 1,
                width: "100%",
                resize: "none",
                border: "none",
                outline: "none",
                background: "transparent",
                color: "rgba(255,255,255,0.94)",
                fontFamily: "inherit",
                fontSize: Math.round(12.5 * scaleFactor),
                lineHeight: 1.45,
                userSelect: "text",
              }}
            />
          </div>
        )}

        {/* TODO WIDGET */}
        {kind === "todo" && (() => {
          const total = todoItems.length;
          const doneCount = todoItems.filter((t) => t.done).length;
          const pct = total > 0 ? Math.round((doneCount / total) * 100) : 0;
          return (
            <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 6, minHeight: 0 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                <span
                  style={{
                    fontSize: 10.5,
                    fontWeight: 650,
                    color: "rgba(255,255,255,0.68)",
                    letterSpacing: "0.05em",
                    textTransform: "uppercase",
                  }}
                >
                  {t("widget.todoTitle")}
                </span>
                <span className="tabular-nums" style={{ fontSize: 10, color: "rgba(255,255,255,0.52)" }}>
                  {t("widget.todoCompleted", { done: doneCount, total })}
                </span>
              </div>

              <div
                style={{
                  width: "100%",
                  height: 3,
                  borderRadius: 999,
                  background: "rgba(255,255,255,0.1)",
                  overflow: "hidden",
                  flexShrink: 0,
                }}
              >
                <div
                  style={{
                    width: `${pct}%`,
                    height: "100%",
                    borderRadius: 999,
                    background: pct === 100 && total > 0 ? "#34d399" : "var(--accent)",
                    transition: "width 240ms cubic-bezier(0.22, 1, 0.36, 1), background 200ms ease",
                  }}
                />
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  addTodo();
                }}
                style={{ display: "flex", gap: 5, flexShrink: 0 }}
              >
                <input
                  type="text"
                  value={todoDraft}
                  placeholder={t("widget.todoPlaceholder")}
                  onChange={(e) => setTodoDraft(e.target.value)}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    height: 24,
                    borderRadius: 8,
                    border: "1px solid rgba(255,255,255,0.14)",
                    background: "rgba(0,0,0,0.22)",
                    color: "#ffffff",
                    fontSize: Math.round(11.5 * scaleFactor),
                    padding: "0 8px",
                    outline: "none",
                    userSelect: "text",
                    fontFamily: "inherit",
                  }}
                />
                <button
                  type="submit"
                  className="shelf-icon-btn"
                  title={t("widget.todoAdd")}
                  aria-label={t("widget.todoAdd")}
                  disabled={!todoDraft.trim()}
                  style={{
                    width: 24,
                    height: 24,
                    borderRadius: 8,
                    background: todoDraft.trim() ? "var(--accent-soft)" : "rgba(255,255,255,0.06)",
                    border: "1px solid rgba(255,255,255,0.14)",
                    color: todoDraft.trim() ? "var(--accent)" : "rgba(255,255,255,0.45)",
                  }}
                >
                  <Plus size={13} />
                </button>
              </form>

              <div
                className="glass-scroll"
                style={{
                  flex: 1,
                  minHeight: 0,
                  overflowY: "auto",
                  display: "flex",
                  flexDirection: "column",
                  gap: 3,
                  paddingRight: 2,
                }}
              >
                {todoItems.length === 0 ? (
                  <div
                    style={{
                      flex: 1,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontSize: 11,
                      color: "rgba(255,255,255,0.42)",
                    }}
                  >
                    {t("widget.todoEmpty")}
                  </div>
                ) : (
                  todoItems.map((item, idx) => (
                    <div
                      key={item.id}
                      className={`widget-todo-row stagger-item${item.done ? " done" : ""}`}
                      style={{ ["--stagger-i" as string]: Math.min(idx, 10) }}
                    >
                      <button
                        type="button"
                        className={`widget-todo-check${item.done ? " checked todo-check-pop" : ""}`}
                        aria-label={item.done ? t("widget.todoMarkPending") : t("widget.todoMarkDone")}
                        onClick={() => toggleTodo(item.id)}
                      >
                        {item.done && <Check size={10} strokeWidth={3} />}
                      </button>
                      <span
                        onClick={() => toggleTodo(item.id)}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          fontSize: Math.round(11.5 * scaleFactor),
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          textDecoration: item.done ? "line-through" : "none",
                          color: item.done ? "rgba(255,255,255,0.44)" : "rgba(255,255,255,0.92)",
                          cursor: "pointer",
                        }}
                        title={item.text}
                      >
                        {item.text}
                      </span>
                      <button
                        type="button"
                        className="shelf-icon-btn"
                        title={t("widget.todoDelete")}
                        aria-label={t("widget.todoDelete")}
                        style={{ width: 18, height: 18, color: "rgba(255,255,255,0.45)" }}
                        onClick={() => removeTodo(item.id)}
                      >
                        <Trash2 size={10.5} />
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          );
        })()}

        {/* WEATHER WIDGET */}
        {kind === "weather" && (() => {
          const isDay = weather.isDay !== false;
          const today = weather.daily?.[0];
          return (
            <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "space-between", minHeight: 0 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                <span
                  style={{
                    fontSize: Math.round(11.5 * scaleFactor),
                    fontWeight: 650,
                    color: "rgba(255,255,255,0.82)",
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {weather.available ? weather.city || t("widget.weatherTitle") : t("widget.weatherTitle")}
                </span>
                <div style={{ display: "flex", alignItems: "center", gap: 3, flexShrink: 0 }}>
                  <button
                    type="button"
                    className="shelf-icon-btn"
                    title={t("widget.weatherLocate")}
                    aria-label={t("widget.weatherLocate")}
                    disabled={weatherLocating || weatherRefreshing}
                    onClick={() => void handleWeatherLocate()}
                    style={{ width: 22, height: 22, flexShrink: 0 }}
                  >
                    <LocateFixed size={11.5} className={weatherLocating ? "spin-anim" : undefined} />
                  </button>
                  <button
                    type="button"
                    className="shelf-icon-btn"
                    title={t("widget.weatherRefresh")}
                    aria-label={t("widget.weatherRefresh")}
                    disabled={weatherRefreshing || weatherLocating}
                    onClick={() => void handleWeatherRefresh()}
                    style={{ width: 22, height: 22, flexShrink: 0 }}
                  >
                    <RefreshCw size={12} className={weatherRefreshing ? "spin-anim" : undefined} />
                  </button>
                </div>
              </div>

              {weather.available ? (
                <>
                  <div
                    className={weatherRefreshing || weatherLocating ? "weather-data-pulse" : undefined}
                    style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}
                  >
                    <div
                      className="tabular-nums"
                      style={{
                        fontSize: Math.round(34 * scaleFactor),
                        fontWeight: 700,
                        letterSpacing: "-0.03em",
                        lineHeight: 1,
                      }}
                    >
                      {Math.round(weather.tempC)}°
                    </div>
                    <div
                      style={{
                        width: Math.round(44 * scaleFactor),
                        height: Math.round(44 * scaleFactor),
                        borderRadius: 14,
                        background: "rgba(255,255,255,0.07)",
                        border: "1px solid rgba(255,255,255,0.12)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                      }}
                    >
                      {renderWeatherIcon(weather.weatherCode, Math.round(24 * scaleFactor), isDay)}
                    </div>
                  </div>

                  <div
                    className={`tabular-nums${weatherRefreshing || weatherLocating ? " weather-data-pulse" : ""}`}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      fontSize: Math.round(10.5 * scaleFactor),
                      color: "rgba(255,255,255,0.68)",
                    }}
                  >
                    <span>
                      {today
                        ? t("widget.weatherMinMax", {
                            min: Math.round(today.tempMinC),
                            max: Math.round(today.tempMaxC),
                          })
                        : weatherError || t("widget.weatherUpdated")}
                    </span>
                    <span>{t("widget.weatherHumidity", { pct: Math.round(weather.humidityPct ?? 0) })}</span>
                  </div>
                </>
              ) : (
                <div
                  style={{
                    flex: 1,
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 4,
                    color: "rgba(255,255,255,0.52)",
                    fontSize: 11,
                  }}
                >
                  {renderWeatherIcon(2, 22, true)}
                  <span>{weatherError || t("widget.weatherSetupHint")}</span>
                </div>
              )}
            </div>
          );
        })()}

        {/* CALENDAR WIDGET */}
        {kind === "calendar" && (() => {
          const monthLabel = calMonth.toLocaleDateString(intlLocale, {
            month: "long",
            year: "numeric",
          });
          const weekdays = pickLang(lang, WEEKDAYS_ES, WEEKDAYS_EN);
          const todayDay = now.getDate();
          const isCurrentMonth =
            calMonth.getFullYear() === now.getFullYear() &&
            calMonth.getMonth() === now.getMonth();
          return (
            <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "space-between", gap: 4, minHeight: 0 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
                <button
                  type="button"
                  onClick={() => {
                    const target = new Date(now.getFullYear(), now.getMonth(), 1);
                    setCalDir(target.getTime() >= calMonth.getTime() ? 1 : -1);
                    setCalMonth(target);
                  }}
                  title={t("widget.calToday")}
                  style={{
                    border: "none",
                    background: "transparent",
                    color: "#ffffff",
                    fontFamily: "inherit",
                    fontSize: Math.round(11.5 * scaleFactor),
                    fontWeight: 700,
                    textTransform: "capitalize",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    cursor: "pointer",
                    padding: 0,
                  }}
                >
                  <CalendarDays size={12} color="var(--accent)" />
                  <span>{monthLabel}</span>
                </button>
                <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
                  <button
                    type="button"
                    className="shelf-icon-btn"
                    title={t("widget.calPrevMonth")}
                    aria-label={t("widget.calPrevMonth")}
                    style={{ width: 20, height: 20 }}
                    onClick={() => {
                      setCalDir(-1);
                      setCalMonth((prev) => new Date(prev.getFullYear(), prev.getMonth() - 1, 1));
                    }}
                  >
                    <ChevronLeft size={12} />
                  </button>
                  <button
                    type="button"
                    className="shelf-icon-btn"
                    title={t("widget.calNextMonth")}
                    aria-label={t("widget.calNextMonth")}
                    style={{ width: 20, height: 20 }}
                    onClick={() => {
                      setCalDir(1);
                      setCalMonth((prev) => new Date(prev.getFullYear(), prev.getMonth() + 1, 1));
                    }}
                  >
                    <ChevronRight size={12} />
                  </button>
                </div>
              </div>

              <div className="widget-cal-grid" style={{ opacity: 0.56, fontWeight: 700 }}>
                {weekdays.map((wd, wdIdx) => (
                  <span key={wdIdx} className="widget-cal-day" style={{ fontSize: Math.round(9.5 * scaleFactor) }}>
                    {wd}
                  </span>
                ))}
              </div>

              <div
                key={`${calMonth.getFullYear()}-${calMonth.getMonth()}`}
                className="widget-cal-grid tabular-nums cal-month-slide"
                style={{
                  flex: 1,
                  alignContent: "space-around",
                  ["--cal-dir" as string]: calDir,
                }}
              >
                {calendarCells.map((cell, idx) => {
                  const isToday = isCurrentMonth && cell.inMonth && cell.day === todayDay;
                  return (
                    <span
                      key={idx}
                      className={`widget-cal-day${isToday ? " today" : ""}`}
                      style={{
                        fontSize: Math.round(10.5 * scaleFactor),
                        opacity: cell.inMonth ? 1 : 0,
                      }}
                    >
                      {cell.inMonth ? cell.day : ""}
                    </span>
                  );
                })}
              </div>
            </div>
          );
        })()}

        {/* NETWORK WIDGET */}
        {kind === "network" && (() => {
          const rx = Number.isFinite(metrics.netRxKbps) ? Math.max(0, metrics.netRxKbps!) : 0;
          const tx = Number.isFinite(metrics.netTxKbps) ? Math.max(0, metrics.netTxKbps!) : 0;
          return (
            <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "space-between", gap: 6, minHeight: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10.5, fontWeight: 650, color: "rgba(255,255,255,0.72)", letterSpacing: "0.04em" }}>
                <Wifi size={12.5} color="#38bdf8" /> {t("widget.netTitle")}
              </div>

              <div className="tabular-nums" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                  <span style={{ fontSize: 9.5, color: "rgba(255,255,255,0.55)", display: "inline-flex", alignItems: "center", gap: 3 }}>
                    <ArrowDown size={10} color="#38bdf8" /> {t("widget.netDownload")}
                  </span>
                  <span style={{ fontSize: Math.round(15.5 * scaleFactor), fontWeight: 700, color: "#7dd3fc" }}>
                    {formatNetSpeed(rx)}
                  </span>
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                  <span style={{ fontSize: 9.5, color: "rgba(255,255,255,0.55)", display: "inline-flex", alignItems: "center", gap: 3 }}>
                    <ArrowUp size={10} color="#34d399" /> {t("widget.netUpload")}
                  </span>
                  <span style={{ fontSize: Math.round(15.5 * scaleFactor), fontWeight: 700, color: "#6ee7b7" }}>
                    {formatNetSpeed(tx)}
                  </span>
                </div>
              </div>

              <div style={{ flex: 1, minHeight: 36, display: "flex", alignItems: "flex-end" }}>
                <NetworkSparkline history={netHistory} />
              </div>
            </div>
          );
        })()}
      </div>
    </div>
  );
}
