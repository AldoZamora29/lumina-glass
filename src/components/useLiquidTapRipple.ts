import { useCallback, type PointerEvent as ReactPointerEvent } from "react";
import type { NotchLiquidUiStyle } from "../shared/settings";

const cleanupTimers = new WeakMap<HTMLElement, number>();

function isReducedMotionActive(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Triggers a pure-GPU radial liquid ripple originating at the exact local pointer-down
 * coordinate (`--tap-x`, `--tap-y`). Zero React re-renders, zero `backdrop-filter`.
 */
export function triggerLiquidTapRipple(
  e: ReactPointerEvent<HTMLElement>,
  style: NotchLiquidUiStyle = "liquid"
): void {
  if (style === "off" || isReducedMotionActive()) return;
  const el = e.currentTarget;
  if (!el || (el as HTMLButtonElement).disabled) return;

  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;

  const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
  const y = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
  const radius = Math.max(
    Math.hypot(x, y),
    Math.hypot(rect.width - x, y),
    Math.hypot(x, rect.height - y),
    Math.hypot(rect.width - x, rect.height - y)
  );

  el.style.setProperty("--tap-x", `${x.toFixed(1)}px`);
  el.style.setProperty("--tap-y", `${y.toFixed(1)}px`);
  el.style.setProperty("--tap-size", `${Math.ceil(radius * 2.1)}px`);

  const prevTimer = cleanupTimers.get(el);
  if (prevTimer !== undefined) {
    window.clearTimeout(prevTimer);
  }

  // Restart CSS keyframe cleanly if tapped rapidly
  el.classList.remove("is-rippling");
  void el.offsetWidth;
  el.classList.add("is-rippling");

  const tid = window.setTimeout(() => {
    cleanupTimers.delete(el);
    el.classList.remove("is-rippling");
  }, 460);
  cleanupTimers.set(el, tid);
}

export function useLiquidTapRipple(style: NotchLiquidUiStyle = "liquid") {
  const onPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      triggerLiquidTapRipple(e, style);
    },
    [style]
  );

  return { onPointerDown };
}
