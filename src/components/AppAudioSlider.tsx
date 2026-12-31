import { useEffect, useRef } from "react";
import { AnimatedVolumeIcon } from "./AnimatedSliderIcons";
import { useSliderLiquidDeform, type SliderImpulseSource } from "./useSliderLiquidDeform";
import "./slider-liquid.css";

export interface AppAudioSliderProps {
  id: string;
  name: string;
  volume: number; // 0..100
  muted: boolean;
  isDragging: boolean;
  hovered: boolean;
  muteTooltip: string;
  unmuteTooltip: string;
  onHoverChange: (hovered: boolean) => void;
  onVolumeChange: (val: number) => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  onToggleMute: () => void;
}

export function AppAudioSlider({
  id,
  name,
  volume,
  muted,
  isDragging,
  hovered,
  muteTooltip,
  unmuteTooltip,
  onHoverChange,
  onVolumeChange,
  onDragStart,
  onDragEnd,
  onToggleMute,
}: AppAudioSliderProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const interactionSourceRef = useRef<SliderImpulseSource>("drag");
  const isRowHovered = hovered || isDragging;
  const clamped = Math.max(0, Math.min(100, Math.round(volume)));
  const effectivePct = muted ? 0 : clamped;

  const { fillRef, trackDeformRef, pulseImpulse, pulseEdge } = useSliderLiquidDeform({
    axis: "horizontal",
    value: effectivePct / 100,
    intensity: 0.9,
  });

  const clampedRef = useRef(clamped);
  clampedRef.current = clamped;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const onVolumeChangeRef = useRef(onVolumeChange);
  onVolumeChangeRef.current = onVolumeChange;
  const pulseImpulseRef = useRef(pulseImpulse);
  pulseImpulseRef.current = pulseImpulse;
  const pulseEdgeRef = useRef(pulseEdge);
  pulseEdgeRef.current = pulseEdge;

  // Non-passive wheel support for smooth per-app scroll volume adjustment
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const base = mutedRef.current ? 0 : clampedRef.current;
      const step = e.shiftKey ? 10 : 4;
      const dir = e.deltaY < 0 ? 1 : -1;
      const next = Math.max(0, Math.min(100, base + dir * step));
      if (next === base) {
        if ((dir < 0 && base <= 0) || (dir > 0 && base >= 100)) {
          pulseEdgeRef.current(dir);
        }
        return;
      }
      pulseImpulseRef.current((next - base) / 100, "wheel");
      onVolumeChangeRef.current(next);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const setTrackRef = (node: HTMLDivElement | null) => {
    wrapRef.current = node;
    trackDeformRef.current = node;
  };

  return (
    <div
      data-app-audio-id={id}
      className="cc-row-enter"
      onMouseEnter={() => onHoverChange(true)}
      onMouseLeave={() => onHoverChange(false)}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "2px 2px",
        width: "100%",
        minWidth: 0,
        borderRadius: 8,
        background: isRowHovered ? "rgba(255, 255, 255, 0.065)" : "transparent",
        transition: "background 140ms ease",
      }}
    >
      <span
        title={name}
        style={{
          width: 72,
          fontSize: 11.5,
          fontWeight: 550,
          color: "rgba(255,255,255,0.92)",
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
          flexShrink: 0,
        }}
      >
        {name}
      </span>

      <div ref={setTrackRef} className="cc-app-slider-wrap slider-liquid-track">
        <div
          ref={fillRef}
          className={`cc-app-slider-fill slider-liquid-fill slider-liquid-fill-h${
            isDragging ? " is-dragging" : ""
          }`}
          style={{ width: `${effectivePct}%` }}
        >
          <span className="slider-liquid-bulge" aria-hidden="true" />
        </div>
        <input
          type="range"
          className="cc-app-slider-overlay"
          min={0}
          max={100}
          value={effectivePct}
          aria-label={name}
          title={`${name}: ${effectivePct}%`}
          onPointerDown={() => {
            interactionSourceRef.current = "click";
            onDragStart();
          }}
          onPointerMove={() => {
            if (isDragging) {
              interactionSourceRef.current = "drag";
            }
          }}
          onPointerUp={() => {
            onDragEnd();
          }}
          onPointerCancel={() => {
            onDragEnd();
          }}
          onBlur={() => {
            if (isDragging) {
              onDragEnd();
            }
          }}
          onKeyDown={(e) => {
            interactionSourceRef.current = "key";
            if (
              (e.key === "ArrowLeft" || e.key === "ArrowDown" || e.key === "Home") &&
              effectivePct <= 0
            ) {
              pulseEdge(-1);
            } else if (
              (e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "End") &&
              effectivePct >= 100
            ) {
              pulseEdge(1);
            }
          }}
          onChange={(e) => {
            const next = Math.max(0, Math.min(100, Number(e.target.value)));
            const delta = (next - effectivePct) / 100;
            const source = interactionSourceRef.current;
            if (Math.abs(delta) > 0) {
              pulseImpulse(delta, source);
            }
            if (next <= 0 && effectivePct > 0) {
              pulseEdge(-1);
            } else if (next >= 100 && effectivePct < 100) {
              pulseEdge(1);
            }
            if (source === "click") {
              interactionSourceRef.current = "drag";
            }
            onVolumeChange(next);
          }}
        />
      </div>

      <button
        type="button"
        className="shelf-icon-btn"
        onClick={onToggleMute}
        title={muted ? unmuteTooltip : muteTooltip}
        aria-label={`${muted ? unmuteTooltip : muteTooltip}: ${name}`}
      >
        <AnimatedVolumeIcon
          value={clamped}
          muted={muted}
          active={isDragging}
          size={13}
        />
      </button>
    </div>
  );
}
