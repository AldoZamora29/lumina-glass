import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import "./screen-fx.css";

interface ScreenFxPlayPayload {
  effect: "edge-glow" | "top-ripple" | "corner-halo";
  colorHex: string;
  intensity: "subtle" | "medium" | "vivid";
  notchXNorm: number;
  isMacNotch: boolean;
  playId: number;
}

function parseHexToRgbTriplet(hex: string): [number, number, number] {
  const clean = /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : "#38bdf8";
  return [
    parseInt(clean.slice(1, 3), 16),
    parseInt(clean.slice(3, 5), 16),
    parseInt(clean.slice(5, 7), 16),
  ];
}

export function ScreenFxApp() {
  const [activePlay, setActivePlay] = useState<ScreenFxPlayPayload | null>(null);
  const clearTimerRef = useRef<number | null>(null);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    let raf1 = 0;
    let raf2 = 0;

    void (async () => {
      try {
        const fn = await listen<ScreenFxPlayPayload>("screen-fx:play", (event) => {
          if (disposed || !event.payload) return;
          if (clearTimerRef.current !== null) {
            window.clearTimeout(clearTimerRef.current);
          }
          setActivePlay(event.payload);
          clearTimerRef.current = window.setTimeout(() => {
            clearTimerRef.current = null;
            setActivePlay(null);
          }, 1850);
        });
        if (disposed) {
          fn();
          return;
        }
        unlisten = fn;
      } catch {
        // Still mark ready below so backend watchdog doesn't stall.
      }

      raf1 = window.requestAnimationFrame(() => {
        raf1 = 0;
        raf2 = window.requestAnimationFrame(() => {
          raf2 = 0;
          if (!disposed) {
            void invoke("mark_overlay_ready", { windowId: "screen-fx" }).catch(() => {});
          }
        });
      });
    })();

    return () => {
      disposed = true;
      if (raf1 !== 0) window.cancelAnimationFrame(raf1);
      if (raf2 !== 0) window.cancelAnimationFrame(raf2);
      if (clearTimerRef.current !== null) {
        window.clearTimeout(clearTimerRef.current);
        clearTimerRef.current = null;
      }
      unlisten?.();
    };
  }, []);

  if (!activePlay) {
    return <div className="screen-fx-root" aria-hidden="true" />;
  }

  const [r, g, b] = parseHexToRgbTriplet(activePlay.colorHex);
  const notchPct = Math.max(10, Math.min(90, activePlay.notchXNorm * 100));
  const notchX = Math.max(100, Math.min(900, Math.round(activePlay.notchXNorm * 1000)));
  const leftPath = `M ${notchX} 2 L 2 2 L 2 998 L 500 998`;
  const rightPath = `M ${notchX} 2 L 998 2 L 998 998 L 500 998`;
  const intensityClass =
    activePlay.intensity === "subtle" || activePlay.intensity === "vivid"
      ? `intensity-${activePlay.intensity}`
      : "intensity-medium";

  const style = {
    ["--fx-r" as string]: String(r),
    ["--fx-g" as string]: String(g),
    ["--fx-b" as string]: String(b),
  } as CSSProperties;

  return (
    <div className="screen-fx-root" aria-hidden="true">
      <div
        key={activePlay.playId}
        className={`screen-fx-scene ${intensityClass}`}
        style={style}
      >
        {activePlay.effect === "edge-glow" && (
          <>
            <div className="screen-fx-origin-bloom" style={{ left: `${notchPct}%` }} />
            <svg
              className="screen-fx-edge-svg"
              viewBox="0 0 1000 1000"
              preserveAspectRatio="none"
            >
              <path className="screen-fx-edge-aura" d={leftPath} pathLength={1000} />
              <path className="screen-fx-edge-aura" d={rightPath} pathLength={1000} />
              <path className="screen-fx-edge-beam" d={leftPath} pathLength={1000} />
              <path className="screen-fx-edge-beam" d={rightPath} pathLength={1000} />
              <path className="screen-fx-edge-core" d={leftPath} pathLength={1000} />
              <path className="screen-fx-edge-core" d={rightPath} pathLength={1000} />
            </svg>
            <div className="screen-fx-bottom-meet" />
          </>
        )}

        {activePlay.effect === "top-ripple" && (
          <>
            <div className="screen-fx-ripple-band" />
            <div className="screen-fx-ripple-specular" style={{ left: `${notchPct}%` }} />
            <div className="screen-fx-ripple-ring" style={{ left: `${notchPct}%` }} />
            <div className="screen-fx-ripple-ring is-inner" style={{ left: `${notchPct}%` }} />
          </>
        )}

        {activePlay.effect === "corner-halo" && (
          <>
            <div className="screen-fx-halo-top" />
            <div className="screen-fx-corner tl" />
            <div className="screen-fx-corner tr" />
            <div className="screen-fx-corner bl" />
            <div className="screen-fx-corner br" />
          </>
        )}
      </div>
    </div>
  );
}
