import { ArrowDown, ArrowUp, Cpu, Gauge, MemoryStick, Network } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { FrameTelemetry } from "../../engine/LiquidGlassCanvas";
import { createTranslator, type ResolvedLanguage } from "../../shared/i18n";
import { NOTCH_I18N } from "../../shared/i18n/notch";

export interface GpuMetric {
  name: string;
  utilizationPct: number;
}

export interface SystemMetrics {
  cpuPct: number;
  ramPct: number;
  ramUsedGb: number;
  ramTotalGb: number;
  gpus: GpuMetric[];
  uptimeSec: number;
  netRxKbps?: number;
  netTxKbps?: number;
}

export const EMPTY_METRICS: SystemMetrics = {
  cpuPct: 0,
  ramPct: 0,
  ramUsedGb: 0,
  ramTotalGb: 0,
  gpus: [],
  uptimeSec: 0,
  netRxKbps: 0,
  netTxKbps: 0,
};

function formatNetSpeed(kbps: number): string {
  const safe = Number.isFinite(kbps) && kbps > 0 ? kbps : 0;
  if (safe < 1024) {
    return `${safe < 10 ? safe.toFixed(1) : safe.toFixed(0)} KB/s`;
  }
  return `${(safe / 1024).toFixed(1)} MB/s`;
}

export interface MetricsPoint {
  cpu: number;
  ram: number;
  gpu: number;
}

export interface Diagnostics {
  backend: string;
  adapterName: string;
  monitorWidth: number;
  monitorHeight: number;
  activeRegions: number;
}

interface MetricsTabProps {
  lang?: ResolvedLanguage;
  metrics: SystemMetrics;
  history: MetricsPoint[];
  diag: Diagnostics | null;
  telemetry: FrameTelemetry;
}

function Sparkline({
  values,
  color,
  idSuffix,
}: {
  values: number[];
  color: string;
  idSuffix: string;
}) {
  const pts = values.length >= 2 ? values : [0, ...(values.length === 1 ? values : [0])];
  const w = 120;
  const h = 42;
  const stepX = w / Math.max(1, pts.length - 1);

  const coords = pts.map((v, i) => {
    const x = i * stepX;
    const clamped = Math.max(0, Math.min(100, v));
    const y = h - 3 - (clamped / 100) * (h - 7);
    return { x, y };
  });

  const linePath = coords
    .map((p, idx) => `${idx === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`)
    .join(" ");
  const areaPath = `${linePath} L${w},${h} L0,${h} Z`;
  const gradId = `spark-${idSuffix}`;

  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="none"
      style={{ width: "100%", height: 34, display: "block" }}
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.34" />
          <stop offset="100%" stopColor={color} stopOpacity="0.02" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill={`url(#${gradId})`} />
      <path
        d={linePath}
        fill="none"
        stroke={color}
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function formatUptime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function MetricsTab({ lang = "es", metrics, history, diag, telemetry }: MetricsTabProps) {
  const [hoveredCard, setHoveredCard] = useState<"cpu" | "ram" | "gpu" | null>(null);
  const [mounted, setMounted] = useState(false);
  const t = useMemo(() => createTranslator(NOTCH_I18N, lang), [lang]);

  useEffect(() => {
    const raf = window.requestAnimationFrame(() => setMounted(true));
    return () => window.cancelAnimationFrame(raf);
  }, []);

  const primaryGpuPct = metrics.gpus.reduce(
    (maxVal, g) => Math.max(maxVal, g.utilizationPct),
    0
  );

  return (
    <div
      style={{
        flex: 1,
        display: "flex",
        flexDirection: "column",
        gap: 8,
        minHeight: 0,
        opacity: mounted ? 1 : 0,
        transform: mounted ? "translateY(0)" : "translateY(4px)",
        transition: "opacity 220ms ease, transform 240ms var(--ease-fluid)",
      }}
    >
      {/* Top 3 Hardware Cards */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8, flex: 1 }}>
        {/* CPU */}
        <div
          className="glass-tile stagger-item"
          onMouseEnter={() => setHoveredCard("cpu")}
          onMouseLeave={() => setHoveredCard(null)}
          style={{
            ["--stagger-i" as string]: 0,
            padding: "10px 10px 8px",
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            borderColor: hoveredCard === "cpu" ? "var(--accent-border)" : undefined,
            boxShadow: hoveredCard === "cpu" ? "0 0 14px var(--accent-soft)" : undefined,
            transition: "border-color 180ms ease, box-shadow 180ms ease",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span
              style={{
                fontSize: 10.5,
                fontWeight: 650,
                color: "var(--text-secondary)",
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
              }}
            >
              <Cpu size={12} color="var(--accent)" /> CPU
            </span>
            <span className="tabular-nums" style={{ fontSize: 16, fontWeight: 700 }}>
              {metrics.cpuPct.toFixed(0)}%
            </span>
          </div>

          <Sparkline
            values={history.map((p) => p.cpu)}
            color="var(--accent)"
            idSuffix="cpu"
          />

          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <div
              style={{
                width: "100%",
                height: 3,
                borderRadius: 999,
                background: "rgba(255,255,255,0.1)",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  height: "100%",
                  width: `${Math.max(0, Math.min(100, metrics.cpuPct))}%`,
                  borderRadius: 999,
                  background: "var(--accent)",
                  transition: "width 320ms var(--ease-fluid)",
                }}
              />
            </div>
            <div style={{ fontSize: 10, color: "rgba(255,255,255,0.5)" }}>
              {t("metrics.cpuLoad")}
            </div>
          </div>
        </div>

        {/* RAM */}
        <div
          className="glass-tile stagger-item"
          onMouseEnter={() => setHoveredCard("ram")}
          onMouseLeave={() => setHoveredCard(null)}
          style={{
            ["--stagger-i" as string]: 1,
            padding: "10px 10px 8px",
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            borderColor: hoveredCard === "ram" ? "rgba(167, 139, 250, 0.45)" : undefined,
            boxShadow: hoveredCard === "ram" ? "0 0 14px rgba(167, 139, 250, 0.16)" : undefined,
            transition: "border-color 180ms ease, box-shadow 180ms ease",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span
              style={{
                fontSize: 10.5,
                fontWeight: 650,
                color: "var(--text-secondary)",
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
              }}
            >
              <MemoryStick size={12} color="#a78bfa" /> RAM
            </span>
            <span className="tabular-nums" style={{ fontSize: 16, fontWeight: 700 }}>
              {metrics.ramPct.toFixed(0)}%
            </span>
          </div>

          <Sparkline
            values={history.map((p) => p.ram)}
            color="#a78bfa"
            idSuffix="ram"
          />

          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <div
              style={{
                width: "100%",
                height: 3,
                borderRadius: 999,
                background: "rgba(255,255,255,0.1)",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  height: "100%",
                  width: `${Math.max(0, Math.min(100, metrics.ramPct))}%`,
                  borderRadius: 999,
                  background: "#a78bfa",
                  transition: "width 320ms var(--ease-fluid)",
                }}
              />
            </div>
            <div className="tabular-nums" style={{ fontSize: 10, color: "rgba(255,255,255,0.55)" }}>
              {metrics.ramUsedGb.toFixed(1)} / {metrics.ramTotalGb.toFixed(0)} GB
            </div>
          </div>
        </div>

        {/* GPU (Dual/Hybrid-aware) */}
        <div
          className="glass-tile stagger-item"
          onMouseEnter={() => setHoveredCard("gpu")}
          onMouseLeave={() => setHoveredCard(null)}
          style={{
            ["--stagger-i" as string]: 2,
            padding: "10px 10px 8px",
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            borderColor: hoveredCard === "gpu" ? "rgba(52, 211, 153, 0.45)" : undefined,
            boxShadow: hoveredCard === "gpu" ? "0 0 14px rgba(52, 211, 153, 0.16)" : undefined,
            transition: "border-color 180ms ease, box-shadow 180ms ease",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span
              style={{
                fontSize: 10.5,
                fontWeight: 650,
                color: "var(--text-secondary)",
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
              }}
            >
              <Gauge size={12} color="#34d399" /> GPU
            </span>
            <span className="tabular-nums" style={{ fontSize: 16, fontWeight: 700 }}>
              {primaryGpuPct.toFixed(0)}%
            </span>
          </div>

          <Sparkline
            values={history.map((p) => p.gpu)}
            color="#34d399"
            idSuffix="gpu"
          />

          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 3,
              fontSize: 9.5,
              color: "rgba(255,255,255,0.62)",
            }}
          >
            {metrics.gpus.length > 0 ? (
              metrics.gpus.slice(0, 2).map((g, idx) => (
                <div
                  key={`${g.name}-${idx}`}
                  className="tabular-nums"
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 2,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: 4,
                    }}
                  >
                    <span
                      style={{
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {g.name}
                    </span>
                    <span style={{ fontWeight: 650 }}>{g.utilizationPct.toFixed(0)}%</span>
                  </div>
                  <div
                    style={{
                      width: "100%",
                      height: 3,
                      borderRadius: 999,
                      background: "rgba(255,255,255,0.1)",
                      overflow: "hidden",
                    }}
                  >
                    <div
                      style={{
                        height: "100%",
                        width: `${Math.max(0, Math.min(100, g.utilizationPct))}%`,
                        borderRadius: 999,
                        background: "#34d399",
                        transition: "width 320ms var(--ease-fluid)",
                      }}
                    />
                  </div>
                </div>
              ))
            ) : (
              <span>{t("metrics.noPdh")}</span>
            )}
          </div>
        </div>
      </div>

      {/* Network Throughput Row */}
      <div
        className="glass-tile tabular-nums"
        style={{
          padding: "6px 11px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          fontSize: 10.5,
          color: "rgba(255, 255, 255, 0.82)",
          flexShrink: 0,
        }}
      >
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
            fontWeight: 650,
            color: "var(--text-secondary)",
          }}
        >
          <Network size={12} color="#38bdf8" />
          {t("metrics.network")}
        </span>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 12 }}>
          <span
            title={t("metrics.downloadSpeed")}
            style={{ display: "inline-flex", alignItems: "center", gap: 3, color: "#6ee7b7", fontWeight: 600 }}
          >
            <ArrowDown size={11} />
            {formatNetSpeed(metrics.netRxKbps ?? 0)}
          </span>
          <span
            title={t("metrics.uploadSpeed")}
            style={{ display: "inline-flex", alignItems: "center", gap: 3, color: "#7dd3fc", fontWeight: 600 }}
          >
            <ArrowUp size={11} />
            {formatNetSpeed(metrics.netTxKbps ?? 0)}
          </span>
        </div>
      </div>

      {/* Bottom Compact Telemetry Bar (Uptime + Liquid Glass Engine) */}
      <div
        className="glass-tile tabular-nums"
        style={{
          padding: "7px 11px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          fontSize: 10.5,
          color: "rgba(255, 255, 255, 0.72)",
        }}
      >
        <span
          style={{
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
            maxWidth: 235,
          }}
        >
          {diag?.backend ?? "DXGI"} · {diag?.adapterName ?? "GPU"}
        </span>
        <span style={{ display: "inline-flex", gap: 10, flexShrink: 0 }}>
          <span>{t("metrics.uptime", { time: formatUptime(metrics.uptimeSec) })}</span>
          <span>F#{telemetry.seq}</span>
          <span>Luma {(telemetry.avgLuma * 100).toFixed(0)}%</span>
        </span>
      </div>
    </div>
  );
}
