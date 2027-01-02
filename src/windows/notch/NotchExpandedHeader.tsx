import { invoke } from "@tauri-apps/api/core";
import {
  Activity,
  Bell,
  Clock,
  CloudSun,
  FolderOpen,
  Music2,
  Pin,
  Search,
  Settings2,
  SlidersHorizontal,
} from "lucide-react";
import { useMemo, type MutableRefObject, type ReactNode, type RefObject } from "react";
import { useLiquidPillSpring } from "../../components/useLiquidPillSpring";
import { createTranslator, type ResolvedLanguage } from "../../shared/i18n";
import { NOTCH_I18N } from "../../shared/i18n/notch";
import type { NotchLiquidUiStyle } from "../../shared/settings";
import type { NotchTab } from "./types";

export interface NotchExpandedHeaderProps {
  lang: ResolvedLanguage;
  liquidStyle?: NotchLiquidUiStyle;
  compactHeight: number;
  expanded: boolean;
  headerInner: ReactNode;
  onCollapse: () => void;
  tabBarRef: RefObject<HTMLDivElement | null>;
  tabBtnRefs: MutableRefObject<Partial<Record<NotchTab, HTMLButtonElement | null>>>;
  tabIndicator: { left: number; width: number; ready: boolean };
  activeTab: NotchTab;
  showNotifications: boolean;
  onSelectTab: (tab: NotchTab) => void;
  pinCurrentKind: "music" | "weather" | "clock" | "metrics" | null;
  notifCount: number;
  notifPulseSeq: number;
  notifRinging: boolean;
  onToggleNotifications: () => void;
  onOpenSpotlight: () => void;
  onOpenSettings: () => void;
  children?: ReactNode;
}

export function NotchExpandedHeader({
  lang,
  liquidStyle = "liquid",
  compactHeight,
  expanded,
  headerInner,
  onCollapse,
  tabBarRef,
  tabBtnRefs,
  tabIndicator,
  activeTab,
  showNotifications,
  onSelectTab,
  pinCurrentKind,
  notifCount,
  notifPulseSeq,
  notifRinging,
  onToggleNotifications,
  onOpenSpotlight,
  onOpenSettings,
  children,
}: NotchExpandedHeaderProps) {
  const t = useMemo(() => createTranslator(NOTCH_I18N, lang), [lang]);
  const tabPillRef = useLiquidPillSpring({
    target: tabIndicator,
    style: liquidStyle,
    enabled: expanded && !showNotifications,
  });

  const tabs: { id: NotchTab; label: string; icon: ReactNode }[] = [
    { id: "control", label: t("header.tab.control"), icon: <SlidersHorizontal size={10} /> },
    { id: "weather", label: t("header.tab.weather"), icon: <CloudSun size={10} /> },
    { id: "music", label: t("header.tab.music"), icon: <Music2 size={10} /> },
    { id: "clock", label: t("header.tab.clock"), icon: <Clock size={10} /> },
    { id: "metrics", label: t("header.tab.metrics"), icon: <Activity size={10} /> },
    { id: "shelf", label: t("header.tab.shelf"), icon: <FolderOpen size={10} /> },
  ];

  return (
    <>
      <div
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        aria-label={t("compact.collapseNotch")}
        onClick={onCollapse}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onCollapse();
          }
        }}
        style={{
          height: compactHeight,
          minHeight: compactHeight,
          width: "100%",
          padding: "0 13px",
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

      <div
        style={{
          flex: 1,
          minHeight: 0,
          padding: "2px 12px 13px",
          display: "flex",
          flexDirection: "column",
          gap: 9,
        }}
      >
      {/* Tab Navigation with sliding indicator */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          width: "100%",
          minWidth: 0,
        }}
      >
        <div
          ref={tabBarRef}
          className="notch-tab-bar"
          style={{
            position: "relative",
            display: "flex",
            alignItems: "center",
            gap: 1,
            minWidth: 0,
            flexShrink: 1,
          }}
        >
          {tabIndicator.ready && !showNotifications && (
            <span
              ref={tabPillRef}
              className="notch-tab-indicator liquid-pill-indicator"
            />
          )}
          {tabs.map((tab) => {
            const isActive = !showNotifications && activeTab === tab.id;
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  tabBtnRefs.current[tab.id] = el;
                }}
                type="button"
                className={`notch-tab-btn ${isActive ? "active" : ""}`}
                style={{
                  position: "relative",
                  zIndex: 1,
                  padding: "3.5px 5.5px",
                  fontSize: 10,
                  lineHeight: 1.15,
                  whiteSpace: "nowrap",
                  gap: 3,
                  background: "transparent",
                  borderColor: "transparent",
                }}
                onClick={() => onSelectTab(tab.id)}
              >
                {tab.icon} {tab.label}
              </button>
            );
          })}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
          {!showNotifications && pinCurrentKind && (
            <button
              type="button"
              className="shelf-icon-btn"
              title={t("header.pinWidget")}
              onClick={() => {
                void invoke("pin_desktop_widget", { kind: pinCurrentKind }).catch(() => {});
              }}
              style={{ width: 21, height: 21, color: "var(--accent)" }}
            >
              <Pin size={11} />
            </button>
          )}
          <button
            type="button"
            className="shelf-icon-btn"
            title={t("header.spotlight")}
            aria-label={t("header.spotlight")}
            onClick={onOpenSpotlight}
            style={{ width: 21, height: 21 }}
          >
            <Search size={11.5} />
          </button>
          <button
            type="button"
            className="shelf-icon-btn"
            title={t("header.notifications")}
            aria-label={t("header.notifications")}
            onClick={onToggleNotifications}
            style={{
              position: "relative",
              width: 21,
              height: 21,
              color: showNotifications ? "#ffffff" : undefined,
              background: showNotifications ? "var(--accent-soft)" : undefined,
            }}
          >
            <Bell
              key={notifPulseSeq}
              size={11.5}
              className={notifRinging ? "notif-bell-ring" : undefined}
            />
            {notifCount > 0 && (
              <span
                key={notifCount}
                className="tabular-nums timer-pill-pop"
                style={{
                  position: "absolute",
                  top: 0,
                  right: 0,
                  minWidth: 11.5,
                  height: 11.5,
                  padding: "0 2.5px",
                  borderRadius: 999,
                  background: "var(--accent)",
                  color: "#052030",
                  fontSize: 7.5,
                  fontWeight: 800,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  lineHeight: 1,
                }}
              >
                {notifCount > 9 ? "9+" : notifCount}
              </span>
            )}
          </button>
          <button
            type="button"
            className="shelf-icon-btn"
            title={t("header.settings")}
            aria-label={t("header.openSettingsAria")}
            onClick={onOpenSettings}
            style={{ width: 21, height: 21 }}
          >
            <Settings2 size={11.5} />
          </button>
        </div>
      </div>
      {children}
      </div>
    </>
  );
}
