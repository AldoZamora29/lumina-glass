import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Bell,
  Cpu,
  GripHorizontal,
  Lock,
  Music2,
  Pause,
  Play,
  RotateCcw,
  SkipBack,
  SkipForward,
  Sparkles,
  Unlock,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  LiquidGlassCanvas,
  applyOpticsFromSettings,
  loadSavedOptics,
  type GlassCapsule,
  type GlassOptics,
} from "../../engine/LiquidGlassCanvas";
import { applyAccentColor, type AppSettings } from "../../shared/settings";
import {
  DEFAULT_TIMER_STATE,
  POMODORO_PRESETS,
  type PomodoroMode,
  type TimerStateDto,
} from "../notch/ClockPomodoroTab";
import { EMPTY_METRICS, type SystemMetrics } from "../notch/MetricsTab";
import { EMPTY_MEDIA_STATE, type MediaState } from "../notch/MusicTab";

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
  const [now, setNow] = useState(() => new Date());
  const [media, setMedia] = useState<MediaState>(EMPTY_MEDIA_STATE);
  const [metrics, setMetrics] = useState<SystemMetrics>(EMPTY_METRICS);
  const [pomo, setPomo] = useState<TimerStateDto>(DEFAULT_TIMER_STATE);
  const [noteDraft, setNoteDraft] = useState("");
  const [brokenThumbUrl, setBrokenThumbUrl] = useState<string | null>(null);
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
    if (kind !== "clock") return;
    setNow(new Date());
    const id = window.setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, [kind]);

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
    } else if (kind === "metrics") {
      invoke<SystemMetrics>("get_system_metrics")
        .then((m) => {
          if (!cancelled) setMetrics(m);
        })
        .catch(() => {});
      cleanups.push(
        listen<SystemMetrics>("metrics:changed", (ev) => {
          setMetrics(ev.payload);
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
      <LiquidGlassCanvas
        windowId={widgetId}
        active={isGlass && !isFullscreen}
        capsulesRef={capsulesRef}
        opticsRef={opticsRef}
        powerSaver={powerSaverMode}
        animatingRef={animatingRef}
        requestRenderRef={requestRenderRef}
      />

      {/* Widget Content Container aligned to SDF capsule */}
      <div
        onPointerDown={(e) => {
          if (config.locked || kind === "notes") return;
          if ((e.target as HTMLElement).closest("button, textarea, input")) return;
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
              title="Arrastrar widget"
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
            title="Cambiar tamaño (S / M / L)"
            onClick={cycleScale}
            style={{ fontSize: 9.5, fontWeight: 700, width: "auto", padding: "0 4px" }}
          >
            {config.scale.toUpperCase()}
          </button>
          <button
            type="button"
            className="shelf-icon-btn"
            title={isGlass ? "Estilo Limpio (sin fondo)" : "Estilo Liquid Glass"}
            onClick={() => patchWidget({ style: isGlass ? "minimal" : "glass" })}
            style={{ color: isGlass ? "var(--accent)" : "#fde68a" }}
          >
            <Sparkles size={11} />
          </button>
          <button
            type="button"
            className="shelf-icon-btn"
            title={config.locked ? "Desbloquear posición" : "Bloquear posición"}
            onClick={() => patchWidget({ locked: !config.locked })}
            style={{ color: config.locked ? "#fbbf24" : undefined }}
          >
            {config.locked ? <Lock size={11} /> : <Unlock size={11} />}
          </button>
          <button
            type="button"
            className="shelf-icon-btn"
            title="Quitar widget"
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
              {now.toLocaleTimeString(clock24h ? "es-MX" : "en-US", {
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
              {now.toLocaleDateString("es-MX", {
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
            <div
              style={{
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
            </div>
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
                {media.hasSession ? media.title || media.sourceApp : "Sin música activa"}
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
                {media.hasSession ? media.artist || media.sourceApp : "Reproduce algo para controlar"}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 2 }}>
                <button
                  type="button"
                  className="media-btn"
                  style={{ width: 24, height: 24 }}
                  title="Anterior"
                  aria-label="Anterior"
                  onClick={() => void invoke("media_prev").catch(() => {})}
                >
                  <SkipBack size={13} fill="currentColor" />
                </button>
                <button
                  type="button"
                  className="media-play-btn"
                  style={{ width: 28, height: 28 }}
                  title={media.isPlaying ? "Pausar" : "Reproducir"}
                  aria-label={media.isPlaying ? "Pausar" : "Reproducir"}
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
                  title="Siguiente"
                  aria-label="Siguiente"
                  onClick={() => void invoke("media_next").catch(() => {})}
                >
                  <SkipForward size={13} fill="currentColor" />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* METRICS WIDGET */}
        {kind === "metrics" && (
          <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, fontWeight: 650, color: "rgba(255,255,255,0.72)" }}>
              <Cpu size={13} color="var(--accent)" /> SISTEMA EN VIVO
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
                <span style={{ color: "rgba(255,255,255,0.48)" }}>Sin datos GPU</span>
              )}
            </div>
          </div>
        )}

        {/* POMODORO WIDGET */}
        {kind === "pomodoro" && (() => {
          const isUrgent = pomo.running && pomo.remainingSec > 0 && pomo.remainingSec <= 10;
          const badgeLabel =
            pomo.label ||
            (pomo.mode !== "custom" ? POMODORO_PRESETS[pomo.mode as PomodoroMode]?.label : undefined) ||
            "Enfoque";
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
                  <span>¡Listo!</span>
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
                    Aceptar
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
                      {pomo.running ? "Pausar" : "Iniciar"}
                    </button>
                    <button
                      type="button"
                      className="cal-nav-btn"
                      onClick={() => {
                        void invoke<TimerStateDto>("timer_reset")
                          .then((t) => t && setPomo(t))
                          .catch(() => {});
                      }}
                      title="Reiniciar"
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
              Notas rápidas
            </div>
            <textarea
              value={noteDraft}
              placeholder="Escribe tus notas aquí..."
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
      </div>
    </div>
  );
}
