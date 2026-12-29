import type { CSSProperties, ReactNode } from "react";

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
      <input
        type="range"
        className="glass-range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        style={{ "--range-pct": `${pct}%` } as CSSProperties}
        onChange={(e) => onChange(parseFloat(e.target.value))}
      />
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
