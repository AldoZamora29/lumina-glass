import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";

export type SliderDeformAxis = "horizontal" | "vertical";
export type SliderImpulseSource = "drag" | "click" | "wheel" | "key" | "external";
export type SliderFillFollowMode = "drag" | "spring" | "direct";

export interface UseSliderLiquidDeformOptions {
  axis: SliderDeformAxis;
  value: number; // normalized 0..1 (clamped cleanly if out of range)
  isDragging?: boolean;
  directFollow?: boolean; // true during passive media playback: snap cleanly without spring bounce
  disabled?: boolean;
  intensity?: number;
}

export interface UseSliderLiquidDeformResult {
  fillRef: RefObject<HTMLDivElement | null>;
  trackDeformRef: RefObject<HTMLDivElement | null>;
  thumbRef: RefObject<HTMLDivElement | null>;
  pulseImpulse: (deltaNormalized: number, source: SliderImpulseSource) => void;
  pulseEdge: (direction: -1 | 1) => void;
}

export const LIQUID_SPRING_K = 290;
export const LIQUID_SPRING_C = 17.5;
export const LIQUID_FILL_DRAG_OMEGA = 46;
export const LIQUID_FILL_SPRING_K = 310;
export const LIQUID_FILL_SPRING_C = 29;
export const LIQUID_MAX_SUBSTEP_SEC = 0.004;
const LIQUID_MAX_FRAME_DT_SEC = 0.05;

export interface LiquidFillSpringResult {
  value: number;
  velocity: number;
  settled: boolean;
}

export interface LiquidSpringState {
  stretch: number;
  stretchVel: number;
  bulge: number;
  bulgeVel: number;
  edge: number;
  edgeVel: number;
  skew: number;
  skewVel: number;
  glow: number;
  glowVel: number;
}

export function createLiquidSpringState(): LiquidSpringState {
  return {
    stretch: 0,
    stretchVel: 0,
    bulge: 0,
    bulgeVel: 0,
    edge: 0,
    edgeVel: 0,
    skew: 0,
    skewVel: 0,
    glow: 0,
    glowVel: 0,
  };
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function normalizeUnit(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return clamp(v, 0, 1);
}

/**
 * Advances the normalized slider fill (0..1) using sub-stepped spring physics
 * (dt <= 4ms) so 60/120/144/165/240Hz displays feel identical.
 * Pure helper exported for deterministic unit testing.
 */
export function stepLiquidFillSpring(
  current: number,
  velocity: number,
  target: number,
  dtSec: number,
  mode: SliderFillFollowMode
): LiquidFillSpringResult {
  const safeTarget = normalizeUnit(target);
  const safeCurrent = Number.isFinite(current) ? current : safeTarget;
  const safeVelocity = Number.isFinite(velocity) ? velocity : 0;

  if (mode === "direct") {
    return { value: safeTarget, velocity: 0, settled: true };
  }

  const totalDt = clamp(Number.isFinite(dtSec) ? dtSec : 0, 0, LIQUID_MAX_FRAME_DT_SEC);
  if (totalDt === 0) {
    const settled =
      Math.abs(safeTarget - safeCurrent) < 0.00025 && Math.abs(safeVelocity) < 0.002;
    return settled
      ? { value: safeTarget, velocity: 0, settled: true }
      : { value: safeCurrent, velocity: safeVelocity, settled: false };
  }

  const k =
    mode === "drag"
      ? LIQUID_FILL_DRAG_OMEGA * LIQUID_FILL_DRAG_OMEGA
      : LIQUID_FILL_SPRING_K;
  const c = mode === "drag" ? 2 * LIQUID_FILL_DRAG_OMEGA : LIQUID_FILL_SPRING_C;

  const steps = Math.max(1, Math.ceil(totalDt / LIQUID_MAX_SUBSTEP_SEC));
  const h = totalDt / steps;

  let x = safeCurrent;
  let v = safeVelocity;

  for (let i = 0; i < steps; i++) {
    const acc = k * (safeTarget - x) - c * v;
    v += acc * h;
    x += v * h;
  }

  const settled =
    Math.abs(safeTarget - x) < 0.00025 && Math.abs(v) < 0.002;

  if (settled) {
    return { value: safeTarget, velocity: 0, settled: true };
  }

  return {
    value: x,
    velocity: v,
    settled: false,
  };
}

const SOURCE_GAIN: Record<SliderImpulseSource, number> = {
  drag: 0.9,
  click: 1.35,
  wheel: 1.15,
  key: 1.05,
  external: 0.85,
};

/**
 * Applies a velocity/displacement impulse into the liquid deformation state.
 * Pure helper exported for deterministic unit testing.
 */
export function applyLiquidImpulse(
  state: LiquidSpringState,
  deltaNormalized: number,
  source: SliderImpulseSource,
  intensity = 1
): LiquidSpringState {
  if (!Number.isFinite(deltaNormalized) || Math.abs(deltaNormalized) < 1e-4) {
    return state;
  }
  const safeIntensity = clamp(Number.isFinite(intensity) ? intensity : 1, 0, 2.5);
  if (safeIntensity <= 0) return state;

  const gain = SOURCE_GAIN[source] ?? 1;
  const clampedDelta = clamp(deltaNormalized, -0.6, 0.6);
  const mag = Math.abs(clampedDelta);
  const sign = clampedDelta >= 0 ? 1 : -1;

  // Volume-preserving axial stretch + subtle crest bulge (zero diagonal skew)
  const stretchImpulse = mag * 1.45 * gain * safeIntensity * sign;
  const bulgeImpulse = mag * 1.2 * gain * safeIntensity;
  const glowBump = clamp(mag * 1.9 * gain * safeIntensity, 0.14, 1);

  return {
    stretch: clamp(state.stretch + stretchImpulse * 0.032, -0.14, 0.16),
    stretchVel: clamp(state.stretchVel + stretchImpulse * 1.35, -4.5, 4.5),
    bulge: clamp(state.bulge + bulgeImpulse * 0.038, -0.12, 0.22),
    bulgeVel: clamp(state.bulgeVel + bulgeImpulse * 1.35, -4.5, 4.5),
    edge: state.edge,
    edgeVel: state.edgeVel,
    skew: 0,
    skewVel: 0,
    glow: clamp(Math.max(state.glow, glowBump), 0, 1),
    glowVel: Math.max(state.glowVel, glowBump * 0.6),
  };
}

/**
 * Applies a tactile boundary recoil impulse when hitting 0 or 100%.
 * Pure helper exported for deterministic unit testing.
 */
export function applyLiquidEdgeBump(
  state: LiquidSpringState,
  direction: -1 | 1,
  intensity = 1
): LiquidSpringState {
  const safeIntensity = clamp(Number.isFinite(intensity) ? intensity : 1, 0, 2.5);
  if (safeIntensity <= 0) return state;

  const dir = direction >= 0 ? 1 : -1;
  return {
    stretch: clamp(state.stretch - 0.026 * safeIntensity, -0.16, 0.16),
    stretchVel: clamp(state.stretchVel - 0.85 * safeIntensity, -4.5, 4.5),
    bulge: clamp(state.bulge + 0.045 * safeIntensity, -0.12, 0.24),
    bulgeVel: clamp(state.bulgeVel + 1.25 * safeIntensity, -4.5, 4.5),
    edge: clamp(state.edge + dir * 2.2 * safeIntensity, -8, 8),
    edgeVel: clamp(state.edgeVel + dir * 72 * safeIntensity, -180, 180),
    skew: 0,
    skewVel: 0,
    glow: clamp(Math.max(state.glow, 0.85 * safeIntensity), 0, 1),
    glowVel: state.glowVel,
  };
}

function stepOscillator(
  x: number,
  v: number,
  h: number,
  k: number,
  c: number
): [number, number] {
  const acc = -k * x - c * v;
  const nextV = v + acc * h;
  const nextX = x + nextV * h;
  return [nextX, nextV];
}

/**
 * Advances the underdamped liquid spring using fixed sub-steps (dt <= 4ms).
 * Pure helper exported for deterministic unit testing.
 */
export function stepLiquidSpring(
  state: LiquidSpringState,
  dtSec: number,
  k = LIQUID_SPRING_K,
  c = LIQUID_SPRING_C
): { state: LiquidSpringState; settled: boolean } {
  const totalDt = clamp(Number.isFinite(dtSec) ? dtSec : 0, 0, LIQUID_MAX_FRAME_DT_SEC);
  if (totalDt === 0) {
    const isSettled =
      Math.abs(state.stretch) < 0.0008 &&
      Math.abs(state.stretchVel) < 0.004 &&
      Math.abs(state.bulge) < 0.0008 &&
      Math.abs(state.bulgeVel) < 0.004 &&
      Math.abs(state.edge) < 0.04 &&
      Math.abs(state.edgeVel) < 0.25 &&
      state.glow < 0.005;
    return { state, settled: isSettled };
  }

  let { stretch, stretchVel, bulge, bulgeVel, edge, edgeVel, glow, glowVel } = state;

  const steps = Math.max(1, Math.ceil(totalDt / LIQUID_MAX_SUBSTEP_SEC));
  const h = totalDt / steps;

  for (let i = 0; i < steps; i++) {
    [stretch, stretchVel] = stepOscillator(stretch, stretchVel, h, k, c);
    [bulge, bulgeVel] = stepOscillator(bulge, bulgeVel, h, k * 0.92, c * 0.96);
    [edge, edgeVel] = stepOscillator(edge, edgeVel, h, k * 1.15, c * 1.05);
    // Exponential glow decay keeps specular sheen smooth and non-negative
    glow = Math.max(0, glow * Math.exp(-h * 7.2) + glowVel * h * 0.05);
    glowVel *= Math.exp(-h * 14);
  }

  glow = clamp(glow, 0, 1);

  const settled =
    Math.abs(stretch) < 0.0008 &&
    Math.abs(stretchVel) < 0.004 &&
    Math.abs(bulge) < 0.0008 &&
    Math.abs(bulgeVel) < 0.004 &&
    Math.abs(edge) < 0.04 &&
    Math.abs(edgeVel) < 0.25 &&
    glow < 0.005;

  if (settled) {
    return { state: createLiquidSpringState(), settled: true };
  }

  return {
    state: {
      stretch,
      stretchVel,
      bulge,
      bulgeVel,
      edge,
      edgeVel,
      skew: 0,
      skewVel: 0,
      glow,
      glowVel,
    },
    settled: false,
  };
}

function applyFillVar(
  fillEl: HTMLDivElement | null,
  trackEl: HTMLDivElement | null,
  thumbEl: HTMLDivElement | null,
  fillValue: number
): void {
  const formatted = clamp(Number.isFinite(fillValue) ? fillValue : 0, 0, 1).toFixed(4);
  if (fillEl) {
    fillEl.style.setProperty("--slider-fill", formatted);
  }
  if (trackEl) {
    trackEl.style.setProperty("--slider-fill", formatted);
  }
  if (thumbEl) {
    thumbEl.style.setProperty("--slider-fill", formatted);
  }
}

function applyRestDeformVars(
  fillEl: HTMLDivElement | null,
  trackEl: HTMLDivElement | null,
  thumbEl: HTMLDivElement | null
): void {
  if (fillEl) {
    fillEl.style.setProperty("--slider-track-sx", "1");
    fillEl.style.setProperty("--slider-track-sy", "1");
    fillEl.style.setProperty("--slider-edge-x", "0px");
    fillEl.style.setProperty("--slider-edge-y", "0px");
    fillEl.style.setProperty("--slider-meniscus-scale", "1");
    fillEl.style.setProperty("--slider-meniscus-glow", "0");
    fillEl.style.setProperty("--slider-bulge", "0");
    fillEl.style.setProperty("--slider-glow", "0");
  }
  if (trackEl) {
    trackEl.style.setProperty("--slider-track-sx", "1");
    trackEl.style.setProperty("--slider-track-sy", "1");
    trackEl.style.setProperty("--slider-edge-x", "0px");
    trackEl.style.setProperty("--slider-edge-y", "0px");
    trackEl.style.setProperty("--slider-glow", "0");
  }
  if (thumbEl) {
    thumbEl.style.setProperty("--slider-meniscus-scale", "1");
    thumbEl.style.setProperty("--slider-meniscus-glow", "0");
    thumbEl.style.setProperty("--slider-glow", "0");
  }
}

function applyStateVars(
  fillEl: HTMLDivElement | null,
  trackEl: HTMLDivElement | null,
  thumbEl: HTMLDivElement | null,
  fillValue: number,
  fillVel: number,
  state: LiquidSpringState,
  axis: SliderDeformAxis
): void {
  applyFillVar(fillEl, trackEl, thumbEl, fillValue);

  const isHorizontal = axis === "horizontal";
  const edgeX = isHorizontal ? state.edge : 0;
  const edgeY = isHorizontal ? 0 : -state.edge;

  const speedNorm = clamp(Math.abs(fillVel) * 0.32, 0, 1);
  const meniscusGlow = clamp(Math.max(state.glow, speedNorm), 0, 1);
  const meniscusScale = clamp(1 + meniscusGlow * 0.85 + Math.abs(state.bulge) * 1.4, 1, 2.2);

  // Subtle volume-preserving track stretch clamped to +/- 3.2% max
  const rawAxisStretch = clamp(
    state.stretch * 0.35 + speedNorm * 0.018 + Math.abs(state.edge) * 0.004,
    -0.032,
    0.032
  );
  const rawCrossStretch = clamp(
    -rawAxisStretch * 0.65 + state.bulge * 0.08,
    -0.025,
    0.025
  );

  const trackSx = isHorizontal ? 1 + rawAxisStretch : 1 + rawCrossStretch;
  const trackSy = isHorizontal ? 1 + rawCrossStretch : 1 + rawAxisStretch;

  if (fillEl) {
    fillEl.style.setProperty("--slider-track-sx", trackSx.toFixed(4));
    fillEl.style.setProperty("--slider-track-sy", trackSy.toFixed(4));
    fillEl.style.setProperty("--slider-edge-x", `${edgeX.toFixed(2)}px`);
    fillEl.style.setProperty("--slider-edge-y", `${edgeY.toFixed(2)}px`);
    fillEl.style.setProperty("--slider-meniscus-scale", meniscusScale.toFixed(4));
    fillEl.style.setProperty("--slider-meniscus-glow", meniscusGlow.toFixed(3));
    fillEl.style.setProperty("--slider-bulge", state.bulge.toFixed(4));
    fillEl.style.setProperty("--slider-glow", meniscusGlow.toFixed(3));
  }

  if (trackEl) {
    trackEl.style.setProperty("--slider-track-sx", trackSx.toFixed(4));
    trackEl.style.setProperty("--slider-track-sy", trackSy.toFixed(4));
    trackEl.style.setProperty("--slider-edge-x", `${(edgeX * 0.65).toFixed(2)}px`);
    trackEl.style.setProperty("--slider-edge-y", `${(edgeY * 0.65).toFixed(2)}px`);
    trackEl.style.setProperty("--slider-glow", meniscusGlow.toFixed(3));
  }

  if (thumbEl) {
    thumbEl.style.setProperty("--slider-meniscus-scale", meniscusScale.toFixed(4));
    thumbEl.style.setProperty("--slider-meniscus-glow", meniscusGlow.toFixed(3));
    thumbEl.style.setProperty("--slider-glow", meniscusGlow.toFixed(3));
  }
}

export function useSliderLiquidDeform({
  axis,
  value,
  isDragging = false,
  directFollow = false,
  disabled = false,
  intensity = 1,
}: UseSliderLiquidDeformOptions): UseSliderLiquidDeformResult {
  const fillRef = useRef<HTMLDivElement | null>(null);
  const trackDeformRef = useRef<HTMLDivElement | null>(null);
  const thumbRef = useRef<HTMLDivElement | null>(null);

  const initialTarget = normalizeUnit(value);
  const initializedRef = useRef<boolean>(false);
  const fillValueRef = useRef<number>(initialTarget);
  const fillVelRef = useRef<number>(0);
  const targetFillRef = useRef<number>(initialTarget);

  const stateRef = useRef<LiquidSpringState>(createLiquidSpringState());
  const rafIdRef = useRef<number | null>(null);
  const lastFrameMsRef = useRef<number>(0);
  const reducedMotionRef = useRef<boolean>(false);

  const axisRef = useRef(axis);
  axisRef.current = axis;
  const isDraggingRef = useRef(isDragging);
  isDraggingRef.current = isDragging;
  const directFollowRef = useRef(directFollow);
  directFollowRef.current = directFollow;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const intensityRef = useRef(intensity);
  intensityRef.current = intensity;

  const stopLoop = useCallback(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  const startLoop = useCallback(() => {
    if (rafIdRef.current !== null || reducedMotionRef.current) return;
    lastFrameMsRef.current =
      typeof performance !== "undefined" ? performance.now() : Date.now();

    const tick = (nowMs: number) => {
      const dtSec = Math.max(0.001, (nowMs - lastFrameMsRef.current) / 1000);
      lastFrameMsRef.current = nowMs;

      const mode: SliderFillFollowMode = disabledRef.current
        ? "direct"
        : isDraggingRef.current
        ? "drag"
        : directFollowRef.current
        ? "direct"
        : "spring";

      const fillStep = stepLiquidFillSpring(
        fillValueRef.current,
        fillVelRef.current,
        targetFillRef.current,
        dtSec,
        mode
      );
      fillValueRef.current = fillStep.value;
      fillVelRef.current = fillStep.velocity;

      const { state: nextDeform, settled: deformSettled } = stepLiquidSpring(
        stateRef.current,
        dtSec
      );
      stateRef.current = nextDeform;

      if (fillStep.settled && deformSettled) {
        applyFillVar(
          fillRef.current,
          trackDeformRef.current,
          thumbRef.current,
          fillValueRef.current
        );
        applyRestDeformVars(
          fillRef.current,
          trackDeformRef.current,
          thumbRef.current
        );
        rafIdRef.current = null;
        return;
      }

      applyStateVars(
        fillRef.current,
        trackDeformRef.current,
        thumbRef.current,
        fillValueRef.current,
        fillVelRef.current,
        nextDeform,
        axisRef.current
      );
      rafIdRef.current = requestAnimationFrame(tick);
    };

    rafIdRef.current = requestAnimationFrame(tick);
  }, []);

  // Apply initial --slider-fill synchronously on mount so sliders never flash at 0%
  useLayoutEffect(() => {
    const safeTarget = normalizeUnit(value);
    targetFillRef.current = safeTarget;

    if (!initializedRef.current) {
      initializedRef.current = true;
      fillValueRef.current = safeTarget;
      fillVelRef.current = 0;
      if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
        reducedMotionRef.current = window.matchMedia(
          "(prefers-reduced-motion: reduce)"
        ).matches;
      }
      applyFillVar(fillRef.current, trackDeformRef.current, thumbRef.current, safeTarget);
      applyRestDeformVars(fillRef.current, trackDeformRef.current, thumbRef.current);
      return;
    }

    if (disabled || reducedMotionRef.current || (directFollow && !isDragging)) {
      fillValueRef.current = safeTarget;
      fillVelRef.current = 0;
      applyFillVar(fillRef.current, trackDeformRef.current, thumbRef.current, safeTarget);
      if (disabled || reducedMotionRef.current) {
        stopLoop();
        stateRef.current = createLiquidSpringState();
        applyRestDeformVars(fillRef.current, trackDeformRef.current, thumbRef.current);
      }
      return;
    }

    const delta = Math.abs(safeTarget - fillValueRef.current);
    if (delta > 0.00025 || Math.abs(fillVelRef.current) > 0.002) {
      startLoop();
    }
  }, [value, isDragging, directFollow, disabled, startLoop, stopLoop]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotionRef.current = mq.matches;
    if (mq.matches) {
      stopLoop();
      fillValueRef.current = targetFillRef.current;
      fillVelRef.current = 0;
      stateRef.current = createLiquidSpringState();
      applyFillVar(
        fillRef.current,
        trackDeformRef.current,
        thumbRef.current,
        targetFillRef.current
      );
      applyRestDeformVars(fillRef.current, trackDeformRef.current, thumbRef.current);
    }
    const onChange = (e: MediaQueryListEvent) => {
      reducedMotionRef.current = e.matches;
      if (e.matches) {
        stopLoop();
        fillValueRef.current = targetFillRef.current;
        fillVelRef.current = 0;
        stateRef.current = createLiquidSpringState();
        applyFillVar(
          fillRef.current,
          trackDeformRef.current,
          thumbRef.current,
          targetFillRef.current
        );
        applyRestDeformVars(fillRef.current, trackDeformRef.current, thumbRef.current);
      }
    };
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    return undefined;
  }, [stopLoop]);

  useEffect(() => {
    return () => {
      stopLoop();
    };
  }, [stopLoop]);

  const pulseImpulse = useCallback(
    (deltaNormalized: number, source: SliderImpulseSource) => {
      if (disabledRef.current || reducedMotionRef.current) return;
      stateRef.current = applyLiquidImpulse(
        stateRef.current,
        deltaNormalized,
        source,
        intensityRef.current
      );
      applyStateVars(
        fillRef.current,
        trackDeformRef.current,
        thumbRef.current,
        fillValueRef.current,
        fillVelRef.current,
        stateRef.current,
        axisRef.current
      );
      startLoop();
    },
    [startLoop]
  );

  const pulseEdge = useCallback(
    (direction: -1 | 1) => {
      if (disabledRef.current || reducedMotionRef.current) return;
      stateRef.current = applyLiquidEdgeBump(
        stateRef.current,
        direction,
        intensityRef.current
      );
      applyStateVars(
        fillRef.current,
        trackDeformRef.current,
        thumbRef.current,
        fillValueRef.current,
        fillVelRef.current,
        stateRef.current,
        axisRef.current
      );
      startLoop();
    },
    [startLoop]
  );

  return {
    fillRef,
    trackDeformRef,
    thumbRef,
    pulseImpulse,
    pulseEdge,
  };
}
