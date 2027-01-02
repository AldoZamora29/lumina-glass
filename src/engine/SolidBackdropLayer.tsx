import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, type MutableRefObject } from "react";
import type { GlassCapsule } from "./LiquidGlassCanvas";
import "./solid-backdrop.css";

export interface SolidBackdropLayerProps {
  windowId: string;
  active: boolean;
  capsulesRef: MutableRefObject<GlassCapsule[]>;
  notifPulseRef?: MutableRefObject<[number, number, number, number, number]>;
  animatingRef?: MutableRefObject<boolean>;
  requestRenderRef?: MutableRefObject<(() => void) | null>;
}

const MAX_CAPSULES = 4;

/**
 * Ultra-lightweight pure-CSS solid backdrop layer ("Obsidian Sólido").
 * Zero WebGL2 contexts, zero DXGI textures, zero `backdrop-filter: blur()`.
 * Syncs up to 4 DOM capsule layers directly during animations and sleeps at 0% CPU when idle.
 */
export function SolidBackdropLayer({
  windowId,
  active,
  capsulesRef,
  notifPulseRef,
  animatingRef,
  requestRenderRef,
}: SolidBackdropLayerProps) {
  const capElsRef = useRef<Array<HTMLDivElement | null>>([null, null, null, null]);
  const activeRef = useRef(active);
  activeRef.current = active;
  const notifPulsePropRef = useRef(notifPulseRef);
  notifPulsePropRef.current = notifPulseRef;
  const animatingPropRef = useRef(animatingRef);
  animatingPropRef.current = animatingRef;
  const wakeRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    wakeRef.current?.();
  }, [active, capsulesRef]);

  useEffect(() => {
    if (!requestRenderRef) return;
    requestRenderRef.current = () => {
      wakeRef.current?.();
    };
    return () => {
      requestRenderRef.current = null;
    };
  }, [requestRenderRef]);

  useEffect(() => {
    let disposed = false;
    let rafId = 0;
    let readyRafId = 0;
    let readyMarked = false;

    const applyCapsules = () => {
      const caps = capsulesRef.current;
      const count = activeRef.current ? Math.min(MAX_CAPSULES, caps.length) : 0;

      for (let i = 0; i < MAX_CAPSULES; i++) {
        const el = capElsRef.current[i];
        if (!el) continue;
        if (i >= count) {
          el.style.visibility = "hidden";
          el.style.opacity = "0";
          el.style.willChange = "auto";
          continue;
        }
        const c = caps[i];
        if (!c || c.w <= 0.5 || c.h <= 0.5) {
          el.style.visibility = "hidden";
          el.style.opacity = "0";
          continue;
        }
        const topFlush = (c.topFillet ?? 0) > 0.5;
        const bottomFlush = (c.bottomFillet ?? 0) > 0.5;
        const r = Math.max(0, c.radius);

        el.classList.toggle("top-flush", topFlush);
        el.classList.toggle("bottom-flush", bottomFlush);
        el.style.width = `${c.w.toFixed(1)}px`;
        el.style.height = `${c.h.toFixed(1)}px`;
        el.style.borderRadius = topFlush
          ? `0px 0px ${r.toFixed(1)}px ${r.toFixed(1)}px`
          : bottomFlush
          ? `${r.toFixed(1)}px ${r.toFixed(1)}px 0px 0px`
          : `${r.toFixed(1)}px`;
        el.style.transform = `translate3d(${c.x.toFixed(1)}px, ${c.y.toFixed(1)}px, 0)`;
        el.style.opacity = "1";
        el.style.visibility = "visible";

        if (i === 0) {
          const np = notifPulsePropRef.current?.current;
          if (np && np[3] > 0.002) {
            const rr = Math.round(np[0] * 255);
            const gg = Math.round(np[1] * 255);
            const bb = Math.round(np[2] * 255);
            const s = np[3];
            el.style.borderColor = `rgba(${rr}, ${gg}, ${bb}, ${(0.3 + 0.65 * s).toFixed(3)})`;
            el.style.boxShadow = `0 0 ${Math.round(14 + 14 * s)}px rgba(${rr}, ${gg}, ${bb}, ${(0.45 * s).toFixed(3)}), inset 0 0 ${Math.round(8 + 8 * s)}px rgba(${rr}, ${gg}, ${bb}, ${(0.22 * s).toFixed(3)})`;
          } else {
            el.style.borderColor = "";
            el.style.boxShadow = "";
          }
        }
      }
    };

    const tick = () => {
      rafId = 0;
      if (disposed) return;
      applyCapsules();
      if (animatingPropRef.current?.current === true) {
        rafId = requestAnimationFrame(tick);
      }
    };

    const wake = () => {
      if (disposed) return;
      if (rafId === 0) {
        rafId = requestAnimationFrame(tick);
      }
    };
    wakeRef.current = wake;

    applyCapsules();

    const onResize = () => wake();
    window.addEventListener("resize", onResize);

    if (windowId !== "side-hud" && !readyMarked) {
      readyRafId = requestAnimationFrame(() => {
        if (disposed) return;
        readyRafId = requestAnimationFrame(() => {
          readyRafId = 0;
          if (disposed || readyMarked) return;
          readyMarked = true;
          void invoke("mark_overlay_ready", { windowId }).catch(() => {});
        });
      });
    }

    return () => {
      disposed = true;
      wakeRef.current = null;
      window.removeEventListener("resize", onResize);
      if (rafId !== 0) cancelAnimationFrame(rafId);
      if (readyRafId !== 0) cancelAnimationFrame(readyRafId);
    };
  }, [windowId, capsulesRef]);

  return (
    <div className="solid-backdrop-layer" aria-hidden="true">
      {[0, 1, 2, 3].map((idx) => (
        <div
          key={idx}
          ref={(el) => {
            capElsRef.current[idx] = el;
          }}
          className="solid-backdrop-capsule"
        />
      ))}
    </div>
  );
}
