import { invoke } from "@tauri-apps/api/core";
import { Bell, Check, MicOff, Moon, Music2, Zap } from "lucide-react";
import { useMemo, type CSSProperties, type ReactNode, type RefObject } from "react";
import {
  createTranslator,
  getIntlLocale,
  type ResolvedLanguage,
} from "../../shared/i18n";
import { NOTCH_I18N } from "../../shared/i18n/notch";
import type { MediaState } from "./MusicTab";
import type { SystemStatusDto } from "./NotchControlTab";
import { renderWeatherIcon, type WeatherStateDto } from "./NotchWeatherTab";
import type { AiAgentActivityDto } from "./useNotchLiveActivities";
import {
  formatDownloadSpeed,
  type DownloadsStateDto,
  type NotchCapsuleTarget,
  type PrivacyStateDto,
} from "./types";

export interface NotchCompactHeaderProps {
  lang: ResolvedLanguage;
  showMusicLive: boolean;
  compactMedia: MediaState;
  validThumb: string | null;
  prevThumb: string | null;
  onThumbError: (url: string | null) => void;
  trackSwapSeq: number;
  trackSwapDir: 1 | -1;
  eqBurst: boolean;
  audioBands: number[];
  musicReactiveGlass: boolean;
  showWeatherChip: boolean;
  weather: WeatherStateDto;
  showClock: boolean;
  clock24h: boolean;
  now: Date;
  privacy: PrivacyStateDto;
  onToggleMicMute: () => void;
  downloads: DownloadsStateDto;
  dndEnabled: boolean;
  showPomoLive: boolean;
  pomoRemainingSec: number;
  pomoTotalSec: number;
  pomoRunning: boolean;
  pomoFinished: boolean;
  onDismissTimerFinished: () => void;
  showBatteryChip: boolean;
  sysStatus: SystemStatusDto;
}

export function useNotchCompactHeader({
  lang,
  showMusicLive,
  compactMedia,
  validThumb,
  prevThumb,
  onThumbError,
  trackSwapSeq,
  trackSwapDir,
  eqBurst,
  audioBands,
  musicReactiveGlass,
  showWeatherChip,
  weather,
  showClock,
  clock24h,
  now,
  privacy,
  onToggleMicMute,
  downloads,
  dndEnabled,
  showPomoLive,
  pomoRemainingSec,
  pomoTotalSec,
  pomoRunning,
  pomoFinished,
  onDismissTimerFinished,
  showBatteryChip,
  sysStatus,
}: NotchCompactHeaderProps): ReactNode {
  const t = useMemo(() => createTranslator(NOTCH_I18N, lang), [lang]);

  const batPct = Math.max(0, Math.min(100, Math.round(sysStatus.batteryPct)));
  const isEnergySaver = Boolean(sysStatus.energySaverOn);
  const batColor = isEnergySaver
    ? "#fb923c"
    : sysStatus.batteryCharging
    ? "#34d399"
    : batPct <= 15
    ? "#f87171"
    : batPct <= 25
    ? "#fbbf24"
    : "rgba(255,255,255,0.9)";
  const batLabelColor = isEnergySaver
    ? "#fdba74"
    : sysStatus.batteryCharging
    ? "#6ee7b7"
    : batPct <= 15
    ? "#fca5a5"
    : batPct <= 25
    ? "#fde68a"
    : "rgba(255,255,255,0.86)";

  const weatherChip = showWeatherChip ? (
    <span
      title={
        weather.city
          ? t("compact.weatherIn", { city: weather.city })
          : t("compact.currentTemp")
      }
      className="tabular-nums"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 3,
        fontSize: 11.5,
        fontWeight: 600,
        color: "rgba(255,255,255,0.88)",
        flexShrink: 0,
      }}
    >
      {renderWeatherIcon(weather.weatherCode, 12, weather.isDay !== false)}
      <span>{Math.round(weather.tempC)}°</span>
    </span>
  ) : null;

  const batteryChip = showBatteryChip ? (
    <span
      title={t("compact.batteryTooltip", {
        pct: batPct,
        charging: sysStatus.batteryCharging ? t("compact.batteryCharging") : "",
        saver: isEnergySaver ? t("compact.batterySaver") : "",
      })}
      className="tabular-nums"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 3.5,
        fontSize: 11,
        fontWeight: 650,
        color: batLabelColor,
        flexShrink: 0,
      }}
    >
      <span style={{ display: "inline-flex", alignItems: "center" }}>
        <span
          className={isEnergySaver ? "battery-saver-shell" : undefined}
          style={{
            position: "relative",
            width: 15,
            height: 9,
            borderRadius: 2.5,
            border: `1px solid ${batColor}`,
            padding: 1,
            display: "inline-flex",
            alignItems: "center",
          }}
        >
          <span
            className={isEnergySaver ? "battery-saver-fill" : undefined}
            style={{
              position: "relative",
              overflow: "hidden",
              height: "100%",
              width: `${Math.max(8, batPct)}%`,
              borderRadius: 1.2,
              background: isEnergySaver
                ? "linear-gradient(90deg, #f59e0b 0%, #fb923c 100%)"
                : batColor,
            }}
          />
          {sysStatus.batteryCharging && (
            <Zap
              size={7}
              fill={isEnergySaver ? "#1c1104" : "#0b0f17"}
              color={isEnergySaver ? "#1c1104" : "#0b0f17"}
              style={{
                position: "absolute",
                left: "50%",
                top: "50%",
                transform: "translate(-50%, -50%)",
                zIndex: 1,
              }}
            />
          )}
        </span>
        <span
          style={{
            width: 1.5,
            height: 4,
            borderRadius: "0 1px 1px 0",
            background: batColor,
            marginLeft: 1,
            opacity: 0.75,
          }}
        />
      </span>
      <span className={isEnergySaver ? "battery-saver-label" : undefined}>{batPct}%</span>
    </span>
  ) : null;

  const clockStr = now.toLocaleTimeString(getIntlLocale(lang), {
    hour: clock24h ? "2-digit" : "numeric",
    minute: "2-digit",
    hour12: !clock24h,
  });

  const pomoBadge = `${Math.floor(Math.max(0, pomoRemainingSec) / 60)
    .toString()
    .padStart(2, "0")}:${(Math.max(0, pomoRemainingSec) % 60).toString().padStart(2, "0")}`;
  const pomoProgress =
    pomoTotalSec > 0 ? Math.max(0, Math.min(1, pomoRemainingSec / pomoTotalSec)) : 0;
  const miniRingR = 5.2;
  const miniRingC = 2 * Math.PI * miniRingR;
  const miniRingOffset = miniRingC * (1 - pomoProgress);
  const timerUrgent = pomoRunning && pomoRemainingSec > 0 && pomoRemainingSec <= 10;

  const timerPill = showPomoLive ? (
    pomoFinished ? (
      <span
        className="timer-pill-pop timer-finish-glow"
        onClick={(e) => {
          e.stopPropagation();
          onDismissTimerFinished();
        }}
        title={t("compact.timerDismissTooltip")}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 3.5,
          fontSize: 10.5,
          fontWeight: 700,
          color: "#6ee7b7",
          background: "rgba(52, 211, 153, 0.22)",
          border: "1px solid rgba(52, 211, 153, 0.45)",
          padding: "1.5px 6.5px",
          borderRadius: 999,
          flexShrink: 0,
        }}
      >
        <Bell size={10} className="timer-finish-bell" />
        <span>{t("compact.timerDone")}</span>
      </span>
    ) : (
      <span
        className={`tabular-nums timer-pill-pop ${timerUrgent ? "timer-urgent-pulse" : ""}`}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
          fontSize: 10.5,
          fontWeight: 680,
          color: timerUrgent
            ? "#fca5a5"
            : pomoRunning
            ? "#fbbf24"
            : "rgba(255,255,255,0.78)",
          background: timerUrgent
            ? "rgba(239, 68, 68, 0.2)"
            : "rgba(251, 191, 36, 0.14)",
          border: timerUrgent
            ? "1px solid rgba(248, 113, 113, 0.45)"
            : "1px solid rgba(251, 191, 36, 0.28)",
          padding: "1.5px 6px 1.5px 4.5px",
          borderRadius: 999,
          flexShrink: 0,
        }}
      >
        <svg width="13" height="13" style={{ transform: "rotate(-90deg)", flexShrink: 0 }}>
          <circle
            cx="6.5"
            cy="6.5"
            r={miniRingR}
            fill="none"
            stroke="rgba(255,255,255,0.18)"
            strokeWidth="1.6"
          />
          <circle
            cx="6.5"
            cy="6.5"
            r={miniRingR}
            fill="none"
            stroke={timerUrgent ? "#f87171" : pomoRunning ? "#fbbf24" : "rgba(255,255,255,0.65)"}
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeDasharray={miniRingC}
            strokeDashoffset={miniRingOffset}
            style={{ transition: "stroke-dashoffset 280ms ease" }}
          />
        </svg>
        <span>{pomoBadge}</span>
      </span>
    )
  ) : null;

  const hasLiveCompactFft =
    musicReactiveGlass && audioBands.some((b) => b > 0.02);
  const compactEqHeights = hasLiveCompactFft
    ? [
        Math.max(3, Math.round(3 + ((audioBands[0] + audioBands[1]) / 2) * 10)),
        Math.max(3, Math.round(3 + ((audioBands[2] + audioBands[3]) / 2) * 10)),
        Math.max(3, Math.round(3 + ((audioBands[4] + audioBands[5]) / 2) * 10)),
        Math.max(3, Math.round(3 + ((audioBands[6] + audioBands[7]) / 2) * 10)),
      ]
    : null;

  const activeDl = downloads.active[0] ?? null;
  const recentDl = downloads.recentCompleted[0] ?? null;

  const privacyDots = (privacy.micActive || privacy.camActive) ? (
    <span className="notch-chip-droplet-pop" style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
      {privacy.micActive && (
        <button
          type="button"
          className="privacy-dot mic"
          title={t("compact.micInUse", {
            apps: privacy.micApps.length ? `: ${privacy.micApps.join(", ")}` : "",
            muted: privacy.micMuted ? t("compact.micMutedSuffix") : "",
          })}
          aria-label={t("compact.micToggleAria")}
          onClick={(e) => {
            e.stopPropagation();
            onToggleMicMute();
          }}
          style={{
            width: privacy.micMuted ? 12 : 7,
            height: privacy.micMuted ? 12 : 7,
            padding: 0,
            border: "none",
            borderRadius: "50%",
            background: privacy.micMuted ? "rgba(239, 68, 68, 0.25)" : "#fb923c",
            boxShadow: privacy.micMuted ? "none" : "0 0 8px rgba(251, 146, 60, 0.85)",
            color: "#fca5a5",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            cursor: "pointer",
            flexShrink: 0,
          }}
        >
          {privacy.micMuted && <MicOff size={8} />}
        </button>
      )}
      {privacy.camActive && (
        <span
          className="privacy-dot cam"
          title={t("compact.camInUse", {
            apps: privacy.camApps.length ? `: ${privacy.camApps.join(", ")}` : "",
          })}
          style={{
            width: 7,
            height: 7,
            borderRadius: "50%",
            background: "#34d399",
            boxShadow: "0 0 8px rgba(52, 211, 153, 0.85)",
            flexShrink: 0,
          }}
        />
      )}
    </span>
  ) : null;

  const downloadsBadge = activeDl ? (
    <span
      className="download-ring-badge"
      title={t("compact.downloading", {
        name: activeDl.fileName,
        speed: formatDownloadSpeed(activeDl.speedKbps),
      })}
      style={{
        width: 13,
        height: 13,
        borderRadius: "50%",
        border: "2px solid rgba(56, 189, 248, 0.28)",
        borderTopColor: "#38bdf8",
        display: "inline-flex",
        flexShrink: 0,
        animation: "spin 0.9s linear infinite",
      }}
    />
  ) : recentDl ? (
    <button
      type="button"
      className="notch-chip-droplet-pop"
      title={t("compact.downloadDone", { name: recentDl.fileName })}
      aria-label={t("compact.downloadOpenAria")}
      onClick={(e) => {
        e.stopPropagation();
        invoke("reveal_in_explorer", { path: recentDl.path }).catch(() => {
          void invoke("reveal_shelf_file", { path: recentDl.path }).catch(() => {});
        });
      }}
      style={{
        width: 15,
        height: 15,
        padding: 0,
        borderRadius: "50%",
        border: "1px solid rgba(52, 211, 153, 0.55)",
        background: "rgba(52, 211, 153, 0.22)",
        color: "#6ee7b7",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        cursor: "pointer",
        flexShrink: 0,
      }}
    >
      <Check size={9} strokeWidth={3} />
    </button>
  ) : null;

  const dndIndicator = dndEnabled ? (
    <span
      title={t("compact.dndActive")}
      style={{
        display: "inline-flex",
        alignItems: "center",
        color: "#c4b5fd",
        flexShrink: 0,
      }}
    >
      <Moon size={11} />
    </span>
  ) : null;

  return (
    <>
      {/* Left: Music live activity or Weather */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "flex-start",
          gap: 6,
          minWidth: 0,
          overflow: "hidden",
        }}
      >
        {showMusicLive ? (
          <>
            <div
              style={{
                position: "relative",
                width: 20,
                height: 20,
                borderRadius: 5,
                overflow: "hidden",
                background: validThumb || prevThumb ? "transparent" : "rgba(255,255,255,0.12)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              {prevThumb && (
                <img
                  src={prevThumb}
                  alt=""
                  draggable={false}
                  style={{
                    position: "absolute",
                    inset: 0,
                    width: "100%",
                    height: "100%",
                    objectFit: "cover",
                  }}
                />
              )}
              {validThumb ? (
                <img
                  key={validThumb}
                  src={validThumb}
                  alt=""
                  draggable={false}
                  className="media-art-swap"
                  onError={() => onThumbError(compactMedia.thumbnailDataUrl)}
                  style={{
                    position: "absolute",
                    inset: 0,
                    width: "100%",
                    height: "100%",
                    objectFit: "cover",
                  }}
                />
              ) : (
                !prevThumb && <Music2 size={11} />
              )}
            </div>
            <span
              key={trackSwapSeq}
              className={trackSwapSeq > 0 ? "media-track-swap" : undefined}
              style={{
                ["--swap-dir" as string]: trackSwapDir,
                fontSize: 12,
                fontWeight: 600,
                color: "rgba(255,255,255,0.94)",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                minWidth: 0,
              }}
            >
              {compactMedia.title || compactMedia.sourceApp}
            </span>
            <div
              className={`eq-bars ${compactMedia.isPlaying ? "" : "paused"} ${eqBurst ? "swap-burst" : ""}`}
              style={{ flexShrink: 0 }}
            >
              {(compactEqHeights ?? [null, null, null, null]).map((h, i) => (
                <span
                  key={i}
                  className="eq-bar"
                  style={
                    h !== null
                      ? { height: `${h}px`, animation: "none", transition: "height 75ms linear" }
                      : undefined
                  }
                />
              ))}
            </div>
          </>
        ) : (
          weatherChip
        )}
      </div>

      {/* Center: Clock */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 5 }}>
        {showClock && (
          <span
            className="tabular-nums"
            style={{
              fontSize: 12.5,
              fontWeight: 650,
              letterSpacing: "-0.01em",
              color: "rgba(255,255,255,0.92)",
              whiteSpace: "nowrap",
            }}
          >
            {clockStr}
          </span>
        )}
      </div>

      {/* Right: Privacy + Downloads + DND + Timer + (Weather when music live) + Battery */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "flex-end",
          gap: showMusicLive ? 5 : 6,
          minWidth: 0,
        }}
      >
        {privacyDots}
        {downloadsBadge}
        {dndIndicator}
        {timerPill}
        {showMusicLive && weatherChip}
        {batteryChip}
      </div>
    </>
  );
}

export interface NotchCompactViewProps {
  lang: ResolvedLanguage;
  hasActiveDownload?: boolean;
  compactPillRef: RefObject<HTMLDivElement | null>;
  headerInnerRef?: RefObject<HTMLDivElement | null>;
  compactDims: NotchCapsuleTarget;
  smartPeekTarget: NotchCapsuleTarget;
  isMacNotch: boolean;
  expanded: boolean;
  smartHidden: boolean;
  isFullscreen: boolean;
  isMediaPulsing: boolean;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onExpand: () => void;
  headerInner: ReactNode;
  liveInlineContent?: ReactNode;
  activeAgent?: AiAgentActivityDto | null;
  onFocusAgent?: (hwnd: number) => void;
  compactAgentOrbOnly?: boolean;
}

export function NotchCompactView({
  lang,
  hasActiveDownload = false,
  compactPillRef,
  headerInnerRef,
  compactDims,
  isMacNotch,
  expanded,
  smartHidden,
  isMediaPulsing,
  onMouseEnter,
  onMouseLeave,
  onExpand,
  headerInner,
  liveInlineContent,
  activeAgent,
  onFocusAgent,
  compactAgentOrbOnly = false,
}: NotchCompactViewProps) {
  const t = useMemo(() => createTranslator(NOTCH_I18N, lang), [lang]);
  const showAgentPill = Boolean(
    activeAgent && activeAgent.active && activeAgent.status !== "idle"
  );
  const agentAccent =
    activeAgent && /^#[0-9a-fA-F]{3,8}$/.test(activeAgent.accentHex)
      ? activeAgent.accentHex
      : "#38bdf8";
  const agentStatusLabel =
    activeAgent?.status === "thinking"
      ? t("agentThinking")
      : activeAgent?.status === "working"
      ? t("agentWorking")
      : t("agentDone");

  return (
    <>
      {/* Compact Live-Activity Pill (morphs smoothly for inline Live Activities & expand/collapse) */}
      <div
        ref={compactPillRef}
        onMouseEnter={onMouseEnter}
        onMouseLeave={onMouseLeave}
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          width: compactDims.w,
          height: compactDims.h,
          borderRadius: isMacNotch
            ? `0px 0px ${compactDims.r}px ${compactDims.r}px`
            : `${compactDims.r}px`,
          overflow: "hidden",
          transformOrigin: "top left",
          zIndex: 2,
          display: "flex",
          flexDirection: "column",
          pointerEvents: smartHidden && !expanded ? "none" : "auto",
        }}
      >
        <div
          ref={headerInnerRef}
          style={{
            display: "flex",
            alignItems: "center",
            width: "100%",
            height: "100%",
            opacity: smartHidden && !expanded ? 0 : 1,
            pointerEvents: smartHidden && !expanded ? "none" : "auto",
            transition: "opacity 150ms var(--ease-spring, cubic-bezier(0.34, 1.56, 0.64, 1))",
          }}
        >
          {showAgentPill && activeAgent && (
            <button
              type="button"
              className={`notch-agent-pill notch-chip-droplet-pop status-${activeAgent.status}${compactAgentOrbOnly ? " orb-only" : ""}`}
              style={{
                ["--agent-accent" as string]: agentAccent,
                marginLeft: compactAgentOrbOnly ? 8 : 9,
                flexShrink: 0,
              } as CSSProperties}
              title={`${activeAgent.agentName} · ${agentStatusLabel} — ${t("agentFocusHint")}`}
              aria-label={`${activeAgent.agentName} · ${agentStatusLabel} — ${t("agentFocusHint")}`}
              onClick={(e) => {
                e.stopPropagation();
                onFocusAgent?.(activeAgent.hwnd);
              }}
            >
              <span className="notch-agent-pill-orb" aria-hidden="true">
                <span className="notch-agent-pill-core" />
                {activeAgent.status === "working" && (
                  <span className="notch-agent-pill-orbit" />
                )}
              </span>
              {!compactAgentOrbOnly && (
                <span className="notch-agent-pill-label">{activeAgent.agentName}</span>
              )}
            </button>
          )}
          <div
            role="button"
            tabIndex={0}
            className={isMediaPulsing && !expanded ? "media-pill-pulse" : undefined}
            aria-expanded={expanded}
            aria-label={t("compact.expandNotch")}
            onClick={onExpand}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onExpand();
              }
            }}
            style={{
              height: "100%",
              flex: 1,
              minWidth: 0,
              padding: showAgentPill ? "0 11px 0 8px" : "0 13px",
              border: "none",
              background: "transparent",
              color: "inherit",
              fontFamily: "inherit",
              textAlign: "left",
              display: "grid",
              gridTemplateColumns: "minmax(0, 1fr) auto minmax(0, 1fr)",
              alignItems: "center",
              gap: 8,
              cursor: "pointer",
            }}
          >
            {headerInner}
          </div>
        </div>
        {liveInlineContent}
        {hasActiveDownload && !expanded && (
          <div className="notch-dl-meniscus-track" aria-hidden="true">
            <div className="notch-dl-meniscus-fill" />
          </div>
        )}
      </div>
    </>
  );
}
