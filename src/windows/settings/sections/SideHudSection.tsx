import { invoke } from "@tauri-apps/api/core";
import { Eye } from "lucide-react";
import { useMemo, type Dispatch, type SetStateAction } from "react";
import { createTranslator, type ResolvedLanguage } from "../../../shared/i18n";
import { SETTINGS_I18N } from "../../../shared/i18n/settings";
import type { AppSettings } from "../../../shared/settings";
import { SectionHeader, SettingSlider, SettingToggle } from "../components";

export interface SideHudSectionProps {
  lang: ResolvedLanguage;
  settings: AppSettings;
  sideHudOpen: boolean;
  setSideHudOpen: Dispatch<SetStateAction<boolean>>;
  setField: <K extends keyof AppSettings>(key: K, val: AppSettings[K]) => void;
}

export function SideHudSection({
  lang,
  settings,
  sideHudOpen,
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

      <div className="settings-card">
        <div className="settings-toggle-list">
          <SettingToggle
            label={t("edge.enabledLabel")}
            desc={t("edge.enabledDesc")}
            checked={settings.edgeEnabled}
            onChange={(v) => setField("edgeEnabled", v)}
          />
          <SettingToggle
            label={t("edge.followCursorLabel")}
            desc={t("edge.followCursorDesc")}
            checked={Boolean(settings.sideHudFollowCursorMonitor)}
            disabled={!settings.edgeEnabled}
            onChange={(v) => setField("sideHudFollowCursorMonitor", v)}
          />
        </div>

        <div className="settings-grid-2" style={{ marginTop: 14 }}>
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

          {/* Screen Edge Band Preview */}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 10,
              padding: 12,
              borderRadius: 14,
              background: "rgba(255,255,255,0.035)",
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
                width: 210,
                height: 122,
                borderRadius: 10,
                border: "2px solid rgba(255,255,255,0.22)",
                background:
                  "linear-gradient(135deg, rgba(255,255,255,0.06), rgba(255,255,255,0.02))",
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
                  boxShadow: `0 0 12px ${settings.accentColor}`,
                  borderRadius: "4px 0 0 4px",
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
      </div>
    </div>
  );
}
