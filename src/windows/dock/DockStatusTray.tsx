import { Leaf, Volume2, VolumeX, Wifi, WifiOff, Zap } from "lucide-react";
import type { RefObject } from "react";
import type { AppsTranslator, AudioStateDto, SystemStatusDto, TimerStateDto } from "./types";

export interface DockStatusTrayProps {
  statusClusterRef: RefObject<HTMLButtonElement | null>;
  active: boolean;
  effectiveBaseSize: number;
  sysStatus: SystemStatusDto;
  timer: TimerStateDto;
  audio: AudioStateDto;
  timeStr: string;
  dateStr: string;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onToggleControlCenter: () => void;
  t: AppsTranslator;
}

export function DockStatusTray({
  statusClusterRef,
  active,
  effectiveBaseSize,
  sysStatus,
  timer,
  audio,
  timeStr,
  dateStr,
  onMouseEnter,
  onMouseLeave,
  onToggleControlCenter,
  t,
}: DockStatusTrayProps) {
  return (
    <>
      {/* Divider before Windows Status Tray */}
      <div
        style={{
          width: 1,
          height: Math.round(effectiveBaseSize * 0.58),
          margin: "0 3px",
          background: "rgba(255, 255, 255, 0.22)",
          flexShrink: 0,
        }}
      />

      {/* Built-in Windows System Status Tray (click toggles Control Center) */}
      <button
        ref={statusClusterRef}
        type="button"
        className={`dock-status-cluster ${active ? "active" : ""}`}
        onMouseEnter={onMouseEnter}
        onMouseLeave={onMouseLeave}
        onClick={(e) => {
          e.stopPropagation();
          onToggleControlCenter();
        }}
      >
        <span
          style={{
            fontSize: 11,
            fontWeight: 700,
            letterSpacing: "0.02em",
            opacity: 0.92,
          }}
        >
          {sysStatus.keyboardLayout}
        </span>

        {timer.running && <span className="dock-timer-dot" title={t("dock.timerActive")} />}

        {sysStatus.hasBattery && (() => {
          const isEnergySaver = Boolean(sysStatus.energySaverOn);
          const isLowBattery = !isEnergySaver && sysStatus.batteryPct <= 18;
          const batteryBorderColor = isEnergySaver ? "#fb923c" : "rgba(255,255,255,0.55)";
          const batteryFillBg = isEnergySaver ? undefined : isLowBattery ? "#f87171" : "#34d399";
          const batteryTitle = `${t("dock.batteryTitle", { pct: sysStatus.batteryPct })}${
            isEnergySaver
              ? ` · ${t("dock.batteryEnergySaver")}`
              : isLowBattery
              ? ` · ${t("dock.batteryLow")}`
              : ""
          }${sysStatus.batteryCharging ? ` · ${t("dock.batteryCharging")}` : ""}`;

          return (
            <div
              style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
              title={batteryTitle}
            >
              <div style={{ display: "inline-flex", alignItems: "center" }}>
                <div
                  className={isEnergySaver ? "battery-saver-shell" : undefined}
                  style={{
                    position: "relative",
                    width: 24,
                    height: 12,
                    borderRadius: 4,
                    borderWidth: 1.4,
                    borderStyle: "solid",
                    borderColor: batteryBorderColor,
                    padding: 1.5,
                    display: "flex",
                    alignItems: "center",
                  }}
                >
                  <div
                    className={isEnergySaver ? "battery-saver-fill" : undefined}
                    style={{
                      height: "100%",
                      width: `${Math.max(8, sysStatus.batteryPct)}%`,
                      borderRadius: 2,
                      background: batteryFillBg,
                    }}
                  />
                  {sysStatus.batteryCharging ? (
                    <Zap
                      size={8}
                      fill={isEnergySaver ? "#1c1104" : "#ffffff"}
                      color={isEnergySaver ? "#1c1104" : "#ffffff"}
                      style={{
                        position: "absolute",
                        left: "50%",
                        top: "50%",
                        transform: "translate(-50%, -50%)",
                        zIndex: 1,
                      }}
                    />
                  ) : (
                    isEnergySaver && (
                      <Leaf
                        size={7.5}
                        strokeWidth={2.6}
                        color="#1c1104"
                        style={{
                          position: "absolute",
                          left: "50%",
                          top: "50%",
                          transform: "translate(-50%, -50%)",
                          zIndex: 1,
                        }}
                      />
                    )
                  )}
                </div>
                <div
                  style={{
                    width: 2,
                    height: 5,
                    marginLeft: 1,
                    borderRadius: "0 1.5px 1.5px 0",
                    background: batteryBorderColor,
                    flexShrink: 0,
                  }}
                />
              </div>
              <span
                className={`tabular-nums${isEnergySaver ? " battery-saver-label" : ""}`}
                style={{ fontSize: 11, fontWeight: 650 }}
              >
                {sysStatus.batteryPct}
              </span>
            </div>
          );
        })()}

        <div
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            opacity: 0.92,
          }}
        >
          {sysStatus.wifiConnected ? <Wifi size={13.5} /> : <WifiOff size={13.5} opacity={0.55} />}
          {audio.muted ? <VolumeX size={14} opacity={0.7} /> : <Volume2 size={14} />}
        </div>

        <div
          className="tabular-nums"
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "flex-end",
            lineHeight: 1.15,
            paddingLeft: 2,
          }}
        >
          <span style={{ fontSize: 11.5, fontWeight: 650 }}>{timeStr}</span>
          <span
            style={{
              fontSize: 9.5,
              color: "rgba(255,255,255,0.68)",
              textTransform: "capitalize",
            }}
          >
            {dateStr}
          </span>
        </div>
      </button>
    </>
  );
}
