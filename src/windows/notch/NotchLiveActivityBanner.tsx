import { invoke } from "@tauri-apps/api/core";
import {
  ArrowUpFromLine,
  BatteryCharging,
  Bluetooth,
  Check,
  ChevronLeft,
  ChevronRight,
  FolderOpen,
  Gamepad2,
  HardDrive,
  Headphones,
  Keyboard,
  Layers,
  Loader2,
  Mouse,
  Speaker,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState, type RefObject } from "react";
import { createTranslator, type ResolvedLanguage } from "../../shared/i18n";
import { NOTCH_I18N } from "../../shared/i18n/notch";
import {
  formatDriveCapacity,
  type LiveActivityItem,
  type VirtualDesktopStateDto,
} from "./useNotchLiveActivities";
import "./notch-live.css";

function BluetoothCategoryIcon({ category, isAudio }: { category: string; isAudio: boolean }) {
  const low = category.toLowerCase();
  if (low.includes("head") || low.includes("ear") || isAudio) {
    if (low.includes("speak")) return <Speaker size={14} />;
    return <Headphones size={14} />;
  }
  if (low.includes("mouse")) return <Mouse size={14} />;
  if (low.includes("key")) return <Keyboard size={14} />;
  if (low.includes("game") || low.includes("control")) return <Gamepad2 size={14} />;
  return <Bluetooth size={14} />;
}

export interface NotchLiveActivityBannerProps {
  lang: ResolvedLanguage;
  activity: LiveActivityItem;
  bannerRef: RefObject<HTMLDivElement | null>;
  onDismiss: () => void;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onVirtualDesktopChanged: (next: VirtualDesktopStateDto) => void;
}

export function NotchLiveActivityBanner({
  lang,
  activity,
  bannerRef,
  onDismiss,
  onMouseEnter,
  onMouseLeave,
  onVirtualDesktopChanged,
}: NotchLiveActivityBannerProps) {
  const t = useMemo(() => createTranslator(NOTCH_I18N, lang), [lang]);
  const [ejectState, setEjectState] = useState<"idle" | "busy" | "done" | "error">("idle");
  const [ejectMsg, setEjectMsg] = useState<string>("");
  const [vdBusy, setVdBusy] = useState(false);

  useEffect(() => {
    setEjectState("idle");
    setEjectMsg("");
  }, [activity.key]);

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
      className="notch-live-banner"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      {activity.kind === "bluetooth" && (
        <>
          <div className={`notch-live-icon ${activity.payload.connected ? "" : "disconnected"}`}>
            <BluetoothCategoryIcon
              category={activity.payload.category}
              isAudio={activity.payload.isAudio}
            />
          </div>
          <div className="notch-live-meta">
            <div className={`notch-live-kicker ${activity.payload.connected ? "" : "muted"}`}>
              {activity.payload.connected ? t("live.btConnected") : t("live.btDisconnected")}
            </div>
            <div className="notch-live-title">{activity.payload.name}</div>
          </div>
          {activity.payload.batteryPct !== null && (
            <div
              className={`notch-live-battery ${activity.payload.batteryPct <= 20 ? "low" : ""}`}
              title={t("live.btBattery", { pct: activity.payload.batteryPct })}
            >
              <BatteryCharging size={11} />
              {activity.payload.batteryPct}%
            </div>
          )}
          <button
            type="button"
            className="shelf-icon-btn"
            aria-label={t("live.dismissAria")}
            onClick={onDismiss}
            style={{ width: 20, height: 20, flexShrink: 0 }}
          >
            <X size={12} />
          </button>
        </>
      )}

      {activity.kind === "usb" && (() => {
        const connected = activity.payload.action === "connected";
        const { drive } = activity.payload;
        const cap = formatDriveCapacity(drive.totalBytes, drive.freeBytes);
        const title = `${drive.letter}: · ${drive.label || t("live.usbDefaultLabel")}`;
        return (
          <>
            <div className={`notch-live-icon usb ${connected ? "" : "disconnected"}`}>
              <HardDrive size={14} />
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
                  onClick={() => handleOpenUsb(drive.letter)}
                  disabled={ejectState === "busy" || ejectState === "done"}
                >
                  <FolderOpen size={11} />
                  {t("live.usbOpen")}
                </button>
                <button
                  type="button"
                  className="notch-live-action-btn eject"
                  onClick={() => handleEjectUsb(drive.letter)}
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
              onClick={onDismiss}
              style={{ width: 20, height: 20, flexShrink: 0 }}
            >
              <X size={12} />
            </button>
          </>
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
              <Layers size={14} />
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
                onClick={() => handleSwitchDesktop(-1)}
              >
                <ChevronLeft size={13} />
              </button>
              <button
                type="button"
                className="notch-live-vd-nav"
                aria-label={t("live.vdesktopNextAria")}
                disabled={vdBusy || vd.currentIndex >= vd.totalCount}
                onClick={() => handleSwitchDesktop(1)}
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
