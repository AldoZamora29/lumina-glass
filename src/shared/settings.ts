import type { GlassOptics } from "../engine/LiquidGlassCanvas";

export type AppLanguage = "auto" | "es" | "en";
export type PerformanceMode = "full" | "eco" | "solid";
export type NotifSoundPreset =
  | "off"
  | "liquid-drop"
  | "crystal-chime"
  | "soft-bubble"
  | "glass-tap";
export type NotifScreenEffect = "off" | "edge-glow" | "top-ripple" | "corner-halo";
export type NotifScreenEffectIntensity = "subtle" | "medium" | "vivid";
export type NotifScreenEffectColor = "app" | "accent";
export type NotifAnimationStyle = "droplet" | "classic";
export type NotchLiquidUiStyle = "liquid" | "subtle" | "off";

export interface DockStackConfig {
  id: string;
  name: string;
  path: string;
  viewMode: "grid" | "list" | string;
}

export interface AppSettings {
  edgeEnabled: boolean;
  edgeDwellMs: number;
  edgeHideDelayMs: number;
  edgeBandTop: number;
  edgeBandBottom: number;
  edgeTriggerMarginPx: number;
  hideInFullscreen: boolean;
  powerSaverMode: boolean;
  performanceMode: PerformanceMode;
  notchEnabled: boolean;
  notchAutoExpand: boolean;
  notchCollapseDelayMs: number;
  notchCompactWidth: number;
  notchShowClock: boolean;
  notchShowMedia: boolean;
  notchDefaultTab: string;
  notchVisualStyle: "island" | "notch";
  notchDisplayMode: "fixed" | "smart";
  notchSmartHideDelayMs: number;
  notchHandleNotifications: boolean;
  notchSuppressWindowsToasts: boolean;
  notchNotificationStyle: "inline" | "toast";
  notifSoundPreset: NotifSoundPreset;
  notifSoundVolume: number;
  notifSoundLiveActivities: boolean;
  notifScreenEffect: NotifScreenEffect;
  notifScreenEffectIntensity: NotifScreenEffectIntensity;
  notifScreenEffectColor: NotifScreenEffectColor;
  notifAnimationStyle: NotifAnimationStyle;
  notchLiquidUiStyle: NotchLiquidUiStyle;
  notchLiveActivitiesEnabled: boolean;
  notchShowAgentActivity: boolean;
  launchAtStartup: boolean;
  dockEnabled: boolean;
  dockMagnification: boolean;
  dockMagnificationScale: number;
  dockLiquidDeform: boolean;
  dockVisualStyle: "floating" | "notch" | "full-width";
  dockIconSize: number;
  dockBottomMargin: number;
  dockHideTaskbar: boolean;
  dockDisplayMode: "fixed" | "smart";
  dockSmartHideDelayMs: number;
  dockAutoHide: boolean;
  dockAutoHideDelayMs: number;
  dockInterceptWinKey: boolean;
  dockShowStatusTray: boolean;
  dockClock24h: boolean;
  launchpadColumns: number;
  launchpadShowMetrics: boolean;
  animationSpeed: number;
  accentColor: string;
  mediaArtBgOpacity: number;
  musicReactiveGlass: boolean;
  glassOptics?: GlassOptics | null;
  dockSchemaVersion?: number;
  dndEnabled: boolean;
  dndLinkPomodoro: boolean;
  notchShowLyrics: boolean;
  notchMonitorIndex: number;
  dockMonitorIndex: number;
  dockDuplicateSecondary: boolean;
  sideHudFollowCursorMonitor: boolean;
  spotlightEnabled: boolean;
  adaptiveGlassColor: "off" | "media" | "wallpaper";
  autoThemeScheduleEnabled: boolean;
  autoThemeDayPreset: string;
  autoThemeNightPreset: string;
  autoThemeDayHour: number;
  autoThemeNightHour: number;
  autoGameModeEnabled: boolean;
  autoBatteryOpticsEnabled: boolean;
  autoCheckUpdates: boolean;
  language: AppLanguage;
  onboardingCompleted: boolean;
  dockStacks: DockStackConfig[];
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  edgeEnabled: true,
  edgeDwellMs: 85,
  edgeHideDelayMs: 240,
  edgeBandTop: 0.22,
  edgeBandBottom: 0.78,
  edgeTriggerMarginPx: 3,
  hideInFullscreen: true,
  powerSaverMode: false,
  performanceMode: "full",
  notchEnabled: true,
  notchAutoExpand: true,
  notchCollapseDelayMs: 220,
  notchCompactWidth: 220,
  notchShowClock: true,
  notchShowMedia: true,
  notchDefaultTab: "control",
  notchVisualStyle: "island",
  notchDisplayMode: "fixed",
  notchSmartHideDelayMs: 1500,
  notchHandleNotifications: true,
  notchSuppressWindowsToasts: false,
  notchNotificationStyle: "inline",
  notifSoundPreset: "liquid-drop",
  notifSoundVolume: 0.65,
  notifSoundLiveActivities: true,
  notifScreenEffect: "edge-glow",
  notifScreenEffectIntensity: "medium",
  notifScreenEffectColor: "app",
  notifAnimationStyle: "droplet",
  notchLiquidUiStyle: "liquid",
  notchLiveActivitiesEnabled: true,
  notchShowAgentActivity: true,
  launchAtStartup: false,
  dockEnabled: true,
  dockMagnification: true,
  dockMagnificationScale: 1.48,
  dockLiquidDeform: true,
  dockVisualStyle: "floating",
  dockIconSize: 46,
  dockBottomMargin: 10,
  dockHideTaskbar: true,
  dockDisplayMode: "fixed",
  dockSmartHideDelayMs: 1500,
  dockAutoHide: false,
  dockAutoHideDelayMs: 340,
  dockInterceptWinKey: true,
  dockShowStatusTray: true,
  dockClock24h: false,
  launchpadColumns: 9,
  launchpadShowMetrics: true,
  animationSpeed: 1.0,
  accentColor: "#38bdf8",
  mediaArtBgOpacity: 0.25,
  musicReactiveGlass: true,
  glassOptics: null,
  dndEnabled: false,
  dndLinkPomodoro: false,
  notchShowLyrics: true,
  notchMonitorIndex: -1,
  dockMonitorIndex: -1,
  dockDuplicateSecondary: false,
  sideHudFollowCursorMonitor: true,
  spotlightEnabled: true,
  adaptiveGlassColor: "off",
  autoThemeScheduleEnabled: false,
  autoThemeDayPreset: "crystal",
  autoThemeNightPreset: "obsidian",
  autoThemeDayHour: 7,
  autoThemeNightHour: 19,
  autoGameModeEnabled: true,
  autoBatteryOpticsEnabled: false,
  autoCheckUpdates: true,
  language: "auto",
  onboardingCompleted: true,
  dockStacks: [],
};

export function resolvePerformanceMode(
  s: Pick<AppSettings, "performanceMode" | "powerSaverMode">
): PerformanceMode {
  if (s.performanceMode === "solid" || s.performanceMode === "eco" || s.performanceMode === "full") {
    return s.performanceMode;
  }
  return s.powerSaverMode ? "eco" : "full";
}

export function resolveLiquidUiIntensity(
  style?: string | null,
  reducedMotion = false
): { style: NotchLiquidUiStyle; intensity: number } {
  if (reducedMotion || style === "off") {
    return { style: "off", intensity: 0 };
  }
  if (style === "subtle") {
    return { style: "subtle", intensity: 0.45 };
  }
  return { style: "liquid", intensity: 1 };
}

export function applyAccentColor(hex: string): void {
  const valid = /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : DEFAULT_APP_SETTINGS.accentColor;
  const r = parseInt(valid.slice(1, 3), 16);
  const g = parseInt(valid.slice(3, 5), 16);
  const b = parseInt(valid.slice(5, 7), 16);
  const root = document.documentElement.style;
  root.setProperty("--accent", valid);
  root.setProperty("--accent-soft", `rgba(${r}, ${g}, ${b}, 0.18)`);
  root.setProperty("--accent-border", `rgba(${r}, ${g}, ${b}, 0.45)`);
  root.setProperty("--accent-glow", `rgba(${r}, ${g}, ${b}, 0.36)`);
}
