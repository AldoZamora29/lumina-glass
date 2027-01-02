import { invoke } from "@tauri-apps/api/core";
import { BellRing, Sparkles, Volume2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createTranslator, type ResolvedLanguage } from "../../../shared/i18n";
import { SETTINGS_I18N } from "../../../shared/i18n/settings";
import type {
  AppSettings,
  NotifAnimationStyle,
  NotifScreenEffect,
  NotifScreenEffectColor,
  NotifScreenEffectIntensity,
  NotifSoundPreset,
} from "../../../shared/settings";
import { playLiveActivitySound, previewNotifSound } from "../../../shared/soundEngine";
import {
  SettingRow,
  SettingSegmented,
  SettingSlider,
  SettingToggle,
  SettingsGroup,
} from "../components";

export interface NotchNotificationsCardProps {
  lang: ResolvedLanguage;
  settings: AppSettings;
  highlighted?: boolean;
  setField: <K extends keyof AppSettings>(key: K, val: AppSettings[K]) => void;
}

export function NotchNotificationsCard({
  lang,
  settings,
  highlighted,
  setField,
}: NotchNotificationsCardProps) {
  const t = useMemo(() => createTranslator(SETTINGS_I18N, lang), [lang]);
  const [testing, setTesting] = useState(false);
  const testTimerRef = useRef<number | null>(null);
  const lastVolPreviewRef = useRef(0);

  useEffect(() => {
    return () => {
      if (testTimerRef.current !== null) {
        window.clearTimeout(testTimerRef.current);
      }
    };
  }, []);

  const notifsActive = settings.notchEnabled && settings.notchHandleNotifications;
  const soundPreset: NotifSoundPreset = settings.notifSoundPreset ?? "liquid-drop";
  const soundVolume = settings.notifSoundVolume ?? 0.65;
  const screenEffect: NotifScreenEffect = settings.notifScreenEffect ?? "edge-glow";
  const screenIntensity: NotifScreenEffectIntensity =
    settings.notifScreenEffectIntensity ?? "medium";
  const screenColor: NotifScreenEffectColor = settings.notifScreenEffectColor ?? "app";
  const animStyle: NotifAnimationStyle = settings.notifAnimationStyle ?? "droplet";

  const handleSelectSound = (preset: NotifSoundPreset) => {
    setField("notifSoundPreset", preset);
    if (preset !== "off") {
      previewNotifSound(preset, soundVolume);
    }
  };

  const handleVolumeChange = (pct: number) => {
    const nextVol = Math.max(0, Math.min(1, pct / 100));
    setField("notifSoundVolume", nextVol);
    const now = performance.now();
    if (soundPreset !== "off" && now - lastVolPreviewRef.current > 240) {
      lastVolPreviewRef.current = now;
      previewNotifSound(soundPreset, nextVol);
    }
  };

  const handleTestNotification = () => {
    if (testTimerRef.current !== null) {
      window.clearTimeout(testTimerRef.current);
    }
    setTesting(true);
    testTimerRef.current = window.setTimeout(() => {
      testTimerRef.current = null;
      setTesting(false);
    }, 950);

    if (settings.notchEnabled) {
      const overrideConfig = {
        notificationStyle: settings.notchNotificationStyle === "toast" ? "toast" : "inline",
        animationStyle: animStyle,
        soundPreset,
        soundVolume,
        screenEffect,
        screenEffectIntensity: screenIntensity,
        screenEffectColor: screenColor,
        accentColor: settings.accentColor,
      };
      void invoke("trigger_test_notification", { overrideConfig }).catch(() => {});
      return;
    }

    // Fallback preview when Notch is disabled so sound & screen FX can still be tested live.
    if (soundPreset !== "off") {
      previewNotifSound(soundPreset, soundVolume);
    }
    if (screenEffect !== "off") {
      void invoke("trigger_notif_screen_fx", {
        effect: screenEffect,
        colorHex: settings.accentColor,
        intensity: screenIntensity,
        forcePreview: true,
      }).catch(() => {});
    }
  };

  return (
    <SettingsGroup
      id="notch-notifications"
      title={t("notch.notificationsCard")}
      index={2}
      highlighted={highlighted}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {/* Core toggles */}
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
          <SettingToggle
            compact
            label={t("notch.soundLiveLabel")}
            desc={t("notch.soundLiveDesc")}
            checked={settings.notifSoundLiveActivities !== false}
            disabled={!settings.notchEnabled}
            onChange={(v) => {
              setField("notifSoundLiveActivities", v);
              if (v) {
                playLiveActivitySound("bt-connect", {
                  enabled: true,
                  volume: soundVolume,
                  dndEnabled: false,
                });
              }
            }}
          />
        </div>

        {/* Presentation & Animation */}
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 10,
            paddingTop: 4,
            borderTop: "1px solid rgba(255,255,255,0.08)",
          }}
        >
          <SettingRow label={t("notch.notifStyleLabel")} disabled={!notifsActive}>
            <SettingSegmented<"inline" | "toast">
              ariaLabel={t("notch.notifStyleLabel")}
              disabled={!notifsActive}
              value={settings.notchNotificationStyle === "toast" ? "toast" : "inline"}
              onChange={(val) => setField("notchNotificationStyle", val)}
              options={[
                { value: "inline", label: t("notch.notifStyleInlineTitle") },
                { value: "toast", label: t("notch.notifStyleToastTitle") },
              ]}
            />
          </SettingRow>

          <SettingRow
            label={t("notch.animStyleLabel")}
            desc={t("notch.animStyleDesc")}
            disabled={!notifsActive}
          >
            <SettingSegmented<NotifAnimationStyle>
              ariaLabel={t("notch.animStyleLabel")}
              disabled={!notifsActive}
              value={animStyle}
              onChange={(val) => setField("notifAnimationStyle", val)}
              options={[
                { value: "droplet", label: t("notch.animDroplet") },
                { value: "classic", label: t("notch.animClassic") },
              ]}
            />
          </SettingRow>
        </div>

        {/* Glass Foley Sound Engine */}
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 10,
            paddingTop: 10,
            borderTop: "1px solid rgba(255,255,255,0.08)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 650 }}>
              <Volume2 size={14} color="var(--accent)" />
              <span>{t("notch.soundSectionTitle")}</span>
            </div>
            <button
              type="button"
              className="settings-btn"
              disabled={soundPreset === "off"}
              onClick={() => previewNotifSound(soundPreset, soundVolume)}
              style={{ padding: "4px 10px", fontSize: 11 }}
            >
              {t("notch.soundPreviewBtn")}
            </button>
          </div>

          <SettingSegmented<NotifSoundPreset>
            fullWidth
            ariaLabel={t("notch.soundSectionTitle")}
            disabled={!notifsActive}
            value={soundPreset}
            onChange={handleSelectSound}
            options={[
              { value: "off", label: t("notch.soundOff") },
              { value: "liquid-drop", label: t("notch.soundLiquidDrop") },
              { value: "crystal-chime", label: t("notch.soundCrystalChime") },
              { value: "soft-bubble", label: t("notch.soundSoftBubble") },
              { value: "glass-tap", label: t("notch.soundGlassTap") },
            ]}
          />

          <SettingSlider
            label={t("notch.soundVolumeLabel")}
            value={Math.round(soundVolume * 100)}
            min={0}
            max={100}
            step={5}
            digits={0}
            suffix="%"
            disabled={!notifsActive || soundPreset === "off"}
            onChange={handleVolumeChange}
          />
        </div>

        {/* Full-Screen Notification Effects */}
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 10,
            paddingTop: 10,
            borderTop: "1px solid rgba(255,255,255,0.08)",
          }}
        >
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 650 }}>
            <Sparkles size={14} color="var(--accent)" />
            <span>{t("notch.screenFxSectionTitle")}</span>
          </div>

          <SettingSegmented<NotifScreenEffect>
            fullWidth
            ariaLabel={t("notch.screenFxSectionTitle")}
            disabled={!notifsActive}
            value={screenEffect}
            onChange={(val) => setField("notifScreenEffect", val)}
            options={[
              { value: "off", label: t("notch.screenFxOff") },
              { value: "edge-glow", label: t("notch.screenFxEdgeGlow") },
              { value: "top-ripple", label: t("notch.screenFxTopRipple") },
              { value: "corner-halo", label: t("notch.screenFxCornerHalo") },
            ]}
          />

          <div className="settings-grid-2" style={{ opacity: notifsActive && screenEffect !== "off" ? 1 : 0.45 }}>
            <div>
              <div style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.7)", marginBottom: 6 }}>
                {t("notch.screenFxIntensityLabel")}
              </div>
              <SettingSegmented<NotifScreenEffectIntensity>
                fullWidth
                ariaLabel={t("notch.screenFxIntensityLabel")}
                disabled={!notifsActive || screenEffect === "off"}
                value={screenIntensity}
                onChange={(val) => setField("notifScreenEffectIntensity", val)}
                options={[
                  { value: "subtle", label: t("notch.intensitySubtle") },
                  { value: "medium", label: t("notch.intensityMedium") },
                  { value: "vivid", label: t("notch.intensityVivid") },
                ]}
              />
            </div>

            <div>
              <div style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.7)", marginBottom: 6 }}>
                {t("notch.screenFxColorLabel")}
              </div>
              <SettingSegmented<NotifScreenEffectColor>
                fullWidth
                ariaLabel={t("notch.screenFxColorLabel")}
                disabled={!notifsActive || screenEffect === "off"}
                value={screenColor}
                onChange={(val) => setField("notifScreenEffectColor", val)}
                options={[
                  { value: "app", label: t("notch.colorApp") },
                  { value: "accent", label: t("notch.colorAccent") },
                ]}
              />
            </div>
          </div>
        </div>

        {/* Live Test Button */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            paddingTop: 10,
            borderTop: "1px solid rgba(255,255,255,0.08)",
          }}
        >
          <div style={{ fontSize: 11, color: "rgba(255,255,255,0.6)", lineHeight: 1.35 }}>
            {t("notch.testNotifDesc")}
          </div>
          <button
            type="button"
            className={`settings-btn primary${testing ? " active" : ""}`}
            onClick={handleTestNotification}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "7px 14px",
              flexShrink: 0,
              fontSize: 12,
              fontWeight: 650,
            }}
          >
            <BellRing size={13} />
            <span>{testing ? t("notch.testNotifSent") : t("notch.testNotifBtn")}</span>
          </button>
        </div>
      </div>
    </SettingsGroup>
  );
}
