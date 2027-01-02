import { invoke } from "@tauri-apps/api/core";

export interface SettingsSourceRectPayload {
  sourceWindow: string;
  x: number;
  y: number;
  w: number;
  h: number;
  radius: number;
  topFillet?: number;
  sourceSplit?: number;
}

export interface SettingsMorphHandoffEvent {
  sourceWindow?: string;
  instant?: boolean;
  deltaCenterX?: number;
  deltaCenterY?: number;
  animSpeed?: number;
}

export const SETTINGS_HANDOFF_FADE_MS = 110;
export const SETTINGS_HANDOFF_TIMEOUT_MS = 1400;

/**
 * Legacy helper kept for backward compatibility.
 */
export function computeHandoffFadeAlpha(elapsedMs: number): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 1;
  const t = Math.min(1, elapsedMs / 95);
  const eased = 1 - Math.pow(1 - t, 2);
  return Math.max(0, 1 - eased);
}

export interface OutgoingMorphFadeFrame {
  exitAlpha: number;
  scale: number;
  dx: number;
  dy: number;
  done: boolean;
}

/**
 * Exact outgoing crossfade from `DockApp.tsx` panel-to-panel morphing:
 * 110ms fade (`scale 1.00 -> 0.96`), drifting 12% toward the incoming panel's center.
 */
export function stepOutgoingMorphFade(
  exitAlpha: number,
  dt: number,
  speed: number,
  deltaCenterX: number,
  deltaCenterY: number
): OutgoingMorphFadeFrame {
  const safeDt = Math.max(0.001, Math.min(0.032, Number.isFinite(dt) ? dt : 0.016));
  const safeSpeed = Math.max(0.6, Math.min(1.6, Number.isFinite(speed) ? speed : 1));
  const nextAlpha = Math.max(0, exitAlpha - (safeDt * safeSpeed) / 0.11);
  const done = nextAlpha <= 0.01;
  const clamped = done ? 0 : nextAlpha;
  const progress = 1 - clamped;
  return {
    exitAlpha: clamped,
    scale: 1 - progress * 0.04,
    dx: deltaCenterX * progress * 0.12,
    dy: deltaCenterY * progress * 0.12,
    done,
  };
}

/**
 * Opens or reveals the Settings Studio window anchored to the exact live
 * geometry of the source panel (Launchpad, Control Center, or expanded Notch).
 */
export function requestSettingsWindowWithMorph(args: {
  section: string | null;
  origin: "dock" | "notch" | "center";
  sourceRect?: SettingsSourceRectPayload;
}): Promise<void> {
  return invoke("open_settings_window", {
    section: args.section,
    origin: args.origin,
    sourceRect: args.sourceRect ?? null,
  });
}
