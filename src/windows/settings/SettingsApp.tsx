import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Activity,
  AppWindow,
  ArrowDown,
  ArrowUp,
  CalendarDays,
  CheckCircle2,
  CheckSquare,
  Clock,
  CloudSun,
  Cpu,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Folder,
  LayoutGrid,
  Lock,
  Minus,
  Monitor,
  Music2,
  PanelRight,
  Pin,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Square,
  StickyNote,
  Timer,
  Trash2,
  Unlock,
  Upload,
  Wifi,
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
import {
  DEFAULT_OPTICS,
  LiquidGlassCanvas,
  OPTICS_PRESETS,
  loadSavedOptics,
  saveOptics,
  type GlassCapsule,
  type GlassOptics,
} from "../../engine/LiquidGlassCanvas";
import type { DesktopWidgetConfig } from "../desktop-widget/DesktopWidgetApp";
import type { AudioStateDto, DockItemDto } from "../dock/DockApp";
import type { Diagnostics } from "../notch/MetricsTab";
import {
  DEFAULT_APP_SETTINGS,
  applyAccentColor,
  type AppSettings,
  type DockStackConfig,
} from "../../shared/settings";

type SettingsSection = "optics" | "dock" | "notch" | "edge" | "widgets" | "system";
type SettingsOrigin = "notch" | "dock" | "center";

function parseOrigin(origin?: string | null): SettingsOrigin {
  if (origin === "notch" || origin === "dock" || origin === "center") {
    return origin;
  }
  return "center";
}

function getOriginCapsule(origin: SettingsOrigin, w: number, h: number): GlassCapsule {
  if (origin === "notch") {
    return { x: (w - 190) / 2, y: 6, w: 190, h: 42, radius: 22 };
  }
  if (origin === "dock") {
    return { x: (w - 220) / 2, y: h - 52, w: 220, h: 46, radius: 22 };
  }
  return { x: (w - 260) / 2, y: (h - 180) / 2, w: 260, h: 180, radius: 28 };
}

function applyShellEmergeStyle(
  el: HTMLDivElement | null,
  origin: SettingsOrigin,
  pW: number,
  pY: number,
  contentAlpha: number
) {
  if (!el) return;
  const cW = Math.max(0, Math.min(1, pW));
  const cY = Math.max(0, Math.min(1, pY));
  const overW = pW > 1 ? Math.min(0.015, (pW - 1) * 0.65) : 0;
  const overY = pY > 1 ? Math.min(0.015, (pY - 1) * 0.65) : 0;
  const scaleX = (origin === "center" ? 0.84 + 0.16 * cW : 0.74 + 0.26 * cW) + overW;
  const scaleY = (origin === "center" ? 0.88 + 0.12 * cY : 0.66 + 0.34 * cY) + overY;
  const translateY =
    origin === "notch" ? (1 - cY) * -20 : origin === "dock" ? (1 - cY) * 20 : 0;
  el.style.transformOrigin =
    origin === "notch" ? "50% 0%" : origin === "dock" ? "50% 100%" : "50% 50%";
  el.style.willChange = "transform, opacity";
  el.style.transform = `translate3d(0, ${translateY.toFixed(2)}px, 0) scale(${scaleX.toFixed(4)}, ${scaleY.toFixed(4)})`;
  el.style.opacity = Math.max(0, Math.min(1, contentAlpha)).toFixed(3);
}

interface BrightnessProbe {
  level: number;
  supported: boolean;
  source: string;
  wmiCount?: number;
  ddcCount?: number;
}

interface AppMemoryStats {
  rustRamMb: number;
  webviewRamMb: number;
  totalRamMb: number;
  processCount: number;
}

interface UpdateCheckResultDto {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  pubDate: string;
  notes: string;
  downloadUrl: string;
  sha256: string;
  sizeBytes: number;
  releaseUrl: string;
  checkedAtMs: number;
  source: string;
}

interface UpdateProgressDto {
  stage: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  message: string;
}

interface MonitorInfoDto {
  index: number;
  deviceName: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
  workX: number;
  workY: number;
  workW: number;
  workH: number;
  scale: number;
  isPrimary: boolean;
}

function extractFolderName(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "Carpeta";
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cleaned;
}

const HOURS_24 = Array.from({ length: 24 }, (_, h) => h);

const VALID_SECTIONS: SettingsSection[] = [
  "optics",
  "dock",
  "notch",
  "edge",
  "widgets",
  "system",
];

const ACCENT_SWATCHES = [
  { hex: "#38bdf8", name: "Azul Cielo" },
  { hex: "#818cf8", name: "Índigo" },
  { hex: "#a855f7", name: "Amatista" },
  { hex: "#ec4899", name: "Magenta" },
  { hex: "#34d399", name: "Esmeralda" },
  { hex: "#fbbf24", name: "Ámbar" },
  { hex: "#f87171", name: "Coral" },
];

const TINT_SWATCHES = [
  { hex: "#0e1016", name: "Obsidiana" },
  { hex: "#0c1324", name: "Noche Azul" },
  { hex: "#141022", name: "Ciruela" },
  { hex: "#0b1716", name: "Bosque" },
  { hex: "#18181b", name: "Grafito" },
  { hex: "#1b1412", name: "Cálido" },
];

const WIDGET_CATALOG = [
  {
    kind: "clock",
    label: "Reloj y Fecha",
    desc: "Hora y calendario minimalista",
    icon: <Clock size={15} color="#38bdf8" />,
  },
  {
    kind: "music",
    label: "Reproductor SMTC",
    desc: "Carátula y controles multimedia",
    icon: <Music2 size={15} color="#a78bfa" />,
  },
  {
    kind: "metrics",
    label: "CPU / GPU / RAM",
    desc: "Telemetría en vivo del sistema",
    icon: <Activity size={15} color="#34d399" />,
  },
  {
    kind: "pomodoro",
    label: "Pomodoro",
    desc: "Sincronizado con el Notch",
    icon: <Timer size={15} color="#fbbf24" />,
  },
  {
    kind: "notes",
    label: "Notas rápidas",
    desc: "Post-it con guardado automático",
    icon: <StickyNote size={15} color="#f472b6" />,
  },
  {
    kind: "todo",
    label: "Lista de tareas",
    desc: "Pendientes rápidos con barra de progreso",
    icon: <CheckSquare size={15} color="#38bdf8" />,
  },
  {
    kind: "weather",
    label: "Clima compacto",
    desc: "Temperatura, condición y humedad en vivo",
    icon: <CloudSun size={15} color="#fde68a" />,
  },
  {
    kind: "calendar",
    label: "Calendario mensual",
    desc: "Navegación de meses con día actual",
    icon: <CalendarDays size={15} color="#818cf8" />,
  },
  {
    kind: "network",
    label: "Monitor de red",
    desc: "Descarga, subida y gráfica en vivo",
    icon: <Wifi size={15} color="#34d399" />,
  },
];

function parseInitialSection(tab: string | null): SettingsSection {
  if (tab && (VALID_SECTIONS as string[]).includes(tab)) {
    return tab as SettingsSection;
  }
  return "optics";
}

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
  const [appVersion, setAppVersion] = useState("2.0.1");
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResultDto | null>(null);
  const [updateProgress, setUpdateProgress] = useState<UpdateProgressDto | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const importFileRef = useRef<HTMLInputElement | null>(null);
  const [navIndicator, setNavIndicator] = useState({ top: 0, height: 0, ready: false });
  const navBtnRefs = useRef<Partial<Record<SettingsSection, HTMLButtonElement | null>>>({});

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
          source: prev?.source ?? "Sistema",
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
  }, [section, widgets.length]);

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
            `Error al guardar: ${typeof err === "string" ? err : "ajuste revertido"}`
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
      name: extractFolderName(cleanPath),
      path: cleanPath,
      viewMode: stackViewModeDraft,
    };
    setField("dockStacks", [...current, nextStack]);
    setStackPathDraft("");
    flashStatus(`Stack "${nextStack.name}" agregado`);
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
      flashStatus("Perfil exportado a lumina-glass-profile.json");
    } catch {
      flashStatus("No se pudo exportar el perfil");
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
      flashStatus("Perfil importado correctamente");
    } catch {
      flashStatus("Archivo de perfil inválido o no compatible");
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
    { id: "optics", label: "Óptica Glass", icon: <Sparkles size={15} /> },
    { id: "dock", label: "Dock y Launchpad", icon: <AppWindow size={15} /> },
    { id: "notch", label: "Notch", icon: <Monitor size={15} /> },
    { id: "edge", label: "Panel Lateral", icon: <PanelRight size={15} /> },
    { id: "widgets", label: `Widgets (${widgets.length})`, icon: <LayoutGrid size={15} /> },
    { id: "system", label: "Sistema y Diagnóstico", icon: <Cpu size={15} /> },
  ];

  const bandTopPct = Math.round(settings.edgeBandTop * 100);
  const bandBottomPct = Math.round(settings.edgeBandBottom * 100);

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
      <LiquidGlassCanvas
        windowId="settings"
        active={true}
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
            Studio de Personalización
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
            {statusMsg || "Cambios en tiempo real"}
          </span>
        </div>

        <div className="settings-win-controls">
          <button
            type="button"
            className="settings-win-btn"
            title="Minimizar"
            aria-label="Minimizar ventana"
            onClick={() => void getCurrentWindow().minimize().catch(() => {})}
          >
            <Minus size={13} />
          </button>
          <button
            type="button"
            className="settings-win-btn"
            title="Maximizar / Restaurar"
            aria-label="Maximizar o restaurar ventana"
            onClick={() => void getCurrentWindow().toggleMaximize().catch(() => {})}
          >
            <Square size={11} />
          </button>
          <button
            type="button"
            className="settings-win-btn close"
            title="Cerrar"
            aria-label="Cerrar ventana"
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
                    title={`Nueva versión v${updateInfo.latestVersion} disponible`}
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
              Todos los ajustes se aplican al instante sobre el Notch, Dock, HUD lateral y Widgets.
            </div>
            {confirmQuitApp ? (
              <div
                className="settings-confirm-enter"
                style={{ display: "flex", flexDirection: "column", gap: 5 }}
              >
                <span style={{ fontSize: 10.5, color: "#fca5a5", fontWeight: 600 }}>
                  ¿Cerrar y restaurar barra de Windows?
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
                    Sí, salir
                  </button>
                  <button
                    type="button"
                    className="shelf-seg-btn"
                    style={{ flex: 1, justifyContent: "center" }}
                    onClick={() => setConfirmQuitApp(false)}
                  >
                    Cancelar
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
                <Power size={13} /> Salir de Lumina Glass
              </button>
            )}
          </div>
        </aside>

        {/* Right Scrollable Content */}
        <main className="settings-content glass-scroll">
          <div key={section} className="settings-section-enter">
          {/* SECTION 1: OPTICS GLASS */}
          {section === "optics" && (
            <div className="settings-stack">
              <SectionHeader
                title="Óptica Liquid Glass y Apariencia"
                subtitle="Ajusta el material del shader WebGL2, dispersión cromática y acento global."
                action={
                  <button
                    type="button"
                    className="shelf-seg-btn"
                    onClick={() => {
                      const resetOptics = { ...DEFAULT_OPTICS };
                      applyOptics(resetOptics, false);
                      commitSettings(
                        {
                          ...settingsRef.current,
                          accentColor: DEFAULT_APP_SETTINGS.accentColor,
                          mediaArtBgOpacity: DEFAULT_APP_SETTINGS.mediaArtBgOpacity,
                          musicReactiveGlass: DEFAULT_APP_SETTINGS.musicReactiveGlass,
                          glassOptics: resetOptics,
                        },
                        true
                      );
                      flashStatus("Óptica restablecida");
                    }}
                  >
                    <RotateCcw size={11.5} /> Restablecer óptica
                  </button>
                }
              />

              {/* Live Glass Preview Banner */}
              <div
                className="settings-preview-banner"
                style={{
                  background: `radial-gradient(circle at 18% 30%, ${settings.accentColor}44, transparent 52%), radial-gradient(circle at 82% 70%, #a855f744, transparent 55%), linear-gradient(135deg, #101829, #1c132b)`,
                }}
              >
                <div
                  className="settings-preview-pill"
                  style={{
                    background: `${optics.tintHex}${Math.round(
                      Math.min(0.92, Math.max(0.2, optics.tintAlpha)) * 255
                    )
                      .toString(16)
                      .padStart(2, "0")}`,
                    backdropFilter: `blur(${(optics.blur * 11).toFixed(1)}px) saturate(${(
                      optics.saturation * 100
                    ).toFixed(0)}%)`,
                    boxShadow: `inset 0 1px 0 rgba(255,255,255,${Math.min(
                      0.55,
                      0.14 * optics.rimStrength
                    ).toFixed(2)}), 0 12px ${Math.round(28 * optics.shadowStrength)}px rgba(0,0,0,0.55)`,
                    borderColor: `rgba(255,255,255,${Math.min(
                      0.45,
                      0.14 + 0.1 * optics.rimStrength
                    ).toFixed(2)})`,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <span
                      style={{
                        width: 10,
                        height: 10,
                        borderRadius: "50%",
                        background: settings.accentColor,
                        boxShadow: `0 0 10px ${settings.accentColor}`,
                      }}
                    />
                    <span style={{ fontSize: 13, fontWeight: 650 }}>Vista previa de material</span>
                  </div>
                  <div style={{ fontSize: 11, color: "rgba(255,255,255,0.68)" }} className="tabular-nums">
                    Blur {optics.blur.toFixed(2)} · Refrac {optics.refraction.toFixed(2)} · RGB{" "}
                    {optics.chromatic.toFixed(2)}
                  </div>
                </div>
              </div>

              {/* Material Presets */}
              <div className="settings-card">
                <div className="settings-card-title">Presets de Material</div>
                <div className="settings-preset-grid">
                  {OPTICS_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className={`settings-preset-card ${
                        activePresetId === preset.id ? "active" : ""
                      }`}
                      onClick={() => {
                        applyOptics({ ...preset.optics });
                        flashStatus(`Preset "${preset.name}" aplicado`);
                      }}
                    >
                      <div style={{ fontSize: 12, fontWeight: 650 }}>{preset.name}</div>
                      <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.58)", marginTop: 2 }}>
                        {preset.desc}
                      </div>
                    </button>
                  ))}
                </div>
              </div>

              {/* Shader Sliders */}
              <div className="settings-card">
                <div className="settings-card-title">Parámetros Ópticos del Shader WebGL2</div>
                <div className="settings-grid-2">
                  <SettingSlider
                    label="Desenfoque Kawase"
                    hint="Desde 0.10 cristalino hasta 2.80 difuso"
                    value={optics.blur}
                    min={0.1}
                    max={2.8}
                    step={0.05}
                    onChange={(v) => updateOpticField("blur", v)}
                  />
                  <SettingSlider
                    label="Refracción de borde"
                    hint="Curvatura óptica del bisel"
                    value={optics.refraction}
                    min={0}
                    max={2}
                    step={0.05}
                    onChange={(v) => updateOpticField("refraction", v)}
                  />
                  <SettingSlider
                    label="Aberración RGB"
                    hint="Separación prismática en bordes"
                    value={optics.chromatic}
                    min={0}
                    max={2}
                    step={0.05}
                    onChange={(v) => updateOpticField("chromatic", v)}
                  />
                  <SettingSlider
                    label="Opacidad de tinte"
                    hint="Densidad del vidrio oscuro"
                    value={optics.tintAlpha}
                    min={0.25}
                    max={0.85}
                    step={0.02}
                    onChange={(v) => updateOpticField("tintAlpha", v)}
                  />
                  <SettingSlider
                    label="Brillo especular (Rim)"
                    hint="Reflejo de luz en contorno"
                    value={optics.rimStrength}
                    min={0}
                    max={2}
                    step={0.05}
                    onChange={(v) => updateOpticField("rimStrength", v)}
                  />
                  <SettingSlider
                    label="Fusión líquida (smoothK)"
                    hint="Suavidad metaball al emerger paneles"
                    value={optics.smoothK}
                    min={0}
                    max={32}
                    step={1}
                    digits={0}
                    suffix=" px"
                    onChange={(v) => updateOpticField("smoothK", Math.round(v))}
                  />
                  <SettingSlider
                    label="Saturación de fondo"
                    hint="Intensidad de color detrás del vidrio"
                    value={optics.saturation}
                    min={0.5}
                    max={2.0}
                    step={0.05}
                    onChange={(v) => updateOpticField("saturation", v)}
                  />
                  <SettingSlider
                    label="Sombra ambiental"
                    hint="Profundidad debajo de cada cápsula"
                    value={optics.shadowStrength}
                    min={0}
                    max={1.5}
                    step={0.05}
                    onChange={(v) => updateOpticField("shadowStrength", v)}
                  />
                  <SettingSlider
                    label="Fondo de carátula en Centros de Control"
                    hint="Opacidad del color difuminado de la carátula en el reproductor del Notch y Dock"
                    value={Math.round((settings.mediaArtBgOpacity ?? 0.25) * 100)}
                    min={0}
                    max={85}
                    step={1}
                    digits={0}
                    suffix="%"
                    onChange={(v) => setField("mediaArtBgOpacity", Math.round(v) / 100)}
                  />
                </div>
                <div className="settings-toggle-list" style={{ marginTop: 12 }}>
                  <SettingToggle
                    label="Liquid Glass reactivo a la música"
                    desc="Deforma orgánicamente el cristal líquido del Dock y del Notch al ritmo del audio del sistema."
                    checked={settings.musicReactiveGlass}
                    onChange={(v) => setField("musicReactiveGlass", v)}
                  />
                </div>

                <div style={{ marginTop: 12, paddingTop: 12, borderTop: "1px solid rgba(255,255,255,0.08)" }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                    <div>
                      <div style={{ fontSize: 12, fontWeight: 600, color: "rgba(255,255,255,0.9)" }}>
                        Color adaptativo del cristal
                      </div>
                      <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.52)", marginTop: 1 }}>
                        Tiñe sutilmente el cristal usando la carátula en reproducción o tu fondo de pantalla.
                      </div>
                    </div>
                    <select
                      className="settings-select"
                      value={settings.adaptiveGlassColor ?? "off"}
                      onChange={(e) =>
                        setField(
                          "adaptiveGlassColor",
                          e.target.value as AppSettings["adaptiveGlassColor"]
                        )
                      }
                    >
                      <option value="off">Desactivado</option>
                      <option value="media">Carátula de música</option>
                      <option value="wallpaper">Fondo de pantalla</option>
                    </select>
                  </div>
                </div>
              </div>

              {/* Automatic Profiles */}
              <div className="settings-card">
                <div className="settings-card-title">Perfiles automáticos</div>
                <div className="settings-toggle-list">
                  <SettingToggle
                    label="Horario Día / Noche"
                    desc="Cambia automáticamente entre dos presets ópticos según la hora del día."
                    checked={Boolean(settings.autoThemeScheduleEnabled)}
                    onChange={(v) => setField("autoThemeScheduleEnabled", v)}
                  />
                  {settings.autoThemeScheduleEnabled && (
                    <div
                      className="settings-grid-2"
                      style={{
                        padding: "8px 10px",
                        borderRadius: 10,
                        background: "rgba(255,255,255,0.035)",
                        border: "1px solid rgba(255,255,255,0.08)",
                      }}
                    >
                      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                        <span style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.78)" }}>
                          Preset día
                        </span>
                        <select
                          className="settings-select"
                          value={settings.autoThemeDayPreset || "crystal"}
                          onChange={(e) => setField("autoThemeDayPreset", e.target.value)}
                        >
                          {OPTICS_PRESETS.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                        <span style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.78)" }}>
                          Hora día
                        </span>
                        <select
                          className="settings-select tabular-nums"
                          value={settings.autoThemeDayHour ?? 7}
                          onChange={(e) => setField("autoThemeDayHour", Number(e.target.value))}
                        >
                          {HOURS_24.map((h) => (
                            <option key={h} value={h}>
                              {String(h).padStart(2, "0")}:00
                            </option>
                          ))}
                        </select>
                      </label>
                      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                        <span style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.78)" }}>
                          Preset noche
                        </span>
                        <select
                          className="settings-select"
                          value={settings.autoThemeNightPreset || "obsidian"}
                          onChange={(e) => setField("autoThemeNightPreset", e.target.value)}
                        >
                          {OPTICS_PRESETS.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                        <span style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.78)" }}>
                          Hora noche
                        </span>
                        <select
                          className="settings-select tabular-nums"
                          value={settings.autoThemeNightHour ?? 19}
                          onChange={(e) => setField("autoThemeNightHour", Number(e.target.value))}
                        >
                          {HOURS_24.map((h) => (
                            <option key={h} value={h}>
                              {String(h).padStart(2, "0")}:00
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                  )}
                  <SettingToggle
                    label="Modo juego (pantalla completa)"
                    desc="Pausa la reactividad musical durante juegos o videos en pantalla completa."
                    checked={Boolean(settings.autoGameModeEnabled)}
                    onChange={(v) => setField("autoGameModeEnabled", v)}
                  />
                  <SettingToggle
                    label="Óptica económica en ahorro de batería"
                    desc="Cambia a Mate Minimal automáticamente mientras el ahorro de energía esté activo."
                    checked={Boolean(settings.autoBatteryOpticsEnabled)}
                    onChange={(v) => setField("autoBatteryOpticsEnabled", v)}
                  />
                </div>
              </div>

              {/* Colors */}
              <div className="settings-grid-2">
                <div className="settings-card">
                  <div className="settings-card-title">Color base del cristal</div>
                  <div className="settings-swatch-row">
                    {TINT_SWATCHES.map((sw) => (
                      <button
                        key={sw.hex}
                        type="button"
                        title={sw.name}
                        className={`settings-swatch ${
                          optics.tintHex.toLowerCase() === sw.hex ? "active" : ""
                        }`}
                        style={{ background: sw.hex }}
                        onClick={() => updateOpticField("tintHex", sw.hex)}
                      />
                    ))}
                    <label className="settings-color-picker" title="Elegir color personalizado">
                      <input
                        type="color"
                        value={optics.tintHex}
                        onChange={(e) => updateOpticField("tintHex", e.target.value)}
                      />
                      <span>{optics.tintHex}</span>
                    </label>
                  </div>
                </div>

                <div className="settings-card">
                  <div className="settings-card-title">Color de acento global</div>
                  <div className="settings-swatch-row">
                    {ACCENT_SWATCHES.map((sw) => (
                      <button
                        key={sw.hex}
                        type="button"
                        title={sw.name}
                        className={`settings-swatch ${
                          settings.accentColor.toLowerCase() === sw.hex ? "active" : ""
                        }`}
                        style={{ background: sw.hex }}
                        onClick={() => setField("accentColor", sw.hex)}
                      />
                    ))}
                    <label className="settings-color-picker" title="Elegir color personalizado">
                      <input
                        type="color"
                        value={settings.accentColor}
                        onChange={(e) => setField("accentColor", e.target.value)}
                      />
                      <span>{settings.accentColor}</span>
                    </label>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* SECTION 2: DOCK & LAUNCHPAD */}
          {section === "dock" && (
            <div className="settings-stack">
              <SectionHeader
                title="Dock y Launchpad"
                subtitle="Personaliza la barra inferior Liquid Glass, lupa, bandeja y cuadrícula de apps."
                action={
                  <button
                    type="button"
                    className="shelf-seg-btn"
                    onClick={() => {
                      void invoke<AppSettings>("restore_windows_taskbar")
                        .then((saved) => {
                          lastCommittedRef.current = saved;
                          settingsRef.current = saved;
                          setSettings(saved);
                          flashStatus("Barra de tareas restaurada");
                        })
                        .catch(() => {});
                    }}
                  >
                    <RotateCcw size={11.5} /> Restaurar barra de Windows
                  </button>
                }
              />

              <div className="settings-card">
                <div className="settings-card-title">Comportamiento del Dock</div>
                <div className="settings-toggle-list">
                  <SettingToggle
                    label="Mostrar Dock inferior Liquid Glass"
                    desc="Activa la barra inferior y el menú de inicio integrado"
                    checked={settings.dockEnabled}
                    onChange={(v) =>
                      commitSettings({
                        ...settings,
                        dockEnabled: v,
                        dockHideTaskbar: v ? settings.dockHideTaskbar : false,
                      })
                    }
                  />
                  <SettingToggle
                    label="Reemplazar barra de tareas de Windows"
                    desc="Oculta automáticamente la barra nativa (se restaura al salir o ante fallos)"
                    checked={settings.dockHideTaskbar}
                    disabled={!settings.dockEnabled}
                    onChange={(v) => setField("dockHideTaskbar", v)}
                  />
                  <SettingToggle
                    label="Efecto lupa al pasar el cursor"
                    desc="Agranda de forma elástica los iconos cercanos al puntero"
                    checked={settings.dockMagnification}
                    disabled={!settings.dockEnabled}
                    onChange={(v) => setField("dockMagnification", v)}
                  />
                  <SettingToggle
                    label="Deformación líquida del Dock al hacer zoom"
                    desc="Expande y abomba el cristal siguiendo el cursor durante la lupa"
                    checked={settings.dockLiquidDeform}
                    disabled={!settings.dockEnabled || !settings.dockMagnification}
                    onChange={(v) => setField("dockLiquidDeform", v)}
                  />
                  <SettingToggle
                    label="Abrir Launchpad con la tecla Windows"
                    desc="Intercepta la tecla Win manteniendo intactos atajos como Win+E, Win+D o Win+L"
                    checked={settings.dockInterceptWinKey}
                    disabled={!settings.dockEnabled}
                    onChange={(v) => setField("dockInterceptWinKey", v)}
                  />
                  <SettingToggle
                    label="Mostrar bandeja de estado (Idioma, Batería, Wi-Fi, Reloj)"
                    desc="Al hacer clic abre el Centro de Control"
                    checked={settings.dockShowStatusTray}
                    disabled={!settings.dockEnabled}
                    onChange={(v) => setField("dockShowStatusTray", v)}
                  />
                  <SettingToggle
                    label="Formato de reloj de 24 horas"
                    desc="Se aplica al reloj del Dock y del Notch"
                    checked={settings.dockClock24h}
                    disabled={!settings.dockEnabled && !settings.notchEnabled}
                    onChange={(v) => setField("dockClock24h", v)}
                  />
                  <SettingToggle
                    label="Mostrar métricas en pie del Launchpad"
                    desc="Muestra uso de CPU, RAM y tiempo encendido debajo de las apps"
                    checked={settings.launchpadShowMetrics}
                    disabled={!settings.dockEnabled}
                    onChange={(v) => setField("launchpadShowMetrics", v)}
                  />
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 12,
                      padding: "6px 8px",
                      opacity: settings.dockEnabled ? 1 : 0.45,
                    }}
                  >
                    <div>
                      <div style={{ fontSize: 12.5, fontWeight: 550, color: "rgba(255,255,255,0.92)" }}>
                        Monitor del Dock
                      </div>
                      <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.52)", marginTop: 1 }}>
                        Elige en qué pantalla aparece el Dock principal
                      </div>
                    </div>
                    <select
                      className="settings-select"
                      disabled={!settings.dockEnabled}
                      value={settings.dockMonitorIndex ?? -1}
                      onChange={(e) => setField("dockMonitorIndex", Number(e.target.value))}
                    >
                      <option value={-1}>Primario</option>
                      {monitors.map((m) => (
                        <option key={`${m.index}-${m.deviceName}`} value={m.index}>
                          {m.label || `Monitor ${m.index + 1}`} ({m.w}×{m.h})
                        </option>
                      ))}
                    </select>
                  </div>
                  <SettingToggle
                    label="Replicar Dock en monitores secundarios"
                    desc="Muestra una copia sincronizada del Dock en pantallas adicionales"
                    checked={Boolean(settings.dockDuplicateSecondary)}
                    disabled={!settings.dockEnabled}
                    onChange={(v) => setField("dockDuplicateSecondary", v)}
                  />
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-title">Estilo visual del Dock</div>
                <div style={{ opacity: settings.dockEnabled ? 1 : 0.45 }}>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 8 }}>
                    {(
                      [
                        {
                          id: "floating",
                          title: "Flotante",
                          desc: "Píldora flotante separada del borde inferior.",
                        },
                        {
                          id: "notch",
                          title: "Notch inferior",
                          desc: "Muesca integrada al borde inferior con curvas cóncavas Liquid Glass.",
                        },
                        {
                          id: "full-width",
                          title: "Ancho completo",
                          desc: "Barra de extremo a extremo con Launchpad a la izquierda, apps centradas y bandeja a la derecha.",
                        },
                      ] as const
                    ).map((styleOpt) => (
                      <button
                        key={styleOpt.id}
                        type="button"
                        disabled={!settings.dockEnabled}
                        className={`settings-preset-card ${
                          settings.dockVisualStyle === styleOpt.id ? "active" : ""
                        }`}
                        onClick={() => setField("dockVisualStyle", styleOpt.id)}
                      >
                        <div style={{ fontSize: 12.5, fontWeight: 650, marginBottom: 2 }}>
                          {styleOpt.title}
                        </div>
                        <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.58)", lineHeight: 1.35 }}>
                          {styleOpt.desc}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-title">Modo de visualización</div>
                <div style={{ opacity: settings.dockEnabled ? 1 : 0.45 }}>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                    {(
                      [
                        {
                          id: "fixed",
                          title: "Fijo",
                          desc: "Siempre visible reservando espacio inferior para que ninguna ventana lo tape.",
                        },
                        {
                          id: "smart",
                          title: "Inteligente",
                          desc: "Se oculta deslizando fuera del borde inferior sin muesca solo cuando una ventana ocupa el borde inferior.",
                        },
                      ] as const
                    ).map((mode) => (
                      <button
                        key={mode.id}
                        type="button"
                        disabled={!settings.dockEnabled}
                        className={`settings-preset-card ${
                          settings.dockDisplayMode === mode.id ? "active" : ""
                        }`}
                        onClick={() =>
                          commitSettings({
                            ...settingsRef.current,
                            dockDisplayMode: mode.id,
                            dockAutoHide: mode.id === "smart",
                          })
                        }
                      >
                        <div style={{ fontSize: 12.5, fontWeight: 650, marginBottom: 2 }}>
                          {mode.title}
                        </div>
                        <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.58)", lineHeight: 1.35 }}>
                          {mode.desc}
                        </div>
                      </button>
                    ))}
                  </div>
                  {settings.dockDisplayMode === "smart" && (
                    <div style={{ marginTop: 12 }}>
                      <SettingSlider
                        label="Espera en modo inteligente"
                        hint="Tiempo antes de deslizar el Dock fuera del borde inferior cuando una ventana ocupa el borde"
                        value={settings.dockSmartHideDelayMs}
                        min={300}
                        max={15000}
                        step={100}
                        digits={0}
                        suffix=" ms"
                        disabled={!settings.dockEnabled}
                        onChange={(v) => setField("dockSmartHideDelayMs", Math.round(v))}
                      />
                    </div>
                  )}
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-title">Dimensiones, Animación y Launchpad</div>
                <div className="settings-grid-2">
                  <SettingSlider
                    label="Tamaño base de iconos"
                    value={settings.dockIconSize}
                    min={36}
                    max={64}
                    step={2}
                    digits={0}
                    suffix=" px"
                    disabled={!settings.dockEnabled}
                    onChange={(v) => setField("dockIconSize", Math.round(v))}
                  />
                  <SettingSlider
                    label="Aumento de lupa máximo"
                    value={settings.dockMagnificationScale}
                    min={1.05}
                    max={1.8}
                    step={0.05}
                    suffix="x"
                    disabled={!settings.dockEnabled || !settings.dockMagnification}
                    onChange={(v) => setField("dockMagnificationScale", v)}
                  />
                  <SettingSlider
                    label="Separación inferior del Dock"
                    value={settings.dockBottomMargin}
                    min={0}
                    max={32}
                    step={1}
                    digits={0}
                    suffix=" px"
                    disabled={!settings.dockEnabled || settings.dockVisualStyle !== "floating"}
                    onChange={(v) => setField("dockBottomMargin", Math.round(v))}
                  />
                  <SettingSlider
                    label="Columnas del Launchpad"
                    value={settings.launchpadColumns}
                    min={6}
                    max={11}
                    step={1}
                    digits={0}
                    disabled={!settings.dockEnabled}
                    onChange={(v) => setField("launchpadColumns", Math.round(v))}
                  />
                  <SettingSlider
                    label="Velocidad de animaciones"
                    hint="Escala todos los resortes físicos (0.6x lento - 1.6x ágil)"
                    value={settings.animationSpeed}
                    min={0.6}
                    max={1.6}
                    step={0.05}
                    suffix="x"
                    onChange={(v) => setField("animationSpeed", v)}
                  />
                </div>
              </div>

              {/* Pinned Dock Apps Manager */}
              <div className="settings-card">
                <div className="settings-card-title">
                  Aplicaciones fijadas en el Dock ({pinnedDockApps.length})
                </div>
                {pinnedDockApps.length === 0 ? (
                  <div style={{ fontSize: 12, color: "rgba(255,255,255,0.55)" }}>
                    No hay aplicaciones fijadas. Usa clic derecho en cualquier app o el icono de pin en el Launchpad.
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {pinnedDockApps.map((item, idx) => (
                      <div key={item.id} className="settings-pin-row">
                        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                          {item.iconDataUrl ? (
                            <img
                              src={item.iconDataUrl}
                              alt=""
                              style={{ width: 22, height: 22, objectFit: "contain", flexShrink: 0 }}
                            />
                          ) : (
                            <AppWindow size={18} color="rgba(255,255,255,0.75)" />
                          )}
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 12.5, fontWeight: 600 }}>{item.name}</div>
                            <div
                              style={{
                                fontSize: 10,
                                color: "rgba(255,255,255,0.48)",
                                whiteSpace: "nowrap",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                maxWidth: 420,
                              }}
                            >
                              {item.exePath}
                            </div>
                          </div>
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                          <button
                            type="button"
                            className="shelf-icon-btn"
                            title="Subir"
                            disabled={idx === 0}
                            onClick={() => movePinnedApp(idx, -1)}
                          >
                            <ArrowUp size={13} />
                          </button>
                          <button
                            type="button"
                            className="shelf-icon-btn"
                            title="Bajar"
                            disabled={idx === pinnedDockApps.length - 1}
                            onClick={() => movePinnedApp(idx, 1)}
                          >
                            <ArrowDown size={13} />
                          </button>
                          <button
                            type="button"
                            className="shelf-icon-btn"
                            title="Quitar del Dock"
                            style={{ color: "#f87171" }}
                            onClick={() => {
                              void invoke<DockItemDto[]>("dock_unpin_item", { id: item.id })
                                .then(setDockItems)
                                .catch(() => {});
                            }}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Dock Stacks Manager */}
              <div className="settings-card">
                <div className="settings-card-title">
                  Carpetas / Stacks en el Dock ({(settings.dockStacks ?? []).length})
                </div>
                <div style={{ fontSize: 11, color: "rgba(255,255,255,0.54)", marginBottom: 10 }}>
                  Pega la ruta de una carpeta para fijarla como Stack en el Dock. También puedes arrastrar cualquier carpeta directamente sobre el Dock para agregarla automáticamente.
                </div>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    addDockStack();
                  }}
                  style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 10 }}
                >
                  <input
                    type="text"
                    className="settings-input"
                    value={stackPathDraft}
                    placeholder="C:\Users\TuUsuario\Downloads"
                    onChange={(e) => setStackPathDraft(e.target.value)}
                    style={{ flex: 1, minWidth: 220 }}
                  />
                  <div style={{ display: "flex", gap: 4 }}>
                    <button
                      type="button"
                      className={`shelf-seg-btn ${stackViewModeDraft === "grid" ? "active" : ""}`}
                      onClick={() => setStackViewModeDraft("grid")}
                    >
                      Cuadrícula
                    </button>
                    <button
                      type="button"
                      className={`shelf-seg-btn ${stackViewModeDraft === "list" ? "active" : ""}`}
                      onClick={() => setStackViewModeDraft("list")}
                    >
                      Lista
                    </button>
                  </div>
                  <button
                    type="submit"
                    className="shelf-seg-btn active"
                    disabled={!stackPathDraft.trim()}
                  >
                    <Plus size={12} /> Agregar
                  </button>
                </form>

                {(settings.dockStacks ?? []).length === 0 ? (
                  <div style={{ fontSize: 11.5, color: "rgba(255,255,255,0.48)" }}>
                    Aún no hay carpetas fijadas como Stacks.
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {(settings.dockStacks ?? []).map((st) => (
                      <div key={st.id} className="settings-pin-row">
                        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                          <Folder size={16} color="var(--accent)" style={{ flexShrink: 0 }} />
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 12.5, fontWeight: 600 }}>{st.name}</div>
                            <div
                              style={{
                                fontSize: 10,
                                color: "rgba(255,255,255,0.48)",
                                whiteSpace: "nowrap",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                maxWidth: 400,
                              }}
                              title={st.path}
                            >
                              {st.path}
                            </div>
                          </div>
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                          <button
                            type="button"
                            className="shelf-seg-btn"
                            onClick={() => toggleStackViewMode(st.id)}
                            title="Cambiar vista"
                          >
                            {st.viewMode === "list" ? "Lista" : "Cuadrícula"}
                          </button>
                          <button
                            type="button"
                            className="shelf-icon-btn"
                            title="Quitar Stack"
                            style={{ color: "#f87171" }}
                            onClick={() => removeDockStack(st.id)}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* SECTION 3: NOTCH */}
          {section === "notch" && (
            <div className="settings-stack">
              <SectionHeader
                title="Isla Dinámica (Notch)"
                subtitle="Configura visibilidad, expansión al pasar el cursor, tamaño compacto y pestaña inicial."
              />

              <div className="settings-card">
                <div className="settings-card-title">Visibilidad y Actividad en Vivo</div>
                <div className="settings-toggle-list">
                  <SettingToggle
                    label="Activar isla dinámica (Notch superior)"
                    desc="Muestra la cápsula superior centrada con música, reloj, métricas y bandeja"
                    checked={settings.notchEnabled}
                    onChange={(v) => setField("notchEnabled", v)}
                  />
                  <SettingToggle
                    label="Expandir automáticamente al pasar el cursor"
                    desc="Solo en modo Fijo. En modo Inteligente el modo extendido se abre con clic."
                    checked={settings.notchAutoExpand}
                    disabled={!settings.notchEnabled || settings.notchDisplayMode === "smart"}
                    onChange={(v) => setField("notchAutoExpand", v)}
                  />
                  <SettingToggle
                    label="Mostrar reproducción de música en modo compacto"
                    desc="Visualiza carátula, título y ecualizador animado cuando hay audio activo"
                    checked={settings.notchShowMedia}
                    disabled={!settings.notchEnabled}
                    onChange={(v) => setField("notchShowMedia", v)}
                  />
                  <SettingToggle
                    label="Mostrar reloj en modo compacto"
                    desc="Se muestra cuando no hay música reproduciéndose"
                    checked={settings.notchShowClock}
                    disabled={!settings.notchEnabled}
                    onChange={(v) => setField("notchShowClock", v)}
                  />
                  <SettingToggle
                    label="Manejar notificaciones de Windows en el Notch"
                    desc="Intercepta y presenta las notificaciones recientes dentro de la isla"
                    checked={settings.notchHandleNotifications}
                    disabled={!settings.notchEnabled}
                    onChange={(v) => setField("notchHandleNotifications", v)}
                  />
                  <SettingToggle
                    label="Ocultar banners nativos de Windows"
                    desc="Evita que los avisos emergentes nativos se superpongan al Notch"
                    checked={settings.notchSuppressWindowsToasts}
                    disabled={!settings.notchEnabled || !settings.notchHandleNotifications}
                    onChange={(v) => setField("notchSuppressWindowsToasts", v)}
                  />
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 12,
                      padding: "6px 8px",
                      opacity: settings.notchEnabled ? 1 : 0.45,
                    }}
                  >
                    <div>
                      <div style={{ fontSize: 12.5, fontWeight: 550, color: "rgba(255,255,255,0.92)" }}>
                        Monitor del Notch
                      </div>
                      <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.52)", marginTop: 1 }}>
                        Selecciona la pantalla donde se fijará la isla superior
                      </div>
                    </div>
                    <select
                      className="settings-select"
                      disabled={!settings.notchEnabled}
                      value={settings.notchMonitorIndex ?? -1}
                      onChange={(e) => setField("notchMonitorIndex", Number(e.target.value))}
                    >
                      <option value={-1}>Primario</option>
                      {monitors.map((m) => (
                        <option key={`${m.index}-${m.deviceName}`} value={m.index}>
                          {m.label || `Monitor ${m.index + 1}`} ({m.w}×{m.h})
                        </option>
                      ))}
                    </select>
                  </div>
                  <SettingToggle
                    label="Modo No Molestar"
                    desc="Silencia alertas y banners emergentes en el Notch"
                    checked={Boolean(settings.dndEnabled)}
                    disabled={!settings.notchEnabled}
                    onChange={(v) => setField("dndEnabled", v)}
                  />
                  <SettingToggle
                    label="Vincular No Molestar con Pomodoro"
                    desc="Activa No Molestar automáticamente durante tus sesiones de enfoque"
                    checked={Boolean(settings.dndLinkPomodoro)}
                    disabled={!settings.notchEnabled}
                    onChange={(v) => setField("dndLinkPomodoro", v)}
                  />
                  <SettingToggle
                    label="Letras sincronizadas en Música"
                    desc="Muestra letras desplazables en tiempo real dentro de la pestaña Música"
                    checked={Boolean(settings.notchShowLyrics)}
                    disabled={!settings.notchEnabled}
                    onChange={(v) => setField("notchShowLyrics", v)}
                  />
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-title">Estilo visual</div>
                <div style={{ opacity: settings.notchEnabled ? 1 : 0.45 }}>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                    {(
                      [
                        {
                          id: "island",
                          title: "Isla flotante",
                          desc: "Píldora flotante separada del borde superior.",
                        },
                        {
                          id: "notch",
                          title: "Notch macOS",
                          desc: "Muesca integrada al borde superior con curvas cóncavas Liquid Glass.",
                        },
                      ] as const
                    ).map((styleOpt) => (
                      <button
                        key={styleOpt.id}
                        type="button"
                        disabled={!settings.notchEnabled}
                        className={`settings-preset-card ${
                          settings.notchVisualStyle === styleOpt.id ? "active" : ""
                        }`}
                        onClick={() => setField("notchVisualStyle", styleOpt.id)}
                      >
                        <div style={{ fontSize: 12.5, fontWeight: 650, marginBottom: 2 }}>
                          {styleOpt.title}
                        </div>
                        <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.58)", lineHeight: 1.35 }}>
                          {styleOpt.desc}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-title">Modo de visualización</div>
                <div style={{ opacity: settings.notchEnabled ? 1 : 0.45 }}>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                    {(
                      [
                        {
                          id: "fixed",
                          title: "Fijo",
                          desc: "Siempre visible en la parte superior. Reserva el borde superior para que las ventanas maximizadas empiecen debajo de la isla sin superponerse.",
                        },
                        {
                          id: "smart",
                          title: "Inteligente",
                          desc: "Solo se oculta en una muesca Liquid Glass cuando hay una ventana maximizada o en pantalla completa. Pasa el cursor para modo compacto y haz clic para expandir.",
                        },
                      ] as const
                    ).map((mode) => (
                      <button
                        key={mode.id}
                        type="button"
                        disabled={!settings.notchEnabled}
                        className={`settings-preset-card ${
                          settings.notchDisplayMode === mode.id ? "active" : ""
                        }`}
                        onClick={() => setField("notchDisplayMode", mode.id)}
                      >
                        <div style={{ fontSize: 12.5, fontWeight: 650, marginBottom: 2 }}>
                          {mode.title}
                        </div>
                        <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.58)", lineHeight: 1.35 }}>
                          {mode.desc}
                        </div>
                      </button>
                    ))}
                  </div>
                  <div style={{ marginTop: 12 }}>
                    <SettingSlider
                      label="Espera en modo inteligente"
                      hint="Segundos antes de ocultarse en la muesca cuando hay una ventana maximizada"
                      value={settings.notchSmartHideDelayMs / 1000}
                      min={0.3}
                      max={15}
                      step={0.1}
                      digits={1}
                      suffix=" s"
                      disabled={!settings.notchEnabled || settings.notchDisplayMode !== "smart"}
                      onChange={(v) => setField("notchSmartHideDelayMs", Math.round(v * 1000))}
                    />
                  </div>
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-title">Geometría y Tiempos</div>
                <div className="settings-grid-2">
                  <SettingSlider
                    label="Ancho base compacto"
                    hint="Tamaño cuando no hay reproducción activa"
                    value={settings.notchCompactWidth}
                    min={180}
                    max={320}
                    step={4}
                    digits={0}
                    suffix=" px"
                    disabled={!settings.notchEnabled}
                    onChange={(v) => setField("notchCompactWidth", Math.round(v))}
                  />
                  <SettingSlider
                    label="Retardo al colapsar"
                    hint="Tiempo antes de cerrarse al retirar el cursor"
                    value={settings.notchCollapseDelayMs}
                    min={80}
                    max={1000}
                    step={20}
                    digits={0}
                    suffix=" ms"
                    disabled={!settings.notchEnabled}
                    onChange={(v) => setField("notchCollapseDelayMs", Math.round(v))}
                  />
                </div>

                <div style={{ marginTop: 14, opacity: settings.notchEnabled ? 1 : 0.45 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8 }}>
                    Pestaña predeterminada al abrir
                  </div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {(
                      [
                        { id: "control", label: "Centro de Control" },
                        { id: "music", label: "Música" },
                        { id: "clock", label: "Reloj" },
                        { id: "weather", label: "Clima" },
                        { id: "metrics", label: "Sistema" },
                        { id: "shelf", label: "Shelf" },
                      ] as const
                    ).map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        disabled={!settings.notchEnabled}
                        className={`shelf-seg-btn ${
                          settings.notchDefaultTab === t.id ? "active" : ""
                        }`}
                        onClick={() => setField("notchDefaultTab", t.id)}
                      >
                        {t.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* SECTION 4: SIDE HUD */}
          {section === "edge" && (
            <div className="settings-stack">
              <SectionHeader
                title="Panel Lateral Derecho (Brillo y Volumen)"
                subtitle="Ajusta la zona activa del borde derecho de la pantalla y su sensibilidad."
                action={
                  <button
                    type="button"
                    className={`shelf-seg-btn ${sideHudOpen ? "active" : ""}`}
                    onClick={() => {
                      void invoke<boolean>("toggle_side_hud_preview")
                        .then((open) => setSideHudOpen(Boolean(open)))
                        .catch(() => {});
                    }}
                  >
                    <Eye size={11.5} /> {sideHudOpen ? "Ocultar panel lateral" : "Probar panel lateral"}
                  </button>
                }
              />

              <div className="settings-card">
                <div className="settings-toggle-list">
                  <SettingToggle
                    label="Activar panel lateral en el borde derecho"
                    desc="Desliza brillo sincronizado y volumen maestro al acercar el cursor al borde derecho"
                    checked={settings.edgeEnabled}
                    onChange={(v) => setField("edgeEnabled", v)}
                  />
                  <SettingToggle
                    label="Seguir el monitor del cursor"
                    desc="Abre el panel lateral en la pantalla donde se encuentre el puntero"
                    checked={Boolean(settings.sideHudFollowCursorMonitor)}
                    disabled={!settings.edgeEnabled}
                    onChange={(v) => setField("sideHudFollowCursorMonitor", v)}
                  />
                </div>

                <div className="settings-grid-2" style={{ marginTop: 14 }}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                    <SettingSlider
                      label="Sensibilidad de disparo"
                      hint="Tiempo mínimo tocando el borde antes de abrir"
                      value={settings.edgeDwellMs}
                      min={30}
                      max={300}
                      step={5}
                      digits={0}
                      suffix=" ms"
                      disabled={!settings.edgeEnabled}
                      onChange={(v) => setField("edgeDwellMs", Math.round(v))}
                    />
                    <SettingSlider
                      label="Retardo al ocultar"
                      hint="Tiempo de gracia al alejar el cursor del panel"
                      value={settings.edgeHideDelayMs}
                      min={100}
                      max={800}
                      step={10}
                      digits={0}
                      suffix=" ms"
                      disabled={!settings.edgeEnabled}
                      onChange={(v) => setField("edgeHideDelayMs", Math.round(v))}
                    />
                    <SettingSlider
                      label="Ancho de zona activa"
                      hint="Píxeles desde el borde derecho"
                      value={settings.edgeTriggerMarginPx}
                      min={2}
                      max={16}
                      step={1}
                      digits={0}
                      suffix=" px"
                      disabled={!settings.edgeEnabled}
                      onChange={(v) => setField("edgeTriggerMarginPx", Math.round(v))}
                    />
                    <SettingSlider
                      label="Límite superior de franja"
                      value={bandTopPct}
                      min={0}
                      max={45}
                      step={1}
                      digits={0}
                      suffix="%"
                      disabled={!settings.edgeEnabled}
                      onChange={(v) => setField("edgeBandTop", v / 100)}
                    />
                    <SettingSlider
                      label="Límite inferior de franja"
                      value={bandBottomPct}
                      min={55}
                      max={100}
                      step={1}
                      digits={0}
                      suffix="%"
                      disabled={!settings.edgeEnabled}
                      onChange={(v) => setField("edgeBandBottom", v / 100)}
                    />
                  </div>

                  {/* Screen Edge Band Preview */}
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: 10,
                      padding: 12,
                      borderRadius: 14,
                      background: "rgba(255,255,255,0.035)",
                      border: "1px solid rgba(255,255,255,0.08)",
                      opacity: settings.edgeEnabled ? 1 : 0.45,
                    }}
                  >
                    <div style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.72)" }}>
                      Zona activa en tu pantalla
                    </div>
                    <div
                      style={{
                        position: "relative",
                        width: 210,
                        height: 122,
                        borderRadius: 10,
                        border: "2px solid rgba(255,255,255,0.22)",
                        background:
                          "linear-gradient(135deg, rgba(255,255,255,0.06), rgba(255,255,255,0.02))",
                        overflow: "hidden",
                      }}
                    >
                      <div
                        style={{
                          position: "absolute",
                          right: 0,
                          top: `${bandTopPct}%`,
                          height: `${Math.max(10, bandBottomPct - bandTopPct)}%`,
                          width: Math.max(4, settings.edgeTriggerMarginPx),
                          background: settings.accentColor,
                          boxShadow: `0 0 12px ${settings.accentColor}`,
                          borderRadius: "4px 0 0 4px",
                        }}
                      />
                    </div>
                    <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.55)" }} className="tabular-nums">
                      Franja vertical: {bandTopPct}% – {bandBottomPct}% ({settings.edgeTriggerMarginPx} px)
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* SECTION 5: WIDGETS */}
          {section === "widgets" && (
            <div className="settings-stack">
              <SectionHeader
                title="Widgets de Escritorio"
                subtitle="Fija, redimensiona, bloquea o cambia el estilo visual de cada widget en pantalla."
                action={
                  widgets.length > 0 ? (
                    <button
                      type="button"
                      className="shelf-seg-btn"
                      onClick={() => void invoke("toggle_all_widgets").catch(() => {})}
                    >
                      <Eye size={11.5} /> Mostrar / Ocultar todos
                    </button>
                  ) : undefined
                }
              />

              <div className="settings-card">
                <div className="settings-card-title">Catálogo de Widgets</div>
                <div className="settings-grid-2">
                  {WIDGET_CATALOG.map((item) => {
                    const pinned = widgets.find((w) => w.kind === item.kind);
                    return (
                      <div key={item.kind} className="settings-widget-card">
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                            <div
                              style={{
                                width: 32,
                                height: 32,
                                borderRadius: 10,
                                background: "rgba(255,255,255,0.08)",
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "center",
                                flexShrink: 0,
                              }}
                            >
                              {item.icon}
                            </div>
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: 12.5, fontWeight: 650 }}>{item.label}</div>
                              <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.55)" }}>
                                {pinned
                                  ? pinned.visible
                                    ? "Fijado en escritorio"
                                    : "Fijado (Oculto)"
                                  : item.desc}
                              </div>
                            </div>
                          </div>

                          {pinned ? (
                            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                              <button
                                type="button"
                                className="shelf-icon-btn"
                                title={pinned.visible ? "Ocultar widget" : "Mostrar widget"}
                                aria-label={pinned.visible ? `Ocultar ${item.label}` : `Mostrar ${item.label}`}
                                onClick={() =>
                                  void invoke("update_desktop_widget", {
                                    id: pinned.id,
                                    visible: !pinned.visible,
                                  }).catch(() => {})
                                }
                              >
                                {pinned.visible ? <Eye size={14} /> : <EyeOff size={14} />}
                              </button>
                              <button
                                type="button"
                                className="shelf-icon-btn"
                                title="Quitar del escritorio"
                                aria-label={`Quitar ${item.label}`}
                                style={{ color: "#f87171" }}
                                onClick={() =>
                                  void invoke("remove_desktop_widget", { id: pinned.id }).catch(
                                    () => {}
                                  )
                                }
                              >
                                <Trash2 size={14} />
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="shelf-seg-btn active"
                              onClick={() =>
                                void invoke("pin_desktop_widget", { kind: item.kind }).catch(
                                  () => {}
                                )
                              }
                            >
                              <Pin size={11} /> Fijar
                            </button>
                          )}
                        </div>

                        {pinned && (
                          <div className="settings-widget-controls">
                            <div style={{ display: "flex", gap: 4 }}>
                              {(["sm", "md", "lg"] as const).map((sz) => (
                                <button
                                  key={sz}
                                  type="button"
                                  className={`shelf-seg-btn ${pinned.scale === sz ? "active" : ""}`}
                                  style={{ padding: "2px 7px", fontSize: 10 }}
                                  onClick={() =>
                                    void invoke("update_desktop_widget", {
                                      id: pinned.id,
                                      scale: sz,
                                    }).catch(() => {})
                                  }
                                >
                                  {sz.toUpperCase()}
                                </button>
                              ))}
                            </div>

                            <div style={{ display: "flex", gap: 4 }}>
                              {(
                                [
                                  { id: "glass", label: "Cristal" },
                                  { id: "minimal", label: "Minimalista" },
                                ] as const
                              ).map((st) => (
                                <button
                                  key={st.id}
                                  type="button"
                                  className={`shelf-seg-btn ${
                                    pinned.style === st.id ? "active" : ""
                                  }`}
                                  style={{ padding: "2px 7px", fontSize: 10 }}
                                  onClick={() =>
                                    void invoke("update_desktop_widget", {
                                      id: pinned.id,
                                      style: st.id,
                                    }).catch(() => {})
                                  }
                                >
                                  {st.label}
                                </button>
                              ))}
                            </div>

                            <button
                              type="button"
                              className={`shelf-seg-btn ${pinned.locked ? "active" : ""}`}
                              style={{ padding: "2px 7px", fontSize: 10 }}
                              onClick={() =>
                                void invoke("update_desktop_widget", {
                                  id: pinned.id,
                                  locked: !pinned.locked,
                                }).catch(() => {})
                              }
                            >
                              {pinned.locked ? <Lock size={10} /> : <Unlock size={10} />}
                              {pinned.locked ? "Fijo" : "Libre"}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* SECTION 6: SYSTEM & DIAGNOSTICS */}
          {section === "system" && (
            <div className="settings-stack">
              <SectionHeader
                title="Sistema y Diagnóstico"
                subtitle="Inicio con Windows, detección de pantalla completa y estado en vivo del motor nativo."
              />

              <div className="settings-card">
                <div className="settings-card-title">Comportamiento General</div>
                <div className="settings-toggle-list">
                  <SettingToggle
                    label="Modo Ahorro de Recursos (RAM / Batería)"
                    desc="Reduce DXGI a 20 FPS con mayor compresión, blur ligero de 2 pases a ¼ de resolución, sondeo reducido y libera caché del Launchpad al cerrarlo."
                    checked={settings.powerSaverMode}
                    onChange={(v) => setField("powerSaverMode", v)}
                  />
                  <SettingToggle
                    label="Ocultar en juegos y pantalla completa"
                    desc="Pausa la captura DXGI, el dock y el hook de Windows cuando hay apps fullscreen"
                    checked={settings.hideInFullscreen}
                    onChange={(v) => setField("hideInFullscreen", v)}
                  />
                  <SettingToggle
                    label="Iniciar automáticamente con Windows"
                    desc="Registra Lumina Glass en HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run"
                    checked={settings.launchAtStartup}
                    onChange={(v) => setField("launchAtStartup", v)}
                  />
                </div>
              </div>

              <div className="settings-card">
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    marginBottom: 10,
                    flexWrap: "wrap",
                  }}
                >
                  <div className="settings-card-title" style={{ marginBottom: 0 }}>
                    Actualizaciones de Lumina Glass
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span
                      style={{
                        fontSize: 10.5,
                        fontWeight: 600,
                        padding: "2px 8px",
                        borderRadius: 999,
                        background: "rgba(255,255,255,0.08)",
                        border: "1px solid rgba(255,255,255,0.14)",
                        color: "rgba(255,255,255,0.82)",
                      }}
                    >
                      v{appVersion}
                    </span>
                    {updateInfo && (
                      <span
                        style={{
                          fontSize: 10.5,
                          fontWeight: 600,
                          padding: "2px 8px",
                          borderRadius: 999,
                          background: updateInfo.updateAvailable
                            ? "var(--accent-soft)"
                            : "rgba(74, 222, 128, 0.14)",
                          border: updateInfo.updateAvailable
                            ? "1px solid var(--accent-border)"
                            : "1px solid rgba(74, 222, 128, 0.35)",
                          color: updateInfo.updateAvailable ? "#e0f2fe" : "#bbf7d0",
                        }}
                      >
                        {updateInfo.updateAvailable
                          ? `v${updateInfo.latestVersion} disponible`
                          : "Actualizado"}
                      </span>
                    )}
                  </div>
                </div>

                <div className="settings-toggle-list" style={{ marginBottom: 12 }}>
                  <SettingToggle
                    label="Comprobar actualizaciones al iniciar"
                    desc="Verifica silenciosamente nuevas versiones en GitHub Releases"
                    checked={settings.autoCheckUpdates}
                    onChange={(v) => setField("autoCheckUpdates", v)}
                  />
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="shelf-seg-btn"
                    disabled={checkingUpdates || installingUpdate}
                    onClick={() => {
                      setCheckingUpdates(true);
                      setUpdateError(null);
                      void invoke<UpdateCheckResultDto>("check_for_updates")
                        .then((res) => {
                          setUpdateInfo(res);
                          flashStatus(
                            res.updateAvailable
                              ? `Nueva versión v${res.latestVersion} disponible`
                              : `Estás al día (v${res.currentVersion})`
                          );
                        })
                        .catch((err) => {
                          setUpdateError(String(err));
                        })
                        .finally(() => setCheckingUpdates(false));
                    }}
                  >
                    <RefreshCw
                      size={12}
                      style={{
                        animation: checkingUpdates ? "spin 0.85s linear infinite" : undefined,
                      }}
                    />
                    {checkingUpdates ? "Buscando..." : "Buscar actualizaciones"}
                  </button>

                  {updateInfo && !updateInfo.updateAvailable && !updateError && (
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 5,
                        fontSize: 11.5,
                        color: "#86efac",
                      }}
                    >
                      <CheckCircle2 size={13} /> Estás al día · v{updateInfo.currentVersion}
                    </span>
                  )}
                </div>

                {updateInfo?.updateAvailable && (
                  <div
                    style={{
                      marginTop: 12,
                      padding: 12,
                      borderRadius: 12,
                      background: "rgba(255,255,255,0.06)",
                      border: "1px solid var(--accent-border)",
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
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ fontSize: 12.5, fontWeight: 700, color: "#fff" }}>
                        Nueva versión v{updateInfo.latestVersion}
                      </div>
                      {updateInfo.sizeBytes > 0 && (
                        <span style={{ fontSize: 11, color: "rgba(255,255,255,0.62)" }}>
                          {(updateInfo.sizeBytes / (1024 * 1024)).toFixed(2)} MB · SHA-256 verificado
                        </span>
                      )}
                    </div>
                    {updateInfo.notes && (
                      <div
                        style={{
                          fontSize: 11,
                          lineHeight: 1.45,
                          color: "rgba(255,255,255,0.7)",
                          maxHeight: 68,
                          overflow: "hidden",
                          whiteSpace: "pre-line",
                        }}
                      >
                        {updateInfo.notes.slice(0, 260)}
                        {updateInfo.notes.length > 260 ? "…" : ""}
                      </div>
                    )}
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className="shelf-seg-btn active"
                        disabled={installingUpdate}
                        onClick={() => {
                          setInstallingUpdate(true);
                          setUpdateError(null);
                          setUpdateProgress({
                            stage: "downloading",
                            downloadedBytes: 0,
                            totalBytes: updateInfo.sizeBytes,
                            percent: 0,
                            message: "Iniciando descarga...",
                          });
                          void invoke("download_and_install_update").catch((err) => {
                            setInstallingUpdate(false);
                            setUpdateProgress(null);
                            setUpdateError(String(err));
                          });
                        }}
                      >
                        <Download size={12} />
                        {installingUpdate ? "Actualizando..." : "Descargar e instalar ahora"}
                      </button>
                      <button
                        type="button"
                        className="shelf-seg-btn"
                        onClick={() => {
                          void invoke("open_release_page", {
                            url: updateInfo.releaseUrl,
                          }).catch(() => {});
                        }}
                      >
                        <ExternalLink size={12} /> Ver en GitHub
                      </button>
                    </div>
                  </div>
                )}

                {updateProgress && (installingUpdate || updateProgress.stage !== "ready") && (
                  <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 5 }}>
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        fontSize: 11,
                        color: "rgba(255,255,255,0.75)",
                      }}
                    >
                      <span>{updateProgress.message}</span>
                      <span>
                        {updateProgress.totalBytes > 0
                          ? `${(updateProgress.downloadedBytes / (1024 * 1024)).toFixed(2)} / ${(updateProgress.totalBytes / (1024 * 1024)).toFixed(2)} MB`
                          : `${Math.round(updateProgress.percent)}%`}
                      </span>
                    </div>
                    <div
                      style={{
                        height: 6,
                        borderRadius: 999,
                        background: "rgba(255,255,255,0.12)",
                        overflow: "hidden",
                      }}
                    >
                      <div
                        style={{
                          height: "100%",
                          width: `${Math.max(2, Math.min(100, updateProgress.percent))}%`,
                          borderRadius: 999,
                          background: "var(--accent)",
                          transition: "width 140ms ease",
                        }}
                      />
                    </div>
                  </div>
                )}

                {updateError && (
                  <div style={{ marginTop: 8, fontSize: 11, color: "#fca5a5" }}>
                    {updateError}
                  </div>
                )}
              </div>

              <div className="settings-card">
                <div className="settings-card-title">Buscador Universal (Spotlight)</div>
                <div className="settings-toggle-list">
                  <SettingToggle
                    label="Activar atajo Alt + Espacio"
                    desc="Abre la paleta de comandos para buscar apps, archivos, acciones y cálculos rápidos"
                    checked={Boolean(settings.spotlightEnabled)}
                    onChange={(v) => setField("spotlightEnabled", v)}
                  />
                </div>
                <div style={{ marginTop: 10 }}>
                  <button
                    type="button"
                    className="shelf-seg-btn active"
                    onClick={() => {
                      void invoke("toggle_spotlight").catch(() => {});
                    }}
                  >
                    <Search size={12} /> Abrir Spotlight
                  </button>
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-title">Respaldo de Perfil y Temas (.json)</div>
                <div style={{ fontSize: 11, color: "rgba(255,255,255,0.56)", marginBottom: 10 }}>
                  Exporta o importa toda tu configuración óptica, ajustes del Dock, Notch, Stacks y widgets en un archivo JSON.
                </div>
                <input
                  ref={importFileRef}
                  type="file"
                  accept=".json,application/json"
                  style={{ display: "none" }}
                  onChange={(e) => {
                    const file = e.target.files?.[0] ?? null;
                    void handleImportProfileFile(file);
                  }}
                />
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="shelf-seg-btn active"
                    disabled={profileBusy}
                    onClick={() => void handleExportProfile()}
                  >
                    <Download size={12} /> Exportar perfil (.json)
                  </button>
                  <button
                    type="button"
                    className="shelf-seg-btn"
                    disabled={profileBusy}
                    onClick={() => importFileRef.current?.click()}
                  >
                    <Upload size={12} /> Importar perfil (.json)
                  </button>
                </div>
              </div>

              <div className="settings-card">
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    marginBottom: 10,
                  }}
                >
                  <div className="settings-card-title" style={{ marginBottom: 0 }}>
                    Diagnóstico de Captura y Hardware
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="shelf-seg-btn"
                      disabled={trimming}
                      onClick={() => {
                        setTrimming(true);
                        void invoke<AppMemoryStats>("trim_app_memory")
                          .then((stats) => {
                            setMemStats(stats);
                            flashStatus(`Memoria optimizada · ${stats.totalRamMb.toFixed(1)} MB`);
                          })
                          .catch(() => {})
                          .finally(() => setTrimming(false));
                      }}
                    >
                      <Sparkles size={11.5} /> {trimming ? "Optimizando…" : "Liberar memoria ahora"}
                    </button>
                    <button
                      type="button"
                      className="shelf-seg-btn"
                      onClick={() => {
                        void invoke("reload_dxgi_and_displays")
                          .then(() => {
                            if (diagRefreshTimerRef.current !== null) {
                              window.clearTimeout(diagRefreshTimerRef.current);
                            }
                            diagRefreshTimerRef.current = window.setTimeout(() => {
                              diagRefreshTimerRef.current = null;
                              refreshSystemProbe();
                              invoke<MonitorInfoDto[]>("list_monitors").then(setMonitors).catch(() => {});
                            }, 300);
                            flashStatus("Captura DXGI y monitores recargados");
                          })
                          .catch(() => {});
                      }}
                    >
                      <RefreshCw size={11.5} /> Recargar DXGI y monitores
                    </button>
                    <button
                      type="button"
                      className="shelf-seg-btn"
                      disabled={exportingDiag}
                      onClick={() => {
                        setExportingDiag(true);
                        void invoke<string>("export_diagnostic_report")
                          .then(() => {
                            flashStatus("Diagnóstico exportado (.txt)");
                          })
                          .catch(() => {
                            flashStatus("No se pudo exportar el diagnóstico");
                          })
                          .finally(() => setExportingDiag(false));
                      }}
                    >
                      <FileText size={11.5} /> {exportingDiag ? "Exportando…" : "Exportar diagnóstico (.txt)"}
                    </button>
                    <button
                      type="button"
                      className="shelf-seg-btn"
                      onClick={() => {
                        void invoke("open_logs_folder").catch(() => {});
                      }}
                    >
                      <Folder size={11.5} /> Abrir logs
                    </button>
                  </div>
                </div>

                <div className="settings-diag-grid">
                  <DiagItem label="Backend DXGI" value={diag?.backend ?? "Cargando..."} />
                  <DiagItem label="GPU Adaptador" value={diag?.adapterName ?? "—"} />
                  <DiagItem
                    label="Resolución"
                    value={diag ? `${diag.monitorWidth} × ${diag.monitorHeight}` : "—"}
                  />
                  <DiagItem
                    label="Brillo / Pantallas"
                    value={
                      brightness
                        ? `${brightness.level}% (${brightness.source}${
                            brightness.wmiCount !== undefined || brightness.ddcCount !== undefined
                              ? ` · WMI:${brightness.wmiCount ?? 0} DDC:${brightness.ddcCount ?? 0}`
                              : ""
                          })`
                        : "—"
                    }
                  />
                  <DiagItem
                    label="Audio Maestro"
                    value={
                      audio
                        ? `${Math.round(audio.volume * 100)}%${audio.muted ? " (Silenciado)" : ""}`
                        : "—"
                    }
                  />
                  <DiagItem label="Regiones activas" value={diag ? `${diag.activeRegions}` : "—"} />
                  <DiagItem
                    label="Memoria RAM"
                    value={memStats ? `${memStats.totalRamMb.toFixed(1)} MB` : "—"}
                    sub={
                      memStats
                        ? `Rust ${memStats.rustRamMb.toFixed(1)} · WebView2 ${memStats.webviewRamMb.toFixed(1)} MB (${memStats.processCount} proc.)`
                        : "Calculando…"
                    }
                  />
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-title">Mantenimiento y Recuperación</div>
                <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="shelf-seg-btn"
                    onClick={() => {
                      void invoke<AppSettings>("restore_windows_taskbar")
                        .then((saved) => {
                          lastCommittedRef.current = saved;
                          settingsRef.current = saved;
                          setSettings(saved);
                          flashStatus("Barra de tareas restaurada");
                        })
                        .catch(() => {});
                    }}
                  >
                    <RotateCcw size={12} /> Restaurar barra de tareas de Windows
                  </button>

                  {confirmQuitApp ? (
                    <div
                      className="settings-confirm-enter"
                      style={{ display: "flex", alignItems: "center", gap: 6 }}
                    >
                      <span style={{ fontSize: 11.5, color: "#fca5a5" }}>
                        ¿Cerrar Lumina Glass y volver a Windows?
                      </span>
                      <button
                        type="button"
                        className="shelf-seg-btn active"
                        style={{
                          background: "rgba(239,68,68,0.3)",
                          borderColor: "rgba(248,113,113,0.6)",
                          color: "#fee2e2",
                        }}
                        onClick={() => {
                          void invoke("quit_app").catch(() => {});
                        }}
                      >
                        Sí, salir
                      </button>
                      <button
                        type="button"
                        className="shelf-seg-btn"
                        onClick={() => setConfirmQuitApp(false)}
                      >
                        Cancelar
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="shelf-seg-btn"
                      style={{
                        color: "#fca5a5",
                        background: "rgba(239,68,68,0.12)",
                        borderColor: "rgba(248,113,113,0.32)",
                      }}
                      onClick={() => setConfirmQuitApp(true)}
                    >
                      <Power size={12} /> Salir y volver a la barra de Windows
                    </button>
                  )}

                  {confirmResetAll ? (
                    <div
                      className="settings-confirm-enter"
                      style={{ display: "flex", alignItems: "center", gap: 6 }}
                    >
                      <span style={{ fontSize: 11.5, color: "#fca5a5" }}>
                        ¿Restablecer todo a valores de fábrica?
                      </span>
                      <button
                        type="button"
                        className="shelf-seg-btn active"
                        style={{
                          background: "rgba(239,68,68,0.28)",
                          borderColor: "rgba(248,113,113,0.55)",
                        }}
                        onClick={() => {
                          setConfirmResetAll(false);
                          const resetOptics = { ...DEFAULT_OPTICS };
                          applyOptics(resetOptics, false);
                          commitSettings(
                            { ...DEFAULT_APP_SETTINGS, glassOptics: resetOptics },
                            true
                          );
                          flashStatus("Todos los ajustes restablecidos");
                        }}
                      >
                        Sí, restablecer
                      </button>
                      <button
                        type="button"
                        className="shelf-seg-btn"
                        onClick={() => setConfirmResetAll(false)}
                      >
                        Cancelar
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="shelf-seg-btn"
                      style={{ color: "#fca5a5" }}
                      onClick={() => setConfirmResetAll(true)}
                    >
                      Restablecer todos los ajustes
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
          </div>
        </main>
      </div>
      </div>
    </div>
  );
}

function SectionHeader({
  title,
  subtitle,
  action,
}: {
  title: string;
  subtitle: string;
  action?: ReactNode;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "space-between",
        gap: 12,
      }}
    >
      <div>
        <h1 style={{ margin: 0, fontSize: 18, fontWeight: 700, letterSpacing: "-0.02em" }}>
          {title}
        </h1>
        <p style={{ margin: "3px 0 0", fontSize: 12, color: "rgba(255,255,255,0.62)" }}>
          {subtitle}
        </p>
      </div>
      {action}
    </div>
  );
}

function SettingSlider({
  label,
  hint,
  value,
  min,
  max,
  step,
  digits = 2,
  suffix = "",
  disabled = false,
  onChange,
}: {
  label: string;
  hint?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  digits?: number;
  suffix?: string;
  disabled?: boolean;
  onChange: (v: number) => void;
}) {
  const pct = max > min ? Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100)) : 0;
  return (
    <label
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 5,
        opacity: disabled ? 0.45 : 1,
        pointerEvents: disabled ? "none" : "auto",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: "rgba(255,255,255,0.9)" }}>
          {label}
        </span>
        <span className="tabular-nums" style={{ fontSize: 11.5, fontWeight: 700, color: "var(--accent)" }}>
          {value.toFixed(digits)}
          {suffix}
        </span>
      </div>
      <input
        type="range"
        className="glass-range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        style={{ "--range-pct": `${pct}%` } as CSSProperties}
        onChange={(e) => onChange(parseFloat(e.target.value))}
      />
      {hint && <span style={{ fontSize: 10, color: "rgba(255,255,255,0.48)" }}>{hint}</span>}
    </label>
  );
}

function SettingToggle({
  label,
  desc,
  checked,
  disabled = false,
  onChange,
}: {
  label: string;
  desc?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      className="settings-toggle-row"
      onClick={() => {
        if (!disabled) onChange(!checked);
      }}
      style={{
        width: "100%",
        background: "transparent",
        border: "none",
        textAlign: "left",
        fontFamily: "inherit",
        borderRadius: 8,
        opacity: disabled ? 0.45 : 1,
        cursor: disabled ? "default" : "pointer",
      }}
    >
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 12.5, fontWeight: 550, color: "rgba(255,255,255,0.92)" }}>
          {label}
        </div>
        {desc && <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.52)", marginTop: 1 }}>{desc}</div>}
      </div>
      <div
        aria-hidden="true"
        className={`settings-switch ${checked ? "on" : ""}`}
        style={checked ? { background: "var(--accent)" } : undefined}
      >
        <div className="settings-switch-knob" />
      </div>
    </button>
  );
}

function DiagItem({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div
      style={{
        padding: "8px 10px",
        borderRadius: 10,
        background: "rgba(255,255,255,0.04)",
        border: "1px solid rgba(255,255,255,0.08)",
      }}
    >
      <div style={{ fontSize: 10, color: "rgba(255,255,255,0.5)" }}>{label}</div>
      <div
        className="tabular-nums"
        style={{
          fontSize: 11.5,
          fontWeight: 600,
          marginTop: 2,
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        }}
        title={value}
      >
        {value}
      </div>
      {sub && (
        <div
          className="tabular-nums"
          style={{
            fontSize: 9.5,
            color: "rgba(255,255,255,0.48)",
            marginTop: 2,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
          title={sub}
        >
          {sub}
        </div>
      )}
    </div>
  );
}
