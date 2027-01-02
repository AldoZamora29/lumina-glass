import { invoke } from "@tauri-apps/api/core";
import {
  ArrowUpFromLine,
  Bell,
  Bluetooth,
  Check,
  ChevronLeft,
  ChevronRight,
  FolderOpen,
  Gamepad2,
  HardDrive,
  Keyboard,
  Layers,
  Loader2,
  Mouse,
  X,
} from "lucide-react";
import {
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type MouseEvent,
  type RefObject,
} from "react";
import earbudsCasePng from "../../assets/bt/earbuds-case.png";
import earbudsPng from "../../assets/bt/earbuds.png";
import headphonesPng from "../../assets/bt/headphones.png";
import speakerPng from "../../assets/bt/speaker.png";
import { createTranslator, type ResolvedLanguage } from "../../shared/i18n";
import { NOTCH_I18N } from "../../shared/i18n/notch";
import {
  resolveBluetoothVisualKind,
  type BluetoothVisualKind,
} from "./btVisuals";
import type { NotificationItemDto } from "./NotchNotificationsTab";
import {
  formatDriveCapacity,
  type LiveActivityItem,
  type VirtualDesktopStateDto,
} from "./useNotchLiveActivities";
import "./notch-live.css";

function getBatteryColor(pct: number): string {
  if (pct <= 20) return "#f87171";
  if (pct <= 45) return "#fbbf24";
  return "#34d399";
}

function BatteryRing({ pct, size = 16 }: { pct: number; size?: number }) {
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  const stroke = 2.1;
  const r = (size - stroke) / 2;
  const circ = 2 * Math.PI * r;
  const offset = circ * (1 - clamped / 100);
  const color = getBatteryColor(clamped);
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      style={{ transform: "rotate(-90deg)", flexShrink: 0 }}
      aria-hidden="true"
    >
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke="rgba(255,255,255,0.2)"
        strokeWidth={stroke}
      />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke={color}
        strokeWidth={stroke}
        strokeLinecap="round"
        strokeDasharray={circ}
        strokeDashoffset={offset}
        style={{ transition: "stroke-dashoffset 320ms cubic-bezier(0.22, 1, 0.36, 1)" }}
      />
    </svg>
  );
}

function BluetoothVisualAsset({
  kind,
  connected,
}: {
  kind: BluetoothVisualKind;
  connected: boolean;
}) {
  if (kind === "earbuds") {
    return (
      <img
        src={earbudsPng}
        alt=""
        draggable={false}
        className={`notch-live-bt-png ${connected ? "" : "disconnected"}`}
      />
    );
  }
  if (kind === "headphones") {
    return (
      <img
        src={headphonesPng}
        alt=""
        draggable={false}
        className={`notch-live-bt-png ${connected ? "" : "disconnected"}`}
      />
    );
  }
  if (kind === "speaker") {
    return (
      <img
        src={speakerPng}
        alt=""
        draggable={false}
        className={`notch-live-bt-png ${connected ? "" : "disconnected"}`}
      />
    );
  }

  return (
    <div className={`notch-live-icon ${connected ? "" : "disconnected"}`}>
      {kind === "mouse" ? (
        <Mouse size={15} />
      ) : kind === "keyboard" ? (
        <Keyboard size={15} />
      ) : kind === "gamepad" ? (
        <Gamepad2 size={15} />
      ) : (
        <Bluetooth size={15} />
      )}
    </div>
  );
}

function sanitizeAccentHex(hex: string): string {
  return /^#[0-9a-fA-F]{3,8}$/.test(hex) ? hex : "#38bdf8";
}

function formatElapsedTimer(startedAtUnixMs: number, nowMs: number): string {
  if (!Number.isFinite(startedAtUnixMs) || startedAtUnixMs <= 0) return "0:00";
  const totalSec = Math.max(0, Math.floor((nowMs - startedAtUnixMs) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export interface NotchLiveActivityBannerProps {
  lang: ResolvedLanguage;
  activity: LiveActivityItem;
  bannerRef: RefObject<HTMLDivElement | null>;
  onDismiss: () => void;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onVirtualDesktopChanged: (next: VirtualDesktopStateDto) => void;
  onOpenNotification?: (item: NotificationItemDto) => void;
  onDismissNotification?: (id: string | number) => void;
  onFocusAgent?: (hwnd: number) => void;
  progressPaused?: boolean;
  notifAccentHex?: string;
}

export function NotchLiveActivityBanner({
  lang,
  activity,
  bannerRef,
  onDismiss,
  onMouseEnter,
  onMouseLeave,
  onVirtualDesktopChanged,
  onOpenNotification,
  onDismissNotification,
  onFocusAgent,
  progressPaused = false,
  notifAccentHex,
}: NotchLiveActivityBannerProps) {
  const t = useMemo(() => createTranslator(NOTCH_I18N, lang), [lang]);
  const [ejectState, setEjectState] = useState<"idle" | "busy" | "done" | "error">("idle");
  const [ejectMsg, setEjectMsg] = useState<string>("");
  const [vdBusy, setVdBusy] = useState(false);
  const [notifIconBroken, setNotifIconBroken] = useState(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    setEjectState("idle");
    setEjectMsg("");
    setNotifIconBroken(false);
  }, [activity.key]);

  const isAgentTicking =
    activity.kind === "ai-agent" &&
    (activity.payload.status === "thinking" || activity.payload.status === "working");

  useEffect(() => {
    if (!isAgentTicking) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [isAgentTicking, activity.key]);

  useEffect(() => {
    if (activity.kind === "ai-agent" && activity.payload.status === "done") {
      setNowMs(Date.now());
    }
  }, [activity.kind, activity.kind === "ai-agent" ? activity.payload.status : ""]);

  const stopAnd = (e: MouseEvent, fn: () => void) => {
    e.stopPropagation();
    fn();
  };

  const handleOpenUsb = (letter: string) => {
    void invoke("open_usb_drive", { letter }).catch(() => {});
    onDismiss();
  };

  const handleEjectUsb = (letter: string) => {
    if (ejectState === "busy" || ejectState === "done") return;
    setEjectState("busy");
    setEjectMsg("");
    void invoke<string>("eject_usb_drive", { letter })
      .then(() => {
        setEjectState("done");
        setEjectMsg(t("live.usbEjected"));
      })
      .catch(() => {
        setEjectState("error");
        setEjectMsg(t("live.usbEjectError"));
      });
  };

  const handleSwitchDesktop = (delta: -1 | 1) => {
    if (vdBusy) return;
    setVdBusy(true);
    void invoke<VirtualDesktopStateDto>("switch_virtual_desktop", { delta })
      .then((next) => {
        if (next && next.available) {
          onVirtualDesktopChanged(next);
        }
      })
      .catch(() => {})
      .finally(() => setVdBusy(false));
  };

  return (
    <div
      ref={bannerRef}
      className="notch-live-inline"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      {activity.kind === "bluetooth" && (() => {
        const bt = activity.payload;
        const kind = resolveBluetoothVisualKind(bt.name, bt.category, bt.isAudio);
        const showCaseBadge = kind === "earbuds" && bt.connected;
        const casePct = bt.caseBatteryPct ?? null;
        return (
          <>
            <BluetoothVisualAsset kind={kind} connected={bt.connected} />
            <div className="notch-live-meta">
              <div className={`notch-live-kicker ${bt.connected ? "" : "muted"}`}>
                <span className={`notch-live-dot ${bt.connected ? "on" : ""}`} />
                {bt.connected ? t("live.btConnected") : t("live.btDisconnected")}
              </div>
              <div className="notch-live-title" title={bt.name}>
                {bt.name}
              </div>
            </div>

            {bt.connected && (bt.batteryPct !== null || showCaseBadge) && (
              <div className="notch-live-batteries">
                {bt.batteryPct !== null && (
                  <div
                    className={`notch-live-battery-chip ${bt.batteryPct <= 20 ? "low" : ""}`}
                    title={t("live.btBattery", { pct: bt.batteryPct })}
                  >
                    <BatteryRing pct={bt.batteryPct} size={15} />
                    <span>{bt.batteryPct}%</span>
                  </div>
                )}

                {showCaseBadge && (
                  <div
                    className={`notch-live-case-chip ${
                      casePct !== null && casePct <= 20 ? "low" : ""
                    } ${casePct === null ? "unknown" : ""}`}
                    title={
                      casePct !== null
                        ? t("live.btCaseBattery", { pct: casePct })
                        : t("live.btCaseUnavailable")
                    }
                  >
                    <img
                      src={earbudsCasePng}
                      alt=""
                      draggable={false}
                      className="notch-live-case-png"
                    />
                    {casePct !== null ? (
                      <>
                        <span className="notch-live-case-pct">{casePct}%</span>
                        <span className="notch-live-case-bar" aria-hidden="true">
                          <span
                            className="notch-live-case-bar-fill"
                            style={{
                              width: `${Math.max(8, Math.min(100, casePct))}%`,
                              background: getBatteryColor(casePct),
                            }}
                          />
                        </span>
                      </>
                    ) : (
                      <span className="notch-live-case-pct">—</span>
                    )}
                  </div>
                )}
              </div>
            )}

            <button
              type="button"
              className="shelf-icon-btn"
              aria-label={t("live.dismissAria")}
              onClick={(e) => stopAnd(e, onDismiss)}
              style={{ width: 20, height: 20, flexShrink: 0 }}
            >
              <X size={12} />
            </button>
          </>
        );
      })()}

      {activity.kind === "usb" && (() => {
        const connected = activity.payload.action === "connected";
        const { drive } = activity.payload;
        const cap = formatDriveCapacity(drive.totalBytes, drive.freeBytes);
        const title = `${drive.letter}: · ${drive.label || t("live.usbDefaultLabel")}`;
        return (
          <>
            <div className={`notch-live-icon usb ${connected ? "" : "disconnected"}`}>
              <HardDrive size={15} />
            </div>
            <div className="notch-live-meta">
              <div className={`notch-live-kicker usb ${connected ? "" : "muted"}`}>
                {connected ? t("live.usbConnected") : t("live.usbDisconnected")}
              </div>
              <div className="notch-live-title">{title}</div>
              <div className="notch-live-sub">
                {ejectMsg || [drive.fileSystem, cap].filter(Boolean).join(" · ")}
              </div>
            </div>
            {connected && (
              <div className="notch-live-actions">
                <button
                  type="button"
                  className="notch-live-action-btn"
                  onClick={(e) => stopAnd(e, () => handleOpenUsb(drive.letter))}
                  disabled={ejectState === "busy" || ejectState === "done"}
                >
                  <FolderOpen size={11} />
                  {t("live.usbOpen")}
                </button>
                <button
                  type="button"
                  className="notch-live-action-btn eject"
                  onClick={(e) => stopAnd(e, () => handleEjectUsb(drive.letter))}
                  disabled={ejectState === "busy" || ejectState === "done"}
                >
                  {ejectState === "busy" ? (
                    <Loader2 size={11} style={{ animation: "spin 0.8s linear infinite" }} />
                  ) : ejectState === "done" ? (
                    <Check size={11} />
                  ) : (
                    <ArrowUpFromLine size={11} />
                  )}
                  {ejectState === "busy"
                    ? t("live.usbEjecting")
                    : ejectState === "done"
                    ? t("live.usbEjected")
                    : t("live.usbEject")}
                </button>
              </div>
            )}
            <button
              type="button"
              className="shelf-icon-btn"
              aria-label={t("live.dismissAria")}
              onClick={(e) => stopAnd(e, onDismiss)}
              style={{ width: 20, height: 20, flexShrink: 0 }}
            >
              <X size={12} />
            </button>
          </>
        );
      })()}

      {activity.kind === "notification" && (() => {
        const item = activity.payload;
        const barColor =
          notifAccentHex && /^#[0-9a-fA-F]{6}$/.test(notifAccentHex)
            ? notifAccentHex
            : "var(--accent)";
        return (
          <div
            role="button"
            tabIndex={0}
            className="notch-live-notif-row"
            onClick={(e) => {
              e.stopPropagation();
              onOpenNotification?.(item);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                e.stopPropagation();
                onOpenNotification?.(item);
              }
            }}
          >
            <div className="notch-live-icon notif">
              {item.iconDataUrl && !notifIconBroken ? (
                <img
                  src={item.iconDataUrl}
                  alt=""
                  draggable={false}
                  onError={() => setNotifIconBroken(true)}
                  style={{ width: "100%", height: "100%", objectFit: "contain", padding: 3 }}
                />
              ) : (
                <Bell size={15} color={barColor} />
              )}
            </div>
            <div className="notch-live-meta">
              <div className="notch-live-kicker" style={{ color: barColor }}>
                {item.appName || t("toast.defaultApp")}
              </div>
              <div className="notch-live-title" title={item.title || item.body}>
                {item.title || item.body}
              </div>
              {item.title && item.body && (
                <div className="notch-live-sub" title={item.body}>
                  {item.body}
                </div>
              )}
            </div>
            <button
              type="button"
              className="shelf-icon-btn"
              aria-label={t("toast.dismissAria")}
              onClick={(e) => {
                e.stopPropagation();
                if (onDismissNotification) {
                  onDismissNotification(item.id);
                } else {
                  onDismiss();
                }
              }}
              style={{ width: 20, height: 20, flexShrink: 0 }}
            >
              <X size={12} />
            </button>
            <div className="notch-notif-progress-track is-inline" aria-hidden="true">
              <div
                key={activity.key}
                className={`notch-notif-progress-fill${progressPaused ? " is-paused" : ""}`}
                style={
                  {
                    ["--notif-dur" as string]: `${Math.max(400, activity.durationMs)}ms`,
                    ["--notif-color" as string]: barColor,
                  } as CSSProperties
                }
              />
            </div>
          </div>
        );
      })()}

      {activity.kind === "ai-agent" && (() => {
        const agent = activity.payload;
        const accent = sanitizeAccentHex(agent.accentHex);
        const statusLabel =
          agent.status === "thinking"
            ? t("agentThinking")
            : agent.status === "working"
            ? t("agentWorking")
            : t("agentDone");
        const elapsed = formatElapsedTimer(agent.startedAtUnixMs, nowMs);
        return (
          <div
            role="button"
            tabIndex={0}
            className={`notch-live-agent-row status-${agent.status}`}
            style={{ "--agent-accent": accent } as CSSProperties}
            title={t("agentFocusHint")}
            onClick={(e) => {
              e.stopPropagation();
              onFocusAgent?.(agent.hwnd);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                e.stopPropagation();
                onFocusAgent?.(agent.hwnd);
              }
            }}
          >
            <div className={`notch-agent-orb status-${agent.status}`} aria-hidden="true">
              <span className="notch-agent-orb-halo" />
              <span className="notch-agent-orb-ring" />
              <span className="notch-agent-orb-core">
                {agent.status === "done" && (
                  <Check size={13} strokeWidth={3} className="notch-agent-orb-check" />
                )}
              </span>
            </div>

            <div className="notch-live-meta">
              <div className="notch-live-agent-kicker">
                <span className="notch-live-agent-name">{agent.agentName}</span>
                <span className="notch-live-agent-sep" aria-hidden="true">
                  ·
                </span>
                <span className="notch-live-agent-status">{statusLabel}</span>
              </div>
              {agent.detail && (
                <div className="notch-live-sub notch-live-agent-detail" title={agent.detail}>
                  {agent.detail}
                </div>
              )}
            </div>

            <span className="notch-live-agent-timer tabular-nums">{elapsed}</span>

            <button
              type="button"
              className="shelf-icon-btn notch-live-agent-dismiss"
              aria-label={t("agentDismiss")}
              title={t("agentDismiss")}
              onClick={(e) => stopAnd(e, onDismiss)}
              style={{ width: 20, height: 20, flexShrink: 0 }}
            >
              <X size={12} />
            </button>
          </div>
        );
      })()}

      {activity.kind === "virtual-desktop" && (() => {
        const vd = activity.payload;
        const label = t("live.vdesktopLabel", {
          current: vd.currentIndex,
          total: vd.totalCount,
        });
        const maxDots = Math.min(8, Math.max(1, vd.totalCount));
        return (
          <>
            <div className="notch-live-icon">
              <Layers size={15} />
            </div>
            <div className="notch-live-meta">
              <div className="notch-live-title">
                {vd.currentName ? `${vd.currentName} · ${vd.currentIndex}/${vd.totalCount}` : label}
              </div>
              {vd.totalCount > 1 && (
                <div className="notch-live-vd-dots" aria-hidden="true">
                  {Array.from({ length: maxDots }).map((_, idx) => (
                    <span
                      key={idx}
                      className={`notch-live-vd-dot ${idx + 1 === vd.currentIndex ? "active" : ""}`}
                    />
                  ))}
                </div>
              )}
            </div>
            <div className="notch-live-actions">
              <button
                type="button"
                className="notch-live-vd-nav"
                aria-label={t("live.vdesktopPrevAria")}
                disabled={vdBusy || vd.currentIndex <= 1}
                onClick={(e) => stopAnd(e, () => handleSwitchDesktop(-1))}
              >
                <ChevronLeft size={13} />
              </button>
              <button
                type="button"
                className="notch-live-vd-nav"
                aria-label={t("live.vdesktopNextAria")}
                disabled={vdBusy || vd.currentIndex >= vd.totalCount}
                onClick={(e) => stopAnd(e, () => handleSwitchDesktop(1))}
              >
                <ChevronRight size={13} />
              </button>
            </div>
          </>
        );
      })()}
    </div>
  );
}
