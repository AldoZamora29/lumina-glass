import type { AppsI18nKey } from "../../shared/i18n/apps";
import type { DockStackConfig } from "../../shared/settings";

export type AppsTranslator = (
  key: AppsI18nKey,
  vars?: Record<string, string | number>
) => string;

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

export interface AppWindowPreviewDto {
  hwnd: number;
  title: string;
  minimized: boolean;
  active: boolean;
  thumbnailDataUrl?: string | null;
}

export interface DockAppProps {
  isSecondary?: boolean;
  monitorIndex?: number;
}

export interface PreviewPopoverState {
  item: DockItemDto;
  centerX: number;
  anchorY: number;
  previews: AppWindowPreviewDto[];
}

export interface ActiveStackState {
  stack: DockStackConfig;
  centerX: number;
  anchorY: number;
}

export interface StackContextMenuState {
  stack: DockStackConfig;
  centerX: number;
  anchorY: number;
}

export interface ContextMenuState {
  item: DockItemDto;
  centerX: number;
  anchorY: number;
}

export interface TrayContextMenuState {
  app: BackgroundAppDto;
  x: number;
  y: number;
}

export type PanelMode = "launchpad" | "control-center" | "tray-overflow" | null;

export const DEFAULT_SYS_STATUS: SystemStatusDto = {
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

export const DEFAULT_TIMER_STATE: TimerStateDto = {
  mode: "quick",
  label: "",
  totalSec: 0,
  remainingSec: 0,
  running: false,
  endsAtMs: null,
};

export const WIN_H = 648;
export const PILL_PAD_X = 12;
export const DIVIDER_W = 13;
export const TRAY_DIVIDER_W = 15;
export const CHEVRON_W = 26;
export const CHEVRON_CLUSTER_W = 33; // 1px divider + 6px gap + 26px button
export const MENU_W = 186;
export const LP_PROFILE_BAR_H = 48;
export const LP_PROFILE_GAP = 12;
export const TRAY_OVERFLOW_W = 256;
export const TRAY_MENU_W = 176;
export const DOCK_WAKE_STRIP_W = 220;
export const DOCK_WAKE_STRIP_H = 8;
export const FULL_WIDTH_PAD_X = 16;
export const PREVIEW_CARD_W = 196;
export const PREVIEW_CARD_GAP = 8;
export const PREVIEW_POPOVER_PAD = 10;
export const PREVIEW_POPOVER_H = 152;
export const PREVIEW_POPOVER_RADIUS = 18;
export const STACK_MENU_W = 190;
export const STACK_MENU_H = 118;

export function computePreviewPopoverGeom(
  state: PreviewPopoverState,
  winW: number
): { x: number; y: number; w: number; h: number } {
  const count = Math.max(1, state.previews.length);
  const rawW =
    PREVIEW_POPOVER_PAD * 2 + count * PREVIEW_CARD_W + Math.max(0, count - 1) * PREVIEW_CARD_GAP;
  const w = Math.min(Math.max(200, winW - 24), rawW);
  const h = PREVIEW_POPOVER_H;
  const x = Math.round(Math.max(12, Math.min(winW - w - 12, state.centerX - w * 0.5)));
  const y = Math.round(Math.max(10, state.anchorY - h - 12));
  return { x, y, w, h };
}

export function computeStackPopoverGeom(
  state: ActiveStackState,
  fileCount: number,
  winW: number
): { x: number; y: number; w: number; h: number } {
  const isList = state.stack.viewMode === "list";
  const count = Math.max(1, fileCount);
  const w = isList ? Math.min(308, Math.max(220, winW - 24)) : Math.min(376, Math.max(240, winW - 24));
  const rawH = isList ? 56 + count * 42 : 58 + Math.ceil(count / 4) * 86;
  const h = isList ? Math.min(360, Math.max(146, rawH)) : Math.min(344, Math.max(168, rawH));
  const x = Math.round(Math.max(12, Math.min(winW - w - 12, state.centerX - w * 0.5)));
  const y = Math.round(Math.max(10, state.anchorY - h - 12));
  return { x, y, w, h };
}

export function computeTrayMenuHeight(app: BackgroundAppDto): number {
  return app.isSelf ? 72 : app.exePath ? 158 : 128;
}

export function computeMenuHeight(item: DockItemDto): number {
  let rows = 2; // Título + Abrir/Enfocar
  if (item.exePath) rows += 1; // Nueva ventana
  if (item.pinned || item.exePath) rows += 1; // Quitar o Fijar
  if (item.running) rows += 1; // Cerrar ventana(s)
  return 14 + rows * 28;
}
