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
  const [visible, setVisible] = useState<boolean>(() => Boolean(imageUrl));
  const activeSlotRef = useRef<0 | 1>(0);
  activeSlotRef.current = activeSlot;
  const slotsRef = useRef<[string | null, string | null]>(slots);
  slotsRef.current = slots;
  const visibleRef = useRef<boolean>(visible);
  visibleRef.current = visible;
  const currentUrlRef = useRef<string | null>(imageUrl);
  const reqIdRef = useRef(0);
  const clearTimerRef = useRef<number | null>(null);
  const clearSlotsTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const cancelClearTimers = () => {
      if (clearTimerRef.current !== null) {
        window.clearTimeout(clearTimerRef.current);
        clearTimerRef.current = null;
      }
      if (clearSlotsTimerRef.current !== null) {
        window.clearTimeout(clearSlotsTimerRef.current);
        clearSlotsTimerRef.current = null;
      }
    };

    cancelClearTimers();

    if (!imageUrl) {
      reqIdRef.current += 1;
      if (!visibleRef.current && !slotsRef.current[0] && !slotsRef.current[1]) {
        currentUrlRef.current = null;
        return;
      }
      clearTimerRef.current = window.setTimeout(() => {
        clearTimerRef.current = null;
        setVisible(false);
        clearSlotsTimerRef.current = window.setTimeout(() => {
          clearSlotsTimerRef.current = null;
          currentUrlRef.current = null;
          setSlots([null, null]);
        }, 760);
      }, 950);
      return;
    }

    // Cancel any in-flight decode/commit first (prevents rapid A -> B -> A pops)
    const thisReq = ++reqIdRef.current;

    if (slotsRef.current[activeSlotRef.current] === imageUrl && visibleRef.current) {
      currentUrlRef.current = imageUrl;
      return;
    }

    if (slotsRef.current[activeSlotRef.current] === imageUrl && !visibleRef.current) {
      currentUrlRef.current = imageUrl;
      setVisible(true);
      return;
    }

    const targetSlot: 0 | 1 = activeSlotRef.current === 0 ? 1 : 0;
    let committed = false;
    let raf1 = 0;
    let raf2 = 0;

    const commit = () => {
      if (committed || reqIdRef.current !== thisReq) return;
      committed = true;
      setSlots((prev) => {
        const next: [string | null, string | null] = [prev[0], prev[1]];
        next[targetSlot] = imageUrl;
        return next;
      });
      raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          if (reqIdRef.current !== thisReq) return;
          currentUrlRef.current = imageUrl;
          activeSlotRef.current = targetSlot;
          setActiveSlot(targetSlot);
          setVisible(true);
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
      if (raf1) window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
    };
  }, [imageUrl]);

  useEffect(() => {
    return () => {
      if (clearTimerRef.current !== null) {
        window.clearTimeout(clearTimerRef.current);
        clearTimerRef.current = null;
      }
      if (clearSlotsTimerRef.current !== null) {
        window.clearTimeout(clearSlotsTimerRef.current);
        clearSlotsTimerRef.current = null;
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
      className={driftClassName || undefined}
      style={{
        position: "absolute",
        inset: insetPx,
        pointerEvents: "none",
        zIndex,
        animationPlayState: driftClassName ? (playing ? "running" : "paused") : undefined,
        willChange: "transform",
      }}
    >
      {([0, 1] as const).map((slot) => {
        const src = slots[slot];
        const slotVisible = visible && Boolean(src) && activeSlot === slot;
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
              opacity: slotVisible ? clampedOpacity : 0,
              transition: "opacity 720ms cubic-bezier(0.22, 1, 0.36, 1)",
              willChange: "opacity",
            }}
          />
        );
      })}
    </div>
  );
}
