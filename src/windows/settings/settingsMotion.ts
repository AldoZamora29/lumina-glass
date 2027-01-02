import type { GlassCapsule } from "../../engine/LiquidGlassCanvas";
import { getOriginCapsule, type SettingsOrigin } from "./types";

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
  translateY: number;
  opacity: number;
}

const TARGET_RADIUS = 20;
const CLOSE_END_RADIUS = 26;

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
    translateY,
    opacity,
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
