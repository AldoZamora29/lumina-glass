import { invoke } from "@tauri-apps/api/core";
import { Eye, EyeOff, Lock, Pin, Trash2, Unlock } from "lucide-react";
import { useMemo } from "react";
import { createTranslator, type ResolvedLanguage } from "../../../shared/i18n";
import { SETTINGS_I18N } from "../../../shared/i18n/settings";
import type { DesktopWidgetConfig } from "../../desktop-widget/DesktopWidgetApp";
import { SectionHeader, SettingsGroup } from "../components";
import { getWidgetCatalog } from "../types";

export interface WidgetsSectionProps {
  lang: ResolvedLanguage;
  widgets: DesktopWidgetConfig[];
  highlightedGroupId?: string | null;
}

export function WidgetsSection({
  lang,
  widgets,
  highlightedGroupId,
}: WidgetsSectionProps) {
  const t = useMemo(() => createTranslator(SETTINGS_I18N, lang), [lang]);
  const widgetCatalog = useMemo(() => getWidgetCatalog(lang), [lang]);

  return (
    <div className="settings-stack">
      <SectionHeader
        title={t("widgets.title")}
        subtitle={t("widgets.subtitle")}
        action={
          widgets.length > 0 ? (
            <button
              type="button"
              className="shelf-seg-btn glass-press"
              onClick={() => void invoke("toggle_all_widgets").catch(() => {})}
            >
              <Eye size={11.5} /> {t("widgets.toggleAll")}
            </button>
          ) : undefined
        }
      />

      <SettingsGroup
        id="widgets-catalog"
        title={t("widgets.catalogCard")}
        index={0}
        highlighted={highlightedGroupId === "widgets-catalog"}
      >
        <div className="settings-grid-2">
          {widgetCatalog.map((item) => {
            const pinned = widgets.find((w) => w.kind === item.kind);
            return (
              <div key={item.kind} className="settings-widget-card">
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                    <div
                      style={{
                        width: 34,
                        height: 34,
                        borderRadius: 10,
                        background: "rgba(255,255,255,0.08)",
                        border: "1px solid rgba(255,255,255,0.09)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                      }}
                    >
                      {item.icon}
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 12.5, fontWeight: 650 }}>{item.label}</div>
                      <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.52)" }}>
                        {pinned
                          ? pinned.visible
                            ? t("widgets.pinnedVisible")
                            : t("widgets.pinnedHidden")
                          : item.desc}
                      </div>
                    </div>
                  </div>

                  {pinned ? (
                    <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                      <button
                        type="button"
                        className="shelf-icon-btn"
                        title={pinned.visible ? t("widgets.hideTitle") : t("widgets.showTitle")}
                        aria-label={
                          pinned.visible
                            ? t("widgets.hideAria", { label: item.label })
                            : t("widgets.showAria", { label: item.label })
                        }
                        onClick={() =>
                          void invoke("update_desktop_widget", {
                            id: pinned.id,
                            visible: !pinned.visible,
                          }).catch(() => {})
                        }
                      >
                        {pinned.visible ? <Eye size={14} /> : <EyeOff size={14} />}
                      </button>
                      <button
                        type="button"
                        className="shelf-icon-btn"
                        title={t("widgets.removeTitle")}
                        aria-label={t("widgets.removeAria", { label: item.label })}
                        style={{ color: "#f87171" }}
                        onClick={() =>
                          void invoke("remove_desktop_widget", { id: pinned.id }).catch(
                            () => {}
                          )
                        }
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="shelf-seg-btn active"
                      onClick={() =>
                        void invoke("pin_desktop_widget", { kind: item.kind }).catch(
                          () => {}
                        )
                      }
                    >
                      <Pin size={11} /> {t("widgets.pinBtn")}
                    </button>
                  )}
                </div>

                {pinned && (
                  <div className="settings-widget-controls settings-confirm-enter">
                    <div style={{ display: "flex", gap: 4 }}>
                      {(["sm", "md", "lg"] as const).map((sz) => (
                        <button
                          key={sz}
                          type="button"
                          className={`shelf-seg-btn ${pinned.scale === sz ? "active" : ""}`}
                          style={{ padding: "2px 7px", fontSize: 10 }}
                          onClick={() =>
                            void invoke("update_desktop_widget", {
                              id: pinned.id,
                              scale: sz,
                            }).catch(() => {})
                          }
                        >
                          {sz.toUpperCase()}
                        </button>
                      ))}
                    </div>

                    <div style={{ display: "flex", gap: 4 }}>
                      {(
                        [
                          { id: "glass", label: t("widgets.styleGlass") },
                          { id: "minimal", label: t("widgets.styleMinimal") },
                        ] as const
                      ).map((st) => (
                        <button
                          key={st.id}
                          type="button"
                          className={`shelf-seg-btn ${
                            pinned.style === st.id ? "active" : ""
                          }`}
                          style={{ padding: "2px 7px", fontSize: 10 }}
                          onClick={() =>
                            void invoke("update_desktop_widget", {
                              id: pinned.id,
                              style: st.id,
                            }).catch(() => {})
                          }
                        >
                          {st.label}
                        </button>
                      ))}
                    </div>

                    <button
                      type="button"
                      className={`shelf-seg-btn ${pinned.locked ? "active" : ""}`}
                      style={{ padding: "2px 7px", fontSize: 10 }}
                      onClick={() =>
                        void invoke("update_desktop_widget", {
                          id: pinned.id,
                          locked: !pinned.locked,
                        }).catch(() => {})
                      }
                    >
                      {pinned.locked ? <Lock size={10} /> : <Unlock size={10} />}
                      {pinned.locked ? t("widgets.locked") : t("widgets.unlocked")}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </SettingsGroup>
    </div>
  );
}
