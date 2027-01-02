import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type DependencyList,
  type RefObject,
} from "react";
import {
  resolveLiquidUiIntensity,
  type NotchLiquidUiStyle,
} from "../shared/settings";

export const PILL_SPRING_K = 420;
export const PILL_SPRING_C = 28;
export const PILL_MAX_SUBSTEP_SEC = 0.004;
const PILL_MAX_FRAME_DT_SEC = 0.05;

export interface LiquidPillTarget {
  left: number;
  width: number;
  ready: boolean;
}

export interface LiquidPillSpringState {
  left: number;
  leftVel: number;
  width: number;
  widthVel: number;
  glow: number;
}

export interface LiquidPillStepResult {
  state: LiquidPillSpringState;
  tx: number;
  scaleX: number;
  scaleY: number;
  glow: number;
  settled: boolean;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function createLiquidPillState(
  left: number,
  width: number
): LiquidPillSpringState {
  return {
    left: Number.isFinite(left) ? left : 0,
    leftVel: 0,
    width: Number.isFinite(width) && width > 0 ? width : 1,
    widthVel: 0,
    glow: 0,
  };
}

/**
 * Pure sub-stepped spring step (dt <= 4ms) so 60/120/144/165/240Hz monitors feel identical.
 * Never animates `left`/`width` layout properties inside rAF: emits GPU `translate3d` +
 * `scaleX`/`scaleY` relative to `refWidth` (center origin) with velocity-proportional
 * liquid stretch/squash and subtle settling glow.
 */
export function stepLiquidPillSpring(
  state: LiquidPillSpringState,
  targetLeft: number,
  targetWidth: number,
  refWidth: number,
  dtSec: number,
  intensity = 1,
  k = PILL_SPRING_K,
  c = PILL_SPRING_C
): LiquidPillStepResult {
  const safeTargetLeft = Number.isFinite(targetLeft) ? targetLeft : state.left;
  const safeTargetWidth =
    Number.isFinite(targetWidth) && targetWidth > 0 ? targetWidth : state.width;
  const safeRefWidth = Math.max(1, Number.isFinite(refWidth) ? refWidth : safeTargetWidth);
  const safeIntensity = clamp(Number.isFinite(intensity) ? intensity : 1, 0, 1.5);

  if (safeIntensity <= 0.001) {
    const snapped = createLiquidPillState(safeTargetLeft, safeTargetWidth);
    const tx = safeTargetLeft + safeTargetWidth * 0.5 - safeRefWidth * 0.5;
    return {
      state: snapped,
      tx,
      scaleX: safeTargetWidth / safeRefWidth,
      scaleY: 1,
      glow: 0,
      settled: true,
    };
  }

  const totalDt = clamp(Number.isFinite(dtSec) ? dtSec : 0, 0, PILL_MAX_FRAME_DT_SEC);
  let { left, leftVel, width, widthVel, glow } = state;

  if (totalDt > 0) {
    const steps = Math.max(1, Math.ceil(totalDt / PILL_MAX_SUBSTEP_SEC));
    const h = totalDt / steps;
    const widthK = k * 0.94;
    const widthC = c * 1.06;

    for (let i = 0; i < steps; i++) {
      const aL = k * (safeTargetLeft - left) - c * leftVel;
      leftVel += aL * h;
      left += leftVel * h;

      const aW = widthK * (safeTargetWidth - width) - widthC * widthVel;
      widthVel += aW * h;
      width = Math.max(4, width + widthVel * h);

      const speedNorm = clamp(Math.abs(leftVel) / 760, 0, 1);
      glow = Math.max(glow * Math.exp(-h * 8.5), speedNorm * safeIntensity);
    }
  }

  const settled =
    Math.abs(safeTargetLeft - left) < 0.12 &&
    Math.abs(leftVel) < 1.2 &&
    Math.abs(safeTargetWidth - width) < 0.12 &&
    Math.abs(widthVel) < 1.2 &&
    glow < 0.015;

  if (settled) {
    const rest = createLiquidPillState(safeTargetLeft, safeTargetWidth);
    return {
      state: rest,
      tx: safeTargetLeft + safeTargetWidth * 0.5 - safeRefWidth * 0.5,
      scaleX: safeTargetWidth / safeRefWidth,
      scaleY: 1,
      glow: 0,
      settled: true,
    };
  }

  const speedNorm = clamp(Math.abs(leftVel) / 850, 0, 1.35);
  const stretchX = 1 + clamp(speedNorm * 0.24 * safeIntensity, 0, 0.28);
  const squashY = 1 - clamp(speedNorm * 0.14 * safeIntensity, 0, 0.15);

  const tx = left + width * 0.5 - safeRefWidth * 0.5;
  const scaleX = (width / safeRefWidth) * stretchX;

  return {
    state: { left, leftVel, width, widthVel, glow: clamp(glow, 0, 1) },
    tx,
    scaleX,
    scaleY: squashY,
    glow: clamp(glow, 0, 1),
    settled: false,
  };
}

function applyPillTransform(
  el: HTMLSpanElement | null,
  tx: number,
  scaleX: number,
  scaleY: number,
  glow: number
): void {
  if (!el) return;
  el.style.transform = `translate3d(${tx.toFixed(2)}px, 0, 0) scaleX(${scaleX.toFixed(4)}) scaleY(${scaleY.toFixed(4)})`;
  el.style.setProperty("--pill-glow", glow.toFixed(3));
}

export interface UseLiquidPillSpringOptions {
  target: LiquidPillTarget;
  style?: NotchLiquidUiStyle;
  enabled?: boolean;
}

export function useLiquidPillSpring({
  target,
  style = "liquid",
  enabled = true,
}: UseLiquidPillSpringOptions): RefObject<HTMLSpanElement | null> {
  const pillRef = useRef<HTMLSpanElement | null>(null);
  const stateRef = useRef<LiquidPillSpringState>(
    createLiquidPillState(target.left, target.width)
  );
  const targetRef = useRef<LiquidPillTarget>(target);
  targetRef.current = target;
  const refWidthRef = useRef<number>(Math.max(1, target.width));
  const initializedRef = useRef(false);
  const rafIdRef = useRef<number | null>(null);
  const lastMsRef = useRef<number>(0);
  const reducedMotionRef = useRef(false);
  const styleRef = useRef<NotchLiquidUiStyle>(style);
  styleRef.current = style;

  const stop = useCallback(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  const syncLayoutWidth = useCallback((el: HTMLSpanElement | null, w: number) => {
    const safeW = Math.max(1, w);
    refWidthRef.current = safeW;
    if (el) {
      el.style.width = `${safeW.toFixed(2)}px`;
    }
  }, []);

  const start = useCallback(() => {
    if (rafIdRef.current !== null) return;
    lastMsRef.current =
      typeof performance !== "undefined" ? performance.now() : Date.now();

    const tick = (nowMs: number) => {
      rafIdRef.current = null;
      const dtSec = Math.max(0.001, (nowMs - lastMsRef.current) / 1000);
      lastMsRef.current = nowMs;

      const t = targetRef.current;
      const { intensity } = resolveLiquidUiIntensity(
        styleRef.current,
        reducedMotionRef.current
      );
      const res = stepLiquidPillSpring(
        stateRef.current,
        t.left,
        t.width,
        refWidthRef.current,
        dtSec,
        intensity
      );
      stateRef.current = res.state;
      applyPillTransform(pillRef.current, res.tx, res.scaleX, res.scaleY, res.glow);

      if (!res.settled) {
        rafIdRef.current = requestAnimationFrame(tick);
      } else {
        // Re-anchor element layout width cleanly at rest so rounded corners stay pixel-crisp
        if (Math.abs(refWidthRef.current - t.width) > 0.25) {
          syncLayoutWidth(pillRef.current, t.width);
          applyPillTransform(pillRef.current, t.left, 1, 1, 0);
        }
      }
    };

    rafIdRef.current = requestAnimationFrame(tick);
  }, [syncLayoutWidth]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotionRef.current = mq.matches;
    const onChange = (e: MediaQueryListEvent) => {
      reducedMotionRef.current = e.matches;
      if (e.matches) {
        stop();
        const t = targetRef.current;
        if (t.ready) {
          stateRef.current = createLiquidPillState(t.left, t.width);
          syncLayoutWidth(pillRef.current, t.width);
          applyPillTransform(pillRef.current, t.left, 1, 1, 0);
        }
      }
    };
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    return undefined;
  }, [stop, syncLayoutWidth]);

  useLayoutEffect(() => {
    if (!enabled || !target.ready || target.width <= 0) {
      stop();
      initializedRef.current = false;
      return;
    }

    const { intensity } = resolveLiquidUiIntensity(style, reducedMotionRef.current);

    if (!initializedRef.current || intensity <= 0.001) {
      initializedRef.current = true;
      stop();
      stateRef.current = createLiquidPillState(target.left, target.width);
      syncLayoutWidth(pillRef.current, target.width);
      applyPillTransform(pillRef.current, target.left, 1, 1, 0);
      return;
    }

    // Check if movement is meaningful before waking rAF (0% idle CPU)
    const cur = stateRef.current;
    const dist =
      Math.abs(target.left - cur.left) + Math.abs(target.width - cur.width);
    if (dist > 0.25) {
      if (!pillRef.current?.style.width) {
        syncLayoutWidth(pillRef.current, target.width);
      }
      start();
    } else if (rafIdRef.current === null) {
      syncLayoutWidth(pillRef.current, target.width);
      applyPillTransform(pillRef.current, target.left, 1, 1, 0);
    }
  }, [enabled, target.ready, target.left, target.width, style, start, stop, syncLayoutWidth]);

  useEffect(() => {
    return () => stop();
  }, [stop]);

  return pillRef;
}

/**
 * Measures the active option button inside a segmented track using transform-invariant
 * `offsetLeft` / `offsetWidth` (plus `ResizeObserver` when available).
 */
export function useMeasuredPillTarget(
  activeKey: string | null,
  getEl: (key: string) => HTMLElement | null | undefined,
  deps: DependencyList,
  enabled = true
): LiquidPillTarget {
  const [target, setTarget] = useState<LiquidPillTarget>({
    left: 0,
    width: 0,
    ready: false,
  });
  const getElRef = useRef(getEl);
  getElRef.current = getEl;

  useLayoutEffect(() => {
    if (!enabled || !activeKey) {
      setTarget((prev) => (prev.ready ? { left: 0, width: 0, ready: false } : prev));
      return;
    }

    const measure = () => {
      const btn = getElRef.current(activeKey);
      if (!btn || btn.offsetWidth <= 0) {
        setTarget((prev) => (prev.ready ? { ...prev, ready: false } : prev));
        return;
      }
      const nextLeft = btn.offsetLeft;
      const nextWidth = btn.offsetWidth;
      setTarget((prev) => {
        if (
          prev.ready &&
          Math.abs(prev.left - nextLeft) < 0.25 &&
          Math.abs(prev.width - nextWidth) < 0.25
        ) {
          return prev;
        }
        return { left: nextLeft, width: nextWidth, ready: true };
      });
    };

    measure();

    const btn = getElRef.current(activeKey);
    const parent = btn?.parentElement;
    if (parent && typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(measure);
      ro.observe(parent);
      return () => ro.disconnect();
    }
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey, enabled, ...deps]);

  return target;
}
