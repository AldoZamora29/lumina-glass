import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  AppWindow,
  ChevronUp,
  ExternalLink,
  FolderOpen,
  Grip,
  Leaf,
  Pin,
  PinOff,
  RefreshCw,
  Shield,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
  X,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  LiquidGlassCanvas,
  loadSavedOptics,
  saveOptics,
  type GlassCapsule,
  type GlassOptics,
} from "../../engine/LiquidGlassCanvas";
import { DEFAULT_APP_SETTINGS, applyAccentColor, type AppSettings } from "../../shared/settings";
import { ControlCenterContent } from "./ControlCenterContent";
import { LaunchpadContent } from "./LaunchpadContent";

export interface DockItemDto {
  id: string;
  name: string;
  exePath: string;
  iconDataUrl: string | null;
  pinned: boolean;
  running: boolean;
  active: boolean;
  minimized: boolean;
  windowCount: number;
  hwnds: number[];
  elevated?: boolean;
}

export interface BackgroundAppDto {
  id: string;
  name: string;
  tooltip: string;
  exePath: string;
  iconDataUrl: string | null;
  pids: number[];
  hwnds: number[];
  hasVisibleWindow: boolean;
  isTrayRegistered: boolean;
  elevated: boolean;
  isSelf: boolean;
}

export interface InstalledAppEntry {
  name: string;
  targetPath: string;
  iconDataUrl: string | null;
}

export interface SystemStatusDto {
  keyboardLayout: string;
  hasBattery: boolean;
  batteryPct: number;
  batteryCharging: boolean;
  wifiConnected: boolean;
  wifiSsid: string;
  wifiSignal: number;
  wifiQualityLabel: string;
  energySaverOn?: boolean;
}

export interface TimerStateDto {
  mode?: string;
  label?: string;
  totalSec: number;
  remainingSec: number;
  running: boolean;
  endsAtMs?: number | null;
}

export interface AudioStateDto {
  volume: number;
  muted: boolean;
}

type PanelMode = "launchpad" | "control-center" | "tray-overflow" | null;

const DEFAULT_SYS_STATUS: SystemStatusDto = {
  keyboardLayout: "ES",
  hasBattery: false,
  batteryPct: 100,
  batteryCharging: false,
  wifiConnected: false,
  wifiSsid: "",
  wifiSignal: 0,
  wifiQualityLabel: "—",
  energySaverOn: false,
};

const DEFAULT_TIMER_STATE: TimerStateDto = {
  mode: "quick",
  label: "",
  totalSec: 0,
  remainingSec: 0,
  running: false,
  endsAtMs: null,
};

interface ContextMenuState {
  item: DockItemDto;
  centerX: number;
  anchorY: number;
}

const WIN_H = 648;
const PILL_PAD_X = 12;
const DIVIDER_W = 13;
const TRAY_DIVIDER_W = 15;
const CHEVRON_W = 26;
const CHEVRON_CLUSTER_W = 33; // 1px divider + 6px gap + 26px button
const MENU_W = 186;
const LP_PROFILE_BAR_H = 48;
const LP_PROFILE_GAP = 12;
const TRAY_OVERFLOW_W = 256;
const TRAY_MENU_W = 176;
const DOCK_WAKE_STRIP_W = 220;
const DOCK_WAKE_STRIP_H = 8;
const FULL_WIDTH_PAD_X = 16;

export function DockApp() {
  const [items, setItems] = useState<DockItemDto[]>([]);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const [sysStatus, setSysStatus] = useState<SystemStatusDto>(DEFAULT_SYS_STATUS);
  const [audio, setAudio] = useState<AudioStateDto>({ volume: 0.7, muted: false });
  const [activePanel, setActivePanel] = useState<PanelMode>(null);
  const [renderedPanel, setRenderedPanel] = useState<PanelMode>(null);
  const [exitingPanel, setExitingPanel] = useState<PanelMode>(null);
  const [openSeq, setOpenSeq] = useState(0);
  const [now, setNow] = useState(() => new Date());
  const [dockBottomOccupied, setDockBottomOccupied] = useState(false);
  const [hoveredDock, setHoveredDock] = useState(false);
  const [smartHidden, setSmartHidden] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [statusHovered, setStatusHovered] = useState(false);
  const [mouseX, setMouseX] = useState<number | null>(null);
  const [bouncingId, setBouncingId] = useState<string | null>(null);
  const [installedApps, setInstalledApps] = useState<InstalledAppEntry[]>([]);
  const [loadingApps, setLoadingApps] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fsCanvasGrace, setFsCanvasGrace] = useState(false);
  const [dockFullyHidden, setDockFullyHidden] = useState(false);
  const [measuredTrayWidth, setMeasuredTrayWidth] = useState(212);
  const [timer, setTimer] = useState<TimerStateDto>(DEFAULT_TIMER_STATE);
  const [trayOverflowApps, setTrayOverflowApps] = useState<BackgroundAppDto[]>([]);
  const [loadingTrayApps, setLoadingTrayApps] = useState(false);
  const [trayCtxMenu, setTrayCtxMenu] = useState<{
    app: BackgroundAppDto;
    x: number;
    y: number;
  } | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [toastExiting, setToastExiting] = useState(false);
  const appsFetchedRef = useRef(false);
  const bounceTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const toastExitTimerRef = useRef<number | null>(null);
  const extraTimersRef = useRef<Set<number>>(new Set());

  const [winSize, setWinSize] = useState(() => ({
    w: typeof window !== "undefined" ? window.innerWidth : 980,
    h: typeof window !== "undefined" ? window.innerHeight : WIN_H,
  }));

  const baseOpticsRef = useRef<GlassOptics>(loadSavedOptics());
  const opticsRef = useRef<GlassOptics>({ ...baseOpticsRef.current });
  const capsulesRef = useRef<GlassCapsule[]>([]);
  const dockBulgeRef = useRef<[number, number, number, number]>([0, 0, 0, 0]);
  const musicReactiveRef = useRef<[number, number, number, number]>([0, 0, 0, 0]);
  const musicTargetRef = useRef({ level: 0, beat: 0 });
  const musicPhaseRef = useRef(0);
  const animatingRef = useRef(true);
  const requestRenderRef = useRef<(() => void) | null>(null);
  const wakeDockLoopRef = useRef<() => void>(() => {});
  const capMorphRef = useRef({
    w: 0,
    h: 0,
    r: 0,
    y: 0,
    vw: 0,
    vh: 0,
    vr: 0,
    vy: 0,
    initialized: false,
  });
  const smartHideTimerRef = useRef<number | null>(null);
  const lastRoiKeyRef = useRef<string | null>(null);
  const lastBackdropActiveRef = useRef<boolean | null>(null);
  const metaTapRef = useRef(false);
  const prevFullscreenRef = useRef(false);
  const pillRef = useRef<HTMLDivElement | null>(null);
  const statusClusterRef = useRef<HTMLButtonElement | null>(null);
  const iconRefs = useRef<Array<HTMLDivElement | null>>([]);
  const launchpadShellRef = useRef<HTMLDivElement | null>(null);
  const ccShellRef = useRef<HTMLDivElement | null>(null);
  const trayOverflowShellRef = useRef<HTMLDivElement | null>(null);
  const lastReportedPillWRef = useRef(0);
  const lastMagSyncMsRef = useRef(0);

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const dockBottomOccupiedRef = useRef(dockBottomOccupied);
  dockBottomOccupiedRef.current = dockBottomOccupied;
  const hoveredDockRef = useRef(hoveredDock);
  hoveredDockRef.current = hoveredDock;
  const smartHiddenRef = useRef(smartHidden);
  smartHiddenRef.current = smartHidden;
  const dockFullyHiddenRef = useRef(dockFullyHidden);
  dockFullyHiddenRef.current = dockFullyHidden;
  const isFullscreenRef = useRef(isFullscreen);
  isFullscreenRef.current = isFullscreen;
  const fsCanvasGraceRef = useRef(fsCanvasGrace);
  fsCanvasGraceRef.current = fsCanvasGrace;
  const activePanelRef = useRef<PanelMode>(activePanel);
  activePanelRef.current = activePanel;
  const renderedPanelRef = useRef<PanelMode>(renderedPanel);
  renderedPanelRef.current = renderedPanel;
  const exitingPanelRef = useRef<PanelMode>(exitingPanel);
  exitingPanelRef.current = exitingPanel;
  const openSeqRef = useRef(openSeq);
  openSeqRef.current = openSeq;
  const contextMenuRef = useRef(contextMenu);
  contextMenuRef.current = contextMenu;
  const mouseXRef = useRef(mouseX);
  mouseXRef.current = mouseX;

  const clearSmartHideTimer = useCallback(() => {
    if (smartHideTimerRef.current !== null) {
      window.clearTimeout(smartHideTimerRef.current);
      smartHideTimerRef.current = null;
    }
  }, []);

  const morphRef = useRef({
    x: 0,
    y: 0,
    w: 0,
    h: 0,
    r: 24,
    vx: 0,
    vy: 0,
    vw: 0,
    vh: 0,
    vr: 0,
    lpSplit: 0,
    vLpSplit: 0,
    phase: "closed" as "closed" | "opening" | "morphing" | "closing",
    enterAlpha: 0,
    exitAlpha: 0,
    lastTarget: null as PanelMode,
    lastSeq: 0,
    fromX: 0,
    fromY: 0,
    pW: 0,
    vW: 0,
    pY: 0,
    vY: 0,
    contentAlpha: 0,
    morphElapsed: 0,
  });

  useEffect(() => {
    const onResize = () => {
      setWinSize({ w: window.innerWidth, h: window.innerHeight });
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const setDockBackdropActive = useCallback((active: boolean) => {
    if (lastBackdropActiveRef.current === active) return;
    lastBackdropActiveRef.current = active;
    void invoke("set_backdrop_active", { windowId: "dock", active }).catch(() => {});
  }, []);

  const refreshSystemStatus = useCallback(() => {
    invoke<SystemStatusDto>("get_system_status").then(setSysStatus).catch(() => {});
  }, []);

  useEffect(() => {
    const wasFs = prevFullscreenRef.current;
    prevFullscreenRef.current = isFullscreen;
    if (isFullscreen && !wasFs) {
      setFsCanvasGrace(true);
      fsCanvasGraceRef.current = true;
      wakeDockLoopRef.current();
      const tid = window.setTimeout(() => {
        setFsCanvasGrace(false);
        fsCanvasGraceRef.current = false;
        capsulesRef.current = [];
        setDockBackdropActive(false);
      }, 220);
      return () => window.clearTimeout(tid);
    }
    if (!isFullscreen && wasFs) {
      setFsCanvasGrace(false);
      fsCanvasGraceRef.current = false;
      capMorphRef.current.y = winSize.h + 32;
      capMorphRef.current.vy = 0;
      dockFullyHiddenRef.current = false;
      setDockFullyHidden(false);
      setDockBackdropActive(true);
      wakeDockLoopRef.current();
    }
  }, [isFullscreen, setDockBackdropActive, winSize.h]);

  useEffect(() => {
    if (activePanel !== "launchpad") {
      metaTapRef.current = false;
    }
  }, [activePanel]);

  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    const timers = extraTimersRef.current;
    return () => {
      if (bounceTimerRef.current !== null) {
        window.clearTimeout(bounceTimerRef.current);
        bounceTimerRef.current = null;
      }
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      if (toastExitTimerRef.current !== null) {
        window.clearTimeout(toastExitTimerRef.current);
        toastExitTimerRef.current = null;
      }
      timers.forEach((tid) => window.clearTimeout(tid));
      timers.clear();
    };
  }, []);

  const showToast = useCallback((err: unknown) => {
    const text =
      typeof err === "string"
        ? err.trim()
        : err instanceof Error
        ? err.message.trim()
        : String(err ?? "").trim();
    if (!text) return;
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    if (toastExitTimerRef.current !== null) {
      window.clearTimeout(toastExitTimerRef.current);
      toastExitTimerRef.current = null;
    }
    setToastExiting(false);
    setToastMsg(text);
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToastExiting(true);
      toastExitTimerRef.current = window.setTimeout(() => {
        toastExitTimerRef.current = null;
        setToastMsg(null);
        setToastExiting(false);
      }, 180);
    }, 2620);
  }, []);

  const fetchTrayOverflowApps = useCallback(() => {
    setLoadingTrayApps(true);
    invoke<BackgroundAppDto[]>("get_background_tray_apps")
      .then(setTrayOverflowApps)
      .catch(() => {})
      .finally(() => setLoadingTrayApps(false));
  }, []);

  const scheduleTrayRefresh = useCallback(() => {
    fetchTrayOverflowApps();
    for (const delay of [350, 900]) {
      const tid = window.setTimeout(() => {
        extraTimersRef.current.delete(tid);
        if (activePanelRef.current === "tray-overflow") {
          fetchTrayOverflowApps();
        }
      }, delay);
      extraTimersRef.current.add(tid);
    }
  }, [fetchTrayOverflowApps]);

  const trayCtxOpen = trayCtxMenu !== null;
  useEffect(() => {
    if (activePanel !== "tray-overflow") {
      setTrayCtxMenu(null);
      return;
    }
    if (trayCtxOpen) {
      return;
    }
    fetchTrayOverflowApps();
    const id = window.setInterval(fetchTrayOverflowApps, 2500);
    return () => window.clearInterval(id);
  }, [activePanel, trayCtxOpen, fetchTrayOverflowApps]);

  const selectTimerMinutes = useCallback((mins: number) => {
    const seconds = Math.max(0, Math.round(mins * 60));
    void invoke<TimerStateDto>("timer_start_quick", {
      seconds,
      label: `${mins} min`,
    })
      .then((next) => {
        if (next && typeof next.totalSec === "number") {
          setTimer(next);
        }
      })
      .catch(() => {});
  }, []);

  const toggleTimer = useCallback(() => {
    void invoke<TimerStateDto>("timer_toggle")
      .then((next) => {
        if (next && typeof next.totalSec === "number") {
          setTimer(next);
        }
      })
      .catch(() => {});
  }, []);

  const resetTimer = useCallback(() => {
    void invoke<TimerStateDto>("timer_reset")
      .then((next) => {
        if (next && typeof next.totalSec === "number") {
          setTimer(next);
        }
      })
      .catch(() => {});
  }, []);

  const closePanel = useCallback(() => {
    setTrayCtxMenu(null);
    const wasOpen = activePanelRef.current !== null;
    activePanelRef.current = null;
    setActivePanel(null);
    if (wasOpen) {
      void invoke("set_dock_panel_active", { active: false }).catch(() => {});
      void invoke("set_dock_panel_hit_rect", { rect: null }).catch(() => {});
    }
  }, []);

  const ensureInstalledAppsLoaded = useCallback(() => {
    if (appsFetchedRef.current) return;
    appsFetchedRef.current = true;
    setLoadingApps(true);
    invoke<InstalledAppEntry[]>("get_installed_apps", { forceRefresh: false })
      .then(setInstalledApps)
      .catch(() => {
        appsFetchedRef.current = false;
      })
      .finally(() => setLoadingApps(false));
  }, []);

  const refreshInstalledApps = useCallback(() => {
    appsFetchedRef.current = true;
    setLoadingApps(true);
    invoke<InstalledAppEntry[]>("get_installed_apps", { forceRefresh: true })
      .then(setInstalledApps)
      .catch(() => {
        appsFetchedRef.current = false;
      })
      .finally(() => setLoadingApps(false));
  }, []);

  const sendBackdropRoi = useCallback((roi: [number, number, number, number] | null) => {
    const key = roi === null ? "full" : `${roi[0]},${roi[1]},${roi[2]},${roi[3]}`;
    if (lastRoiKeyRef.current === key) return;
    lastRoiKeyRef.current = key;
    void invoke("set_backdrop_roi", { windowId: "dock", roi }).catch(() => {});
  }, []);

  useEffect(() => {
    if (activePanel !== null || !settings.powerSaverMode) return;
    const evictTimer = window.setTimeout(() => {
      if (activePanelRef.current === null && settingsRef.current.powerSaverMode) {
        setInstalledApps([]);
        appsFetchedRef.current = false;
        void invoke("clear_installed_apps_cache").catch(() => {});
      }
    }, 30_000);
    return () => window.clearTimeout(evictTimer);
  }, [activePanel, settings.powerSaverMode]);

  const openPanel = useCallback(
    (mode: Exclude<PanelMode, null>) => {
      clearSmartHideTimer();
      smartHiddenRef.current = false;
      setSmartHidden(false);
      dockFullyHiddenRef.current = false;
      setDockFullyHidden(false);
      setDockBackdropActive(true);
      if (mode === "launchpad") {
        ensureInstalledAppsLoaded();
      }
      setTrayCtxMenu(null);
      setContextMenu(null);

      const prev = activePanelRef.current;
      const curRendered = renderedPanelRef.current;
      const mp = morphRef.current;
      const nextSeq = openSeqRef.current + 1;
      const shouldMorph =
        (prev !== null && prev !== mode) ||
        (prev === null &&
          curRendered !== null &&
          curRendered !== mode &&
          mp.phase === "closing" &&
          mp.w > 24 &&
          mp.h > 24);

      if (shouldMorph) {
        const exitMode = prev !== null && prev !== mode ? prev : curRendered!;
        exitingPanelRef.current = exitMode;
        setExitingPanel(exitMode);
        mp.phase = "morphing";
        mp.fromX = mp.x + mp.w * 0.5;
        mp.fromY = mp.y + mp.h * 0.5;
        mp.exitAlpha = 1;
        mp.enterAlpha = 0;
        mp.morphElapsed = 0;
        mp.lastTarget = mode;
        mp.lastSeq = nextSeq;
      } else {
        exitingPanelRef.current = null;
        setExitingPanel(null);
        sendBackdropRoi(null);
      }

      activePanelRef.current = mode;
      renderedPanelRef.current = mode;
      openSeqRef.current = nextSeq;
      setActivePanel(mode);
      setRenderedPanel(mode);
      setOpenSeq(nextSeq);
      wakeDockLoopRef.current();
      void invoke("set_dock_panel_active", { active: true }).catch(() => {});
    },
    [clearSmartHideTimer, ensureInstalledAppsLoaded, sendBackdropRoi, setDockBackdropActive]
  );

  const togglePanel = useCallback(
    (mode: Exclude<PanelMode, null>) => {
      if (activePanelRef.current === mode) {
        closePanel();
      } else {
        openPanel(mode);
      }
    },
    [closePanel, openPanel]
  );

  useEffect(() => {
    let cancelled = false;
    let dockItemsHydrated = false;
    let bottomOccupiedEventReceived = false;
    let dockRetryTimer: number | null = null;
    let settingsRetryTimer: number | null = null;
    const retryTimers = new Set<number>();

    // Register all event listeners before initial invoke hydration so no startup event is missed.
    const unlistenDock = listen<DockItemDto[]>("dock:changed", (ev) => {
      if (cancelled) return;
      setItems(ev.payload);
      if (ev.payload.length > 0) {
        dockItemsHydrated = true;
        if (dockRetryTimer !== null) {
          window.clearTimeout(dockRetryTimer);
          dockRetryTimer = null;
        }
      }
    });
    const unlistenSys = listen<SystemStatusDto>("sys-status:changed", (ev) =>
      setSysStatus(ev.payload)
    );
    const unlistenAudio = listen<AudioStateDto>("audio:changed", (ev) => setAudio(ev.payload));
    const unlistenTimer = listen<TimerStateDto>("timer:changed", (ev) => {
      if (ev.payload && typeof ev.payload.totalSec === "number") {
        setTimer(ev.payload);
      }
    });
    const unlistenTogglePanel = listen<string>("dock:toggle-panel", (ev) => {
      if (
        ev.payload === "launchpad" ||
        ev.payload === "control-center" ||
        ev.payload === "tray-overflow"
      ) {
        togglePanel(ev.payload);
      }
    });
    const unlistenClosePanel = listen("dock:close-panel", () => {
      closePanel();
    });
    const unlistenSettings = listen<AppSettings>("settings:changed", (ev) => {
      setSettings(ev.payload);
      applyAccentColor(ev.payload.accentColor);
      if (ev.payload.glassOptics) {
        baseOpticsRef.current = ev.payload.glassOptics;
        opticsRef.current = { ...ev.payload.glassOptics };
        saveOptics(ev.payload.glassOptics);
      }
      if (!ev.payload.dockEnabled) {
        clearSmartHideTimer();
        smartHiddenRef.current = false;
        setSmartHidden(false);
        setContextMenu(null);
        closePanel();
      } else if (ev.payload.dockDisplayMode !== "smart") {
        clearSmartHideTimer();
        smartHiddenRef.current = false;
        setSmartHidden(false);
      }
    });
    const unlistenBottomOccupied = listen<boolean>("dock:bottom-occupied", (ev) => {
      if (cancelled) return;
      bottomOccupiedEventReceived = true;
      const occupied = Boolean(ev.payload);
      setDockBottomOccupied(occupied);
      if (!occupied) {
        clearSmartHideTimer();
        smartHiddenRef.current = false;
        setSmartHidden(false);
      }
    });
    const unlistenCursorLeft = listen("dock:cursor-left", () => {
      if (cancelled) return;
      hoveredDockRef.current = false;
      setHoveredDock(false);
      setMouseX(null);
      setHoveredIdx(null);
      setStatusHovered(false);
    });
    const unlistenFullscreen = listen<boolean>("overlay:fullscreen", (ev) => {
      setIsFullscreen(ev.payload);
    });
    const unlistenOptics = listen<GlassOptics>("glass:optics", (ev) => {
      baseOpticsRef.current = ev.payload;
      opticsRef.current = { ...ev.payload };
      saveOptics(ev.payload);
      wakeDockLoopRef.current();
    });
    const unlistenAudioReactive = listen<{
      level: number;
      beat: number;
      left: number;
      right: number;
    }>("audio:reactive", (ev) => {
      if (cancelled || !ev.payload) return;
      if (!settingsRef.current.musicReactiveGlass) return;
      musicTargetRef.current.level = Math.max(0, Math.min(1, ev.payload.level || 0));
      musicTargetRef.current.beat = Math.max(0, Math.min(1, ev.payload.beat || 0));
      wakeDockLoopRef.current();
    });
    const unlistenReposition = listen("dock:reposition", () => {
      setWinSize({ w: window.innerWidth, h: window.innerHeight });
      syncHitRectsToRustRef.current(currentPillWRef.current);
      wakeDockLoopRef.current();
    });
    const unlistenDrop = getCurrentWebview().onDragDropEvent((ev) => {
      if (ev.payload.type === "drop" && ev.payload.paths.length > 0) {
        for (const p of ev.payload.paths) {
          const low = p.toLowerCase();
          if (low.endsWith(".exe") || low.endsWith(".lnk")) {
            void invoke<DockItemDto[]>("dock_pin_item", { path: p, name: null })
              .then(setItems)
              .catch(() => {});
          }
        }
      }
    });

    const invokeRetryDelays = [100, 300, 700];
    const invokeWithRetry = <T,>(cmd: string, onSuccess: (val: T) => void, attempt = 0) => {
      invoke<T>(cmd)
        .then((val) => {
          if (cancelled) return;
          onSuccess(val);
        })
        .catch(() => {
          if (cancelled || attempt >= invokeRetryDelays.length) return;
          const timerId = window.setTimeout(() => {
            retryTimers.delete(timerId);
            if (cancelled) return;
            invokeWithRetry<T>(cmd, onSuccess, attempt + 1);
          }, invokeRetryDelays[attempt]);
          retryTimers.add(timerId);
        });
    };

    const dockRetryDelays = [80, 180, 350, 700, 1200, 2000];
    const scheduleDockRetry = (attempt: number) => {
      if (cancelled || dockItemsHydrated || attempt >= dockRetryDelays.length) return;
      if (dockRetryTimer !== null) {
        window.clearTimeout(dockRetryTimer);
      }
      dockRetryTimer = window.setTimeout(() => {
        dockRetryTimer = null;
        if (cancelled || dockItemsHydrated) return;
        hydrateDockItems(attempt + 1);
      }, dockRetryDelays[attempt]);
    };
    const hydrateDockItems = (attempt: number) => {
      invoke<DockItemDto[]>("get_dock_items")
        .then((list) => {
          if (cancelled) return;
          if (list.length > 0) {
            if (!dockItemsHydrated) {
              dockItemsHydrated = true;
              setItems(list);
            }
            return;
          }
          scheduleDockRetry(attempt);
        })
        .catch(() => {
          scheduleDockRetry(attempt);
        });
    };
    hydrateDockItems(0);

    invokeWithRetry<SystemStatusDto>("get_system_status", setSysStatus);
    invokeWithRetry<AudioStateDto>("get_audio_state", setAudio);
    invokeWithRetry<TimerStateDto>("get_timer_state", (st) => {
      if (st && typeof st.totalSec === "number") {
        setTimer(st);
      }
    });
    invokeWithRetry<boolean>("get_dock_bottom_occupied", (occupied) => {
      if (bottomOccupiedEventReceived) return;
      setDockBottomOccupied(Boolean(occupied));
    });

    const settingsRetryDelays = [60, 120, 250, 400, 600];
    const hydrateSettings = (attempt: number) => {
      invoke<AppSettings>("get_app_settings")
        .then((s) => {
          if (cancelled) return;
          setSettings(s);
          applyAccentColor(s.accentColor);
          if (s.dockDisplayMode !== "smart") {
            clearSmartHideTimer();
            smartHiddenRef.current = false;
            setSmartHidden(false);
          }
          const nextOptics = s.glassOptics ?? loadSavedOptics();
          baseOpticsRef.current = nextOptics;
          opticsRef.current = { ...nextOptics };
          if (s.glassOptics) {
            saveOptics(s.glassOptics);
          }
        })
        .catch(() => {
          if (cancelled || attempt >= settingsRetryDelays.length) return;
          settingsRetryTimer = window.setTimeout(() => {
            settingsRetryTimer = null;
            if (cancelled) return;
            hydrateSettings(attempt + 1);
          }, settingsRetryDelays[attempt]);
        });
    };
    hydrateSettings(0);

    return () => {
      cancelled = true;
      clearSmartHideTimer();
      if (dockRetryTimer !== null) {
        window.clearTimeout(dockRetryTimer);
        dockRetryTimer = null;
      }
      if (settingsRetryTimer !== null) {
        window.clearTimeout(settingsRetryTimer);
        settingsRetryTimer = null;
      }
      for (const timerId of retryTimers) {
        window.clearTimeout(timerId);
      }
      retryTimers.clear();
      void unlistenDock.then((f) => f());
      void unlistenSys.then((f) => f());
      void unlistenAudio.then((f) => f());
      void unlistenTimer.then((f) => f());
      void unlistenTogglePanel.then((f) => f());
      void unlistenClosePanel.then((f) => f());
      void unlistenSettings.then((f) => f());
      void unlistenBottomOccupied.then((f) => f());
      void unlistenCursorLeft.then((f) => f());
      void unlistenFullscreen.then((f) => f());
      void unlistenOptics.then((f) => f());
      void unlistenAudioReactive.then((f) => f());
      void unlistenReposition.then((f) => f());
      void unlistenDrop.then((f) => f());
    };
  }, [clearSmartHideTimer, togglePanel, closePanel]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (activePanelRef.current && (e.key === "Meta" || e.key === "OS")) {
        e.preventDefault();
        if (activePanelRef.current === "launchpad" && !e.repeat) {
          metaTapRef.current = true;
        }
      } else if (metaTapRef.current) {
        metaTapRef.current = false;
      }
      if (e.key === "Escape") {
        metaTapRef.current = false;
        setContextMenu(null);
        setTrayCtxMenu(null);
        if (activePanelRef.current) {
          closePanel();
        }
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Meta" || e.key === "OS") {
        const shouldClose = metaTapRef.current && activePanelRef.current === "launchpad";
        metaTapRef.current = false;
        if (shouldClose) {
          e.preventDefault();
          closePanel();
        }
      }
    };
    const onBlur = () => {
      metaTapRef.current = false;
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [closePanel]);

  const pinnedItems = useMemo(() => items.filter((i) => i.pinned), [items]);
  const runningUnpinned = useMemo(() => items.filter((i) => !i.pinned), [items]);

  const orderedEntries = useMemo(() => {
    type Slot =
      | { kind: "launcher"; dividerBefore: boolean }
      | { kind: "app"; item: DockItemDto; dividerBefore: boolean };

    const slots: Slot[] = [{ kind: "launcher", dividerBefore: false }];
    pinnedItems.forEach((item) => {
      slots.push({ kind: "app", item, dividerBefore: false });
    });
    runningUnpinned.forEach((item, idx) => {
      slots.push({
        kind: "app",
        item,
        dividerBefore: idx === 0 && pinnedItems.length > 0,
      });
    });
    return slots;
  }, [pinnedItems, runningUnpinned]);

  useLayoutEffect(() => {
    const el = statusClusterRef.current;
    if (!settings.dockShowStatusTray || !el) return;
    const measure = () => {
      const w = Math.max(168, Math.ceil(el.offsetWidth));
      setMeasuredTrayWidth((prev) => (prev === w ? prev : w));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [settings.dockShowStatusTray, settings.dockClock24h, sysStatus, timer.running]);

  const dockStyle = settings.dockVisualStyle ?? "floating";
  const isNotchStyle = dockStyle === "notch";
  const isFullWidth = dockStyle === "full-width";
  const filletPad = isNotchStyle ? 14 : 0;

  const trayWidth = settings.dockShowStatusTray ? measuredTrayWidth : 0;
  const trayDividerWidth = settings.dockShowStatusTray ? TRAY_DIVIDER_W : 0;
  const baseSize = Math.max(36, Math.min(64, settings.dockIconSize || 46));
  const gap = 7;
  const chevronExtraW = gap + CHEVRON_CLUSTER_W;
  const dividerCount = orderedEntries.filter((e) => e.dividerBefore).length;
  const slotCount = orderedEntries.length;
  const appSlotCount = Math.max(0, slotCount - 1);
  const maxSafeWidth = Math.max(320, winSize.w - 24);
  const availableForIcons =
    maxSafeWidth -
    (isFullWidth ? FULL_WIDTH_PAD_X * 2 + 24 : PILL_PAD_X * 2) -
    chevronExtraW -
    trayDividerWidth -
    trayWidth -
    dividerCount * DIVIDER_W -
    Math.max(0, slotCount - 1) * gap;
  const effectiveBaseSize = Math.max(
    28,
    Math.min(baseSize, Math.floor(availableForIcons / Math.max(1, slotCount)))
  );
  const pillH = effectiveBaseSize + 18;
  const pillR = isFullWidth ? 0 : isNotchStyle ? 20 : pillH / 2;
  const bottomMargin =
    isNotchStyle || isFullWidth ? 0 : Math.max(0, Math.min(32, settings.dockBottomMargin ?? 10));
  const pillY = winSize.h - bottomMargin - pillH;

  const staticIconsW =
    slotCount * effectiveBaseSize +
    Math.max(0, slotCount - 1) * gap +
    dividerCount * DIVIDER_W;
  const staticAppsW =
    appSlotCount * effectiveBaseSize +
    Math.max(0, appSlotCount - 1) * gap +
    dividerCount * DIVIDER_W;
  const staticPillW = isFullWidth
    ? winSize.w
    : PILL_PAD_X * 2 + staticIconsW + chevronExtraW + trayDividerWidth + trayWidth;
  const staticPillX = isFullWidth ? 0 : (winSize.w - staticPillW) / 2;

  const currentPillWRef = useRef(staticPillW);
  const currentPillXRef = useRef(staticPillX);
  const trayAppCount = trayOverflowApps.length;

  const panelGeometry = useCallback(
    (mode: Exclude<PanelMode, null>, pillXPos: number, pillWPos: number) => {
      if (mode === "control-center") {
        const tw = Math.min(364, Math.max(300, winSize.w - 24));
        const th = Math.min(466, Math.max(340, winSize.h - pillH - 36));
        const tx = Math.round(
          Math.max(12, Math.min(winSize.w - tw - 12, pillXPos + pillWPos - tw))
        );
        const ty = Math.round(Math.max(10, pillY - 14 - th));
        const ax = pillXPos + pillWPos - Math.max(58, trayWidth * 0.45);
        const ay = pillY + pillH * 0.48;
        return { tw, th, tx, ty, ax, ay };
      } else if (mode === "tray-overflow") {
        const tw = Math.min(TRAY_OVERFLOW_W, Math.max(200, winSize.w - 24));
        const rows = Math.max(1, Math.ceil(trayAppCount / 4));
        const rawH = 44 + 12 + rows * 46 + Math.max(0, rows - 1) * 8;
        const th = Math.max(128, Math.min(288, rawH));
        const rightEdge = isFullWidth ? winSize.w - FULL_WIDTH_PAD_X : pillXPos + pillWPos;
        const ax = rightEdge - trayDividerWidth - trayWidth - CHEVRON_W * 0.5 - 3;
        const tx = Math.round(Math.max(12, Math.min(winSize.w - tw - 12, ax - tw * 0.5)));
        const ty = Math.round(Math.max(10, pillY - 14 - th));
        const ay = pillY + pillH * 0.48;
        return { tw, th, tx, ty, ax, ay };
      } else {
        const tw = Math.min(848, winSize.w - 32);
        const th = Math.min(488, Math.max(360, winSize.h - pillH - 38));
        const tx = Math.round((winSize.w - tw) * 0.5);
        const ty = Math.round(Math.max(10, pillY - 14 - th));
        const ax = isFullWidth
          ? FULL_WIDTH_PAD_X + effectiveBaseSize * 0.5
          : pillXPos + PILL_PAD_X + effectiveBaseSize * 0.5;
        const ay = pillY + pillH * 0.48;
        return { tw, th, tx, ty, ax, ay };
      }
    },
    [
      winSize.w,
      winSize.h,
      pillH,
      pillY,
      trayWidth,
      trayDividerWidth,
      effectiveBaseSize,
      trayAppCount,
      isFullWidth,
    ]
  );

  const lpGeom = useMemo(
    () => panelGeometry("launchpad", staticPillX, staticPillW),
    [panelGeometry, staticPillX, staticPillW]
  );
  const ccGeom = useMemo(
    () => panelGeometry("control-center", staticPillX, staticPillW),
    [panelGeometry, staticPillX, staticPillW]
  );
  const trayGeom = useMemo(
    () => panelGeometry("tray-overflow", staticPillX, staticPillW),
    [panelGeometry, staticPillX, staticPillW]
  );

  const isSmartMode = settings.dockDisplayMode === "smart";

  // Smart ("Inteligente") mode auto-hide state machine (slides off bottom edge with no peek notch)
  useEffect(() => {
    clearSmartHideTimer();
    if (
      !isSmartMode ||
      !dockBottomOccupied ||
      hoveredDock ||
      activePanel !== null ||
      contextMenu !== null ||
      isFullscreen
    ) {
      smartHiddenRef.current = false;
      setSmartHidden(false);
      if (!isFullscreen) {
        dockFullyHiddenRef.current = false;
        setDockFullyHidden(false);
        setDockBackdropActive(true);
      }
      return;
    }
    const delay = Math.max(300, Math.min(15000, settings.dockSmartHideDelayMs || 1500));
    smartHideTimerRef.current = window.setTimeout(() => {
      smartHideTimerRef.current = null;
      if (
        settingsRef.current.dockDisplayMode === "smart" &&
        dockBottomOccupiedRef.current &&
        !hoveredDockRef.current &&
        activePanelRef.current === null &&
        contextMenuRef.current === null &&
        !isFullscreenRef.current
      ) {
        setMouseX(null);
        setHoveredIdx(null);
        setStatusHovered(false);
        smartHiddenRef.current = true;
        setSmartHidden(true);
      }
    }, delay);
    return clearSmartHideTimer;
  }, [
    isSmartMode,
    settings.dockSmartHideDelayMs,
    dockBottomOccupied,
    hoveredDock,
    activePanel,
    contextMenu,
    isFullscreen,
    clearSmartHideTimer,
    setDockBackdropActive,
  ]);

  // Report dock pill hit-rect + active panel hit-rect cleanly to Rust
  const sendPillHitRect = useCallback(
    (pillW: number) => {
      if (
        smartHiddenRef.current &&
        activePanelRef.current === null &&
        contextMenuRef.current === null
      ) {
        const wakeW = isFullWidth ? winSize.w : DOCK_WAKE_STRIP_W;
        const wakeX = isFullWidth ? 0 : (winSize.w - wakeW) / 2;
        const wakeY = winSize.h - DOCK_WAKE_STRIP_H;
        lastReportedPillWRef.current = wakeW;
        void invoke("set_dock_hit_rect", {
          x: wakeX,
          y: wakeY,
          w: wakeW,
          h: DOCK_WAKE_STRIP_H,
        }).catch(() => {});
        return;
      }

      const pillX = isFullWidth ? 0 : (winSize.w - pillW) / 2;
      const maxScalePref = Math.max(
        1.05,
        Math.min(1.8, settingsRef.current.dockMagnificationScale || 1.48)
      );
      const magHeadroom =
        settingsRef.current.dockMagnification && mouseXRef.current !== null
          ? Math.ceil((maxScalePref - 1.0) * effectiveBaseSize * 1.1 + 20)
          : 0;

      let minX = isFullWidth ? 0 : Math.max(0, pillX - filletPad);
      let minY = Math.max(0, pillY - magHeadroom);
      let maxX = isFullWidth ? winSize.w : Math.min(winSize.w, pillX + pillW + filletPad);
      let maxY = pillY + pillH;

      const cm = contextMenuRef.current;
      if (cm) {
        const menuH = computeMenuHeight(cm.item);
        const mx = Math.max(8, Math.min(winSize.w - MENU_W - 8, cm.centerX - MENU_W / 2));
        const my = Math.max(8, cm.anchorY - menuH - 10);
        minX = Math.min(minX, mx);
        minY = Math.min(minY, my);
        maxX = Math.max(maxX, mx + MENU_W);
        maxY = Math.max(maxY, my + menuH);
      }

      lastReportedPillWRef.current = pillW;
      void invoke("set_dock_hit_rect", {
        x: minX,
        y: minY,
        w: Math.max(40, maxX - minX),
        h: Math.max(40, maxY - minY),
      }).catch(() => {});
    },
    [winSize.w, winSize.h, pillY, pillH, isFullWidth, filletPad, effectiveBaseSize]
  );

  const sendPillHitRectRef = useRef(sendPillHitRect);
  sendPillHitRectRef.current = sendPillHitRect;

  const syncHitRectsToRust = useCallback(
    (pillW: number) => {
      const pillX = isFullWidth ? 0 : (winSize.w - pillW) / 2;
      sendPillHitRect(pillW);

      if (activePanel) {
        const g = panelGeometry(activePanel, pillX, isFullWidth ? winSize.w : pillW);
        let rectX = g.tx;
        let rectY = g.ty;
        let rectMaxX = g.tx + g.tw;
        let rectMaxY = g.ty + g.th;
        if (trayCtxMenu !== null && renderedPanel === "tray-overflow" && activePanel === "tray-overflow") {
          const menuH = computeTrayMenuHeight(trayCtxMenu.app);
          const menuAbsX = g.tx + trayCtxMenu.x;
          const menuAbsY = g.ty + trayCtxMenu.y;
          const pad = 6;
          rectX = Math.min(rectX, menuAbsX - pad);
          rectY = Math.min(rectY, menuAbsY - pad);
          rectMaxX = Math.max(rectMaxX, menuAbsX + TRAY_MENU_W + pad);
          rectMaxY = Math.max(rectMaxY, menuAbsY + menuH + pad);
        }
        void invoke("set_dock_panel_hit_rect", {
          rect: [rectX, rectY, Math.max(1, rectMaxX - rectX), Math.max(1, rectMaxY - rectY)],
        }).catch(() => {});
      } else {
        void invoke("set_dock_panel_hit_rect", { rect: null }).catch(() => {});
      }
    },
    [winSize.w, activePanel, renderedPanel, trayCtxMenu, panelGeometry, sendPillHitRect, isFullWidth]
  );

  const syncHitRectsToRustRef = useRef(syncHitRectsToRust);
  syncHitRectsToRustRef.current = syncHitRectsToRust;

  const isHoveringIcon = hoveredIdx !== null;
  useEffect(() => {
    syncHitRectsToRust(currentPillWRef.current);
  }, [
    syncHitRectsToRust,
    slotCount,
    effectiveBaseSize,
    trayWidth,
    settings,
    contextMenu,
    trayCtxMenu,
    renderedPanel,
    smartHidden,
    isHoveringIcon,
  ]);

  const sendNormalDockRoi = useCallback(() => {
    const roiX = isFullWidth
      ? 0
      : Math.max(0, Math.floor((winSize.w - staticPillW) / 2 - 80 - filletPad));
    const roiY = Math.max(0, Math.floor(pillY - 56));
    const roiW = isFullWidth
      ? winSize.w
      : Math.min(winSize.w - roiX, Math.ceil(staticPillW + 160 + filletPad * 2));
    const roiH = Math.max(1, winSize.h - roiY);
    sendBackdropRoi([roiX, roiY, roiW, roiH]);
  }, [winSize.w, winSize.h, staticPillW, pillY, sendBackdropRoi, isFullWidth, filletPad]);

  useEffect(() => {
    if (activePanel !== null || renderedPanel !== null || contextMenu !== null) {
      sendBackdropRoi(null);
      return;
    }
    if (!smartHidden && !isFullscreen) {
      setDockBackdropActive(true);
      sendNormalDockRoi();
    }
  }, [
    activePanel,
    renderedPanel,
    contextMenu,
    smartHidden,
    isFullscreen,
    sendBackdropRoi,
    sendNormalDockRoi,
    setDockBackdropActive,
  ]);

  const scalesRef = useRef<number[]>([]);
  useEffect(() => {
    scalesRef.current = new Array(slotCount).fill(1);
  }, [slotCount]);

  useEffect(() => {
    let rafId = 0;
    let disposed = false;
    let lastMs = performance.now();

    const tick = (nowMs: number) => {
      if (disposed) return;
      const dt = Math.min(0.025, Math.max(0.001, (nowMs - lastMs) / 1000));
      lastMs = nowMs;

      const targetPanel = activePanelRef.current;
      const speed = Math.max(0.6, Math.min(1.6, settingsRef.current.animationSpeed || 1));
      const isSmartHidden =
        settingsRef.current.dockEnabled &&
        smartHiddenRef.current &&
        renderedPanelRef.current === null &&
        targetPanel === null &&
        contextMenuRef.current === null;
      const isFsHidden = isFullscreenRef.current;
      const shown = settingsRef.current.dockEnabled && !isSmartHidden && !isFsHidden;

      const curScales = scalesRef.current;
      const mx = mouseXRef.current;
      const allowMag = settingsRef.current.dockMagnification && mx !== null && shown;
      const liquidDeform = Boolean(
        settingsRef.current.dockMagnification && settingsRef.current.dockLiquidDeform
      );

      const maxScalePref = Math.max(
        1.05,
        Math.min(1.8, settingsRef.current.dockMagnificationScale || 1.48)
      );
      const maxScaleCap = isFullWidth
        ? maxScalePref
        : Math.min(
            maxScalePref,
            Math.max(
              1.0,
              (winSize.w - 30 - staticPillW) / Math.max(1, effectiveBaseSize * 2.2) + 1.0
            )
          );

      const centerAppsStartX = (winSize.w - staticAppsW) / 2;
      let cursorX = isFullWidth ? centerAppsStartX : staticPillX + PILL_PAD_X;
      let dynamicIconsW = 0;
      let allScalesSettled = true;
      let peakScale = 1.0;

      const iconsStartX = isFullWidth ? centerAppsStartX : staticPillX + PILL_PAD_X;
      const iconsEndX = isFullWidth
        ? centerAppsStartX + staticAppsW
        : staticPillX + PILL_PAD_X + staticIconsW;

      for (let i = 0; i < slotCount; i++) {
        const entry = orderedEntries[i];
        const isLauncher = entry?.kind === "launcher";
        if (entry?.dividerBefore) {
          cursorX += DIVIDER_W;
          dynamicIconsW += DIVIDER_W;
        }
        const center =
          isFullWidth && isLauncher
            ? FULL_WIDTH_PAD_X + effectiveBaseSize * 0.5
            : cursorX + effectiveBaseSize * 0.5;
        let targetScale = 1.0;
        if (allowMag && mx !== null && !(isFullWidth && isLauncher)) {
          const dist = Math.abs(mx - center);
          const radius = effectiveBaseSize * 2.45;
          if (dist < radius) {
            const norm = dist / radius;
            const cosineBoost = 0.5 * (1 + Math.cos(Math.PI * norm));
            targetScale = 1.0 + (maxScaleCap - 1.0) * cosineBoost;
          }
        }
        const prev = curScales[i] ?? 1.0;
        let next = prev + (targetScale - prev) * Math.min(1, dt * 17 * speed);
        if (mx === null && Math.abs(next - 1.0) <= 0.002) {
          next = 1.0;
        } else if (Math.abs(next - 1.0) > 0.002) {
          allScalesSettled = false;
        }
        curScales[i] = next;
        if (!(isFullWidth && isLauncher) && next > peakScale) {
          peakScale = next;
        }

        const btn = iconRefs.current[i];
        if (btn) {
          const lift = (next - 1.0) * effectiveBaseSize * 0.44;
          if (liquidDeform && !isFullWidth) {
            const w = effectiveBaseSize * next;
            btn.style.width = `${w.toFixed(1)}px`;
            btn.style.height = `${w.toFixed(1)}px`;
            btn.style.transform = `translate3d(0, ${(-lift).toFixed(1)}px, 0)`;
          } else {
            btn.style.width = `${effectiveBaseSize}px`;
            btn.style.height = `${effectiveBaseSize}px`;
            btn.style.transform = `translate3d(0, ${(-lift).toFixed(1)}px, 0) scale(${next.toFixed(4)})`;
          }
        }

        if (!(isFullWidth && isLauncher)) {
          cursorX += effectiveBaseSize + gap;
          const w = liquidDeform && !isFullWidth ? effectiveBaseSize * next : effectiveBaseSize;
          dynamicIconsW += w + (i < slotCount - 1 ? gap : 0);
        }
      }

      // Smoothly update WebGL liquid dock bulge during zoom
      let bulgeSettled = true;
      const curBulge = dockBulgeRef.current;
      if (liquidDeform && shown) {
        const hasBulge = allowMag && mx !== null && peakScale > 1.005;
        const clampedCx =
          mx !== null ? Math.max(iconsStartX, Math.min(iconsEndX, mx)) : curBulge[0];
        const targetCx = hasBulge ? clampedCx : curBulge[0];
        const targetR = effectiveBaseSize * 2.1;
        const targetH = hasBulge
          ? Math.max(0, (peakScale - 1.0) * effectiveBaseSize * 0.58)
          : 0;
        const targetK = 22;
        const bAlpha = Math.min(1, dt * 16 * speed);

        if (curBulge[2] <= 0.01 && hasBulge) {
          curBulge[0] = targetCx;
        } else {
          curBulge[0] += (targetCx - curBulge[0]) * bAlpha;
        }
        curBulge[1] = targetR;
        curBulge[2] += (targetH - curBulge[2]) * bAlpha;
        curBulge[3] = targetK;

        if (!hasBulge && curBulge[2] < 0.06) {
          curBulge[0] = 0;
          curBulge[1] = 0;
          curBulge[2] = 0;
          curBulge[3] = 0;
          bulgeSettled = true;
        } else if (
          Math.abs(targetH - curBulge[2]) > 0.06 ||
          (hasBulge && Math.abs(targetCx - curBulge[0]) > 0.2)
        ) {
          bulgeSettled = false;
        }
      } else if (curBulge[2] !== 0 || curBulge[1] !== 0) {
        curBulge[0] = 0;
        curBulge[1] = 0;
        curBulge[2] = 0;
        curBulge[3] = 0;
      }

      const pillW = isFullWidth
        ? winSize.w
        : liquidDeform
        ? Math.min(
            winSize.w - 14,
            PILL_PAD_X * 2 + dynamicIconsW + chevronExtraW + trayDividerWidth + trayWidth
          )
        : staticPillW;
      const pillX = isFullWidth ? 0 : (winSize.w - pillW) / 2;
      currentPillWRef.current = pillW;
      currentPillXRef.current = pillX;

      const hiddenOffscreen = isSmartHidden || isFsHidden;
      const targetCapW = isFullWidth ? winSize.w + 8 : pillW;
      const targetCapH = isFullWidth ? pillH + 12 : isNotchStyle ? pillH + 8 : pillH;
      const targetCapR = pillR;
      const targetCapY = hiddenOffscreen ? winSize.h + 32 : pillY;

      const cmMorph = capMorphRef.current;
      if (!cmMorph.initialized) {
        cmMorph.w = targetCapW;
        cmMorph.h = targetCapH;
        cmMorph.r = targetCapR;
        cmMorph.y = targetCapY;
        cmMorph.vw = 0;
        cmMorph.vh = 0;
        cmMorph.vr = 0;
        cmMorph.vy = 0;
        cmMorph.initialized = true;
      }

      let capSettled = false;
      const needsSpringMorph =
        Math.abs(targetCapH - cmMorph.h) > 0.2 ||
        Math.abs(targetCapY - cmMorph.y) > 0.2 ||
        Math.abs(targetCapR - cmMorph.r) > 0.2 ||
        ((mx === null || !liquidDeform || isFullWidth) && Math.abs(targetCapW - cmMorph.w) > 0.2);

      if (needsSpringMorph) {
        const subSteps = Math.max(1, Math.ceil(dt / 0.008));
        const hStep = dt / subSteps;
        const stiffness = (hiddenOffscreen ? 380 : 340) * speed;
        const damping = (hiddenOffscreen ? 34 : 28) * Math.sqrt(speed);
        const dampFactor = Math.exp(-damping * hStep);
        for (let s = 0; s < subSteps; s++) {
          cmMorph.vw = (cmMorph.vw + (targetCapW - cmMorph.w) * stiffness * hStep) * dampFactor;
          cmMorph.vh = (cmMorph.vh + (targetCapH - cmMorph.h) * stiffness * hStep) * dampFactor;
          cmMorph.vr = (cmMorph.vr + (targetCapR - cmMorph.r) * stiffness * hStep) * dampFactor;
          cmMorph.vy = (cmMorph.vy + (targetCapY - cmMorph.y) * stiffness * hStep) * dampFactor;
          cmMorph.w += cmMorph.vw * hStep;
          cmMorph.h += cmMorph.vh * hStep;
          cmMorph.r += cmMorph.vr * hStep;
          cmMorph.y += cmMorph.vy * hStep;
        }

        if (
          Math.abs(targetCapW - cmMorph.w) < 0.12 &&
          Math.abs(targetCapH - cmMorph.h) < 0.12 &&
          Math.abs(targetCapR - cmMorph.r) < 0.12 &&
          Math.abs(targetCapY - cmMorph.y) < 0.12 &&
          Math.abs(cmMorph.vw) < 0.15 &&
          Math.abs(cmMorph.vh) < 0.15 &&
          Math.abs(cmMorph.vr) < 0.15 &&
          Math.abs(cmMorph.vy) < 0.15
        ) {
          cmMorph.w = targetCapW;
          cmMorph.h = targetCapH;
          cmMorph.r = targetCapR;
          cmMorph.y = targetCapY;
          cmMorph.vw = 0;
          cmMorph.vh = 0;
          cmMorph.vr = 0;
          cmMorph.vy = 0;
          capSettled = true;
        }
      } else {
        cmMorph.w = targetCapW;
        cmMorph.h = targetCapH;
        cmMorph.r = targetCapR;
        cmMorph.y = targetCapY;
        cmMorph.vw = 0;
        cmMorph.vh = 0;
        cmMorph.vr = 0;
        cmMorph.vy = 0;
        capSettled = true;
      }

      const capX = isFullWidth ? -4 : (winSize.w - cmMorph.w) / 2;
      const slideTravel = Math.max(1, winSize.h + 32 - pillY);
      const slideOutRatio = Math.max(0, Math.min(1, (cmMorph.y - pillY) / slideTravel));
      const dockContentOpacity = !settingsRef.current.dockEnabled
        ? 0
        : Math.max(0, Math.min(1, 1 - slideOutRatio * 1.15));

      if (
        settingsRef.current.dockEnabled &&
        shown &&
        Math.abs(pillW - lastReportedPillWRef.current) > 4 &&
        nowMs - lastMagSyncMsRef.current >= 60
      ) {
        lastMagSyncMsRef.current = nowMs;
        sendPillHitRectRef.current(pillW);
      }

      if (pillRef.current) {
        pillRef.current.style.width = `${pillW.toFixed(1)}px`;
        pillRef.current.style.height = `${pillH}px`;
        pillRef.current.style.borderRadius = isFullWidth
          ? "0px"
          : isNotchStyle
          ? "20px 20px 0 0"
          : `${pillR}px`;
        pillRef.current.style.transform = `translate3d(${pillX.toFixed(1)}px, ${cmMorph.y.toFixed(1)}px, 0)`;
        pillRef.current.style.opacity = dockContentOpacity.toFixed(3);
        pillRef.current.style.pointerEvents =
          shown && dockContentOpacity > 0.2 ? "auto" : "none";
      }

      // Coupled two-axis spring + liquid metaball sminPoly fusion for Control Center, Tray & Launchpad
      const mp = morphRef.current;
      const curSeq = openSeqRef.current;
      const renPanel = renderedPanelRef.current;
      const exitPanel = exitingPanelRef.current;

      if (targetPanel && (mp.lastTarget !== targetPanel || mp.lastSeq !== curSeq)) {
        const wasClosed = mp.phase === "closed" || (mp.lastTarget === null && mp.pY < 0.08);
        mp.lastTarget = targetPanel;
        mp.lastSeq = curSeq;
        if (wasClosed) {
          mp.phase = "opening";
          mp.pW = 0;
          mp.pY = 0;
          if (targetPanel === "control-center") {
            mp.vW = 0.8;
            mp.vY = 4.2;
          } else {
            mp.vW = 2.0;
            mp.vY = 3.5;
          }
          mp.contentAlpha = 0;
          mp.exitAlpha = 0;
          mp.enterAlpha = 0;
          mp.lpSplit = targetPanel === "launchpad" ? 1 : 0;
          mp.vLpSplit = 0;
          if (exitingPanelRef.current !== null) {
            exitingPanelRef.current = null;
            setExitingPanel(null);
          }
        }
      } else if (!targetPanel && mp.lastTarget !== null) {
        mp.lastTarget = null;
        if (mp.phase === "morphing" && renPanel) {
          const gCur = panelGeometry(renPanel, pillX, pillW);
          mp.pW = Math.max(0.05, Math.min(1, mp.w / Math.max(1, gCur.tw)));
          mp.pY = Math.max(0.05, Math.min(1, mp.h / Math.max(1, gCur.th)));
          mp.vW = 0;
          mp.vY = 0;
          mp.contentAlpha = Math.max(mp.enterAlpha, mp.exitAlpha * 0.5);
          if (exitingPanelRef.current !== null) {
            exitingPanelRef.current = null;
            setExitingPanel(null);
          }
        }
        mp.phase = "closing";
      }

      const caps: GlassCapsule[] = [];
      if (settingsRef.current.dockEnabled && (!isFsHidden || fsCanvasGraceRef.current)) {
        if (isFullWidth) {
          caps.push({
            x: -4,
            y: cmMorph.y,
            w: winSize.w + 8,
            h: pillH + 12,
            radius: 0,
          });
        } else if (isNotchStyle) {
          caps.push({
            x: capX,
            y: cmMorph.y,
            w: Math.max(20, cmMorph.w),
            h: Math.max(8, cmMorph.h),
            radius: 20,
            bottomFillet: 14,
          });
        } else {
          caps.push({
            x: capX,
            y: cmMorph.y,
            w: Math.max(20, cmMorph.w),
            h: Math.max(8, cmMorph.h),
            radius: Math.max(4, cmMorph.r),
          });
        }
      }

      let dynamicSmoothK = baseOpticsRef.current.smoothK;
      let morphSettled = renPanel === null;

      const shells: Record<Exclude<PanelMode, null>, HTMLDivElement | null> = {
        launchpad: launchpadShellRef.current,
        "control-center": ccShellRef.current,
        "tray-overflow": trayOverflowShellRef.current,
      };

      const hideShell = (shell: HTMLDivElement | null) => {
        if (!shell) return;
        shell.style.visibility = "hidden";
        shell.style.opacity = "0";
        shell.style.pointerEvents = "none";
        shell.style.willChange = "auto";
      };

      if (renPanel) {
        const subSteps = Math.max(1, Math.ceil(dt / 0.004));
        const h = dt / subSteps;
        const dampScale = Math.sqrt(speed);
        const isCC = renPanel === "control-center";
        const isTray = renPanel === "tray-overflow";
        const isLP = renPanel === "launchpad";
        const g = panelGeometry(renPanel, pillX, pillW);
        const settledFloatingK = Math.min(baseOpticsRef.current.smoothK, 14);

        if (mp.phase === "morphing" && targetPanel) {
          const targetR = isTray ? 20 : 26;
          const targetLpSplit = isLP ? 1 : 0;

          if (mp.w <= 1 || mp.h <= 1) {
            const initMode = exitPanel ?? renPanel;
            const gInit = panelGeometry(initMode, pillX, pillW);
            mp.x = gInit.tx;
            mp.y = gInit.ty;
            mp.w = gInit.tw;
            mp.h = gInit.th;
            mp.r = initMode === "tray-overflow" ? 20 : 26;
            mp.lpSplit = initMode === "launchpad" ? 1 : 0;
            mp.fromX = gInit.tx + gInit.tw * 0.5;
            mp.fromY = gInit.ty + gInit.th * 0.5;
          }

          mp.morphElapsed += dt * speed;
          const stiffness = 420 * speed;
          const damping = 30 * dampScale;
          const fade = Math.exp(-damping * h);

          for (let s = 0; s < subSteps; s++) {
            mp.vx = (mp.vx + (g.tx - mp.x) * stiffness * h) * fade;
            mp.vy = (mp.vy + (g.ty - mp.y) * stiffness * h) * fade;
            mp.vw = (mp.vw + (g.tw - mp.w) * stiffness * h) * fade;
            mp.vh = (mp.vh + (g.th - mp.h) * stiffness * h) * fade;
            mp.vr = (mp.vr + (targetR - mp.r) * stiffness * h) * fade;
            mp.vLpSplit = (mp.vLpSplit + (targetLpSplit - mp.lpSplit) * stiffness * h) * fade;

            mp.x += mp.vx * h;
            mp.y += mp.vy * h;
            mp.w = Math.max(24, mp.w + mp.vw * h);
            mp.h = Math.max(24, mp.h + mp.vh * h);
            mp.r = Math.max(8, mp.r + mp.vr * h);
            mp.lpSplit = Math.max(0, Math.min(1, mp.lpSplit + mp.vLpSplit * h));
          }

          // Crossfade with uniform scale (no non-uniform text distortion)
          mp.exitAlpha = Math.max(0, mp.exitAlpha - (dt * speed) / 0.11);
          if (mp.exitAlpha <= 0.01) {
            mp.exitAlpha = 0;
            if (exitingPanelRef.current !== null) {
              exitingPanelRef.current = null;
              setExitingPanel(null);
            }
          }

          const toCX = g.tx + g.tw * 0.5;
          const toCY = g.ty + g.th * 0.5;
          const curCX = mp.x + mp.w * 0.5;
          const curCY = mp.y + mp.h * 0.5;
          const startDist = Math.hypot(toCX - mp.fromX, toCY - mp.fromY);
          const distProgress =
            startDist > 8 ? 1 - Math.min(1, Math.hypot(toCX - curCX, toCY - curCY) / startDist) : 1;

          if (mp.morphElapsed >= 0.045 || distProgress >= 0.25) {
            mp.enterAlpha = Math.min(1, mp.enterAlpha + (dt * speed) / 0.18);
          }

          // Keep full-window DXGI backdrop ROI continuously while any panel is open or morphing
          sendBackdropRoi(null);

          // Render liquid glass capsule(s) with smooth Launchpad split/merge metaball neck
          if (mp.lpSplit > 0.01) {
            if (mp.lpSplit >= 0.98) {
              const fullMainH = Math.max(120, mp.h - LP_PROFILE_BAR_H - LP_PROFILE_GAP);
              caps.push({ x: mp.x, y: mp.y, w: mp.w, h: fullMainH, radius: mp.r });
              caps.push({
                x: mp.x,
                y: mp.y + fullMainH + LP_PROFILE_GAP,
                w: mp.w,
                h: LP_PROFILE_BAR_H,
                radius: LP_PROFILE_BAR_H * 0.5,
              });
            } else {
              const lpBarH = Math.min(LP_PROFILE_BAR_H, mp.h * 0.25);
              const barH = Math.max(16, lpBarH * Math.max(0.45, mp.lpSplit));
              const lpGap = LP_PROFILE_GAP * mp.lpSplit;
              const mainH = Math.max(24, mp.h - (barH + lpGap) * mp.lpSplit);
              const barR = Math.min(barH * 0.5, mp.r + (barH * 0.5 - mp.r) * mp.lpSplit);
              caps.push({ x: mp.x, y: mp.y, w: mp.w, h: mainH, radius: mp.r });
              caps.push({
                x: mp.x,
                y: mp.y + mp.h - barH,
                w: mp.w,
                h: barH,
                radius: barR,
              });
            }
          } else {
            caps.push({ x: mp.x, y: mp.y, w: mp.w, h: mp.h, radius: mp.r });
          }

          dynamicSmoothK = settledFloatingK;

          (Object.keys(shells) as Array<Exclude<PanelMode, null>>).forEach((k) => {
            if (k !== renPanel && k !== exitPanel) {
              hideShell(shells[k]);
            }
          });

          if (exitPanel && exitPanel !== renPanel) {
            const exitShell = shells[exitPanel];
            if (exitShell) {
              if (mp.exitAlpha > 0.01) {
                const gA = panelGeometry(exitPanel, pillX, pillW);
                const exitScale = 1 - (1 - mp.exitAlpha) * 0.04;
                const exitDx = (toCX - mp.fromX) * (1 - mp.exitAlpha) * 0.12;
                const exitDy = (toCY - mp.fromY) * (1 - mp.exitAlpha) * 0.12;
                const exitLeft = curCX - gA.tw * exitScale * 0.5 + exitDx;
                const exitTop = curCY - gA.th * exitScale * 0.5 + exitDy;
                exitShell.style.visibility = "visible";
                exitShell.style.willChange = "transform, opacity";
                exitShell.style.transform = `translate3d(${exitLeft.toFixed(1)}px, ${exitTop.toFixed(1)}px, 0) scale(${exitScale.toFixed(4)})`;
                exitShell.style.opacity = mp.exitAlpha.toFixed(3);
                exitShell.style.pointerEvents = "none";
              } else {
                hideShell(exitShell);
              }
            }
          }

          const morphDone =
            Math.abs(g.tx - mp.x) < 0.25 &&
            Math.abs(g.ty - mp.y) < 0.25 &&
            Math.abs(g.tw - mp.w) < 0.25 &&
            Math.abs(g.th - mp.h) < 0.25 &&
            Math.abs(targetR - mp.r) < 0.2 &&
            Math.abs(targetLpSplit - mp.lpSplit) < 0.015 &&
            Math.abs(mp.vx) < 0.2 &&
            Math.abs(mp.vy) < 0.2 &&
            Math.abs(mp.vw) < 0.2 &&
            Math.abs(mp.vh) < 0.2 &&
            mp.enterAlpha >= 0.999 &&
            mp.exitAlpha <= 0.01;

          const activeShell = shells[renPanel];
          if (activeShell) {
            if (morphDone) {
              mp.x = g.tx;
              mp.y = g.ty;
              mp.w = g.tw;
              mp.h = g.th;
              mp.r = targetR;
              mp.lpSplit = targetLpSplit;
              mp.vx = 0;
              mp.vy = 0;
              mp.vw = 0;
              mp.vh = 0;
              mp.vr = 0;
              mp.vLpSplit = 0;
              mp.pW = 1;
              mp.pY = 1;
              mp.vW = 0;
              mp.vY = 0;
              mp.contentAlpha = 1;
              mp.enterAlpha = 1;
              mp.exitAlpha = 0;
              mp.phase = "opening";
              morphSettled = true;
              sendBackdropRoi(null);
              activeShell.style.visibility = "visible";
              activeShell.style.willChange = "auto";
              activeShell.style.transform = `translate(${Math.round(g.tx)}px, ${Math.round(g.ty)}px)`;
              activeShell.style.opacity = "1";
              activeShell.style.pointerEvents = "auto";
            } else {
              const enterScale = 0.96 + 0.04 * mp.enterAlpha;
              const enterDx = (mp.fromX - toCX) * (1 - mp.enterAlpha) * 0.1;
              const enterDy = (mp.fromY - toCY) * (1 - mp.enterAlpha) * 0.1;
              const enterLeft = curCX - g.tw * enterScale * 0.5 + enterDx;
              const enterTop = curCY - g.th * enterScale * 0.5 + enterDy;
              activeShell.style.visibility = "visible";
              activeShell.style.willChange = "transform, opacity";
              activeShell.style.transform = `translate3d(${enterLeft.toFixed(1)}px, ${enterTop.toFixed(1)}px, 0) scale(${enterScale.toFixed(4)})`;
              activeShell.style.opacity = mp.enterAlpha.toFixed(3);
              activeShell.style.pointerEvents = mp.enterAlpha > 0.5 ? "auto" : "none";
            }
          }
        } else {
          if (targetPanel) {
            mp.phase = "opening";
            const yStiff = (isCC ? 390 : 360) * speed;
            const yDamp = 20 * dampScale;
            const wStiff = (isCC ? 300 : 320) * speed;
            const wDamp = 19 * dampScale;

            const yFade = Math.exp(-yDamp * h);
            const wFade = Math.exp(-wDamp * h);
            for (let s = 0; s < subSteps; s++) {
              mp.vY = (mp.vY + (1.0 - mp.pY) * yStiff * h) * yFade;
              mp.pY = Math.max(0, mp.pY + mp.vY * h);

              mp.vW = (mp.vW + (1.0 - mp.pW) * wStiff * h) * wFade;
              mp.pW = Math.max(0, mp.pW + mp.vW * h);
            }

            const ready = Math.min(mp.pW, mp.pY);
            if (ready > 0.45) {
              mp.contentAlpha = Math.min(1, mp.contentAlpha + dt * 9.5 * speed);
            }
          } else {
            // Closing melt: fade UI quickly, pinch width inward before height drops back into Dock pill
            mp.phase = "closing";
            mp.contentAlpha = Math.max(0, mp.contentAlpha - dt * 13.5 * speed);
            const wFade = Math.exp(-29 * dampScale * h);
            const yFade = Math.exp(-25 * dampScale * h);
            for (let s = 0; s < subSteps; s++) {
              mp.vW = (mp.vW + (0.0 - mp.pW) * 460 * speed * h) * wFade;
              mp.pW = Math.max(0, mp.pW + mp.vW * h);
              mp.vY = (mp.vY + (0.0 - mp.pY) * 300 * speed * h) * yFade;
              mp.pY = Math.max(0, mp.pY + mp.vY * h);
            }

            if (mp.pW <= 0.02 && mp.pY <= 0.02) {
              mp.pW = 0;
              mp.pY = 0;
              mp.vW = 0;
              mp.vY = 0;
              mp.w = 0;
              mp.h = 0;
              mp.contentAlpha = 0;
              mp.phase = "closed";
              if (exitingPanelRef.current !== null) {
                exitingPanelRef.current = null;
                setExitingPanel(null);
              }
              setRenderedPanel(null);
            }
          }

          const startW = isCC ? 44 : isTray ? 34 : 68;
          const startH = isCC ? 36 : isTray ? 28 : 50;

          const cw = Math.max(24, startW + (g.tw - startW) * mp.pW);
          const ch = Math.max(24, startH + (g.th - startH) * mp.pY);
          const posXProgress = Math.min(1.03, Math.max(0, mp.pW));
          const posYProgress = Math.min(1.04, Math.max(0, mp.pY));
          const centerX = g.ax + (g.tx + g.tw * 0.5 - g.ax) * posXProgress;
          const bottomY = g.ay + (g.ty + g.th - g.ay) * posYProgress;
          const cx = centerX - cw * 0.5;
          const cy = bottomY - ch;
          const fusionProgress = Math.min(1, Math.max(0, Math.min(mp.pW, mp.pY)));
          const cr = isTray ? 18 + 2 * fusionProgress : 22 + 4 * fusionProgress;
          const sx = cw / g.tw;
          const sy = ch / g.th;

          // Keep continuous geometry synced for seamless mid-flight morphing
          mp.x = cx;
          mp.y = cy;
          mp.w = cw;
          mp.h = ch;
          mp.r = cr;
          mp.lpSplit = isLP ? 1 : 0;
          mp.vx = 0;
          mp.vy = 0;
          mp.vw = 0;
          mp.vh = 0;
          mp.vr = 0;
          mp.vLpSplit = 0;

          if (mp.pW > 0.015 || mp.pY > 0.015) {
            if (isLP) {
              const mainH = Math.max(120, g.th - LP_PROFILE_BAR_H - LP_PROFILE_GAP);
              const barOffsetY = mainH + LP_PROFILE_GAP;
              const scaledBarH = LP_PROFILE_BAR_H * sy;
              caps.push({
                x: cx,
                y: cy,
                w: cw,
                h: mainH * sy,
                radius: cr,
              });
              caps.push({
                x: cx,
                y: cy + barOffsetY * sy,
                w: cw,
                h: scaledBarH,
                radius: scaledBarH * 0.5,
              });
            } else {
              caps.push({
                x: cx,
                y: cy,
                w: cw,
                h: ch,
                radius: cr,
              });
            }
          }

          // Dynamic sminPoly metaball neck while emerging/melting near the Dock pill;
          // use uniform settledFloatingK once floating above Dock so switching panels never shifts the Dock SDF.
          if (fusionProgress < 0.78) {
            const bridgeFactor = 1.0 - fusionProgress / 0.78;
            dynamicSmoothK = settledFloatingK + 20.0 * bridgeFactor;
          } else {
            dynamicSmoothK = settledFloatingK;
          }

          (Object.keys(shells) as Array<Exclude<PanelMode, null>>).forEach((k) => {
            if (k !== renPanel) {
              hideShell(shells[k]);
            }
          });
          const activeShell = shells[renPanel];
          if (activeShell) {
            const isSettled =
              targetPanel !== null &&
              mp.lastTarget === targetPanel &&
              mp.lastSeq === curSeq &&
              Math.abs(1.0 - mp.pW) < 0.0015 &&
              Math.abs(1.0 - mp.pY) < 0.0015 &&
              Math.abs(mp.vW) < 0.015 &&
              Math.abs(mp.vY) < 0.015 &&
              mp.contentAlpha >= 0.999;

            activeShell.style.visibility = "visible";
            if (isSettled) {
              mp.pW = 1;
              mp.pY = 1;
              mp.vW = 0;
              mp.vY = 0;
              mp.contentAlpha = 1;
              mp.x = g.tx;
              mp.y = g.ty;
              mp.w = g.tw;
              mp.h = g.th;
              mp.r = isTray ? 20 : 26;
              mp.lpSplit = isLP ? 1 : 0;
              morphSettled = true;
              activeShell.style.willChange = "auto";
              activeShell.style.transform = `translate(${Math.round(g.tx)}px, ${Math.round(g.ty)}px)`;
            } else {
              activeShell.style.willChange = "transform, opacity";
              activeShell.style.transform = `translate3d(${cx.toFixed(1)}px, ${cy.toFixed(1)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;
            }
            activeShell.style.opacity = mp.contentAlpha.toFixed(3);
            activeShell.style.pointerEvents =
              targetPanel && mp.contentAlpha > 0.5 ? "auto" : "none";
          }
        }
      } else {
        mp.phase = "closed";
        hideShell(launchpadShellRef.current);
        hideShell(ccShellRef.current);
        hideShell(trayOverflowShellRef.current);
      }

      opticsRef.current.smoothK = dynamicSmoothK;

      const cm = contextMenuRef.current;
      if (cm) {
        const mh = computeMenuHeight(cm.item);
        const mxMenu = Math.max(8, Math.min(winSize.w - MENU_W - 8, cm.centerX - MENU_W / 2));
        const myMenu = Math.max(8, cm.anchorY - mh - 10);
        caps.push({
          x: mxMenu,
          y: myMenu,
          w: MENU_W,
          h: mh,
          radius: 14,
        });
      }
      if (isSmartHidden && capSettled && morphSettled) {
        capsulesRef.current = [];
        if (!dockFullyHiddenRef.current) {
          dockFullyHiddenRef.current = true;
          setDockFullyHidden(true);
        }
        setDockBackdropActive(false);
      } else if (isFsHidden && !fsCanvasGraceRef.current) {
        capsulesRef.current = [];
      } else {
        capsulesRef.current = caps;
      }

      const m = musicReactiveRef.current;
      const mt = musicTargetRef.current;
      const musicActive = Boolean(settingsRef.current.musicReactiveGlass) && shown && !isFsHidden;
      const targetMusicStrength = musicActive ? 1.0 : 0.0;
      const levelLerp = Math.min(1, dt * (mt.level > m[0] ? 18 : 7));
      const beatLerp = Math.min(1, dt * (mt.beat > m[1] ? 24 : 9));
      const strLerp = Math.min(1, dt * 8);
      m[0] += ((musicActive ? mt.level : 0) - m[0]) * levelLerp;
      m[1] += ((musicActive ? mt.beat : 0) - m[1]) * beatLerp;
      m[3] += (targetMusicStrength - m[3]) * strLerp;
      if (m[3] <= 0.002) {
        m[3] = 0;
        if (!musicActive) {
          m[0] = 0;
          m[1] = 0;
        }
      }
      if (m[3] > 0.002 && (m[0] > 0.003 || m[1] > 0.003)) {
        musicPhaseRef.current =
          (musicPhaseRef.current + dt * (2.2 + m[0] * 4.5 + m[1] * 5.0)) % (Math.PI * 200);
        m[2] = musicPhaseRef.current;
      } else if (m[0] <= 0.003 && m[1] <= 0.003) {
        m[0] = 0;
        m[1] = 0;
      }
      const musicSettled =
        Math.abs(targetMusicStrength - m[3]) <= 0.002 &&
        (m[3] <= 0.002 || (m[0] <= 0.003 && m[1] <= 0.003));

      const fullySettled =
        mx === null &&
        allScalesSettled &&
        bulgeSettled &&
        capSettled &&
        morphSettled &&
        musicSettled;
      if (fullySettled) {
        if (
          settingsRef.current.dockEnabled &&
          shown &&
          Math.abs(pillW - lastReportedPillWRef.current) > 1
        ) {
          lastMagSyncMsRef.current = nowMs;
          sendPillHitRectRef.current(pillW);
        }
        if (
          !isSmartHidden &&
          !isFsHidden &&
          activePanelRef.current === null &&
          renderedPanelRef.current === null &&
          contextMenuRef.current === null
        ) {
          sendNormalDockRoi();
        }
        animatingRef.current = false;
        requestRenderRef.current?.();
        rafId = 0;
        return;
      }

      animatingRef.current = true;
      rafId = requestAnimationFrame(tick);
    };

    const wake = () => {
      if (disposed) return;
      if (!smartHiddenRef.current && !isFullscreenRef.current && settingsRef.current.dockEnabled) {
        if (dockFullyHiddenRef.current) {
          dockFullyHiddenRef.current = false;
          setDockFullyHidden(false);
        }
        setDockBackdropActive(true);
        if (
          activePanelRef.current === null &&
          renderedPanelRef.current === null &&
          contextMenuRef.current === null
        ) {
          sendNormalDockRoi();
        }
      }
      animatingRef.current = true;
      requestRenderRef.current?.();
      if (rafId === 0) {
        lastMs = performance.now();
        rafId = requestAnimationFrame(tick);
      }
    };
    wakeDockLoopRef.current = wake;
    wake();

    return () => {
      disposed = true;
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };
  }, [
    slotCount,
    dividerCount,
    effectiveBaseSize,
    pillH,
    pillR,
    pillY,
    winSize.w,
    winSize.h,
    trayWidth,
    trayDividerWidth,
    chevronExtraW,
    staticPillW,
    staticPillX,
    staticIconsW,
    staticAppsW,
    isNotchStyle,
    isFullWidth,
    orderedEntries,
    panelGeometry,
    sendBackdropRoi,
    sendNormalDockRoi,
    setDockBackdropActive,
  ]);

  useEffect(() => {
    if (!settings.musicReactiveGlass) {
      musicTargetRef.current.level = 0;
      musicTargetRef.current.beat = 0;
    }
    wakeDockLoopRef.current();
  }, [settings.musicReactiveGlass]);

  useEffect(() => {
    wakeDockLoopRef.current();
  }, [
    mouseX,
    activePanel,
    renderedPanel,
    exitingPanel,
    openSeq,
    smartHidden,
    hoveredDock,
    dockBottomOccupied,
    isFullscreen,
    contextMenu,
    items,
    settings,
    winSize,
    trayWidth,
    trayAppCount,
  ]);

  const triggerBounce = (id: string) => {
    setBouncingId(id);
    if (bounceTimerRef.current !== null) {
      window.clearTimeout(bounceTimerRef.current);
    }
    bounceTimerRef.current = window.setTimeout(() => {
      bounceTimerRef.current = null;
      setBouncingId((cur) => (cur === id ? null : cur));
    }, 360);
  };

  const handleActivate = (item: DockItemDto) => {
    setContextMenu(null);
    if (activePanelRef.current) {
      closePanel();
    }
    if (!item.running) {
      triggerBounce(item.id);
    }
    invoke<DockItemDto[]>("dock_activate_item", { id: item.id })
      .then(setItems)
      .catch(showToast);
  };

  const handleMiddleClose = (item: DockItemDto) => {
    setContextMenu(null);
    if (!item.running || item.hwnds.length === 0) return;
    invoke<DockItemDto[]>("dock_close_item", { id: item.id })
      .then(setItems)
      .catch(showToast);
  };

  const handleOpenContextMenu = (e: React.MouseEvent, item: DockItemDto) => {
    e.preventDefault();
    e.stopPropagation();
    sendBackdropRoi(null);
    const rect = e.currentTarget.getBoundingClientRect();
    setContextMenu({
      item,
      centerX: rect.left + rect.width / 2,
      anchorY: pillY,
    });
  };

  const hoveredEntry = hoveredIdx !== null ? orderedEntries[hoveredIdx] : null;
  const hoveredItemId =
    hoveredEntry?.kind === "launcher"
      ? "__launcher"
      : hoveredEntry?.kind === "app"
      ? hoveredEntry.item.id
      : null;
  const hoveredLabel =
    hoveredEntry?.kind === "launcher"
      ? "Aplicaciones"
      : hoveredEntry?.kind === "app"
      ? hoveredEntry.item.name
      : null;

  const hoveredBtnRect =
    hoveredIdx !== null ? iconRefs.current[hoveredIdx]?.getBoundingClientRect() : null;

  const use24h = settings.dockClock24h;
  const timeStr = now.toLocaleTimeString(use24h ? "es-MX" : "en-US", {
    hour: use24h ? "2-digit" : "numeric",
    minute: "2-digit",
    hour12: !use24h,
  });
  const dateStr = now.toLocaleDateString("es-MX", {
    weekday: "short",
    month: "short",
    day: "numeric",
  });

  return (
    <div
      style={{
        position: "relative",
        width: "100vw",
        height: "100vh",
        overflow: "hidden",
      }}
      onClick={() => {
        if (contextMenu) setContextMenu(null);
        if (trayCtxMenu) setTrayCtxMenu(null);
      }}
    >
      <LiquidGlassCanvas
        windowId="dock"
        active={settings.dockEnabled && !dockFullyHidden && (!isFullscreen || fsCanvasGrace)}
        powerSaver={settings.powerSaverMode}
        capsulesRef={capsulesRef}
        dockBulgeRef={dockBulgeRef}
        musicReactiveRef={musicReactiveRef}
        opticsRef={opticsRef}
        animatingRef={animatingRef}
        requestRenderRef={requestRenderRef}
      />

      {/* Persistent Pre-warmed GPU-Composited Launchpad Container (2 detached capsules) */}
      <div
        ref={launchpadShellRef}
        onClick={(e) => e.stopPropagation()}
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: lpGeom.tw,
          height: lpGeom.th,
          transformOrigin: "0 0",
          contain: "layout style",
          visibility: "hidden",
          opacity: 0,
          pointerEvents: "none",
          zIndex: 4,
        }}
      >
        <LaunchpadContent
          openSeq={openSeq}
          isOpen={activePanel === "launchpad"}
          columns={settings.launchpadColumns || 9}
          showMetrics={settings.launchpadShowMetrics ?? true}
          powerSaverMode={settings.powerSaverMode}
          installedApps={installedApps}
          loadingApps={loadingApps}
          dockItems={items}
          onDockItemsChange={setItems}
          onRefreshApps={refreshInstalledApps}
          onClose={closePanel}
        />
      </div>

      {/* GPU-Composited Control Center Panel Container */}
      {(renderedPanel === "control-center" || exitingPanel === "control-center") && (
        <div
          ref={ccShellRef}
          onClick={(e) => e.stopPropagation()}
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            width: ccGeom.tw,
            height: ccGeom.th,
            borderRadius: 26,
            overflow: "hidden",
            transformOrigin: "0 0",
            contain: "layout style paint",
            opacity: 0,
            pointerEvents: "none",
            zIndex: 4,
          }}
        >
          <ControlCenterContent
            openSeq={openSeq}
            isOpen={activePanel === "control-center"}
            sysStatus={sysStatus}
            audio={audio}
            onAudioChange={setAudio}
            onRefreshStatus={refreshSystemStatus}
            timer={timer}
            onSelectTimerMinutes={selectTimerMinutes}
            onToggleTimer={toggleTimer}
            onResetTimer={resetTimer}
            mediaArtBgOpacity={settings.mediaArtBgOpacity ?? 0.25}
            onClose={closePanel}
          />
        </div>
      )}

      {/* GPU-Composited Tray Overflow Liquid Glass Popover */}
      {(renderedPanel === "tray-overflow" || exitingPanel === "tray-overflow") && (
        <div
          ref={trayOverflowShellRef}
          onClick={(e) => {
            e.stopPropagation();
            if (trayCtxMenu) setTrayCtxMenu(null);
          }}
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            width: trayGeom.tw,
            height: trayGeom.th,
            borderRadius: 20,
            overflow: "visible",
            transformOrigin: "0 0",
            contain: "layout style",
            opacity: 0,
            pointerEvents: "none",
            zIndex: 4,
          }}
        >
          <div
            style={{
              width: "100%",
              height: "100%",
              padding: "10px 12px 12px",
              borderRadius: 20,
              overflow: "hidden",
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                flexShrink: 0,
              }}
            >
              <span
                style={{
                  fontSize: 11.5,
                  fontWeight: 650,
                  color: "rgba(255,255,255,0.88)",
                  letterSpacing: "0.01em",
                }}
              >
                Segundo plano
              </span>
              <button
                type="button"
                className="shelf-icon-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  fetchTrayOverflowApps();
                }}
                disabled={loadingTrayApps}
                title="Actualizar"
                aria-label="Actualizar apps en segundo plano"
                style={{ opacity: loadingTrayApps ? 0.5 : 1 }}
              >
                <RefreshCw size={12} className={loadingTrayApps ? "spin-anim" : undefined} />
              </button>
            </div>

            {trayOverflowApps.length === 0 ? (
              <div
                style={{
                  flex: 1,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontSize: 11.5,
                  color: "rgba(255,255,255,0.58)",
                  textAlign: "center",
                  padding: "0 8px",
                }}
              >
                {loadingTrayApps ? "Escaneando..." : "Sin apps ocultas"}
              </div>
            ) : (
              <div
                className="glass-scroll"
                style={{
                  flex: 1,
                  minHeight: 0,
                  display: "grid",
                  gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
                  gap: 8,
                  alignContent: "start",
                }}
              >
                {trayOverflowApps.map((app, idx) => (
                  <button
                    key={app.id}
                    type="button"
                    className="tray-overflow-tile tray-tile-enter"
                    style={idx < 12 ? { animationDelay: `${idx * 18}ms` } : undefined}
                    title={app.tooltip || app.name}
                    aria-label={app.tooltip || app.name}
                    onClick={(e) => {
                      e.stopPropagation();
                      setTrayCtxMenu(null);
                      invoke("activate_background_app", {
                        exePath: app.exePath,
                        hwnds: app.hwnds,
                        elevated: app.elevated,
                        isSelf: app.isSelf,
                      })
                        .then(() => closePanel())
                        .catch(showToast);
                    }}
                    onMouseDown={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        e.stopPropagation();
                      }
                    }}
                    onAuxClick={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        e.stopPropagation();
                        setTrayCtxMenu(null);
                        if (app.isSelf) return;
                        invoke("close_background_app", {
                          pids: app.pids,
                          hwnds: app.hwnds,
                          force: false,
                          elevated: app.elevated,
                        })
                          .then(() => scheduleTrayRefresh())
                          .catch(showToast);
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      const shellRect = trayOverflowShellRef.current?.getBoundingClientRect();
                      const relX = shellRect ? e.clientX - shellRect.left : trayGeom.tw * 0.5;
                      const relY = shellRect ? e.clientY - shellRect.top : trayGeom.th * 0.5;
                      const menuH = computeTrayMenuHeight(app);
                      const maxX = Math.max(6, trayGeom.tw - TRAY_MENU_W - 6);
                      const x = Math.max(6, Math.min(maxX, relX));
                      let y = relY;
                      if (y + menuH > trayGeom.th - 6) {
                        y = relY - menuH;
                      }
                      const maxY = trayGeom.th - menuH - 6;
                      const minY = Math.min(maxY, Math.max(6 - trayGeom.ty, -(menuH - 12)));
                      y = Math.max(minY, Math.min(maxY, y));
                      setTrayCtxMenu({ app, x, y });
                    }}
                  >
                    {app.iconDataUrl ? (
                      <img
                        src={app.iconDataUrl}
                        alt=""
                        draggable={false}
                        style={{
                          width: 24,
                          height: 24,
                          objectFit: "contain",
                        }}
                      />
                    ) : (
                      <AppWindow size={20} color="rgba(255,255,255,0.82)" />
                    )}
                    {app.elevated && (
                      <span className="tray-overflow-shield" title="Requiere privilegios elevados">
                        <Shield size={8} strokeWidth={2.5} />
                      </span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>

          {trayCtxMenu && (
            <div
              className="tray-overflow-menu"
              style={{
                left: trayCtxMenu.x,
                top: trayCtxMenu.y,
                width: TRAY_MENU_W,
              }}
              onMouseDown={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <div
                style={{
                  fontSize: 10.5,
                  fontWeight: 650,
                  color: "rgba(255,255,255,0.58)",
                  padding: "2px 8px 4px",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  borderBottom: "1px solid rgba(255,255,255,0.1)",
                  marginBottom: 1,
                }}
              >
                {trayCtxMenu.app.name}
              </div>
              {trayCtxMenu.app.isSelf ? (
                <button
                  type="button"
                  className="dock-menu-btn danger"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    setTrayCtxMenu(null);
                    void invoke("quit_app").catch(showToast);
                  }}
                >
                  <X size={12} /> Cerrar Lumina Glass
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="dock-menu-btn"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      const app = trayCtxMenu.app;
                      setTrayCtxMenu(null);
                      invoke("activate_background_app", {
                        exePath: app.exePath,
                        hwnds: app.hwnds,
                        elevated: app.elevated,
                        isSelf: app.isSelf,
                      })
                        .then(() => closePanel())
                        .catch(showToast);
                    }}
                  >
                    <AppWindow size={12} /> Mostrar / Abrir
                  </button>
                  <button
                    type="button"
                    className="dock-menu-btn"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      const app = trayCtxMenu.app;
                      setTrayCtxMenu(null);
                      invoke("close_background_app", {
                        pids: app.pids,
                        hwnds: app.hwnds,
                        force: false,
                        elevated: app.elevated,
                      })
                        .then(() => scheduleTrayRefresh())
                        .catch(showToast);
                    }}
                  >
                    <X size={12} /> Cerrar
                  </button>
                  <button
                    type="button"
                    className="dock-menu-btn danger"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      const app = trayCtxMenu.app;
                      setTrayCtxMenu(null);
                      invoke("close_background_app", {
                        pids: app.pids,
                        hwnds: app.hwnds,
                        force: true,
                        elevated: app.elevated,
                      })
                        .then(() => scheduleTrayRefresh())
                        .catch(showToast);
                    }}
                  >
                    <X size={12} /> Forzar cierre
                  </button>
                  {trayCtxMenu.app.exePath && (
                    <button
                      type="button"
                      className="dock-menu-btn"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        const exePath = trayCtxMenu.app.exePath;
                        setTrayCtxMenu(null);
                        void invoke("reveal_in_explorer", { path: exePath }).catch(showToast);
                      }}
                    >
                      <FolderOpen size={12} /> Abrir ubicación
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* Right-Click Context Menu */}
      {contextMenu && (
        <div
          className="dock-context-menu"
          onClick={(e) => e.stopPropagation()}
          style={{
            position: "absolute",
            left: Math.max(8, Math.min(winSize.w - MENU_W - 8, contextMenu.centerX - MENU_W / 2)),
            top: Math.max(8, contextMenu.anchorY - computeMenuHeight(contextMenu.item) - 10),
            width: MENU_W,
            padding: 6,
            borderRadius: 14,
            display: "flex",
            flexDirection: "column",
            gap: 2,
            zIndex: 5,
          }}
        >
          <div
            style={{
              fontSize: 10.5,
              fontWeight: 650,
              color: "rgba(255,255,255,0.55)",
              padding: "3px 8px 4px",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              borderBottom: "1px solid rgba(255,255,255,0.1)",
              marginBottom: 2,
            }}
          >
            {contextMenu.item.name}
          </div>

          <button
            type="button"
            className="dock-menu-btn"
            onClick={() => handleActivate(contextMenu.item)}
          >
            <AppWindow size={12} /> {contextMenu.item.running ? "Enfocar ventana" : "Abrir"}
          </button>

          {contextMenu.item.exePath && (
            <button
              type="button"
              className="dock-menu-btn"
              onClick={() => {
                const id = contextMenu.item.id;
                setContextMenu(null);
                void invoke<DockItemDto[]>("dock_launch_new", { idOrPath: id })
                  .then(setItems)
                  .catch(() => {});
              }}
            >
              <ExternalLink size={12} /> Nueva ventana
            </button>
          )}

          {contextMenu.item.pinned ? (
            <button
              type="button"
              className="dock-menu-btn"
              onClick={() => {
                const id = contextMenu.item.id;
                setContextMenu(null);
                void invoke<DockItemDto[]>("dock_unpin_item", { id })
                  .then(setItems)
                  .catch(() => {});
              }}
            >
              <PinOff size={12} /> Quitar del Dock
            </button>
          ) : (
            contextMenu.item.exePath && (
              <button
                type="button"
                className="dock-menu-btn"
                onClick={() => {
                  const { exePath, name } = contextMenu.item;
                  setContextMenu(null);
                  void invoke<DockItemDto[]>("dock_pin_item", { path: exePath, name })
                    .then(setItems)
                    .catch(() => {});
                }}
              >
                <Pin size={12} /> Fijar en el Dock
              </button>
            )
          )}

          {contextMenu.item.running && (
            <button
              type="button"
              className="dock-menu-btn danger"
              onClick={() => {
                const id = contextMenu.item.id;
                setContextMenu(null);
                void invoke<DockItemDto[]>("dock_close_item", { id })
                  .then(setItems)
                  .catch(showToast);
              }}
            >
              <X size={12} /> Cerrar ventana{contextMenu.item.windowCount > 1 ? "s" : ""}
            </button>
          )}
        </div>
      )}

      {/* Floating Hovered App Tooltip */}
      {hoveredLabel && hoveredBtnRect && hoveredItemId && !smartHidden && !contextMenu && !renderedPanel && (
        <div
          key={hoveredItemId}
          className="dock-tooltip-pop"
          style={{
            position: "fixed",
            left: hoveredBtnRect.left + hoveredBtnRect.width / 2,
            top: hoveredBtnRect.top - 30,
            transform: "translateX(-50%)",
            padding: "3px 9px",
            borderRadius: 8,
            background: "rgba(12, 15, 22, 0.84)",
            border: "1px solid rgba(255, 255, 255, 0.16)",
            boxShadow: "0 4px 12px rgba(0, 0, 0, 0.35)",
            fontSize: 11,
            fontWeight: 600,
            color: "#ffffff",
            whiteSpace: "nowrap",
            pointerEvents: "none",
            zIndex: 6,
          }}
        >
          {hoveredLabel}
        </div>
      )}

      {/* Control Center Status Tooltip */}
      {statusHovered && statusClusterRef.current && !smartHidden && !contextMenu && !renderedPanel && (
        <div
          key="__status-cluster"
          className="dock-tooltip-pop"
          style={{
            position: "fixed",
            left:
              statusClusterRef.current.getBoundingClientRect().left +
              statusClusterRef.current.getBoundingClientRect().width / 2,
            top: statusClusterRef.current.getBoundingClientRect().top - 34,
            transform: "translateX(-50%)",
            padding: "3px 9px",
            borderRadius: 8,
            background: "rgba(12, 15, 22, 0.84)",
            border: "1px solid rgba(255, 255, 255, 0.16)",
            boxShadow: "0 4px 12px rgba(0, 0, 0, 0.35)",
            fontSize: 11,
            fontWeight: 600,
            color: "#ffffff",
            whiteSpace: "nowrap",
            pointerEvents: "none",
            zIndex: 6,
          }}
        >
          Centro de Control
        </div>
      )}

      {/* Floating Error Toast Pill Above Dock */}
      {toastMsg && (
        <div
          className={`dock-toast-pill${toastExiting ? " exiting" : ""}`}
          role="status"
          aria-live="polite"
          style={{
            position: "fixed",
            left: "50%",
            bottom: winSize.h - pillY + 12,
            transform: "translateX(-50%)",
            zIndex: 12,
            pointerEvents: "none",
          }}
        >
          {toastMsg}
        </div>
      )}

      {/* Invisible hover wake strip along bottom edge when smartHidden (no peek notch) */}
      {settings.dockEnabled && !isFullscreen && smartHidden && activePanel === null && (
        <div
          aria-hidden="true"
          onMouseEnter={() => {
            clearSmartHideTimer();
            hoveredDockRef.current = true;
            setHoveredDock(true);
            smartHiddenRef.current = false;
            setSmartHidden(false);
            dockFullyHiddenRef.current = false;
            setDockFullyHidden(false);
            setDockBackdropActive(true);
            sendNormalDockRoi();
          }}
          onMouseMove={() => {
            if (!smartHiddenRef.current && hoveredDockRef.current) return;
            clearSmartHideTimer();
            hoveredDockRef.current = true;
            setHoveredDock(true);
            smartHiddenRef.current = false;
            setSmartHidden(false);
            dockFullyHiddenRef.current = false;
            setDockFullyHidden(false);
            setDockBackdropActive(true);
            sendNormalDockRoi();
          }}
          style={{
            position: "fixed",
            left: isFullWidth ? 0 : "50%",
            bottom: 0,
            transform: isFullWidth ? "none" : "translateX(-50%)",
            width: isFullWidth ? "100vw" : DOCK_WAKE_STRIP_W,
            height: DOCK_WAKE_STRIP_H,
            zIndex: 8,
            cursor: "pointer",
            background: "transparent",
          }}
        />
      )}

      {/* Bottom Dock Bar / Pill */}
      <div
        ref={pillRef}
        onMouseEnter={() => {
          clearSmartHideTimer();
          hoveredDockRef.current = true;
          setHoveredDock(true);
          if (smartHiddenRef.current) {
            smartHiddenRef.current = false;
            setSmartHidden(false);
            dockFullyHiddenRef.current = false;
            setDockFullyHidden(false);
            setDockBackdropActive(true);
            sendNormalDockRoi();
          }
        }}
        onMouseMove={(e) => {
          if (!hoveredDockRef.current) {
            hoveredDockRef.current = true;
            setHoveredDock(true);
          }
          setMouseX(e.clientX);
        }}
        onMouseLeave={() => {
          hoveredDockRef.current = false;
          setHoveredDock(false);
          setMouseX(null);
          setHoveredIdx(null);
        }}
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          height: pillH,
          padding: `0 ${isFullWidth ? FULL_WIDTH_PAD_X : PILL_PAD_X}px`,
          display: "flex",
          alignItems: "center",
          justifyContent: isFullWidth ? "space-between" : "flex-start",
          gap,
          zIndex: 3,
          borderRadius: isFullWidth ? "0px" : isNotchStyle ? "20px 20px 0 0" : `${pillR}px`,
        }}
      >
        {(() => {
          const renderSlot = (entry: (typeof orderedEntries)[number], idx: number) => {
            const itemKey = entry.kind === "launcher" ? "__launcher" : entry.item.id;
            const isBouncing = entry.kind === "app" && bouncingId === entry.item.id;
            const showCloseBadge =
              hoveredIdx === idx &&
              entry.kind === "app" &&
              entry.item.running &&
              entry.item.hwnds.length > 0 &&
              !smartHidden &&
              !contextMenu &&
              !renderedPanel;

            return (
              <div key={itemKey} style={{ display: "flex", alignItems: "center", gap }}>
                {entry.dividerBefore && (
                  <div
                    style={{
                      width: 1,
                      height: Math.round(effectiveBaseSize * 0.56),
                      margin: "0 2px",
                      background: "rgba(255, 255, 255, 0.22)",
                      flexShrink: 0,
                    }}
                  />
                )}

                <div
                  ref={(el) => {
                    iconRefs.current[idx] = el;
                  }}
                  className="dock-icon-wrap"
                  onMouseEnter={() => setHoveredIdx(idx)}
                  onMouseLeave={() => setHoveredIdx((cur) => (cur === idx ? null : cur))}
                  style={{
                    position: "relative",
                    width: effectiveBaseSize,
                    height: effectiveBaseSize,
                    flexShrink: 0,
                    transformOrigin: "bottom center",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <button
                    type="button"
                    className={`dock-icon-btn ${isBouncing ? "bouncing" : ""}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (entry.kind === "launcher") {
                        togglePanel("launchpad");
                      } else {
                        handleActivate(entry.item);
                      }
                    }}
                    onMouseDown={(e) => {
                      if (e.button === 0) {
                        e.preventDefault();
                      } else if (e.button === 1 && entry.kind === "app") {
                        e.preventDefault();
                        e.stopPropagation();
                      }
                    }}
                    onAuxClick={(e) => {
                      if (e.button === 1 && entry.kind === "app") {
                        e.preventDefault();
                        e.stopPropagation();
                        handleMiddleClose(entry.item);
                      }
                    }}
                    onContextMenu={(e) => {
                      if (entry.kind === "app") {
                        handleOpenContextMenu(e, entry.item);
                      } else {
                        e.preventDefault();
                      }
                    }}
                    style={{
                      width: "100%",
                      height: "100%",
                    }}
                  >
                    {entry.kind === "launcher" ? (
                      <div
                        className={`dock-util-badge ${
                          activePanel === "launchpad" ? "active" : ""
                        }`}
                        style={{ borderRadius: 13 }}
                      >
                        <Grip size={Math.round(effectiveBaseSize * 0.45)} />
                      </div>
                    ) : entry.item.iconDataUrl ? (
                      <img
                        src={entry.item.iconDataUrl}
                        alt={entry.item.name}
                        draggable={false}
                        style={{
                          width: "84%",
                          height: "84%",
                          objectFit: "contain",
                          filter: "drop-shadow(0 3px 6px rgba(0,0,0,0.42))",
                        }}
                      />
                    ) : (
                      <AppWindow
                        size={Math.round(effectiveBaseSize * 0.55)}
                        color="rgba(255,255,255,0.85)"
                      />
                    )}

                    {entry.kind === "app" && entry.item.running && (
                      <span
                        className={`dock-dot dock-dot-enter ${
                          entry.item.active
                            ? "active"
                            : entry.item.minimized
                            ? "minimized"
                            : "running"
                        }`}
                      />
                    )}
                  </button>

                  {showCloseBadge && (
                    <button
                      type="button"
                      className="dock-close-badge"
                      title="Cerrar aplicación"
                      aria-label={`Cerrar ${entry.item.name}`}
                      onMouseDown={(e) => {
                        e.stopPropagation();
                        e.preventDefault();
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        e.preventDefault();
                        handleMiddleClose(entry.item);
                      }}
                    >
                      <X size={9.5} strokeWidth={2.6} />
                    </button>
                  )}
                </div>
              </div>
            );
          };

          const trayCluster = (
            <div style={{ display: "inline-flex", alignItems: "center", gap, flexShrink: 0 }}>
              {/* Sleek Chevron Toggle for Background / Tray Overflow Apps */}
              <div
                onMouseEnter={() => {
                  setHoveredIdx(null);
                  setMouseX(null);
                }}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  width: CHEVRON_CLUSTER_W,
                  flexShrink: 0,
                }}
              >
                {!isFullWidth && (
                  <div
                    style={{
                      width: 1,
                      height: Math.round(effectiveBaseSize * 0.52),
                      background: "rgba(255, 255, 255, 0.2)",
                      flexShrink: 0,
                    }}
                  />
                )}
                <button
                  type="button"
                  className={`dock-chevron-btn ${activePanel === "tray-overflow" ? "active" : ""}`}
                  aria-label="Mostrar apps en segundo plano"
                  title="Apps en segundo plano"
                  aria-expanded={activePanel === "tray-overflow"}
                  onClick={(e) => {
                    e.stopPropagation();
                    togglePanel("tray-overflow");
                  }}
                >
                  <ChevronUp
                    size={15}
                    style={{
                      transform:
                        activePanel === "tray-overflow" ? "rotate(180deg)" : "rotate(0deg)",
                      transition: "transform 200ms cubic-bezier(0.34, 1.56, 0.64, 1)",
                    }}
                  />
                </button>
              </div>

              {settings.dockShowStatusTray && (
                <>
                  {/* Divider before Windows Status Tray */}
                  <div
                    style={{
                      width: 1,
                      height: Math.round(effectiveBaseSize * 0.58),
                      margin: "0 3px",
                      background: "rgba(255, 255, 255, 0.22)",
                      flexShrink: 0,
                    }}
                  />

                  {/* Built-in Windows System Status Tray (click toggles Control Center) */}
                  <button
                    ref={statusClusterRef}
                    type="button"
                    className={`dock-status-cluster ${
                      activePanel === "control-center" ? "active" : ""
                    }`}
                    onMouseEnter={() => setStatusHovered(true)}
                    onMouseLeave={() => setStatusHovered(false)}
                    onClick={(e) => {
                      e.stopPropagation();
                      togglePanel("control-center");
                    }}
                  >
                    <span
                      style={{
                        fontSize: 11,
                        fontWeight: 700,
                        letterSpacing: "0.02em",
                        opacity: 0.92,
                      }}
                    >
                      {sysStatus.keyboardLayout}
                    </span>

                    {timer.running && (
                      <span className="dock-timer-dot" title="Temporizador activo" />
                    )}

                    {sysStatus.hasBattery && (() => {
                      const isEnergySaver = Boolean(sysStatus.energySaverOn);
                      const isLowBattery = !isEnergySaver && sysStatus.batteryPct <= 18;
                      const batteryBorderColor = isEnergySaver
                        ? "#fb923c"
                        : "rgba(255,255,255,0.55)";
                      const batteryFillBg = isEnergySaver
                        ? undefined
                        : isLowBattery
                        ? "#f87171"
                        : "#34d399";
                      const batteryTitle = `Batería ${sysStatus.batteryPct}%${
                        isEnergySaver
                          ? " · Ahorro de energía"
                          : isLowBattery
                          ? " · Batería baja"
                          : ""
                      }${sysStatus.batteryCharging ? " · Cargando" : ""}`;

                      return (
                        <div
                          style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
                          title={batteryTitle}
                        >
                          <div style={{ display: "inline-flex", alignItems: "center" }}>
                            <div
                              className={isEnergySaver ? "battery-saver-shell" : undefined}
                              style={{
                                position: "relative",
                                width: 24,
                                height: 12,
                                borderRadius: 4,
                                borderWidth: 1.4,
                                borderStyle: "solid",
                                borderColor: batteryBorderColor,
                                padding: 1.5,
                                display: "flex",
                                alignItems: "center",
                              }}
                            >
                              <div
                                className={isEnergySaver ? "battery-saver-fill" : undefined}
                                style={{
                                  height: "100%",
                                  width: `${Math.max(8, sysStatus.batteryPct)}%`,
                                  borderRadius: 2,
                                  background: batteryFillBg,
                                }}
                              />
                              {sysStatus.batteryCharging ? (
                                <Zap
                                  size={8}
                                  fill={isEnergySaver ? "#1c1104" : "#ffffff"}
                                  color={isEnergySaver ? "#1c1104" : "#ffffff"}
                                  style={{
                                    position: "absolute",
                                    left: "50%",
                                    top: "50%",
                                    transform: "translate(-50%, -50%)",
                                    zIndex: 1,
                                  }}
                                />
                              ) : (
                                isEnergySaver && (
                                  <Leaf
                                    size={7.5}
                                    strokeWidth={2.6}
                                    color="#1c1104"
                                    style={{
                                      position: "absolute",
                                      left: "50%",
                                      top: "50%",
                                      transform: "translate(-50%, -50%)",
                                      zIndex: 1,
                                    }}
                                  />
                                )
                              )}
                            </div>
                            <div
                              style={{
                                width: 2,
                                height: 5,
                                marginLeft: 1,
                                borderRadius: "0 1.5px 1.5px 0",
                                background: batteryBorderColor,
                                flexShrink: 0,
                              }}
                            />
                          </div>
                          <span
                            className={`tabular-nums${isEnergySaver ? " battery-saver-label" : ""}`}
                            style={{ fontSize: 11, fontWeight: 650 }}
                          >
                            {sysStatus.batteryPct}
                          </span>
                        </div>
                      );
                    })()}

                    <div
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 6,
                        opacity: 0.92,
                      }}
                    >
                      {sysStatus.wifiConnected ? (
                        <Wifi size={13.5} />
                      ) : (
                        <WifiOff size={13.5} opacity={0.55} />
                      )}
                      {audio.muted ? <VolumeX size={14} opacity={0.7} /> : <Volume2 size={14} />}
                    </div>

                    <div
                      className="tabular-nums"
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "flex-end",
                        lineHeight: 1.15,
                        paddingLeft: 2,
                      }}
                    >
                      <span style={{ fontSize: 11.5, fontWeight: 650 }}>{timeStr}</span>
                      <span
                        style={{
                          fontSize: 9.5,
                          color: "rgba(255,255,255,0.68)",
                          textTransform: "capitalize",
                        }}
                      >
                        {dateStr}
                      </span>
                    </div>
                  </button>
                </>
              )}
            </div>
          );

          if (isFullWidth) {
            return (
              <>
                <div style={{ display: "inline-flex", alignItems: "center", flexShrink: 0 }}>
                  {orderedEntries[0] ? renderSlot(orderedEntries[0], 0) : null}
                </div>
                <div
                  style={{
                    position: "absolute",
                    left: "50%",
                    top: 0,
                    bottom: 0,
                    transform: "translateX(-50%)",
                    display: "inline-flex",
                    alignItems: "center",
                    gap,
                  }}
                >
                  {orderedEntries.slice(1).map((entry, offset) => renderSlot(entry, offset + 1))}
                </div>
                {trayCluster}
              </>
            );
          }

          return (
            <>
              {orderedEntries.map((entry, idx) => renderSlot(entry, idx))}
              {trayCluster}
            </>
          );
        })()}
      </div>
    </div>
  );
}

function computeTrayMenuHeight(app: BackgroundAppDto): number {
  return app.isSelf ? 72 : app.exePath ? 158 : 128;
}

function computeMenuHeight(item: DockItemDto): number {
  let rows = 2; // Título + Abrir/Enfocar
  if (item.exePath) rows += 1; // Nueva ventana
  if (item.pinned || item.exePath) rows += 1; // Quitar o Fijar
  if (item.running) rows += 1; // Cerrar ventana(s)
  return 14 + rows * 28;
}
