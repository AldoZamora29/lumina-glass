import { useMemo } from "react";
import { createTranslator, type ResolvedLanguage } from "../../../shared/i18n";
import { SETTINGS_I18N } from "../../../shared/i18n/settings";
import type { AppSettings } from "../../../shared/settings";
import {
  SectionHeader,
  SettingRow,
  SettingSegmented,
  SettingSlider,
  SettingToggle,
  SettingsGroup,
} from "../components";
import type { MonitorInfoDto } from "../types";

export interface NotchSectionProps {
  lang: ResolvedLanguage;
  settings: AppSettings;
  monitors: MonitorInfoDto[];
  highlightedGroupId?: string | null;
  setField: <K extends keyof AppSettings>(key: K, val: AppSettings[K]) => void;
}

export function NotchSection({
  lang,
  settings,
  monitors,
  highlightedGroupId,
  setField,
}: NotchSectionProps) {
  const t = useMemo(() => createTranslator(SETTINGS_I18N, lang), [lang]);

  return (
    <div className="settings-stack">
      <SectionHeader title={t("notch.title")} subtitle={t("notch.subtitle")} />

      {/* Style & Display Mode */}
      <SettingsGroup
        id="notch-style"
        title={t("notch.visualStyleCard")}
        index={0}
        highlighted={highlightedGroupId === "notch-style"}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="settings-toggle-grid-2">
            <SettingToggle
              compact
              label={t("notch.enabledLabel")}
              desc={t("notch.enabledDesc")}
              checked={settings.notchEnabled}
              onChange={(v) => setField("notchEnabled", v)}
            />
            <SettingToggle
              compact
              label={t("notch.autoExpandLabel")}
              desc={t("notch.autoExpandDesc")}
              checked={settings.notchAutoExpand}
              disabled={!settings.notchEnabled || settings.notchDisplayMode === "smart"}
              onChange={(v) => setField("notchAutoExpand", v)}
            />
          </div>

          <div className="settings-grid-2" style={{ opacity: settings.notchEnabled ? 1 : 0.45 }}>
            {(
              [
                {
                  id: "island",
                  title: t("notch.styleIslandTitle"),
                  desc: t("notch.styleIslandDesc"),
                },
                {
                  id: "notch",
                  title: t("notch.styleNotchTitle"),
                  desc: t("notch.styleNotchDesc"),
                },
              ] as const
            ).map((styleOpt) => (
              <button
                key={styleOpt.id}
                type="button"
                disabled={!settings.notchEnabled}
                className={`settings-preset-card ${
                  settings.notchVisualStyle === styleOpt.id ? "active" : ""
                }`}
                onClick={() => setField("notchVisualStyle", styleOpt.id)}
              >
                <div style={{ fontSize: 12.5, fontWeight: 650, marginBottom: 2 }}>
                  {styleOpt.title}
                </div>
                <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.58)", lineHeight: 1.35 }}>
                  {styleOpt.desc}
                </div>
              </button>
            ))}
          </div>

          <div style={{ opacity: settings.notchEnabled ? 1 : 0.45 }}>
            <div style={{ fontSize: 11, fontWeight: 650, color: "rgba(255,255,255,0.68)", marginBottom: 6 }}>
              {t("notch.displayModeCard")}
            </div>
            <SettingSegmented<"fixed" | "smart">
              fullWidth
              ariaLabel={t("notch.displayModeCard")}
              disabled={!settings.notchEnabled}
              value={settings.notchDisplayMode === "smart" ? "smart" : "fixed"}
              onChange={(mode) => setField("notchDisplayMode", mode)}
              options={[
                { value: "fixed", label: t("notch.modeFixedTitle") },
                { value: "smart", label: t("notch.modeSmartTitle") },
              ]}
            />
            {settings.notchDisplayMode === "smart" && (
              <div className="settings-confirm-enter" style={{ marginTop: 10 }}>
                <SettingSlider
                  label={t("notch.smartDelayLabel")}
                  hint={t("notch.smartDelayHint")}
                  value={settings.notchSmartHideDelayMs / 1000}
                  min={0.3}
                  max={15}
                  step={0.1}
                  digits={1}
                  suffix=" s"
                  disabled={!settings.notchEnabled}
                  onChange={(v) => setField("notchSmartHideDelayMs", Math.round(v * 1000))}
                />
              </div>
            )}
          </div>
        </div>
      </SettingsGroup>

      {/* Media & Live Activities */}
      <SettingsGroup
        id="notch-media"
        title={t("notch.compactMediaCard")}
        index={1}
        highlighted={highlightedGroupId === "notch-media"}
      >
        <div className="settings-toggle-grid-2">
          <SettingToggle
            compact
            label={t("notch.showMediaLabel")}
            desc={t("notch.showMediaDesc")}
            checked={settings.notchShowMedia}
            disabled={!settings.notchEnabled}
            onChange={(v) => setField("notchShowMedia", v)}
          />
          <SettingToggle
            compact
            label={t("notch.showClockLabel")}
            desc={t("notch.showClockDesc")}
            checked={settings.notchShowClock}
            disabled={!settings.notchEnabled}
            onChange={(v) => setField("notchShowClock", v)}
          />
          <SettingToggle
            compact
            label={t("notch.lyricsLabel")}
            desc={t("notch.lyricsDesc")}
            checked={Boolean(settings.notchShowLyrics)}
            disabled={!settings.notchEnabled}
            onChange={(v) => setField("notchShowLyrics", v)}
          />
          <SettingToggle
            compact
            label={t("notch.liveActivitiesLabel")}
            desc={t("notch.liveActivitiesDesc")}
            checked={settings.notchLiveActivitiesEnabled !== false}
            disabled={!settings.notchEnabled}
            onChange={(v) => setField("notchLiveActivitiesEnabled", v)}
          />
          <SettingToggle
            compact
            label={t("notchShowAgentActivity")}
            desc={t("notchShowAgentActivityDesc")}
            checked={settings.notchShowAgentActivity !== false}
            disabled={!settings.notchEnabled}
            onChange={(v) => setField("notchShowAgentActivity", v)}
          />
        </div>
      </SettingsGroup>

      {/* Notifications & Focus */}
      <SettingsGroup
        id="notch-notifications"
        title={t("notch.notificationsCard")}
        index={2}
        highlighted={highlightedGroupId === "notch-notifications"}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div className="settings-toggle-grid-2">
            <SettingToggle
              compact
              label={t("notch.notificationsLabel")}
              desc={t("notch.notificationsDesc")}
              checked={settings.notchHandleNotifications}
              disabled={!settings.notchEnabled}
              onChange={(v) => setField("notchHandleNotifications", v)}
            />
            <SettingToggle
              compact
              label={t("notch.suppressToastsLabel")}
              desc={t("notch.suppressToastsDesc")}
              checked={settings.notchSuppressWindowsToasts}
              disabled={!settings.notchEnabled || !settings.notchHandleNotifications}
              onChange={(v) => setField("notchSuppressWindowsToasts", v)}
            />
            <SettingToggle
              compact
              label={t("notch.dndLabel")}
              desc={t("notch.dndDesc")}
              checked={Boolean(settings.dndEnabled)}
              disabled={!settings.notchEnabled}
              onChange={(v) => setField("dndEnabled", v)}
            />
            <SettingToggle
              compact
              label={t("notch.dndPomodoroLabel")}
              desc={t("notch.dndPomodoroDesc")}
              checked={Boolean(settings.dndLinkPomodoro)}
              disabled={!settings.notchEnabled}
              onChange={(v) => setField("dndLinkPomodoro", v)}
            />
          </div>

          <SettingRow
            label={t("notch.notifStyleLabel")}
            disabled={!settings.notchEnabled || !settings.notchHandleNotifications}
          >
            <SettingSegmented<"inline" | "toast">
              ariaLabel={t("notch.notifStyleLabel")}
              disabled={!settings.notchEnabled || !settings.notchHandleNotifications}
              value={settings.notchNotificationStyle === "toast" ? "toast" : "inline"}
              onChange={(val) => setField("notchNotificationStyle", val)}
              options={[
                { value: "inline", label: t("notch.notifStyleInlineTitle") },
                { value: "toast", label: t("notch.notifStyleToastTitle") },
              ]}
            />
          </SettingRow>
        </div>
      </SettingsGroup>

      {/* Geometry, Monitor & Default Tab */}
      <SettingsGroup
        id="notch-geometry"
        title={t("notch.geometryCard")}
        index={3}
        highlighted={highlightedGroupId === "notch-geometry"}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div className="settings-grid-2">
            <SettingSlider
              label={t("notch.compactWidthLabel")}
              hint={t("notch.compactWidthHint")}
              value={settings.notchCompactWidth}
              min={180}
              max={320}
              step={4}
              digits={0}
              suffix=" px"
              disabled={!settings.notchEnabled}
              onChange={(v) => setField("notchCompactWidth", Math.round(v))}
            />
            <SettingSlider
              label={t("notch.collapseDelayLabel")}
              hint={t("notch.collapseDelayHint")}
              value={settings.notchCollapseDelayMs}
              min={80}
              max={1000}
              step={20}
              digits={0}
              suffix=" ms"
              disabled={!settings.notchEnabled}
              onChange={(v) => setField("notchCollapseDelayMs", Math.round(v))}
            />
          </div>

          <SettingRow
            label={t("notch.monitorLabel")}
            desc={t("notch.monitorDesc")}
            disabled={!settings.notchEnabled}
          >
            <select
              className="settings-select"
              disabled={!settings.notchEnabled}
              value={settings.notchMonitorIndex ?? -1}
              onChange={(e) => setField("notchMonitorIndex", Number(e.target.value))}
            >
              <option value={-1}>{t("dock.monitorPrimary")}</option>
              {monitors.map((m) => (
                <option key={`${m.index}-${m.deviceName}`} value={m.index}>
                  {m.label || t("dock.monitorFallback", { index: m.index + 1 })} ({m.w}×{m.h})
                </option>
              ))}
            </select>
          </SettingRow>

          <div style={{ opacity: settings.notchEnabled ? 1 : 0.45 }}>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8 }}>
              {t("notch.defaultTabTitle")}
            </div>
            <SettingSegmented<string>
              fullWidth
              ariaLabel={t("notch.defaultTabTitle")}
              disabled={!settings.notchEnabled}
              value={settings.notchDefaultTab}
              onChange={(tab) => setField("notchDefaultTab", tab)}
              options={[
                { value: "control", label: t("notch.tabControl") },
                { value: "music", label: t("notch.tabMusic") },
                { value: "clock", label: t("notch.tabClock") },
                { value: "weather", label: t("notch.tabWeather") },
                { value: "metrics", label: t("notch.tabMetrics") },
                { value: "shelf", label: t("notch.tabShelf") },
              ]}
            />
          </div>
        </div>
      </SettingsGroup>
    </div>
  );
}
