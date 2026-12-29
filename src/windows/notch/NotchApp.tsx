import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  Activity,
  Bell,
  Check,
  Clock,
  CloudSun,
  FolderOpen,
  MicOff,
  Moon,
  Music2,
  Pin,
  Search,
  Settings2,
  SlidersHorizontal,
  X,
  Zap,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  LiquidGlassCanvas,
  applyOpticsFromSettings,
  extractDominantColor,
  loadSavedOptics,
  type FrameTelemetry,
  type GlassCapsule,
  type GlassOptics,
} from "../../engine/LiquidGlassCanvas";
import {
  DEFAULT_APP_SETTINGS,
  applyAccentColor,
  type AppSettings,
} from "../../shared/settings";
import { type BluetoothMenuStateDto } from "../../components/ConnectivitySubmenu";
import {
  ClockPomodoroTab,
  DEFAULT_TIMER_STATE,
  type PomodoroMode,
  type TimerStateDto,
} from "./ClockPomodoroTab";
import {
  EMPTY_METRICS,
  MetricsTab,
  type Diagnostics,
  type MetricsPoint,
  type SystemMetrics,
} from "./MetricsTab";
import { EMPTY_MEDIA_STATE, MusicTab, type MediaState } from "./MusicTab";
import { NotchControlTab, type SystemStatusDto } from "./NotchControlTab";
import {
  EMPTY_NOTIFICATIONS_STATE,
  NotchNotificationsTab,
  type NotificationItemDto,
  type NotificationsStateDto,
} from "./NotchNotificationsTab";
import {
  EMPTY_WEATHER,
  NotchWeatherTab,
  renderWeatherIcon,
  type WeatherStateDto,
} from "./NotchWeatherTab";
import {
  ShelfTab,
  type ClipboardEntryDto,
  type ShelfFileInfo,
} from "./ShelfTab";

type NotchTab = "control" | "weather" | "music" | "clock" | "metrics" | "shelf";

interface PrivacyStateDto {
  micActive: boolean;
  camActive: boolean;
  micApps: string[];
  camApps: string[];
  micMuted: boolean;
}

interface ActiveDownloadDto {
  id: string;
  fileName: string;
  path: string;
  bytes: number;
  speedKbps: number;
  completed: boolean;
  finishedAtMs: number;
}

interface DownloadsStateDto {
  active: ActiveDownloadDto[];
  recentCompleted: ActiveDownloadDto[];
}

interface AudioReactivePayload {
  level: number;
  beat: number;
  left: number;
  right: number;
  bass?: number;
  mid?: number;
  treble?: number;
  bands?: number[];
}

const DEFAULT_PRIVACY_STATE: PrivacyStateDto = {
  micActive: false,
  camActive: false,
  micApps: [],
  camApps: [],
  micMuted: false,
};

const DEFAULT_DOWNLOADS_STATE: DownloadsStateDto = {
  active: [],
  recentCompleted: [],
};

const ZERO_BANDS_8: number[] = [0, 0, 0, 0, 0, 0, 0, 0];

function formatDownloadSpeed(kbps: number): string {
  const safe = Number.isFinite(kbps) && kbps > 0 ? kbps : 0;
  if (safe < 1024) return `${safe < 10 ? safe.toFixed(1) : safe.toFixed(0)} KB/s`;
  return `${(safe / 1024).toFixed(1)} MB/s`;
}

const NOTCH_TAB_ORDER: NotchTab[] = [
  "control",
  "weather",
  "music",
  "clock",
  "metrics",
  "shelf",
];

function isNotchTab(v: string): v is NotchTab {
  return (NOTCH_TAB_ORDER as string[]).includes(v);
}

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

const WIN_W = 520;
const WIN_H = 340;
const COMPACT_H = 38;
const COMPACT_Y = 6;
const ISLAND_SMART_PEEK = { w: 96, h: 14, r: 6, y: -6, f: 0 };
const ISLAND_EXPANDED = { w: 484, h: 310, y: 6, r: 28, f: 0 };
const MAC_SMART_PEEK = { w: 104, h: 10, r: 5, y: 0, f: 5 };
const MAC_EXPANDED = { w: 484, h: 310, y: 0, r: 26, f: 12 };
const SHELF_STORAGE_KEY = "lumina-glass-shelf-v1";

function loadSavedShelfPaths(): string[] {
  try {
    const raw = window.localStorage.getItem(SHELF_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function saveShelfPaths(files: ShelfFileInfo[]): void {
  try {
    window.localStorage.setItem(
      SHELF_STORAGE_KEY,
      JSON.stringify(files.map((f) => f.path))
    );
  } catch {
    // Ignore
  }
}

function computeLivePosition(media: MediaState, nowMs: number): number {
  if (!media.hasSession) return 0;
  const base = Math.max(0, media.anchorPositionSec);
  let pos = base;
  if (
    media.isPlaying &&
    media.anchorUpdatedUnixMs > 0 &&
    nowMs > media.anchorUpdatedUnixMs
  ) {
    const rate = Math.max(0.25, Math.min(4, media.playbackRate || 1));
    pos = base + ((nowMs - media.anchorUpdatedUnixMs) / 1000) * rate;
  }
  return media.durationSec > 0
    ? Math.max(0, Math.min(media.durationSec, pos))
    : Math.max(0, pos);
}

function playChime() {
  try {
    const AudioCtx = window.AudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    [523.25, 659.25, 783.99].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + i * 0.14);
      gain.gain.setValueAtTime(0.0001, now + i * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.08, now + i * 0.14 + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.14 + 0.55);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.14);
      osc.stop(now + i * 0.14 + 0.6);
    });
    window.setTimeout(() => void ctx.close(), 1500);
  } catch {
    // Ignore audio context restriction
  }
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

export function NotchApp() {
  const [expanded, setExpanded] = useState(false);
  const [renderedExpanded, setRenderedExpanded] = useState(false);
  const [isHovered, setIsHovered] = useState(false);
  const [smartHidden, setSmartHidden] = useState(false);
  const [topOccupied, setTopOccupied] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fullscreenCanvasActive, setFullscreenCanvasActive] = useState(true);
  const [activeTab, setActiveTab] = useState<NotchTab>(
    isNotchTab(DEFAULT_APP_SETTINGS.notchDefaultTab)
      ? DEFAULT_APP_SETTINGS.notchDefaultTab
      : "control"
  );
  const [showNotifications, setShowNotifications] = useState(false);
  const [tabSlideDir, setTabSlideDir] = useState<1 | -1>(1);
  const [tabAnimSeq, setTabAnimSeq] = useState(0);
  const [tabIndicator, setTabIndicator] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });
  const tabBarRef = useRef<HTMLDivElement | null>(null);
  const tabBtnRefs = useRef<Partial<Record<NotchTab, HTMLButtonElement | null>>>({});
  const [weather, setWeather] = useState<WeatherStateDto>(EMPTY_WEATHER);
  const [sysStatus, setSysStatus] = useState<SystemStatusDto>(DEFAULT_SYS_STATUS);
  const [btState, setBtState] = useState<BluetoothMenuStateDto | null>(null);
  const [notifications, setNotifications] = useState<NotificationsStateDto>(
    EMPTY_NOTIFICATIONS_STATE
  );
  const [notifToast, setNotifToast] = useState<NotificationItemDto | null>(null);
  const [renderedToast, setRenderedToast] = useState<NotificationItemDto | null>(null);
  const [toastIconBroken, setToastIconBroken] = useState(false);
  const [notifPulseSeq, setNotifPulseSeq] = useState(0);
  const [notifRinging, setNotifRinging] = useState(false);
  const lastSeenNotifIdRef = useRef<string | null>(null);
  const notifToastTimerRef = useRef<number | null>(null);
  const notifPulseTimerRef = useRef<number | null>(null);
  const notifHydratedRef = useRef(false);
  const notifToastRef = useRef<NotificationItemDto | null>(null);
  notifToastRef.current = notifToast;
  const renderedToastRef = useRef<NotificationItemDto | null>(null);
  renderedToastRef.current = renderedToast;
  const toastCardRef = useRef<HTMLDivElement | null>(null);
  const toastHeightRef = useRef(58);
  const toastMorphRef = useRef({ p: 0, v: 0 });
  const activeTabRef = useRef<NotchTab>(activeTab);
  activeTabRef.current = activeTab;
  const showNotificationsRef = useRef(false);
  showNotificationsRef.current = showNotifications;
  const lastWheelSwitchRef = useRef(0);
  const [shelfSubTab, setShelfSubTab] = useState<"files" | "clipboard">("files");
  const [now, setNow] = useState(() => new Date());
  const [optics, setOptics] = useState<GlassOptics>(() => loadSavedOptics());
  const [telemetry, setTelemetry] = useState<FrameTelemetry>({
    seq: 0,
    avgLuma: 0.25,
    texWidth: 0,
    texHeight: 0,
  });
  const [diag, setDiag] = useState<Diagnostics | null>(null);

  // Settings state
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const settingsRef = useRef<AppSettings>(settings);
  settingsRef.current = settings;

  // Media SMTC state
  const [media, setMedia] = useState<MediaState>(EMPTY_MEDIA_STATE);
  const [musicLiveHold, setMusicLiveHold] = useState(false);
  const lastLiveMediaRef = useRef<MediaState>(EMPTY_MEDIA_STATE);
  const musicHoldTimerRef = useRef<number | null>(null);
  const [livePosition, setLivePosition] = useState(0);
  const [seekHint, setSeekHint] = useState<string | null>(null);
  const [brokenThumbUrl, setBrokenThumbUrl] = useState<string | null>(null);
  const mediaRef = useRef<MediaState>(EMPTY_MEDIA_STATE);
  mediaRef.current = media;
  const rawShowMusicLive =
    settings.notchShowMedia &&
    media.hasSession &&
    !/screensketch/i.test(media.sourceApp) &&
    (media.isPlaying || Boolean(media.title.trim()));
  const showMusicLive = rawShowMusicLive || (settings.notchShowMedia && musicLiveHold);
  const compactMedia = rawShowMusicLive ? media : lastLiveMediaRef.current;
  const validThumb =
    compactMedia.thumbnailDataUrl && brokenThumbUrl !== compactMedia.thumbnailDataUrl
      ? compactMedia.thumbnailDataUrl
      : null;
  const trackKey = media.hasSession
    ? `${media.sourceApp.trim().toLowerCase()}\u0000${media.title.trim()}\u0000${media.artist.trim()}`
    : "";
  const sourceKey = media.hasSession ? media.sourceApp.trim().toLowerCase() : "";
  const [trackSwapSeq, setTrackSwapSeq] = useState(0);
  const [trackSwapDir, setTrackSwapDir] = useState<1 | -1>(1);
  const [sourceSwapSeq, setSourceSwapSeq] = useState(0);
  const [isMediaPulsing, setIsMediaPulsing] = useState(false);
  const [eqBurst, setEqBurst] = useState(false);
  const [prevThumb, setPrevThumb] = useState<string | null>(null);
  const mediaHydratedRef = useRef(false);
  const prevTrackKeyRef = useRef("");
  const prevSourceKeyRef = useRef("");
  const lastNavDirRef = useRef<1 | -1 | null>(null);
  const lastNavDirTimerRef = useRef<number | null>(null);
  const mediaPulseTimerRef = useRef<number | null>(null);
  const eqBurstTimerRef = useRef<number | null>(null);
  const lastThumbRef = useRef<string | null>(null);
  const thumbFadeTimerRef = useRef<number | null>(null);
  const scrubbingRef = useRef(false);
  const seekHintTimerRef = useRef<number | null>(null);

  // System metrics + rolling sparkline history
  const [metrics, setMetrics] = useState<SystemMetrics>(EMPTY_METRICS);
  const [metricsHistory, setMetricsHistory] = useState<MetricsPoint[]>([]);

  // Privacy, live downloads & FFT spectrum state
  const [privacy, setPrivacy] = useState<PrivacyStateDto>(DEFAULT_PRIVACY_STATE);
  const [downloads, setDownloads] = useState<DownloadsStateDto>(DEFAULT_DOWNLOADS_STATE);
  const [audioBands, setAudioBands] = useState<number[]>(ZERO_BANDS_8);

  // Clipboard & File Shelf state
  const [clipboard, setClipboard] = useState<ClipboardEntryDto[]>([]);
  const [shelfFiles, setShelfFiles] = useState<ShelfFileInfo[]>([]);
  const [isDragHovering, setIsDragHovering] = useState(false);
  const isDragHoveringRef = useRef(false);
  isDragHoveringRef.current = isDragHovering;
  const oleDragActiveRef = useRef(false);

  // Backend-synchronized Timer/Pomodoro state
  const [timer, setTimer] = useState<TimerStateDto>(DEFAULT_TIMER_STATE);
  const lastChimedFinishedSeqRef = useRef(0);

  const pomoMode = timer.mode;
  const pomoTotalSec = timer.totalSec;
  const pomoRemainingSec = timer.remainingSec;
  const pomoRunning = timer.running;
  const pomoFinished = timer.finished;

  const isMacNotch = settings.notchVisualStyle === "notch";
  const showPomoLive = pomoFinished || pomoRunning || pomoRemainingSec !== pomoTotalSec;
  const showWeatherChip = weather.available;
  const showBatteryChip = sysStatus.hasBattery;
  const hasActiveDownloads = downloads.active.length > 0;
  const hasRecentCompletedDownload = !hasActiveDownloads && downloads.recentCompleted.length > 0;
  const hasPrivacyDots = privacy.micActive || privacy.camActive;
  const extraIndicatorW =
    (hasPrivacyDots ? (privacy.micActive && privacy.camActive ? 26 : 14) : 0) +
    (hasActiveDownloads || hasRecentCompletedDownload ? 20 : 0) +
    (settings.dndEnabled ? 16 : 0);
  const compactBaseW = Math.max(196, Math.min(340, settings.notchCompactWidth || 228));
  const extraChipsW = (showWeatherChip ? 46 : 0) + (showBatteryChip ? 54 : 0) + extraIndicatorW;
  const baseCompactW =
    showMusicLive && showPomoLive
      ? Math.max(384, compactBaseW + 150)
      : showMusicLive
      ? Math.max(348, compactBaseW + 118)
      : showPomoLive
      ? Math.max(264, compactBaseW + 46)
      : compactBaseW;
  const compactMaxW = showMusicLive ? 484 : 456;
  const compactDims = isMacNotch
    ? {
        w: Math.min(compactMaxW, baseCompactW + extraChipsW),
        h: showMusicLive ? 38 : 36,
        r: 16,
        y: 0,
        f: 10,
      }
    : {
        w: Math.min(compactMaxW, baseCompactW + extraChipsW),
        h: showMusicLive ? 40 : COMPACT_H,
        r: showMusicLive ? 20 : 19,
        y: COMPACT_Y,
        f: 0,
      };
  const expandedTarget = isMacNotch ? MAC_EXPANDED : ISLAND_EXPANDED;
  const smartPeekTarget = isMacNotch ? MAC_SMART_PEEK : ISLAND_SMART_PEEK;

  const expandedRef = useRef(false);
  expandedRef.current = expanded;
  const renderedExpandedRef = useRef(false);
  renderedExpandedRef.current = renderedExpanded;
  const isHoveredRef = useRef(false);
  isHoveredRef.current = isHovered;
  const smartHiddenRef = useRef(false);
  smartHiddenRef.current = smartHidden;
  const topOccupiedRef = useRef(false);
  topOccupiedRef.current = topOccupied;
  const isFullscreenRef = useRef(false);
  isFullscreenRef.current = isFullscreen;
  const isMacNotchRef = useRef(isMacNotch);
  isMacNotchRef.current = isMacNotch;
  const compactDimsRef = useRef(compactDims);
  compactDimsRef.current = compactDims;

  const capsulesRef = useRef<GlassCapsule[]>([
    {
      x: (WIN_W - compactDims.w) / 2,
      y: compactDims.y,
      w: compactDims.w,
      h: compactDims.h,
      radius: compactDims.r,
      topFillet: compactDims.f,
    },
  ]);
  const opticsRef = useRef<GlassOptics>(optics);
  opticsRef.current = optics;
  const musicReactiveRef = useRef<[number, number, number, number]>([0, 0, 0, 0]);
  const musicBandsRef = useRef<[number, number, number, number]>([0, 0, 0, 0]);
  const adaptiveTintRef = useRef<[number, number, number, number]>([0, 0, 0, 0]);
  const audioBandsRef = useRef<number[]>(ZERO_BANDS_8);
  const lastBandsUiUpdateRef = useRef<number>(0);
  const musicTargetRef = useRef({ level: 0, beat: 0 });
  const musicPhaseRef = useRef(0);
  const animatingRef = useRef(true);
  const requestRenderRef = useRef<(() => void) | null>(null);
  const wakeSpringRef = useRef<(() => void) | null>(null);
  const lastRoiKeyRef = useRef<string | null>(null);

  const sendBackdropRoi = useCallback((roi: [number, number, number, number] | null) => {
    const key = roi ? roi.map((n) => Math.round(n)).join(",") : "full";
    if (lastRoiKeyRef.current === key) return;
    lastRoiKeyRef.current = key;
    void invoke("set_backdrop_roi", { windowId: "notch", roi }).catch(() => {});
  }, []);

  const morphRef = useRef({
    w: compactDims.w,
    h: compactDims.h,
    r: compactDims.r,
    y: compactDims.y,
    f: compactDims.f,
    op: 1,
  });
  const velRef = useRef({ w: 0, h: 0, r: 0, y: 0, f: 0, op: 0 });
  const expandMorphRef = useRef({
    pW: 0,
    vW: 0,
    pY: 0,
    vY: 0,
    contentAlpha: 0,
    phase: "closed" as "closed" | "opening" | "closing",
  });
  const outerRef = useRef<HTMLDivElement | null>(null);
  const compactPillRef = useRef<HTMLDivElement | null>(null);
  const expandedShellRef = useRef<HTMLDivElement | null>(null);
  const collapseTimerRef = useRef<number | null>(null);
  const smartHideTimerRef = useRef<number | null>(null);
  const prevMediaWakeRef = useRef<{
    sourceApp: string;
    title: string;
    artist: string;
    isPlaying: boolean;
  }>({
    sourceApp: "",
    title: "",
    artist: "",
    isPlaying: false,
  });

  const clearCollapseTimer = useCallback(() => {
    if (collapseTimerRef.current !== null) {
      window.clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
  }, []);

  const scheduleCollapse = useCallback(() => {
    clearCollapseTimer();
    if (
      scrubbingRef.current ||
      isDragHoveringRef.current ||
      oleDragActiveRef.current ||
      isHoveredRef.current
    ) {
      return;
    }
    const delay = Math.max(80, Math.min(1000, settingsRef.current.notchCollapseDelayMs || 220));
    collapseTimerRef.current = window.setTimeout(() => {
      collapseTimerRef.current = null;
      if (
        !isHoveredRef.current &&
        !scrubbingRef.current &&
        !isDragHoveringRef.current &&
        !oleDragActiveRef.current
      ) {
        expandedRef.current = false;
        setExpanded(false);
      }
    }, delay);
  }, [clearCollapseTimer]);

  const collapseImmediately = useCallback(() => {
    clearCollapseTimer();
    isHoveredRef.current = false;
    setIsHovered(false);
    expandedRef.current = false;
    setExpanded(false);
    setShowNotifications(false);
  }, [clearCollapseTimer]);

  const openExpanded = useCallback((options?: { notifications?: boolean }) => {
    clearCollapseTimer();
    smartHiddenRef.current = false;
    setSmartHidden(false);
    if (options?.notifications) {
      setShowNotifications(true);
    } else if (!expandedRef.current && isNotchTab(settingsRef.current.notchDefaultTab)) {
      setShowNotifications(false);
      setActiveTab(settingsRef.current.notchDefaultTab);
    }
    expandedRef.current = true;
    renderedExpandedRef.current = true;
    setRenderedExpanded(true);
    setExpanded(true);
  }, [clearCollapseTimer]);

  const handleMouseEnter = useCallback(() => {
    isHoveredRef.current = true;
    setIsHovered(true);
    clearCollapseTimer();
    if (smartHideTimerRef.current !== null) {
      window.clearTimeout(smartHideTimerRef.current);
      smartHideTimerRef.current = null;
    }
    smartHiddenRef.current = false;
    setSmartHidden(false);
    // In Smart mode hovering only reveals the compact pill; expanded mode opens on click.
    if (settingsRef.current.notchDisplayMode === "smart") return;
    if (!settingsRef.current.notchAutoExpand) return;
    openExpanded();
  }, [clearCollapseTimer, openExpanded]);

  const handleMouseLeave = useCallback(() => {
    isHoveredRef.current = false;
    setIsHovered(false);
    scheduleCollapse();
  }, [scheduleCollapse]);

  const appendShelfFiles = useCallback((created: ShelfFileInfo[]) => {
    if (!created || created.length === 0) return;
    setShelfFiles((prev) => {
      const merged = [...prev];
      for (const item of created) {
        if (!item?.path) continue;
        if (!merged.some((x) => x.path.toLowerCase() === item.path.toLowerCase())) {
          merged.unshift(item);
        }
      }
      saveShelfPaths(merged);
      return merged;
    });
  }, []);

  const addPathsToShelf = useCallback(async (newPaths: string[]) => {
    if (newPaths.length === 0) return;
    try {
      const inspected = await invoke<ShelfFileInfo[]>("inspect_shelf_paths", {
        paths: newPaths,
      });
      if (inspected.length === 0) return;
      appendShelfFiles(inspected);
    } catch {
      // Ignore
    }
  }, [appendShelfFiles]);

  // Hold compact music pill width steady across brief gaps between tracks (zero contraction)
  useEffect(() => {
    if (rawShowMusicLive) {
      if (musicHoldTimerRef.current !== null) {
        window.clearTimeout(musicHoldTimerRef.current);
        musicHoldTimerRef.current = null;
      }
      lastLiveMediaRef.current = media;
      if (!musicLiveHold) {
        setMusicLiveHold(true);
      }
      return;
    }
    if (!settings.notchShowMedia) {
      if (musicHoldTimerRef.current !== null) {
        window.clearTimeout(musicHoldTimerRef.current);
        musicHoldTimerRef.current = null;
      }
      if (musicLiveHold) {
        setMusicLiveHold(false);
      }
      return;
    }
    if (musicLiveHold && musicHoldTimerRef.current === null) {
      musicHoldTimerRef.current = window.setTimeout(() => {
        musicHoldTimerRef.current = null;
        setMusicLiveHold(false);
      }, 1600);
    }
  }, [rawShowMusicLive, media, musicLiveHold, settings.notchShowMedia]);

  // Keep renderedExpanded mounted immediately on open (including drag-drop opens)
  useEffect(() => {
    if (expanded) {
      renderedExpandedRef.current = true;
      setRenderedExpanded(true);
    }
  }, [expanded]);

  // Relax music-reactive glass cleanly when disabled
  useEffect(() => {
    if (!settings.musicReactiveGlass) {
      musicTargetRef.current.level = 0;
      musicTargetRef.current.beat = 0;
      musicBandsRef.current = [0, 0, 0, 0];
      audioBandsRef.current = ZERO_BANDS_8;
      setAudioBands(ZERO_BANDS_8);
      wakeSpringRef.current?.();
    }
  }, [settings.musicReactiveGlass]);

  // Adaptive Glass Color tint derived from media artwork or wallpaper
  useEffect(() => {
    let cancelled = false;
    const mode = settings.adaptiveGlassColor;
    if (mode === "media") {
      if (validThumb) {
        void extractDominantColor(validThumb).then((rgb) => {
          if (cancelled) return;
          if (rgb) {
            adaptiveTintRef.current = [rgb[0], rgb[1], rgb[2], 0.36];
          } else {
            adaptiveTintRef.current = [0, 0, 0, 0];
          }
          requestRenderRef.current?.();
        });
      } else {
        adaptiveTintRef.current = [0, 0, 0, 0];
        requestRenderRef.current?.();
      }
    } else if (mode === "wallpaper") {
      adaptiveTintRef.current = [0, 0, 0, -0.32];
      requestRenderRef.current?.();
    } else {
      adaptiveTintRef.current = [0, 0, 0, 0];
      requestRenderRef.current?.();
    }
    return () => {
      cancelled = true;
    };
  }, [settings.adaptiveGlassColor, validThumb]);

  // 1-second clock tick (also updates relative timestamps in Notifications view)
  useEffect(() => {
    const id = window.setInterval(() => {
      setNow(new Date());
    }, 1000);
    return () => clearInterval(id);
  }, []);

  // Keep renderedToast mounted until the exit spring completes
  useEffect(() => {
    if (notifToast) {
      renderedToastRef.current = notifToast;
      setRenderedToast(notifToast);
      wakeSpringRef.current?.();
    }
  }, [notifToast]);

  // Reset broken icon flag when the rendered toast notification icon URL changes
  useEffect(() => {
    setToastIconBroken(false);
  }, [renderedToast?.iconDataUrl]);

  // Keep canvas alive ~240ms while sliding out on fullscreen entry
  useEffect(() => {
    if (!isFullscreen) {
      setFullscreenCanvasActive(true);
      return;
    }
    const tid = window.setTimeout(() => {
      setFullscreenCanvasActive(false);
    }, 240);
    return () => window.clearTimeout(tid);
  }, [isFullscreen]);

  // Helper to apply incoming TimerStateDto with single chime per finishedSeq
  const applyTimerState = useCallback((next: TimerStateDto) => {
    if (!next) return;
    setTimer(next);
    if (next.finished && next.finishedSeq > 0 && next.finishedSeq !== lastChimedFinishedSeqRef.current) {
      lastChimedFinishedSeqRef.current = next.finishedSeq;
      smartHiddenRef.current = false;
      setSmartHidden(false);
      playChime();
    }
  }, []);

  // Helper to apply incoming NotificationsStateDto and show transient toast on latestNew
  const applyNotificationsState = useCallback((next: NotificationsStateDto) => {
    if (!next) return;
    setNotifications(next);
    const latest = next.latestNew ?? null;
    if (!notifHydratedRef.current) {
      notifHydratedRef.current = true;
      if (latest) {
        lastSeenNotifIdRef.current = String(latest.id);
      }
      return;
    }
    if (
      latest &&
      String(latest.id) !== lastSeenNotifIdRef.current &&
      settingsRef.current.notchHandleNotifications
    ) {
      lastSeenNotifIdRef.current = String(latest.id);
      if (settingsRef.current.dndEnabled) {
        return;
      }
      setNotifPulseSeq((n) => n + 1);
      setNotifRinging(true);
      if (notifPulseTimerRef.current !== null) {
        window.clearTimeout(notifPulseTimerRef.current);
      }
      notifPulseTimerRef.current = window.setTimeout(() => {
        notifPulseTimerRef.current = null;
        setNotifRinging(false);
      }, 650);
      if (!expandedRef.current || !showNotificationsRef.current) {
        smartHiddenRef.current = false;
        setSmartHidden(false);
        setNotifToast(latest);
        if (notifToastTimerRef.current !== null) {
          window.clearTimeout(notifToastTimerRef.current);
        }
        notifToastTimerRef.current = window.setTimeout(() => {
          notifToastTimerRef.current = null;
          setNotifToast(null);
        }, 5000);
      }
    }
  }, []);

  const refreshSystemStatus = useCallback(() => {
    invoke<SystemStatusDto>("get_system_status")
      .then((st) => {
        if (st) setSysStatus(st);
      })
      .catch(() => {});
  }, []);

  // Smooth 200ms anchor-based extrapolation for live media timeline
  useEffect(() => {
    if (!media.hasSession || !media.isPlaying) return;
    const id = window.setInterval(() => {
      if (!scrubbingRef.current) {
        setLivePosition(computeLivePosition(mediaRef.current, Date.now()));
      }
    }, 200);
    return () => clearInterval(id);
  }, [media.hasSession, media.isPlaying]);

  // Initial hydration + event listeners
  useEffect(() => {
    let cancelled = false;
    let settingsEventReceived = false;
    let topOccupiedEventReceived = false;

    const pushMetrics = (m: SystemMetrics) => {
      if (cancelled) return;
      setMetrics(m);
      const maxGpu = m.gpus.reduce((acc, g) => Math.max(acc, g.utilizationPct), 0);
      setMetricsHistory((prev) => [
        ...prev.slice(-29),
        { cpu: m.cpuPct, ram: m.ramPct, gpu: maxGpu },
      ]);
    };

    // Register critical startup listeners FIRST before invoking initial state
    const unlistenSettings = listen<AppSettings>("settings:changed", (ev) => {
      if (cancelled) return;
      settingsEventReceived = true;
      setSettings(ev.payload);
      applyAccentColor(ev.payload.accentColor);
      if (ev.payload.glassOptics) {
        const resolvedOptics = applyOpticsFromSettings(ev.payload.glassOptics);
        opticsRef.current = resolvedOptics;
        setOptics(resolvedOptics);
      }
      if (!ev.payload.notchEnabled) {
        collapseImmediately();
      } else if (!expandedRef.current && isNotchTab(ev.payload.notchDefaultTab)) {
        setActiveTab(ev.payload.notchDefaultTab);
      }
    });
    const unlistenTopOccupied = listen<boolean>("notch:top-occupied", (ev) => {
      if (cancelled) return;
      topOccupiedEventReceived = true;
      setTopOccupied(Boolean(ev.payload));
    });
    const unlistenOutsideClick = listen("notch:outside-click", () => {
      if (cancelled) return;
      if (expandedRef.current && !scrubbingRef.current && !oleDragActiveRef.current) {
        collapseImmediately();
      }
    });
    const unlistenCursorLeft = listen("notch:cursor-left", () => {
      if (cancelled) return;
      if (isHoveredRef.current) {
        handleMouseLeave();
      }
    });
    const hydrateMediaState = (st: MediaState) => {
      if (!mediaHydratedRef.current) {
        mediaHydratedRef.current = true;
        prevTrackKeyRef.current = st.hasSession
          ? `${st.sourceApp.trim().toLowerCase()}\u0000${st.title.trim()}\u0000${st.artist.trim()}`
          : "";
        prevSourceKeyRef.current = st.hasSession ? st.sourceApp.trim().toLowerCase() : "";
        prevMediaWakeRef.current = {
          sourceApp: st.sourceApp,
          title: st.title,
          artist: st.artist,
          isPlaying: st.isPlaying,
        };
      }
      setMedia(st);
      if (!scrubbingRef.current) {
        setLivePosition(computeLivePosition(st, Date.now()));
      }
    };

    const unlistenMedia = listen<MediaState>("media:changed", (ev) => {
      hydrateMediaState(ev.payload);
    });
    const unlistenMetrics = listen<SystemMetrics>("metrics:changed", (ev) => pushMetrics(ev.payload));
    const unlistenClip = listen<ClipboardEntryDto[]>("clipboard:changed", (ev) =>
      setClipboard(ev.payload)
    );
    const unlistenOptics = listen<GlassOptics>("glass:optics", (ev) => {
      opticsRef.current = ev.payload;
      setOptics(ev.payload);
      requestRenderRef.current?.();
    });
    const unlistenAudioReactive = listen<AudioReactivePayload>("audio:reactive", (ev) => {
      if (cancelled || !ev.payload) return;
      if (!settingsRef.current.musicReactiveGlass) return;
      const p = ev.payload;
      const level = Math.max(0, Math.min(1, p.level || 0));
      const beat = Math.max(0, Math.min(1, p.beat || 0));
      const rawBands = Array.isArray(p.bands) ? p.bands : [];
      const nextBands = new Array<number>(8);
      let maxBand = 0;
      for (let i = 0; i < 8; i++) {
        const v = Math.max(0, Math.min(1, Number(rawBands[i] ?? 0) || 0));
        nextBands[i] = v;
        if (v > maxBand) maxBand = v;
      }
      const bass = Math.max(
        0,
        Math.min(1, p.bass ?? (nextBands[0] + nextBands[1]) / 2)
      );
      const mid = Math.max(
        0,
        Math.min(1, p.mid ?? (nextBands[2] + nextBands[3] + nextBands[4]) / 3)
      );
      const treble = Math.max(
        0,
        Math.min(1, p.treble ?? (nextBands[5] + nextBands[6] + nextBands[7]) / 3)
      );
      const prevNonZero = audioBandsRef.current.some((b) => b > 0.02);
      musicTargetRef.current.level = level;
      musicTargetRef.current.beat = beat;
      musicBandsRef.current = [bass, mid, treble, beat];
      audioBandsRef.current = nextBands;

      const nowMs = performance.now();
      if (nowMs - lastBandsUiUpdateRef.current >= 80 || (maxBand <= 0.02 && prevNonZero)) {
        lastBandsUiUpdateRef.current = nowMs;
        setAudioBands(nextBands);
      }
      wakeSpringRef.current?.();
    });
    const unlistenPrivacy = listen<PrivacyStateDto>("privacy:changed", (ev) => {
      if (!cancelled && ev.payload) {
        setPrivacy(ev.payload);
      }
    });
    const unlistenDownloads = listen<DownloadsStateDto>("downloads:changed", (ev) => {
      if (!cancelled && ev.payload) {
        setDownloads(ev.payload);
      }
    });
    const unlistenFullscreen = listen<boolean>("overlay:fullscreen", (ev) => {
      setIsFullscreen(Boolean(ev.payload));
    });
    const unlistenWeather = listen<WeatherStateDto>("weather:changed", (ev) => {
      if (!cancelled && ev.payload) {
        setWeather(ev.payload);
      }
    });
    const unlistenSysStatus = listen<SystemStatusDto>("sys-status:changed", (ev) => {
      if (!cancelled && ev.payload) {
        setSysStatus(ev.payload);
      }
    });
    const unlistenBt = listen<BluetoothMenuStateDto>("bluetooth:changed", (ev) => {
      if (cancelled || !ev.payload) return;
      const st = ev.payload;
      setBtState({
        ...st,
        radioOn: Boolean(st.radioOn),
        radioAvailable: st.radioAvailable !== false,
        devices: st.radioOn ? st.devices ?? [] : [],
      });
    });
    const unlistenTimer = listen<TimerStateDto>("timer:changed", (ev) => {
      if (!cancelled && ev.payload) {
        applyTimerState(ev.payload);
      }
    });
    const unlistenNotifications = listen<NotificationsStateDto>("notifications:changed", (ev) => {
      if (!cancelled && ev.payload) {
        applyNotificationsState(ev.payload);
      }
    });

    const unlistenDragDrop = getCurrentWebview().onDragDropEvent((event) => {
      const payload = event.payload;
      if (payload.type === "enter" || payload.type === "over") {
        if (oleDragActiveRef.current) return;
        clearCollapseTimer();
        isDragHoveringRef.current = true;
        setIsDragHovering(true);
        expandedRef.current = true;
        setExpanded(true);
        setActiveTab("shelf");
        setShelfSubTab("files");
      } else if (payload.type === "drop") {
        isDragHoveringRef.current = false;
        setIsDragHovering(false);
        if (!oleDragActiveRef.current && payload.paths.length > 0) {
          expandedRef.current = true;
          setExpanded(true);
          setActiveTab("shelf");
          setShelfSubTab("files");
          void addPathsToShelf(payload.paths);
        }
      } else if (payload.type === "leave") {
        isDragHoveringRef.current = false;
        setIsDragHovering(false);
        if (!isHoveredRef.current) {
          scheduleCollapse();
        }
      }
    });

    const hydrateAfterListeners = async () => {
      await Promise.allSettled([unlistenSettings, unlistenTopOccupied]);
      if (cancelled) return;

      invokeWithRetry<AppSettings>("get_app_settings", () => cancelled)
        .then((s) => {
          if (cancelled || settingsEventReceived) return;
          setSettings(s);
          applyAccentColor(s.accentColor);
          const resolvedOptics = applyOpticsFromSettings(s.glassOptics);
          opticsRef.current = resolvedOptics;
          setOptics(resolvedOptics);
          if (isNotchTab(s.notchDefaultTab)) {
            setActiveTab(s.notchDefaultTab);
          }
        })
        .catch(() => {});

      invokeWithRetry<boolean>("get_notch_top_occupied", () => cancelled)
        .then((v) => {
          if (cancelled || topOccupiedEventReceived) return;
          setTopOccupied(Boolean(v));
        })
        .catch(() => {});
    };
    void hydrateAfterListeners();

    invoke<MediaState>("get_media_state")
      .then((st) => {
        if (cancelled) return;
        hydrateMediaState(st);
      })
      .catch(() => {});

    invoke<SystemMetrics>("get_system_metrics").then(pushMetrics).catch(() => {});
    invoke<WeatherStateDto>("get_weather_state")
      .then((w) => {
        if (!cancelled && w) setWeather(w);
      })
      .catch(() => {});
    invoke<SystemStatusDto>("get_system_status")
      .then((st) => {
        if (!cancelled && st) setSysStatus(st);
      })
      .catch(() => {});
    invoke<BluetoothMenuStateDto>("get_bluetooth_menu_state", { rescan: false })
      .then((st) => {
        if (cancelled || !st) return;
        setBtState({
          ...st,
          radioOn: Boolean(st.radioOn),
          radioAvailable: st.radioAvailable !== false,
          devices: st.radioOn ? st.devices ?? [] : [],
        });
      })
      .catch(() => {});
    invoke<TimerStateDto>("get_timer_state")
      .then((t) => {
        if (!cancelled && t) {
          if (t.finished && t.finishedSeq > 0) {
            lastChimedFinishedSeqRef.current = t.finishedSeq;
          }
          setTimer(t);
        }
      })
      .catch(() => {});
    invoke<NotificationsStateDto>("get_notifications_state")
      .then((ns) => {
        if (!cancelled && ns) applyNotificationsState(ns);
      })
      .catch(() => {});
    invoke<ClipboardEntryDto[]>("get_clipboard_history")
      .then((list) => {
        if (!cancelled) setClipboard(list);
      })
      .catch(() => {});
    invoke<PrivacyStateDto>("get_privacy_state")
      .then((st) => {
        if (!cancelled && st) setPrivacy(st);
      })
      .catch(() => {});
    invoke<DownloadsStateDto>("get_downloads_state")
      .then((st) => {
        if (!cancelled && st) setDownloads(st);
      })
      .catch(() => {});

    const savedPaths = loadSavedShelfPaths();
    if (savedPaths.length > 0) {
      invoke<ShelfFileInfo[]>("inspect_shelf_paths", { paths: savedPaths })
        .then((valid) => {
          if (cancelled) return;
          setShelfFiles(valid);
          saveShelfPaths(valid);
        })
        .catch(() => {});
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        collapseImmediately();
      }
    };
    const onWindowBlur = () => {
      if (expandedRef.current && !scrubbingRef.current && !oleDragActiveRef.current) {
        collapseImmediately();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onWindowBlur);

    const cleanups = [
      unlistenSettings,
      unlistenTopOccupied,
      unlistenOutsideClick,
      unlistenCursorLeft,
      unlistenMedia,
      unlistenMetrics,
      unlistenClip,
      unlistenOptics,
      unlistenAudioReactive,
      unlistenPrivacy,
      unlistenDownloads,
      unlistenFullscreen,
      unlistenWeather,
      unlistenSysStatus,
      unlistenBt,
      unlistenTimer,
      unlistenNotifications,
      unlistenDragDrop,
    ];

    return () => {
      cancelled = true;
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onWindowBlur);
      for (const p of cleanups) {
        void p.then((f) => f()).catch(() => {});
      }
      clearCollapseTimer();
      if (smartHideTimerRef.current !== null) {
        window.clearTimeout(smartHideTimerRef.current);
        smartHideTimerRef.current = null;
      }
      if (seekHintTimerRef.current !== null) {
        window.clearTimeout(seekHintTimerRef.current);
        seekHintTimerRef.current = null;
      }
      if (notifToastTimerRef.current !== null) {
        window.clearTimeout(notifToastTimerRef.current);
        notifToastTimerRef.current = null;
      }
      if (notifPulseTimerRef.current !== null) {
        window.clearTimeout(notifPulseTimerRef.current);
        notifPulseTimerRef.current = null;
      }
      if (lastNavDirTimerRef.current !== null) {
        window.clearTimeout(lastNavDirTimerRef.current);
        lastNavDirTimerRef.current = null;
      }
      if (mediaPulseTimerRef.current !== null) {
        window.clearTimeout(mediaPulseTimerRef.current);
        mediaPulseTimerRef.current = null;
      }
      if (eqBurstTimerRef.current !== null) {
        window.clearTimeout(eqBurstTimerRef.current);
        eqBurstTimerRef.current = null;
      }
      if (thumbFadeTimerRef.current !== null) {
        window.clearTimeout(thumbFadeTimerRef.current);
        thumbFadeTimerRef.current = null;
      }
      if (musicHoldTimerRef.current !== null) {
        window.clearTimeout(musicHoldTimerRef.current);
        musicHoldTimerRef.current = null;
      }
    };
  }, [
    addPathsToShelf,
    applyNotificationsState,
    applyTimerState,
    clearCollapseTimer,
    collapseImmediately,
    handleMouseLeave,
    scheduleCollapse,
  ]);

  // Fetch DXGI diagnostics only when expanded and viewing the Metrics tab
  useEffect(() => {
    if (!expanded || activeTab !== "metrics") return;
    const loadDiag = () => {
      invoke<Diagnostics>("get_glass_diagnostics").then(setDiag).catch(() => {});
    };
    loadDiag();
    const id = window.setInterval(loadDiag, 4000);
    return () => clearInterval(id);
  }, [expanded, activeTab]);

  // Smart ("Inteligente") mode auto-hide timer (only hides when top edge is occupied)
  useEffect(() => {
    if (smartHideTimerRef.current !== null) {
      window.clearTimeout(smartHideTimerRef.current);
      smartHideTimerRef.current = null;
    }
    if (settings.notchDisplayMode !== "smart" || !topOccupied) {
      setSmartHidden(false);
      return;
    }
    if (expanded || isHovered || isDragHovering || oleDragActiveRef.current || pomoFinished || Boolean(notifToast)) {
      setSmartHidden(false);
      return;
    }
    const delay = Math.max(300, Math.min(15000, settings.notchSmartHideDelayMs || 1500));
    smartHideTimerRef.current = window.setTimeout(() => {
      smartHideTimerRef.current = null;
      if (
        settingsRef.current.notchDisplayMode === "smart" &&
        topOccupiedRef.current &&
        !expandedRef.current &&
        !isHoveredRef.current &&
        !isDragHoveringRef.current &&
        !oleDragActiveRef.current
      ) {
        setSmartHidden(true);
      }
    }, delay);
    return () => {
      if (smartHideTimerRef.current !== null) {
        window.clearTimeout(smartHideTimerRef.current);
        smartHideTimerRef.current = null;
      }
    };
  }, [
    settings.notchDisplayMode,
    settings.notchSmartHideDelayMs,
    topOccupied,
    expanded,
    isHovered,
    isDragHovering,
    pomoFinished,
    notifToast,
  ]);

  // Crossfade compact 22×22 thumbnail independently on validThumb change
  useEffect(() => {
    const prev = lastThumbRef.current;
    if (prev === validThumb) return;
    if (thumbFadeTimerRef.current !== null) {
      window.clearTimeout(thumbFadeTimerRef.current);
      thumbFadeTimerRef.current = null;
    }
    if (prev) {
      setPrevThumb(prev);
      thumbFadeTimerRef.current = window.setTimeout(() => {
        thumbFadeTimerRef.current = null;
        setPrevThumb(null);
      }, 320);
    } else {
      setPrevThumb(null);
    }
    lastThumbRef.current = validThumb;
  }, [validThumb]);

  // Animate track/source changes (guarded against first hydration)
  useEffect(() => {
    if (!mediaHydratedRef.current) return;

    if (trackKey !== prevTrackKeyRef.current) {
      prevTrackKeyRef.current = trackKey;
      if (trackKey) {
        const dir: 1 | -1 = lastNavDirRef.current ?? 1;
        lastNavDirRef.current = null;
        if (lastNavDirTimerRef.current !== null) {
          window.clearTimeout(lastNavDirTimerRef.current);
          lastNavDirTimerRef.current = null;
        }
        setTrackSwapDir(dir);
        setTrackSwapSeq((n) => n + 1);

        setIsMediaPulsing(true);
        if (mediaPulseTimerRef.current !== null) {
          window.clearTimeout(mediaPulseTimerRef.current);
        }
        mediaPulseTimerRef.current = window.setTimeout(() => {
          mediaPulseTimerRef.current = null;
          setIsMediaPulsing(false);
        }, 380);

        setEqBurst(true);
        if (eqBurstTimerRef.current !== null) {
          window.clearTimeout(eqBurstTimerRef.current);
        }
        eqBurstTimerRef.current = window.setTimeout(() => {
          eqBurstTimerRef.current = null;
          setEqBurst(false);
        }, 450);
      }
    }

    if (sourceKey !== prevSourceKeyRef.current) {
      prevSourceKeyRef.current = sourceKey;
      if (sourceKey) {
        setSourceSwapSeq((n) => n + 1);
      }
    }
  }, [trackKey, sourceKey]);

  // Briefly wake the Notch in Smart mode when a new song starts, source changes, or playback resumes
  useEffect(() => {
    const prev = prevMediaWakeRef.current;
    const sourceChanged = Boolean(media.sourceApp) && media.sourceApp !== prev.sourceApp;
    const trackChanged =
      Boolean(media.title) &&
      (sourceChanged || media.title !== prev.title || media.artist !== prev.artist);
    const resumed = media.isPlaying && !prev.isPlaying;
    prevMediaWakeRef.current = {
      sourceApp: media.sourceApp,
      title: media.title,
      artist: media.artist,
      isPlaying: media.isPlaying,
    };
    if (
      mediaHydratedRef.current &&
      settingsRef.current.notchDisplayMode === "smart" &&
      smartHiddenRef.current &&
      (trackChanged || sourceChanged || resumed)
    ) {
      setSmartHidden(false);
    }
  }, [media.sourceApp, media.title, media.artist, media.isPlaying]);

  // Inform Rust dynamic click-through hit rect whenever expanded, smart peek, toast, or compact pill changes
  useEffect(() => {
    if (!expanded && smartHidden && !notifToast && !renderedToast) {
      const peekW = isMacNotch ? 132 : 120;
      void invoke("set_notch_hit_rect", {
        x: (WIN_W - peekW) / 2,
        y: 0,
        w: peekW,
        h: 18,
      }).catch(() => {});
      return;
    }
    const target = expanded ? expandedTarget : compactDims;
    const filletPad = isMacNotch ? target.f : 0;
    const hasToast = !expanded && Boolean(notifToast || renderedToast);
    const baseW = hasToast ? Math.max(target.w, 344) : target.w;
    const baseH = hasToast ? target.h + 8 + Math.ceil(toastHeightRef.current) + 10 : target.h;
    const x = Math.max(0, (WIN_W - baseW) / 2 - filletPad);
    const w = Math.min(WIN_W, baseW + filletPad * 2);
    void invoke("set_notch_hit_rect", {
      x,
      y: isMacNotch ? 0 : COMPACT_Y,
      w,
      h: baseH,
    }).catch(() => {});
  }, [expanded, smartHidden, isMacNotch, expandedTarget, compactDims, notifToast, renderedToast]);

  // Wheel scroll switches tabs when Notch is expanded (respecting sliders and scrollable lists)
  useEffect(() => {
    const el = outerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!expandedRef.current) return;
      const target = e.target as HTMLElement | null;
      if (
        target?.closest('[role="slider"], input[type="range"], [data-wheel-capture="true"]')
      ) {
        return;
      }
      const useX = Math.abs(e.deltaX) > Math.abs(e.deltaY);
      const delta = useX ? e.deltaX : e.deltaY;
      if (Math.abs(delta) < 6) return;

      if (!useX) {
        const scroller = target?.closest(".glass-scroll") as HTMLElement | null;
        if (scroller && scroller.scrollHeight > scroller.clientHeight + 2) {
          const canScrollDown =
            scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 2;
          const canScrollUp = scroller.scrollTop > 2;
          if ((delta > 0 && canScrollDown) || (delta < 0 && canScrollUp)) {
            return;
          }
        }
      }

      e.preventDefault();
      const nowMs = performance.now();
      if (nowMs - lastWheelSwitchRef.current < 180) return;
      lastWheelSwitchRef.current = nowMs;

      const dir: 1 | -1 = delta > 0 ? 1 : -1;
      const curIdx = NOTCH_TAB_ORDER.indexOf(activeTabRef.current);
      const nextIdx =
        ((curIdx === -1 ? 0 : curIdx) + dir + NOTCH_TAB_ORDER.length) % NOTCH_TAB_ORDER.length;
      const nextTab = NOTCH_TAB_ORDER[nextIdx];
      setTabSlideDir(dir);
      setTabAnimSeq((n) => n + 1);
      activeTabRef.current = nextTab;
      setActiveTab(nextTab);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // 60-120fps Launchpad-style elastic spring morph syncing WebGL2 SDF capsule and GPU-composited DOM shells.
  // Automatically pauses rAF when settled and updates dynamic backdrop ROI.
  useEffect(() => {
    let rafId = 0;
    let last = performance.now();
    let disposed = false;

    const tick = (nowMs: number) => {
      rafId = 0;
      if (disposed) return;

      const dt = Math.min(0.032, Math.max(0.001, (nowMs - last) / 1000));
      last = nowMs;

      const macMode = isMacNotchRef.current;
      const fsHidden = isFullscreenRef.current;
      const isExpandedTarget = expandedRef.current;
      const compactTarget = smartHiddenRef.current
        ? macMode
          ? MAC_SMART_PEEK
          : ISLAND_SMART_PEEK
        : compactDimsRef.current;
      const expBase = macMode ? MAC_EXPANDED : ISLAND_EXPANDED;
      const cur = morphRef.current;
      const vel = velRef.current;
      const em = expandMorphRef.current;

      const cTarget = fsHidden
        ? {
            w: compactTarget.w,
            h: compactTarget.h,
            r: compactTarget.r,
            y: -cur.h - 18,
            f: compactTarget.f,
            op: 0,
          }
        : {
            ...compactTarget,
            op: 1,
          };

      const speed = Math.max(0.6, Math.min(1.6, settingsRef.current.animationSpeed || 1));
      const dampScale = Math.sqrt(speed);
      const subSteps = Math.max(1, Math.ceil(dt / 0.004));
      const hStep = dt / subSteps;

      const cStiff = 340 * speed;
      const cDamp = 28 * dampScale;
      const cDampFactor = Math.exp(-cDamp * hStep);
      for (let s = 0; s < subSteps; s++) {
        vel.w = (vel.w + (cTarget.w - cur.w) * cStiff * hStep) * cDampFactor;
        vel.h = (vel.h + (cTarget.h - cur.h) * cStiff * hStep) * cDampFactor;
        vel.r = (vel.r + (cTarget.r - cur.r) * cStiff * hStep) * cDampFactor;
        vel.y = (vel.y + (cTarget.y - cur.y) * cStiff * hStep) * cDampFactor;
        vel.f = (vel.f + (cTarget.f - cur.f) * cStiff * hStep) * cDampFactor;
        vel.op = (vel.op + (cTarget.op - cur.op) * cStiff * hStep) * cDampFactor;

        cur.w += vel.w * hStep;
        cur.h += vel.h * hStep;
        cur.r += vel.r * hStep;
        cur.y += vel.y * hStep;
        cur.f += vel.f * hStep;
        cur.op = Math.max(0, Math.min(1, cur.op + vel.op * hStep));
      }

      const compactSettled =
        Math.abs(cTarget.w - cur.w) < 0.08 &&
        Math.abs(cTarget.h - cur.h) < 0.08 &&
        Math.abs(cTarget.r - cur.r) < 0.08 &&
        Math.abs(cTarget.y - cur.y) < 0.08 &&
        Math.abs(cTarget.f - cur.f) < 0.08 &&
        Math.abs(cTarget.op - cur.op) < 0.008 &&
        Math.abs(vel.w) < 0.1 &&
        Math.abs(vel.h) < 0.1 &&
        Math.abs(vel.r) < 0.1 &&
        Math.abs(vel.y) < 0.1 &&
        Math.abs(vel.f) < 0.1;

      if (compactSettled) {
        cur.w = cTarget.w;
        cur.h = cTarget.h;
        cur.r = cTarget.r;
        cur.y = cTarget.y;
        cur.f = cTarget.f;
        cur.op = cTarget.op;
        vel.w = 0;
        vel.h = 0;
        vel.r = 0;
        vel.y = 0;
        vel.f = 0;
        vel.op = 0;
      }

      // Elastic expand / rapid closing melt state machine (matches Dock Launchpad feel)
      if (isExpandedTarget) {
        if (em.phase !== "opening") {
          const wasClosed = em.phase === "closed";
          em.phase = "opening";
          if (wasClosed) {
            em.pW = 0;
            em.pY = 0;
            em.vY = 3.4;
            em.vW = 1.6;
            em.contentAlpha = 0;
          }
        }
        const yStiff = 385 * speed;
        const yDamp = 20.5 * dampScale;
        const wStiff = 315 * speed;
        const wDamp = 19 * dampScale;
        const yFade = Math.exp(-yDamp * hStep);
        const wFade = Math.exp(-wDamp * hStep);
        for (let s = 0; s < subSteps; s++) {
          em.vY = (em.vY + (1.0 - em.pY) * yStiff * hStep) * yFade;
          em.pY = Math.max(0, em.pY + em.vY * hStep);

          em.vW = (em.vW + (1.0 - em.pW) * wStiff * hStep) * wFade;
          em.pW = Math.max(0, em.pW + em.vW * hStep);
        }
        if (Math.min(em.pW, em.pY) > 0.35) {
          em.contentAlpha = Math.min(1, em.contentAlpha + dt * 9.5 * speed);
        }
      } else if (em.phase !== "closed") {
        em.phase = "closing";
        em.contentAlpha = Math.max(0, em.contentAlpha - dt * 14 * speed);
        const wFade = Math.exp(-28 * dampScale * hStep);
        const yFade = Math.exp(-25 * dampScale * hStep);
        for (let s = 0; s < subSteps; s++) {
          em.vW = (em.vW + (0.0 - em.pW) * 440 * speed * hStep) * wFade;
          em.pW = Math.max(0, em.pW + em.vW * hStep);
          em.vY = (em.vY + (0.0 - em.pY) * 320 * speed * hStep) * yFade;
          em.pY = Math.max(0, em.pY + em.vY * hStep);
        }
        if (em.pW <= 0.02 && em.pY <= 0.02) {
          em.pW = 0;
          em.pY = 0;
          em.vW = 0;
          em.vY = 0;
          em.contentAlpha = 0;
          em.phase = "closed";
          if (renderedExpandedRef.current) {
            renderedExpandedRef.current = false;
            setRenderedExpanded(false);
          }
        }
      }

      const expandSettled =
        (em.phase === "closed" && !isExpandedTarget) ||
        (em.phase === "opening" &&
          isExpandedTarget &&
          Math.abs(1.0 - em.pW) < 0.0015 &&
          Math.abs(1.0 - em.pY) < 0.0015 &&
          Math.abs(em.vW) < 0.015 &&
          Math.abs(em.vY) < 0.015 &&
          em.contentAlpha >= 0.999);

      if (expandSettled && em.phase === "opening") {
        em.pW = 1;
        em.pY = 1;
        em.vW = 0;
        em.vY = 0;
        em.contentAlpha = 1;
      }

      const toastTarget =
        !isExpandedTarget && em.phase === "closed" && notifToastRef.current !== null && !fsHidden
          ? 1
          : 0;
      const tm = toastMorphRef.current;
      const tStiff = 380 * speed;
      const tDamp = 28 * dampScale;
      const tFade = Math.exp(-tDamp * dt);
      tm.v = (tm.v + (toastTarget - tm.p) * tStiff * dt) * tFade;
      tm.p = Math.max(0, tm.p + tm.v * dt);

      const toastSettled =
        Math.abs(toastTarget - tm.p) < 0.008 && Math.abs(tm.v) < 0.04;
      if (toastSettled) {
        tm.p = toastTarget;
        tm.v = 0;
      }
      if (
        toastTarget === 0 &&
        tm.p <= 0.015 &&
        toastSettled &&
        renderedToastRef.current !== null
      ) {
        tm.p = 0;
        tm.v = 0;
        renderedToastRef.current = null;
        setRenderedToast(null);
      }

      // Music-reactive glass modulation (sleeps at 0% CPU when quiet or disabled)
      const m = musicReactiveRef.current;
      const mt = musicTargetRef.current;
      const musicActive = Boolean(settingsRef.current.musicReactiveGlass) && !fsHidden;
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

      const settled = compactSettled && expandSettled && toastSettled && musicSettled;
      const tp = tm.p;

      // Interpolate SDF capsule smoothly between compact pill and expanded 484×310 target
      const fusion = Math.min(1, Math.max(0, Math.min(em.pW, em.pY)));
      const expX = (WIN_W - expBase.w) / 2;
      const expY = fsHidden ? -expBase.h - 18 : expBase.y;
      const capW =
        em.phase === "closed"
          ? cur.w
          : Math.max(24, cur.w + (expBase.w - cur.w) * em.pW);
      const capH =
        em.phase === "closed"
          ? cur.h
          : Math.max(24, cur.h + (expBase.h - cur.h) * em.pY);
      const capR =
        em.phase === "closed"
          ? cur.r
          : Math.max(4, cur.r + (expBase.r - cur.r) * fusion);
      const capY =
        em.phase === "closed"
          ? cur.y
          : cur.y + (expY - cur.y) * Math.min(1.04, Math.max(0, em.pY));
      const capF =
        em.phase === "closed"
          ? cur.f
          : Math.max(0, cur.f + (expBase.f - cur.f) * fusion);
      const capX = (WIN_W - capW) / 2;
      const compactX = (WIN_W - cur.w) / 2;

      const nextCapsules: GlassCapsule[] =
        fsHidden && cur.op < 0.02
          ? []
          : [{ x: capX, y: capY, w: capW, h: capH, radius: capR, topFillet: capF }];

      // Compact pill DOM: GPU transform + opacity ONLY during expand/collapse (sync width only when closed)
      if (compactPillRef.current) {
        const compactFade = Math.max(0, Math.min(1, 1 - em.pY * 2.6));
        const compactOp = cur.op * compactFade;
        if (em.phase === "closed") {
          compactPillRef.current.style.width = `${cur.w.toFixed(1)}px`;
          compactPillRef.current.style.height = `${cur.h.toFixed(1)}px`;
          compactPillRef.current.style.borderRadius = macMode
            ? `0px 0px ${cur.r.toFixed(1)}px ${cur.r.toFixed(1)}px`
            : `${cur.r.toFixed(1)}px`;
        }
        compactPillRef.current.style.transform = `translate3d(${compactX.toFixed(1)}px, ${cur.y.toFixed(1)}px, 0)`;
        compactPillRef.current.style.opacity = compactOp.toFixed(3);
        compactPillRef.current.style.pointerEvents =
          em.phase === "closed" && compactOp > 0.2 ? "auto" : "none";
      }

      // Expanded shell DOM: fixed 484×310 layout, pure GPU transform+scale+opacity during morph
      if (expandedShellRef.current) {
        if (em.phase === "closed") {
          expandedShellRef.current.style.visibility = "hidden";
          expandedShellRef.current.style.opacity = "0";
          expandedShellRef.current.style.pointerEvents = "none";
          expandedShellRef.current.style.willChange = "auto";
        } else if (expandSettled && em.phase === "opening" && !fsHidden) {
          expandedShellRef.current.style.visibility = "visible";
          expandedShellRef.current.style.willChange = "auto";
          expandedShellRef.current.style.transform = `translate(${Math.round(expX)}px, ${Math.round(expY)}px)`;
          expandedShellRef.current.style.opacity = "1";
          expandedShellRef.current.style.pointerEvents = "auto";
        } else {
          expandedShellRef.current.style.visibility = "visible";
          expandedShellRef.current.style.willChange = "transform, opacity";
          expandedShellRef.current.style.transform = `translate3d(${capX.toFixed(1)}px, ${capY.toFixed(1)}px, 0) scale(${(capW / expBase.w).toFixed(4)}, ${(capH / expBase.h).toFixed(4)})`;
          expandedShellRef.current.style.opacity = (cur.op * em.contentAlpha).toFixed(3);
          expandedShellRef.current.style.pointerEvents =
            isExpandedTarget && em.contentAlpha > 0.5 ? "auto" : "none";
        }
      }

      const measuredToastH = toastCardRef.current?.offsetHeight || 0;
      if (measuredToastH > 10) {
        toastHeightRef.current = measuredToastH;
      }
      const toastH = toastHeightRef.current || 58;

      if (
        tp > 0.015 &&
        renderedToastRef.current !== null &&
        !fsHidden &&
        !isExpandedTarget &&
        em.phase === "closed"
      ) {
        const TOAST_W = 336;
        const TOAST_GAP = 8;
        const sx = 0.86 + 0.14 * tp;
        const sy = 0.84 + 0.16 * tp;
        const tw = TOAST_W * sx;
        const th = toastH * sy;
        const tx = (WIN_W - tw) / 2;
        const ty = cur.y + cur.h + TOAST_GAP - (1 - tp) * 14;
        nextCapsules.push({ x: tx, y: ty, w: tw, h: th, radius: 16 });
        if (toastCardRef.current) {
          toastCardRef.current.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;
          toastCardRef.current.style.transformOrigin = "top left";
          toastCardRef.current.style.opacity = Math.min(1, Math.max(0, tp * 1.15)).toFixed(3);
        }
      } else if (toastCardRef.current) {
        toastCardRef.current.style.opacity = "0";
      }

      capsulesRef.current = nextCapsules;

      if (settled) {
        animatingRef.current = false;
        requestRenderRef.current?.();
        if (!isExpandedTarget && em.phase === "closed") {
          const filPad = macMode ? Math.ceil(cur.f) : 0;
          const toastActive =
            notifToastRef.current !== null ||
            toastMorphRef.current.p > 0.015 ||
            renderedToastRef.current !== null;
          if (smartHiddenRef.current && !toastActive) {
            sendBackdropRoi([
              Math.round(Math.max(0, compactX - 24 - filPad)),
              0,
              Math.round(Math.min(WIN_W, cur.w + 48 + filPad * 2)),
              36,
            ]);
          } else {
            const roiW = toastActive ? Math.max(cur.w, 336) : cur.w;
            const roiX = (WIN_W - roiW) / 2;
            const roiBottom = toastActive
              ? cur.y + cur.h + 8 + toastHeightRef.current + 36
              : cur.y + cur.h + 36;
            sendBackdropRoi([
              Math.round(Math.max(0, roiX - 28 - filPad)),
              0,
              Math.round(Math.min(WIN_W, roiW + 56 + filPad * 2)),
              Math.round(Math.min(WIN_H, roiBottom)),
            ]);
          }
        }
      } else {
        animatingRef.current = true;
        rafId = requestAnimationFrame(tick);
      }
    };

    const wakeSpring = () => {
      if (disposed) return;
      const toastActive =
        !expandedRef.current &&
        expandMorphRef.current.phase === "closed" &&
        (notifToastRef.current !== null ||
          toastMorphRef.current.p > 0.015 ||
          renderedToastRef.current !== null);
      if (
        expandedRef.current ||
        expandMorphRef.current.phase !== "closed" ||
        !smartHiddenRef.current ||
        toastActive
      ) {
        const cur = morphRef.current;
        if (expandedRef.current || expandMorphRef.current.phase !== "closed") {
          sendBackdropRoi(null);
        } else {
          const t = compactDimsRef.current;
          const maxW = Math.max(cur.w, t.w, toastActive ? 336 : 0);
          const filPad = isMacNotchRef.current ? Math.ceil(Math.max(cur.f, t.f)) : 0;
          const tx = (WIN_W - maxW) / 2;
          const bottomBase = Math.max(cur.y, t.y) + Math.max(cur.h, t.h);
          const roiBottom = toastActive
            ? bottomBase + 8 + toastHeightRef.current + 36
            : bottomBase + 36;
          sendBackdropRoi([
            Math.round(Math.max(0, tx - 28 - filPad)),
            0,
            Math.round(Math.min(WIN_W, maxW + 56 + filPad * 2)),
            Math.round(Math.min(WIN_H, roiBottom)),
          ]);
        }
      }
      animatingRef.current = true;
      requestRenderRef.current?.();
      if (rafId === 0) {
        last = performance.now();
        rafId = requestAnimationFrame(tick);
      }
    };
    wakeSpringRef.current = wakeSpring;

    wakeSpring();

    return () => {
      disposed = true;
      wakeSpringRef.current = null;
      if (rafId !== 0) cancelAnimationFrame(rafId);
    };
  }, [sendBackdropRoi]);

  useEffect(() => {
    if (expanded) {
      sendBackdropRoi(null);
    }
    wakeSpringRef.current?.();
  }, [
    expanded,
    smartHidden,
    isFullscreen,
    activeTab,
    settings,
    isMacNotch,
    media.hasSession,
    media.isPlaying,
    pomoRunning,
    pomoFinished,
    weather.available,
    sysStatus.hasBattery,
    compactDims.w,
    compactDims.h,
    compactDims.f,
    notifToast,
    renderedToast,
    sendBackdropRoi,
  ]);

  // Measure active tab pill for smooth sliding indicator (offsetLeft/offsetWidth are transform-invariant)
  useLayoutEffect(() => {
    if (!expanded || showNotifications) {
      setTabIndicator((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    const btn = tabBtnRefs.current[activeTab];
    if (!btn || btn.offsetWidth <= 0) return;
    setTabIndicator({ left: btn.offsetLeft, width: btn.offsetWidth, ready: true });
  }, [expanded, showNotifications, activeTab, settings.notchVisualStyle]);

  const showTemporarySeekHint = (msg: string) => {
    setSeekHint(msg);
    if (seekHintTimerRef.current) {
      window.clearTimeout(seekHintTimerRef.current);
    }
    seekHintTimerRef.current = window.setTimeout(() => {
      setSeekHint(null);
    }, 2800);
  };

  const handleMediaAction = (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "media_prev" || cmd === "media_next") {
      lastNavDirRef.current = cmd === "media_prev" ? -1 : 1;
      if (lastNavDirTimerRef.current !== null) {
        window.clearTimeout(lastNavDirTimerRef.current);
      }
      lastNavDirTimerRef.current = window.setTimeout(() => {
        lastNavDirTimerRef.current = null;
        lastNavDirRef.current = null;
      }, 1500);
    }
    invoke<MediaState>(cmd, args)
      .then((st) => {
        setMedia(st);
        setLivePosition(computeLivePosition(st, Date.now()));
        if (st.seekRejected) {
          showTemporarySeekHint(
            `${st.sourceApp || "Este reproductor"} rechazó el cambio de posición`
          );
        }
      })
      .catch(() => {});
  };

  const selectPomoMode = (nextMode: PomodoroMode) => {
    invoke<TimerStateDto>("timer_select_pomodoro", { mode: nextMode })
      .then(applyTimerState)
      .catch(() => {});
  };

  const adjustPomoMinutes = (delta: number) => {
    if (pomoRunning) return;
    invoke<TimerStateDto>("timer_adjust_seconds", { deltaSec: delta * 60 })
      .then(applyTimerState)
      .catch(() => {});
  };

  const togglePomo = () => {
    invoke<TimerStateDto>("timer_toggle")
      .then(applyTimerState)
      .catch(() => {});
  };

  const resetPomo = () => {
    invoke<TimerStateDto>("timer_reset")
      .then(applyTimerState)
      .catch(() => {});
  };

  const dismissTimerFinished = () => {
    invoke<TimerStateDto>("timer_dismiss_finished")
      .then(applyTimerState)
      .catch(() => {});
  };

  const dismissNotification = (id: string | number) => {
    if (notifToast && String(notifToast.id) === String(id)) {
      setNotifToast(null);
      if (notifToastTimerRef.current !== null) {
        window.clearTimeout(notifToastTimerRef.current);
        notifToastTimerRef.current = null;
      }
      if (lastNavDirTimerRef.current !== null) {
        window.clearTimeout(lastNavDirTimerRef.current);
        lastNavDirTimerRef.current = null;
      }
      if (mediaPulseTimerRef.current !== null) {
        window.clearTimeout(mediaPulseTimerRef.current);
        mediaPulseTimerRef.current = null;
      }
      if (eqBurstTimerRef.current !== null) {
        window.clearTimeout(eqBurstTimerRef.current);
        eqBurstTimerRef.current = null;
      }
      if (thumbFadeTimerRef.current !== null) {
        window.clearTimeout(thumbFadeTimerRef.current);
        thumbFadeTimerRef.current = null;
      }
    }
    invoke<NotificationsStateDto>("dismiss_notification", { id })
      .then((ns) => {
        if (ns) setNotifications(ns);
      })
      .catch(() => {});
  };

  const clearAllNotifications = () => {
    setNotifToast(null);
    invoke<NotificationsStateDto>("clear_all_notifications")
      .then((ns) => {
        if (ns) setNotifications(ns);
      })
      .catch(() => {});
  };

  const selectTabWithSlide = (nextTab: NotchTab) => {
    setShowNotifications(false);
    if (nextTab === activeTabRef.current && !showNotificationsRef.current) return;
    const curIdx = NOTCH_TAB_ORDER.indexOf(activeTabRef.current);
    const nextIdx = NOTCH_TAB_ORDER.indexOf(nextTab);
    setTabSlideDir(nextIdx >= curIdx ? 1 : -1);
    setTabAnimSeq((n) => n + 1);
    activeTabRef.current = nextTab;
    setActiveTab(nextTab);
  };

  const batPct = Math.max(0, Math.min(100, Math.round(sysStatus.batteryPct)));
  const isEnergySaver = Boolean(sysStatus.energySaverOn);
  const batColor = isEnergySaver
    ? "#fb923c"
    : sysStatus.batteryCharging
    ? "#34d399"
    : batPct <= 15
    ? "#f87171"
    : batPct <= 25
    ? "#fbbf24"
    : "rgba(255,255,255,0.9)";
  const batLabelColor = isEnergySaver
    ? "#fdba74"
    : sysStatus.batteryCharging
    ? "#6ee7b7"
    : batPct <= 15
    ? "#fca5a5"
    : batPct <= 25
    ? "#fde68a"
    : "rgba(255,255,255,0.86)";

  const weatherChip = showWeatherChip ? (
    <span
      title={weather.city ? `Clima en ${weather.city}` : "Temperatura actual"}
      className="tabular-nums"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 3,
        fontSize: 11.5,
        fontWeight: 600,
        color: "rgba(255,255,255,0.88)",
        flexShrink: 0,
      }}
    >
      {renderWeatherIcon(weather.weatherCode, 12, weather.isDay !== false)}
      <span>{Math.round(weather.tempC)}°</span>
    </span>
  ) : null;

  const batteryChip = showBatteryChip ? (
    <span
      title={`Batería: ${batPct}%${sysStatus.batteryCharging ? " (Cargando)" : ""}${isEnergySaver ? " · Ahorro de energía" : ""}`}
      className="tabular-nums"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 3.5,
        fontSize: 11,
        fontWeight: 650,
        color: batLabelColor,
        flexShrink: 0,
      }}
    >
      <span style={{ display: "inline-flex", alignItems: "center" }}>
        <span
          className={isEnergySaver ? "battery-saver-shell" : undefined}
          style={{
            position: "relative",
            width: 15,
            height: 9,
            borderRadius: 2.5,
            border: `1px solid ${batColor}`,
            padding: 1,
            display: "inline-flex",
            alignItems: "center",
          }}
        >
          <span
            className={isEnergySaver ? "battery-saver-fill" : undefined}
            style={{
              position: "relative",
              overflow: "hidden",
              height: "100%",
              width: `${Math.max(8, batPct)}%`,
              borderRadius: 1.2,
              background: isEnergySaver
                ? "linear-gradient(90deg, #f59e0b 0%, #fb923c 100%)"
                : batColor,
            }}
          />
          {sysStatus.batteryCharging && (
            <Zap
              size={7}
              fill={isEnergySaver ? "#1c1104" : "#0b0f17"}
              color={isEnergySaver ? "#1c1104" : "#0b0f17"}
              style={{
                position: "absolute",
                left: "50%",
                top: "50%",
                transform: "translate(-50%, -50%)",
                zIndex: 1,
              }}
            />
          )}
        </span>
        <span
          style={{
            width: 1.5,
            height: 4,
            borderRadius: "0 1px 1px 0",
            background: batColor,
            marginLeft: 1,
            opacity: 0.75,
          }}
        />
      </span>
      <span className={isEnergySaver ? "battery-saver-label" : undefined}>{batPct}%</span>
    </span>
  ) : null;

  const toggleDnd = useCallback(() => {
    const next = !settingsRef.current.dndEnabled;
    setSettings((prev) => ({ ...prev, dndEnabled: next }));
    void invoke("set_dnd_enabled", { enabled: next }).catch(() => {
      setSettings((prev) => ({ ...prev, dndEnabled: !next }));
    });
  }, []);

  const toggleMicMute = useCallback(() => {
    const prevMuted = privacy.micMuted;
    setPrivacy((prev) => ({ ...prev, micMuted: !prev.micMuted }));
    void invoke<unknown>("toggle_mic_mute")
      .then((res) => {
        if (typeof res === "boolean") {
          setPrivacy((prev) => ({ ...prev, micMuted: res }));
        } else if (res && typeof res === "object" && "muted" in res) {
          const mutedVal = Boolean((res as { muted?: unknown }).muted);
          setPrivacy((prev) => ({ ...prev, micMuted: mutedVal }));
        }
      })
      .catch(() => {
        setPrivacy((prev) => ({ ...prev, micMuted: prevMuted }));
      });
  }, [privacy.micMuted]);

  const pinCurrentKind =
    activeTab === "music" ||
    activeTab === "weather" ||
    activeTab === "clock" ||
    activeTab === "metrics"
      ? activeTab
      : null;

  const clockStr = now.toLocaleTimeString(settings.dockClock24h ? "es-MX" : "en-US", {
    hour: settings.dockClock24h ? "2-digit" : "numeric",
    minute: "2-digit",
    hour12: !settings.dockClock24h,
  });
  const pomoBadge = `${Math.floor(Math.max(0, pomoRemainingSec) / 60)
    .toString()
    .padStart(2, "0")}:${(Math.max(0, pomoRemainingSec) % 60).toString().padStart(2, "0")}`;
  const pomoProgress =
    pomoTotalSec > 0 ? Math.max(0, Math.min(1, pomoRemainingSec / pomoTotalSec)) : 0;
  const miniRingR = 5.2;
  const miniRingC = 2 * Math.PI * miniRingR;
  const miniRingOffset = miniRingC * (1 - pomoProgress);
  const timerUrgent = pomoRunning && pomoRemainingSec > 0 && pomoRemainingSec <= 10;

  const timerPill = showPomoLive ? (
    pomoFinished ? (
      <span
        className="timer-pill-pop timer-finish-glow"
        onClick={(e) => {
          e.stopPropagation();
          dismissTimerFinished();
        }}
        title="Clic para detener alerta"
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 3.5,
          fontSize: 10.5,
          fontWeight: 700,
          color: "#6ee7b7",
          background: "rgba(52, 211, 153, 0.22)",
          border: "1px solid rgba(52, 211, 153, 0.45)",
          padding: "1.5px 6.5px",
          borderRadius: 999,
          flexShrink: 0,
        }}
      >
        <Bell size={10} className="timer-finish-bell" />
        <span>¡Listo!</span>
      </span>
    ) : (
      <span
        className={`tabular-nums timer-pill-pop ${timerUrgent ? "timer-urgent-pulse" : ""}`}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
          fontSize: 10.5,
          fontWeight: 680,
          color: timerUrgent
            ? "#fca5a5"
            : pomoRunning
            ? "#fbbf24"
            : "rgba(255,255,255,0.78)",
          background: timerUrgent
            ? "rgba(239, 68, 68, 0.2)"
            : "rgba(251, 191, 36, 0.14)",
          border: timerUrgent
            ? "1px solid rgba(248, 113, 113, 0.45)"
            : "1px solid rgba(251, 191, 36, 0.28)",
          padding: "1.5px 6px 1.5px 4.5px",
          borderRadius: 999,
          flexShrink: 0,
        }}
      >
        <svg width="13" height="13" style={{ transform: "rotate(-90deg)", flexShrink: 0 }}>
          <circle
            cx="6.5"
            cy="6.5"
            r={miniRingR}
            fill="none"
            stroke="rgba(255,255,255,0.18)"
            strokeWidth="1.6"
          />
          <circle
            cx="6.5"
            cy="6.5"
            r={miniRingR}
            fill="none"
            stroke={timerUrgent ? "#f87171" : pomoRunning ? "#fbbf24" : "rgba(255,255,255,0.65)"}
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeDasharray={miniRingC}
            strokeDashoffset={miniRingOffset}
            style={{ transition: "stroke-dashoffset 280ms ease" }}
          />
        </svg>
        <span>{pomoBadge}</span>
      </span>
    )
  ) : null;

  const notifCount = notifications.items.length;
  const hasLiveCompactFft =
    settings.musicReactiveGlass && audioBands.some((b) => b > 0.02);
  const compactEqHeights = hasLiveCompactFft
    ? [
        Math.max(3, Math.round(3 + ((audioBands[0] + audioBands[1]) / 2) * 10)),
        Math.max(3, Math.round(3 + ((audioBands[2] + audioBands[3]) / 2) * 10)),
        Math.max(3, Math.round(3 + ((audioBands[4] + audioBands[5]) / 2) * 10)),
        Math.max(3, Math.round(3 + ((audioBands[6] + audioBands[7]) / 2) * 10)),
      ]
    : null;

  const activeDl = downloads.active[0] ?? null;
  const recentDl = downloads.recentCompleted[0] ?? null;

  const privacyDots = (privacy.micActive || privacy.camActive) ? (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
      {privacy.micActive && (
        <button
          type="button"
          className="privacy-dot mic"
          title={`Micrófono en uso${privacy.micApps.length ? `: ${privacy.micApps.join(", ")}` : ""}${privacy.micMuted ? " (Silenciado)" : ""} · Clic para alternar silencio`}
          aria-label="Alternar silencio de micrófono"
          onClick={(e) => {
            e.stopPropagation();
            toggleMicMute();
          }}
          style={{
            width: privacy.micMuted ? 12 : 7,
            height: privacy.micMuted ? 12 : 7,
            padding: 0,
            border: "none",
            borderRadius: "50%",
            background: privacy.micMuted ? "rgba(239, 68, 68, 0.25)" : "#fb923c",
            boxShadow: privacy.micMuted ? "none" : "0 0 8px rgba(251, 146, 60, 0.85)",
            color: "#fca5a5",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            cursor: "pointer",
            flexShrink: 0,
          }}
        >
          {privacy.micMuted && <MicOff size={8} />}
        </button>
      )}
      {privacy.camActive && (
        <span
          className="privacy-dot cam"
          title={`Cámara en uso${privacy.camApps.length ? `: ${privacy.camApps.join(", ")}` : ""}`}
          style={{
            width: 7,
            height: 7,
            borderRadius: "50%",
            background: "#34d399",
            boxShadow: "0 0 8px rgba(52, 211, 153, 0.85)",
            flexShrink: 0,
          }}
        />
      )}
    </span>
  ) : null;

  const downloadsBadge = activeDl ? (
    <span
      className="download-ring-badge"
      title={`Descargando: ${activeDl.fileName} · ${formatDownloadSpeed(activeDl.speedKbps)}`}
      style={{
        width: 13,
        height: 13,
        borderRadius: "50%",
        border: "2px solid rgba(56, 189, 248, 0.28)",
        borderTopColor: "#38bdf8",
        display: "inline-flex",
        flexShrink: 0,
        animation: "spin 0.9s linear infinite",
      }}
    />
  ) : recentDl ? (
    <button
      type="button"
      title={`Descarga completada: ${recentDl.fileName} · Clic para mostrar en Explorador`}
      aria-label="Abrir carpeta de descarga"
      onClick={(e) => {
        e.stopPropagation();
        invoke("reveal_in_explorer", { path: recentDl.path }).catch(() => {
          void invoke("reveal_shelf_file", { path: recentDl.path }).catch(() => {});
        });
      }}
      style={{
        width: 15,
        height: 15,
        padding: 0,
        borderRadius: "50%",
        border: "1px solid rgba(52, 211, 153, 0.55)",
        background: "rgba(52, 211, 153, 0.22)",
        color: "#6ee7b7",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        cursor: "pointer",
        flexShrink: 0,
      }}
    >
      <Check size={9} strokeWidth={3} />
    </button>
  ) : null;

  const dndIndicator = settings.dndEnabled ? (
    <span
      title="No Molestar activo"
      style={{
        display: "inline-flex",
        alignItems: "center",
        color: "#c4b5fd",
        flexShrink: 0,
      }}
    >
      <Moon size={11} />
    </span>
  ) : null;

  const compactHeaderInner = (
    <>
      {/* Left: Music live activity or Weather */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "flex-start",
          gap: 6,
          minWidth: 0,
          overflow: "hidden",
        }}
      >
        {showMusicLive ? (
          <>
            <div
              style={{
                position: "relative",
                width: 20,
                height: 20,
                borderRadius: 5,
                overflow: "hidden",
                background: validThumb || prevThumb ? "transparent" : "rgba(255,255,255,0.12)",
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
                  className="media-art-swap"
                  onError={() => setBrokenThumbUrl(compactMedia.thumbnailDataUrl)}
                  style={{
                    position: "absolute",
                    inset: 0,
                    width: "100%",
                    height: "100%",
                    objectFit: "cover",
                  }}
                />
              ) : (
                !prevThumb && <Music2 size={11} />
              )}
            </div>
            <span
              key={trackSwapSeq}
              className={trackSwapSeq > 0 ? "media-track-swap" : undefined}
              style={{
                ["--swap-dir" as string]: trackSwapDir,
                fontSize: 12,
                fontWeight: 600,
                color: "rgba(255,255,255,0.94)",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                minWidth: 0,
              }}
            >
              {compactMedia.title || compactMedia.sourceApp}
            </span>
            <div
              className={`eq-bars ${compactMedia.isPlaying ? "" : "paused"} ${eqBurst ? "swap-burst" : ""}`}
              style={{ flexShrink: 0 }}
            >
              {(compactEqHeights ?? [null, null, null, null]).map((h, i) => (
                <span
                  key={i}
                  className="eq-bar"
                  style={
                    h !== null
                      ? { height: `${h}px`, animation: "none", transition: "height 75ms linear" }
                      : undefined
                  }
                />
              ))}
            </div>
          </>
        ) : (
          weatherChip
        )}
      </div>

      {/* Center: Clock */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 5 }}>
        {settings.notchShowClock && (
          <span
            className="tabular-nums"
            style={{
              fontSize: 12.5,
              fontWeight: 650,
              letterSpacing: "-0.01em",
              color: "rgba(255,255,255,0.92)",
              whiteSpace: "nowrap",
            }}
          >
            {clockStr}
          </span>
        )}
      </div>

      {/* Right: Privacy + Downloads + DND + Timer + (Weather when music live) + Battery */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "flex-end",
          gap: showMusicLive ? 5 : 6,
          minWidth: 0,
        }}
      >
        {privacyDots}
        {downloadsBadge}
        {dndIndicator}
        {timerPill}
        {showMusicLive && weatherChip}
        {batteryChip}
      </div>
    </>
  );

  return (
    <div
      ref={outerRef}
      onMouseLeave={handleMouseLeave}
      style={{ position: "relative", width: "100vw", height: "100vh", overflow: "hidden" }}
    >
      <LiquidGlassCanvas
        windowId="notch"
        active={settings.notchEnabled && fullscreenCanvasActive}
        capsulesRef={capsulesRef}
        musicReactiveRef={musicReactiveRef}
        musicBandsRef={musicBandsRef}
        adaptiveTintRef={adaptiveTintRef}
        opticsRef={opticsRef}
        onTelemetry={setTelemetry}
        powerSaver={settings.powerSaverMode}
        animatingRef={animatingRef}
        requestRenderRef={requestRenderRef}
      />

      {!expanded && smartHidden && !isFullscreen && (
        <div
          aria-label="Mostrar Notch"
          onMouseEnter={handleMouseEnter}
          onMouseLeave={handleMouseLeave}
          onClick={() => openExpanded()}
          style={{
            position: "absolute",
            left: (WIN_W - (smartPeekTarget.w + 28)) / 2,
            top: 0,
            width: smartPeekTarget.w + 28,
            height: 18,
            zIndex: 3,
            cursor: "pointer",
            background: "transparent",
          }}
        />
      )}

      {/* Compact Live-Activity Pill (GPU transform + opacity ONLY during expand/collapse) */}
      <div
        ref={compactPillRef}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          width: compactDims.w,
          height: compactDims.h,
          borderRadius: isMacNotch
            ? `0px 0px ${compactDims.r}px ${compactDims.r}px`
            : `${compactDims.r}px`,
          overflow: "hidden",
          transformOrigin: "top left",
          zIndex: 2,
          display: "flex",
          flexDirection: "column",
        }}
      >
        <div
          role="button"
          tabIndex={0}
          className={isMediaPulsing && !expanded ? "media-pill-pulse" : undefined}
          aria-expanded={expanded}
          aria-label="Expandir Notch"
          onClick={() => openExpanded()}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              openExpanded();
            }
          }}
          style={{
            height: compactDims.h,
            minHeight: compactDims.h,
            width: "100%",
            padding: "0 13px",
            border: "none",
            background: "transparent",
            color: "inherit",
            fontFamily: "inherit",
            textAlign: "left",
            display: "grid",
            gridTemplateColumns: "minmax(0, 1fr) auto minmax(0, 1fr)",
            alignItems: "center",
            gap: 8,
            cursor: "pointer",
            opacity: smartHidden && !expanded ? 0 : 1,
            transition: "opacity 150ms ease",
          }}
        >
          {compactHeaderInner}
        </div>
      </div>

      {/* Fixed-layout GPU-composited Expanded Notch Shell (484×310, zero layout thrashing) */}
      {renderedExpanded && (
        <div
          ref={expandedShellRef}
          onMouseEnter={handleMouseEnter}
          onMouseLeave={handleMouseLeave}
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            width: expandedTarget.w,
            height: expandedTarget.h,
            borderRadius: isMacNotch
              ? `0px 0px ${expandedTarget.r}px ${expandedTarget.r}px`
              : `${expandedTarget.r}px`,
            overflow: "hidden",
            transformOrigin: "top left",
            opacity: 0,
            visibility: "hidden",
            pointerEvents: "none",
            zIndex: 3,
            display: "flex",
            flexDirection: "column",
          }}
        >
          <div
            role="button"
            tabIndex={0}
            aria-expanded={expanded}
            aria-label="Contraer Notch"
            onClick={() => {
              clearCollapseTimer();
              expandedRef.current = false;
              setExpanded(false);
              setShowNotifications(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                clearCollapseTimer();
                expandedRef.current = false;
                setExpanded(false);
                setShowNotifications(false);
              }
            }}
            style={{
              height: compactDims.h,
              minHeight: compactDims.h,
              width: "100%",
              padding: "0 13px",
              border: "none",
              background: "transparent",
              color: "inherit",
              fontFamily: "inherit",
              textAlign: "left",
              display: "grid",
              gridTemplateColumns: "minmax(0, 1fr) auto minmax(0, 1fr)",
              alignItems: "center",
              gap: 8,
              cursor: "pointer",
            }}
          >
            {compactHeaderInner}
          </div>

          <div
            style={{
              flex: 1,
              minHeight: 0,
              padding: "2px 14px 13px",
              display: "flex",
              flexDirection: "column",
              gap: 9,
            }}
          >
            {/* Tab Navigation with sliding indicator */}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
              <div
                ref={tabBarRef}
                className="notch-tab-bar"
                style={{ position: "relative", display: "flex", alignItems: "center", gap: 1 }}
              >
                {tabIndicator.ready && !showNotifications && (
                  <span
                    className="notch-tab-indicator"
                    style={{
                      transform: `translate3d(${tabIndicator.left}px, 0, 0)`,
                      width: `${tabIndicator.width}px`,
                    }}
                  />
                )}
                {(
                  [
                    { id: "control", label: "Control", icon: <SlidersHorizontal size={11} /> },
                    { id: "weather", label: "Clima", icon: <CloudSun size={11} /> },
                    { id: "music", label: "Música", icon: <Music2 size={11} /> },
                    { id: "clock", label: "Reloj", icon: <Clock size={11} /> },
                    { id: "metrics", label: "Sistema", icon: <Activity size={11} /> },
                    { id: "shelf", label: "Shelf", icon: <FolderOpen size={11} /> },
                  ] as { id: NotchTab; label: string; icon: ReactNode }[]
                ).map((t) => {
                  const isActive = !showNotifications && activeTab === t.id;
                  return (
                    <button
                      key={t.id}
                      ref={(el) => {
                        tabBtnRefs.current[t.id] = el;
                      }}
                      type="button"
                      className={`notch-tab-btn ${isActive ? "active" : ""}`}
                      style={{
                        position: "relative",
                        zIndex: 1,
                        padding: "4px 6.5px",
                        fontSize: 10.5,
                        gap: 3.5,
                        background: "transparent",
                        borderColor: "transparent",
                      }}
                      onClick={() => selectTabWithSlide(t.id)}
                    >
                      {t.icon} {t.label}
                    </button>
                  );
                })}
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 3, flexShrink: 0 }}>
                {!showNotifications && pinCurrentKind && (
                  <button
                    type="button"
                    className="shelf-icon-btn"
                    title="Fijar este widget al escritorio"
                    onClick={() => {
                      void invoke("pin_desktop_widget", { kind: pinCurrentKind }).catch(() => {});
                    }}
                    style={{ color: "var(--accent)" }}
                  >
                    <Pin size={11.5} />
                  </button>
                )}
                <button
                  type="button"
                  className="shelf-icon-btn"
                  title="Buscar con Spotlight"
                  aria-label="Buscar con Spotlight"
                  onClick={() => {
                    collapseImmediately();
                    void invoke("toggle_spotlight").catch(() => {});
                  }}
                >
                  <Search size={12} />
                </button>
                <button
                  type="button"
                  className="shelf-icon-btn"
                  title="Notificaciones"
                  aria-label="Notificaciones"
                  onClick={() => {
                    setShowNotifications((prev) => !prev);
                    setNotifToast(null);
                  }}
                  style={{
                    position: "relative",
                    color: showNotifications ? "#ffffff" : undefined,
                    background: showNotifications ? "var(--accent-soft)" : undefined,
                  }}
                >
                  <Bell
                    key={notifPulseSeq}
                    size={12}
                    className={notifRinging ? "notif-bell-ring" : undefined}
                  />
                  {notifCount > 0 && (
                    <span
                      key={notifCount}
                      className="tabular-nums timer-pill-pop"
                      style={{
                        position: "absolute",
                        top: 1,
                        right: 1,
                        minWidth: 12,
                        height: 12,
                        padding: "0 3px",
                        borderRadius: 999,
                        background: "var(--accent)",
                        color: "#052030",
                        fontSize: 8,
                        fontWeight: 800,
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        lineHeight: 1,
                      }}
                    >
                      {notifCount > 9 ? "9+" : notifCount}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  className="shelf-icon-btn"
                  title="Ajustes"
                  aria-label="Abrir ajustes"
                  onClick={() => {
                    collapseImmediately();
                    void invoke("open_settings_window", { section: "notch", origin: "notch" }).catch(() => {});
                  }}
                >
                  <Settings2 size={12} />
                </button>
              </div>
            </div>

            {showNotifications ? (
              <NotchNotificationsTab
                state={notifications}
                nowMs={now.getTime()}
                onDismiss={dismissNotification}
                onClearAll={clearAllNotifications}
                onBack={() => setShowNotifications(false)}
                onOpenApp={(item) => {
                  void invoke("open_notification_app", {
                    aumid: item.aumid,
                    appName: item.appName,
                  }).catch(() => {});
                  dismissNotification(item.id);
                  collapseImmediately();
                }}
              />
            ) : (
              <div
                key={`${activeTab}-${tabAnimSeq}`}
                className="notch-tab-panel"
                style={{ "--tab-dir": tabSlideDir } as CSSProperties}
              >
                {activeTab === "control" && (
                  <NotchControlTab
                    sysStatus={sysStatus}
                    btState={btState}
                    onBtStateChange={setBtState}
                    media={media}
                    livePosition={livePosition}
                    seekHint={seekHint}
                    trackSwapSeq={trackSwapSeq}
                    trackSwapDir={trackSwapDir}
                    sourceSwapSeq={sourceSwapSeq}
                    mediaArtBgOpacity={settings.mediaArtBgOpacity ?? 0.25}
                    audioBands={audioBands}
                    dndEnabled={settings.dndEnabled}
                    onToggleDnd={toggleDnd}
                    micMuted={privacy.micMuted}
                    onToggleMic={toggleMicMute}
                    onMediaPrev={() => handleMediaAction("media_prev")}
                    onMediaPlayPause={() => handleMediaAction("media_play_pause")}
                    onMediaNext={() => handleMediaAction("media_next")}
                    onSeek={(sec) => {
                      setLivePosition(sec);
                      handleMediaAction("media_seek", { positionSec: sec });
                    }}
                    onUnsupportedSeek={() =>
                      showTemporarySeekHint(
                        `${media.sourceApp || "Este reproductor"} no permite mover la barra desde Windows`
                      )
                    }
                    onCloseNotch={collapseImmediately}
                    onStatusChanged={refreshSystemStatus}
                    onScrubbingChange={(scrubbing) => {
                      scrubbingRef.current = scrubbing;
                      if (!scrubbing && !isHoveredRef.current) {
                        scheduleCollapse();
                      }
                    }}
                  />
                )}

                {activeTab === "weather" && (
                  <NotchWeatherTab
                    weather={weather}
                    onWeatherChange={(next) => setWeather(next)}
                  />
                )}

                {activeTab === "music" && (
                  <MusicTab
                    media={media}
                    livePosition={livePosition}
                    seekHint={seekHint}
                    trackSwapSeq={trackSwapSeq}
                    trackSwapDir={trackSwapDir}
                    sourceSwapSeq={sourceSwapSeq}
                    audioBands={audioBands}
                    showLyrics={settings.notchShowLyrics}
                    onPlayPause={() => handleMediaAction("media_play_pause")}
                    onNext={() => handleMediaAction("media_next")}
                    onPrev={() => handleMediaAction("media_prev")}
                    onSeek={(sec) => {
                      setLivePosition(sec);
                      handleMediaAction("media_seek", { positionSec: sec });
                    }}
                    onUnsupportedSeek={() =>
                      showTemporarySeekHint(
                        `${media.sourceApp || "Este reproductor"} no permite mover la barra desde Windows`
                      )
                    }
                    onScrubbingChange={(scrubbing) => {
                      scrubbingRef.current = scrubbing;
                      if (!scrubbing && !isHoveredRef.current) {
                        scheduleCollapse();
                      }
                    }}
                  />
                )}

                {activeTab === "clock" && (
                  <ClockPomodoroTab
                    now={now}
                    clock24h={settings.dockClock24h}
                    mode={pomoMode}
                    kind={timer.kind}
                    label={timer.label}
                    remainingSec={pomoRemainingSec}
                    totalSec={pomoTotalSec}
                    running={pomoRunning}
                    finished={pomoFinished}
                    onSelectMode={selectPomoMode}
                    onToggleRun={togglePomo}
                    onReset={resetPomo}
                    onAdjustMinutes={adjustPomoMinutes}
                    onDismissFinished={dismissTimerFinished}
                  />
                )}

                {activeTab === "metrics" && (
                  <MetricsTab
                    metrics={metrics}
                    history={metricsHistory}
                    diag={diag}
                    telemetry={telemetry}
                  />
                )}

                {activeTab === "shelf" && (
                  <ShelfTab
                    subTab={shelfSubTab}
                    onSubTabChange={setShelfSubTab}
                    shelfFiles={shelfFiles}
                    isDragHovering={isDragHovering}
                    clipboard={clipboard}
                    onStartDragOut={(paths) => {
                      oleDragActiveRef.current = true;
                      invoke("start_file_drag", { paths })
                        .catch(() => {})
                        .finally(() => {
                          oleDragActiveRef.current = false;
                          if (!isHoveredRef.current) {
                            scheduleCollapse();
                          }
                        });
                    }}
                    onCopyFiles={(paths) => {
                      void invoke("copy_files_to_clipboard", { paths }).catch(() => {});
                    }}
                    onRevealFile={(path) => {
                      void invoke("reveal_in_explorer", { path }).catch(() => {});
                    }}
                    onOpenFile={(path) => {
                      void invoke("open_file_default", { path }).catch(() => {});
                    }}
                    onRemoveFile={(path) => {
                      setShelfFiles((prev) => {
                        const next = prev.filter((f) => f.path !== path);
                        saveShelfPaths(next);
                        return next;
                      });
                    }}
                    onClearFiles={() => {
                      setShelfFiles([]);
                      saveShelfPaths([]);
                    }}
                    onAddShelfFiles={appendShelfFiles}
                    onPasteClipboardFiles={() => {
                      const clipFiles = clipboard.find(
                        (c) => c.kind === "files" && c.filePaths.length > 0
                      );
                      if (clipFiles) {
                        void addPathsToShelf(clipFiles.filePaths);
                      }
                    }}
                    onRestoreClip={(id) => {
                      void invoke<ClipboardEntryDto[]>("clipboard_restore", { id })
                        .then(setClipboard)
                        .catch(() => {});
                    }}
                    onTogglePinClip={(id) => {
                      void invoke<ClipboardEntryDto[]>("clipboard_toggle_pin", { id })
                        .then(setClipboard)
                        .catch(() => {});
                    }}
                    onRemoveClip={(id) => {
                      void invoke<ClipboardEntryDto[]>("clipboard_remove", { id })
                        .then(setClipboard)
                        .catch(() => {});
                    }}
                    onClearClips={() => {
                      void invoke<ClipboardEntryDto[]>("clipboard_clear")
                        .then(setClipboard)
                        .catch(() => {});
                    }}
                  />
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Transient Liquid Glass Notification Toast below compact Notch */}
      {!expanded && renderedToast && !isFullscreen && (
        <div
          ref={toastCardRef}
          role="button"
          tabIndex={0}
          onClick={() => {
            setNotifToast(null);
            if (notifToastTimerRef.current !== null) {
              window.clearTimeout(notifToastTimerRef.current);
              notifToastTimerRef.current = null;
            }
            openExpanded({ notifications: true });
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setNotifToast(null);
              if (notifToastTimerRef.current !== null) {
                window.clearTimeout(notifToastTimerRef.current);
                notifToastTimerRef.current = null;
              }
              openExpanded({ notifications: true });
            }
          }}
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            width: 336,
            padding: "8px 10px",
            borderRadius: 16,
            background: "transparent",
            border: "none",
            boxShadow: "none",
            display: "flex",
            alignItems: "center",
            gap: 9,
            zIndex: 5,
            cursor: "pointer",
            transformOrigin: "top left",
            opacity: 0,
          }}
        >
          <div
            style={{
              width: 28,
              height: 28,
              padding: 2,
              boxSizing: "border-box",
              borderRadius: 8,
              overflow: "hidden",
              background: "rgba(255,255,255,0.12)",
              border: "1px solid rgba(255,255,255,0.18)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            {renderedToast.iconDataUrl && !toastIconBroken ? (
              <img
                src={renderedToast.iconDataUrl}
                alt=""
                draggable={false}
                onError={() => setToastIconBroken(true)}
                style={{ width: "100%", height: "100%", objectFit: "contain" }}
              />
            ) : (
              <Bell size={13} color="var(--accent)" />
            )}
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div
              style={{
                fontSize: 9.5,
                fontWeight: 700,
                color: "var(--accent)",
                textTransform: "uppercase",
                letterSpacing: "0.04em",
              }}
            >
              {renderedToast.appName || "Notificación"}
            </div>
            <div
              style={{
                fontSize: 11.5,
                fontWeight: 650,
                color: "#ffffff",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                textShadow: "0 1px 3px rgba(0,0,0,0.35)",
              }}
            >
              {renderedToast.title || renderedToast.body}
            </div>
            {renderedToast.title && renderedToast.body && (
              <div
                style={{
                  fontSize: 10,
                  color: "rgba(255,255,255,0.82)",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  textShadow: "0 1px 2px rgba(0,0,0,0.3)",
                }}
              >
                {renderedToast.body}
              </div>
            )}
          </div>
          <button
            type="button"
            className="shelf-icon-btn"
            aria-label="Descartar notificación"
            onClick={(e) => {
              e.stopPropagation();
              dismissNotification(renderedToast.id);
            }}
            style={{ width: 20, height: 20, flexShrink: 0 }}
          >
            <X size={12} />
          </button>
        </div>
      )}
    </div>
  );
}
