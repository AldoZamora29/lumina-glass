import { useCallback, useEffect, useRef, type RefObject } from "react";

export type SliderDeformAxis = "horizontal" | "vertical";
export type SliderImpulseSource = "drag" | "click" | "wheel" | "key" | "external";

export interface UseSliderLiquidDeformOptions {
  axis: SliderDeformAxis;
  value: number;
  disabled?: boolean;
  intensity?: number;
}

export interface UseSliderLiquidDeformResult {
  fillRef: RefObject<HTMLDivElement | null>;
  trackDeformRef: RefObject<HTMLDivElement | null>;
  pulseImpulse: (deltaNormalized: number, source: SliderImpulseSource) => void;
  pulseEdge: (direction: -1 | 1) => void;
}

export const LIQUID_SPRING_K = 290;
export const LIQUID_SPRING_C = 17.5;
export const LIQUID_MAX_SUBSTEP_SEC = 0.004;
const LIQUID_MAX_FRAME_DT_SEC = 0.05;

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

  // Elastic axial elongation along motion direction, slight volume-preserving bulge
  const stretchImpulse = mag * 1.45 * gain * safeIntensity * sign;
  const bulgeImpulse = mag * 1.2 * gain * safeIntensity;
  const skewImpulse = clampedDelta * 26 * gain * safeIntensity;
  const glowBump = clamp(mag * 1.9 * gain * safeIntensity, 0.14, 1);

  return {
    stretch: clamp(state.stretch + stretchImpulse * 0.032, -0.14, 0.16),
    stretchVel: clamp(state.stretchVel + stretchImpulse * 1.35, -4.5, 4.5),
    bulge: clamp(state.bulge + bulgeImpulse * 0.038, -0.12, 0.22),
    bulgeVel: clamp(state.bulgeVel + bulgeImpulse * 1.35, -4.5, 4.5),
    edge: state.edge,
    edgeVel: state.edgeVel,
    skew: clamp(state.skew + skewImpulse * 0.04, -3.5, 3.5),
    skewVel: clamp(state.skewVel + skewImpulse * 0.85, -36, 36),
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
    skew: state.skew,
    skewVel: state.skewVel,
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
      Math.abs(state.skew) < 0.02 &&
      Math.abs(state.skewVel) < 0.12 &&
      state.glow < 0.005;
    return { state, settled: isSettled };
  }

  let {
    stretch,
    stretchVel,
    bulge,
    bulgeVel,
    edge,
    edgeVel,
    skew,
    skewVel,
    glow,
    glowVel,
  } = state;

  const steps = Math.max(1, Math.ceil(totalDt / LIQUID_MAX_SUBSTEP_SEC));
  const h = totalDt / steps;

  for (let i = 0; i < steps; i++) {
    [stretch, stretchVel] = stepOscillator(stretch, stretchVel, h, k, c);
    [bulge, bulgeVel] = stepOscillator(bulge, bulgeVel, h, k * 0.92, c * 0.96);
    [edge, edgeVel] = stepOscillator(edge, edgeVel, h, k * 1.15, c * 1.05);
    [skew, skewVel] = stepOscillator(skew, skewVel, h, k * 1.02, c * 1.02);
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
    Math.abs(skew) < 0.02 &&
    Math.abs(skewVel) < 0.12 &&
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
      skew,
      skewVel,
      glow,
      glowVel,
    },
    settled: false,
  };
}

function applyRestVars(
  fillEl: HTMLDivElement | null,
  trackEl: HTMLDivElement | null
): void {
  if (fillEl) {
    fillEl.style.setProperty("--slider-stretch-x", "1");
    fillEl.style.setProperty("--slider-stretch-y", "1");
    fillEl.style.setProperty("--slider-skew", "0deg");
    fillEl.style.setProperty("--slider-edge-x", "0px");
    fillEl.style.setProperty("--slider-edge-y", "0px");
    fillEl.style.setProperty("--slider-glow", "0");
    fillEl.style.setProperty("--slider-bulge", "0");
  }
  if (trackEl) {
    trackEl.style.setProperty("--slider-stretch-x", "1");
    trackEl.style.setProperty("--slider-stretch-y", "1");
    trackEl.style.setProperty("--slider-edge-x", "0px");
    trackEl.style.setProperty("--slider-edge-y", "0px");
    trackEl.style.setProperty("--slider-glow", "0");
  }
}

function applyStateVars(
  fillEl: HTMLDivElement | null,
  trackEl: HTMLDivElement | null,
  state: LiquidSpringState,
  axis: SliderDeformAxis
): void {
  const isHorizontal = axis === "horizontal";
  const primaryScale = clamp(1 + state.stretch, 0.88, 1.14);
  const crossScale = clamp(1 - state.stretch * 0.34 + state.bulge * 0.24, 0.9, 1.12);

  const sx = isHorizontal ? primaryScale : crossScale;
  const sy = isHorizontal ? crossScale : primaryScale;
  const edgeX = isHorizontal ? state.edge : 0;
  const edgeY = isHorizontal ? 0 : -state.edge;

  if (fillEl) {
    fillEl.style.setProperty("--slider-stretch-x", sx.toFixed(4));
    fillEl.style.setProperty("--slider-stretch-y", sy.toFixed(4));
    fillEl.style.setProperty("--slider-skew", `${state.skew.toFixed(3)}deg`);
    fillEl.style.setProperty("--slider-edge-x", `${edgeX.toFixed(2)}px`);
    fillEl.style.setProperty("--slider-edge-y", `${edgeY.toFixed(2)}px`);
    fillEl.style.setProperty("--slider-glow", state.glow.toFixed(3));
    fillEl.style.setProperty("--slider-bulge", state.bulge.toFixed(4));
  }

  if (trackEl) {
    const trackSx = isHorizontal
      ? clamp(1 + state.stretch * 0.14 + Math.abs(state.edge) * 0.008, 0.96, 1.05)
      : clamp(1 - state.stretch * 0.08 + state.bulge * 0.14, 0.96, 1.05);
    const trackSy = isHorizontal
      ? clamp(1 - state.stretch * 0.08 + state.bulge * 0.18, 0.96, 1.06)
      : clamp(1 + state.stretch * 0.12 + Math.abs(state.edge) * 0.006, 0.96, 1.04);
    trackEl.style.setProperty("--slider-stretch-x", trackSx.toFixed(4));
    trackEl.style.setProperty("--slider-stretch-y", trackSy.toFixed(4));
    trackEl.style.setProperty("--slider-edge-x", `${(edgeX * 0.65).toFixed(2)}px`);
    trackEl.style.setProperty("--slider-edge-y", `${(edgeY * 0.65).toFixed(2)}px`);
    trackEl.style.setProperty("--slider-glow", state.glow.toFixed(3));
  }
}

export function useSliderLiquidDeform({
  axis,
  value: _value,
  disabled = false,
  intensity = 1,
}: UseSliderLiquidDeformOptions): UseSliderLiquidDeformResult {
  const fillRef = useRef<HTMLDivElement | null>(null);
  const trackDeformRef = useRef<HTMLDivElement | null>(null);

  const stateRef = useRef<LiquidSpringState>(createLiquidSpringState());
  const rafIdRef = useRef<number | null>(null);
  const lastFrameMsRef = useRef<number>(0);
  const reducedMotionRef = useRef<boolean>(false);

  const axisRef = useRef(axis);
  axisRef.current = axis;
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

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotionRef.current = mq.matches;
    if (mq.matches) {
      stopLoop();
      stateRef.current = createLiquidSpringState();
      applyRestVars(fillRef.current, trackDeformRef.current);
    }
    const onChange = (e: MediaQueryListEvent) => {
      reducedMotionRef.current = e.matches;
      if (e.matches) {
        stopLoop();
        stateRef.current = createLiquidSpringState();
        applyRestVars(fillRef.current, trackDeformRef.current);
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

  const startLoop = useCallback(() => {
    if (rafIdRef.current !== null || reducedMotionRef.current) return;
    lastFrameMsRef.current =
      typeof performance !== "undefined" ? performance.now() : Date.now();

    const tick = (nowMs: number) => {
      const dtSec = Math.max(0.001, (nowMs - lastFrameMsRef.current) / 1000);
      lastFrameMsRef.current = nowMs;

      const { state: next, settled } = stepLiquidSpring(stateRef.current, dtSec);
      stateRef.current = next;

      if (settled) {
        applyRestVars(fillRef.current, trackDeformRef.current);
        rafIdRef.current = null;
        return;
      }

      applyStateVars(fillRef.current, trackDeformRef.current, next, axisRef.current);
      rafIdRef.current = requestAnimationFrame(tick);
    };

    rafIdRef.current = requestAnimationFrame(tick);
  }, []);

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
    pulseImpulse,
    pulseEdge,
  };
}
