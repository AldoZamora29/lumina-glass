import { useEffect, useRef, useState, type ReactNode } from "react";

interface VerticalGlassSliderProps {
  label: string;
  value: number; // 0..100
  disabled?: boolean;
  muted?: boolean;
  width?: number;
  height?: number;
  icon: ReactNode | ((state: { value: number; isDragging: boolean; muted: boolean }) => ReactNode);
  onChange: (nextValue: number) => void;
  onDragStateChange?: (dragging: boolean) => void;
  onIconClick?: () => void;
}

export function VerticalGlassSlider({
  label,
  value,
  disabled = false,
  muted = false,
  width = 46,
  height = 204,
  icon,
  onChange,
  onDragStateChange,
  onIconClick,
}: VerticalGlassSliderProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const [isPulsing, setIsPulsing] = useState(false);
  const prevValRef = useRef<number | null>(null);
  const pulseTimerRef = useRef<number | null>(null);

  const clamped = Math.max(0, Math.min(100, Math.round(value)));
  const fillPct = muted ? 0 : clamped;

  useEffect(() => {
    if (prevValRef.current === null) {
      prevValRef.current = clamped;
      return;
    }
    if (prevValRef.current === clamped) return;
    prevValRef.current = clamped;
    if (isDragging) return;
    setIsPulsing(true);
    if (pulseTimerRef.current !== null) {
      window.clearTimeout(pulseTimerRef.current);
    }
    pulseTimerRef.current = window.setTimeout(() => {
      pulseTimerRef.current = null;
      setIsPulsing(false);
    }, 340);
  }, [clamped, isDragging]);

  useEffect(() => {
    return () => {
      if (pulseTimerRef.current !== null) {
        window.clearTimeout(pulseTimerRef.current);
        pulseTimerRef.current = null;
      }
    };
  }, []);
  const iconOnWhite = fillPct >= 22;
  const renderedIcon =
    typeof icon === "function"
      ? icon({ value: clamped, isDragging, muted })
      : icon;

  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const clampedRef = useRef(clamped);
  clampedRef.current = clamped;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  // Non-passive native wheel listener avoids React passive-listener preventDefault() warnings
  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (disabledRef.current) return;
      e.preventDefault();
      const delta = e.deltaY < 0 ? 3 : -3;
      onChangeRef.current(Math.max(0, Math.min(100, clampedRef.current + delta)));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const computeFromClientY = (clientY: number) => {
    const el = trackRef.current;
    if (!el) return clamped;
    const rect = el.getBoundingClientRect();
    const ratio = 1 - (clientY - rect.top) / rect.height;
    return Math.max(0, Math.min(100, Math.round(ratio * 100)));
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 6,
      }}
    >
      <div
        ref={trackRef}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={clamped}
        aria-disabled={disabled}
        onFocus={() => setIsFocused(true)}
        onBlur={() => setIsFocused(false)}
        onKeyDown={(e) => {
          if (disabled) return;
          const step = e.shiftKey ? 10 : 3;
          if (e.key === "ArrowUp" || e.key === "ArrowRight") {
            e.preventDefault();
            onChange(Math.min(100, clamped + step));
          } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
            e.preventDefault();
            onChange(Math.max(0, clamped - step));
          } else if (e.key === "Home") {
            e.preventDefault();
            onChange(0);
          } else if (e.key === "End") {
            e.preventDefault();
            onChange(100);
          }
        }}
        onPointerDown={(e) => {
          if (disabled) return;
          // Let icon button handle clicks near the bottom icon if provided
          if ((e.target as HTMLElement).closest("[data-slider-icon-btn='true']")) {
            return;
          }
          e.currentTarget.setPointerCapture(e.pointerId);
          setIsDragging(true);
          onDragStateChange?.(true);
          onChange(computeFromClientY(e.clientY));
        }}
        onPointerMove={(e) => {
          if (!isDragging || disabled) return;
          onChange(computeFromClientY(e.clientY));
        }}
        onPointerUp={(e) => {
          if (!isDragging) return;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          setIsDragging(false);
          onDragStateChange?.(false);
        }}
        onPointerCancel={() => {
          if (!isDragging) return;
          setIsDragging(false);
          onDragStateChange?.(false);
        }}
        style={{
          position: "relative",
          width,
          height,
          borderRadius: 18,
          background: "rgba(255, 255, 255, 0.11)",
          border:
            isDragging || isFocused
              ? "1px solid var(--accent-border)"
              : "1px solid rgba(255, 255, 255, 0.14)",
          boxShadow: isFocused ? "0 0 0 2px var(--accent-soft)" : undefined,
          outline: "none",
          overflow: "hidden",
          cursor: disabled ? "not-allowed" : isDragging ? "grabbing" : "pointer",
          opacity: disabled ? 0.45 : 1,
          transform: isDragging ? "scale(1.03)" : "scale(1)",
          transition: "transform 140ms cubic-bezier(0.22, 1, 0.36, 1), border-color 140ms ease",
          touchAction: "none",
        }}
      >
        {/* Top percentage label inside the glass pill (matching Glass Dock Control Center) */}
        <span
          className={`tabular-nums${isDragging ? " slider-pct-dragging" : ""}`}
          style={{
            position: "absolute",
            top: 9,
            left: 0,
            right: 0,
            textAlign: "center",
            fontSize: muted ? 8.5 : 11,
            fontWeight: 600,
            letterSpacing: muted ? "0.02em" : "-0.01em",
            color: fillPct >= 90 ? "rgba(18, 22, 30, 0.85)" : "rgba(255, 255, 255, 0.82)",
            zIndex: 2,
            pointerEvents: "none",
            transformOrigin: "center center",
            transition: "color 140ms ease, transform 150ms var(--ease-spring)",
          }}
        >
          {muted ? "SILENCIO" : `${clamped}%`}
        </span>

        {/* Crisp white bottom-up pill fill */}
        <div
          className={`slider-fill-liquid slider-fill-vertical${isDragging ? " is-dragging" : ""}${isPulsing ? " is-pulsing" : ""}`}
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            height: `${fillPct}%`,
            borderRadius: fillPct > 94 ? 17 : "4px 4px 17px 17px",
            zIndex: 1,
          }}
        />

        {/* Bottom icon (auto-contrasts against white fill or dark track) */}
        {onIconClick ? (
          <button
            type="button"
            className="slider-icon-btn"
            data-slider-icon-btn="true"
            onClick={(e) => {
              if (disabled) return;
              e.stopPropagation();
              onIconClick();
            }}
            title={`Alternar silencio (${label})`}
            aria-label={`Alternar silencio (${label})`}
            style={{
              position: "absolute",
              bottom: 10,
              left: "50%",
              width: 30,
              height: 30,
              border: "none",
              borderRadius: 999,
              background: "transparent",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: iconOnWhite ? "rgba(16, 20, 28, 0.9)" : "rgba(255, 255, 255, 0.9)",
              cursor: "pointer",
              zIndex: 2,
              padding: 0,
            }}
          >
            {renderedIcon}
          </button>
        ) : (
          <span
            aria-hidden="true"
            style={{
              position: "absolute",
              bottom: 10,
              left: "50%",
              transform: "translateX(-50%)",
              width: 30,
              height: 30,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: iconOnWhite ? "rgba(16, 20, 28, 0.9)" : "rgba(255, 255, 255, 0.9)",
              pointerEvents: "none",
              zIndex: 2,
              transition: "color 140ms ease",
            }}
          >
            {renderedIcon}
          </span>
        )}
      </div>
    </div>
  );
}
