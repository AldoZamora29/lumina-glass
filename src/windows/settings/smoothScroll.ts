import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

export interface SmoothScrollState {
  current: number;
  target: number;
  active: boolean;
}

export interface SmoothScrollStepResult {
  next: number;
  settled: boolean;
}

export interface ScrollEdgeFade {
  topFade: boolean;
  bottomFade: boolean;
}

export function createSmoothScrollState(): SmoothScrollState {
  return { current: 0, target: 0, active: false };
}

/**
 * Exponential inertial scroll step for native-Hz wheel smoothing.
 * Stops cleanly at 0% idle CPU once within 0.35px of target.
 */
export function stepSmoothScroll(
  state: SmoothScrollState,
  maxScroll: number,
  dt: number,
  speed = 1
): SmoothScrollStepResult {
  const safeMax = Math.max(0, maxScroll);
  const safeDt = Math.max(0.001, Math.min(0.05, dt));
  const safeSpeed = Math.max(0.5, Math.min(2.0, speed));
  state.target = Math.max(0, Math.min(safeMax, state.target));
  state.current = Math.max(0, Math.min(safeMax, state.current));

  const alpha = 1 - Math.exp(-15 * safeSpeed * safeDt);
  const next = state.current + (state.target - state.current) * alpha;
  if (Math.abs(state.target - next) < 0.35) {
    state.current = state.target;
    state.active = false;
    return { next: state.target, settled: true };
  }
  state.current = next;
  state.active = true;
  return { next, settled: false };
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function useSmoothWheelScroll(
  containerRef: RefObject<HTMLElement | null>,
  opts: { speed: number; resetKey: string | number }
) {
  const { speed, resetKey } = opts;
  const speedRef = useRef(speed);
  speedRef.current = speed;
  const stateRef = useRef<SmoothScrollState>(createSmoothScrollState());
  const rafRef = useRef<number>(0);
  const lastMsRef = useRef<number>(0);
  const [edges, setEdges] = useState<ScrollEdgeFade>({ topFade: false, bottomFade: false });

  const updateEdges = useCallback((el: HTMLElement | null) => {
    if (!el) return;
    const topFade = el.scrollTop > 6;
    const bottomFade = el.scrollTop + el.clientHeight < el.scrollHeight - 6;
    setEdges((prev) =>
      prev.topFade === topFade && prev.bottomFade === bottomFade
        ? prev
        : { topFade, bottomFade }
    );
  }, []);

  const stopRaf = useCallback(() => {
    if (rafRef.current !== 0) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    stateRef.current.active = false;
  }, []);

  const startRaf = useCallback(() => {
    if (rafRef.current !== 0) return;
    lastMsRef.current = performance.now();

    const tick = (nowMs: number) => {
      rafRef.current = 0;
      const el = containerRef.current;
      if (!el) {
        stateRef.current.active = false;
        return;
      }
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      const dt = (nowMs - lastMsRef.current) / 1000;
      lastMsRef.current = nowMs;
      const res = stepSmoothScroll(stateRef.current, maxScroll, dt, speedRef.current);
      el.scrollTop = res.next;
      updateEdges(el);
      if (!res.settled) {
        rafRef.current = requestAnimationFrame(tick);
      }
    };

    rafRef.current = requestAnimationFrame(tick);
  }, [containerRef, updateEdges]);

  const scrollToTop = useCallback(
    (instant = false) => {
      const el = containerRef.current;
      if (!el) return;
      if (instant || prefersReducedMotion()) {
        stopRaf();
        el.scrollTop = 0;
        stateRef.current.current = 0;
        stateRef.current.target = 0;
        updateEdges(el);
        return;
      }
      stateRef.current.current = el.scrollTop;
      stateRef.current.target = 0;
      startRaf();
    },
    [containerRef, startRaf, stopRaf, updateEdges]
  );

  const scrollToElement = useCallback(
    (targetEl: HTMLElement | null) => {
      const el = containerRef.current;
      if (!el || !targetEl) return;
      const elRect = el.getBoundingClientRect();
      const targetRect = targetEl.getBoundingClientRect();
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      const desired = Math.max(
        0,
        Math.min(maxScroll, el.scrollTop + (targetRect.top - elRect.top) - 18)
      );
      if (prefersReducedMotion()) {
        stopRaf();
        el.scrollTop = desired;
        stateRef.current.current = desired;
        stateRef.current.target = desired;
        updateEdges(el);
        return;
      }
      stateRef.current.current = el.scrollTop;
      stateRef.current.target = desired;
      startRaf();
    },
    [containerRef, startRaf, stopRaf, updateEdges]
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || prefersReducedMotion()) return;
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      const target = e.target as HTMLElement | null;
      if (
        target?.closest('[role="slider"], input[type="range"], select, [data-native-scroll="true"]')
      ) {
        return;
      }
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      if (maxScroll <= 1) return;

      e.preventDefault();
      let deltaPx = e.deltaY;
      if (e.deltaMode === 1) deltaPx *= 32;
      else if (e.deltaMode === 2) deltaPx *= el.clientHeight * 0.85;

      const s = stateRef.current;
      if (!s.active) {
        s.current = el.scrollTop;
        s.target = el.scrollTop;
      }
      s.target = Math.max(0, Math.min(maxScroll, s.target + deltaPx));
      startRaf();
    };

    const onPointerDown = () => {
      stopRaf();
      stateRef.current.current = el.scrollTop;
      stateRef.current.target = el.scrollTop;
    };

    const onScroll = () => {
      if (!stateRef.current.active) {
        stateRef.current.current = el.scrollTop;
        stateRef.current.target = el.scrollTop;
      }
      updateEdges(el);
    };

    const ro = new ResizeObserver(() => updateEdges(el));
    ro.observe(el);
    if (el.firstElementChild) {
      ro.observe(el.firstElementChild);
    }

    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("scroll", onScroll, { passive: true });
    updateEdges(el);

    return () => {
      stopRaf();
      ro.disconnect();
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("scroll", onScroll);
    };
  }, [containerRef, resetKey, startRaf, stopRaf, updateEdges]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    stopRaf();
    el.scrollTop = 0;
    stateRef.current.current = 0;
    stateRef.current.target = 0;
    const id = requestAnimationFrame(() => updateEdges(el));
    return () => cancelAnimationFrame(id);
  }, [containerRef, resetKey, stopRaf, updateEdges]);

  return {
    topFade: edges.topFade,
    bottomFade: edges.bottomFade,
    scrollToTop,
    scrollToElement,
  };
}
