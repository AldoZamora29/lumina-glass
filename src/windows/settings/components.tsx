import { useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { useSliderLiquidDeform } from "../../components/useSliderLiquidDeform";

export function SectionHeader({
  title,
  subtitle,
  action,
}: {
  title: string;
  subtitle: string;
  action?: ReactNode;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "space-between",
        gap: 12,
      }}
    >
      <div>
        <h1 style={{ margin: 0, fontSize: 18, fontWeight: 700, letterSpacing: "-0.02em" }}>
          {title}
        </h1>
        <p style={{ margin: "3px 0 0", fontSize: 12, color: "rgba(255,255,255,0.62)" }}>
          {subtitle}
        </p>
      </div>
      {action}
    </div>
  );
}

export function SettingSlider({
  label,
  hint,
  value,
  min,
  max,
  step,
  digits = 2,
  suffix = "",
  disabled = false,
  onChange,
}: {
  label: string;
  hint?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  digits?: number;
  suffix?: string;
  disabled?: boolean;
  onChange: (v: number) => void;
}) {
  const pct = max > min ? Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100)) : 0;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const valueRef = useRef(value);
  valueRef.current = value;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  const { fillRef, trackDeformRef, pulseImpulse, pulseEdge } = useSliderLiquidDeform({
    axis: "horizontal",
    value: pct,
    disabled,
    intensity: 0.75,
  });
  const pulseImpulseRef = useRef(pulseImpulse);
  pulseImpulseRef.current = pulseImpulse;
  const pulseEdgeRef = useRef(pulseEdge);
  pulseEdgeRef.current = pulseEdge;

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (disabledRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      const raw = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : -e.deltaY;
      const dir = raw >= 0 ? 1 : -1;
      const nextRaw = valueRef.current + dir * step;
      const clamped = Math.max(min, Math.min(max, Number(nextRaw.toFixed(6))));
      const span = max - min;
      if (span > 0) {
        pulseImpulseRef.current((clamped - valueRef.current) / span, "wheel");
      }
      if (nextRaw <= min) pulseEdgeRef.current(-1);
      else if (nextRaw >= max) pulseEdgeRef.current(1);
      onChangeRef.current(clamped);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
    };
  }, [max, min, step]);

  return (
    <label
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 5,
        opacity: disabled ? 0.45 : 1,
        pointerEvents: disabled ? "none" : "auto",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: "rgba(255,255,255,0.9)" }}>
          {label}
        </span>
        <span className="tabular-nums" style={{ fontSize: 11.5, fontWeight: 700, color: "var(--accent)" }}>
          {value.toFixed(digits)}
          {suffix}
        </span>
      </div>
      <div ref={wrapRef} className="glass-range-liquid-wrap">
        <div ref={trackDeformRef} className="glass-range-liquid-track">
          <div
            ref={fillRef}
            aria-hidden="true"
            style={{
              position: "absolute",
              left: 0,
              top: "50%",
              transform: "translateY(-50%)",
              height: 6,
              width: `${pct}%`,
              borderRadius: 999,
              pointerEvents: "none",
              opacity: 0,
            }}
          />
          <input
            type="range"
            className="glass-range"
            min={min}
            max={max}
            step={step}
            value={value}
            disabled={disabled}
            style={{ "--range-pct": `${pct}%`, position: "relative", zIndex: 1 } as CSSProperties}
            onPointerDown={() => {
              draggingRef.current = true;
            }}
            onPointerUp={() => {
              draggingRef.current = false;
            }}
            onPointerCancel={() => {
              draggingRef.current = false;
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" || e.key === "ArrowDown" || e.key === "Home") {
                if (value <= min) pulseEdge(-1);
              } else if (e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "End") {
                if (value >= max) pulseEdge(1);
              }
            }}
            onChange={(e) => {
              const nextVal = parseFloat(e.target.value);
              const span = max - min;
              if (span > 0) {
                pulseImpulse(
                  (nextVal - valueRef.current) / span,
                  draggingRef.current ? "drag" : "click"
                );
              }
              if (nextVal <= min) pulseEdge(-1);
              else if (nextVal >= max) pulseEdge(1);
              onChange(nextVal);
            }}
          />
        </div>
      </div>
      {hint && <span style={{ fontSize: 10, color: "rgba(255,255,255,0.48)" }}>{hint}</span>}
    </label>
  );
}

export function SettingToggle({
  label,
  desc,
  checked,
  disabled = false,
  onChange,
}: {
  label: string;
  desc?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      className="settings-toggle-row"
      onClick={() => {
        if (!disabled) onChange(!checked);
      }}
      style={{
        width: "100%",
        background: "transparent",
        border: "none",
        textAlign: "left",
        fontFamily: "inherit",
        borderRadius: 8,
        opacity: disabled ? 0.45 : 1,
        cursor: disabled ? "default" : "pointer",
      }}
    >
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 12.5, fontWeight: 550, color: "rgba(255,255,255,0.92)" }}>
          {label}
        </div>
        {desc && <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.52)", marginTop: 1 }}>{desc}</div>}
      </div>
      <div
        aria-hidden="true"
        className={`settings-switch ${checked ? "on" : ""}`}
        style={checked ? { background: "var(--accent)" } : undefined}
      >
        <div className="settings-switch-knob" />
      </div>
    </button>
  );
}

export function DiagItem({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div
      className="settings-diag-tile"
      style={{
        padding: "8px 10px",
        borderRadius: 10,
        background: "rgba(255,255,255,0.04)",
        border: "1px solid rgba(255,255,255,0.08)",
      }}
    >
      <div style={{ fontSize: 10, color: "rgba(255,255,255,0.5)" }}>{label}</div>
      <div
        className="tabular-nums"
        style={{
          fontSize: 11.5,
          fontWeight: 600,
          marginTop: 2,
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        }}
        title={value}
      >
        {value}
      </div>
      {sub && (
        <div
          className="tabular-nums"
          style={{
            fontSize: 9.5,
            color: "rgba(255,255,255,0.48)",
            marginTop: 2,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
          title={sub}
        >
          {sub}
        </div>
      )}
    </div>
  );
}
