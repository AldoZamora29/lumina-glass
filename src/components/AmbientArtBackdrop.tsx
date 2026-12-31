import { useEffect, useRef, useState } from "react";

export interface AmbientArtBackdropProps {
  imageUrl: string | null;
  opacity: number;
  playing?: boolean;
  blurPx?: number;
  saturate?: number;
  brightness?: number;
  insetPx?: number;
  driftClassName?: string;
  zIndex?: number;
}

/**
 * Dual-slot GPU-decoded ambient artwork backdrop:
 * - Outer wrapper hosts the slow breathing/drift animation permanently so it NEVER
 *   resets on track switches and never overrides inner layer opacity transitions.
 * - Pre-decodes incoming cover art into the inactive slot before flipping opacity,
 *   eliminating abrupt color flashes and mid-fade stalls.
 * - Briefly holds the last cover when `imageUrl` transiently becomes `null`.
 */
export function AmbientArtBackdrop({
  imageUrl,
  opacity,
  playing = false,
  blurPx = 22,
  saturate = 1.45,
  brightness = 1,
  insetPx = -18,
  driftClassName,
  zIndex = 0,
}: AmbientArtBackdropProps) {
  const [activeSlot, setActiveSlot] = useState<0 | 1>(0);
  const [slots, setSlots] = useState<[string | null, string | null]>(() => [
    imageUrl,
    null,
  ]);
  const activeSlotRef = useRef<0 | 1>(0);
  activeSlotRef.current = activeSlot;
  const currentUrlRef = useRef<string | null>(imageUrl);
  const reqIdRef = useRef(0);
  const clearTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (clearTimerRef.current !== null) {
      window.clearTimeout(clearTimerRef.current);
      clearTimerRef.current = null;
    }

    if (imageUrl === currentUrlRef.current) return;

    if (!imageUrl) {
      reqIdRef.current += 1;
      clearTimerRef.current = window.setTimeout(() => {
        clearTimerRef.current = null;
        currentUrlRef.current = null;
        setSlots([null, null]);
      }, 950);
      return;
    }

    const thisReq = ++reqIdRef.current;
    const targetSlot: 0 | 1 = activeSlotRef.current === 0 ? 1 : 0;
    let committed = false;

    const commit = () => {
      if (committed || reqIdRef.current !== thisReq) return;
      committed = true;
      currentUrlRef.current = imageUrl;
      setSlots((prev) => {
        const next: [string | null, string | null] = [prev[0], prev[1]];
        next[targetSlot] = imageUrl;
        return next;
      });
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          if (reqIdRef.current !== thisReq) return;
          activeSlotRef.current = targetSlot;
          setActiveSlot(targetSlot);
        });
      });
    };

    const img = new Image();
    img.src = imageUrl;
    const fallbackTid = window.setTimeout(commit, 240);

    if (typeof img.decode === "function") {
      img
        .decode()
        .then(() => {
          window.clearTimeout(fallbackTid);
          commit();
        })
        .catch(() => {
          window.clearTimeout(fallbackTid);
          commit();
        });
    } else {
      img.onload = () => {
        window.clearTimeout(fallbackTid);
        commit();
      };
      img.onerror = () => {
        window.clearTimeout(fallbackTid);
        commit();
      };
    }

    return () => {
      window.clearTimeout(fallbackTid);
    };
  }, [imageUrl]);

  useEffect(() => {
    return () => {
      if (clearTimerRef.current !== null) {
        window.clearTimeout(clearTimerRef.current);
        clearTimerRef.current = null;
      }
      reqIdRef.current += 1;
    };
  }, []);

  const clampedOpacity = Math.max(0, Math.min(1, opacity));
  const filterStr =
    brightness !== 1
      ? `blur(${blurPx}px) saturate(${saturate}) brightness(${brightness})`
      : `blur(${blurPx}px) saturate(${saturate})`;

  return (
    <div
      aria-hidden="true"
      className={playing && driftClassName ? driftClassName : undefined}
      style={{
        position: "absolute",
        inset: insetPx,
        pointerEvents: "none",
        zIndex,
        willChange: "transform",
      }}
    >
      {([0, 1] as const).map((slot) => {
        const src = slots[slot];
        const visible = Boolean(src) && activeSlot === slot;
        return (
          <div
            key={slot}
            style={{
              position: "absolute",
              inset: 0,
              backgroundImage: src ? `url("${src}")` : undefined,
              backgroundSize: "cover",
              backgroundPosition: "center",
              filter: filterStr,
              opacity: visible ? clampedOpacity : 0,
              transition: "opacity 720ms cubic-bezier(0.22, 1, 0.36, 1)",
              willChange: "opacity",
            }}
          />
        );
      })}
    </div>
  );
}
