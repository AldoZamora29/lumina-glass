import { invoke } from "@tauri-apps/api/core";
import type { LyricWordDto, MediaState } from "./MusicTab";
import type { SystemStatusDto } from "./NotchControlTab";
import type { ShelfFileInfo } from "./ShelfTab";

export type { LyricWordDto };

export interface TranslatedLyricsDto {
  trackKey: string;
  targetLang: string;
  detectedLang: string;
  lines: string[];
  provider: string;
}

export interface PerfMediaAnchor {
  positionSec: number;
  isPlaying: boolean;
  playbackRate: number;
  anchorPerfMs: number;
}

export function createPerfMediaAnchor(
  positionSec: number,
  isPlaying: boolean,
  playbackRate = 1,
  nowPerfMs?: number
): PerfMediaAnchor {
  const safeNow =
    nowPerfMs !== undefined
      ? nowPerfMs
      : typeof performance !== "undefined"
      ? performance.now()
      : Date.now();
  return {
    positionSec: Number.isFinite(positionSec) ? Math.max(0, positionSec) : 0,
    isPlaying: Boolean(isPlaying),
    playbackRate: Math.max(
      0.25,
      Math.min(4, Number.isFinite(playbackRate) ? playbackRate : 1)
    ),
    anchorPerfMs: safeNow,
  };
}

export function computeHighResPosition(
  anchor: PerfMediaAnchor,
  durationSec = 0,
  nowPerfMs?: number
): number {
  const safeNow =
    nowPerfMs !== undefined
      ? nowPerfMs
      : typeof performance !== "undefined"
      ? performance.now()
      : Date.now();
  let pos = Math.max(0, Number.isFinite(anchor.positionSec) ? anchor.positionSec : 0);
  if (anchor.isPlaying && safeNow > anchor.anchorPerfMs) {
    pos += ((safeNow - anchor.anchorPerfMs) / 1000) * anchor.playbackRate;
  }
  return durationSec > 0 && Number.isFinite(durationSec)
    ? Math.max(0, Math.min(durationSec, pos))
    : Math.max(0, pos);
}

export type NotchTab = "control" | "weather" | "music" | "clock" | "metrics" | "shelf";

export interface PrivacyStateDto {
  micActive: boolean;
  camActive: boolean;
  micApps: string[];
  camApps: string[];
  micMuted: boolean;
}

export interface ActiveDownloadDto {
  id: string;
  fileName: string;
  path: string;
  bytes: number;
  speedKbps: number;
  completed: boolean;
  finishedAtMs: number;
}

export interface DownloadsStateDto {
  active: ActiveDownloadDto[];
  recentCompleted: ActiveDownloadDto[];
}

export interface AudioReactivePayload {
  level: number;
  beat: number;
  left: number;
  right: number;
  bass?: number;
  mid?: number;
  treble?: number;
  bands?: number[];
}

export interface NotchCapsuleTarget {
  w: number;
  h: number;
  r: number;
  y: number;
  f: number;
}

export const DEFAULT_PRIVACY_STATE: PrivacyStateDto = {
  micActive: false,
  camActive: false,
  micApps: [],
  camApps: [],
  micMuted: false,
};

export const DEFAULT_DOWNLOADS_STATE: DownloadsStateDto = {
  active: [],
  recentCompleted: [],
};

export const ZERO_BANDS_8: number[] = [0, 0, 0, 0, 0, 0, 0, 0];

export const NOTCH_TAB_ORDER: NotchTab[] = [
  "control",
  "weather",
  "music",
  "clock",
  "metrics",
  "shelf",
];

export function isNotchTab(v: string): v is NotchTab {
  return (NOTCH_TAB_ORDER as string[]).includes(v);
}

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

export const WIN_W = 520;
export const WIN_H = 340;
export const COMPACT_H = 38;
export const COMPACT_Y = 6;
export const ISLAND_SMART_PEEK: NotchCapsuleTarget = { w: 96, h: 14, r: 6, y: -6, f: 0 };
export const ISLAND_EXPANDED: NotchCapsuleTarget = { w: 484, h: 310, y: 6, r: 28, f: 0 };
export const MAC_SMART_PEEK: NotchCapsuleTarget = { w: 104, h: 10, r: 5, y: 0, f: 5 };
export const MAC_EXPANDED: NotchCapsuleTarget = { w: 484, h: 310, y: 0, r: 26, f: 12 };
export const SHELF_STORAGE_KEY = "lumina-glass-shelf-v1";
export const STARTUP_RETRY_DELAYS_MS = [60, 120, 250, 400, 600];

export function formatDownloadSpeed(kbps: number): string {
  const safe = Number.isFinite(kbps) && kbps > 0 ? kbps : 0;
  if (safe < 1024) return `${safe < 10 ? safe.toFixed(1) : safe.toFixed(0)} KB/s`;
  return `${(safe / 1024).toFixed(1)} MB/s`;
}

export function loadSavedShelfPaths(): string[] {
  try {
    const raw = window.localStorage.getItem(SHELF_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

export function saveShelfPaths(files: ShelfFileInfo[]): void {
  try {
    window.localStorage.setItem(
      SHELF_STORAGE_KEY,
      JSON.stringify(files.map((f) => f.path))
    );
  } catch {
    // Ignore
  }
}

export function computeLivePosition(media: MediaState, nowMs: number): number {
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

export function playChime() {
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

export async function invokeWithRetry<T>(
  cmd: string,
  isCancelled: () => boolean
): Promise<T> {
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
