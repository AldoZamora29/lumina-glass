import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Languages } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatedSunIcon, AnimatedVolumeIcon } from "../../components/AnimatedSliderIcons";
import { BackdropSurface } from "../../engine/BackdropSurface";
import {
  applyOpticsFromSettings,
  loadSavedOptics,
  type GlassCapsule,
  type GlassOptics,
} from "../../engine/LiquidGlassCanvas";
import { createTranslator, useResolvedLanguage } from "../../shared/i18n";
import { APPS_I18N } from "../../shared/i18n/apps";
import { DEFAULT_APP_SETTINGS, applyAccentColor, type AppSettings } from "../../shared/settings";
import { VerticalGlassSlider } from "./VerticalGlassSlider";
import {
  SIDE_HUD_HIDDEN_X,
  SIDE_HUD_H,
  SIDE_HUD_RADIUS,
  SIDE_HUD_RESTING_X,
  SIDE_HUD_W,
  SIDE_HUD_WIN_H,
  SIDE_HUD_Y,
  computeSideHudDropletFrame,
  createSideHudDropletState,
  kickSideHudDroplet,
  stepSideHudDroplet,
} from "./sideHudDroplet";

interface AudioState {
  volume: number;
  muted: boolean;
}

interface BrightnessState {
  level: number;
  supported: boolean;
  source: string;
  wmiCount?: number;
  ddcCount?: number;
}

interface InputLangProfile {
  code: string;
  languageName: string;
  layoutName: string;
  langId: number;
}

interface InputLangOsdPayload {
  profiles: InputLangProfile[];
  activeIndex: number;
  winReleased: boolean;
}

// Window dimensions: 228 x 310
const WIN_H = SIDE_HUD_WIN_H;
const HUD_W = SIDE_HUD_W;
const HUD_H = SIDE_HUD_H;
const HUD_RADIUS = SIDE_HUD_RADIUS;
const SLIDERS_RESTING_X = SIDE_HUD_RESTING_X;
const HUD_Y = SIDE_HUD_Y;

const OSD_W = 200;
const OSD_RADIUS = 22;
const OSD_RESTING_X = 14;     // 14 + 200 = 214 (14px right margin inside 228px window)
const HIDDEN_X = SIDE_HUD_HIDDEN_X;

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function computeOsdHeight(profileCount: number): number {
  return Math.min(276, 42 + Math.max(1, profileCount) * 48 + 12);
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

export function SideHudApp() {
  const [visible, setVisible] = useState(false);
  const [osdVisible, setOsdVisible] = useState(false);
  const [surfaceActive, setSurfaceActive] = useState(false);
  const [langOsd, setLangOsd] = useState<InputLangOsdPayload | null>(null);
  const [langBadge, setLangBadge] = useState<InputLangProfile | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const [volumePct, setVolumePct] = useState(50);
  const [muted, setMuted] = useState(false);
  const [brightness, setBrightness] = useState(70);
  const [brightnessSupported, setBrightnessSupported] = useState(true);
  const [displayCount, setDisplayCount] = useState(1);
  const lang = useResolvedLanguage(settings.language);
  const t = createTranslator(APPS_I18N, lang);

  const visibleRef = useRef(false);
  visibleRef.current = visible;
  const osdVisibleRef = useRef(false);
  osdVisibleRef.current = osdVisible;
  const osdActiveSentRef = useRef(false);
  const lastModeRef = useRef<"sliders" | "osd">("sliders");
  const osdHRef = useRef(computeOsdHeight(2));
  const osdHideTimerRef = useRef<number | null>(null);
  const langBadgeTimerRef = useRef<number | null>(null);

  const latestVolumeRef = useRef(50);
  const latestBrightnessRef = useRef(70);
  const audioEventSeqRef = useRef(0);
  const brightEventSeqRef = useRef(0);

  const draggingAudioRef = useRef(false);
  const draggingBrightnessRef = useRef(false);
  const animXRef = useRef(HIDDEN_X);
  const velXRef = useRef(0);
  const dropletStateRef = useRef(createSideHudDropletState());
  const surfaceActiveRef = useRef(false);
  const perfModeRef = useRef(settings.performanceMode);
  perfModeRef.current = settings.performanceMode;
  const panelElRef = useRef<HTMLDivElement | null>(null);
  const osdPanelElRef = useRef<HTMLDivElement | null>(null);

  const capsulesRef = useRef<GlassCapsule[]>([]);
  const baseOpticsRef = useRef<GlassOptics>(loadSavedOptics());
  const opticsRef = useRef<GlassOptics>({ ...baseOpticsRef.current });
  const animSpeedRef = useRef(1.0);
  const animatingRef = useRef(false);
  const requestRenderRef = useRef<(() => void) | null>(null);

  const lastAudioSendRef = useRef(0);
  const lastBrightSendRef = useRef(0);
  const audioFlushTimerRef = useRef<number | null>(null);
  const brightFlushTimerRef = useRef<number | null>(null);
  const startSpringRef = useRef<(() => void) | null>(null);

  const refreshSystemStates = useCallback(async () => {
    const audioSeqBefore = audioEventSeqRef.current;
    const brightSeqBefore = brightEventSeqRef.current;
    try {
      const [aud, br] = await Promise.all([
        invoke<AudioState>("get_audio_state"),
        invoke<BrightnessState>("get_brightness_state"),
      ]);
      if (!draggingAudioRef.current && audioEventSeqRef.current === audioSeqBefore) {
        const pct = Math.round(aud.volume * 100);
        latestVolumeRef.current = pct;
        setVolumePct(pct);
        setMuted(aud.muted);
      }
      if (!draggingBrightnessRef.current && brightEventSeqRef.current === brightSeqBefore) {
        latestBrightnessRef.current = br.level;
        setBrightness(br.level);
        setBrightnessSupported(br.supported);
        const total = (br.wmiCount ?? 0) + (br.ddcCount ?? 0);
        if (total > 0) setDisplayCount(total);
      }
    } catch {
      // Ignore transient errors
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let settingsEventReceived = false;

    const unlistenSettings = listen<AppSettings>("settings:changed", (ev) => {
      if (cancelled) return;
      settingsEventReceived = true;
      setSettings(ev.payload);
      applyAccentColor(ev.payload.accentColor);
      animSpeedRef.current = Math.max(0.6, Math.min(1.6, ev.payload.animationSpeed || 1));
      if (ev.payload.glassOptics) {
        const applied = applyOpticsFromSettings(ev.payload.glassOptics);
        baseOpticsRef.current = applied;
        opticsRef.current = { ...applied };
        requestRenderRef.current?.();
      }
    });

    const hydrateSettings = async () => {
      await Promise.allSettled([unlistenSettings]);
      if (cancelled) return;
      invokeWithRetry<AppSettings>("get_app_settings", () => cancelled)
        .then((s) => {
          if (cancelled || settingsEventReceived) return;
          setSettings(s);
          applyAccentColor(s.accentColor);
          animSpeedRef.current = Math.max(0.6, Math.min(1.6, s.animationSpeed || 1));
          const applied = applyOpticsFromSettings(s.glassOptics);
          baseOpticsRef.current = applied;
          opticsRef.current = { ...applied };
          requestRenderRef.current?.();
        })
        .catch(() => {});
    };
    void hydrateSettings();

    void refreshSystemStates();

    const unlistenFullscreen = listen<boolean>("overlay:fullscreen", (ev) => {
      setIsFullscreen(Boolean(ev.payload));
    });

    const unlistenVis = listen<boolean>("side-hud:visibility", (ev) => {
      const next = Boolean(ev.payload);
      if (next) {
        if (osdHideTimerRef.current !== null) {
          window.clearTimeout(osdHideTimerRef.current);
          osdHideTimerRef.current = null;
        }
        if (osdVisibleRef.current) {
          osdVisibleRef.current = false;
          setOsdVisible(false);
        }
        setLangOsd(null);
        lastModeRef.current = "sliders";
        surfaceActiveRef.current = true;
        setSurfaceActive(true);
      }
      visibleRef.current = next;
      kickSideHudDroplet(dropletStateRef.current, next);
      setVisible(next);
      startSpringRef.current?.();
      if (next) {
        void refreshSystemStates();
      }
    });

    const unlistenLangOsd = listen<InputLangOsdPayload>("input-lang:osd", (ev) => {
      const payload = ev.payload;
      if (!payload || !Array.isArray(payload.profiles) || payload.profiles.length === 0) {
        return;
      }
      const safeIdx = Math.max(0, Math.min(payload.profiles.length - 1, payload.activeIndex));
      const activeProfile = payload.profiles[safeIdx];

      if (visibleRef.current) {
        // Sliders are open: keep them untouched and flash a brief pill in the footer
        setLangBadge(activeProfile);
        if (langBadgeTimerRef.current !== null) {
          window.clearTimeout(langBadgeTimerRef.current);
        }
        langBadgeTimerRef.current = window.setTimeout(() => {
          langBadgeTimerRef.current = null;
          setLangBadge(null);
        }, 1500);
        return;
      }

      // Sliders are closed: show Liquid Glass Language OSD
      osdHRef.current = computeOsdHeight(payload.profiles.length);
      setLangOsd({ ...payload, activeIndex: safeIdx });
      lastModeRef.current = "osd";
      osdActiveSentRef.current = true;
      osdVisibleRef.current = true;
      surfaceActiveRef.current = true;
      setSurfaceActive(true);
      setOsdVisible(true);

      if (osdHideTimerRef.current !== null) {
        window.clearTimeout(osdHideTimerRef.current);
      }
      const delay = payload.winReleased ? 650 : 1400;
      osdHideTimerRef.current = window.setTimeout(() => {
        osdHideTimerRef.current = null;
        osdVisibleRef.current = false;
        setOsdVisible(false);
      }, delay);
    });

    const unlistenAudio = listen<AudioState>("audio:changed", (ev) => {
      audioEventSeqRef.current += 1;
      if (!draggingAudioRef.current) {
        const pct = Math.round(ev.payload.volume * 100);
        latestVolumeRef.current = pct;
        setVolumePct(pct);
        setMuted(ev.payload.muted);
      }
    });

    const unlistenBright = listen<BrightnessState>("brightness:changed", (ev) => {
      brightEventSeqRef.current += 1;
      if (!draggingBrightnessRef.current) {
        latestBrightnessRef.current = ev.payload.level;
        setBrightness(ev.payload.level);
        setBrightnessSupported(ev.payload.supported);
        const total = (ev.payload.wmiCount ?? 0) + (ev.payload.ddcCount ?? 0);
        if (total > 0) setDisplayCount(total);
      }
    });

    const unlistenOptics = listen<GlassOptics>("glass:optics", (ev) => {
      baseOpticsRef.current = ev.payload;
      opticsRef.current = { ...ev.payload };
      requestRenderRef.current?.();
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && visibleRef.current) {
        void invoke("hide_side_hud").catch(() => {});
      }
    };
    window.addEventListener("keydown", onKeyDown);

    // Ensure all event listeners are attached before telling Rust the lazy side-hud is ready,
    // so pending `side-hud:visibility` / `input-lang:osd` events are never missed.
    let readyRafId = 0;
    void Promise.allSettled([
      unlistenVis,
      unlistenLangOsd,
      unlistenAudio,
      unlistenBright,
      unlistenOptics,
      unlistenSettings,
      unlistenFullscreen,
    ]).then(() => {
      if (cancelled) return;
      readyRafId = requestAnimationFrame(() => {
        if (cancelled) return;
        readyRafId = requestAnimationFrame(() => {
          readyRafId = 0;
          if (cancelled) return;
          void invoke("mark_overlay_ready", { windowId: "side-hud" }).catch(() => {});
        });
      });
    });

    return () => {
      cancelled = true;
      if (readyRafId !== 0) cancelAnimationFrame(readyRafId);
      void unlistenVis.then((f) => f()).catch(() => {});
      void unlistenLangOsd.then((f) => f()).catch(() => {});
      void unlistenAudio.then((f) => f()).catch(() => {});
      void unlistenBright.then((f) => f()).catch(() => {});
      void unlistenOptics.then((f) => f()).catch(() => {});
      void unlistenSettings.then((f) => f()).catch(() => {});
      void unlistenFullscreen.then((f) => f()).catch(() => {});
      window.removeEventListener("keydown", onKeyDown);
      if (audioFlushTimerRef.current) {
        window.clearTimeout(audioFlushTimerRef.current);
        audioFlushTimerRef.current = null;
      }
      if (brightFlushTimerRef.current) {
        window.clearTimeout(brightFlushTimerRef.current);
        brightFlushTimerRef.current = null;
      }
      if (osdHideTimerRef.current !== null) {
        window.clearTimeout(osdHideTimerRef.current);
        osdHideTimerRef.current = null;
      }
      if (langBadgeTimerRef.current !== null) {
        window.clearTimeout(langBadgeTimerRef.current);
        langBadgeTimerRef.current = null;
      }
    };
  }, [refreshSystemStates]);

  // Synchronize spring slide animation of both DOM panel and WebGL2 SDF capsule in the exact same rAF.
  // Stops rAF once settled and restarts automatically when `visible` changes.
  useEffect(() => {
    let rafId = 0;
    let lastTime = performance.now();
    let disposed = false;

    const tick = (now: number) => {
      rafId = 0;
      if (disposed) return;

      const dt = Math.min(0.032, (now - lastTime) / 1000);
      lastTime = now;

      const isSlidersOpen = visibleRef.current;
      const isOsdOpen = !isSlidersOpen && osdVisibleRef.current;
      const mode = isSlidersOpen ? "sliders" : isOsdOpen ? "osd" : lastModeRef.current;
      const isOsdMode = mode === "osd";
      const speed = animSpeedRef.current;
      const osdH = osdHRef.current;
      const osdY = Math.round((WIN_H - osdH) / 2);

      let settled = false;
      let fullyHidden = false;

      if (isOsdMode) {
        // Keep Language OSD slide animation untouched
        const targetX = isOsdOpen ? OSD_RESTING_X : HIDDEN_X;
        const stiffness = 360 * speed;
        const damping = 30 * Math.sqrt(speed);
        const force = (targetX - animXRef.current) * stiffness;
        velXRef.current = (velXRef.current + force * dt) * Math.exp(-damping * dt);
        animXRef.current += velXRef.current * dt;

        if (Math.abs(targetX - animXRef.current) < 0.25 && Math.abs(velXRef.current) < 0.25) {
          animXRef.current = targetX;
          velXRef.current = 0;
          settled = true;
        }

        const x = animXRef.current;
        fullyHidden = x >= HIDDEN_X - 1;
        opticsRef.current.smoothK = baseOpticsRef.current.smoothK;
        capsulesRef.current = fullyHidden
          ? []
          : [{ x, y: osdY, w: OSD_W, h: osdH, radius: OSD_RADIUS }];

        if (panelElRef.current) {
          panelElRef.current.style.opacity = "0";
          panelElRef.current.style.transformOrigin = "100% 50%";
          panelElRef.current.style.transform = `translate3d(${HIDDEN_X}px, ${HUD_Y}px, 0)`;
          panelElRef.current.style.pointerEvents = "none";
        }
        if (osdPanelElRef.current) {
          const progress =
            1 - Math.max(0, Math.min(1, (x - OSD_RESTING_X) / (HIDDEN_X - OSD_RESTING_X)));
          osdPanelElRef.current.style.height = `${osdH}px`;
          osdPanelElRef.current.style.transform = `translate3d(${x.toFixed(2)}px, ${osdY}px, 0)`;
          osdPanelElRef.current.style.opacity = `${progress.toFixed(3)}`;
        }
      } else {
        // Liquid droplet retraction/emergence toward the right screen edge
        const droplet = dropletStateRef.current;
        const step = stepSideHudDroplet(
          droplet,
          isSlidersOpen,
          dt,
          speed,
          prefersReducedMotion()
        );
        const includeMeniscus = perfModeRef.current !== "solid";
        const frame = computeSideHudDropletFrame(
          droplet,
          baseOpticsRef.current.smoothK,
          includeMeniscus
        );
        settled = step.settled;
        fullyHidden = step.hidden;
        capsulesRef.current = frame.capsules;
        opticsRef.current.smoothK = frame.smoothK;
        animXRef.current = fullyHidden
          ? HIDDEN_X
          : Math.round(SLIDERS_RESTING_X + (HIDDEN_X - SLIDERS_RESTING_X) * (1 - Math.min(1, droplet.pPos)));
        velXRef.current = 0;

        if (panelElRef.current) {
          panelElRef.current.style.transformOrigin = frame.panelTransformOrigin;
          panelElRef.current.style.transform = frame.panelTransform;
          panelElRef.current.style.opacity = frame.panelOpacity.toFixed(3);
          panelElRef.current.style.pointerEvents =
            isSlidersOpen && frame.panelOpacity > 0.35 ? "auto" : "none";
        }
        if (osdPanelElRef.current) {
          osdPanelElRef.current.style.opacity = "0";
          osdPanelElRef.current.style.transform = `translate3d(${HIDDEN_X}px, ${osdY}px, 0)`;
        }
      }

      if (settled) {
        animatingRef.current = false;
        requestRenderRef.current?.();
        if (fullyHidden && !visibleRef.current && !osdVisibleRef.current) {
          if (surfaceActiveRef.current) {
            surfaceActiveRef.current = false;
            setSurfaceActive(false);
          }
          if (osdActiveSentRef.current) {
            osdActiveSentRef.current = false;
            void invoke("set_side_hud_osd_active", { active: false }).catch(() => {});
          }
        }
      } else {
        animatingRef.current = true;
        rafId = requestAnimationFrame(tick);
      }
    };

    const startSpring = () => {
      if (disposed) return;
      animatingRef.current = true;
      requestRenderRef.current?.();
      if (rafId !== 0) return;
      lastTime = performance.now();
      rafId = requestAnimationFrame(tick);
    };
    startSpringRef.current = startSpring;

    startSpring();

    return () => {
      disposed = true;
      startSpringRef.current = null;
      if (rafId !== 0) cancelAnimationFrame(rafId);
    };
  }, []);

  useEffect(() => {
    startSpringRef.current?.();
  }, [visible, osdVisible, langOsd]);

  const handleBrightnessChange = (val: number) => {
    latestBrightnessRef.current = val;
    setBrightness(val);
    const now = performance.now();
    if (now - lastBrightSendRef.current >= 16) {
      lastBrightSendRef.current = now;
      if (brightFlushTimerRef.current) {
        window.clearTimeout(brightFlushTimerRef.current);
        brightFlushTimerRef.current = null;
      }
      void invoke("set_brightness", { level: val }).catch(() => {});
    } else {
      if (brightFlushTimerRef.current) {
        window.clearTimeout(brightFlushTimerRef.current);
      }
      brightFlushTimerRef.current = window.setTimeout(() => {
        brightFlushTimerRef.current = null;
        lastBrightSendRef.current = performance.now();
        void invoke("set_brightness", { level: latestBrightnessRef.current }).catch(() => {});
      }, 60);
    }
  };

  const handleVolumeChange = (val: number) => {
    latestVolumeRef.current = val;
    setVolumePct(val);
    if (val > 0 && muted) setMuted(false);
    const now = performance.now();
    if (now - lastAudioSendRef.current >= 20) {
      lastAudioSendRef.current = now;
      if (audioFlushTimerRef.current) {
        window.clearTimeout(audioFlushTimerRef.current);
        audioFlushTimerRef.current = null;
      }
      void invoke("set_audio_volume", { volume: val / 100 }).catch(() => {});
    } else {
      if (audioFlushTimerRef.current) {
        window.clearTimeout(audioFlushTimerRef.current);
      }
      audioFlushTimerRef.current = window.setTimeout(() => {
        audioFlushTimerRef.current = null;
        lastAudioSendRef.current = performance.now();
        void invoke("set_audio_volume", { volume: latestVolumeRef.current / 100 }).catch(() => {});
      }, 60);
    }
  };

  const handleDragChange = (kind: "audio" | "brightness", dragging: boolean) => {
    if (kind === "audio") {
      draggingAudioRef.current = dragging;
      if (!dragging) {
        if (audioFlushTimerRef.current) {
          window.clearTimeout(audioFlushTimerRef.current);
          audioFlushTimerRef.current = null;
        }
        void invoke("set_audio_volume", { volume: latestVolumeRef.current / 100 }).catch(() => {});
      }
    } else {
      draggingBrightnessRef.current = dragging;
      if (!dragging) {
        if (brightFlushTimerRef.current) {
          window.clearTimeout(brightFlushTimerRef.current);
          brightFlushTimerRef.current = null;
        }
        void invoke("set_brightness", { level: latestBrightnessRef.current }).catch(() => {});
      }
    }
    const anyDragging = draggingAudioRef.current || draggingBrightnessRef.current;
    void invoke("set_side_hud_dragging", { dragging: anyDragging }).catch(() => {});
  };

  const toggleMute = async () => {
    const next = !muted;
    setMuted(next);
    try {
      const updated = await invoke<AudioState>("set_audio_mute", { muted: next });
      setMuted(updated.muted);
      setVolumePct(Math.round(updated.volume * 100));
    } catch {
      // Ignore
    }
  };

  const osdProfiles = langOsd?.profiles ?? [];
  const osdActiveIdx = langOsd?.activeIndex ?? 0;
  const osdHeight = computeOsdHeight(osdProfiles.length);

  return (
    <div style={{ position: "relative", width: "100vw", height: "100vh", overflow: "hidden" }}>
      <BackdropSurface
        windowId="side-hud"
        active={surfaceActive && !isFullscreen}
        capsulesRef={capsulesRef}
        opticsRef={opticsRef}
        performanceMode={settings.performanceMode}
        powerSaver={settings.powerSaverMode}
        animatingRef={animatingRef}
        requestRenderRef={requestRenderRef}
      />

      {/* Sliders Panel */}
      <div
        ref={panelElRef}
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          width: HUD_W,
          height: HUD_H,
          borderRadius: HUD_RADIUS,
          padding: "16px 12px",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 10,
          zIndex: 2,
          willChange: "transform, opacity",
        }}
      >
        <div
          style={{
            display: "flex",
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 12,
          }}
        >
          <VerticalGlassSlider
            label={
              displayCount > 1
                ? t("sideHud.brightnessSynced", { count: displayCount })
                : t("sideHud.brightness")
            }
            value={brightness}
            disabled={!brightnessSupported}
            icon={({ value, isDragging }) => (
              <AnimatedSunIcon value={value} active={isDragging} size={16} />
            )}
            onChange={handleBrightnessChange}
            onDragStateChange={(d) => handleDragChange("brightness", d)}
          />

          <VerticalGlassSlider
            label={t("sideHud.volume")}
            value={volumePct}
            muted={muted}
            icon={({ value, isDragging, muted: isMuted }) => (
              <AnimatedVolumeIcon value={value} muted={isMuted} active={isDragging} size={16} />
            )}
            onChange={handleVolumeChange}
            onDragStateChange={(d) => handleDragChange("audio", d)}
            onIconClick={toggleMute}
          />
        </div>

        {langBadge ? (
          <div
            key={langBadge.langId}
            className="timer-pill-pop"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              padding: "2px 8px",
              borderRadius: 999,
              background: "var(--accent-soft)",
              border: "1px solid var(--accent-border)",
              fontSize: 10,
              fontWeight: 700,
              letterSpacing: "0.04em",
              color: "#ffffff",
              maxWidth: "100%",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            <Languages size={10} />
            <span>{langBadge.code}</span>
          </div>
        ) : (
          <div
            style={{
              fontSize: 10,
              letterSpacing: "0.06em",
              textTransform: "uppercase",
              color: "rgba(255,255,255,0.48)",
              fontWeight: 600,
            }}
          >
            {t("sideHud.footer")}
          </div>
        )}
      </div>

      {/* Liquid Glass Language Switcher OSD */}
      <div
        ref={osdPanelElRef}
        aria-hidden={!osdVisible}
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          width: OSD_W,
          height: osdHeight,
          borderRadius: OSD_RADIUS,
          padding: "10px 10px 10px",
          display: "flex",
          flexDirection: "column",
          gap: 6,
          zIndex: 2,
          pointerEvents: "none",
          opacity: 0,
          overflow: "hidden",
          willChange: "transform, opacity",
        }}
      >
        <div
          style={{
            height: 22,
            flexShrink: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "0 4px",
          }}
        >
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <Languages size={13} color="var(--accent)" />
            <span
              style={{
                fontSize: 11.5,
                fontWeight: 700,
                letterSpacing: "0.01em",
                color: "rgba(255,255,255,0.92)",
              }}
            >
              {t("sideHud.keyboard")}
            </span>
          </div>
          <span
            className="tabular-nums"
            style={{
              fontSize: 10,
              fontWeight: 600,
              color: "var(--text-secondary)",
              background: "rgba(255,255,255,0.08)",
              borderRadius: 999,
              padding: "1px 6px",
            }}
          >
            {osdActiveIdx + 1}/{osdProfiles.length}
          </span>
        </div>

        <div
          className="glass-scroll"
          style={{
            position: "relative",
            flex: 1,
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
            gap: 4,
          }}
        >
          {osdProfiles.length > 0 && (
            <span
              aria-hidden="true"
              className="lang-osd-accent-bar"
              style={{
                transform: `translate3d(0, ${osdActiveIdx * 48}px, 0)`,
              }}
            />
          )}
          {osdProfiles.map((prof, idx) => {
            const isActive = idx === osdActiveIdx;
            return (
              <div
                key={`${prof.langId}-${idx}`}
                className={`lang-osd-row ${isActive ? "active" : ""}`}
              >
                <span className="lang-osd-code">{prof.code}</span>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div
                    style={{
                      fontSize: 11.5,
                      fontWeight: 650,
                      color: isActive ? "#ffffff" : "rgba(255,255,255,0.88)",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      transition: "color 160ms var(--ease-snappy)",
                    }}
                  >
                    {prof.languageName}
                  </div>
                  <div
                    style={{
                      fontSize: 9.5,
                      color: isActive ? "rgba(255,255,255,0.72)" : "var(--text-secondary)",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      transition: "color 160ms var(--ease-snappy)",
                    }}
                  >
                    {prof.layoutName}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
