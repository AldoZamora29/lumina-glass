import type { GlassCapsule } from "../../engine/LiquidGlassCanvas";
import { getOriginCapsule, type SettingsOrigin, type SettingsSourceCapsule } from "./types";

export interface NavPillSpringState {
  y: number;
  vy: number;
  h: number;
  vh: number;
  initialized: boolean;
}

export interface NavPillSpringFrame {
  transform: string;
  height: number;
  settled: boolean;
}

export interface SettingsWindowFrame {
  capsule: GlassCapsule;
  scale: number;
  translateX?: number;
  translateY: number;
  opacity: number;
  clipPath?: string;
}

const TARGET_RADIUS = 20;
const CLOSE_END_RADIUS = 26;
const LP_PROFILE_BAR_H = 44;
const LP_PROFILE_GAP = 8;

export interface SettingsDockMorphState {
  x: number;
  y: number;
  w: number;
  h: number;
  r: number;
  topFillet: number;
  lpSplit: number;
  vx: number;
  vy: number;
  vw: number;
  vh: number;
  vr: number;
  vLpSplit: number;
  morphElapsed: number;
  enterAlpha: number;
  fromX: number;
  fromY: number;
  deltaCenterX: number;
  deltaCenterY: number;
}

export interface SettingsDockMorphFrame {
  capsules: GlassCapsule[];
  clipPath: string;
  shellTransform: string;
  shellOpacity: number;
  settled: boolean;
}

/**
 * Builds the exact initial capsule(s) for a source-to-Settings morph, preserving
 * Launchpad's detached bottom profile bar when `lpSplit > 0.01`.
 */
export function buildSettingsDockMorphCapsules(
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  lpSplit: number,
  topFillet = 0
): GlassCapsule[] {
  const filletProp = topFillet > 0.05 ? { topFillet } : {};
  if (lpSplit > 0.01) {
    if (lpSplit >= 0.98) {
      const fullMainH = Math.max(120, h - LP_PROFILE_BAR_H - LP_PROFILE_GAP);
      return [
        { x, y, w, h: fullMainH, radius: r, ...filletProp },
        {
          x,
          y: y + fullMainH + LP_PROFILE_GAP,
          w,
          h: LP_PROFILE_BAR_H,
          radius: LP_PROFILE_BAR_H * 0.5,
        },
      ];
    }
    const lpBarH = Math.min(LP_PROFILE_BAR_H, h * 0.25);
    const barH = Math.max(16, lpBarH * Math.max(0.45, lpSplit));
    const lpGap = LP_PROFILE_GAP * lpSplit;
    const mainH = Math.max(24, h - (barH + lpGap) * lpSplit);
    const barR = Math.min(barH * 0.5, r + (barH * 0.5 - r) * lpSplit);
    return [
      { x, y, w, h: mainH, radius: r, ...filletProp },
      {
        x,
        y: y + h - barH,
        w,
        h: barH,
        radius: barR,
      },
    ];
  }
  return [{ x, y, w, h, radius: r, ...filletProp }];
}

export function createSettingsDockMorphState(
  source: SettingsSourceCapsule,
  targetW: number,
  targetH: number,
  sourceSplit = 0,
  deltaCenterX?: number,
  deltaCenterY?: number
): SettingsDockMorphState {
  const fromX = source.x + source.w * 0.5;
  const fromY = source.y + source.h * 0.5;
  const toCX = targetW * 0.5;
  const toCY = targetH * 0.5;
  const split = Math.max(0, Math.min(1, sourceSplit || source.sourceSplit || 0));
  return {
    x: source.x,
    y: source.y,
    w: source.w,
    h: source.h,
    r: source.radius,
    topFillet: source.topFillet ?? 0,
    lpSplit: split,
    vx: 0,
    vy: 0,
    vw: 0,
    vh: 0,
    vr: 0,
    vLpSplit: 0,
    morphElapsed: 0,
    enterAlpha: 0,
    fromX,
    fromY,
    deltaCenterX: typeof deltaCenterX === "number" && Number.isFinite(deltaCenterX)
      ? deltaCenterX
      : toCX - fromX,
    deltaCenterY: typeof deltaCenterY === "number" && Number.isFinite(deltaCenterY)
      ? deltaCenterY
      : toCY - fromY,
  };
}

/**
 * Exact 4-axis critically-damped liquid morph matching `DockApp.tsx` panel-to-panel transitions:
 * `stiffness = 420 * speed`, `damping = 30 * sqrt(speed)`, 4ms sub-steps, 45ms/25% enter gate,
 * 180ms directional crossfade (`scale 0.96 -> 1.00`, 10% center drift), and Launchpad 2-capsule merge.
 */
export function stepSettingsDockMorph(
  state: SettingsDockMorphState,
  targetW: number,
  targetH: number,
  isMaximized: boolean,
  dt: number,
  speed = 1
): SettingsDockMorphFrame {
  const safeW = Math.max(1, targetW);
  const safeH = Math.max(1, targetH);
  const safeDt = Math.max(0.001, Math.min(0.025, Number.isFinite(dt) ? dt : 0.016));
  const safeSpeed = Math.max(0.6, Math.min(1.6, Number.isFinite(speed) ? speed : 1));
  const targetR = isMaximized ? 0 : TARGET_RADIUS;
  const subSteps = Math.max(1, Math.ceil(safeDt / 0.004));
  const h = safeDt / subSteps;
  const stiffness = 420 * safeSpeed;
  const damping = 30 * Math.sqrt(safeSpeed);
  const fade = Math.exp(-damping * h);

  state.morphElapsed += safeDt * safeSpeed;
  for (let s = 0; s < subSteps; s++) {
    state.vx = (state.vx + (0 - state.x) * stiffness * h) * fade;
    state.vy = (state.vy + (0 - state.y) * stiffness * h) * fade;
    state.vw = (state.vw + (safeW - state.w) * stiffness * h) * fade;
    state.vh = (state.vh + (safeH - state.h) * stiffness * h) * fade;
    state.vr = (state.vr + (targetR - state.r) * stiffness * h) * fade;
    state.vLpSplit = (state.vLpSplit + (0 - state.lpSplit) * stiffness * h) * fade;

    state.x += state.vx * h;
    state.y += state.vy * h;
    state.w = Math.max(24, state.w + state.vw * h);
    state.h = Math.max(24, state.h + state.vh * h);
    state.r = Math.max(0, state.r + state.vr * h);
    state.lpSplit = Math.max(0, Math.min(1, state.lpSplit + state.vLpSplit * h));
  }

  const toCX = safeW * 0.5;
  const toCY = safeH * 0.5;
  const curCX = state.x + state.w * 0.5;
  const curCY = state.y + state.h * 0.5;
  const startDist = Math.hypot(toCX - state.fromX, toCY - state.fromY);
  const distProgress =
    startDist > 8 ? 1 - Math.min(1, Math.hypot(toCX - curCX, toCY - curCY) / startDist) : 1;

  if (state.morphElapsed >= 0.045 || distProgress >= 0.25) {
    state.enterAlpha = Math.min(1, state.enterAlpha + (safeDt * safeSpeed) / 0.18);
  }

  const sizeProgress = Math.min(1, Math.max(0, state.morphElapsed / 0.14));
  const liveFillet = state.topFillet * Math.max(0, 1 - sizeProgress * 1.4);

  const settled =
    Math.abs(0 - state.x) < 0.25 &&
    Math.abs(0 - state.y) < 0.25 &&
    Math.abs(safeW - state.w) < 0.25 &&
    Math.abs(safeH - state.h) < 0.25 &&
    Math.abs(targetR - state.r) < 0.2 &&
    Math.abs(state.lpSplit) < 0.015 &&
    Math.abs(state.vx) < 0.2 &&
    Math.abs(state.vy) < 0.2 &&
    Math.abs(state.vw) < 0.2 &&
    Math.abs(state.vh) < 0.2 &&
    state.enterAlpha >= 0.999;

  if (settled) {
    state.x = 0;
    state.y = 0;
    state.w = safeW;
    state.h = safeH;
    state.r = targetR;
    state.topFillet = 0;
    state.lpSplit = 0;
    state.vx = 0;
    state.vy = 0;
    state.vw = 0;
    state.vh = 0;
    state.vr = 0;
    state.vLpSplit = 0;
    state.enterAlpha = 1;
    return {
      capsules: [{ x: 0, y: 0, w: safeW, h: safeH, radius: targetR }],
      clipPath: "none",
      shellTransform: "none",
      shellOpacity: 1,
      settled: true,
    };
  }

  const clampedX = Math.max(0, Math.min(safeW, state.x));
  const clampedY = Math.max(0, Math.min(safeH, state.y));
  const clampedW = Math.max(1, Math.min(safeW - clampedX, state.w));
  const clampedH = Math.max(1, Math.min(safeH - clampedY, state.h));
  const rightInset = Math.max(0, safeW - (clampedX + clampedW));
  const bottomInset = Math.max(0, safeH - (clampedY + clampedH));
  const clipR = Math.max(0, Math.min(state.r, Math.min(clampedW, clampedH) * 0.5));
  const clipPath = `inset(${clampedY.toFixed(1)}px ${rightInset.toFixed(1)}px ${bottomInset.toFixed(1)}px ${clampedX.toFixed(1)}px round ${clipR.toFixed(1)}px)`;

  const enterScale = 0.96 + 0.04 * state.enterAlpha;
  const enterDx = -state.deltaCenterX * (1 - state.enterAlpha) * 0.1;
  const enterDy = -state.deltaCenterY * (1 - state.enterAlpha) * 0.1;
  const shellLeft = curCX - safeW * 0.5 + enterDx;
  const shellTop = curCY - safeH * 0.5 + enterDy;
  const shellTransform = `translate3d(${shellLeft.toFixed(1)}px, ${shellTop.toFixed(1)}px, 0) scale(${enterScale.toFixed(4)})`;

  return {
    capsules: buildSettingsDockMorphCapsules(
      state.x,
      state.y,
      state.w,
      state.h,
      state.r,
      state.lpSplit,
      liveFillet
    ),
    clipPath,
    shellTransform,
    shellOpacity: state.enterAlpha,
    settled: false,
  };
}

/**
 * Shared analytic underdamped spring curve mirrored verbatim in Rust `settings_win.rs`.
 * Normalized so f(0) = 0, f(1) = 1 with subtle ~3.8% overshoot near t = 0.54.
 */
export function evalSettingsMorphProgress(t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const zeta = 0.72;
  const omegaN = 8.4;
  const sqrtTerm = Math.sqrt(1 - zeta * zeta);
  const omegaD = omegaN * sqrtTerm;
  const k = zeta / sqrtTerm;
  const rawAt = (x: number) =>
    1 - Math.exp(-zeta * omegaN * x) * (Math.cos(omegaD * x) + k * Math.sin(omegaD * x));
  const endVal = rawAt(1);
  return rawAt(t) + t * t * (1 - endVal);
}

export function createNavPillSpring(): NavPillSpringState {
  return {
    y: 0,
    vy: 0,
    h: 0,
    vh: 0,
    initialized: false,
  };
}

/**
 * Elastic vertical nav-pill spring matching Glass Dock's luminous sliding selector.
 * Runs off-React inside requestAnimationFrame with 0% idle CPU once settled.
 */
export function stepNavPillSpring(
  state: NavPillSpringState,
  targetY: number,
  targetH: number,
  dt: number,
  speed = 1
): NavPillSpringFrame {
  const safeH = Math.max(0, targetH);
  if (!state.initialized) {
    state.y = targetY;
    state.h = safeH;
    state.vy = 0;
    state.vh = 0;
    state.initialized = true;
    return {
      transform: `translate3d(0, ${targetY.toFixed(2)}px, 0) scale(1, 1)`,
      height: safeH,
      settled: true,
    };
  }

  const safeDt = Math.max(0.001, Math.min(0.05, dt));
  const safeSpeed = Math.max(0.5, Math.min(2.0, speed));
  const subSteps = Math.max(1, Math.ceil(safeDt / 0.004));
  const hStep = safeDt / subSteps;
  const stiffness = 460 * safeSpeed;
  const damping = 31 * Math.sqrt(safeSpeed);
  const dampFactor = Math.exp(-damping * hStep);

  for (let i = 0; i < subSteps; i++) {
    state.vy = (state.vy + (targetY - state.y) * stiffness * hStep) * dampFactor;
    state.y += state.vy * hStep;
    state.vh = (state.vh + (safeH - state.h) * stiffness * hStep) * dampFactor;
    state.h = Math.max(0, state.h + state.vh * hStep);
  }

  const settled =
    Math.abs(targetY - state.y) < 0.2 &&
    Math.abs(safeH - state.h) < 0.2 &&
    Math.abs(state.vy) < 1 &&
    Math.abs(state.vh) < 1;

  if (settled) {
    state.y = targetY;
    state.h = safeH;
    state.vy = 0;
    state.vh = 0;
    return {
      transform: `translate3d(0, ${targetY.toFixed(2)}px, 0) scale(1, 1)`,
      height: safeH,
      settled: true,
    };
  }

  const stretch = Math.min(0.18, Math.abs(state.vy) * 0.00022);
  const scaleY = 1 + stretch;
  const scaleX = 1 - stretch * 0.16;
  return {
    transform: `translate3d(0, ${state.y.toFixed(2)}px, 0) scale(${scaleX.toFixed(4)}, ${scaleY.toFixed(4)})`,
    height: state.h,
    settled: false,
  };
}

/**
 * Uniform-scale Liquid Glass opening frame (no X/Y text distortion).
 * Capsules morph smoothly from the origin (notch/dock/center) to the full 20px window.
 */
export function computeSettingsOpenFrame(
  origin: SettingsOrigin,
  p: number,
  w: number,
  h: number,
  isMaximized: boolean
): SettingsWindowFrame {
  const safeW = Math.max(1, w);
  const safeH = Math.max(1, h);
  const clamped = Math.max(0, Math.min(1, p));
  const overshoot = p > 1 ? Math.min(0.012, (p - 1) * 0.55) : 0;
  const scale = 0.93 + 0.07 * clamped + overshoot;

  const translateY =
    origin === "notch"
      ? -16 * (1 - clamped)
      : origin === "dock"
      ? 18 * (1 - clamped)
      : 12 * (1 - clamped);

  const opacity =
    clamped >= 1 ? 1 : clamped <= 0.14 ? 0 : Math.min(1, (clamped - 0.14) / 0.52);

  const from = getOriginCapsule(origin, safeW, safeH);
  const targetR = isMaximized ? 0 : TARGET_RADIUS;
  const rawX = from.x + (0 - from.x) * clamped;
  const rawW = from.w + (safeW - from.w) * clamped;
  const rawY = from.y + (0 - from.y) * clamped;
  const rawH = from.h + (safeH - from.h) * clamped;
  const capX = Math.max(0, Math.min(safeW, rawX));
  const capY = Math.max(0, Math.min(safeH, rawY));
  const capW = Math.max(0, Math.min(safeW - capX, rawW));
  const capH = Math.max(0, Math.min(safeH - capY, rawH));

  return {
    capsule: {
      x: capX,
      y: capY,
      w: capW,
      h: capH,
      radius: from.radius + (targetR - from.radius) * clamped,
    },
    scale,
    translateX: 0,
    translateY,
    opacity,
    clipPath: "none",
  };
}

/**
 * Dynamic Glass-Dock-style source-to-Settings morph frame.
 * Morphs the WebGL2 Liquid Glass slab and matching CSS clipPath directly from the
 * source panel's exact rectangle (Launchpad / Control Center / Notch) to the full window.
 */
export function computeSettingsMorphFrame(
  origin: SettingsOrigin,
  sourceCapsule: SettingsSourceCapsule | null,
  p: number,
  w: number,
  h: number,
  isMaximized: boolean
): SettingsWindowFrame {
  if (!sourceCapsule) {
    return computeSettingsOpenFrame(origin, p, w, h, isMaximized);
  }

  const safeW = Math.max(1, w);
  const safeH = Math.max(1, h);
  const pCap = Math.max(0, Math.min(1, p));
  const overshoot = p > 1 ? Math.min(0.012, (p - 1) * 0.28) : 0;
  const targetR = isMaximized ? 0 : TARGET_RADIUS;

  const capX = Math.max(0, Math.min(safeW, sourceCapsule.x + (0 - sourceCapsule.x) * pCap));
  const capY = Math.max(0, Math.min(safeH, sourceCapsule.y + (0 - sourceCapsule.y) * pCap));
  const rawW = sourceCapsule.w + (safeW - sourceCapsule.w) * pCap;
  const rawH = sourceCapsule.h + (safeH - sourceCapsule.h) * pCap;
  const capW = Math.max(1, Math.min(safeW - capX, rawW));
  const capH = Math.max(1, Math.min(safeH - capY, rawH));
  const capR = Math.max(0, sourceCapsule.radius + (targetR - sourceCapsule.radius) * pCap);
  const srcFillet = sourceCapsule.topFillet ?? 0;
  const topFillet = srcFillet > 0.01 ? srcFillet * Math.max(0, 1 - pCap * 2.2) : 0;

  const scale = 0.94 + 0.06 * pCap + overshoot;
  const srcCenterX = capX + capW * 0.5;
  const srcCenterY = capY + capH * 0.5;
  const translateX = (srcCenterX - safeW * 0.5) * (1 - pCap) * 0.35;
  const translateY = (srcCenterY - safeH * 0.5) * (1 - pCap) * 0.35;

  const opacity =
    pCap >= 1 ? 1 : pCap <= 0.16 ? 0 : Math.min(1, (pCap - 0.16) / 0.56);

  const rightInset = Math.max(0, safeW - (capX + capW));
  const bottomInset = Math.max(0, safeH - (capY + capH));
  const clipPath =
    pCap >= 0.996
      ? "none"
      : `inset(${capY.toFixed(1)}px ${rightInset.toFixed(1)}px ${bottomInset.toFixed(1)}px ${capX.toFixed(1)}px round ${capR.toFixed(1)}px)`;

  return {
    capsule: {
      x: capX,
      y: capY,
      w: capW,
      h: capH,
      radius: capR,
      ...(topFillet > 0.05 ? { topFillet } : {}),
    },
    scale,
    translateX,
    translateY,
    opacity,
    clipPath,
  };
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/**
 * Smooth 170ms retracting dissolve frame for closing the Settings Studio window.
 */
export function computeSettingsCloseFrame(
  progress: number,
  w: number,
  h: number,
  isMaximized: boolean
): SettingsWindowFrame {
  const safeW = Math.max(1, w);
  const safeH = Math.max(1, h);
  const t = Math.max(0, Math.min(1, progress));
  const ease = easeInOutCubic(t);
  const scale = 1 - 0.045 * ease;
  const translateY = 10 * ease;
  const opacity = 1 - ease;
  const capW = safeW * scale;
  const capH = safeH * scale;
  const capX = (safeW - capW) * 0.5;
  const capY = (safeH - capH) * 0.5 + translateY * 0.5;
  const radius = isMaximized ? 0 : TARGET_RADIUS + (CLOSE_END_RADIUS - TARGET_RADIUS) * ease;

  return {
    capsule: {
      x: capX,
      y: capY,
      w: capW,
      h: capH,
      radius,
    },
    scale,
    translateY,
    opacity,
  };
}
