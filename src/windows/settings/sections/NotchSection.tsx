import { useMemo } from "react";
import { createTranslator, type ResolvedLanguage } from "../../../shared/i18n";
import { SETTINGS_I18N } from "../../../shared/i18n/settings";
import type { AppSettings } from "../../../shared/settings";
import { SectionHeader, SettingSlider, SettingToggle } from "../components";
import type { MonitorInfoDto } from "../types";

export interface NotchSectionProps {
  lang: ResolvedLanguage;
  settings: AppSettings;
  monitors: MonitorInfoDto[];
  setField: <K extends keyof AppSettings>(key: K, val: AppSettings[K]) => void;
}

export function NotchSection({ lang, settings, monitors, setField }: NotchSectionProps) {
  const t = useMemo(() => createTranslator(SETTINGS_I18N, lang), [lang]);

  return (
    <div className="settings-stack">
      <SectionHeader title={t("notch.title")} subtitle={t("notch.subtitle")} />

      <div className="settings-card">
        <div className="settings-card-title">{t("notch.visibilityCard")}</div>
        <div className="settings-toggle-list">
          <SettingToggle
            label={t("notch.enabledLabel")}
            desc={t("notch.enabledDesc")}
            checked={settings.notchEnabled}
            onChange={(v) => setField("notchEnabled", v)}
          />
          <SettingToggle
            label={t("notch.autoExpandLabel")}
            desc={t("notch.autoExpandDesc")}
            checked={settings.notchAutoExpand}
            disabled={!settings.notchEnabled || settings.notchDisplayMode === "smart"}
            onChange={(v) => setField("notchAutoExpand", v)}
          />
          <SettingToggle
            label={t("notch.showMediaLabel")}
            desc={t("notch.showMediaDesc")}
            checked={settings.notchShowMedia}
            disabled={!settings.notchEnabled}
            onChange={(v) => setField("notchShowMedia", v)}
          />
          <SettingToggle
            label={t("notch.showClockLabel")}
            desc={t("notch.showClockDesc")}
            checked={settings.notchShowClock}
            disabled={!settings.notchEnabled}
            onChange={(v) => setField("notchShowClock", v)}
          />
          <SettingToggle
            label={t("notch.notificationsLabel")}
            desc={t("notch.notificationsDesc")}
            checked={settings.notchHandleNotifications}
            disabled={!settings.notchEnabled}
            onChange={(v) => setField("notchHandleNotifications", v)}
          />
          <SettingToggle
            label={t("notch.suppressToastsLabel")}
            desc={t("notch.suppressToastsDesc")}
            checked={settings.notchSuppressWindowsToasts}
            disabled={!settings.notchEnabled || !settings.notchHandleNotifications}
            onChange={(v) => setField("notchSuppressWindowsToasts", v)}
          />
          <div
            style={{
              padding: "6px 8px",
              opacity: settings.notchEnabled && settings.notchHandleNotifications ? 1 : 0.45,
            }}
          >
            <div
              style={{
                fontSize: 12.2,
                fontWeight: 550,
                color: "rgba(255,255,255,0.92)",
                marginBottom: 6,
              }}
            >
              {t("notch.notifStyleLabel")}
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              {(
                [
                  {
                    id: "inline",
                    title: t("notch.notifStyleInlineTitle"),
                    desc: t("notch.notifStyleInlineDesc"),
                  },
                  {
                    id: "toast",
                    title: t("notch.notifStyleToastTitle"),
                    desc: t("notch.notifStyleToastDesc"),
                  },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  disabled={!settings.notchEnabled || !settings.notchHandleNotifications}
                  className={`settings-preset-card ${
                    (settings.notchNotificationStyle ?? "inline") === opt.id ? "active" : ""
                  }`}
                  onClick={() => setField("notchNotificationStyle", opt.id)}
                >
                  <div style={{ fontSize: 11.8, fontWeight: 650, marginBottom: 2 }}>
                    {opt.title}
                  </div>
                  <div style={{ fontSize: 10, color: "rgba(255,255,255,0.58)", lineHeight: 1.32 }}>
                    {opt.desc}
                  </div>
                </button>
              ))}
            </div>
          </div>
          <SettingToggle
            label={t("notch.liveActivitiesLabel")}
            desc={t("notch.liveActivitiesDesc")}
            checked={settings.notchLiveActivitiesEnabled !== false}
            disabled={!settings.notchEnabled}
            onChange={(v) => setField("notchLiveActivitiesEnabled", v)}
          />
          <SettingToggle
            label={t("notchShowAgentActivity")}
            desc={t("notchShowAgentActivityDesc")}
            checked={settings.notchShowAgentActivity !== false}
            disabled={!settings.notchEnabled}
            onChange={(v) => setField("notchShowAgentActivity", v)}
          />
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              padding: "6px 8px",
              opacity: settings.notchEnabled ? 1 : 0.45,
            }}
          >
            <div>
              <div style={{ fontSize: 12.5, fontWeight: 550, color: "rgba(255,255,255,0.92)" }}>
                {t("notch.monitorLabel")}
              </div>
              <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.52)", marginTop: 1 }}>
                {t("notch.monitorDesc")}
              </div>
            </div>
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
          </div>
          <SettingToggle
            label={t("notch.dndLabel")}
            desc={t("notch.dndDesc")}
            checked={Boolean(settings.dndEnabled)}
            disabled={!settings.notchEnabled}
            onChange={(v) => setField("dndEnabled", v)}
          />
          <SettingToggle
            label={t("notch.dndPomodoroLabel")}
            desc={t("notch.dndPomodoroDesc")}
            checked={Boolean(settings.dndLinkPomodoro)}
            disabled={!settings.notchEnabled}
            onChange={(v) => setField("dndLinkPomodoro", v)}
          />
          <SettingToggle
            label={t("notch.lyricsLabel")}
            desc={t("notch.lyricsDesc")}
            checked={Boolean(settings.notchShowLyrics)}
            disabled={!settings.notchEnabled}
            onChange={(v) => setField("notchShowLyrics", v)}
          />
        </div>
      </div>

      <div className="settings-card">
        <div className="settings-card-title">{t("notch.visualStyleCard")}</div>
        <div style={{ opacity: settings.notchEnabled ? 1 : 0.45 }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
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
        </div>
      </div>

      <div className="settings-card">
        <div className="settings-card-title">{t("notch.displayModeCard")}</div>
        <div style={{ opacity: settings.notchEnabled ? 1 : 0.45 }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            {(
              [
                {
                  id: "fixed",
                  title: t("notch.modeFixedTitle"),
                  desc: t("notch.modeFixedDesc"),
                },
                {
                  id: "smart",
                  title: t("notch.modeSmartTitle"),
                  desc: t("notch.modeSmartDesc"),
                },
              ] as const
            ).map((mode) => (
              <button
                key={mode.id}
                type="button"
                disabled={!settings.notchEnabled}
                className={`settings-preset-card ${
                  settings.notchDisplayMode === mode.id ? "active" : ""
                }`}
                onClick={() => setField("notchDisplayMode", mode.id)}
              >
                <div style={{ fontSize: 12.5, fontWeight: 650, marginBottom: 2 }}>
                  {mode.title}
                </div>
                <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.58)", lineHeight: 1.35 }}>
                  {mode.desc}
                </div>
              </button>
            ))}
          </div>
          <div style={{ marginTop: 12 }}>
            <SettingSlider
              label={t("notch.smartDelayLabel")}
              hint={t("notch.smartDelayHint")}
              value={settings.notchSmartHideDelayMs / 1000}
              min={0.3}
              max={15}
              step={0.1}
              digits={1}
              suffix=" s"
              disabled={!settings.notchEnabled || settings.notchDisplayMode !== "smart"}
              onChange={(v) => setField("notchSmartHideDelayMs", Math.round(v * 1000))}
            />
          </div>
        </div>
      </div>

      <div className="settings-card">
        <div className="settings-card-title">{t("notch.geometryCard")}</div>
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

        <div style={{ marginTop: 14, opacity: settings.notchEnabled ? 1 : 0.45 }}>
          <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8 }}>
            {t("notch.defaultTabTitle")}
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {(
              [
                { id: "control", label: t("notch.tabControl") },
                { id: "music", label: t("notch.tabMusic") },
                { id: "clock", label: t("notch.tabClock") },
                { id: "weather", label: t("notch.tabWeather") },
                { id: "metrics", label: t("notch.tabMetrics") },
                { id: "shelf", label: t("notch.tabShelf") },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                disabled={!settings.notchEnabled}
                className={`shelf-seg-btn ${
                  settings.notchDefaultTab === tab.id ? "active" : ""
                }`}
                onClick={() => setField("notchDefaultTab", tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
