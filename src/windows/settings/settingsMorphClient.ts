import { invoke } from "@tauri-apps/api/core";

export interface SettingsSourceRectPayload {
  sourceWindow: string;
  x: number;
  y: number;
  w: number;
  h: number;
  radius: number;
  topFillet?: number;
}

export interface SettingsMorphHandoffEvent {
  sourceWindow?: string;
  instant?: boolean;
}

export const SETTINGS_HANDOFF_FADE_MS = 95;
export const SETTINGS_HANDOFF_TIMEOUT_MS = 1400;

/**
 * Smooth ease-out opacity fade for the source panel's interior contents while
 * its Liquid Glass capsule holds steady awaiting Settings window reveal.
 */
export function computeHandoffFadeAlpha(elapsedMs: number): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 1;
  const t = Math.min(1, elapsedMs / SETTINGS_HANDOFF_FADE_MS);
  const eased = 1 - Math.pow(1 - t, 2);
  return Math.max(0, 1 - eased);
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
