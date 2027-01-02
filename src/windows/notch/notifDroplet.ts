import type { NotifAnimationStyle, NotifScreenEffectColor } from "../../shared/settings";

export type Rgb01 = [number, number, number];

export interface NotchRect {
  x: number;
  y: number;
  w: number;
  h: number;
  r: number;
}

export interface ToastDropletFrameInput {
  p: number;
  velocity: number;
  style: NotifAnimationStyle;
  notchRect: NotchRect;
  toastW: number;
  toastH: number;
  winW: number;
  baseSmoothK: number;
  toastGap?: number;
}

export interface ToastDropletFrame {
  x: number;
  y: number;
  w: number;
  h: number;
  radius: number;
  scaleX: number;
  scaleY: number;
  opacity: number;
  smoothK: number;
  visible: boolean;
}

export interface InlineDropletMergeInput {
  progress: number;
  notchRect: NotchRect;
  baseSmoothK: number;
  beadSize?: number;
}

export interface InlineDropletMergeFrame {
  visible: boolean;
  x: number;
  y: number;
  size: number;
  radius: number;
  opacity: number;
  smoothK: number;
  scale: number;
}

export interface NotifPulseFrame {
  strength: number;
  phase: number;
  active: boolean;
}

export const INLINE_DROPLET_MERGE_MS = 480;
export const INLINE_DROPLET_EXPAND_DELAY_MS = 85;
export const NOTIF_PULSE_DURATION_MS = 540;

/**
 * Vibrant coral/magenta bell badge SVG used as the simulated notification's app icon
 * so testing `"Color de la app"` in Settings extracts a color visibly distinct from `accentColor`.
 */
export const TEST_NOTIF_SAMPLE_ICON_DATA_URL =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">' +
      '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0%" stop-color="#fb7185"/><stop offset="100%" stop-color="#e11d48"/>' +
      "</linearGradient></defs>" +
      '<rect width="64" height="64" rx="16" fill="url(#g)"/>' +
      '<path d="M32 16a10 10 0 0 0-10 10v7l-4 7h28l-4-7v-7a10 10 0 0 0-10-10zm-4 28a4 4 0 0 0 8 0z" fill="#fff"/>' +
      "</svg>"
  );

const DEFAULT_FALLBACK_HEX = "#38bdf8";

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

export function parseHexColorToRgb01(
  hex: string,
  fallbackHex: string = DEFAULT_FALLBACK_HEX
): Rgb01 {
  const clean = /^#[0-9a-fA-F]{6}$/.test(hex.trim())
    ? hex.trim()
    : /^#[0-9a-fA-F]{6}$/.test(fallbackHex.trim())
    ? fallbackHex.trim()
    : DEFAULT_FALLBACK_HEX;
  return [
    parseInt(clean.slice(1, 3), 16) / 255,
    parseInt(clean.slice(3, 5), 16) / 255,
    parseInt(clean.slice(5, 7), 16) / 255,
  ];
}

function rgb01ToHex([r, g, b]: Rgb01): string {
  const toByte = (v: number) =>
    Math.round(clamp01(v) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

/**
 * Boosts very dark or muddy icon colors slightly so screen-edge glows and Notch
 * glass pulses stay luminous and legible against dark wallpapers.
 */
export function rgb01ToVibrantHex(rgb: Rgb01): string {
  let r = clamp01(rgb[0]);
  let g = clamp01(rgb[1]);
  let b = clamp01(rgb[2]);

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const chroma = max - min;

  // Lift dark neutrals into a soft luminous cyan-tinted white
  if (max < 0.08 && chroma < 0.03) {
    return "#67b7f7";
  }

  // Boost saturation mildly when desaturated
  if (chroma > 0.02 && chroma / Math.max(max, 0.001) < 0.45) {
    const avg = (r + g + b) / 3;
    const boost = 1.45;
    r = clamp01(avg + (r - avg) * boost);
    g = clamp01(avg + (g - avg) * boost);
    b = clamp01(avg + (b - avg) * boost);
  }

  // Ensure peak channel is bright enough for rim glow visibility
  const newMax = Math.max(r, g, b, 0.001);
  if (newMax < 0.72) {
    const lift = 0.84 / newMax;
    r = clamp01(r * lift);
    g = clamp01(g * lift);
    b = clamp01(b * lift);
  }

  return rgb01ToHex([r, g, b]);
}

export function resolveNotificationColorRgb01(params: {
  mode: NotifScreenEffectColor;
  accentHex: string;
  extractedRgb?: Rgb01 | null;
}): { hex: string; rgb01: Rgb01 } {
  const accentRgb = parseHexColorToRgb01(params.accentHex, DEFAULT_FALLBACK_HEX);
  if (params.mode === "accent" || !params.extractedRgb) {
    const hex = rgb01ToHex(accentRgb);
    return { hex, rgb01: accentRgb };
  }
  const hex = rgb01ToVibrantHex(params.extractedRgb);
  return { hex, rgb01: parseHexColorToRgb01(hex, DEFAULT_FALLBACK_HEX) };
}

/**
 * Pure droplet detach/reabsorb kinematics for the floating toast capsule below the Notch.
 * During transition (`p` in `0.06..0.72`) in `"droplet"` mode, `smoothK` rises smoothly to
 * create a genuine `sminPoly` metaball neck bridging the Notch and the descending toast.
 */
export function computeToastDropletFrame(
  input: ToastDropletFrameInput
): ToastDropletFrame {
  const {
    p,
    velocity,
    style,
    notchRect,
    toastW,
    toastH,
    winW,
    baseSmoothK,
    toastGap = 8,
  } = input;

  if (p <= 0.015) {
    return {
      x: (winW - toastW) / 2,
      y: notchRect.y + notchRect.h - toastH * 0.5,
      w: toastW * 0.4,
      h: toastH * 0.45,
      radius: 22,
      scaleX: 0.4,
      scaleY: 0.45,
      opacity: 0,
      smoothK: baseSmoothK,
      visible: false,
    };
  }

  const clampedP = Math.max(0, p);
  const settledP = Math.min(1, clampedP);
  const notchBottom = notchRect.y + notchRect.h;

  if (style === "classic") {
    const sx = 0.94 + 0.06 * clampedP;
    const sy = 0.94 + 0.06 * clampedP;
    const w = toastW * sx;
    const h = toastH * sy;
    const x = (winW - w) / 2;
    const y = notchBottom + toastGap - (1 - clampedP) * 12;
    return {
      x,
      y,
      w,
      h,
      radius: 16,
      scaleX: sx,
      scaleY: sy,
      opacity: Math.min(1, Math.max(0, clampedP * 1.4)),
      smoothK: baseSmoothK,
      visible: true,
    };
  }

  // Droplet detach / reabsorb physics
  const startY = notchBottom - toastH * 0.58;
  const endY = notchBottom + toastGap;
  const y = startY + (endY - startY) * clampedP;

  // Squash & stretch driven by spring velocity, fading out cleanly at rest
  const velStretch = Math.max(-0.1, Math.min(0.2, velocity * 0.028));
  const neckTension = Math.sin(Math.PI * Math.min(1, Math.max(0, (settledP - 0.08) / 0.76)));
  const pinch = settledP > 0.06 && settledP < 0.84 ? neckTension * 0.08 : 0;

  const sx = Math.max(0.3, 0.38 + 0.62 * clampedP - pinch - velStretch * 0.6);
  const sy = Math.max(0.34, 0.44 + 0.56 * clampedP + velStretch);
  const w = toastW * sx;
  const h = toastH * sy;
  const x = (winW - w) / 2;

  // Rounder droplet shape while emerging, crisp 16px toast card once detached
  const radius = Math.max(16, Math.min(h * 0.5, 30 - 14 * settledP));

  // Metaball neck boost bell curve while toast is close to the Notch bottom edge
  const bellNorm = (settledP - 0.03) / 0.72;
  const bridgeBell =
    bellNorm > 0 && bellNorm < 1 ? Math.sin(bellNorm * Math.PI) : 0;
  const smoothK = Math.min(44, baseSmoothK + bridgeBell * 24);

  // Content appears once droplet forms body, completely gone when reabsorbed
  const opacity = Math.min(1, Math.max(0, (settledP - 0.14) / 0.48));

  return {
    x,
    y,
    w,
    h,
    radius,
    scaleX: sx,
    scaleY: sy,
    opacity,
    smoothK,
    visible: true,
  };
}

/**
 * Pure satellite droplet merge trajectory for Inline notifications (`notifAnimationStyle === "droplet"`).
 * A circular droplet buds near the right flank of the Notch (0..0.42) joined via metaball `sminPoly`,
 * then merges smoothly inward (0.42..1.0) to trigger the inline banner expansion.
 */
export function computeInlineDropletMergeFrame(
  input: InlineDropletMergeInput
): InlineDropletMergeFrame {
  const { progress, notchRect, baseSmoothK, beadSize = 38 } = input;
  if (!Number.isFinite(progress) || progress < 0 || progress >= 1) {
    return {
      visible: false,
      x: notchRect.x + notchRect.w - beadSize,
      y: notchRect.y + (notchRect.h - beadSize) / 2,
      size: beadSize,
      radius: beadSize / 2,
      opacity: 0,
      smoothK: baseSmoothK,
      scale: 0,
    };
  }

  const t = Math.max(0, Math.min(1, progress));
  const cy = notchRect.y + notchRect.h * 0.5;
  const insideX = notchRect.x + notchRect.w - beadSize * 0.85;
  const peakX = notchRect.x + notchRect.w + 20;

  let xNorm: number;
  let scale: number;
  let opacity: number;

  if (t < 0.42) {
    const u = t / 0.42;
    const easeOut = 1 - Math.pow(1 - u, 3);
    xNorm = easeOut;
    scale = 0.42 + 0.58 * easeOut;
    opacity = Math.min(1, u * 2.4);
  } else {
    const u = (t - 0.42) / 0.58;
    const easeIn = u * u * (3 - 2 * u);
    xNorm = 1 - easeIn;
    scale = 1 - 0.45 * easeIn;
    opacity = Math.max(0, 1 - Math.pow(u, 1.55));
  }

  const size = Math.max(12, beadSize * scale);
  const cx = insideX + (peakX - insideX) * xNorm + beadSize * 0.5;
  const x = cx - size * 0.5;
  const y = cy - size * 0.5;
  const bridgeBell = Math.sin(t * Math.PI);
  const smoothK = Math.min(44, baseSmoothK + bridgeBell * 24);

  return {
    visible: opacity > 0.015,
    x,
    y,
    size,
    radius: size * 0.5,
    opacity,
    smoothK,
    scale,
  };
}

/**
 * Computes the chromatic border pulse strength and sweep phase over `durationMs`.
 * Returns `active: false` (`strength = 0`) once finished so shaders drop to 0 idle cost.
 */
export function computeNotifPulseFrame(
  elapsedMs: number,
  durationMs: number = NOTIF_PULSE_DURATION_MS
): NotifPulseFrame {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || durationMs <= 0 || elapsedMs >= durationMs) {
    return { strength: 0, phase: 0, active: false };
  }
  const phase = elapsedMs / durationMs;
  const attackFrac = Math.min(0.22, 85 / durationMs);
  let strength: number;
  if (phase < attackFrac) {
    const u = phase / attackFrac;
    strength = 1 - Math.pow(1 - u, 3);
  } else {
    const u = (phase - attackFrac) / (1 - attackFrac);
    strength = Math.pow(1 - u, 2.4);
  }
  if (phase >= attackFrac && strength <= 0.002) {
    return { strength: 0, phase: 1, active: false };
  }
  return { strength, phase, active: true };
}
