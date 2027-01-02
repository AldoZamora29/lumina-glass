import { Bell, X } from "lucide-react";
import { useMemo, type CSSProperties, type RefObject } from "react";
import { createTranslator, type ResolvedLanguage } from "../../shared/i18n";
import { NOTCH_I18N } from "../../shared/i18n/notch";
import type { NotificationItemDto } from "./NotchNotificationsTab";

export interface NotchToastBannerProps {
  lang: ResolvedLanguage;
  toast: NotificationItemDto;
  toastRef: RefObject<HTMLDivElement | null>;
  iconBroken: boolean;
  onIconError: () => void;
  onOpen: () => void;
  onDismiss: (id: string | number) => void;
  durationMs?: number;
  progressKey?: string | number;
  paused?: boolean;
  accentHex?: string;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}

export function NotchToastBanner({
  lang,
  toast,
  toastRef,
  iconBroken,
  onIconError,
  onOpen,
  onDismiss,
  durationMs = 5000,
  progressKey,
  paused = false,
  accentHex,
  onMouseEnter,
  onMouseLeave,
}: NotchToastBannerProps) {
  const t = useMemo(() => createTranslator(NOTCH_I18N, lang), [lang]);
  const barColor =
    accentHex && /^#[0-9a-fA-F]{6}$/.test(accentHex) ? accentHex : "var(--accent)";

  return (
    <div
      ref={toastRef}
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        width: 336,
        padding: "8px 10px 10px",
        borderRadius: 16,
        background: "transparent",
        border: "none",
        boxShadow: "none",
        overflow: "hidden",
        display: "flex",
        alignItems: "center",
        gap: 9,
        zIndex: 5,
        cursor: "pointer",
        transformOrigin: "top left",
        opacity: 0,
      }}
    >
      <div
        style={{
          width: 28,
          height: 28,
          padding: 2,
          boxSizing: "border-box",
          borderRadius: 8,
          overflow: "hidden",
          background: "rgba(255,255,255,0.12)",
          border: "1px solid rgba(255,255,255,0.18)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        {toast.iconDataUrl && !iconBroken ? (
          <img
            src={toast.iconDataUrl}
            alt=""
            draggable={false}
            onError={onIconError}
            style={{ width: "100%", height: "100%", objectFit: "contain" }}
          />
        ) : (
          <Bell size={13} color={barColor} />
        )}
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div
          style={{
            fontSize: 9.5,
            fontWeight: 700,
            color: barColor,
            textTransform: "uppercase",
            letterSpacing: "0.04em",
          }}
        >
          {toast.appName || t("toast.defaultApp")}
        </div>
        <div
          style={{
            fontSize: 11.5,
            fontWeight: 650,
            color: "#ffffff",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
            textShadow: "0 1px 3px rgba(0,0,0,0.35)",
          }}
        >
          {toast.title || toast.body}
        </div>
        {toast.title && toast.body && (
          <div
            style={{
              fontSize: 10,
              color: "rgba(255,255,255,0.82)",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              textShadow: "0 1px 2px rgba(0,0,0,0.3)",
            }}
          >
            {toast.body}
          </div>
        )}
      </div>
      <button
        type="button"
        className="shelf-icon-btn"
        aria-label={t("toast.dismissAria")}
        onClick={(e) => {
          e.stopPropagation();
          onDismiss(toast.id);
        }}
        style={{ width: 20, height: 20, flexShrink: 0 }}
      >
        <X size={12} />
      </button>
      <div className="notch-notif-progress-track" aria-hidden="true">
        <div
          key={progressKey ?? String(toast.id)}
          className={`notch-notif-progress-fill${paused ? " is-paused" : ""}`}
          style={
            {
              ["--notif-dur" as string]: `${Math.max(400, durationMs)}ms`,
              ["--notif-color" as string]: barColor,
            } as CSSProperties
          }
        />
      </div>
    </div>
  );
}
