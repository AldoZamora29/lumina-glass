import { invoke } from "@tauri-apps/api/core";
import { Cpu, LayoutGrid, Monitor, Sparkles } from "lucide-react";
import { useMemo } from "react";
import { OPTICS_PRESETS, type GlassOptics } from "../../../engine/LiquidGlassCanvas";
import { createTranslator, type ResolvedLanguage } from "../../../shared/i18n";
import { SETTINGS_I18N } from "../../../shared/i18n/settings";
import {
  resolvePerformanceMode,
  type AppSettings,
  type PerformanceMode,
} from "../../../shared/settings";
import {
  SectionHeader,
  SettingSegmented,
  SettingToggle,
  SettingsGroup,
} from "../components";
import { getLocalizedOpticsPreset, type SettingsSection } from "../types";

export interface OverviewSectionProps {
  lang: ResolvedLanguage;
  settings: AppSettings;
  appVersion: string;
  activePresetId: string | null;
  widgetCount: number;
  monitorCount: number;
  highlightedGroupId: string | null;
  onNavigate: (section: SettingsSection) => void;
  onApplyPreset: (optics: GlassOptics, name: string) => void;
  onSetPerfMode: (mode: PerformanceMode) => void;
  onToggleDock: (enabled: boolean) => void;
  setField: <K extends keyof AppSettings>(key: K, val: AppSettings[K]) => void;
}

export function OverviewSection({
  lang,
  settings,
  appVersion,
  activePresetId,
  widgetCount,
  monitorCount,
  highlightedGroupId,
  onNavigate,
  onApplyPreset,
  onSetPerfMode,
  onToggleDock,
  setField,
}: OverviewSectionProps) {
  const t = useMemo(() => createTranslator(SETTINGS_I18N, lang), [lang]);
  const perfMode = resolvePerformanceMode(settings);
  const perfLabel =
    perfMode === "solid"
      ? t("system.perfSolidTitle")
      : perfMode === "eco"
      ? t("system.perfEcoTitle")
      : t("system.perfFullTitle");

  const activePresetObj = OPTICS_PRESETS.find((p) => p.id === activePresetId);
  const activePresetLabel = activePresetObj
    ? getLocalizedOpticsPreset(activePresetObj, lang).name
    : t("overview.customPreset");

  return (
    <div className="settings-stack">
      <SectionHeader
        title={t("overview.title")}
        subtitle={t("overview.subtitle")}
        badge={
          <span className="settings-version-pill tabular-nums">v{appVersion}</span>
        }
        action={
          <button
            type="button"
            className="shelf-seg-btn glass-press"
            onClick={() => void invoke("open_onboarding_window").catch(() => {})}
          >
            <Sparkles size={11.5} /> {t("system.openOnboardingBtn")}
          </button>
        }
      />

      {/* Quick Status Strip */}
      <div
        className="settings-overview-stats settings-cascade-item"
        style={{ ["--stagger-i" as string]: 0 }}
      >
        <button
          type="button"
          className="settings-stat-tile"
          onClick={() => onNavigate("optics")}
        >
          <span className="settings-stat-label">
            <Sparkles size={11} color="var(--accent)" />
            {t("overview.presetStat")}
          </span>
          <span className="settings-stat-value">{activePresetLabel}</span>
        </button>

        <button
          type="button"
          className="settings-stat-tile"
          onClick={() => onNavigate("system")}
        >
          <span className="settings-stat-label">
            <Cpu size={11} color="var(--accent)" />
            {t("overview.perfStat")}
          </span>
          <span className="settings-stat-value">{perfLabel}</span>
        </button>

        <button
          type="button"
          className="settings-stat-tile"
          onClick={() => onNavigate("widgets")}
        >
          <span className="settings-stat-label">
            <LayoutGrid size={11} color="var(--accent)" />
            {t("overview.widgetsStat")}
          </span>
          <span className="settings-stat-value tabular-nums">{widgetCount}</span>
        </button>

        <button
          type="button"
          className="settings-stat-tile"
          onClick={() => onNavigate("dock")}
        >
          <span className="settings-stat-label">
            <Monitor size={11} color="var(--accent)" />
            {t("overview.monitorsStat")}
          </span>
          <span className="settings-stat-value tabular-nums">
            {Math.max(1, monitorCount)}
          </span>
        </button>
      </div>

      {/* Master Quick Switches */}
      <SettingsGroup
        id="overview-quick"
        title={t("overview.quickToggles")}
        index={1}
        highlighted={highlightedGroupId === "overview-quick"}
      >
        <div className="settings-toggle-grid-2">
          <SettingToggle
            compact
            label={t("dock.enabledLabel")}
            checked={settings.dockEnabled}
            onChange={onToggleDock}
          />
          <SettingToggle
            compact
            label={t("notch.enabledLabel")}
            checked={settings.notchEnabled}
            onChange={(v) => setField("notchEnabled", v)}
          />
          <SettingToggle
            compact
            label={t("edge.enabledLabel")}
            checked={settings.edgeEnabled}
            onChange={(v) => setField("edgeEnabled", v)}
          />
          <SettingToggle
            compact
            label={t("notch.dndLabel")}
            checked={Boolean(settings.dndEnabled)}
            disabled={!settings.notchEnabled}
            onChange={(v) => setField("dndEnabled", v)}
          />
          <SettingToggle
            compact
            label={t("system.spotlightLabel")}
            checked={Boolean(settings.spotlightEnabled)}
            onChange={(v) => setField("spotlightEnabled", v)}
          />
          <SettingToggle
            compact
            label={t("system.startupLabel")}
            checked={settings.launchAtStartup}
            onChange={(v) => setField("launchAtStartup", v)}
          />
        </div>
      </SettingsGroup>

      {/* 1-Click Material Presets */}
      <SettingsGroup
        title={t("overview.shortcutsCard")}
        index={2}
        action={
          <button
            type="button"
            className="shelf-seg-btn"
            onClick={() => onNavigate("optics")}
          >
            {t("overview.openOptics")}
          </button>
        }
      >
        <div className="settings-overview-shortcuts">
          {OPTICS_PRESETS.map((preset) => {
            const loc = getLocalizedOpticsPreset(preset, lang);
            const active = activePresetId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                className={`settings-preset-card${active ? " active" : ""}`}
                onClick={() => onApplyPreset({ ...preset.optics }, loc.name)}
                style={{ padding: "10px 10px" }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    marginBottom: 4,
                  }}
                >
                  <span
                    style={{
                      width: 9,
                      height: 9,
                      borderRadius: "50%",
                      background: preset.optics.tintHex,
                      border: `1.5px solid ${active ? "var(--accent)" : "rgba(255,255,255,0.45)"}`,
                      flexShrink: 0,
                    }}
                  />
                  <span
                    style={{
                      fontSize: 11.5,
                      fontWeight: 660,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {loc.name}
                  </span>
                </div>
                <div
                  style={{
                    fontSize: 9.8,
                    color: "rgba(255,255,255,0.52)",
                    lineHeight: 1.25,
                  }}
                >
                  Blur {preset.optics.blur.toFixed(1)} · RGB {preset.optics.chromatic.toFixed(1)}
                </div>
              </button>
            );
          })}
        </div>
      </SettingsGroup>

      {/* Quick Performance Mode */}
      <SettingsGroup
        title={t("overview.perfQuickCard")}
        description={t("system.perfModeDesc")}
        index={3}
        action={
          <button
            type="button"
            className="shelf-seg-btn"
            onClick={() => onNavigate("system")}
          >
            {t("overview.openSystem")}
          </button>
        }
      >
        <SettingSegmented<PerformanceMode>
          fullWidth
          ariaLabel={t("system.perfModeLabel")}
          value={perfMode}
          onChange={onSetPerfMode}
          options={[
            { value: "full", label: t("system.perfFullTitle") },
            { value: "eco", label: t("system.perfEcoTitle") },
            { value: "solid", label: t("system.perfSolidTitle") },
          ]}
        />
      </SettingsGroup>
    </div>
  );
}
