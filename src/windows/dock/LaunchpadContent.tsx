import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  AppWindow,
  Lock,
  LogOut,
  Moon,
  Pin,
  Power,
  RefreshCw,
  RotateCw,
  Search,
  Settings,
  X,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { createTranslator, resolveLanguage, type ResolvedLanguage } from "../../shared/i18n";
import { APPS_I18N } from "../../shared/i18n/apps";
import { EMPTY_METRICS, type SystemMetrics } from "../notch/MetricsTab";
import type { DockItemDto, InstalledAppEntry } from "./DockApp";

interface UserProfileDto {
  displayName: string;
  username: string;
  avatarDataUrl: string | null;
}

type ConfirmablePowerAction = "sleep" | "signout" | "restart" | "shutdown";

const CONFIRM_LABEL_KEYS: Record<ConfirmablePowerAction, keyof typeof APPS_I18N.es> = {
  sleep: "lp.confirmSleep",
  signout: "lp.confirmSignout",
  restart: "lp.confirmRestart",
  shutdown: "lp.confirmShutdown",
};

const FALLBACK_USER_PROFILE: UserProfileDto = {
  displayName: "",
  username: "",
  avatarDataUrl: null,
};

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "U";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

interface LaunchpadContentProps {
  openSeq: number;
  isOpen: boolean;
  lang?: ResolvedLanguage;
  columns: number;
  showMetrics: boolean;
  powerSaverMode?: boolean;
  installedApps: InstalledAppEntry[];
  loadingApps: boolean;
  dockItems: DockItemDto[];
  onDockItemsChange: (items: DockItemDto[]) => void;
  onRefreshApps?: () => void;
  onOpenSettings?: (section: string | null) => void;
  onClose: () => void;
}

function normalizeAppPath(p: string): string {
  return p.toLowerCase().replace(/^\\\\\?\\/, "").replace(/\//g, "\\");
}

function formatUptime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${h} h ${m} min`;
}

interface LaunchpadAppGridProps {
  apps: InstalledAppEntry[];
  loadingApps: boolean;
  pinnedByPath: Map<string, DockItemDto>;
  selectedIndex: number;
  openSeq: number;
  animateEntry: boolean;
  lang: ResolvedLanguage;
  onDockItemsChange: (items: DockItemDto[]) => void;
  onClose: () => void;
}

const LaunchpadAppGrid = memo(function LaunchpadAppGrid({
  apps,
  loadingApps,
  pinnedByPath,
  selectedIndex,
  openSeq,
  animateEntry,
  lang,
  onDockItemsChange,
  onClose,
}: LaunchpadAppGridProps) {
  const t = createTranslator(APPS_I18N, lang);
  if (loadingApps) {
    return (
      <div
        style={{
          gridColumn: "1 / -1",
          textAlign: "center",
          padding: 40,
          color: "var(--text-secondary)",
          fontSize: 12.5,
        }}
      >
        {t("lp.scanningApps")}
      </div>
    );
  }

  if (apps.length === 0) {
    return (
      <div
        style={{
          gridColumn: "1 / -1",
          textAlign: "center",
          padding: 40,
          color: "var(--text-secondary)",
          fontSize: 12.5,
        }}
      >
        {t("lp.noMatchingApps")}
      </div>
    );
  }

  return (
    <>
      {apps.map((app, idx) => {
        const pinnedItem = pinnedByPath.get(normalizeAppPath(app.targetPath)) ?? null;
        const isPinned = pinnedItem !== null;
        const isSelected = idx === selectedIndex;
        const togglePin = () => {
          if (pinnedItem) {
            void invoke<DockItemDto[]>("dock_unpin_item", { id: pinnedItem.id })
              .then(onDockItemsChange)
              .catch(() => {});
          } else {
            void invoke<DockItemDto[]>("dock_pin_item", {
              path: app.targetPath,
              name: app.name,
            })
              .then(onDockItemsChange)
              .catch(() => {});
          }
        };
        const shouldEnter = animateEntry && idx < 24;
        return (
          <div
            key={`${openSeq}:${app.targetPath}`}
            data-app-idx={idx}
            aria-selected={isSelected}
            className={`launchpad-app-tile${isSelected ? " selected" : ""}${
              shouldEnter ? " lp-tile-enter" : ""
            }`}
            style={shouldEnter ? { animationDelay: `${idx * 12}ms` } : undefined}
            title={app.name}
            onClick={() => {
              void invoke("dock_launch_new", { idOrPath: app.targetPath }).catch(() => {});
              onClose();
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              togglePin();
            }}
          >
            <button
              type="button"
              className={`launchpad-pin-btn ${isPinned ? "pinned" : ""}`}
              title={isPinned ? t("lp.unpinFromDock") : t("lp.pinToDock")}
              aria-label={
                isPinned
                  ? t("lp.unpinAria", { name: app.name })
                  : t("lp.pinAria", { name: app.name })
              }
              onClick={(e) => {
                e.stopPropagation();
                togglePin();
              }}
            >
              <Pin size={10} />
            </button>

            <div
              style={{
                width: 46,
                height: 46,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {app.iconDataUrl ? (
                <img
                  src={app.iconDataUrl}
                  alt=""
                  draggable={false}
                  decoding="async"
                  style={{
                    width: 44,
                    height: 44,
                    objectFit: "contain",
                  }}
                />
              ) : (
                <AppWindow size={32} color="rgba(255,255,255,0.8)" />
              )}
            </div>

            <span
              style={{
                fontSize: 11,
                fontWeight: 500,
                color: "rgba(255,255,255,0.9)",
                width: "100%",
                textAlign: "center",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {app.name}
            </span>
          </div>
        );
      })}
    </>
  );
});

export function LaunchpadContent({
  openSeq,
  isOpen,
  lang,
  columns,
  showMetrics,
  powerSaverMode = false,
  installedApps,
  loadingApps,
  dockItems,
  onDockItemsChange,
  onRefreshApps,
  onOpenSettings,
  onClose,
}: LaunchpadContentProps) {
  const resolvedLang = lang ?? resolveLanguage("auto");
  const t = createTranslator(APPS_I18N, resolvedLang);
  const [search, setSearch] = useState("");
  const [hasTypedSinceOpen, setHasTypedSinceOpen] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(-1);
  const [metrics, setMetrics] = useState<SystemMetrics>(EMPTY_METRICS);
  const [profile, setProfile] = useState<UserProfileDto>(FALLBACK_USER_PROFILE);
  const [brokenAvatar, setBrokenAvatar] = useState(false);
  const [confirmAction, setConfirmAction] = useState<ConfirmablePowerAction | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const gridScrollRef = useRef<HTMLDivElement | null>(null);
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;
  const confirmActionRef = useRef<ConfirmablePowerAction | null>(confirmAction);
  confirmActionRef.current = confirmAction;
  const confirmTimerRef = useRef<number | null>(null);

  const clearConfirmTimer = () => {
    if (confirmTimerRef.current !== null) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
  };

  const dismissConfirm = () => {
    clearConfirmTimer();
    setConfirmAction(null);
  };

  const executePowerAction = (action: "lock" | ConfirmablePowerAction) => {
    dismissConfirm();
    void invoke("trigger_power_action", { action }).catch(() => {});
    onClose();
  };

  const requestPowerAction = (action: ConfirmablePowerAction) => {
    if (confirmActionRef.current === action) {
      executePowerAction(action);
      return;
    }
    clearConfirmTimer();
    setConfirmAction(action);
    confirmTimerRef.current = window.setTimeout(() => {
      confirmTimerRef.current = null;
      setConfirmAction(null);
    }, 4500);
  };

  useEffect(() => {
    let cancelled = false;
    invoke<UserProfileDto>("get_user_profile")
      .then((dto) => {
        if (cancelled) return;
        const displayName = dto?.displayName?.trim() || "";
        setBrokenAvatar(false);
        setProfile({
          displayName,
          username: dto?.username ?? "",
          avatarDataUrl: dto?.avatarDataUrl ?? null,
        });
      })
      .catch(() => {
        if (!cancelled) {
          setProfile(FALLBACK_USER_PROFILE);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && isOpenRef.current && confirmActionRef.current !== null) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        clearConfirmTimer();
        setConfirmAction(null);
      }
    };
    window.addEventListener("keydown", onWindowKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onWindowKeyDown, true);
      clearConfirmTimer();
    };
  }, []);

  useEffect(() => {
    const unlistenMetrics = listen<SystemMetrics>("metrics:changed", (ev) => {
      if (isOpenRef.current) {
        setMetrics(ev.payload);
      }
    });
    return () => {
      void unlistenMetrics.then((f) => f());
    };
  }, []);

  useEffect(() => {
    if (!isOpen) {
      dismissConfirm();
      setSelectedIndex(-1);
      const resetTimer = window.setTimeout(() => {
        if (!isOpenRef.current) {
          setSearch("");
          setHasTypedSinceOpen(false);
          if (gridScrollRef.current) {
            gridScrollRef.current.scrollTop = 0;
          }
        }
      }, 240);
      return () => clearTimeout(resetTimer);
    }

    setHasTypedSinceOpen(false);
    dismissConfirm();
    const focusTimer = window.setTimeout(
      () => searchInputRef.current?.focus({ preventScroll: true }),
      150
    );
    const metricsTimer = window.setTimeout(() => {
      if (isOpenRef.current) {
        invoke<SystemMetrics>("get_system_metrics").then(setMetrics).catch(() => {});
      }
    }, 180);
    return () => {
      clearTimeout(focusTimer);
      clearTimeout(metricsTimer);
    };
  }, [isOpen, openSeq]);

  const pinnedByPath = useMemo(() => {
    const map = new Map<string, DockItemDto>();
    for (const item of dockItems) {
      if (item.pinned && item.exePath) {
        map.set(normalizeAppPath(item.exePath), item);
      }
    }
    return map;
  }, [dockItems]);

  const effectiveColumns = Math.max(6, Math.min(11, columns || 9));

  const filteredApps = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return installedApps;
    return installedApps.filter((a) => a.name.toLowerCase().includes(q));
  }, [installedApps, search]);

  useEffect(() => {
    if (search.trim().length > 0 && filteredApps.length > 0) {
      setSelectedIndex(0);
    } else {
      setSelectedIndex(-1);
    }
  }, [search, filteredApps.length]);

  useEffect(() => {
    if (selectedIndex < 0 || !isOpen) return;
    const el = gridScrollRef.current?.querySelector(`[data-app-idx="${selectedIndex}"]`);
    if (el instanceof HTMLElement) {
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [selectedIndex, isOpen]);

  return (
    <div
      onClick={() => {
        if (confirmAction !== null) {
          dismissConfirm();
        }
      }}
      style={{
        position: "relative",
        width: "100%",
        height: "100%",
        padding: 0,
        display: "flex",
        flexDirection: "column",
        gap: 12,
      }}
    >
      {/* Upper Main Capsule Content: Search + Installed Apps Grid */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          padding: "16px 18px 14px",
          borderRadius: 26,
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
          gap: 12,
        }}
      >
        {/* Top Search Input */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            background: "rgba(255, 255, 255, 0.085)",
            border: "1px solid rgba(255, 255, 255, 0.16)",
            borderRadius: 14,
            padding: "8px 13px",
          }}
        >
          <Search size={14} color="rgba(255,255,255,0.65)" />
          <input
            ref={searchInputRef}
            type="text"
            value={search}
            placeholder={t("lp.searchPlaceholder")}
            onChange={(e) => {
              setHasTypedSinceOpen(true);
              setSearch(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && confirmAction !== null) {
                e.stopPropagation();
                dismissConfirm();
                return;
              }
              if (filteredApps.length > 0) {
                if (e.key === "ArrowRight") {
                  e.preventDefault();
                  setSelectedIndex((prev) =>
                    prev < 0 ? 0 : Math.min(filteredApps.length - 1, prev + 1)
                  );
                  return;
                }
                if (e.key === "ArrowLeft") {
                  e.preventDefault();
                  setSelectedIndex((prev) => (prev < 0 ? 0 : Math.max(0, prev - 1)));
                  return;
                }
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSelectedIndex((prev) =>
                    prev < 0 ? 0 : Math.min(filteredApps.length - 1, prev + effectiveColumns)
                  );
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSelectedIndex((prev) =>
                    prev < 0 ? 0 : Math.max(0, prev - effectiveColumns)
                  );
                  return;
                }
                if (e.key === "Enter") {
                  const target =
                    selectedIndex >= 0 && selectedIndex < filteredApps.length
                      ? filteredApps[selectedIndex]
                      : filteredApps[0];
                  if (target) {
                    void invoke("dock_launch_new", { idOrPath: target.targetPath }).catch(() => {});
                    onClose();
                  }
                }
              }
            }}
            style={{
              flex: 1,
              background: "transparent",
              border: "none",
              outline: "none",
              color: "#ffffff",
              fontSize: 13.5,
              fontFamily: "inherit",
            }}
          />
          {search && (
            <button
              type="button"
              className="shelf-icon-btn lp-clear-pop"
              onClick={() => {
                setSearch("");
                setSelectedIndex(-1);
                searchInputRef.current?.focus({ preventScroll: true });
              }}
              title={t("lp.clearSearch")}
              aria-label={t("lp.clearSearch")}
            >
              <X size={13} />
            </button>
          )}
          {onRefreshApps && (
            <button
              type="button"
              className="shelf-icon-btn"
              onClick={onRefreshApps}
              disabled={loadingApps}
              title={t("lp.refreshApps")}
              aria-label={t("lp.refreshApps")}
              style={{ opacity: loadingApps ? 0.5 : 1 }}
            >
              <RefreshCw size={13} className={loadingApps ? "spin-anim" : undefined} />
            </button>
          )}
        </div>

        {/* Installed Apps Grid */}
        <div
          ref={gridScrollRef}
          className="glass-scroll"
          style={{
            flex: 1,
            minHeight: 0,
            display: "grid",
            gridTemplateColumns: `repeat(${effectiveColumns}, minmax(0, 1fr))`,
            gap: "10px 6px",
            alignContent: "start",
            padding: "3px 6px 4px 2px",
          }}
        >
          <LaunchpadAppGrid
            apps={filteredApps}
            loadingApps={loadingApps}
            pinnedByPath={pinnedByPath}
            selectedIndex={selectedIndex}
            openSeq={openSeq}
            animateEntry={
              openSeq > 0 && isOpen && !hasTypedSinceOpen && !search && !powerSaverMode
            }
            lang={resolvedLang}
            onDockItemsChange={onDockItemsChange}
            onClose={onClose}
          />
        </div>
      </div>

      {/* Bottom Liquid Glass Profile & Power Pill Capsule */}
      <div className="launchpad-profile-bar">
        {/* Left: User Avatar + Display Name */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            minWidth: 0,
            flex: "1 1 auto",
          }}
        >
          {profile.avatarDataUrl && !brokenAvatar ? (
            <img
              src={profile.avatarDataUrl}
              alt=""
              draggable={false}
              onError={() => setBrokenAvatar(true)}
              style={{
                width: 32,
                height: 32,
                borderRadius: "50%",
                objectFit: "cover",
                border: "1px solid rgba(255, 255, 255, 0.18)",
                flexShrink: 0,
              }}
            />
          ) : (
            <div
              aria-hidden="true"
              style={{
                width: 32,
                height: 32,
                borderRadius: "50%",
                background:
                  "linear-gradient(135deg, rgba(255, 255, 255, 0.18), rgba(255, 255, 255, 0.06))",
                border: "1px solid rgba(255, 255, 255, 0.18)",
                color: "#ffffff",
                fontSize: 12,
                fontWeight: 600,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
                letterSpacing: "0.02em",
              }}
            >
              {getInitials(profile.displayName || t("lp.fallbackUser"))}
            </div>
          )}
          <span
            title={
              profile.username
                ? `${profile.displayName || t("lp.fallbackUser")} (${profile.username})`
                : profile.displayName || t("lp.fallbackUser")
            }
            style={{
              fontSize: 13,
              fontWeight: 550,
              color: "#ffffff",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {profile.displayName || t("lp.fallbackUser")}
          </span>
        </div>

        {/* Center: Compact Inline Telemetry */}
        {showMetrics && (
          <div
            className="tabular-nums"
            style={{
              fontSize: 11,
              color: "rgba(255, 255, 255, 0.62)",
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
          >
            {t("lp.metricsLine", {
              cpu: metrics.cpuPct.toFixed(0),
              ram: metrics.ramPct.toFixed(0),
              uptime: formatUptime(metrics.uptimeSec),
            })}
          </div>
        )}

        {/* Right: Settings & Inline Power Actions */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 2,
            flexShrink: 0,
          }}
        >
          <button
            type="button"
            className="launchpad-action-icon"
            title={t("lp.settingsTitle")}
            aria-label={t("lp.settingsTitle")}
            onClick={(e) => {
              e.stopPropagation();
              dismissConfirm();
              if (onOpenSettings) {
                onOpenSettings("dock");
              } else {
                void invoke("open_settings_window", { section: "dock", origin: "dock" }).catch(() => {});
                onClose();
              }
            }}
          >
            <Settings size={16} />
          </button>

          <span
            aria-hidden="true"
            style={{
              width: 1,
              height: 18,
              background: "rgba(255, 255, 255, 0.14)",
              margin: "0 4px",
              flexShrink: 0,
            }}
          />

          <button
            type="button"
            className={`launchpad-action-icon ${confirmAction === "sleep" ? "confirming" : ""}`}
            title={t("lp.sleep")}
            aria-label={t("lp.sleep")}
            aria-pressed={confirmAction === "sleep"}
            onClick={(e) => {
              e.stopPropagation();
              requestPowerAction("sleep");
            }}
          >
            <Moon size={16} />
          </button>
          <button
            type="button"
            className={`launchpad-action-icon ${confirmAction === "signout" ? "confirming" : ""}`}
            title={t("lp.signout")}
            aria-label={t("lp.signout")}
            aria-pressed={confirmAction === "signout"}
            onClick={(e) => {
              e.stopPropagation();
              requestPowerAction("signout");
            }}
          >
            <LogOut size={16} />
          </button>
          <button
            type="button"
            className={`launchpad-action-icon ${confirmAction === "restart" ? "confirming" : ""}`}
            title={t("lp.restart")}
            aria-label={t("lp.restart")}
            aria-pressed={confirmAction === "restart"}
            onClick={(e) => {
              e.stopPropagation();
              requestPowerAction("restart");
            }}
          >
            <RotateCw size={16} />
          </button>
          <button
            type="button"
            className="launchpad-action-icon"
            title={t("lp.lock")}
            aria-label={t("lp.lock")}
            onClick={(e) => {
              e.stopPropagation();
              executePowerAction("lock");
            }}
          >
            <Lock size={16} />
          </button>
          <button
            type="button"
            className={`launchpad-action-icon ${confirmAction === "shutdown" ? "confirming" : ""}`}
            title={t("lp.shutdown")}
            aria-label={t("lp.shutdown")}
            aria-pressed={confirmAction === "shutdown"}
            onClick={(e) => {
              e.stopPropagation();
              requestPowerAction("shutdown");
            }}
          >
            <Power size={16} />
          </button>
        </div>

        {/* Floating Liquid Glass Confirmation Pill */}
        {confirmAction && (
          <div
            className="launchpad-power-confirm-pill"
            role="alertdialog"
            aria-label={t(CONFIRM_LABEL_KEYS[confirmAction])}
            onClick={(e) => e.stopPropagation()}
          >
            <span className="launchpad-power-confirm-label">
              {t(CONFIRM_LABEL_KEYS[confirmAction])}
            </span>
            <button
              type="button"
              className="launchpad-power-confirm-btn confirm"
              onClick={() => executePowerAction(confirmAction)}
            >
              {t("lp.confirm")}
            </button>
            <button
              type="button"
              className="launchpad-power-confirm-btn cancel"
              onClick={dismissConfirm}
            >
              {t("cc.cancel")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
