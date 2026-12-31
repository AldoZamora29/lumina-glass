import { useEffect, useRef, useState, type ReactNode } from "react";
import { useSliderLiquidDeform } from "../../components/useSliderLiquidDeform";
import "../../components/slider-liquid.css";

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

  const { fillRef, trackDeformRef, pulseImpulse, pulseEdge } = useSliderLiquidDeform({
    axis: "vertical",
    value: fillPct / 100,
    disabled,
  });

  const pulseImpulseRef = useRef(pulseImpulse);
  pulseImpulseRef.current = pulseImpulse;
  const pulseEdgeRef = useRef(pulseEdge);
  pulseEdgeRef.current = pulseEdge;

  useEffect(() => {
    if (prevValRef.current === null) {
      prevValRef.current = clamped;
      return;
    }
    const prev = prevValRef.current;
    if (prev === clamped) return;
    prevValRef.current = clamped;
    if (isDragging) return;
    pulseImpulseRef.current((clamped - prev) / 100, "external");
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
      const cur = clampedRef.current;
      const step = e.shiftKey ? 10 : 3;
      const dir = e.deltaY < 0 ? 1 : -1;
      const next = Math.max(0, Math.min(100, cur + dir * step));
      if (next === cur) {
        if ((dir < 0 && cur <= 0) || (dir > 0 && cur >= 100)) {
          pulseEdgeRef.current(dir);
        }
        return;
      }
      pulseImpulseRef.current((next - cur) / 100, "wheel");
      onChangeRef.current(next);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const setTrackNode = (node: HTMLDivElement | null) => {
    trackRef.current = node;
    trackDeformRef.current = node;
  };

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
        ref={setTrackNode}
        className="slider-liquid-track"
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
            const next = Math.min(100, clamped + step);
            if (next === clamped) {
              pulseEdge(1);
            } else {
              pulseImpulse((next - clamped) / 100, "key");
              onChange(next);
            }
          } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
            e.preventDefault();
            const next = Math.max(0, clamped - step);
            if (next === clamped) {
              pulseEdge(-1);
            } else {
              pulseImpulse((next - clamped) / 100, "key");
              onChange(next);
            }
          } else if (e.key === "Home") {
            e.preventDefault();
            if (clamped <= 0) {
              pulseEdge(-1);
            } else {
              pulseImpulse(-clamped / 100, "key");
              onChange(0);
            }
          } else if (e.key === "End") {
            e.preventDefault();
            if (clamped >= 100) {
              pulseEdge(1);
            } else {
              pulseImpulse((100 - clamped) / 100, "key");
              onChange(100);
            }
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
          const next = computeFromClientY(e.clientY);
          const delta = (next - clamped) / 100;
          if (Math.abs(delta) > 0) {
            pulseImpulse(delta, "click");
          }
          if (next <= 0 && clamped <= 0) pulseEdge(-1);
          else if (next >= 100 && clamped >= 100) pulseEdge(1);
          onChange(next);
        }}
        onPointerMove={(e) => {
          if (!isDragging || disabled) return;
          const next = computeFromClientY(e.clientY);
          const delta = (next - clampedRef.current) / 100;
          if (Math.abs(delta) > 0) {
            pulseImpulse(delta, "drag");
          }
          if (next <= 0 && clampedRef.current > 0) pulseEdge(-1);
          else if (next >= 100 && clampedRef.current < 100) pulseEdge(1);
          onChange(next);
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
          transform: `translate3d(var(--slider-edge-x, 0px), var(--slider-edge-y, 0px), 0) scale(calc(var(--slider-stretch-x, 1) * ${
            isDragging ? 1.03 : 1
          }), calc(var(--slider-stretch-y, 1) * ${isDragging ? 1.03 : 1}))`,
          transition: "border-color 140ms ease",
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
          ref={fillRef}
          className={`slider-fill-liquid slider-fill-vertical slider-liquid-fill slider-liquid-fill-v${isDragging ? " is-dragging" : ""}${isPulsing ? " is-pulsing" : ""}`}
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            height: `${fillPct}%`,
            borderRadius: fillPct > 94 ? 17 : "4px 4px 17px 17px",
            zIndex: 1,
          }}
        >
          <span className="slider-liquid-bulge" aria-hidden="true" />
        </div>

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
