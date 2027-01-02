import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { type BluetoothMenuStateDto } from "../../components/ConnectivitySubmenu";
import { BackdropSurface } from "../../engine/BackdropSurface";
import {
  applyOpticsFromSettings,
  extractDominantColor,
  loadSavedOptics,
  type FrameTelemetry,
  type GlassCapsule,
  type GlassOptics,
} from "../../engine/LiquidGlassCanvas";
import { Bell } from "lucide-react";
import { createTranslator, useResolvedLanguage } from "../../shared/i18n";
import { NOTCH_I18N } from "../../shared/i18n/notch";
import {
  DEFAULT_APP_SETTINGS,
  applyAccentColor,
  resolveLiquidUiIntensity,
  resolvePerformanceMode,
  type AppSettings,
} from "../../shared/settings";
import "./notch-liquid-ui.css";
import {
  playLiveActivitySound,
  playNotifSound,
  type LiveActivitySoundKind,
} from "../../shared/soundEngine";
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
import { MusicTab } from "./MusicTab";
import {
  SETTINGS_HANDOFF_TIMEOUT_MS,
  requestSettingsWindowWithMorph,
  stepOutgoingMorphFade,
  type SettingsMorphHandoffEvent,
} from "../settings/settingsMorphClient";
import { NotchCompactView, useNotchCompactHeader } from "./NotchCompactView";
import { NotchControlTab, type SystemStatusDto } from "./NotchControlTab";
import { NotchExpandedHeader } from "./NotchExpandedHeader";
import { NotchNotificationsTab } from "./NotchNotificationsTab";
import { NotchToastBanner } from "./NotchToastBanner";
import { NotchLiveActivityBanner } from "./NotchLiveActivityBanner";
import { computeInlineLiveCapsule } from "./btVisuals";
import {
  INLINE_DROPLET_EXPAND_DELAY_MS,
  INLINE_DROPLET_MERGE_MS,
  NOTIF_PULSE_DURATION_MS,
  TEST_NOTIF_SAMPLE_ICON_DATA_URL,
  computeInlineDropletMergeFrame,
  computeNotifPulseFrame,
  resolveNotificationColorRgb01,
  computeToastDropletFrame,
} from "./notifDroplet";
import {
  useNotchLiveActivities,
  type LiveActivityItem,
} from "./useNotchLiveActivities";
import { useNotchMedia } from "./useNotchMedia";
import { useNotchNotifications } from "./useNotchNotifications";
import {
  EMPTY_WEATHER,
  NotchWeatherTab,
  type WeatherStateDto,
} from "./NotchWeatherTab";
import {
  ShelfTab,
  type ClipboardEntryDto,
  type ShelfFileInfo,
} from "./ShelfTab";
import {
  COMPACT_H,
  COMPACT_Y,
  DEFAULT_DOWNLOADS_STATE,
  DEFAULT_PRIVACY_STATE,
  DEFAULT_SYS_STATUS,
  ISLAND_EXPANDED,
  ISLAND_SMART_PEEK,
  MAC_EXPANDED,
  MAC_SMART_PEEK,
  NOTCH_TAB_ORDER,
  WIN_H,
  WIN_W,
  ZERO_BANDS_8,
  invokeWithRetry,
  isNotchTab,
  loadSavedShelfPaths,
  playChime,
  saveShelfPaths,
  type AudioReactivePayload,
  type DownloadsStateDto,
  type NotchTab,
  type PrivacyStateDto,
} from "./types";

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
  const activeTabRef = useRef<NotchTab>(activeTab);
  activeTabRef.current = activeTab;
  const showNotificationsRef = useRef(false);
  showNotificationsRef.current = showNotifications;
  const expandedRef = useRef(false);
  expandedRef.current = expanded;
  const smartHiddenRef = useRef(false);
  smartHiddenRef.current = smartHidden;
  const wakeSpringRef = useRef<(() => void) | null>(null);
  const openExpandedRef = useRef<(options?: { notifications?: boolean }) => void>(() => {});
  const wakeSmartNow = useCallback(() => {
    smartHiddenRef.current = false;
    setSmartHidden(false);
  }, []);
  const triggerWakeSpring = useCallback(() => {
    wakeSpringRef.current?.();
  }, []);
  const openNotificationsPanel = useCallback(() => {
    openExpandedRef.current({ notifications: true });
  }, []);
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

  // Settings & i18n language state
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const settingsRef = useRef<AppSettings>(settings);
  settingsRef.current = settings;
  const lang = useResolvedLanguage(settings.language);
  const langRef = useRef(lang);
  langRef.current = lang;
  const [reducedMotion, setReducedMotion] = useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return undefined;
    }
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReducedMotion(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setReducedMotion(e.matches);
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    return undefined;
  }, []);
  const liquidUi = resolveLiquidUiIntensity(settings.notchLiquidUiStyle, reducedMotion);

  const [notifAccentHex, setNotifAccentHex] = useState<string>(DEFAULT_APP_SETTINGS.accentColor);
  const [inlineBeadMeta, setInlineBeadMeta] = useState<{
    iconDataUrl: string | null;
    colorHex: string;
  } | null>(null);
  const notifPulseRef = useRef<[number, number, number, number, number]>([0, 0, 0, 0, 0]);
  const notifPulseStateRef = useRef<{
    active: boolean;
    startedAt: number;
    r: number;
    g: number;
    b: number;
  }>({ active: false, startedAt: 0, r: 0.22, g: 0.74, b: 0.97 });
  const inlineBeadStateRef = useRef<{
    active: boolean;
    startedAt: number;
  }>({ active: false, startedAt: 0 });
  const inlineBeadElRef = useRef<HTMLDivElement | null>(null);
  const notifPreviewOverrideRef = useRef<{
    notificationStyle?: "inline" | "toast";
    animationStyle?: "droplet" | "classic";
    soundPreset?: AppSettings["notifSoundPreset"];
    soundVolume?: number;
    screenEffect?: AppSettings["notifScreenEffect"];
    screenEffectIntensity?: AppSettings["notifScreenEffectIntensity"];
    screenEffectColor?: AppSettings["notifScreenEffectColor"];
    accentColor?: string;
  } | null>(null);

  const handleLiveSound = useCallback((kind: LiveActivitySoundKind) => {
    const s = settingsRef.current;
    playLiveActivitySound(kind, {
      enabled: s.notifSoundLiveActivities !== false,
      volume: s.notifSoundVolume ?? 0.65,
      dndEnabled: s.dndEnabled,
    });
  }, []);

  const handleNewNotificationFx = useCallback(
    (item: { iconDataUrl?: string | null }, meta: { forcePreview: boolean }) => {
      const s = settingsRef.current;
      const forcePreview = meta.forcePreview;
      const ov = forcePreview ? notifPreviewOverrideRef.current : null;
      const soundPreset = ov?.soundPreset ?? s.notifSoundPreset ?? "liquid-drop";
      const soundVolume = ov?.soundVolume ?? s.notifSoundVolume ?? 0.65;
      const screenEffect = ov?.screenEffect ?? s.notifScreenEffect;
      const screenIntensity = ov?.screenEffectIntensity ?? s.notifScreenEffectIntensity ?? "medium";
      const screenColor = ov?.screenEffectColor ?? s.notifScreenEffectColor ?? "app";
      const accentHex = ov?.accentColor ?? s.accentColor;
      const style = ov?.notificationStyle ?? s.notchNotificationStyle ?? "inline";
      const anim = ov?.animationStyle ?? s.notifAnimationStyle ?? "droplet";

      // 1. Glass Foley Web Audio
      playNotifSound(soundPreset, {
        volume: soundVolume,
        dndEnabled: s.dndEnabled,
        forcePreview,
      });

      const triggerVisuals = (hex: string, rgb01: [number, number, number]) => {
        setNotifAccentHex(hex);
        notifPulseStateRef.current = {
          active: true,
          startedAt: performance.now(),
          r: rgb01[0],
          g: rgb01[1],
          b: rgb01[2],
        };
        if (style === "inline" && anim === "droplet" && !expandedRef.current) {
          inlineBeadStateRef.current = {
            active: true,
            startedAt: performance.now(),
          };
          setInlineBeadMeta({
            iconDataUrl: item.iconDataUrl ?? null,
            colorHex: hex,
          });
        } else {
          inlineBeadStateRef.current = { active: false, startedAt: 0 };
        }
        wakeSpringRef.current?.();

        if (screenEffect && screenEffect !== "off") {
          void invoke("trigger_notif_screen_fx", {
            effect: screenEffect,
            colorHex: hex,
            intensity: screenIntensity,
            forcePreview,
          }).catch(() => {});
        }
      };

      const initial = resolveNotificationColorRgb01({
        mode: screenColor,
        accentHex,
        extractedRgb: null,
      });
      if (screenColor === "app" && item.iconDataUrl) {
        void extractDominantColor(item.iconDataUrl).then((rgb) => {
          const resolved = resolveNotificationColorRgb01({
            mode: screenColor,
            accentHex,
            extractedRgb: rgb,
          });
          triggerVisuals(resolved.hex, resolved.rgb01);
        });
      } else {
        triggerVisuals(initial.hex, initial.rgb01);
      }
    },
    []
  );

  // Ephemeral Live Activities (Bluetooth, USB removable drives, AI agents, Virtual Desktops)
  const {
    activeActivity: activeLiveActivity,
    activeAgent,
    dismissActivity: dismissLiveActivity,
    pushNotification: pushInlineNotification,
    dismissNotificationById: dismissInlineNotificationById,
    clearInlineNotifications,
    updateVirtualDesktop: updateLiveVirtualDesktop,
    bannerHovered: liveBannerHovered,
    setBannerHovered: setLiveBannerHovered,
  } = useNotchLiveActivities({
    enabled: settings.notchLiveActivitiesEnabled !== false,
    expanded,
    dndEnabled: settings.dndEnabled,
    agentActivityEnabled: settings.notchShowAgentActivity !== false,
    onLiveSound: handleLiveSound,
  });
  const handleFocusAgent = useCallback((hwnd: number) => {
    if (!hwnd) return;
    void invoke("focus_ai_agent_window", { hwnd }).catch(() => {});
  }, []);
  const prevAgentStatusRef = useRef<string>("idle");
  useEffect(() => {
    const curStatus = activeAgent && activeAgent.active ? activeAgent.status : "idle";
    const prevStatus = prevAgentStatusRef.current;
    prevAgentStatusRef.current = curStatus;
    if (
      settingsRef.current.notchDisplayMode === "smart" &&
      smartHiddenRef.current &&
      curStatus !== prevStatus &&
      (curStatus === "thinking" || curStatus === "working" || curStatus === "done")
    ) {
      setSmartHidden(false);
    }
  }, [activeAgent]);
  const [renderedLive, setRenderedLive] = useState<LiveActivityItem | null>(null);
  const activeLiveRef = useRef<LiveActivityItem | null>(null);
  activeLiveRef.current = activeLiveActivity;
  const renderedLiveRef = useRef<LiveActivityItem | null>(null);
  renderedLiveRef.current = renderedLive;
  const compactHeaderInnerRef = useRef<HTMLDivElement | null>(null);
  const liveInlineRef = useRef<HTMLDivElement | null>(null);
  const liveMorphRef = useRef({ p: 0, v: 0 });

  // Notification list + transient toast banner hook
  const {
    notifications,
    notifToast,
    renderedToast,
    setRenderedToast,
    toastIconBroken,
    setToastIconBroken,
    toastDurationMs,
    toastSeq,
    toastHovered,
    setToastHovered,
    notifPulseSeq,
    notifRinging,
    notifToastRef,
    renderedToastRef,
    toastCardRef,
    toastHeightRef,
    toastMorphRef,
    dismissNotification,
    clearAllNotifications,
    handleOpenToast,
    clearToastBanner,
    triggerSimulatedNotification,
  } = useNotchNotifications({
    settingsRef,
    notchNotificationStyle: settings.notchNotificationStyle,
    expandedRef,
    showNotificationsRef,
    onWakeSmart: wakeSmartNow,
    onWakeSpring: triggerWakeSpring,
    onOpenNotifications: openNotificationsPanel,
    onNewNotification: handleNewNotificationFx,
    pushInlineNotification,
    dismissInlineNotificationById,
    clearInlineNotifications,
  });
  const triggerSimulatedNotifRef = useRef(triggerSimulatedNotification);
  triggerSimulatedNotifRef.current = triggerSimulatedNotification;

  // Media SMTC hook (playback state, multi-session selector, timeline extrapolation, crossfade)
  const {
    media,
    mediaSessions,
    showMusicLive,
    compactMedia,
    validThumb,
    prevThumb,
    setBrokenThumbUrl,
    livePosition,
    seekHint,
    trackSwapSeq,
    trackSwapDir,
    sourceSwapSeq,
    isMediaPulsing,
    eqBurst,
    mediaScrubbingRef,
    unsupportedSeekHint,
    showTemporarySeekHint,
    handleMediaAction,
    handleSeekMedia,
    handleSelectSession,
  } = useNotchMedia({
    lang,
    notchShowMedia: settings.notchShowMedia,
    settingsRef,
    smartHiddenRef,
    onWakeSmart: wakeSmartNow,
  });
  const scrubbingRef = useRef(false);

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
  const hasActiveAgentPill = Boolean(
    activeAgent && activeAgent.active && activeAgent.status !== "idle"
  );
  const extraIndicatorW =
    (hasActiveAgentPill ? (showMusicLive ? 28 : 92) : 0) +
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
  const compactMaxW =
    (showMusicLive ? 484 : 456) + (hasActiveAgentPill ? (showMusicLive ? 24 : 76) : 0);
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

  const renderedExpandedRef = useRef(false);
  renderedExpandedRef.current = renderedExpanded;
  const isHoveredRef = useRef(false);
  isHoveredRef.current = isHovered;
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
  const baseOpticsRef = useRef<GlassOptics>(optics);
  baseOpticsRef.current = optics;
  const opticsRef = useRef<GlassOptics>(optics);
  const musicReactiveRef = useRef<[number, number, number, number]>([0, 0, 0, 0]);
  const musicBandsRef = useRef<[number, number, number, number]>([0, 0, 0, 0]);
  const musicBandsTargetRef = useRef<[number, number, number, number]>([0, 0, 0, 0]);
  const adaptiveTintRef = useRef<[number, number, number, number]>([0, 0, 0, 0]);
  const adaptiveTintTargetRef = useRef<[number, number, number, number]>([0, 0, 0, 0]);
  const editingInputRef = useRef(false);
  const notchKeyboardFocusedRef = useRef(false);
  const suppressWindowBlurUntilRef = useRef(0);
  const pushNotchHitRectRef = useRef<(() => void) | null>(null);
  const setNotchKeyboardFocus = useCallback((active: boolean): Promise<void> => {
    suppressWindowBlurUntilRef.current = performance.now() + 450;
    if (!active && !notchKeyboardFocusedRef.current) {
      return Promise.resolve();
    }
    notchKeyboardFocusedRef.current = active;
    return invoke("set_notch_keyboard_focus", { active })
      .then(() => {})
      .catch(() => {});
  }, []);
  const audioBandsRef = useRef<number[]>(ZERO_BANDS_8);
  const lastBandsUiUpdateRef = useRef<number>(0);
  const musicTargetRef = useRef({ level: 0, beat: 0 });
  const musicPhaseRef = useRef(0);
  const animatingRef = useRef(true);
  const requestRenderRef = useRef<(() => void) | null>(null);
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
  const settingsHandoffRef = useRef<{
    phase: "waiting" | "exiting";
    exitAlpha: number;
    deltaCenterX: number;
    deltaCenterY: number;
    animSpeed: number;
    timerId: number | null;
  } | null>(null);

  const clearSettingsHandoff = useCallback(() => {
    const cur = settingsHandoffRef.current;
    if (!cur) return;
    if (cur.timerId !== null) {
      window.clearTimeout(cur.timerId);
    }
    settingsHandoffRef.current = null;
  }, []);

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
      editingInputRef.current ||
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
        !editingInputRef.current &&
        !isDragHoveringRef.current &&
        !oleDragActiveRef.current
      ) {
        expandedRef.current = false;
        setExpanded(false);
      }
    }, delay);
  }, [clearCollapseTimer]);

  const collapseImmediately = useCallback(() => {
    clearSettingsHandoff();
    clearCollapseTimer();
    editingInputRef.current = false;
    void setNotchKeyboardFocus(false);
    isHoveredRef.current = false;
    setIsHovered(false);
    expandedRef.current = false;
    setExpanded(false);
    setShowNotifications(false);
  }, [clearCollapseTimer, clearSettingsHandoff, setNotchKeyboardFocus]);

  const completeInstantSettingsHandoff = useCallback(() => {
    clearSettingsHandoff();
    clearCollapseTimer();
    editingInputRef.current = false;
    void setNotchKeyboardFocus(false);
    isHoveredRef.current = false;
    setIsHovered(false);
    expandedRef.current = false;
    renderedExpandedRef.current = false;
    setExpanded(false);
    setRenderedExpanded(false);
    setShowNotifications(false);
    const em = expandMorphRef.current;
    em.pW = 0;
    em.pY = 0;
    em.vW = 0;
    em.vY = 0;
    em.contentAlpha = 0;
    em.phase = "closed";
    if (expandedShellRef.current) {
      expandedShellRef.current.style.visibility = "hidden";
      expandedShellRef.current.style.opacity = "0";
      expandedShellRef.current.style.pointerEvents = "none";
      expandedShellRef.current.style.willChange = "auto";
    }
    const cur = morphRef.current;
    cur.op = 0;
    cur.y = -Math.max(36, cur.h) * 0.85;
    velRef.current.y = 0;
    velRef.current.op = 0;
    wakeSpringRef.current?.();
  }, [clearCollapseTimer, clearSettingsHandoff, setNotchKeyboardFocus]);

  const handleOpenSettingsFromNotch = useCallback(() => {
    clearSettingsHandoff();
    clearCollapseTimer();
    editingInputRef.current = false;
    void setNotchKeyboardFocus(false);
    const fallback = isMacNotchRef.current ? MAC_EXPANDED : ISLAND_EXPANDED;
    const liveCap = capsulesRef.current[0];
    const hasLive = Boolean(liveCap && liveCap.w > 120 && liveCap.h > 80);
    const sourceRect = {
      sourceWindow: "notch",
      x: hasLive && liveCap ? liveCap.x : (WIN_W - fallback.w) / 2,
      y: hasLive && liveCap ? liveCap.y : fallback.y,
      w: hasLive && liveCap ? liveCap.w : fallback.w,
      h: hasLive && liveCap ? liveCap.h : fallback.h,
      radius: hasLive && liveCap ? liveCap.radius : fallback.r,
      topFillet: hasLive && liveCap ? liveCap.topFillet ?? 0 : fallback.f,
    };
    const timerId = window.setTimeout(() => {
      if (settingsHandoffRef.current?.timerId === timerId) {
        collapseImmediately();
      }
    }, SETTINGS_HANDOFF_TIMEOUT_MS);
    settingsHandoffRef.current = {
      phase: "waiting",
      exitAlpha: 1,
      deltaCenterX: 0,
      deltaCenterY: 0,
      animSpeed: settingsRef.current.animationSpeed || 1,
      timerId,
    };
    wakeSpringRef.current?.();
    void requestSettingsWindowWithMorph({
      section: "notch",
      origin: "notch",
      sourceRect,
    }).catch(() => {
      collapseImmediately();
    });
  }, [clearCollapseTimer, clearSettingsHandoff, collapseImmediately, setNotchKeyboardFocus]);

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
  openExpandedRef.current = openExpanded;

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
      musicBandsTargetRef.current = [0, 0, 0, 0];
      musicBandsRef.current = [0, 0, 0, 0];
      audioBandsRef.current = ZERO_BANDS_8;
      setAudioBands(ZERO_BANDS_8);
      wakeSpringRef.current?.();
    }
  }, [settings.musicReactiveGlass]);

  // Adaptive Glass Color tint derived from media artwork or wallpaper (lerped smoothly inside spring loop)
  useEffect(() => {
    let cancelled = false;
    const mode = settings.adaptiveGlassColor;
    if (mode === "media") {
      if (validThumb) {
        void extractDominantColor(validThumb).then((rgb) => {
          if (cancelled) return;
          if (rgb) {
            adaptiveTintTargetRef.current = [rgb[0], rgb[1], rgb[2], 0.36];
          } else {
            adaptiveTintTargetRef.current = [0, 0, 0, 0];
          }
          wakeSpringRef.current?.();
        });
      } else {
        adaptiveTintTargetRef.current = [0, 0, 0, 0];
        wakeSpringRef.current?.();
      }
    } else if (mode === "wallpaper") {
      adaptiveTintTargetRef.current = [0, 0, 0, -0.32];
      wakeSpringRef.current?.();
    } else {
      adaptiveTintTargetRef.current = [0, 0, 0, 0];
      wakeSpringRef.current?.();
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

  useEffect(() => {
    if (activeLiveActivity) {
      renderedLiveRef.current = activeLiveActivity;
      setRenderedLive(activeLiveActivity);
      smartHiddenRef.current = false;
      setSmartHidden(false);
      wakeSpringRef.current?.();
    }
  }, [activeLiveActivity]);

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

  const refreshSystemStatus = useCallback(() => {
    invoke<SystemStatusDto>("get_system_status")
      .then((st) => {
        if (st) setSysStatus(st);
      })
      .catch(() => {});
  }, []);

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
      settingsRef.current = ev.payload;
      notifPreviewOverrideRef.current = null;
      setSettings(ev.payload);
      applyAccentColor(ev.payload.accentColor);
      if (ev.payload.glassOptics) {
        const resolvedOptics = applyOpticsFromSettings(ev.payload.glassOptics);
        baseOpticsRef.current = resolvedOptics;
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
    const unlistenMetrics = listen<SystemMetrics>("metrics:changed", (ev) => pushMetrics(ev.payload));
    const unlistenClip = listen<ClipboardEntryDto[]>("clipboard:changed", (ev) =>
      setClipboard(ev.payload)
    );
    const unlistenOptics = listen<GlassOptics>("glass:optics", (ev) => {
      baseOpticsRef.current = ev.payload;
      opticsRef.current = ev.payload;
      setOptics(ev.payload);
      requestRenderRef.current?.();
    });
    const unlistenTestNotif = listen<{
      forcePreview?: boolean;
      overrideConfig?: {
        notificationStyle?: "inline" | "toast";
        animationStyle?: "droplet" | "classic";
        soundPreset?: AppSettings["notifSoundPreset"];
        soundVolume?: number;
        screenEffect?: AppSettings["notifScreenEffect"];
        screenEffectIntensity?: AppSettings["notifScreenEffectIntensity"];
        screenEffectColor?: AppSettings["notifScreenEffectColor"];
        accentColor?: string;
      } | null;
    } | null>("notch:test-notification", (ev) => {
      if (cancelled) return;
      if (expandedRef.current) {
        collapseImmediately();
      }
      const ov = ev.payload?.overrideConfig ?? null;
      notifPreviewOverrideRef.current = ov;
      const targetStyle =
        ov?.notificationStyle ?? settingsRef.current.notchNotificationStyle ?? "inline";
      if (targetStyle === "toast") {
        clearInlineNotifications();
        renderedLiveRef.current = null;
        setRenderedLive(null);
        liveMorphRef.current = { p: 0, v: 0 };
        inlineBeadStateRef.current = { active: false, startedAt: 0 };
        toastMorphRef.current = { p: 0, v: 0 };
      } else {
        clearToastBanner();
        renderedToastRef.current = null;
        setRenderedToast(null);
        toastMorphRef.current = { p: 0, v: 0 };
        liveMorphRef.current = { p: 0, v: 0 };
      }
      const tr = createTranslator(NOTCH_I18N, langRef.current);
      const id = `test-${Date.now()}`;
      triggerSimulatedNotifRef.current(
        {
          id,
          appName: "Lumina Glass",
          title: tr("notifTest.title"),
          body: tr("notifTest.body"),
          timestampMs: Date.now(),
          aumid: "",
          iconDataUrl: TEST_NOTIF_SAMPLE_ICON_DATA_URL,
        },
        { forcePreview: true, styleOverride: targetStyle }
      );
      wakeSpringRef.current?.();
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
      musicBandsTargetRef.current = [bass, mid, treble, beat];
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
    const unlistenEdgeWake = listen("notch:edge-wake", () => {
      if (cancelled) return;
      if (smartHideTimerRef.current !== null) {
        window.clearTimeout(smartHideTimerRef.current);
        smartHideTimerRef.current = null;
      }
      clearCollapseTimer();
      smartHiddenRef.current = false;
      setSmartHidden(false);
      isHoveredRef.current = true;
      setIsHovered(true);
    });
    const unlistenNotchReposition = listen("notch:reposition", () => {
      if (!cancelled) {
        pushNotchHitRectRef.current?.();
      }
    });
    const unlistenSettingsMorphHandoff = listen<SettingsMorphHandoffEvent>(
      "settings:morph-handoff",
      (ev) => {
        if (cancelled) return;
        const target = ev.payload?.sourceWindow;
        if (target && target !== "notch") return;
        const cur = settingsHandoffRef.current;
        if (!cur) return;
        if (ev.payload?.instant) {
          if (cur.timerId !== null) {
            window.clearTimeout(cur.timerId);
            cur.timerId = null;
          }
          cur.phase = "exiting";
          cur.exitAlpha = 1;
          cur.deltaCenterX = ev.payload.deltaCenterX ?? 0;
          cur.deltaCenterY = ev.payload.deltaCenterY ?? 0;
          cur.animSpeed = ev.payload.animSpeed ?? settingsRef.current.animationSpeed ?? 1;
          wakeSpringRef.current?.();
        } else {
          collapseImmediately();
        }
      }
    );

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
          baseOpticsRef.current = resolvedOptics;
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
        if (e.defaultPrevented || editingInputRef.current) return;
        collapseImmediately();
      }
    };
    const onWindowBlur = () => {
      if (performance.now() < suppressWindowBlurUntilRef.current) return;
      if (
        expandedRef.current &&
        !isHoveredRef.current &&
        !scrubbingRef.current &&
        !editingInputRef.current &&
        !oleDragActiveRef.current
      ) {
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
      unlistenMetrics,
      unlistenClip,
      unlistenOptics,
      unlistenTestNotif,
      unlistenAudioReactive,
      unlistenPrivacy,
      unlistenDownloads,
      unlistenFullscreen,
      unlistenWeather,
      unlistenSysStatus,
      unlistenBt,
      unlistenTimer,
      unlistenEdgeWake,
      unlistenNotchReposition,
      unlistenSettingsMorphHandoff,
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
      clearSettingsHandoff();
      if (smartHideTimerRef.current !== null) {
        window.clearTimeout(smartHideTimerRef.current);
        smartHideTimerRef.current = null;
      }
    };
  }, [
    addPathsToShelf,
    applyTimerState,
    clearCollapseTimer,
    clearSettingsHandoff,
    collapseImmediately,
    completeInstantSettingsHandoff,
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

  // Smart mode auto-hide timer (only hides when top edge is occupied)
  useEffect(() => {
    if (smartHideTimerRef.current !== null) {
      window.clearTimeout(smartHideTimerRef.current);
      smartHideTimerRef.current = null;
    }
    if (settings.notchDisplayMode !== "smart" || !topOccupied) {
      setSmartHidden(false);
      return;
    }
    if (expanded || isHovered || isDragHovering || oleDragActiveRef.current || pomoFinished || Boolean(notifToast) || Boolean(activeLiveActivity)) {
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
    activeLiveActivity,
  ]);

  // Inform Rust dynamic click-through hit rect whenever expanded, smart peek, banner, or compact pill changes
  const pushNotchHitRect = useCallback(() => {
    if (!expanded && smartHidden && !notifToast && !renderedToast && !activeLiveActivity && !renderedLive) {
      const peekW = isMacNotch ? 132 : 120;
      void invoke("set_notch_hit_rect", {
        x: (WIN_W - peekW) / 2,
        y: 0,
        w: peekW,
        h: 4,
        smartHidden: true,
      }).catch(() => {});
      return;
    }
    const target = expanded ? expandedTarget : compactDimsRef.current;
    const hasLive = !expanded && Boolean(activeLiveActivity || renderedLive);
    const hasToast = !expanded && !hasLive && Boolean(notifToast || renderedToast);
    const liveCap = hasLive
      ? computeInlineLiveCapsule((activeLiveActivity || renderedLive)!, isMacNotch, COMPACT_Y)
      : null;
    const baseW = liveCap
      ? liveCap.w
      : hasToast
      ? Math.max(target.w, 344)
      : target.w;
    const baseH = liveCap
      ? liveCap.h
      : hasToast
      ? target.h + 8 + Math.ceil(toastHeightRef.current) + 12
      : target.h;
    const filletPadLive = isMacNotch ? (liveCap ? liveCap.f : target.f) : 0;
    const x = Math.max(0, (WIN_W - baseW) / 2 - filletPadLive);
    const w = Math.min(WIN_W, baseW + filletPadLive * 2);
    const anchorTopEdge = settings.notchDisplayMode === "smart" && !isMacNotch;
    void invoke("set_notch_hit_rect", {
      x,
      y: isMacNotch || anchorTopEdge ? 0 : COMPACT_Y,
      w,
      h: anchorTopEdge ? baseH + COMPACT_Y : baseH,
      smartHidden: false,
    }).catch(() => {});
  }, [
    expanded,
    smartHidden,
    isMacNotch,
    settings.notchDisplayMode,
    expandedTarget,
    notifToast,
    renderedToast,
    activeLiveActivity,
    renderedLive,
  ]);
  pushNotchHitRectRef.current = pushNotchHitRect;

  useEffect(() => {
    pushNotchHitRect();
  }, [pushNotchHitRect, compactDims.w, compactDims.h, compactDims.f, expandedTarget.w, expandedTarget.h, expandedTarget.f]);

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
        if (target?.closest('[data-vertical-scroll-lock="true"]')) {
          return;
        }
        const scroller = target?.closest(".glass-scroll, .glass-scroll-hidden") as HTMLElement | null;
        if (scroller && scroller.scrollHeight > scroller.clientHeight + 1) {
          return;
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
      const em = expandMorphRef.current;
      const activeLive = activeLiveRef.current;
      const showInlineLiveTarget =
        !isExpandedTarget && em.phase === "closed" && activeLive !== null && !fsHidden;
      const compactTarget = showInlineLiveTarget
        ? computeInlineLiveCapsule(activeLive, macMode, COMPACT_Y)
        : smartHiddenRef.current
        ? macMode
          ? MAC_SMART_PEEK
          : ISLAND_SMART_PEEK
        : compactDimsRef.current;
      const expBase = macMode ? MAC_EXPANDED : ISLAND_EXPANDED;
      const cur = morphRef.current;
      const vel = velRef.current;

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

      const animStyle =
        notifPreviewOverrideRef.current?.animationStyle ??
        settingsRef.current.notifAnimationStyle ??
        "droplet";
      const beadWaitActive =
        showInlineLiveTarget &&
        animStyle === "droplet" &&
        inlineBeadStateRef.current.active &&
        nowMs - inlineBeadStateRef.current.startedAt < INLINE_DROPLET_EXPAND_DELAY_MS;
      const liveTarget = showInlineLiveTarget && !beadWaitActive ? 1 : 0;
      const lm = liveMorphRef.current;
      const lStiff = (animStyle === "droplet" ? 390 : 340) * speed;
      const lDamp = (animStyle === "droplet" ? 19.5 : 34) * dampScale;
      const lFade = Math.exp(-lDamp * hStep);
      for (let s = 0; s < subSteps; s++) {
        lm.v = (lm.v + (liveTarget - lm.p) * lStiff * hStep) * lFade;
        lm.p = Math.max(0, Math.min(1.08, lm.p + lm.v * hStep));
      }
      const liveSettled =
        !beadWaitActive &&
        Math.abs(liveTarget - lm.p) < 0.008 &&
        Math.abs(lm.v) < 0.04;
      if (liveSettled) {
        lm.p = liveTarget;
        lm.v = 0;
      }
      if (
        !showInlineLiveTarget &&
        liveTarget === 0 &&
        lm.p <= 0.015 &&
        liveSettled &&
        renderedLiveRef.current !== null
      ) {
        lm.p = 0;
        lm.v = 0;
        renderedLiveRef.current = null;
        setRenderedLive(null);
        notifPreviewOverrideRef.current = null;
      }

      const toastTarget =
        !isExpandedTarget &&
        em.phase === "closed" &&
        !showInlineLiveTarget &&
        renderedLiveRef.current === null &&
        notifToastRef.current !== null &&
        !fsHidden
          ? 1
          : 0;
      const tm = toastMorphRef.current;
      const tStiff = (animStyle === "droplet" ? 300 : 360) * speed;
      const tDamp = (animStyle === "droplet" ? 18.5 : 36) * dampScale;
      const tFade = Math.exp(-tDamp * hStep);
      for (let s = 0; s < subSteps; s++) {
        tm.v = (tm.v + (toastTarget - tm.p) * tStiff * hStep) * tFade;
        tm.p = Math.max(0, tm.p + tm.v * hStep);
      }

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
        notifPreviewOverrideRef.current = null;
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
      const mBands = musicBandsRef.current;
      const bt = musicBandsTargetRef.current;
      let bandsSettled = true;
      for (let i = 0; i < 4; i++) {
        const tgt = musicActive ? bt[i] : 0;
        const rate = tgt > mBands[i] ? 22 : 8;
        mBands[i] += (tgt - mBands[i]) * Math.min(1, dt * rate);
        if (Math.abs(tgt - mBands[i]) <= 0.003) {
          mBands[i] = tgt;
        } else {
          bandsSettled = false;
        }
      }
      const musicSettled =
        Math.abs(targetMusicStrength - m[3]) <= 0.002 &&
        (m[3] <= 0.002 || (m[0] <= 0.003 && m[1] <= 0.003)) &&
        bandsSettled;

      const atCur = adaptiveTintRef.current;
      const atTgt = adaptiveTintTargetRef.current;
      const atLerp = 1 - Math.exp(-3.8 * dt);
      let tintSettled = true;
      for (let i = 0; i < 4; i++) {
        const diff = atTgt[i] - atCur[i];
        if (Math.abs(diff) > 0.002) {
          atCur[i] += diff * atLerp;
          tintSettled = false;
        } else {
          atCur[i] = atTgt[i];
        }
      }

      const ps = notifPulseStateRef.current;
      let pulseSettled = true;
      if (ps.active) {
        const pf = computeNotifPulseFrame(nowMs - ps.startedAt, NOTIF_PULSE_DURATION_MS);
        if (pf.active) {
          notifPulseRef.current = [ps.r, ps.g, ps.b, pf.strength, pf.phase];
          pulseSettled = false;
        } else {
          ps.active = false;
          notifPulseRef.current = [0, 0, 0, 0, 0];
        }
      } else {
        notifPulseRef.current = [0, 0, 0, 0, 0];
      }

      const settled =
        compactSettled &&
        expandSettled &&
        liveSettled &&
        toastSettled &&
        musicSettled &&
        tintSettled &&
        pulseSettled &&
        !inlineBeadStateRef.current.active;
      const tp = tm.p;
      const lp = Math.max(0, Math.min(1, lm.p));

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

      if (compactHeaderInnerRef.current) {
        const hdrOp = Math.max(0, Math.min(1, 1 - lp * 2.2));
        const finalHdrOp = smartHiddenRef.current && !isExpandedTarget ? 0 : hdrOp;
        compactHeaderInnerRef.current.style.opacity = finalHdrOp.toFixed(3);
        compactHeaderInnerRef.current.style.pointerEvents =
          em.phase === "closed" && lp < 0.22 && finalHdrOp > 0.1 ? "auto" : "none";
      }

      if (liveInlineRef.current) {
        const liveOp = Math.max(0, Math.min(1, (lp - 0.14) / 0.72));
        const liveScale = 0.95 + 0.05 * lp;
        liveInlineRef.current.style.opacity = liveOp.toFixed(3);
        liveInlineRef.current.style.transform = `scale(${liveScale.toFixed(4)})`;
        liveInlineRef.current.style.pointerEvents =
          showInlineLiveTarget && lp > 0.35 ? "auto" : "none";
      }

      // Expanded shell DOM: fixed 484×310 layout, pure GPU transform+scale+opacity during morph
      const notchHandoff = settingsHandoffRef.current;
      const notchExiting = Boolean(notchHandoff && notchHandoff.phase === "exiting");
      let handoffFading = false;
      if (expandedShellRef.current) {
        if (notchHandoff && em.phase !== "closed") {
          if (notchHandoff.phase === "waiting") {
            expandedShellRef.current.style.visibility = "visible";
            expandedShellRef.current.style.opacity = "1";
            expandedShellRef.current.style.pointerEvents = "none";
          } else {
            const fadeRes = stepOutgoingMorphFade(
              notchHandoff.exitAlpha,
              dt,
              notchHandoff.animSpeed,
              notchHandoff.deltaCenterX,
              notchHandoff.deltaCenterY
            );
            notchHandoff.exitAlpha = fadeRes.exitAlpha;
            handoffFading = !fadeRes.done;
            const drawX = capX + capW * (1 - fadeRes.scale) * 0.5 + fadeRes.dx;
            const drawY = capY + capH * (1 - fadeRes.scale) * 0.5 + fadeRes.dy;
            expandedShellRef.current.style.visibility = "visible";
            expandedShellRef.current.style.willChange = "transform, opacity";
            expandedShellRef.current.style.transform = `translate3d(${drawX.toFixed(1)}px, ${drawY.toFixed(1)}px, 0) scale(${((capW / expBase.w) * fadeRes.scale).toFixed(4)}, ${((capH / expBase.h) * fadeRes.scale).toFixed(4)})`;
            expandedShellRef.current.style.opacity = fadeRes.exitAlpha.toFixed(3);
            expandedShellRef.current.style.pointerEvents = "none";
            if (fadeRes.done) {
              completeInstantSettingsHandoff();
            }
          }
        } else if (em.phase === "closed") {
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
      const baseSmoothK = baseOpticsRef.current.smoothK;
      let dynSmoothK = baseSmoothK;

      const showingBanner =
        renderedLiveRef.current === null && renderedToastRef.current !== null;
      if (
        tp > 0.015 &&
        showingBanner &&
        !fsHidden &&
        !isExpandedTarget &&
        em.phase === "closed"
      ) {
        const frame = computeToastDropletFrame({
          p: tp,
          velocity: tm.v,
          style: animStyle,
          notchRect: { x: capX, y: capY, w: capW, h: capH, r: capR },
          toastW: 336,
          toastH,
          winW: WIN_W,
          baseSmoothK,
          toastGap: 8,
        });
        if (frame.visible) {
          dynSmoothK = Math.max(dynSmoothK, frame.smoothK);
          nextCapsules.push({
            x: frame.x,
            y: frame.y,
            w: frame.w,
            h: frame.h,
            radius: frame.radius,
          });
          if (toastCardRef.current) {
            toastCardRef.current.style.transform = `translate3d(${frame.x.toFixed(1)}px, ${frame.y.toFixed(1)}px, 0) scale(${frame.scaleX.toFixed(4)}, ${frame.scaleY.toFixed(4)})`;
            toastCardRef.current.style.transformOrigin = "top left";
            toastCardRef.current.style.opacity = frame.opacity.toFixed(3);
          }
        } else if (toastCardRef.current) {
          toastCardRef.current.style.opacity = "0";
        }
      } else if (toastCardRef.current) {
        toastCardRef.current.style.opacity = "0";
      }

      // Satellite droplet bead for inline droplet-merge notifications
      const ib = inlineBeadStateRef.current;
      if (ib.active && !fsHidden && !isExpandedTarget && em.phase === "closed") {
        const progress = (nowMs - ib.startedAt) / INLINE_DROPLET_MERGE_MS;
        const bead = computeInlineDropletMergeFrame({
          progress,
          notchRect: { x: capX, y: capY, w: capW, h: capH, r: capR },
          baseSmoothK,
          beadSize: 34,
        });
        if (bead.visible) {
          dynSmoothK = Math.max(dynSmoothK, bead.smoothK);
          if (nextCapsules.length < 4) {
            nextCapsules.push({
              x: bead.x,
              y: bead.y,
              w: bead.size,
              h: bead.size,
              radius: bead.radius,
            });
          }
          if (inlineBeadElRef.current) {
            const cx = bead.x + bead.size * 0.5 - 17;
            const cy = bead.y + bead.size * 0.5 - 17;
            inlineBeadElRef.current.style.transform = `translate3d(${cx.toFixed(1)}px, ${cy.toFixed(1)}px, 0) scale(${bead.scale.toFixed(3)})`;
            inlineBeadElRef.current.style.opacity = bead.opacity.toFixed(3);
          }
        } else {
          ib.active = false;
          if (inlineBeadElRef.current) {
            inlineBeadElRef.current.style.opacity = "0";
          }
        }
      } else {
        if (ib.active) ib.active = false;
        if (inlineBeadElRef.current) {
          inlineBeadElRef.current.style.opacity = "0";
        }
      }

      if (Math.abs(opticsRef.current.smoothK - dynSmoothK) > 0.05) {
        opticsRef.current = { ...baseOpticsRef.current, smoothK: dynSmoothK };
      }

      capsulesRef.current = notchExiting ? [] : nextCapsules;

      if (settled && !handoffFading) {
        animatingRef.current = false;
        requestRenderRef.current?.();
        if (!isExpandedTarget && em.phase === "closed") {
          const filPad = macMode ? Math.ceil(cur.f) : 0;
          const liveActive =
            activeLiveRef.current !== null ||
            liveMorphRef.current.p > 0.015 ||
            renderedLiveRef.current !== null;
          const toastActive =
            !liveActive &&
            (notifToastRef.current !== null ||
              toastMorphRef.current.p > 0.015 ||
              renderedToastRef.current !== null);
          if (smartHiddenRef.current && !toastActive && !liveActive) {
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
      const liveActive =
        !expandedRef.current &&
        expandMorphRef.current.phase === "closed" &&
        (activeLiveRef.current !== null ||
          liveMorphRef.current.p > 0.015 ||
          renderedLiveRef.current !== null);
      const toastActive =
        !expandedRef.current &&
        expandMorphRef.current.phase === "closed" &&
        !liveActive &&
        (notifToastRef.current !== null ||
          toastMorphRef.current.p > 0.015 ||
          renderedToastRef.current !== null);
      if (
        expandedRef.current ||
        expandMorphRef.current.phase !== "closed" ||
        !smartHiddenRef.current ||
        toastActive ||
        liveActive
      ) {
        const cur = morphRef.current;
        if (expandedRef.current || expandMorphRef.current.phase !== "closed") {
          sendBackdropRoi(null);
        } else {
          const tDims = liveActive && activeLiveRef.current
            ? computeInlineLiveCapsule(activeLiveRef.current, isMacNotchRef.current, COMPACT_Y)
            : compactDimsRef.current;
          const beadPad = inlineBeadStateRef.current.active ? 56 : 0;
          const maxW = Math.max(cur.w, tDims.w, toastActive ? 336 : 0);
          const filPad = isMacNotchRef.current ? Math.ceil(Math.max(cur.f, tDims.f)) : 0;
          const tx = (WIN_W - maxW) / 2;
          const bottomBase = Math.max(cur.y, tDims.y) + Math.max(cur.h, tDims.h);
          const roiBottom = toastActive
            ? bottomBase + 8 + toastHeightRef.current + 36
            : bottomBase + 36;
          sendBackdropRoi([
            Math.round(Math.max(0, tx - 28 - filPad)),
            0,
            Math.round(Math.min(WIN_W, maxW + 56 + filPad * 2 + beadPad)),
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
    activeLiveActivity,
    renderedLive,
    sendBackdropRoi,
  ]);

  const pinCurrentKind =
    activeTab === "music" ||
    activeTab === "weather" ||
    activeTab === "clock" ||
    activeTab === "metrics"
      ? activeTab
      : null;

  // Measure active tab pill for smooth sliding indicator (offsetLeft/offsetWidth are transform-invariant)
  useLayoutEffect(() => {
    if (!expanded || showNotifications) {
      setTabIndicator((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    const btn = tabBtnRefs.current[activeTab];
    if (!btn || btn.offsetWidth <= 0) return;
    setTabIndicator({ left: btn.offsetLeft, width: btn.offsetWidth, ready: true });
  }, [expanded, showNotifications, activeTab, settings.notchVisualStyle, lang, pinCurrentKind]);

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

  const compactHeaderInner = useNotchCompactHeader({
    lang,
    showMusicLive,
    compactMedia,
    validThumb,
    prevThumb,
    onThumbError: setBrokenThumbUrl,
    trackSwapSeq,
    trackSwapDir,
    eqBurst,
    audioBands,
    musicReactiveGlass: settings.musicReactiveGlass,
    showWeatherChip,
    weather,
    showClock: settings.notchShowClock,
    clock24h: settings.dockClock24h,
    now,
    privacy,
    onToggleMicMute: toggleMicMute,
    downloads,
    dndEnabled: settings.dndEnabled,
    showPomoLive,
    pomoRemainingSec,
    pomoTotalSec,
    pomoRunning,
    pomoFinished,
    onDismissTimerFinished: dismissTimerFinished,
    showBatteryChip,
    sysStatus,
  });

  return (
    <div
      ref={outerRef}
      data-liquid-ui={liquidUi.style}
      onMouseLeave={handleMouseLeave}
      onPointerDownCapture={(e) => {
        const target = e.target as HTMLElement | null;
        const inputEl = target?.closest("input, textarea") as HTMLElement | null;
        if (!inputEl) return;
        // Managed edit forms (e.g. Weather city input) handle focus via onRequestKeyboardFocus
        if (inputEl.closest('[data-notch-managed-edit="true"]')) {
          editingInputRef.current = true;
          clearCollapseTimer();
          return;
        }
        editingInputRef.current = true;
        clearCollapseTimer();
        void setNotchKeyboardFocus(true).then(() => {
          window.requestAnimationFrame(() => {
            if (editingInputRef.current) {
              inputEl.focus();
            }
          });
        });
      }}
      onBlurCapture={(e) => {
        const target = e.target as HTMLElement | null;
        if (!target?.matches("input, textarea")) return;
        // Managed edit forms release focus cleanly through onEditingChange / onRequestKeyboardFocus
        if (target.closest('[data-notch-managed-edit="true"]')) return;
        const related = e.relatedTarget as HTMLElement | null;
        if (related?.matches("input, textarea")) return;
        window.requestAnimationFrame(() => {
          if (performance.now() < suppressWindowBlurUntilRef.current) return;
          if (document.activeElement?.matches("input, textarea")) return;
          editingInputRef.current = false;
          void setNotchKeyboardFocus(false);
          if (!isHoveredRef.current) {
            scheduleCollapse();
          }
        });
      }}
      style={
        {
          position: "relative",
          width: "100vw",
          height: "100vh",
          overflow: "hidden",
          ["--liquid-ui-intensity" as string]: String(liquidUi.intensity),
        } as CSSProperties
      }
    >
      {settings.notchEnabled && (
        <BackdropSurface
          windowId="notch"
          active={fullscreenCanvasActive}
          capsulesRef={capsulesRef}
          musicReactiveRef={musicReactiveRef}
          musicBandsRef={musicBandsRef}
          adaptiveTintRef={adaptiveTintRef}
          notifPulseRef={notifPulseRef}
          opticsRef={opticsRef}
          onTelemetry={setTelemetry}
          performanceMode={settings.performanceMode}
          powerSaver={settings.powerSaverMode}
          animatingRef={animatingRef}
          requestRenderRef={requestRenderRef}
        />
      )}

      <NotchCompactView
        lang={lang}
        hasActiveDownload={hasActiveDownloads}
        compactPillRef={compactPillRef}
        headerInnerRef={compactHeaderInnerRef}
        compactDims={compactDims}
        smartPeekTarget={smartPeekTarget}
        isMacNotch={isMacNotch}
        expanded={expanded}
        smartHidden={smartHidden}
        isFullscreen={isFullscreen}
        isMediaPulsing={isMediaPulsing}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onExpand={() => openExpanded()}
        activeAgent={activeAgent}
        onFocusAgent={handleFocusAgent}
        compactAgentOrbOnly={showMusicLive}
        headerInner={compactHeaderInner}
        liveInlineContent={
          !expanded && renderedLive && !isFullscreen ? (
            <NotchLiveActivityBanner
              lang={lang}
              activity={renderedLive}
              bannerRef={liveInlineRef}
              onDismiss={dismissLiveActivity}
              onFocusAgent={handleFocusAgent}
              onMouseEnter={() => setLiveBannerHovered(true)}
              onMouseLeave={() => setLiveBannerHovered(false)}
              onVirtualDesktopChanged={updateLiveVirtualDesktop}
              onOpenNotification={(item) => {
                dismissInlineNotificationById(item.id);
                openExpanded({ notifications: true });
              }}
              onDismissNotification={dismissNotification}
              progressPaused={liveBannerHovered}
              notifAccentHex={notifAccentHex}
            />
          ) : null
        }
      />

      {/* Satellite droplet bead for inline droplet-merge notifications */}
      <div
        ref={inlineBeadElRef}
        className={`notch-droplet-bead${resolvePerformanceMode(settings) === "solid" ? " is-solid" : ""}`}
        aria-hidden="true"
        style={
          {
            ["--bead-color" as string]: inlineBeadMeta?.colorHex ?? notifAccentHex,
          } as CSSProperties
        }
      >
        {inlineBeadMeta?.iconDataUrl ? (
          <img
            src={inlineBeadMeta.iconDataUrl}
            alt=""
            draggable={false}
            style={{ width: 18, height: 18, objectFit: "contain" }}
          />
        ) : (
          <Bell size={14} color={inlineBeadMeta?.colorHex ?? notifAccentHex} />
        )}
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
          <NotchExpandedHeader
            lang={lang}
            liquidStyle={liquidUi.style}
            compactHeight={compactDims.h}
            expanded={expanded}
            headerInner={compactHeaderInner}
            onCollapse={() => {
              clearCollapseTimer();
              editingInputRef.current = false;
              void setNotchKeyboardFocus(false);
              expandedRef.current = false;
              setExpanded(false);
              setShowNotifications(false);
            }}
            tabBarRef={tabBarRef}
            tabBtnRefs={tabBtnRefs}
            tabIndicator={tabIndicator}
            activeTab={activeTab}
            showNotifications={showNotifications}
            onSelectTab={selectTabWithSlide}
            pinCurrentKind={pinCurrentKind}
            notifCount={notifications.items.length}
            notifPulseSeq={notifPulseSeq}
            notifRinging={notifRinging}
            onToggleNotifications={() => {
              setShowNotifications((prev) => !prev);
              clearToastBanner();
            }}
            onOpenSpotlight={() => {
              collapseImmediately();
              void invoke("toggle_spotlight").catch(() => {});
            }}
            onOpenSettings={handleOpenSettingsFromNotch}
          >
            {showNotifications ? (
              <NotchNotificationsTab
                lang={lang}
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
                    lang={lang}
                    liquidStyle={liquidUi.style}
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
                    onSeek={handleSeekMedia}
                    onUnsupportedSeek={() => showTemporarySeekHint(unsupportedSeekHint)}
                    onCloseNotch={collapseImmediately}
                    onStatusChanged={refreshSystemStatus}
                    onMediaScrubbingChange={(scrubbing) => {
                      mediaScrubbingRef.current = scrubbing;
                    }}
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
                    lang={lang}
                    weather={weather}
                    onWeatherChange={(next) => setWeather(next)}
                    onRequestKeyboardFocus={setNotchKeyboardFocus}
                    onEditingChange={(editing) => {
                      editingInputRef.current = editing;
                      if (editing) {
                        clearCollapseTimer();
                      } else if (!isHoveredRef.current) {
                        scheduleCollapse();
                      }
                    }}
                  />
                )}

                {activeTab === "music" && (
                  <MusicTab
                    lang={lang}
                    liquidStyle={liquidUi.style}
                    media={media}
                    livePosition={livePosition}
                    seekHint={seekHint}
                    trackSwapSeq={trackSwapSeq}
                    trackSwapDir={trackSwapDir}
                    sourceSwapSeq={sourceSwapSeq}
                    audioBands={audioBands}
                    showLyrics={settings.notchShowLyrics}
                    sessions={mediaSessions}
                    onSelectSession={handleSelectSession}
                    onPlayPause={() => handleMediaAction("media_play_pause")}
                    onNext={() => handleMediaAction("media_next")}
                    onPrev={() => handleMediaAction("media_prev")}
                    onSeek={handleSeekMedia}
                    onUnsupportedSeek={() => showTemporarySeekHint(unsupportedSeekHint)}
                    onScrubbingChange={(scrubbing) => {
                      mediaScrubbingRef.current = scrubbing;
                      scrubbingRef.current = scrubbing;
                      if (!scrubbing && !isHoveredRef.current) {
                        scheduleCollapse();
                      }
                    }}
                  />
                )}

                {activeTab === "clock" && (
                  <ClockPomodoroTab
                    lang={lang}
                    liquidStyle={liquidUi.style}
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
                    lang={lang}
                    metrics={metrics}
                    history={metricsHistory}
                    diag={diag}
                    telemetry={telemetry}
                  />
                )}

                {activeTab === "shelf" && (
                  <ShelfTab
                    lang={lang}
                    liquidStyle={liquidUi.style}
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
          </NotchExpandedHeader>
        </div>
      )}

      {/* Transient Liquid Glass Notification Toast below compact Notch (only when no inline Live Activity is active) */}
      {!expanded && !renderedLive && renderedToast && !isFullscreen && (
        <NotchToastBanner
          lang={lang}
          toast={renderedToast}
          toastRef={toastCardRef}
          iconBroken={toastIconBroken}
          onIconError={() => setToastIconBroken(true)}
          onOpen={handleOpenToast}
          onDismiss={dismissNotification}
          durationMs={toastDurationMs}
          progressKey={toastSeq}
          paused={toastHovered}
          accentHex={notifAccentHex}
          onMouseEnter={() => {
            smartHiddenRef.current = false;
            setSmartHidden(false);
            clearCollapseTimer();
            setToastHovered(true);
          }}
          onMouseLeave={() => {
            setToastHovered(false);
          }}
        />
      )}
    </div>
  );
}
