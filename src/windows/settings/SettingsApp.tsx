import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  AppWindow,
  Cpu,
  Globe,
  Home,
  LayoutGrid,
  Minus,
  Monitor,
  PanelRight,
  Power,
  Search,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { BackdropSurface } from "../../engine/BackdropSurface";
import {
  OPTICS_PRESETS,
  loadSavedOptics,
  saveOptics,
  type GlassCapsule,
  type GlassOptics,
} from "../../engine/LiquidGlassCanvas";
import { createTranslator, useResolvedLanguage, type AppLanguage } from "../../shared/i18n";
import { SETTINGS_I18N } from "../../shared/i18n/settings";
import {
  DEFAULT_APP_SETTINGS,
  applyAccentColor,
  resolvePerformanceMode,
  type AppSettings,
  type DockStackConfig,
  type PerformanceMode,
} from "../../shared/settings";
import type { DesktopWidgetConfig } from "../desktop-widget/DesktopWidgetApp";
import type { AudioStateDto, DockItemDto } from "../dock/DockApp";
import { DockSection } from "./sections/DockSection";
import { NotchSection } from "./sections/NotchSection";
import { OpticsSection } from "./sections/OpticsSection";
import { OverviewSection } from "./sections/OverviewSection";
import { SideHudSection } from "./sections/SideHudSection";
import { SystemSection } from "./sections/SystemSection";
import { WidgetsSection } from "./sections/WidgetsSection";
import {
  buildSettingsDockMorphCapsules,
  computeSettingsCloseFrame,
  computeSettingsOpenFrame,
  createNavPillSpring,
  createSettingsDockMorphState,
  evalSettingsMorphProgress,
  stepNavPillSpring,
  stepSettingsDockMorph,
} from "./settingsMotion";
import {
  buildSettingsSearchCatalog,
  searchSettingsCatalog,
} from "./settingsSearch";
import { useSmoothWheelScroll } from "./smoothScroll";
import {
  VALID_SECTIONS,
  applyShellEmergeStyle,
  extractFolderName,
  getOriginCapsule,
  parseInitialSection,
  parseOrigin,
  type AppMemoryStats,
  type BrightnessProbe,
  type Diagnostics,
  type MonitorInfoDto,
  type SettingsOrigin,
  type SettingsSection,
  type SettingsSourceCapsule,
  type UpdateCheckResultDto,
  type UpdateProgressDto,
} from "./types";
import "./settings-studio.css";

const SECTION_ORDER: SettingsSection[] = [
  "overview",
  "optics",
  "dock",
  "notch",
  "edge",
  "widgets",
  "system",
];

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function SettingsApp({
  initialTab,
  initialOrigin,
  initialSourceCapsule = null,
}: {
  initialTab: string | null;
  initialOrigin?: string | null;
  initialSourceCapsule?: SettingsSourceCapsule | null;
}) {
  const parsedInitialOrigin = parseOrigin(initialOrigin);
  const startsFromEdge =
    parsedInitialOrigin === "notch" ||
    parsedInitialOrigin === "dock" ||
    initialSourceCapsule !== null;

  const [section, setSection] = useState<SettingsSection>(() => parseInitialSection(initialTab));
  const [navDir, setNavDir] = useState<1 | -1>(1);
  const [sectionSeq, setSectionSeq] = useState(0);
  const [highlightedGroupId, setHighlightedGroupId] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchActiveIdx, setSearchActiveIdx] = useState(0);

  const [optics, setOptics] = useState<GlassOptics>(() => loadSavedOptics());
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const [widgets, setWidgets] = useState<DesktopWidgetConfig[]>([]);
  const [dockItems, setDockItems] = useState<DockItemDto[]>([]);
  const [diag, setDiag] = useState<Diagnostics | null>(null);
  const [memStats, setMemStats] = useState<AppMemoryStats | null>(null);
  const [trimming, setTrimming] = useState(false);
  const [brightness, setBrightness] = useState<BrightnessProbe | null>(null);
  const [audio, setAudio] = useState<AudioStateDto | null>(null);
  const [confirmResetAll, setConfirmResetAll] = useState(false);
  const [confirmQuitApp, setConfirmQuitApp] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [sideHudOpen, setSideHudOpen] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);
  const [monitors, setMonitors] = useState<MonitorInfoDto[]>([]);
  const [stackPathDraft, setStackPathDraft] = useState("");
  const [stackViewModeDraft, setStackViewModeDraft] = useState<"grid" | "list">("grid");
  const [profileBusy, setProfileBusy] = useState(false);
  const [exportingDiag, setExportingDiag] = useState(false);
  const [appVersion, setAppVersion] = useState("2.8.1");
  const [surfaceActive, setSurfaceActive] = useState(true);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResultDto | null>(null);
  const [updateProgress, setUpdateProgress] = useState<UpdateProgressDto | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);

  const importFileRef = useRef<HTMLInputElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchWrapRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLElement | null>(null);
  const navPillRef = useRef<HTMLDivElement | null>(null);
  const navPillSpringRef = useRef(createNavPillSpring());
  const navPillRafRef = useRef<number>(0);
  const navBtnRefs = useRef<Partial<Record<SettingsSection, HTMLButtonElement | null>>>({});
  const sectionRef = useRef<SettingsSection>(section);
  sectionRef.current = section;
  const highlightTimerRef = useRef<number | null>(null);
  const pendingScrollGroupRef = useRef<string | null>(null);
  const closingRef = useRef(false);

  const lang = useResolvedLanguage(settings.language);
  const t = useMemo(() => createTranslator(SETTINGS_I18N, lang), [lang]);
  const tRef = useRef(t);
  tRef.current = t;

  const { topFade, bottomFade, scrollToElement } = useSmoothWheelScroll(contentRef, {
    speed: settings.animationSpeed || 1,
    resetKey: sectionSeq,
  });

  const searchCatalog = useMemo(() => buildSettingsSearchCatalog(lang), [lang]);
  const searchResults = useMemo(
    () => searchSettingsCatalog(searchCatalog, searchQuery, 8),
    [searchCatalog, searchQuery]
  );

  const originRef = useRef<SettingsOrigin>(parsedInitialOrigin);
  const sourceCapsuleRef = useRef<SettingsSourceCapsule | null>(initialSourceCapsule ?? null);
  const sourceSplitRef = useRef<number>(initialSourceCapsule?.sourceSplit ?? 0);
  const clipWrapRef = useRef<HTMLDivElement | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const emergeRef = useRef({
    pW: startsFromEdge ? 0 : 0.72,
    vW: 0,
    pY: startsFromEdge ? 0 : 0.72,
    vY: 0,
    contentAlpha: startsFromEdge ? 0 : 0.4,
    active: false,
  });
  const emergeRafRef = useRef<number>(0);
  const emergeFallbackTimerRef = useRef<number | null>(null);

  const capsulesRef = useRef<GlassCapsule[]>(
    (() => {
      const initW = typeof window !== "undefined" ? window.innerWidth : 940;
      const initH = typeof window !== "undefined" ? window.innerHeight : 660;
      if (initialSourceCapsule) {
        return buildSettingsDockMorphCapsules(
          initialSourceCapsule.x,
          initialSourceCapsule.y,
          initialSourceCapsule.w,
          initialSourceCapsule.h,
          initialSourceCapsule.radius,
          initialSourceCapsule.sourceSplit ?? 0,
          initialSourceCapsule.topFillet ?? 0
        );
      }
      return [
        startsFromEdge
          ? getOriginCapsule(parsedInitialOrigin, initW, initH)
          : computeSettingsOpenFrame("center", 0.72, initW, initH, false).capsule,
      ];
    })()
  );
  const opticsRef = useRef<GlassOptics>({ ...optics });
  const animatingRef = useRef(false);
  const requestRenderRef = useRef<(() => void) | null>(null);
  const isMaximizedRef = useRef(false);
  isMaximizedRef.current = isMaximized;

  const settingsRef = useRef<AppSettings>(settings);
  settingsRef.current = settings;
  const lastCommittedRef = useRef<AppSettings>(settings);
  const confirmResetAllRef = useRef(confirmResetAll);
  confirmResetAllRef.current = confirmResetAll;
  const confirmQuitAppRef = useRef(confirmQuitApp);
  confirmQuitAppRef.current = confirmQuitApp;
  const searchOpenRef = useRef(searchOpen);
  searchOpenRef.current = searchOpen;
  const statusTimerRef = useRef<number | null>(null);
  const opticsPersistTimerRef = useRef<number | null>(null);
  const settingsDebounceTimerRef = useRef<number | null>(null);
  const diagRefreshTimerRef = useRef<number | null>(null);
  const settingsReqIdRef = useRef(0);

  const flashStatus = useCallback((msg: string) => {
    setStatusMsg(msg);
    if (statusTimerRef.current !== null) {
      window.clearTimeout(statusTimerRef.current);
    }
    statusTimerRef.current = window.setTimeout(() => {
      statusTimerRef.current = null;
      setStatusMsg((cur) => (cur === msg ? null : cur));
    }, 2400);
  }, []);

  const refreshSystemProbe = useCallback(() => {
    invoke<Diagnostics>("get_glass_diagnostics").then(setDiag).catch(() => {});
    invoke<BrightnessProbe>("get_brightness_state").then(setBrightness).catch(() => {});
    invoke<AudioStateDto>("get_audio_state").then(setAudio).catch(() => {});
    invoke<AppMemoryStats>("get_app_memory_stats").then(setMemStats).catch(() => {});
  }, []);

  const triggerGroupHighlight = useCallback(
    (groupId: string) => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      setHighlightedGroupId(groupId);
      const targetEl = contentRef.current?.querySelector<HTMLElement>(
        `[data-settings-group="${groupId}"]`
      );
      if (targetEl) {
        scrollToElement(targetEl);
      }
      highlightTimerRef.current = window.setTimeout(() => {
        highlightTimerRef.current = null;
        setHighlightedGroupId((cur) => (cur === groupId ? null : cur));
      }, 950);
    },
    [scrollToElement]
  );

  const navigateToSection = useCallback(
    (next: SettingsSection, groupId?: string) => {
      const prev = sectionRef.current;
      const prevIdx = SECTION_ORDER.indexOf(prev);
      const nextIdx = SECTION_ORDER.indexOf(next);
      const dir: 1 | -1 = nextIdx >= prevIdx ? 1 : -1;

      if (next !== prev) {
        setNavDir(dir);
        setSection(next);
        sectionRef.current = next;
        setSectionSeq((s) => s + 1);
      }

      if (groupId) {
        if (next === prev) {
          triggerGroupHighlight(groupId);
        } else {
          pendingScrollGroupRef.current = groupId;
        }
      }
    },
    [triggerGroupHighlight]
  );

  useEffect(() => {
    const groupId = pendingScrollGroupRef.current;
    if (!groupId) return;
    pendingScrollGroupRef.current = null;
    const rafId = requestAnimationFrame(() => {
      triggerGroupHighlight(groupId);
    });
    return () => cancelAnimationFrame(rafId);
  }, [section, sectionSeq, triggerGroupHighlight]);

  const animateNavPillTo = useCallback((targetY: number, targetH: number) => {
    const pill = navPillRef.current;
    if (!pill) return;

    if (navPillRafRef.current !== 0) {
      cancelAnimationFrame(navPillRafRef.current);
      navPillRafRef.current = 0;
    }

    if (prefersReducedMotion()) {
      const s = navPillSpringRef.current;
      s.y = targetY;
      s.h = targetH;
      s.vy = 0;
      s.vh = 0;
      s.initialized = true;
      pill.style.transform = `translate3d(0, ${targetY.toFixed(2)}px, 0) scale(1, 1)`;
      pill.style.height = `${targetH.toFixed(1)}px`;
      pill.style.opacity = "1";
      return;
    }

    let lastMs = performance.now();
    const tick = (nowMs: number) => {
      navPillRafRef.current = 0;
      const el = navPillRef.current;
      if (!el) return;
      const dt = (nowMs - lastMs) / 1000;
      lastMs = nowMs;
      const frame = stepNavPillSpring(
        navPillSpringRef.current,
        targetY,
        targetH,
        dt,
        settingsRef.current.animationSpeed || 1
      );
      el.style.transform = frame.transform;
      el.style.height = `${frame.height.toFixed(1)}px`;
      el.style.opacity = "1";
      if (!frame.settled) {
        navPillRafRef.current = requestAnimationFrame(tick);
      }
    };

    const initial = stepNavPillSpring(
      navPillSpringRef.current,
      targetY,
      targetH,
      0.016,
      settingsRef.current.animationSpeed || 1
    );
    pill.style.transform = initial.transform;
    pill.style.height = `${initial.height.toFixed(1)}px`;
    pill.style.opacity = "1";
    if (!initial.settled) {
      navPillRafRef.current = requestAnimationFrame(tick);
    }
  }, []);

  useLayoutEffect(() => {
    const btn = navBtnRefs.current[section];
    if (!btn) return;
    animateNavPillTo(btn.offsetTop, btn.offsetHeight);
  }, [section, widgets.length, lang, animateNavPillTo]);

  useLayoutEffect(() => {
    if (Math.min(emergeRef.current.pW, emergeRef.current.pY) < 1 && !emergeRef.current.active) {
      if (sourceCapsuleRef.current && shellRef.current) {
        const src = sourceCapsuleRef.current;
        const winW = window.innerWidth;
        const winH = window.innerHeight;
        const rightInset = Math.max(0, winW - (src.x + src.w));
        const bottomInset = Math.max(0, winH - (src.y + src.h));
        const clipR = Math.max(0, Math.min(src.radius, Math.min(src.w, src.h) * 0.5));
        if (clipWrapRef.current) {
          clipWrapRef.current.style.clipPath = `inset(${Math.max(0, src.y).toFixed(1)}px ${rightInset.toFixed(1)}px ${bottomInset.toFixed(1)}px ${Math.max(0, src.x).toFixed(1)}px round ${clipR.toFixed(1)}px)`;
          clipWrapRef.current.style.willChange = "clip-path";
        }
        shellRef.current.style.transformOrigin = "50% 50%";
        shellRef.current.style.willChange = "transform, opacity";
        shellRef.current.style.transform = "scale(0.96)";
        shellRef.current.style.opacity = "0";
      } else {
        applyShellEmergeStyle(
          shellRef.current,
          originRef.current,
          emergeRef.current.pW,
          emergeRef.current.pY,
          emergeRef.current.contentAlpha
        );
      }
    }
  }, []);

  const handleCloseWindow = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;

    if (emergeRafRef.current !== 0) {
      cancelAnimationFrame(emergeRafRef.current);
      emergeRafRef.current = 0;
    }

    if (prefersReducedMotion()) {
      void getCurrentWindow().close().catch(() => {
        closingRef.current = false;
      });
      return;
    }

    const DURATION_MS = 170;
    const startMs = performance.now();
    animatingRef.current = true;

    const tick = (nowMs: number) => {
      const progress = Math.min(1, Math.max(0, (nowMs - startMs) / DURATION_MS));
      const frame = computeSettingsCloseFrame(
        progress,
        window.innerWidth,
        window.innerHeight,
        isMaximizedRef.current
      );
      capsulesRef.current = [frame.capsule];
      if (clipWrapRef.current) {
        clipWrapRef.current.style.clipPath = "none";
        clipWrapRef.current.style.willChange = "auto";
      }
      if (shellRef.current) {
        shellRef.current.style.transformOrigin = "50% 50%";
        shellRef.current.style.willChange = "transform, opacity";
        shellRef.current.style.transform = `translate3d(0, ${frame.translateY.toFixed(2)}px, 0) scale(${frame.scale.toFixed(4)})`;
        shellRef.current.style.opacity = frame.opacity.toFixed(3);
      }
      requestRenderRef.current?.();
      if (progress < 1) {
        emergeRafRef.current = requestAnimationFrame(tick);
      } else {
        emergeRafRef.current = 0;
        animatingRef.current = false;
        void getCurrentWindow().close().catch(() => {
          closingRef.current = false;
        });
      }
    };

    emergeRafRef.current = requestAnimationFrame(tick);
  }, []);

  const handleCloseRef = useRef(handleCloseWindow);
  handleCloseRef.current = handleCloseWindow;

  const startMorphReveal = useCallback(
    (
      nextOrigin?: SettingsOrigin,
      nextSourceCapsule?: SettingsSourceCapsule | null,
      opts?: {
        sourceSplit?: number;
        deltaCenterX?: number;
        deltaCenterY?: number;
        animSpeed?: number;
        durationMs?: number;
        startP?: number;
      }
    ) => {
      closingRef.current = false;
      setSurfaceActive(true);
      if (nextOrigin) {
        originRef.current = nextOrigin;
      }
      if (nextSourceCapsule !== undefined) {
        sourceCapsuleRef.current = nextSourceCapsule;
      }
      if (typeof opts?.sourceSplit === "number" && Number.isFinite(opts.sourceSplit)) {
        sourceSplitRef.current = opts.sourceSplit;
      }
      if (emergeFallbackTimerRef.current !== null) {
        window.clearTimeout(emergeFallbackTimerRef.current);
        emergeFallbackTimerRef.current = null;
      }
      if (emergeRafRef.current !== 0) {
        cancelAnimationFrame(emergeRafRef.current);
        emergeRafRef.current = 0;
      }

      const origin = originRef.current;
      const srcCap = sourceCapsuleRef.current;
      const snapToSettled = () => {
        emergeRef.current = { pW: 1, vW: 0, pY: 1, vY: 0, contentAlpha: 1, active: false };
        sourceCapsuleRef.current = null;
        sourceSplitRef.current = 0;
        capsulesRef.current = [
          {
            x: 0,
            y: 0,
            w: window.innerWidth,
            h: window.innerHeight,
            radius: isMaximizedRef.current ? 0 : 20,
          },
        ];
        if (clipWrapRef.current) {
          clipWrapRef.current.style.clipPath = "none";
          clipWrapRef.current.style.willChange = "auto";
        }
        if (shellRef.current) {
          shellRef.current.style.transform = "none";
          shellRef.current.style.opacity = "1";
          shellRef.current.style.willChange = "auto";
        }
        animatingRef.current = false;
        requestRenderRef.current?.();
      };

      if (prefersReducedMotion()) {
        snapToSettled();
        return;
      }

      if (srcCap) {
        // Exact Dock panel-to-panel 4-axis spring morph + 180ms directional crossfade
        const speed =
          typeof opts?.animSpeed === "number" && Number.isFinite(opts.animSpeed)
            ? opts.animSpeed
            : settingsRef.current.animationSpeed || 1;
        const morphState = createSettingsDockMorphState(
          srcCap,
          window.innerWidth,
          window.innerHeight,
          sourceSplitRef.current,
          opts?.deltaCenterX,
          opts?.deltaCenterY
        );
        emergeRef.current = { pW: 0, vW: 0, pY: 0, vY: 0, contentAlpha: 0, active: true };
        animatingRef.current = true;
        let lastMs = performance.now();

        const stepDock = (nowMs: number) => {
          const dt = Math.min(0.025, Math.max(0.001, (nowMs - lastMs) / 1000));
          lastMs = nowMs;
          const frame = stepSettingsDockMorph(
            morphState,
            window.innerWidth,
            window.innerHeight,
            isMaximizedRef.current,
            dt,
            speed
          );
          capsulesRef.current = frame.capsules;
          if (clipWrapRef.current) {
            clipWrapRef.current.style.clipPath = frame.clipPath;
            clipWrapRef.current.style.willChange = frame.settled ? "auto" : "clip-path";
          }
          if (shellRef.current) {
            shellRef.current.style.transformOrigin = "50% 50%";
            shellRef.current.style.willChange = frame.settled ? "auto" : "transform, opacity";
            shellRef.current.style.transform = frame.shellTransform;
            shellRef.current.style.opacity = frame.shellOpacity.toFixed(3);
          }
          emergeRef.current.pW = Math.min(1, morphState.w / Math.max(1, window.innerWidth));
          emergeRef.current.pY = Math.min(1, morphState.h / Math.max(1, window.innerHeight));
          emergeRef.current.contentAlpha = frame.shellOpacity;

          if (frame.settled) {
            emergeRafRef.current = 0;
            snapToSettled();
            return;
          }
          requestRenderRef.current?.();
          emergeRafRef.current = requestAnimationFrame(stepDock);
        };

        capsulesRef.current = buildSettingsDockMorphCapsules(
          morphState.x,
          morphState.y,
          morphState.w,
          morphState.h,
          morphState.r,
          morphState.lpSplit,
          morphState.topFillet
        );
        requestRenderRef.current?.();
        emergeRafRef.current = requestAnimationFrame(stepDock);
        return;
      }

      // Fallback when opened without a source panel rect (tray/hotkey/already visible)
      const effectiveDurationMs =
        typeof opts?.durationMs === "number" && Number.isFinite(opts.durationMs)
          ? Math.max(180, Math.min(650, opts.durationMs))
          : 260;
      const clampedStart = Math.max(0, Math.min(1, opts?.startP ?? 0.72));
      emergeRef.current = {
        pW: clampedStart,
        vW: 0,
        pY: clampedStart,
        vY: 0,
        contentAlpha:
          clampedStart >= 1 ? 1 : Math.min(1, Math.max(0, (clampedStart - 0.14) / 0.52)),
        active: true,
      };
      animatingRef.current = true;
      if (clipWrapRef.current) {
        clipWrapRef.current.style.clipPath = "none";
        clipWrapRef.current.style.willChange = "auto";
      }

      const applyFallback = (p: number) => {
        const frame = computeSettingsOpenFrame(
          origin,
          p,
          window.innerWidth,
          window.innerHeight,
          isMaximizedRef.current
        );
        capsulesRef.current = [frame.capsule];
        if (shellRef.current) {
          shellRef.current.style.transformOrigin =
            origin === "notch" ? "50% 0%" : origin === "dock" ? "50% 100%" : "50% 50%";
          shellRef.current.style.willChange = "transform, opacity";
          shellRef.current.style.transform = `translate3d(0, ${frame.translateY.toFixed(2)}px, 0) scale(${frame.scale.toFixed(4)})`;
          shellRef.current.style.opacity = frame.opacity.toFixed(3);
        }
        requestRenderRef.current?.();
      };

      const startMs = performance.now();
      applyFallback(clampedStart);
      const stepFallback = (nowMs: number) => {
        const t = Math.min(1, Math.max(0, (nowMs - startMs) / effectiveDurationMs));
        if (t >= 1) {
          emergeRafRef.current = 0;
          snapToSettled();
          return;
        }
        const pRaw = evalSettingsMorphProgress(t);
        const p = clampedStart + (pRaw - clampedStart * pRaw);
        emergeRef.current.pW = Math.min(1, p);
        emergeRef.current.pY = Math.min(1, p);
        applyFallback(p);
        emergeRafRef.current = requestAnimationFrame(stepFallback);
      };
      emergeRafRef.current = requestAnimationFrame(stepFallback);
    },
    []
  );

  useEffect(() => {
    const syncGlassBounds = () => {
      const win = getCurrentWindow();
      void win
        .isMaximized()
        .then((maxed) => {
          setIsMaximized(maxed);
          isMaximizedRef.current = maxed;
          if (emergeRef.current.pW >= 1 && emergeRef.current.pY >= 1 && !emergeRef.current.active) {
            capsulesRef.current = [
              {
                x: 0,
                y: 0,
                w: window.innerWidth,
                h: window.innerHeight,
                radius: maxed ? 0 : 20,
              },
            ];
          } else if (!emergeRef.current.active) {
            const src = sourceCapsuleRef.current;
            capsulesRef.current = src
              ? buildSettingsDockMorphCapsules(
                  src.x,
                  src.y,
                  src.w,
                  src.h,
                  src.radius,
                  sourceSplitRef.current,
                  src.topFillet ?? 0
                )
              : [getOriginCapsule(originRef.current, window.innerWidth, window.innerHeight)];
          }
          requestRenderRef.current?.();
        })
        .catch(() => {
          if (emergeRef.current.pW >= 1 && emergeRef.current.pY >= 1 && !emergeRef.current.active) {
            capsulesRef.current = [
              {
                x: 0,
                y: 0,
                w: window.innerWidth,
                h: window.innerHeight,
                radius: isMaximizedRef.current ? 0 : 20,
              },
            ];
          }
          requestRenderRef.current?.();
        });
    };
    syncGlassBounds();
    window.addEventListener("resize", syncGlassBounds);

    if (Math.min(emergeRef.current.pW, emergeRef.current.pY) < 1) {
      emergeFallbackTimerRef.current = window.setTimeout(() => {
        emergeFallbackTimerRef.current = null;
        const curMin = Math.min(emergeRef.current.pW, emergeRef.current.pY);
        if (!emergeRef.current.active && curMin < 1) {
          startMorphReveal(originRef.current, sourceCapsuleRef.current, { startP: curMin });
        }
      }, 2200);
    }

    const unlistenHidden = listen("settings:hidden", () => {
      closingRef.current = false;
      if (emergeFallbackTimerRef.current !== null) {
        window.clearTimeout(emergeFallbackTimerRef.current);
        emergeFallbackTimerRef.current = null;
      }
      if (emergeRafRef.current !== 0) {
        cancelAnimationFrame(emergeRafRef.current);
        emergeRafRef.current = 0;
      }
      emergeRef.current = { pW: 0, vW: 0, pY: 0, vY: 0, contentAlpha: 0, active: false };
      animatingRef.current = false;
      capsulesRef.current = [];
      setSurfaceActive(false);
    });

    const unlistenPrepareMorph = listen<{
      origin?: string;
      sourceCapsule?: SettingsSourceCapsule | null;
      sourceSplit?: number;
    }>("settings:prepare-morph", (ev) => {
      closingRef.current = false;
      setSurfaceActive(true);
      const rawOrigin = ev.payload?.origin;
      if (rawOrigin === "notch" || rawOrigin === "dock" || rawOrigin === "center") {
        originRef.current = rawOrigin;
      }
      const nextSource = ev.payload?.sourceCapsule ?? null;
      const nextSplit =
        typeof ev.payload?.sourceSplit === "number" && Number.isFinite(ev.payload.sourceSplit)
          ? ev.payload.sourceSplit
          : nextSource?.sourceSplit ?? 0;
      sourceCapsuleRef.current = nextSource;
      sourceSplitRef.current = nextSplit;
      emergeRef.current = { pW: 0, vW: 0, pY: 0, vY: 0, contentAlpha: 0, active: false };

      if (nextSource) {
        capsulesRef.current = buildSettingsDockMorphCapsules(
          nextSource.x,
          nextSource.y,
          nextSource.w,
          nextSource.h,
          nextSource.radius,
          nextSplit,
          nextSource.topFillet ?? 0
        );
        const winW = window.innerWidth;
        const winH = window.innerHeight;
        const rightInset = Math.max(0, winW - (nextSource.x + nextSource.w));
        const bottomInset = Math.max(0, winH - (nextSource.y + nextSource.h));
        const clipR = Math.max(0, Math.min(nextSource.radius, Math.min(nextSource.w, nextSource.h) * 0.5));
        if (clipWrapRef.current) {
          clipWrapRef.current.style.clipPath = `inset(${Math.max(0, nextSource.y).toFixed(1)}px ${rightInset.toFixed(1)}px ${bottomInset.toFixed(1)}px ${Math.max(0, nextSource.x).toFixed(1)}px round ${clipR.toFixed(1)}px)`;
          clipWrapRef.current.style.willChange = "clip-path";
        }
        if (shellRef.current) {
          shellRef.current.style.opacity = "0";
          shellRef.current.style.transform = "scale(0.96)";
          shellRef.current.style.willChange = "transform, opacity";
        }
      } else {
        if (clipWrapRef.current) {
          clipWrapRef.current.style.clipPath = "none";
          clipWrapRef.current.style.willChange = "auto";
        }
        if (shellRef.current) {
          shellRef.current.style.opacity = "0";
          shellRef.current.style.transform = "scale(0.96)";
        }
      }
      requestRenderRef.current?.();
      requestAnimationFrame(() => {
        requestRenderRef.current?.();
        requestAnimationFrame(() => {
          void invoke("notify_settings_morph_ready").catch(() => {});
        });
      });
    });

    const unlistenReveal = listen<{
      origin?: string;
      sourceCapsule?: SettingsSourceCapsule | null;
      sourceSplit?: number;
      deltaCenterX?: number;
      deltaCenterY?: number;
      animSpeed?: number;
      durationMs?: number;
    }>("settings:reveal", (ev) => {
      const rawOrigin = ev.payload?.origin;
      const nextOrigin =
        rawOrigin === "notch" || rawOrigin === "dock" || rawOrigin === "center"
          ? rawOrigin
          : originRef.current;
      const hasSourceProp =
        ev.payload !== null &&
        typeof ev.payload === "object" &&
        "sourceCapsule" in ev.payload;
      const nextSource = hasSourceProp
        ? ev.payload.sourceCapsule ?? null
        : sourceCapsuleRef.current;
      const curMin = Math.min(emergeRef.current.pW, emergeRef.current.pY);
      const startP = nextSource ? 0 : emergeRef.current.active ? curMin : curMin >= 0.95 ? 0.72 : 0;
      startMorphReveal(nextOrigin, nextSource, {
        sourceSplit: ev.payload?.sourceSplit,
        deltaCenterX: ev.payload?.deltaCenterX,
        deltaCenterY: ev.payload?.deltaCenterY,
        animSpeed: ev.payload?.animSpeed,
        durationMs: ev.payload?.durationMs,
        startP,
      });
    });

    invoke<AppSettings>("get_app_settings")
      .then((s) => {
        lastCommittedRef.current = s;
        settingsRef.current = s;
        setSettings(s);
        applyAccentColor(s.accentColor);
        if (s.glassOptics) {
          setOptics(s.glassOptics);
          opticsRef.current = { ...s.glassOptics };
          saveOptics(s.glassOptics);
          requestRenderRef.current?.();
        }
      })
      .catch(() => {});
    invoke<DesktopWidgetConfig[]>("get_desktop_widgets").then(setWidgets).catch(() => {});
    invoke<DockItemDto[]>("get_dock_items").then(setDockItems).catch(() => {});
    invoke<MonitorInfoDto[]>("list_monitors").then(setMonitors).catch(() => {});
    invoke<string>("get_app_version").then(setAppVersion).catch(() => {});
    invoke<UpdateCheckResultDto | null>("get_cached_update_status")
      .then((cached) => {
        if (cached) setUpdateInfo(cached);
      })
      .catch(() => {});
    refreshSystemProbe();

    const unlistenSettings = listen<AppSettings>("settings:changed", (ev) => {
      if (settingsDebounceTimerRef.current !== null) return;
      lastCommittedRef.current = ev.payload;
      settingsRef.current = ev.payload;
      setSettings(ev.payload);
      applyAccentColor(ev.payload.accentColor);
      if (opticsPersistTimerRef.current === null && ev.payload.glassOptics) {
        setOptics(ev.payload.glassOptics);
        opticsRef.current = { ...ev.payload.glassOptics };
        saveOptics(ev.payload.glassOptics);
        requestRenderRef.current?.();
      }
    });
    const unlistenWidgets = listen<DesktopWidgetConfig[]>("widgets:changed", (ev) =>
      setWidgets(ev.payload)
    );
    const unlistenDock = listen<DockItemDto[]>("dock:changed", (ev) =>
      setDockItems(ev.payload)
    );
    const unlistenAudio = listen<AudioStateDto>("audio:changed", (ev) =>
      setAudio(ev.payload)
    );
    const unlistenBrightness = listen<Partial<BrightnessProbe> & { level: number; supported: boolean }>(
      "brightness:changed",
      (ev) => {
        setBrightness((prev) => ({
          source: prev?.source ?? tRef.current("toast.sourceSystem"),
          wmiCount: prev?.wmiCount,
          ddcCount: prev?.ddcCount,
          ...ev.payload,
        }));
      }
    );
    const unlistenSideHudVis = listen<boolean>("side-hud:visibility", (ev) => {
      setSideHudOpen(ev.payload);
    });
    const unlistenNav = listen<string>("settings:navigate", (ev) => {
      if ((VALID_SECTIONS as string[]).includes(ev.payload)) {
        navigateToSection(ev.payload as SettingsSection);
      }
    });
    const unlistenUpdaterStatus = listen<UpdateCheckResultDto>("updater:status", (ev) => {
      if (ev.payload) {
        setUpdateInfo(ev.payload);
        setUpdateError(null);
      }
    });
    const unlistenUpdaterProgress = listen<UpdateProgressDto>("updater:progress", (ev) => {
      if (ev.payload) {
        setUpdateProgress(ev.payload);
      }
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen(true);
        requestAnimationFrame(() => searchInputRef.current?.focus());
        return;
      }
      if (e.key === "Escape") {
        if (searchOpenRef.current) {
          e.preventDefault();
          setSearchOpen(false);
          setSearchQuery("");
          return;
        }
        if (confirmResetAllRef.current) {
          e.preventDefault();
          setConfirmResetAll(false);
          return;
        }
        if (confirmQuitAppRef.current) {
          e.preventDefault();
          setConfirmQuitApp(false);
          return;
        }
        handleCloseRef.current();
      }
    };
    const onPointerDownDoc = (e: MouseEvent) => {
      if (searchWrapRef.current && !searchWrapRef.current.contains(e.target as Node)) {
        setSearchOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onPointerDownDoc);

    return () => {
      if (statusTimerRef.current !== null) window.clearTimeout(statusTimerRef.current);
      if (opticsPersistTimerRef.current !== null) window.clearTimeout(opticsPersistTimerRef.current);
      if (settingsDebounceTimerRef.current !== null) window.clearTimeout(settingsDebounceTimerRef.current);
      if (diagRefreshTimerRef.current !== null) window.clearTimeout(diagRefreshTimerRef.current);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      if (emergeFallbackTimerRef.current !== null) {
        window.clearTimeout(emergeFallbackTimerRef.current);
        emergeFallbackTimerRef.current = null;
      }
      if (emergeRafRef.current !== 0) {
        cancelAnimationFrame(emergeRafRef.current);
        emergeRafRef.current = 0;
      }
      if (navPillRafRef.current !== 0) {
        cancelAnimationFrame(navPillRafRef.current);
        navPillRafRef.current = 0;
      }
      void unlistenHidden.then((f) => f());
      void unlistenPrepareMorph.then((f) => f());
      void unlistenReveal.then((f) => f());
      void unlistenSettings.then((f) => f());
      void unlistenWidgets.then((f) => f());
      void unlistenDock.then((f) => f());
      void unlistenAudio.then((f) => f());
      void unlistenBrightness.then((f) => f());
      void unlistenSideHudVis.then((f) => f());
      void unlistenNav.then((f) => f());
      void unlistenUpdaterStatus.then((f) => f());
      void unlistenUpdaterProgress.then((f) => f());
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onPointerDownDoc);
      window.removeEventListener("resize", syncGlassBounds);
    };
  }, [navigateToSection, refreshSystemProbe, startMorphReveal]);

  useEffect(() => {
    if (section === "system") {
      refreshSystemProbe();
    }
  }, [section, refreshSystemProbe]);

  useEffect(() => {
    setSearchActiveIdx(0);
  }, [searchQuery]);

  const dispatchSettingsSave = useCallback(
    (payload: AppSettings) => {
      const reqId = ++settingsReqIdRef.current;
      void invoke<AppSettings>("update_app_settings", { settings: payload })
        .then((saved) => {
          if (reqId !== settingsReqIdRef.current) return;
          lastCommittedRef.current = saved;
          settingsRef.current = saved;
          setSettings(saved);
          applyAccentColor(saved.accentColor);
        })
        .catch((err) => {
          if (reqId !== settingsReqIdRef.current) return;
          const fallback = lastCommittedRef.current;
          settingsRef.current = fallback;
          setSettings(fallback);
          applyAccentColor(fallback.accentColor);
          flashStatus(
            tRef.current("toast.saveError", {
              error: typeof err === "string" ? err : tRef.current("toast.saveReverted"),
            })
          );
        });
    },
    [flashStatus]
  );

  const commitSettings = useCallback(
    (next: AppSettings, immediate = false) => {
      settingsRef.current = next;
      setSettings(next);
      applyAccentColor(next.accentColor);
      if (settingsDebounceTimerRef.current !== null) {
        window.clearTimeout(settingsDebounceTimerRef.current);
        settingsDebounceTimerRef.current = null;
      }
      if (immediate) {
        dispatchSettingsSave(next);
      } else {
        settingsDebounceTimerRef.current = window.setTimeout(() => {
          settingsDebounceTimerRef.current = null;
          dispatchSettingsSave(settingsRef.current);
        }, 60);
      }
    },
    [dispatchSettingsSave]
  );

  const applyOptics = useCallback(
    (next: GlassOptics, persist = true) => {
      setOptics(next);
      opticsRef.current = { ...next };
      requestRenderRef.current?.();
      saveOptics(next);
      void emit("glass:optics", next).catch(() => {});
      if (opticsPersistTimerRef.current !== null) {
        window.clearTimeout(opticsPersistTimerRef.current);
        opticsPersistTimerRef.current = null;
      }
      if (!persist) return;
      const merged: AppSettings = { ...settingsRef.current, glassOptics: next };
      settingsRef.current = merged;
      setSettings(merged);
      opticsPersistTimerRef.current = window.setTimeout(() => {
        opticsPersistTimerRef.current = null;
        dispatchSettingsSave(settingsRef.current);
      }, 150);
    },
    [dispatchSettingsSave]
  );

  const updateOpticField = <K extends keyof GlassOptics>(key: K, val: GlassOptics[K]) => {
    applyOptics({ ...optics, [key]: val });
  };

  const setField = <K extends keyof AppSettings>(key: K, val: AppSettings[K]) => {
    commitSettings({ ...settingsRef.current, [key]: val });
  };

  const cycleLanguage = () => {
    const order: AppLanguage[] = ["auto", "es", "en"];
    const cur = (settingsRef.current.language ?? "auto") as AppLanguage;
    const next = order[(order.indexOf(cur) + 1) % order.length];
    setField("language", next);
  };

  const handleSetPerfMode = (mode: PerformanceMode) => {
    commitSettings(
      {
        ...settingsRef.current,
        performanceMode: mode,
        powerSaverMode: mode !== "full",
      },
      true
    );
  };

  const pinnedDockApps = useMemo(() => dockItems.filter((i) => i.pinned), [dockItems]);

  const movePinnedApp = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= pinnedDockApps.length) return;
    const ids = pinnedDockApps.map((i) => i.id);
    const [removed] = ids.splice(idx, 1);
    ids.splice(target, 0, removed);
    void invoke<DockItemDto[]>("dock_reorder_pins", { ids })
      .then(setDockItems)
      .catch(() => {});
  };

  const addDockStack = () => {
    const cleanPath = stackPathDraft.trim();
    if (!cleanPath) return;
    const current = Array.isArray(settingsRef.current.dockStacks)
      ? settingsRef.current.dockStacks
      : [];
    const nextStack: DockStackConfig = {
      id: `stack-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: extractFolderName(cleanPath, t("toast.folderFallback")),
      path: cleanPath,
      viewMode: stackViewModeDraft,
    };
    setField("dockStacks", [...current, nextStack]);
    setStackPathDraft("");
    flashStatus(t("toast.stackAdded", { name: nextStack.name }));
  };

  const toggleStackViewMode = (id: string) => {
    const current = Array.isArray(settingsRef.current.dockStacks)
      ? settingsRef.current.dockStacks
      : [];
    setField(
      "dockStacks",
      current.map((s) =>
        s.id === id ? { ...s, viewMode: s.viewMode === "list" ? "grid" : "list" } : s
      )
    );
  };

  const removeDockStack = (id: string) => {
    const current = Array.isArray(settingsRef.current.dockStacks)
      ? settingsRef.current.dockStacks
      : [];
    setField(
      "dockStacks",
      current.filter((s) => s.id !== id)
    );
  };

  const handleExportProfile = async () => {
    if (profileBusy) return;
    setProfileBusy(true);
    try {
      const json = await invoke<string>("export_profile_json");
      const blob = new Blob([json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "lumina-glass-profile.json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      flashStatus(t("toast.profileExported"));
    } catch {
      flashStatus(t("toast.profileExportError"));
    } finally {
      setProfileBusy(false);
    }
  };

  const handleImportProfileFile = async (file: File | null) => {
    if (!file || profileBusy) return;
    setProfileBusy(true);
    try {
      const json = await file.text();
      const imported = await invoke<AppSettings>("import_profile_json", { json });
      lastCommittedRef.current = imported;
      settingsRef.current = imported;
      setSettings(imported);
      applyAccentColor(imported.accentColor);
      if (imported.glassOptics) {
        setOptics(imported.glassOptics);
        opticsRef.current = { ...imported.glassOptics };
        saveOptics(imported.glassOptics);
        requestRenderRef.current?.();
      }
      void invoke<DockItemDto[]>("get_dock_items").then(setDockItems).catch(() => {});
      void invoke<DesktopWidgetConfig[]>("get_desktop_widgets").then(setWidgets).catch(() => {});
      flashStatus(t("toast.profileImported"));
    } catch {
      flashStatus(t("toast.profileImportError"));
    } finally {
      setProfileBusy(false);
      if (importFileRef.current) {
        importFileRef.current.value = "";
      }
    }
  };

  const activePresetId = useMemo(
    () =>
      OPTICS_PRESETS.find(
        (p) =>
          Math.abs(p.optics.blur - optics.blur) < 0.02 &&
          Math.abs(p.optics.refraction - optics.refraction) < 0.02 &&
          Math.abs(p.optics.chromatic - optics.chromatic) < 0.02 &&
          Math.abs(p.optics.tintAlpha - optics.tintAlpha) < 0.02 &&
          Math.abs(p.optics.rimStrength - optics.rimStrength) < 0.02 &&
          Math.abs(p.optics.smoothK - optics.smoothK) < 0.5 &&
          Math.abs(p.optics.saturation - optics.saturation) < 0.02 &&
          Math.abs(p.optics.shadowStrength - optics.shadowStrength) < 0.02 &&
          p.optics.tintHex.toLowerCase() === optics.tintHex.toLowerCase()
      )?.id ?? null,
    [optics]
  );

  const navGroups: Array<{
    key: string;
    label: string;
    items: Array<{ id: SettingsSection; label: string; icon: ReactNode; count?: number }>;
  }> = [
    {
      key: "general",
      label: t("nav.groupGeneral"),
      items: [
        { id: "overview", label: t("nav.overview"), icon: <Home size={15} /> },
        { id: "optics", label: t("nav.optics"), icon: <Sparkles size={15} /> },
      ],
    },
    {
      key: "surfaces",
      label: t("nav.groupSurfaces"),
      items: [
        { id: "dock", label: t("nav.dock"), icon: <AppWindow size={15} /> },
        { id: "notch", label: t("nav.notch"), icon: <Monitor size={15} /> },
        { id: "edge", label: t("nav.edge"), icon: <PanelRight size={15} /> },
        {
          id: "widgets",
          label: t("nav.widgetsPlain"),
          icon: <LayoutGrid size={15} />,
          count: widgets.length,
        },
      ],
    },
    {
      key: "system",
      label: t("nav.groupSystem"),
      items: [
        { id: "system", label: t("nav.system"), icon: <Cpu size={15} /> },
      ],
    },
  ];

  const perfMode = resolvePerformanceMode(settings);
  const perfBadgeText =
    perfMode === "solid"
      ? t("system.perfSolidTitle")
      : perfMode === "eco"
      ? t("system.perfEcoTitle")
      : t("system.perfFullTitle");

  const langCodeLabel =
    settings.language === "es" ? "ES" : settings.language === "en" ? "EN" : "AUTO";

  return (
    <div className={`settings-studio-root${isMaximized ? " is-maximized" : ""}`}>
      <BackdropSurface
        windowId="settings"
        active={surfaceActive}
        performanceMode={settings.performanceMode}
        powerSaver={settings.powerSaverMode}
        capsulesRef={capsulesRef}
        opticsRef={opticsRef}
        animatingRef={animatingRef}
        requestRenderRef={requestRenderRef}
      />

      <div ref={clipWrapRef} className="settings-morph-clip">
      <div ref={shellRef} className="settings-shell">
        {/* Streamlined 52px Draggable Titlebar */}
        <header className="settings-titlebar" data-tauri-drag-region>
          <div className="settings-brand" data-tauri-drag-region>
            <span className="settings-brand-orb" style={{ pointerEvents: "none" }} />
            <span
              style={{
                fontWeight: 720,
                fontSize: 13.5,
                letterSpacing: "-0.015em",
                pointerEvents: "none",
              }}
            >
              Lumina Glass
            </span>
            <span className="settings-version-pill tabular-nums" style={{ pointerEvents: "none" }}>
              v{appVersion}
            </span>
            <span
              key={statusMsg || "idle"}
              className={`settings-live-badge${statusMsg ? " settings-status-pop" : ""}`}
              style={{
                pointerEvents: "none",
                ...(statusMsg
                  ? {
                      background: "rgba(52, 211, 153, 0.16)",
                      borderColor: "rgba(52, 211, 153, 0.5)",
                      color: "#a7f3d0",
                    }
                  : {}),
              }}
            >
              <span className="settings-live-dot" style={{ pointerEvents: "none" }} />
              {statusMsg || t("shell.liveChanges")}
            </span>
          </div>

          <div className="settings-titlebar-actions">
            {/* Quick Search */}
            <div ref={searchWrapRef} className="settings-search-wrap">
              <div className={`settings-search-pill${searchOpen ? " is-open" : ""}`}>
                <Search size={12.5} color="rgba(255,255,255,0.62)" style={{ flexShrink: 0 }} />
                <input
                  ref={searchInputRef}
                  type="text"
                  className="settings-search-input"
                  value={searchQuery}
                  placeholder={t("shell.searchPlaceholder")}
                  aria-label={t("shell.searchAria")}
                  onFocus={() => setSearchOpen(true)}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setSearchOpen(true);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      setSearchActiveIdx((i) =>
                        searchResults.length > 0 ? (i + 1) % searchResults.length : 0
                      );
                    } else if (e.key === "ArrowUp") {
                      e.preventDefault();
                      setSearchActiveIdx((i) =>
                        searchResults.length > 0
                          ? (i - 1 + searchResults.length) % searchResults.length
                          : 0
                      );
                    } else if (e.key === "Enter" && searchResults[searchActiveIdx]) {
                      e.preventDefault();
                      const hit = searchResults[searchActiveIdx];
                      setSearchOpen(false);
                      setSearchQuery("");
                      navigateToSection(hit.section, hit.groupId);
                    }
                  }}
                />
                {!searchQuery && <span className="settings-search-kbd">Ctrl+K</span>}
                {searchQuery && (
                  <button
                    type="button"
                    aria-label={t("shell.cancel")}
                    onClick={() => setSearchQuery("")}
                    style={{
                      border: "none",
                      background: "transparent",
                      color: "rgba(255,255,255,0.6)",
                      padding: 0,
                      display: "inline-flex",
                      cursor: "pointer",
                    }}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>

              {searchOpen && searchQuery.trim().length > 0 && (
                <div className="settings-search-popover">
                  {searchResults.length === 0 ? (
                    <div
                      style={{
                        padding: "10px 12px",
                        fontSize: 11.5,
                        color: "rgba(255,255,255,0.52)",
                        textAlign: "center",
                      }}
                    >
                      {t("shell.searchEmpty")}
                    </div>
                  ) : (
                    searchResults.map((hit, idx) => (
                      <button
                        key={hit.id}
                        type="button"
                        className={`settings-search-result${idx === searchActiveIdx ? " active" : ""}`}
                        onMouseEnter={() => setSearchActiveIdx(idx)}
                        onClick={() => {
                          setSearchOpen(false);
                          setSearchQuery("");
                          navigateToSection(hit.section, hit.groupId);
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div
                            style={{
                              fontSize: 12,
                              fontWeight: 620,
                              whiteSpace: "nowrap",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                            }}
                          >
                            {hit.title}
                          </div>
                          <div style={{ fontSize: 10, color: "rgba(255,255,255,0.5)" }}>
                            {hit.subtitle}
                          </div>
                        </div>
                        <span style={{ fontSize: 10, fontWeight: 650, color: "var(--accent)", flexShrink: 0 }}>
                          {t("shell.searchJumpHint")}
                        </span>
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>

            {/* Quick Language Cycle Pill */}
            <button
              type="button"
              className="settings-lang-pill"
              title={t("shell.quickLangTooltip", { lang: langCodeLabel })}
              onClick={cycleLanguage}
            >
              <Globe size={11.5} />
              <span>{langCodeLabel}</span>
            </button>

            {/* Circular Glass Window Controls */}
            <div className="settings-win-controls">
              <button
                type="button"
                className="settings-win-btn"
                title={t("shell.winMinimize")}
                aria-label={t("shell.winMinimizeAria")}
                onClick={() => void getCurrentWindow().minimize().catch(() => {})}
              >
                <Minus size={12.5} />
              </button>
              <button
                type="button"
                className="settings-win-btn"
                title={t("shell.winMaximize")}
                aria-label={t("shell.winMaximizeAria")}
                onClick={() => void getCurrentWindow().toggleMaximize().catch(() => {})}
              >
                <Square size={10.5} />
              </button>
              <button
                type="button"
                className="settings-win-btn close"
                title={t("shell.winClose")}
                aria-label={t("shell.winCloseAria")}
                onClick={handleCloseWindow}
              >
                <X size={12.5} />
              </button>
            </div>
          </div>
        </header>

        {/* Main Split Body */}
        <div className="settings-body">
          {/* Left Vertical Navigation Sidebar */}
          <aside className="settings-sidebar">
            <nav className="settings-nav-track" aria-label={t("shell.subtitle")}>
              <div
                ref={navPillRef}
                className="settings-nav-pill-glow"
                aria-hidden="true"
              />
              {navGroups.map((group) => (
                <div key={group.key} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <div className="settings-nav-group-label">{group.label}</div>
                  {group.items.map((item) => {
                    const active = section === item.id;
                    return (
                      <button
                        key={item.id}
                        ref={(el) => {
                          navBtnRefs.current[item.id] = el;
                        }}
                        type="button"
                        className={`settings-nav-btn${active ? " active" : ""}`}
                        onClick={() => navigateToSection(item.id)}
                      >
                        <span className="settings-nav-icon">{item.icon}</span>
                        <span
                          style={{
                            flex: 1,
                            minWidth: 0,
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                        >
                          {item.label}
                        </span>
                        {typeof item.count === "number" && (
                          <span className="settings-nav-count tabular-nums">{item.count}</span>
                        )}
                        {item.id === "system" && updateInfo?.updateAvailable && (
                          <span
                            className="update-dot-pulse"
                            title={t("shell.updateTooltip", { version: updateInfo.latestVersion })}
                            style={{
                              width: 7,
                              height: 7,
                              borderRadius: "50%",
                              background: active ? "#08121e" : "var(--accent)",
                              boxShadow: active ? "none" : "0 0 8px var(--accent-glow)",
                              flexShrink: 0,
                            }}
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              ))}
            </nav>

            <div className="settings-sidebar-footer">
              <div className="settings-footer-perf">
                <span>{t("shell.perfBadgeLabel")}</span>
                <span className="settings-footer-perf-pill">{perfBadgeText}</span>
              </div>
              {confirmQuitApp ? (
                <div
                  className="settings-confirm-enter"
                  style={{ display: "flex", flexDirection: "column", gap: 5 }}
                >
                  <span style={{ fontSize: 10.5, color: "#fca5a5", fontWeight: 600 }}>
                    {t("shell.quitConfirmTitle")}
                  </span>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button
                      type="button"
                      className="shelf-seg-btn active"
                      style={{
                        flex: 1,
                        justifyContent: "center",
                        background: "rgba(239,68,68,0.32)",
                        borderColor: "rgba(248,113,113,0.6)",
                        color: "#fee2e2",
                      }}
                      onClick={() => void invoke("quit_app").catch(() => {})}
                    >
                      {t("shell.quitConfirmYes")}
                    </button>
                    <button
                      type="button"
                      className="shelf-seg-btn"
                      style={{ flex: 1, justifyContent: "center" }}
                      onClick={() => setConfirmQuitApp(false)}
                    >
                      {t("shell.cancel")}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  className="shelf-seg-btn"
                  style={{
                    width: "100%",
                    justifyContent: "center",
                    color: "#fca5a5",
                    background: "rgba(239,68,68,0.12)",
                    borderColor: "rgba(248,113,113,0.28)",
                  }}
                  onClick={() => setConfirmQuitApp(true)}
                >
                  <Power size={13} /> {t("shell.quitBtn")}
                </button>
              )}
            </div>
          </aside>

          {/* Right Scrollable Content with Dynamic Edge Fades & Directional Waterfall */}
          <div
            className={`settings-scroll-viewport${topFade ? " has-top-fade" : ""}${
              bottomFade ? " has-bottom-fade" : ""
            }`}
          >
            <main ref={contentRef} className="settings-content glass-scroll">
              <div
                key={`${section}-${sectionSeq}`}
                className="settings-section-stage"
                style={{ ["--nav-dir" as string]: navDir } as CSSProperties}
              >
                {section === "overview" && (
                  <OverviewSection
                    lang={lang}
                    settings={settings}
                    appVersion={appVersion}
                    activePresetId={activePresetId}
                    widgetCount={widgets.length}
                    monitorCount={monitors.length}
                    highlightedGroupId={highlightedGroupId}
                    onNavigate={navigateToSection}
                    onApplyPreset={(nextOptics, name) => {
                      applyOptics(nextOptics);
                      flashStatus(t("toast.presetApplied", { name }));
                    }}
                    onSetPerfMode={handleSetPerfMode}
                    onToggleDock={(v) =>
                      commitSettings({
                        ...settingsRef.current,
                        dockEnabled: v,
                        dockHideTaskbar: v ? settingsRef.current.dockHideTaskbar : false,
                      })
                    }
                    setField={setField}
                  />
                )}

                {section === "optics" && (
                  <OpticsSection
                    lang={lang}
                    optics={optics}
                    settings={settings}
                    settingsRef={settingsRef}
                    activePresetId={activePresetId}
                    highlightedGroupId={highlightedGroupId}
                    applyOptics={applyOptics}
                    updateOpticField={updateOpticField}
                    setField={setField}
                    commitSettings={commitSettings}
                    flashStatus={flashStatus}
                  />
                )}

                {section === "dock" && (
                  <DockSection
                    lang={lang}
                    settings={settings}
                    settingsRef={settingsRef}
                    lastCommittedRef={lastCommittedRef}
                    monitors={monitors}
                    pinnedDockApps={pinnedDockApps}
                    stackPathDraft={stackPathDraft}
                    highlightedGroupId={highlightedGroupId}
                    setStackPathDraft={setStackPathDraft}
                    stackViewModeDraft={stackViewModeDraft}
                    setStackViewModeDraft={setStackViewModeDraft}
                    setDockItems={setDockItems}
                    setSettings={setSettings}
                    commitSettings={commitSettings}
                    setField={setField}
                    movePinnedApp={movePinnedApp}
                    addDockStack={addDockStack}
                    toggleStackViewMode={toggleStackViewMode}
                    removeDockStack={removeDockStack}
                    flashStatus={flashStatus}
                  />
                )}

                {section === "notch" && (
                  <NotchSection
                    lang={lang}
                    settings={settings}
                    monitors={monitors}
                    highlightedGroupId={highlightedGroupId}
                    setField={setField}
                  />
                )}

                {section === "edge" && (
                  <SideHudSection
                    lang={lang}
                    settings={settings}
                    sideHudOpen={sideHudOpen}
                    highlightedGroupId={highlightedGroupId}
                    setSideHudOpen={setSideHudOpen}
                    setField={setField}
                  />
                )}

                {section === "widgets" && (
                  <WidgetsSection
                    lang={lang}
                    widgets={widgets}
                    highlightedGroupId={highlightedGroupId}
                  />
                )}

                {section === "system" && (
                  <SystemSection
                    lang={lang}
                    settings={settings}
                    settingsRef={settingsRef}
                    lastCommittedRef={lastCommittedRef}
                    diagRefreshTimerRef={diagRefreshTimerRef}
                    importFileRef={importFileRef}
                    diag={diag}
                    memStats={memStats}
                    setMemStats={setMemStats}
                    trimming={trimming}
                    setTrimming={setTrimming}
                    brightness={brightness}
                    audio={audio}
                    appVersion={appVersion}
                    updateInfo={updateInfo}
                    setUpdateInfo={setUpdateInfo}
                    updateProgress={updateProgress}
                    setUpdateProgress={setUpdateProgress}
                    checkingUpdates={checkingUpdates}
                    setCheckingUpdates={setCheckingUpdates}
                    installingUpdate={installingUpdate}
                    setInstallingUpdate={setInstallingUpdate}
                    updateError={updateError}
                    setUpdateError={setUpdateError}
                    profileBusy={profileBusy}
                    exportingDiag={exportingDiag}
                    setExportingDiag={setExportingDiag}
                    confirmResetAll={confirmResetAll}
                    setConfirmResetAll={setConfirmResetAll}
                    confirmQuitApp={confirmQuitApp}
                    setConfirmQuitApp={setConfirmQuitApp}
                    highlightedGroupId={highlightedGroupId}
                    setSettings={setSettings}
                    setMonitors={setMonitors}
                    refreshSystemProbe={refreshSystemProbe}
                    handleExportProfile={handleExportProfile}
                    handleImportProfileFile={handleImportProfileFile}
                    applyOptics={applyOptics}
                    commitSettings={commitSettings}
                    setField={setField}
                    flashStatus={flashStatus}
                  />
                )}
              </div>
            </main>
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}
