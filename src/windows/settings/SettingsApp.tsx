import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  AppWindow,
  Cpu,
  LayoutGrid,
  Minus,
  Monitor,
  PanelRight,
  Power,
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
import { createTranslator, useResolvedLanguage } from "../../shared/i18n";
import { SETTINGS_I18N } from "../../shared/i18n/settings";
import {
  DEFAULT_APP_SETTINGS,
  applyAccentColor,
  type AppSettings,
  type DockStackConfig,
} from "../../shared/settings";
import type { DesktopWidgetConfig } from "../desktop-widget/DesktopWidgetApp";
import type { AudioStateDto, DockItemDto } from "../dock/DockApp";
import { DockSection } from "./sections/DockSection";
import { NotchSection } from "./sections/NotchSection";
import { OpticsSection } from "./sections/OpticsSection";
import { SideHudSection } from "./sections/SideHudSection";
import { SystemSection } from "./sections/SystemSection";
import { WidgetsSection } from "./sections/WidgetsSection";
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
  type UpdateCheckResultDto,
  type UpdateProgressDto,
} from "./types";

export function SettingsApp({
  initialTab,
  initialOrigin,
}: {
  initialTab: string | null;
  initialOrigin?: string | null;
}) {
  const parsedInitialOrigin = parseOrigin(initialOrigin);
  const startsFromEdge = parsedInitialOrigin === "notch" || parsedInitialOrigin === "dock";

  const [section, setSection] = useState<SettingsSection>(() => parseInitialSection(initialTab));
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
  const [appVersion, setAppVersion] = useState("2.1.0");
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResultDto | null>(null);
  const [updateProgress, setUpdateProgress] = useState<UpdateProgressDto | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const importFileRef = useRef<HTMLInputElement | null>(null);
  const [navIndicator, setNavIndicator] = useState({ top: 0, height: 0, ready: false });
  const navBtnRefs = useRef<Partial<Record<SettingsSection, HTMLButtonElement | null>>>({});

  const lang = useResolvedLanguage(settings.language);
  const t = useMemo(() => createTranslator(SETTINGS_I18N, lang), [lang]);
  const tRef = useRef(t);
  tRef.current = t;

  const originRef = useRef<SettingsOrigin>(parsedInitialOrigin);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const emergeRef = useRef({
    pW: startsFromEdge ? 0 : 1,
    vW: 0,
    pY: startsFromEdge ? 0 : 1,
    vY: 0,
    contentAlpha: startsFromEdge ? 0 : 1,
    active: false,
  });
  const emergeRafRef = useRef<number>(0);
  const emergeFallbackTimerRef = useRef<number | null>(null);

  const capsulesRef = useRef<GlassCapsule[]>([
    (() => {
      const initW = typeof window !== "undefined" ? window.innerWidth : 1020;
      const initH = typeof window !== "undefined" ? window.innerHeight : 700;
      return startsFromEdge
        ? getOriginCapsule(parsedInitialOrigin, initW, initH)
        : { x: 0, y: 0, w: initW, h: initH, radius: 10 };
    })(),
  ]);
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

  useLayoutEffect(() => {
    if (Math.min(emergeRef.current.pW, emergeRef.current.pY) < 1 && !emergeRef.current.active) {
      applyShellEmergeStyle(
        shellRef.current,
        originRef.current,
        emergeRef.current.pW,
        emergeRef.current.pY,
        emergeRef.current.contentAlpha
      );
    }
  }, []);

  const startEmergeSpring = useCallback((startP: number, nextOrigin?: SettingsOrigin) => {
    if (nextOrigin) {
      originRef.current = nextOrigin;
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
    const clampedStart = Math.max(0, Math.min(1, startP));
    const kickV = clampedStart < 1;
    const initialAlpha =
      clampedStart >= 1
        ? 1
        : clampedStart > 0.34
        ? Math.min(1, (clampedStart - 0.34) / 0.45)
        : 0;
    emergeRef.current = {
      pW: clampedStart,
      vW: kickV ? 1.8 : 0,
      pY: clampedStart,
      vY: kickV ? 3.6 : 0,
      contentAlpha: initialAlpha,
      active: true,
    };
    animatingRef.current = true;

    const applyFrame = (pW: number, pY: number, contentAlpha: number) => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      const targetR = isMaximizedRef.current ? 0 : 10;
      const from = getOriginCapsule(origin, w, h);
      const tW = Math.max(0, Math.min(1, pW));
      const tY = Math.max(0, Math.min(1, pY));
      const rawX = from.x + (0 - from.x) * tW;
      const rawW = from.w + (w - from.w) * tW;
      const rawY = from.y + (0 - from.y) * tY;
      const rawH = from.h + (h - from.h) * tY;
      const capX = Math.max(0, Math.min(w, rawX));
      const capY = Math.max(0, Math.min(h, rawY));
      const capW = Math.max(0, Math.min(w - capX, rawW));
      const capH = Math.max(0, Math.min(h - capY, rawH));
      const tR = Math.min(tW, tY);
      capsulesRef.current = [
        {
          x: capX,
          y: capY,
          w: capW,
          h: capH,
          radius: from.radius + (targetR - from.radius) * tR,
        },
      ];
      applyShellEmergeStyle(shellRef.current, origin, pW, pY, contentAlpha);
      requestRenderRef.current?.();
    };

    applyFrame(clampedStart, clampedStart, initialAlpha);

    let lastMs = performance.now();
    const yStiff = 360;
    const yDamp = 20;
    const wStiff = 310;
    const wDamp = 19;

    const step = (nowMs: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastMs) / 1000));
      lastMs = nowMs;

      const subSteps = Math.max(1, Math.ceil(dt / 0.004));
      const hStep = dt / subSteps;
      const yDampFactor = Math.exp(-yDamp * hStep);
      const wDampFactor = Math.exp(-wDamp * hStep);

      const cur = emergeRef.current;
      for (let i = 0; i < subSteps; i++) {
        cur.vY = (cur.vY + (1 - cur.pY) * yStiff * hStep) * yDampFactor;
        cur.pY += cur.vY * hStep;
        cur.vW = (cur.vW + (1 - cur.pW) * wStiff * hStep) * wDampFactor;
        cur.pW += cur.vW * hStep;
      }

      const minP = Math.min(cur.pW, cur.pY);
      if (minP > 0.34) {
        const targetAlpha = Math.min(1, (minP - 0.34) / 0.45);
        const nextAlpha =
          cur.contentAlpha + (targetAlpha - cur.contentAlpha) * Math.min(1, dt * 16);
        cur.contentAlpha = targetAlpha >= 0.999 && nextAlpha > 0.99 ? 1 : Math.min(1, nextAlpha);
      } else {
        cur.contentAlpha = 0;
      }

      if (
        Math.abs(1 - cur.pW) < 0.002 &&
        Math.abs(1 - cur.pY) < 0.002 &&
        Math.abs(cur.vW) < 0.02 &&
        Math.abs(cur.vY) < 0.02 &&
        cur.contentAlpha >= 0.999
      ) {
        emergeRef.current = {
          pW: 1,
          vW: 0,
          pY: 1,
          vY: 0,
          contentAlpha: 1,
          active: false,
        };
        capsulesRef.current = [
          {
            x: 0,
            y: 0,
            w: window.innerWidth,
            h: window.innerHeight,
            radius: isMaximizedRef.current ? 0 : 10,
          },
        ];
        if (shellRef.current) {
          shellRef.current.style.transform = "none";
          shellRef.current.style.opacity = "1";
          shellRef.current.style.willChange = "auto";
        }
        animatingRef.current = false;
        requestRenderRef.current?.();
        emergeRafRef.current = 0;
        return;
      }

      applyFrame(cur.pW, cur.pY, cur.contentAlpha);
      emergeRafRef.current = requestAnimationFrame(step);
    };

    emergeRafRef.current = requestAnimationFrame(step);
  }, []);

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
                radius: maxed ? 0 : 10,
              },
            ];
          } else if (!emergeRef.current.active) {
            capsulesRef.current = [
              getOriginCapsule(originRef.current, window.innerWidth, window.innerHeight),
            ];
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
                radius: isMaximizedRef.current ? 0 : 10,
              },
            ];
          } else if (!emergeRef.current.active) {
            capsulesRef.current = [
              getOriginCapsule(originRef.current, window.innerWidth, window.innerHeight),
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
          startEmergeSpring(curMin, originRef.current);
        }
      }, 3000);
    }

    const unlistenReveal = listen<{ origin?: string }>("settings:reveal", (ev) => {
      const rawOrigin = ev.payload?.origin;
      const nextOrigin =
        rawOrigin === "notch" || rawOrigin === "dock" || rawOrigin === "center"
          ? rawOrigin
          : originRef.current;
      const curMin = Math.min(emergeRef.current.pW, emergeRef.current.pY);
      const startP = emergeRef.current.active ? curMin : curMin >= 0.95 ? 0.78 : 0;
      startEmergeSpring(startP, nextOrigin);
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
        setSection(ev.payload as SettingsSection);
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
      if (e.key === "Escape") {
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
        void getCurrentWindow().close().catch(() => {});
      }
    };
    window.addEventListener("keydown", onKeyDown);

    return () => {
      if (statusTimerRef.current !== null) window.clearTimeout(statusTimerRef.current);
      if (opticsPersistTimerRef.current !== null) window.clearTimeout(opticsPersistTimerRef.current);
      if (settingsDebounceTimerRef.current !== null) window.clearTimeout(settingsDebounceTimerRef.current);
      if (diagRefreshTimerRef.current !== null) window.clearTimeout(diagRefreshTimerRef.current);
      if (emergeFallbackTimerRef.current !== null) {
        window.clearTimeout(emergeFallbackTimerRef.current);
        emergeFallbackTimerRef.current = null;
      }
      if (emergeRafRef.current !== 0) {
        cancelAnimationFrame(emergeRafRef.current);
        emergeRafRef.current = 0;
      }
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
      window.removeEventListener("resize", syncGlassBounds);
    };
  }, [refreshSystemProbe, startEmergeSpring]);

  useEffect(() => {
    if (section === "system") {
      refreshSystemProbe();
    }
  }, [section, refreshSystemProbe]);

  useLayoutEffect(() => {
    const btn = navBtnRefs.current[section];
    if (!btn) return;
    setNavIndicator({
      top: btn.offsetTop,
      height: btn.offsetHeight,
      ready: true,
    });
  }, [section, widgets.length, lang]);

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

  const navItems: Array<{ id: SettingsSection; label: string; icon: ReactNode }> = [
    { id: "optics", label: t("nav.optics"), icon: <Sparkles size={15} /> },
    { id: "dock", label: t("nav.dock"), icon: <AppWindow size={15} /> },
    { id: "notch", label: t("nav.notch"), icon: <Monitor size={15} /> },
    { id: "edge", label: t("nav.edge"), icon: <PanelRight size={15} /> },
    { id: "widgets", label: t("nav.widgets", { count: widgets.length }), icon: <LayoutGrid size={15} /> },
    { id: "system", label: t("nav.system"), icon: <Cpu size={15} /> },
  ];

  return (
    <div
      style={{
        position: "relative",
        width: "100vw",
        height: "100vh",
        overflow: "hidden",
        borderRadius: isMaximized ? 0 : 10,
      }}
    >
      <BackdropSurface
        windowId="settings"
        active={true}
        performanceMode={settings.performanceMode}
        powerSaver={settings.powerSaverMode}
        capsulesRef={capsulesRef}
        opticsRef={opticsRef}
        animatingRef={animatingRef}
        requestRenderRef={requestRenderRef}
      />
      <div
        ref={shellRef}
        className="settings-shell"
        style={{
          position: "relative",
          zIndex: 1,
          borderRadius: isMaximized ? 0 : 10,
          background: "transparent",
        }}
      >
        {/* Custom Draggable Title Bar */}
        <header className="settings-titlebar" data-tauri-drag-region>
          <div className="settings-brand" data-tauri-drag-region>
            <span
              className="settings-brand-dot"
              style={{
                background: "rgba(255, 255, 255, 0.85)",
                boxShadow: "0 0 10px rgba(255, 255, 255, 0.45)",
                pointerEvents: "none",
              }}
            />
            <span style={{ fontWeight: 700, fontSize: 13, letterSpacing: "-0.01em", pointerEvents: "none" }}>
              Lumina Glass
            </span>
            <span style={{ color: "rgba(255,255,255,0.42)", fontSize: 12, pointerEvents: "none" }}>·</span>
            <span style={{ color: "rgba(255,255,255,0.72)", fontSize: 12, fontWeight: 500, pointerEvents: "none" }}>
              {t("shell.subtitle")}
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

          <div className="settings-win-controls">
            <button
              type="button"
              className="settings-win-btn"
              title={t("shell.winMinimize")}
              aria-label={t("shell.winMinimizeAria")}
              onClick={() => void getCurrentWindow().minimize().catch(() => {})}
            >
              <Minus size={13} />
            </button>
            <button
              type="button"
              className="settings-win-btn"
              title={t("shell.winMaximize")}
              aria-label={t("shell.winMaximizeAria")}
              onClick={() => void getCurrentWindow().toggleMaximize().catch(() => {})}
            >
              <Square size={11} />
            </button>
            <button
              type="button"
              className="settings-win-btn close"
              title={t("shell.winClose")}
              aria-label={t("shell.winCloseAria")}
              onClick={() => void getCurrentWindow().close().catch(() => {})}
            >
              <X size={13} />
            </button>
          </div>
        </header>

        {/* Main Split Body */}
        <div className="settings-body">
          {/* Left Navigation Sidebar */}
          <aside className="settings-sidebar">
            <div style={{ position: "relative", display: "flex", flexDirection: "column", gap: 4 }}>
              <div
                className="settings-nav-indicator"
                aria-hidden="true"
                style={{
                  transform: `translateY(${navIndicator.top}px)`,
                  height: navIndicator.height,
                  opacity: navIndicator.ready ? 1 : 0,
                }}
              />
              {navItems.map((item) => (
                <button
                  key={item.id}
                  ref={(el) => {
                    navBtnRefs.current[item.id] = el;
                  }}
                  type="button"
                  className={`settings-nav-btn ${section === item.id ? "active" : ""}`}
                  style={{ position: "relative", zIndex: 1 }}
                  onClick={() => setSection(item.id)}
                >
                  <span className="settings-nav-icon">{item.icon}</span>
                  <span style={{ flex: 1, textAlign: "left" }}>{item.label}</span>
                  {item.id === "system" && updateInfo?.updateAvailable && (
                    <span
                      className="update-dot-pulse"
                      title={t("shell.updateTooltip", { version: updateInfo.latestVersion })}
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: "50%",
                        background: "var(--accent)",
                        boxShadow: "0 0 8px var(--accent-glow)",
                        flexShrink: 0,
                      }}
                    />
                  )}
                </button>
              ))}
            </div>

            <div className="settings-sidebar-footer" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.52)", lineHeight: 1.45 }}>
                {t("shell.footerNote")}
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
                      onClick={() => {
                        void invoke("quit_app").catch(() => {});
                      }}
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
                    borderColor: "rgba(248,113,113,0.3)",
                  }}
                  onClick={() => setConfirmQuitApp(true)}
                >
                  <Power size={13} /> {t("shell.quitBtn")}
                </button>
              )}
            </div>
          </aside>

          {/* Right Scrollable Content */}
          <main className="settings-content glass-scroll">
            <div key={section} className="settings-section-enter">
              {section === "optics" && (
                <OpticsSection
                  lang={lang}
                  optics={optics}
                  settings={settings}
                  settingsRef={settingsRef}
                  activePresetId={activePresetId}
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
                  setField={setField}
                />
              )}

              {section === "edge" && (
                <SideHudSection
                  lang={lang}
                  settings={settings}
                  sideHudOpen={sideHudOpen}
                  setSideHudOpen={setSideHudOpen}
                  setField={setField}
                />
              )}

              {section === "widgets" && (
                <WidgetsSection lang={lang} widgets={widgets} />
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
  );
}
