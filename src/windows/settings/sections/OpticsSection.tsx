import { RotateCcw } from "lucide-react";
import { useMemo, type MutableRefObject } from "react";
import {
  DEFAULT_OPTICS,
  OPTICS_PRESETS,
  type GlassOptics,
} from "../../../engine/LiquidGlassCanvas";
import { createTranslator, type ResolvedLanguage } from "../../../shared/i18n";
import { SETTINGS_I18N } from "../../../shared/i18n/settings";
import { DEFAULT_APP_SETTINGS, type AppSettings } from "../../../shared/settings";
import { SectionHeader, SettingSlider, SettingToggle } from "../components";
import {
  HOURS_24,
  getAccentSwatches,
  getLocalizedOpticsPreset,
  getTintSwatches,
} from "../types";

export interface OpticsSectionProps {
  lang: ResolvedLanguage;
  optics: GlassOptics;
  settings: AppSettings;
  settingsRef: MutableRefObject<AppSettings>;
  activePresetId: string | null;
  applyOptics: (next: GlassOptics, persist?: boolean) => void;
  updateOpticField: <K extends keyof GlassOptics>(key: K, val: GlassOptics[K]) => void;
  setField: <K extends keyof AppSettings>(key: K, val: AppSettings[K]) => void;
  commitSettings: (next: AppSettings, immediate?: boolean) => void;
  flashStatus: (msg: string) => void;
}

export function OpticsSection({
  lang,
  optics,
  settings,
  settingsRef,
  activePresetId,
  applyOptics,
  updateOpticField,
  setField,
  commitSettings,
  flashStatus,
}: OpticsSectionProps) {
  const t = useMemo(() => createTranslator(SETTINGS_I18N, lang), [lang]);
  const accentSwatches = useMemo(() => getAccentSwatches(lang), [lang]);
  const tintSwatches = useMemo(() => getTintSwatches(lang), [lang]);

  return (
    <div className="settings-stack">
      <SectionHeader
        title={t("optics.title")}
        subtitle={t("optics.subtitle")}
        action={
          <button
            type="button"
            className="shelf-seg-btn"
            onClick={() => {
              const resetOptics = { ...DEFAULT_OPTICS };
              applyOptics(resetOptics, false);
              commitSettings(
                {
                  ...settingsRef.current,
                  accentColor: DEFAULT_APP_SETTINGS.accentColor,
                  mediaArtBgOpacity: DEFAULT_APP_SETTINGS.mediaArtBgOpacity,
                  musicReactiveGlass: DEFAULT_APP_SETTINGS.musicReactiveGlass,
                  glassOptics: resetOptics,
                },
                true
              );
              flashStatus(t("toast.opticsReset"));
            }}
          >
            <RotateCcw size={11.5} /> {t("optics.resetBtn")}
          </button>
        }
      />

      {/* Live Glass Preview Banner */}
      <div
        className="settings-preview-banner"
        style={{
          background: `radial-gradient(circle at 18% 30%, ${settings.accentColor}44, transparent 52%), radial-gradient(circle at 82% 70%, #a855f744, transparent 55%), linear-gradient(135deg, #101829, #1c132b)`,
        }}
      >
        <div
          className="settings-preview-pill"
          style={{
            background: `${optics.tintHex}${Math.round(
              Math.min(0.92, Math.max(0.2, optics.tintAlpha)) * 255
            )
              .toString(16)
              .padStart(2, "0")}`,
            backdropFilter: `blur(${(optics.blur * 11).toFixed(1)}px) saturate(${(
              optics.saturation * 100
            ).toFixed(0)}%)`,
            boxShadow: `inset 0 1px 0 rgba(255,255,255,${Math.min(
              0.55,
              0.14 * optics.rimStrength
            ).toFixed(2)}), 0 12px ${Math.round(28 * optics.shadowStrength)}px rgba(0,0,0,0.55)`,
            borderColor: `rgba(255,255,255,${Math.min(
              0.45,
              0.14 + 0.1 * optics.rimStrength
            ).toFixed(2)})`,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <span
              style={{
                width: 10,
                height: 10,
                borderRadius: "50%",
                background: settings.accentColor,
                boxShadow: `0 0 10px ${settings.accentColor}`,
              }}
            />
            <span style={{ fontSize: 13, fontWeight: 650 }}>{t("optics.previewTitle")}</span>
          </div>
          <div style={{ fontSize: 11, color: "rgba(255,255,255,0.68)" }} className="tabular-nums">
            {t("optics.previewStats", {
              blur: optics.blur.toFixed(2),
              refraction: optics.refraction.toFixed(2),
              chromatic: optics.chromatic.toFixed(2),
            })}
          </div>
        </div>
      </div>

      {/* Material Presets */}
      <div className="settings-card">
        <div className="settings-card-title">{t("optics.presetsCard")}</div>
        <div className="settings-preset-grid">
          {OPTICS_PRESETS.map((preset) => {
            const loc = getLocalizedOpticsPreset(preset, lang);
            return (
              <button
                key={preset.id}
                type="button"
                className={`settings-preset-card ${
                  activePresetId === preset.id ? "active" : ""
                }`}
                onClick={() => {
                  applyOptics({ ...preset.optics });
                  flashStatus(t("toast.presetApplied", { name: loc.name }));
                }}
              >
                <div style={{ fontSize: 12, fontWeight: 650 }}>{loc.name}</div>
                <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.58)", marginTop: 2 }}>
                  {loc.desc}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Shader Sliders */}
      <div className="settings-card">
        <div className="settings-card-title">{t("optics.shaderCard")}</div>
        <div className="settings-grid-2">
          <SettingSlider
            label={t("optics.blurLabel")}
            hint={t("optics.blurHint")}
            value={optics.blur}
            min={0.1}
            max={2.8}
            step={0.05}
            onChange={(v) => updateOpticField("blur", v)}
          />
          <SettingSlider
            label={t("optics.refractionLabel")}
            hint={t("optics.refractionHint")}
            value={optics.refraction}
            min={0}
            max={2}
            step={0.05}
            onChange={(v) => updateOpticField("refraction", v)}
          />
          <SettingSlider
            label={t("optics.chromaticLabel")}
            hint={t("optics.chromaticHint")}
            value={optics.chromatic}
            min={0}
            max={2}
            step={0.05}
            onChange={(v) => updateOpticField("chromatic", v)}
          />
          <SettingSlider
            label={t("optics.tintAlphaLabel")}
            hint={t("optics.tintAlphaHint")}
            value={optics.tintAlpha}
            min={0.25}
            max={0.85}
            step={0.02}
            onChange={(v) => updateOpticField("tintAlpha", v)}
          />
          <SettingSlider
            label={t("optics.rimLabel")}
            hint={t("optics.rimHint")}
            value={optics.rimStrength}
            min={0}
            max={2}
            step={0.05}
            onChange={(v) => updateOpticField("rimStrength", v)}
          />
          <SettingSlider
            label={t("optics.smoothKLabel")}
            hint={t("optics.smoothKHint")}
            value={optics.smoothK}
            min={0}
            max={32}
            step={1}
            digits={0}
            suffix=" px"
            onChange={(v) => updateOpticField("smoothK", Math.round(v))}
          />
          <SettingSlider
            label={t("optics.saturationLabel")}
            hint={t("optics.saturationHint")}
            value={optics.saturation}
            min={0.5}
            max={2.0}
            step={0.05}
            onChange={(v) => updateOpticField("saturation", v)}
          />
          <SettingSlider
            label={t("optics.shadowLabel")}
            hint={t("optics.shadowHint")}
            value={optics.shadowStrength}
            min={0}
            max={1.5}
            step={0.05}
            onChange={(v) => updateOpticField("shadowStrength", v)}
          />
          <SettingSlider
            label={t("optics.mediaBgLabel")}
            hint={t("optics.mediaBgHint")}
            value={Math.round((settings.mediaArtBgOpacity ?? 0.25) * 100)}
            min={0}
            max={85}
            step={1}
            digits={0}
            suffix="%"
            onChange={(v) => setField("mediaArtBgOpacity", Math.round(v) / 100)}
          />
        </div>
        <div className="settings-toggle-list" style={{ marginTop: 12 }}>
          <SettingToggle
            label={t("optics.musicReactiveLabel")}
            desc={t("optics.musicReactiveDesc")}
            checked={settings.musicReactiveGlass}
            onChange={(v) => setField("musicReactiveGlass", v)}
          />
        </div>

        <div style={{ marginTop: 12, paddingTop: 12, borderTop: "1px solid rgba(255,255,255,0.08)" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
            <div>
              <div style={{ fontSize: 12, fontWeight: 600, color: "rgba(255,255,255,0.9)" }}>
                {t("optics.adaptiveLabel")}
              </div>
              <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.52)", marginTop: 1 }}>
                {t("optics.adaptiveDesc")}
              </div>
            </div>
            <select
              className="settings-select"
              value={settings.adaptiveGlassColor ?? "off"}
              onChange={(e) =>
                setField(
                  "adaptiveGlassColor",
                  e.target.value as AppSettings["adaptiveGlassColor"]
                )
              }
            >
              <option value="off">{t("optics.adaptiveOff")}</option>
              <option value="media">{t("optics.adaptiveMedia")}</option>
              <option value="wallpaper">{t("optics.adaptiveWallpaper")}</option>
            </select>
          </div>
        </div>
      </div>

      {/* Automatic Profiles */}
      <div className="settings-card">
        <div className="settings-card-title">{t("optics.autoProfilesCard")}</div>
        <div className="settings-toggle-list">
          <SettingToggle
            label={t("optics.scheduleLabel")}
            desc={t("optics.scheduleDesc")}
            checked={Boolean(settings.autoThemeScheduleEnabled)}
            onChange={(v) => setField("autoThemeScheduleEnabled", v)}
          />
          {settings.autoThemeScheduleEnabled && (
            <div
              className="settings-grid-2 settings-confirm-enter"
              style={{
                padding: "8px 10px",
                borderRadius: 10,
                background: "rgba(255,255,255,0.035)",
                border: "1px solid rgba(255,255,255,0.08)",
              }}
            >
              <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.78)" }}>
                  {t("optics.dayPreset")}
                </span>
                <select
                  className="settings-select"
                  value={settings.autoThemeDayPreset || "crystal"}
                  onChange={(e) => setField("autoThemeDayPreset", e.target.value)}
                >
                  {OPTICS_PRESETS.map((p) => (
                    <option key={p.id} value={p.id}>
                      {getLocalizedOpticsPreset(p, lang).name}
                    </option>
                  ))}
                </select>
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.78)" }}>
                  {t("optics.dayHour")}
                </span>
                <select
                  className="settings-select tabular-nums"
                  value={settings.autoThemeDayHour ?? 7}
                  onChange={(e) => setField("autoThemeDayHour", Number(e.target.value))}
                >
                  {HOURS_24.map((h) => (
                    <option key={h} value={h}>
                      {String(h).padStart(2, "0")}:00
                    </option>
                  ))}
                </select>
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.78)" }}>
                  {t("optics.nightPreset")}
                </span>
                <select
                  className="settings-select"
                  value={settings.autoThemeNightPreset || "obsidian"}
                  onChange={(e) => setField("autoThemeNightPreset", e.target.value)}
                >
                  {OPTICS_PRESETS.map((p) => (
                    <option key={p.id} value={p.id}>
                      {getLocalizedOpticsPreset(p, lang).name}
                    </option>
                  ))}
                </select>
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.78)" }}>
                  {t("optics.nightHour")}
                </span>
                <select
                  className="settings-select tabular-nums"
                  value={settings.autoThemeNightHour ?? 19}
                  onChange={(e) => setField("autoThemeNightHour", Number(e.target.value))}
                >
                  {HOURS_24.map((h) => (
                    <option key={h} value={h}>
                      {String(h).padStart(2, "0")}:00
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}
          <SettingToggle
            label={t("optics.gameModeLabel")}
            desc={t("optics.gameModeDesc")}
            checked={Boolean(settings.autoGameModeEnabled)}
            onChange={(v) => setField("autoGameModeEnabled", v)}
          />
          <SettingToggle
            label={t("optics.batteryOpticsLabel")}
            desc={t("optics.batteryOpticsDesc")}
            checked={Boolean(settings.autoBatteryOpticsEnabled)}
            onChange={(v) => setField("autoBatteryOpticsEnabled", v)}
          />
        </div>
      </div>

      {/* Colors */}
      <div className="settings-grid-2">
        <div className="settings-card">
          <div className="settings-card-title">{t("optics.tintCard")}</div>
          <div className="settings-swatch-row">
            {tintSwatches.map((sw) => (
              <button
                key={sw.hex}
                type="button"
                title={sw.name}
                className={`settings-swatch ${
                  optics.tintHex.toLowerCase() === sw.hex ? "active" : ""
                }`}
                style={{ background: sw.hex }}
                onClick={() => updateOpticField("tintHex", sw.hex)}
              />
            ))}
            <label className="settings-color-picker" title={t("optics.pickCustomColor")}>
              <input
                type="color"
                value={optics.tintHex}
                onChange={(e) => updateOpticField("tintHex", e.target.value)}
              />
              <span>{optics.tintHex}</span>
            </label>
          </div>
        </div>

        <div className="settings-card">
          <div className="settings-card-title">{t("optics.accentCard")}</div>
          <div className="settings-swatch-row">
            {accentSwatches.map((sw) => (
              <button
                key={sw.hex}
                type="button"
                title={sw.name}
                className={`settings-swatch ${
                  settings.accentColor.toLowerCase() === sw.hex ? "active" : ""
                }`}
                style={{ background: sw.hex }}
                onClick={() => setField("accentColor", sw.hex)}
              />
            ))}
            <label className="settings-color-picker" title={t("optics.pickCustomColor")}>
              <input
                type="color"
                value={settings.accentColor}
                onChange={(e) => setField("accentColor", e.target.value)}
              />
              <span>{settings.accentColor}</span>
            </label>
          </div>
        </div>
      </div>
    </div>
  );
}
