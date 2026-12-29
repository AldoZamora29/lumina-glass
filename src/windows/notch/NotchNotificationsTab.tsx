import { invoke } from "@tauri-apps/api/core";
import { ArrowLeft, Bell, BellOff, ExternalLink, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export interface NotificationItemDto {
  id: string | number;
  appName: string;
  aumid: string;
  title: string;
  body: string;
  iconDataUrl?: string | null;
  timestampMs: number;
}

export interface NotificationsStateDto {
  accessStatus: "allowed" | "denied" | "unspecified";
  items: NotificationItemDto[];
  latestNew?: NotificationItemDto | null;
  suppressActive?: boolean;
}

export const EMPTY_NOTIFICATIONS_STATE: NotificationsStateDto = {
  accessStatus: "unspecified",
  items: [],
  latestNew: null,
  suppressActive: false,
};

function formatRelativeTime(timestampMs: number, nowMs: number): string {
  if (!timestampMs || !Number.isFinite(timestampMs)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 45) return "Ahora";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `Hace ${diffMin} m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `Hace ${diffHr} h`;
  const diffDays = Math.floor(diffHr / 24);
  return `Hace ${diffDays} d`;
}

interface NotchNotificationsTabProps {
  state: NotificationsStateDto;
  nowMs: number;
  onDismiss: (id: string | number) => void;
  onClearAll: () => void;
  onBack: () => void;
  onOpenApp?: (item: NotificationItemDto) => void;
}

export function NotchNotificationsTab({
  state,
  nowMs,
  onDismiss,
  onClearAll,
  onBack,
  onOpenApp,
}: NotchNotificationsTabProps) {
  const { accessStatus, items, suppressActive } = state;
  const [dismissingIds, setDismissingIds] = useState<string[]>([]);
  const [clearingAll, setClearingAll] = useState(false);
  const [brokenIcons, setBrokenIcons] = useState<Record<string, boolean>>({});
  const dismissTimersRef = useRef<Map<string, number>>(new Map());
  const clearAllTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const timers = dismissTimersRef.current;
    return () => {
      for (const tid of timers.values()) {
        window.clearTimeout(tid);
      }
      timers.clear();
      if (clearAllTimerRef.current !== null) {
        window.clearTimeout(clearAllTimerRef.current);
        clearAllTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (items.length === 0 && clearingAll) {
      setClearingAll(false);
    }
  }, [items.length, clearingAll]);

  const handleClearAll = () => {
    if (clearingAll) return;
    setClearingAll(true);
    if (clearAllTimerRef.current !== null) {
      window.clearTimeout(clearAllTimerRef.current);
    }
    clearAllTimerRef.current = window.setTimeout(() => {
      clearAllTimerRef.current = null;
      onClearAll();
      setClearingAll(false);
    }, 150);
  };

  const handleDismiss = (id: string | number) => {
    const key = String(id);
    if (dismissTimersRef.current.has(key)) return;
    setDismissingIds((prev) => (prev.includes(key) ? prev : [...prev, key]));
    const tid = window.setTimeout(() => {
      dismissTimersRef.current.delete(key);
      setDismissingIds((prev) => prev.filter((x) => x !== key));
      onDismiss(id);
    }, 140);
    dismissTimersRef.current.set(key, tid);
  };

  return (
    <div
      className="submenu-slide-in"
      style={{
        flex: 1,
        height: 221,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        gap: 7,
      }}
    >
      {/* Header */}
      <div
        style={{
          height: 26,
          flexShrink: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <button
            type="button"
            className="shelf-icon-btn"
            onClick={onBack}
            title="Volver"
            aria-label="Volver"
            style={{
              width: 24,
              height: 24,
              borderRadius: 999,
              background: "rgba(255,255,255,0.08)",
              color: "rgba(255,255,255,0.92)",
            }}
          >
            <ArrowLeft size={13} />
          </button>
          <Bell size={13} color="var(--accent)" />
          <span style={{ fontSize: 12, fontWeight: 680 }}>Notificaciones</span>
          {items.length > 0 && (
            <span
              className="tabular-nums"
              style={{
                fontSize: 9.5,
                fontWeight: 700,
                padding: "1px 6px",
                borderRadius: 999,
                background: "var(--accent-soft)",
                border: "1px solid var(--accent-border)",
                color: "#ffffff",
              }}
            >
              {items.length}
            </span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          {suppressActive && (
            <span
              title="Los banners nativos de Windows están silenciados"
              style={{
                fontSize: 9,
                fontWeight: 600,
                color: "var(--text-secondary)",
                background: "rgba(255,255,255,0.06)",
                border: "1px solid rgba(255,255,255,0.1)",
                padding: "2px 6px",
                borderRadius: 999,
              }}
            >
              En Notch
            </span>
          )}
          {items.length > 0 && (
            <button
              type="button"
              className="shelf-seg-btn"
              disabled={clearingAll}
              onClick={handleClearAll}
              style={{ fontSize: 10, padding: "3px 8px" }}
            >
              <Trash2 size={10.5} /> Limpiar todo
            </button>
          )}
        </div>
      </div>

      {/* Body */}
      {accessStatus === "denied" ? (
        <div
          className="glass-tile"
          style={{
            flex: 1,
            padding: 18,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
            textAlign: "center",
          }}
        >
          <BellOff size={24} color="#fca5a5" />
          <div style={{ fontSize: 12.5, fontWeight: 650 }}>
            Acceso a notificaciones desactivado
          </div>
          <div
            style={{
              fontSize: 11,
              color: "var(--text-secondary)",
              maxWidth: 320,
              lineHeight: 1.4,
            }}
          >
            Permite que Windows comparta tus notificaciones con las aplicaciones para verlas y responderlas desde el Notch.
          </div>
          <button
            type="button"
            className="shelf-seg-btn active"
            onClick={() => {
              void invoke("open_system_uri", {
                uri: "ms-settings:privacy-notifications",
              }).catch(() => {});
            }}
            style={{
              marginTop: 2,
              background: "var(--accent)",
              borderColor: "var(--accent-border)",
              color: "#ffffff",
              padding: "5px 12px",
            }}
          >
            Abrir ajustes de privacidad <ExternalLink size={11} />
          </button>
        </div>
      ) : items.length === 0 ? (
        <div
          className="glass-tile"
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 6,
            color: "var(--text-secondary)",
          }}
        >
          <Bell size={22} opacity={0.45} />
          <span style={{ fontSize: 12, fontWeight: 600 }}>Sin notificaciones pendientes</span>
          <span style={{ fontSize: 10.5, opacity: 0.72 }}>
            Cuando llegue una notificación aparecerá aquí
          </span>
        </div>
      ) : (
        <div
          className="glass-scroll"
          style={{
            flex: 1,
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
            gap: 5,
            paddingRight: 2,
          }}
        >
          {items.map((item, i) => {
            const key = String(item.id);
            const isExiting = dismissingIds.includes(key);
            const exiting = isExiting || clearingAll;
            const enterClass = i < 6 ? "notif-card-enter" : "";
            return (
            <div
              key={key}
              role="button"
              tabIndex={0}
              title={`Abrir ${item.appName || "aplicación"}`}
              className={`shelf-row notif-card-interactive ${exiting ? "notif-card-exiting" : enterClass}`.trim()}
              onClick={() => {
                if (!exiting) onOpenApp?.(item);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  if (!exiting) onOpenApp?.(item);
                }
              }}
              style={{
                padding: "7px 9px",
                display: "flex",
                alignItems: "flex-start",
                gap: 9,
                animationDelay: !exiting && i < 6 ? `${i * 28}ms` : undefined,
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
                  background: "rgba(255,255,255,0.1)",
                  border: "1px solid rgba(255,255,255,0.12)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                  marginTop: 1,
                }}
              >
                {item.iconDataUrl && !brokenIcons[item.iconDataUrl] ? (
                  <img
                    src={item.iconDataUrl}
                    alt=""
                    draggable={false}
                    onError={() => {
                      const src = item.iconDataUrl;
                      if (src) {
                        setBrokenIcons((prev) => (prev[src] ? prev : { ...prev, [src]: true }));
                      }
                    }}
                    style={{ width: "100%", height: "100%", objectFit: "contain" }}
                  />
                ) : (
                  <Bell size={13} style={{ opacity: 0.72 }} />
                )}
              </div>

              <div style={{ flex: 1, minWidth: 0 }}>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <span
                    style={{
                      fontSize: 9.5,
                      fontWeight: 650,
                      color: "var(--accent)",
                      textTransform: "uppercase",
                      letterSpacing: "0.04em",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {item.appName || "Aplicación"}
                  </span>
                  <span
                    className="tabular-nums"
                    style={{
                      fontSize: 9.5,
                      color: "var(--text-secondary)",
                      flexShrink: 0,
                    }}
                  >
                    {formatRelativeTime(item.timestampMs, nowMs)}
                  </span>
                </div>

                {item.title && (
                  <div
                    style={{
                      fontSize: 11.5,
                      fontWeight: 650,
                      color: "rgba(255,255,255,0.95)",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      marginTop: 1,
                    }}
                  >
                    {item.title}
                  </div>
                )}

                {item.body && (
                  <div
                    style={{
                      fontSize: 10.5,
                      color: "var(--text-secondary)",
                      lineHeight: 1.32,
                      display: "-webkit-box",
                      WebkitLineClamp: 2,
                      WebkitBoxOrient: "vertical",
                      overflow: "hidden",
                      marginTop: 1,
                    }}
                  >
                    {item.body}
                  </div>
                )}
              </div>

              <button
                type="button"
                className="shelf-icon-btn notif-dismiss-btn"
                title="Descartar notificación"
                aria-label="Descartar notificación"
                disabled={exiting}
                onClick={(e) => {
                  e.stopPropagation();
                  handleDismiss(item.id);
                }}
                style={{ width: 20, height: 20, flexShrink: 0, marginTop: -1 }}
              >
                <X size={11.5} />
              </button>
            </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
