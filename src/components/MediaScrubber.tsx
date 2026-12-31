import { useEffect, useRef, useState } from "react";

export interface MediaScrubberLabels {
  seekAria: string;
  seekTooltip: string;
  seekUnsupported: string;
  noActiveMedia: string;
}

export interface MediaScrubberProps {
  hasSession: boolean;
  durationSec: number;
  livePosition: number;
  canSeek: boolean;
  trackResetKey: string;
  seekHint?: string | null;
  compact?: boolean;
  accentOnHover?: boolean;
  interactive?: boolean;
  labels: MediaScrubberLabels;
  onSeek: (sec: number) => void;
  onUnsupportedSeek?: () => void;
  onScrubbingChange?: (scrubbing: boolean) => void;
  onScrubPreview?: (sec: number | null) => void;
}

function formatDuration(sec: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export function MediaScrubber({
  hasSession,
  durationSec,
  livePosition,
  canSeek,
  trackResetKey,
  seekHint,
  compact = false,
  accentOnHover = true,
  interactive = true,
  labels,
  onSeek,
  onUnsupportedSeek,
  onScrubbingChange,
  onScrubPreview,
}: MediaScrubberProps) {
  const barRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const activePointerIdRef = useRef<number | null>(null);
  const [dragPct, setDragPct] = useState<number | null>(null);
  const [hovered, setHovered] = useState(false);
  const onScrubbingChangeRef = useRef(onScrubbingChange);
  onScrubbingChangeRef.current = onScrubbingChange;
  const onScrubPreviewRef = useRef(onScrubPreview);
  onScrubPreviewRef.current = onScrubPreview;

  // Immediately clear any in-progress scrub when the active track changes
  useEffect(() => {
    if (draggingRef.current) {
      const el = barRef.current;
      const pointerId = activePointerIdRef.current;
      if (el && pointerId !== null && el.hasPointerCapture(pointerId)) {
        el.releasePointerCapture(pointerId);
      }
      draggingRef.current = false;
      activePointerIdRef.current = null;
      onScrubbingChangeRef.current?.(false);
      onScrubPreviewRef.current?.(null);
    }
    setDragPct(null);
  }, [trackResetKey]);

  useEffect(() => {
    return () => {
      if (draggingRef.current) {
        const el = barRef.current;
        const pointerId = activePointerIdRef.current;
        if (el && pointerId !== null && el.hasPointerCapture(pointerId)) {
          el.releasePointerCapture(pointerId);
        }
        draggingRef.current = false;
        activePointerIdRef.current = null;
        onScrubbingChangeRef.current?.(false);
        onScrubPreviewRef.current?.(null);
      }
    };
  }, []);

  const duration = Math.max(0, Number.isFinite(durationSec) ? durationSec : 0);
  const effectivePos =
    dragPct !== null
      ? dragPct * duration
      : Math.min(Math.max(0, livePosition), duration || Math.max(0, livePosition));
  const progressPct =
    duration > 0 ? Math.max(0, Math.min(100, (effectivePos / duration) * 100)) : 0;

  const pctFromClientX = (clientX: number) => {
    const el = barRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  const isHighlighted = hovered || dragPct !== null;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: compact ? 1 : 2,
      }}
    >
      <div
        ref={barRef}
        role="slider"
        tabIndex={interactive && hasSession && duration > 0 ? 0 : -1}
        aria-label={labels.seekAria}
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(effectivePos)}
        aria-disabled={!hasSession || !canSeek || duration <= 0}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onKeyDown={(e) => {
          if (!interactive || !hasSession || duration <= 0) return;
          if (!canSeek) {
            if (
              e.key === "ArrowLeft" ||
              e.key === "ArrowRight" ||
              e.key === "Home" ||
              e.key === "End"
            ) {
              e.preventDefault();
              onUnsupportedSeek?.();
            }
            return;
          }
          if (e.key === "ArrowLeft") {
            e.preventDefault();
            onSeek(Math.max(0, effectivePos - (e.shiftKey ? 15 : 5)));
          } else if (e.key === "ArrowRight") {
            e.preventDefault();
            onSeek(Math.min(duration, effectivePos + (e.shiftKey ? 15 : 5)));
          } else if (e.key === "Home") {
            e.preventDefault();
            onSeek(0);
          } else if (e.key === "End") {
            e.preventDefault();
            onSeek(duration);
          }
        }}
        title={
          !hasSession
            ? labels.noActiveMedia
            : canSeek
            ? labels.seekTooltip
            : labels.seekUnsupported
        }
        onPointerDown={(e) => {
          if (e.button !== 0 || !interactive) return;
          if (!hasSession) return;
          if (!canSeek) {
            e.stopPropagation();
            onUnsupportedSeek?.();
            return;
          }
          if (duration <= 0) return;
          e.stopPropagation();
          e.currentTarget.setPointerCapture(e.pointerId);
          activePointerIdRef.current = e.pointerId;
          const pct = pctFromClientX(e.clientX);
          draggingRef.current = true;
          setDragPct(pct);
          onScrubbingChange?.(true);
          onScrubPreview?.(pct * duration);
        }}
        onPointerMove={(e) => {
          if (!draggingRef.current) return;
          if (activePointerIdRef.current !== null && e.pointerId !== activePointerIdRef.current) {
            return;
          }
          e.stopPropagation();
          const pct = pctFromClientX(e.clientX);
          setDragPct(pct);
          onScrubPreview?.(pct * duration);
        }}
        onPointerUp={(e) => {
          if (!draggingRef.current) return;
          if (activePointerIdRef.current !== null && e.pointerId !== activePointerIdRef.current) {
            return;
          }
          e.stopPropagation();
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          const pct = pctFromClientX(e.clientX);
          activePointerIdRef.current = null;
          draggingRef.current = false;
          onScrubPreview?.(null);
          setDragPct(null);
          onScrubbingChange?.(false);
          onSeek(pct * duration);
        }}
        onPointerCancel={(e) => {
          if (!draggingRef.current) return;
          if (activePointerIdRef.current !== null && e.pointerId !== activePointerIdRef.current) {
            return;
          }
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          activePointerIdRef.current = null;
          draggingRef.current = false;
          onScrubPreview?.(null);
          setDragPct(null);
          onScrubbingChange?.(false);
        }}
        style={{
          position: "relative",
          height: compact ? 13 : 14,
          display: "flex",
          alignItems: "center",
          cursor:
            hasSession && duration > 0
              ? canSeek
                ? "pointer"
                : "not-allowed"
              : "default",
          touchAction: "none",
        }}
      >
        <div
          style={{
            position: "relative",
            width: "100%",
            height: isHighlighted ? 6 : 4,
            borderRadius: 999,
            background: "rgba(255, 255, 255, 0.18)",
            transition: "height 150ms cubic-bezier(0.22, 1, 0.36, 1)",
          }}
        >
          <div
            style={{
              width: `${progressPct}%`,
              height: "100%",
              borderRadius: 999,
              background:
                isHighlighted && accentOnHover
                  ? "var(--accent)"
                  : isHighlighted
                  ? "#ffffff"
                  : "rgba(255, 255, 255, 0.94)",
              boxShadow: isHighlighted
                ? accentOnHover
                  ? "0 0 10px var(--accent-glow)"
                  : "0 0 10px rgba(255, 255, 255, 0.45)"
                : "none",
              transition:
                dragPct !== null
                  ? "none"
                  : "width 140ms linear, background 150ms ease, box-shadow 180ms ease",
            }}
          />
          {hasSession && canSeek && duration > 0 && (
            <div
              style={{
                position: "absolute",
                left: `${progressPct}%`,
                top: "50%",
                width: compact ? 10 : 11,
                height: compact ? 10 : 11,
                borderRadius: "50%",
                background: "#ffffff",
                boxShadow: "0 2px 8px rgba(0, 0, 0, 0.52)",
                transform: `translate(-50%, -50%) scale(${isHighlighted ? 1 : 0})`,
                opacity: isHighlighted ? 1 : 0,
                pointerEvents: "none",
                transition:
                  "transform 160ms cubic-bezier(0.22, 1, 0.36, 1), opacity 140ms ease",
              }}
            />
          )}
        </div>
      </div>

      <div
        className="tabular-nums"
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          fontSize: compact ? 9.2 : 9.8,
          lineHeight: 1.1,
          color: seekHint ? "#fbbf24" : "rgba(255, 255, 255, 0.58)",
        }}
      >
        {seekHint ? (
          <span
            style={{
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              fontWeight: 600,
            }}
          >
            {seekHint}
          </span>
        ) : (
          <>
            <span>{formatDuration(effectivePos)}</span>
            <span>
              {duration > 0
                ? `-${formatDuration(Math.max(0, duration - effectivePos))}`
                : "--:--"}
            </span>
          </>
        )}
      </div>
    </div>
  );
}
