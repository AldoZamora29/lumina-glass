import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  ChevronLeft,
  ChevronRight,
  MonitorUp,
  PanelRight,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BackdropSurface } from "../../engine/BackdropSurface";
import {
  DEFAULT_OPTICS,
  OPTICS_PRESETS,
  type GlassCapsule,
  type GlassOptics,
} from "../../engine/LiquidGlassCanvas";
import {
  createTranslator,
  resolveLanguage,
  type AppLanguage,
} from "../../shared/i18n";
import {
  ONBOARDING_I18N,
  type OnboardingI18nKey,
} from "../../shared/i18n/onboarding";
import {
  applyAccentColor,
  DEFAULT_APP_SETTINGS,
  resolvePerformanceMode,
  type AppSettings,
  type PerformanceMode,
} from "../../shared/settings";
import { ACCENT_SWATCHES } from "../settings/types";
import "./onboarding.css";

const TOTAL_STEPS = 4;
const ONBOARDING_W = 660;
const ONBOARDING_H = 520;

const PRESET_LABELS: Record<string, { name: OnboardingI18nKey; desc: OnboardingI18nKey }> = {
  obsidian: { name: "preset.obsidian.name", desc: "preset.obsidian.desc" },
  crystal: { name: "preset.crystal.name", desc: "preset.crystal.desc" },
  frosted: { name: "preset.frosted.name", desc: "preset.frosted.desc" },
  prism: { name: "preset.prism.name", desc: "preset.prism.desc" },
  minimal: { name: "preset.minimal.name", desc: "preset.minimal.desc" },
};

function findMatchingPresetId(optics: GlassOptics): string {
  const match = OPTICS_PRESETS.find(
    (p) =>
      Math.abs(p.optics.blur - optics.blur) < 0.05 &&
      Math.abs(p.optics.refraction - optics.refraction) < 0.05 &&
      Math.abs(p.optics.chromatic - optics.chromatic) < 0.05 &&
      p.optics.tintHex.toLowerCase() === optics.tintHex.toLowerCase()
  );
  return match?.id ?? "obsidian";
}

export function OnboardingApp() {
  const [step, setStep] = useState(0);
  const [stepDir, setStepDir] = useState<1 | -1>(1);
  const goToStep = (next: number) => {
    const clamped = Math.max(0, Math.min(TOTAL_STEPS - 1, next));
    setStep((cur) => {
      if (clamped !== cur) {
        setStepDir(clamped > cur ? 1 : -1);
      }
      return clamped;
    });
  };
  const [settings, setSettings] = useState<AppSettings>({ ...DEFAULT_APP_SETTINGS });
  const [optics, setOptics] = useState<GlassOptics>({ ...DEFAULT_OPTICS });
  const [finishing, setFinishing] = useState(false);
  const [systemRamGb, setSystemRamGb] = useState<number>(0);

  const settingsRef = useRef<AppSettings>(settings);
  const capsulesRef = useRef<GlassCapsule[]>([
    { x: 0, y: 0, w: ONBOARDING_W, h: ONBOARDING_H, radius: 28 },
  ]);
  const opticsRef = useRef<GlassOptics>(optics);
  const animatingRef = useRef(false);
  const requestRenderRef = useRef<(() => void) | null>(null);

  const lang = useMemo(() => resolveLanguage(settings.language), [settings.language]);
  const t = useMemo(() => createTranslator(ONBOARDING_I18N, lang), [lang]);
  const activePresetId = useMemo(() => findMatchingPresetId(optics), [optics]);

  useEffect(() => {
    settingsRef.current = settings;
    applyAccentColor(settings.accentColor);
  }, [settings]);

  useEffect(() => {
    opticsRef.current = optics;
    requestRenderRef.current?.();
  }, [optics]);

  useEffect(() => {
    const syncCapsule = () => {
      capsulesRef.current = [
        { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight, radius: 28 },
      ];
      requestRenderRef.current?.();
    };
    syncCapsule();
    window.addEventListener("resize", syncCapsule);
    return () => window.removeEventListener("resize", syncCapsule);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void invoke<AppSettings>("get_app_settings")
      .then((loaded) => {
        if (cancelled || !loaded) return;
        setSettings(loaded);
        if (loaded.glassOptics) {
          setOptics(loaded.glassOptics);
        }
      })
      .catch(() => {});

    void invoke<number>("get_system_ram_gb")
      .then((gb) => {
        if (!cancelled && Number.isFinite(gb) && gb > 0) setSystemRamGb(gb);
      })
      .catch(() => {});

    const unSettings = listen<AppSettings>("settings:changed", (ev) => {
      if (cancelled || !ev.payload) return;
      setSettings(ev.payload);
      if (ev.payload.glassOptics) {
        setOptics(ev.payload.glassOptics);
      }
    });
    const unOptics = listen<GlassOptics>("glass:optics", (ev) => {
      if (cancelled || !ev.payload) return;
      setOptics(ev.payload);
    });

    const raf1 = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        void invoke("mark_overlay_ready", { windowId: "onboarding" }).catch(() => {});
      });
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
      void unSettings.then((f) => f()).catch(() => {});
      void unOptics.then((f) => f()).catch(() => {});
    };
  }, []);

  const persistUpdate = useCallback((patch: Partial<AppSettings>) => {
    const next: AppSettings = { ...settingsRef.current, ...patch };
    settingsRef.current = next;
    setSettings(next);
    void invoke<AppSettings>("update_app_settings", { settings: next }).catch(() => {});
  }, []);

  const handleSelectPreset = useCallback(
    (presetOptics: GlassOptics) => {
      const cloned = { ...presetOptics };
      setOptics(cloned);
      opticsRef.current = cloned;
      requestRenderRef.current?.();
      persistUpdate({ glassOptics: cloned });
    },
    [persistUpdate]
  );

  const handleSelectPerfMode = useCallback(
    (mode: PerformanceMode) => {
      persistUpdate({
        performanceMode: mode,
        powerSaverMode: mode !== "full",
      });
    },
    [persistUpdate]
  );

  const handleComplete = useCallback(() => {
    if (finishing) return;
    setFinishing(true);
    void invoke("complete_onboarding")
      .catch(() => {})
      .finally(() => setFinishing(false));
  }, [finishing]);

  const langChoices: Array<{
    value: AppLanguage;
    title: OnboardingI18nKey;
    desc: OnboardingI18nKey;
  }> = [
    { value: "auto", title: "step1.langAutoTitle", desc: "step1.langAutoDesc" },
    { value: "es", title: "step1.langEsTitle", desc: "step1.langEsDesc" },
    { value: "en", title: "step1.langEnTitle", desc: "step1.langEnDesc" },
  ];

  const dockStyles: Array<{
    value: AppSettings["dockVisualStyle"];
    title: OnboardingI18nKey;
    desc: OnboardingI18nKey;
  }> = [
    { value: "floating", title: "step2.dockFloatingTitle", desc: "step2.dockFloatingDesc" },
    { value: "notch", title: "step2.dockNotchTitle", desc: "step2.dockNotchDesc" },
    { value: "full-width", title: "step2.dockFullTitle", desc: "step2.dockFullDesc" },
  ];

  return (
    <div className="onboarding-root">
      <BackdropSurface
        windowId="onboarding"
        active={true}
        performanceMode={settings.performanceMode}
        powerSaver={settings.powerSaverMode}
        capsulesRef={capsulesRef}
        opticsRef={opticsRef}
        animatingRef={animatingRef}
        requestRenderRef={requestRenderRef}
      />

      <div className="onboarding-shell">
        <header className="onboarding-header" data-tauri-drag-region>
          <div className="onboarding-brand" data-tauri-drag-region>
            <div className="onboarding-brand-icon">
              <Sparkles size={15} />
            </div>
            <span className="onboarding-brand-title">{t("window.title")}</span>
            <span className="onboarding-step-pill">
              {t("common.stepOf", { current: step + 1, total: TOTAL_STEPS })}
            </span>
          </div>

          <div className="onboarding-header-actions">
            {step < TOTAL_STEPS - 1 && (
              <button
                type="button"
                className="onboarding-skip-btn"
                onClick={handleComplete}
                disabled={finishing}
              >
                {t("common.skip")}
              </button>
            )}
            <button
              type="button"
              className="onboarding-close-btn"
              aria-label={t("common.closeAria")}
              onClick={handleComplete}
              disabled={finishing}
            >
              <X size={14} />
            </button>
          </div>
        </header>

        <main
          key={step}
          className="onboarding-body"
          style={{ ["--step-dir" as string]: stepDir }}
        >
          {step === 0 && (
            <>
              <div className="onboarding-hero-badge">
                <Sparkles size={12} />
                {t("step1.badge")}
              </div>
              <div>
                <h1 className="onboarding-title">{t("step1.title")}</h1>
                <p className="onboarding-desc" style={{ marginTop: 8 }}>
                  {t("step1.desc")}
                </p>
              </div>
              <div style={{ marginTop: 6 }}>
                <div className="onboarding-section-label">{t("step1.languageLabel")}</div>
                <div className="onboarding-grid-3">
                  {langChoices.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className={`onboarding-choice-card ${
                        settings.language === opt.value ? "active" : ""
                      }`}
                      onClick={() => persistUpdate({ language: opt.value })}
                    >
                      <span className="onboarding-choice-title">{t(opt.title)}</span>
                      <span className="onboarding-choice-desc">{t(opt.desc)}</span>
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}

          {step === 1 && (
            <>
              <div>
                <h1 className="onboarding-title">{t("step2.title")}</h1>
                <p className="onboarding-desc" style={{ marginTop: 6 }}>
                  {t("step2.desc")}
                </p>
              </div>

              <div>
                <div className="onboarding-section-label">{t("step2.notchStyleLabel")}</div>
                <div className="onboarding-grid-2">
                  {(
                    [
                      {
                        value: "island",
                        title: "step2.notchIslandTitle",
                        desc: "step2.notchIslandDesc",
                      },
                      {
                        value: "notch",
                        title: "step2.notchAttachTitle",
                        desc: "step2.notchAttachDesc",
                      },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className={`onboarding-choice-card compact ${
                        settings.notchVisualStyle === opt.value ? "active" : ""
                      }`}
                      onClick={() => persistUpdate({ notchVisualStyle: opt.value })}
                    >
                      <span className="onboarding-choice-title">{t(opt.title)}</span>
                      <span className="onboarding-choice-desc">{t(opt.desc)}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="onboarding-section-label">{t("step2.dockStyleLabel")}</div>
                <div className="onboarding-grid-3">
                  {dockStyles.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className={`onboarding-choice-card compact ${
                        settings.dockVisualStyle === opt.value ? "active" : ""
                      }`}
                      onClick={() => persistUpdate({ dockVisualStyle: opt.value })}
                    >
                      <span className="onboarding-choice-title">{t(opt.title)}</span>
                      <span className="onboarding-choice-desc">{t(opt.desc)}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div
                  role="switch"
                  tabIndex={0}
                  aria-checked={settings.dockHideTaskbar}
                  className="onboarding-toggle-row"
                  onClick={() =>
                    persistUpdate({ dockHideTaskbar: !settings.dockHideTaskbar })
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      persistUpdate({ dockHideTaskbar: !settings.dockHideTaskbar });
                    }
                  }}
                >
                  <div>
                    <div className="onboarding-toggle-title">{t("step2.hideTaskbarLabel")}</div>
                    <div className="onboarding-toggle-desc">{t("step2.hideTaskbarDesc")}</div>
                  </div>
                  <div className={`onboarding-switch ${settings.dockHideTaskbar ? "on" : ""}`}>
                    <div className="onboarding-switch-thumb" />
                  </div>
                </div>

                <div
                  role="switch"
                  tabIndex={0}
                  aria-checked={settings.launchAtStartup}
                  className="onboarding-toggle-row"
                  onClick={() =>
                    persistUpdate({ launchAtStartup: !settings.launchAtStartup })
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      persistUpdate({ launchAtStartup: !settings.launchAtStartup });
                    }
                  }}
                >
                  <div>
                    <div className="onboarding-toggle-title">{t("step2.autostartLabel")}</div>
                    <div className="onboarding-toggle-desc">{t("step2.autostartDesc")}</div>
                  </div>
                  <div className={`onboarding-switch ${settings.launchAtStartup ? "on" : ""}`}>
                    <div className="onboarding-switch-thumb" />
                  </div>
                </div>
              </div>
            </>
          )}

          {step === 2 && (
            <>
              <div>
                <h1 className="onboarding-title">{t("step3.title")}</h1>
                <p className="onboarding-desc" style={{ marginTop: 6 }}>
                  {t("step3.desc")}
                </p>
              </div>

              <div>
                <div className="onboarding-section-label">{t("step3.presetsLabel")}</div>
                <div className="onboarding-grid-5">
                  {OPTICS_PRESETS.map((preset) => {
                    const labels = PRESET_LABELS[preset.id];
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className={`onboarding-choice-card compact ${
                          activePresetId === preset.id ? "active" : ""
                        }`}
                        onClick={() => handleSelectPreset(preset.optics)}
                      >
                        <span className="onboarding-choice-title">
                          {labels ? t(labels.name) : preset.name}
                        </span>
                        <span className="onboarding-choice-desc">
                          {labels ? t(labels.desc) : preset.desc}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <div className="onboarding-section-label">{t("step3.accentLabel")}</div>
                <div className="onboarding-accent-row">
                  {ACCENT_SWATCHES.map((sw) => (
                    <button
                      key={sw.hex}
                      type="button"
                      title={sw.name}
                      aria-label={sw.name}
                      className={`onboarding-swatch ${
                        settings.accentColor.toLowerCase() === sw.hex.toLowerCase()
                          ? "active"
                          : ""
                      }`}
                      style={{ background: sw.hex }}
                      onClick={() => persistUpdate({ accentColor: sw.hex })}
                    />
                  ))}
                </div>
              </div>

              <div className="onboarding-preview-card">
                <div>
                  <div className="onboarding-hero-badge" style={{ marginBottom: 6 }}>
                    {t("step3.previewBadge")}
                  </div>
                  <div style={{ fontSize: 13.5, fontWeight: 700 }}>
                    {t("step3.previewTitle")}
                  </div>
                  <div style={{ fontSize: 11, color: "rgba(255,255,255,0.65)", marginTop: 2 }}>
                    {t("step3.previewStats", {
                      blur: optics.blur.toFixed(2),
                      refraction: optics.refraction.toFixed(2),
                      chromatic: optics.chromatic.toFixed(2),
                    })}
                  </div>
                </div>
                <div
                  style={{
                    width: 48,
                    height: 48,
                    borderRadius: 16,
                    background: "var(--accent-soft)",
                    border: "1px solid var(--accent-border)",
                    boxShadow: "0 0 24px var(--accent-glow)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    color: "var(--accent)",
                    flexShrink: 0,
                  }}
                >
                  <Sparkles size={20} />
                </div>
              </div>

              {systemRamGb > 0 && systemRamGb <= 8.5 && (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                    gap: 8,
                    padding: "9px 12px",
                    borderRadius: 12,
                    background: "rgba(250, 204, 21, 0.08)",
                    border: "1px solid rgba(250, 204, 21, 0.28)",
                    fontSize: 11,
                    color: "#fde68a",
                  }}
                >
                  <span style={{ flex: "1 1 240px", lineHeight: 1.35 }}>
                    {t("step3.lowRamHint", { ram: Math.round(systemRamGb) })}
                  </span>
                  <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                    {(
                      [
                        { mode: "eco", label: "step3.useEcoBtn" },
                        { mode: "solid", label: "step3.useSolidBtn" },
                        { mode: "full", label: "step3.keepFullBtn" },
                      ] as const
                    ).map((opt) => {
                      const active = resolvePerformanceMode(settings) === opt.mode;
                      return (
                        <button
                          key={opt.mode}
                          type="button"
                          className="onboarding-lowram-btn"
                          onClick={() => handleSelectPerfMode(opt.mode)}
                          style={{
                            padding: "4px 9px",
                            borderRadius: 8,
                            border: active
                              ? "1px solid var(--accent-border)"
                              : "1px solid rgba(255,255,255,0.16)",
                            background: active
                              ? "var(--accent-soft)"
                              : "rgba(255,255,255,0.06)",
                            color: active ? "#fff" : "rgba(255,255,255,0.84)",
                            fontSize: 10.5,
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          {t(opt.label)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )}

          {step === 3 && (
            <>
              <div>
                <h1 className="onboarding-title">{t("step4.title")}</h1>
                <p className="onboarding-desc" style={{ marginTop: 6 }}>
                  {t("step4.desc")}
                </p>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 9 }}>
                <div className="onboarding-shortcut-card">
                  <div className="onboarding-shortcut-icon">
                    <Search size={16} />
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span className="onboarding-choice-title">{t("step4.shortcut1Title")}</span>
                      <span className="onboarding-kbd">{t("step4.shortcut1Keys")}</span>
                    </div>
                    <div className="onboarding-choice-desc" style={{ marginTop: 2 }}>
                      {t("step4.shortcut1Desc")}
                    </div>
                  </div>
                </div>

                <div className="onboarding-shortcut-card">
                  <div className="onboarding-shortcut-icon">
                    <PanelRight size={16} />
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span className="onboarding-choice-title">{t("step4.shortcut2Title")}</span>
                      <span className="onboarding-kbd">{t("step4.shortcut2Keys")}</span>
                    </div>
                    <div className="onboarding-choice-desc" style={{ marginTop: 2 }}>
                      {t("step4.shortcut2Desc")}
                    </div>
                  </div>
                </div>

                <div className="onboarding-shortcut-card">
                  <div className="onboarding-shortcut-icon">
                    <MonitorUp size={16} />
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span className="onboarding-choice-title">{t("step4.shortcut3Title")}</span>
                      <span className="onboarding-kbd">{t("step4.shortcut3Keys")}</span>
                    </div>
                    <div className="onboarding-choice-desc" style={{ marginTop: 2 }}>
                      {t("step4.shortcut3Desc")}
                    </div>
                  </div>
                </div>
              </div>

              <div style={{ fontSize: 11.2, color: "rgba(255,255,255,0.58)" }}>
                {t("step4.footerHint")}
              </div>
            </>
          )}
        </main>

        <footer className="onboarding-footer">
          <div className="onboarding-dots">
            {Array.from({ length: TOTAL_STEPS }).map((_, idx) => (
              <button
                key={idx}
                type="button"
                aria-label={t("common.stepOf", { current: idx + 1, total: TOTAL_STEPS })}
                className={`onboarding-dot ${step === idx ? "active" : ""}`}
                onClick={() => goToStep(idx)}
              />
            ))}
          </div>

          <div className="onboarding-nav-btns">
            {step > 0 && (
              <button
                type="button"
                className="onboarding-btn secondary"
                onClick={() => goToStep(step - 1)}
              >
                <ChevronLeft size={14} /> {t("common.back")}
              </button>
            )}
            {step < TOTAL_STEPS - 1 ? (
              <button
                type="button"
                className="onboarding-btn primary"
                onClick={() => goToStep(step + 1)}
              >
                {t("common.next")} <ChevronRight size={14} />
              </button>
            ) : (
              <button
                type="button"
                className="onboarding-btn primary"
                onClick={handleComplete}
                disabled={finishing}
              >
                <Sparkles size={14} /> {t("common.getStarted")}
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
