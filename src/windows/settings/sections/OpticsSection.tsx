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
import {
  SectionHeader,
  SettingRow,
  SettingSegmented,
  SettingSlider,
  SettingToggle,
  SettingsGroup,
} from "../components";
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
  highlightedGroupId?: string | null;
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
  highlightedGroupId,
  applyOptics,
  updateOpticField,
  setField,
  commitSettings,
  flashStatus,
}: OpticsSectionProps) {
  const t = useMemo(() => createTranslator(SETTINGS_I18N, lang), [lang]);
  const accentSwatches = useMemo(() => getAccentSwatches(lang), [lang]);
  const tintSwatches = useMemo(() => getTintSwatches(lang), [lang]);
  const isSolid = settings.performanceMode === "solid";

  return (
    <div className="settings-stack">
      <SectionHeader
        title={t("optics.title")}
        subtitle={t("optics.subtitle")}
        action={
          <button
            type="button"
            className="shelf-seg-btn glass-press"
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

      {/* Preview + Material Presets */}
      <SettingsGroup
        id="optics-preview"
        title={t("optics.presetsCard")}
        index={0}
        highlighted={highlightedGroupId === "optics-preview"}
      >
        <div
          className="settings-preview-banner"
          style={{
            marginBottom: 12,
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
              backdropFilter: isSolid
                ? undefined
                : `blur(${(optics.blur * 11).toFixed(1)}px) saturate(${(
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
      </SettingsGroup>

      {/* Base Tint & Global Accent */}
      <div
        data-settings-group="optics-colors"
        className={`settings-grid-2 settings-cascade-item${
          highlightedGroupId === "optics-colors" ? " search-highlight" : ""
        }`}
        style={{ ["--stagger-i" as string]: 1 }}
      >
        <div className="settings-group">
          <div className="settings-group-header">
            <div className="settings-group-title">{t("optics.tintCard")}</div>
          </div>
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

        <div className="settings-group">
          <div className="settings-group-header">
            <div className="settings-group-title">{t("optics.accentCard")}</div>
          </div>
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

      {/* Shader Sliders */}
      <SettingsGroup
        id="optics-shader"
        title={t("optics.shaderCard")}
        index={2}
        highlighted={highlightedGroupId === "optics-shader"}
      >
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
        </div>
      </SettingsGroup>

      {/* Reactivity & Adaptive Glass */}
      <SettingsGroup
        id="optics-reactivity"
        title={t("optics.reactivityCard")}
        index={3}
        highlighted={highlightedGroupId === "optics-reactivity"}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <SettingToggle
            label={t("optics.musicReactiveLabel")}
            desc={t("optics.musicReactiveDesc")}
            checked={settings.musicReactiveGlass}
            onChange={(v) => setField("musicReactiveGlass", v)}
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
          <SettingRow
            label={t("optics.adaptiveLabel")}
            desc={t("optics.adaptiveDesc")}
          >
            <SettingSegmented<AppSettings["adaptiveGlassColor"]>
              ariaLabel={t("optics.adaptiveLabel")}
              value={(settings.adaptiveGlassColor ?? "off") as AppSettings["adaptiveGlassColor"]}
              onChange={(val) => setField("adaptiveGlassColor", val)}
              options={[
                { value: "off", label: t("optics.adaptiveOff") },
                { value: "media", label: t("optics.adaptiveMedia") },
                { value: "wallpaper", label: t("optics.adaptiveWallpaper") },
              ]}
            />
          </SettingRow>
        </div>
      </SettingsGroup>

      {/* Automatic Profiles */}
      <SettingsGroup
        id="optics-profiles"
        title={t("optics.autoProfilesCard")}
        index={4}
        highlighted={highlightedGroupId === "optics-profiles"}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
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
                padding: "10px 12px",
                borderRadius: 12,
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
          <div className="settings-toggle-grid-2">
            <SettingToggle
              compact
              label={t("optics.gameModeLabel")}
              desc={t("optics.gameModeDesc")}
              checked={Boolean(settings.autoGameModeEnabled)}
              onChange={(v) => setField("autoGameModeEnabled", v)}
            />
            <SettingToggle
              compact
              label={t("optics.batteryOpticsLabel")}
              desc={t("optics.batteryOpticsDesc")}
              checked={Boolean(settings.autoBatteryOpticsEnabled)}
              onChange={(v) => setField("autoBatteryOpticsEnabled", v)}
            />
          </div>
        </div>
      </SettingsGroup>
    </div>
  );
}
