import { invoke } from "@tauri-apps/api/core";
import { Eye } from "lucide-react";
import { useMemo, type Dispatch, type SetStateAction } from "react";
import { createTranslator, type ResolvedLanguage } from "../../../shared/i18n";
import { SETTINGS_I18N } from "../../../shared/i18n/settings";
import type { AppSettings } from "../../../shared/settings";
import { SectionHeader, SettingSlider, SettingToggle, SettingsGroup } from "../components";

export interface SideHudSectionProps {
  lang: ResolvedLanguage;
  settings: AppSettings;
  sideHudOpen: boolean;
  highlightedGroupId?: string | null;
  setSideHudOpen: Dispatch<SetStateAction<boolean>>;
  setField: <K extends keyof AppSettings>(key: K, val: AppSettings[K]) => void;
}

export function SideHudSection({
  lang,
  settings,
  sideHudOpen,
  highlightedGroupId,
  setSideHudOpen,
  setField,
}: SideHudSectionProps) {
  const t = useMemo(() => createTranslator(SETTINGS_I18N, lang), [lang]);
  const bandTopPct = Math.round(settings.edgeBandTop * 100);
  const bandBottomPct = Math.round(settings.edgeBandBottom * 100);

  return (
    <div className="settings-stack">
      <SectionHeader
        title={t("edge.title")}
        subtitle={t("edge.subtitle")}
        action={
          <button
            type="button"
            className={`shelf-seg-btn glass-press ${sideHudOpen ? "active" : ""}`}
            onClick={() => {
              void invoke<boolean>("toggle_side_hud_preview")
                .then((open) => setSideHudOpen(Boolean(open)))
                .catch(() => {});
            }}
          >
            <Eye size={11.5} /> {sideHudOpen ? t("edge.previewHide") : t("edge.previewShow")}
          </button>
        }
      />

      <SettingsGroup
        id="edge-general"
        index={0}
        highlighted={highlightedGroupId === "edge-general"}
      >
        <div className="settings-toggle-grid-2">
          <SettingToggle
            compact
            label={t("edge.enabledLabel")}
            desc={t("edge.enabledDesc")}
            checked={settings.edgeEnabled}
            onChange={(v) => setField("edgeEnabled", v)}
          />
          <SettingToggle
            compact
            label={t("edge.followCursorLabel")}
            desc={t("edge.followCursorDesc")}
            checked={Boolean(settings.sideHudFollowCursorMonitor)}
            disabled={!settings.edgeEnabled}
            onChange={(v) => setField("sideHudFollowCursorMonitor", v)}
          />
        </div>
      </SettingsGroup>

      <SettingsGroup
        id="edge-zone"
        title={t("edge.previewLabel")}
        index={1}
        highlighted={highlightedGroupId === "edge-zone"}
      >
        <div className="settings-grid-2">
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <SettingSlider
              label={t("edge.dwellLabel")}
              hint={t("edge.dwellHint")}
              value={settings.edgeDwellMs}
              min={30}
              max={300}
              step={5}
              digits={0}
              suffix=" ms"
              disabled={!settings.edgeEnabled}
              onChange={(v) => setField("edgeDwellMs", Math.round(v))}
            />
            <SettingSlider
              label={t("edge.hideDelayLabel")}
              hint={t("edge.hideDelayHint")}
              value={settings.edgeHideDelayMs}
              min={100}
              max={800}
              step={10}
              digits={0}
              suffix=" ms"
              disabled={!settings.edgeEnabled}
              onChange={(v) => setField("edgeHideDelayMs", Math.round(v))}
            />
            <SettingSlider
              label={t("edge.marginLabel")}
              hint={t("edge.marginHint")}
              value={settings.edgeTriggerMarginPx}
              min={2}
              max={16}
              step={1}
              digits={0}
              suffix=" px"
              disabled={!settings.edgeEnabled}
              onChange={(v) => setField("edgeTriggerMarginPx", Math.round(v))}
            />
            <SettingSlider
              label={t("edge.bandTopLabel")}
              value={bandTopPct}
              min={0}
              max={45}
              step={1}
              digits={0}
              suffix="%"
              disabled={!settings.edgeEnabled}
              onChange={(v) => setField("edgeBandTop", v / 100)}
            />
            <SettingSlider
              label={t("edge.bandBottomLabel")}
              value={bandBottomPct}
              min={55}
              max={100}
              step={1}
              digits={0}
              suffix="%"
              disabled={!settings.edgeEnabled}
              onChange={(v) => setField("edgeBandBottom", v / 100)}
            />
          </div>

          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 12,
              padding: 16,
              borderRadius: 15,
              background: "rgba(255,255,255,0.032)",
              border: "1px solid rgba(255,255,255,0.08)",
              opacity: settings.edgeEnabled ? 1 : 0.45,
            }}
          >
            <div style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.72)" }}>
              {t("edge.previewLabel")}
            </div>
            <div
              style={{
                position: "relative",
                width: 224,
                height: 132,
                borderRadius: 12,
                border: "1.5px solid rgba(255,255,255,0.22)",
                background:
                  "linear-gradient(135deg, rgba(255,255,255,0.065), rgba(255,255,255,0.02))",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  position: "absolute",
                  right: 0,
                  top: `${bandTopPct}%`,
                  height: `${Math.max(10, bandBottomPct - bandTopPct)}%`,
                  width: Math.max(4, settings.edgeTriggerMarginPx),
                  background: settings.accentColor,
                  boxShadow: `0 0 14px ${settings.accentColor}`,
                  borderRadius: "4px 0 0 4px",
                  transition: "top 120ms ease, height 120ms ease, width 120ms ease",
                }}
              />
            </div>
            <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.55)" }} className="tabular-nums">
              {t("edge.previewRange", {
                top: bandTopPct,
                bottom: bandBottomPct,
                px: settings.edgeTriggerMarginPx,
              })}
            </div>
          </div>
        </div>
      </SettingsGroup>
    </div>
  );
}
