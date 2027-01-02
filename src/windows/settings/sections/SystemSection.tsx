import { invoke } from "@tauri-apps/api/core";
import {
  CheckCircle2,
  Download,
  ExternalLink,
  FileText,
  Folder,
  Globe,
  Power,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Upload,
} from "lucide-react";
import { useEffect, useMemo, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { DEFAULT_OPTICS, type GlassOptics } from "../../../engine/LiquidGlassCanvas";
import { createTranslator, type AppLanguage, type ResolvedLanguage } from "../../../shared/i18n";
import { SETTINGS_I18N } from "../../../shared/i18n/settings";
import {
  DEFAULT_APP_SETTINGS,
  resolvePerformanceMode,
  type AppSettings,
  type PerformanceMode,
} from "../../../shared/settings";
import type { AudioStateDto } from "../../dock/DockApp";
import {
  DiagItem,
  SectionHeader,
  SettingRow,
  SettingSegmented,
  SettingToggle,
  SettingsGroup,
} from "../components";
import type {
  AppMemoryStats,
  BrightnessProbe,
  Diagnostics,
  MonitorInfoDto,
  UpdateCheckResultDto,
  UpdateProgressDto,
} from "../types";

export interface SystemSectionProps {
  lang: ResolvedLanguage;
  settings: AppSettings;
  settingsRef: MutableRefObject<AppSettings>;
  lastCommittedRef: MutableRefObject<AppSettings>;
  diagRefreshTimerRef: MutableRefObject<number | null>;
  importFileRef: MutableRefObject<HTMLInputElement | null>;
  diag: Diagnostics | null;
  memStats: AppMemoryStats | null;
  setMemStats: Dispatch<SetStateAction<AppMemoryStats | null>>;
  trimming: boolean;
  setTrimming: Dispatch<SetStateAction<boolean>>;
  brightness: BrightnessProbe | null;
  audio: AudioStateDto | null;
  appVersion: string;
  updateInfo: UpdateCheckResultDto | null;
  setUpdateInfo: Dispatch<SetStateAction<UpdateCheckResultDto | null>>;
  updateProgress: UpdateProgressDto | null;
  setUpdateProgress: Dispatch<SetStateAction<UpdateProgressDto | null>>;
  checkingUpdates: boolean;
  setCheckingUpdates: Dispatch<SetStateAction<boolean>>;
  installingUpdate: boolean;
  setInstallingUpdate: Dispatch<SetStateAction<boolean>>;
  updateError: string | null;
  setUpdateError: Dispatch<SetStateAction<string | null>>;
  profileBusy: boolean;
  exportingDiag: boolean;
  setExportingDiag: Dispatch<SetStateAction<boolean>>;
  confirmResetAll: boolean;
  setConfirmResetAll: Dispatch<SetStateAction<boolean>>;
  confirmQuitApp: boolean;
  setConfirmQuitApp: Dispatch<SetStateAction<boolean>>;
  highlightedGroupId?: string | null;
  setSettings: Dispatch<SetStateAction<AppSettings>>;
  setMonitors: Dispatch<SetStateAction<MonitorInfoDto[]>>;
  refreshSystemProbe: () => void;
  handleExportProfile: () => Promise<void>;
  handleImportProfileFile: (file: File | null) => Promise<void>;
  applyOptics: (next: GlassOptics, persist?: boolean) => void;
  commitSettings: (next: AppSettings, immediate?: boolean) => void;
  setField: <K extends keyof AppSettings>(key: K, val: AppSettings[K]) => void;
  flashStatus: (msg: string) => void;
}

export function SystemSection({
  lang,
  settings,
  settingsRef,
  lastCommittedRef,
  diagRefreshTimerRef,
  importFileRef,
  diag,
  memStats,
  setMemStats,
  trimming,
  setTrimming,
  brightness,
  audio,
  appVersion,
  updateInfo,
  setUpdateInfo,
  updateProgress,
  setUpdateProgress,
  checkingUpdates,
  setCheckingUpdates,
  installingUpdate,
  setInstallingUpdate,
  updateError,
  setUpdateError,
  profileBusy,
  exportingDiag,
  setExportingDiag,
  confirmResetAll,
  setConfirmResetAll,
  confirmQuitApp,
  setConfirmQuitApp,
  highlightedGroupId,
  setSettings,
  setMonitors,
  refreshSystemProbe,
  handleExportProfile,
  handleImportProfileFile,
  applyOptics,
  commitSettings,
  setField,
  flashStatus,
}: SystemSectionProps) {
  const t = useMemo(() => createTranslator(SETTINGS_I18N, lang), [lang]);
  const [systemRamGb, setSystemRamGb] = useState<number>(0);

  useEffect(() => {
    let active = true;
    void invoke<number>("get_system_ram_gb")
      .then((gb) => {
        if (active && Number.isFinite(gb) && gb > 0) setSystemRamGb(gb);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const currentPerfMode = resolvePerformanceMode(settings);
  const perfOptions: Array<{
    value: PerformanceMode;
    title: string;
    desc: string;
  }> = [
    {
      value: "full",
      title: t("system.perfFullTitle"),
      desc: t("system.perfFullDesc"),
    },
    {
      value: "eco",
      title: t("system.perfEcoTitle"),
      desc: t("system.perfEcoDesc"),
    },
    {
      value: "solid",
      title: t("system.perfSolidTitle"),
      desc: t("system.perfSolidDesc"),
    },
  ];

  const handleSelectPerfMode = (mode: PerformanceMode) => {
    const next: AppSettings = {
      ...settingsRef.current,
      performanceMode: mode,
      powerSaverMode: mode !== "full",
    };
    commitSettings(next, true);
    if (diagRefreshTimerRef.current !== null) {
      window.clearTimeout(diagRefreshTimerRef.current);
    }
    diagRefreshTimerRef.current = window.setTimeout(() => {
      diagRefreshTimerRef.current = null;
      refreshSystemProbe();
    }, 250);
  };

  return (
    <div className="settings-stack">
      <SectionHeader title={t("system.title")} subtitle={t("system.subtitle")} />

      {/* Performance Profile & Language */}
      <SettingsGroup
        id="system-performance"
        title={t("system.performanceCard")}
        index={0}
        highlighted={highlightedGroupId === "system-performance"}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div>
            <div style={{ fontSize: 12.4, fontWeight: 600, color: "rgba(255,255,255,0.92)" }}>
              {t("system.perfModeLabel")}
            </div>
            <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.52)", marginTop: 1, marginBottom: 10 }}>
              {t("system.perfModeDesc")}
            </div>
            <div
              role="radiogroup"
              aria-label={t("system.perfModeLabel")}
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
                gap: 8,
              }}
            >
              {perfOptions.map((opt) => {
                const active = currentPerfMode === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`settings-preset-card${active ? " active" : ""}`}
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "flex-start",
                      textAlign: "left",
                      padding: "10px 11px",
                      gap: 3,
                    }}
                    onClick={() => handleSelectPerfMode(opt.value)}
                  >
                    <span
                      style={{
                        fontSize: 12.2,
                        fontWeight: 670,
                        color: active ? "#fff" : "rgba(255,255,255,0.9)",
                      }}
                    >
                      {opt.title}
                    </span>
                    <span
                      style={{
                        fontSize: 10.2,
                        lineHeight: 1.32,
                        color: active ? "rgba(255,255,255,0.78)" : "rgba(255,255,255,0.52)",
                      }}
                    >
                      {opt.desc}
                    </span>
                  </button>
                );
              })}
            </div>
            {systemRamGb > 0 && systemRamGb <= 8.5 && currentPerfMode === "full" && (
              <div
                style={{
                  marginTop: 8,
                  fontSize: 10.5,
                  color: "#fde68a",
                  background: "rgba(250, 204, 21, 0.08)",
                  border: "1px solid rgba(250, 204, 21, 0.25)",
                  borderRadius: 9,
                  padding: "6px 10px",
                }}
              >
                {t("system.perfLowRamHint", { ram: Math.round(systemRamGb) })}
              </div>
            )}
          </div>

          <SettingRow
            icon={<Globe size={14} color="var(--accent)" />}
            label={t("system.languageLabel")}
            desc={t("system.languageDesc")}
          >
            <SettingSegmented<AppLanguage>
              ariaLabel={t("system.languageLabel")}
              value={(settings.language ?? "auto") as AppLanguage}
              onChange={(val) => setField("language", val)}
              options={[
                { value: "auto", label: t("system.langAuto") },
                { value: "es", label: t("system.langEs") },
                { value: "en", label: t("system.langEn") },
              ]}
            />
          </SettingRow>
        </div>
      </SettingsGroup>

      {/* Windows Integration & Spotlight */}
      <SettingsGroup
        id="system-windows"
        title={t("system.windowsCard")}
        index={1}
        highlighted={highlightedGroupId === "system-windows"}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div className="settings-toggle-grid-2">
            <SettingToggle
              compact
              label={t("system.hideFullscreenLabel")}
              desc={t("system.hideFullscreenDesc")}
              checked={settings.hideInFullscreen}
              onChange={(v) => setField("hideInFullscreen", v)}
            />
            <SettingToggle
              compact
              label={t("system.startupLabel")}
              desc={t("system.startupDesc")}
              checked={settings.launchAtStartup}
              onChange={(v) => setField("launchAtStartup", v)}
            />
            <SettingToggle
              compact
              label={t("system.spotlightLabel")}
              desc={t("system.spotlightDesc")}
              checked={Boolean(settings.spotlightEnabled)}
              onChange={(v) => setField("spotlightEnabled", v)}
            />
          </div>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", paddingLeft: 4 }}>
            <button
              type="button"
              className="shelf-seg-btn active glass-press"
              onClick={() => void invoke("toggle_spotlight").catch(() => {})}
            >
              <Search size={12} /> {t("system.spotlightOpenBtn")}
            </button>
            <button
              type="button"
              className="shelf-seg-btn glass-press"
              onClick={() => void invoke("open_onboarding_window").catch(() => {})}
            >
              <Sparkles size={12} /> {t("system.openOnboardingBtn")}
            </button>
          </div>
        </div>
      </SettingsGroup>

      {/* Updates */}
      <SettingsGroup
        id="system-updates"
        title={t("system.updatesCard")}
        index={2}
        highlighted={highlightedGroupId === "system-updates"}
        action={
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span className="settings-version-pill tabular-nums">v{appVersion}</span>
            {updateInfo && (
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 650,
                  padding: "2px 8px",
                  borderRadius: 999,
                  background: updateInfo.updateAvailable
                    ? "var(--accent-soft)"
                    : "rgba(74, 222, 128, 0.14)",
                  border: updateInfo.updateAvailable
                    ? "1px solid var(--accent-border)"
                    : "1px solid rgba(74, 222, 128, 0.35)",
                  color: updateInfo.updateAvailable ? "#e0f2fe" : "#bbf7d0",
                }}
              >
                {updateInfo.updateAvailable
                  ? t("system.updateBadgeAvailable", { version: updateInfo.latestVersion })
                  : t("system.updateBadgeLatest")}
              </span>
            )}
          </div>
        }
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <SettingToggle
            compact
            label={t("system.autoCheckLabel")}
            desc={t("system.autoCheckDesc")}
            checked={settings.autoCheckUpdates}
            onChange={(v) => setField("autoCheckUpdates", v)}
          />

          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", paddingLeft: 4 }}>
            <button
              type="button"
              className="shelf-seg-btn glass-press"
              disabled={checkingUpdates || installingUpdate}
              onClick={() => {
                setCheckingUpdates(true);
                setUpdateError(null);
                void invoke<UpdateCheckResultDto>("check_for_updates")
                  .then((res) => {
                    setUpdateInfo(res);
                    flashStatus(
                      res.updateAvailable
                        ? t("toast.updateAvailable", { version: res.latestVersion })
                        : t("toast.upToDate", { version: res.currentVersion })
                    );
                  })
                  .catch((err) => {
                    setUpdateError(String(err));
                  })
                  .finally(() => setCheckingUpdates(false));
              }}
            >
              <RefreshCw
                size={12}
                className={checkingUpdates ? "spin-anim" : undefined}
              />
              {checkingUpdates ? t("system.checkingBtn") : t("system.checkBtn")}
            </button>

            {updateInfo && !updateInfo.updateAvailable && !updateError && (
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  fontSize: 11.5,
                  color: "#86efac",
                }}
              >
                <CheckCircle2 size={13} />{" "}
                {t("system.upToDateLabel", { version: updateInfo.currentVersion })}
              </span>
            )}
          </div>

          {updateInfo?.updateAvailable && (
            <div
              style={{
                padding: 12,
                borderRadius: 12,
                background: "rgba(255,255,255,0.055)",
                border: "1px solid var(--accent-border)",
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  flexWrap: "wrap",
                }}
              >
                <div style={{ fontSize: 12.5, fontWeight: 700, color: "#fff" }}>
                  {t("system.newVersionTitle", { version: updateInfo.latestVersion })}
                </div>
                {updateInfo.sizeBytes > 0 && (
                  <span style={{ fontSize: 11, color: "rgba(255,255,255,0.62)" }}>
                    {t("system.sizeVerified", {
                      mb: (updateInfo.sizeBytes / (1024 * 1024)).toFixed(2),
                    })}
                  </span>
                )}
              </div>
              {updateInfo.notes && (
                <div
                  style={{
                    fontSize: 11,
                    lineHeight: 1.45,
                    color: "rgba(255,255,255,0.7)",
                    maxHeight: 68,
                    overflow: "hidden",
                    whiteSpace: "pre-line",
                  }}
                >
                  {updateInfo.notes.slice(0, 260)}
                  {updateInfo.notes.length > 260 ? "…" : ""}
                </div>
              )}
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="shelf-seg-btn active"
                  disabled={installingUpdate}
                  onClick={() => {
                    setInstallingUpdate(true);
                    setUpdateError(null);
                    setUpdateProgress({
                      stage: "downloading",
                      downloadedBytes: 0,
                      totalBytes: updateInfo.sizeBytes,
                      percent: 0,
                      message: t("system.startingDownload"),
                    });
                    void invoke("download_and_install_update").catch((err) => {
                      setInstallingUpdate(false);
                      setUpdateProgress(null);
                      setUpdateError(String(err));
                    });
                  }}
                >
                  <Download size={12} />
                  {installingUpdate ? t("system.installingBtn") : t("system.installBtn")}
                </button>
                <button
                  type="button"
                  className="shelf-seg-btn"
                  onClick={() => {
                    void invoke("open_release_page", {
                      url: updateInfo.releaseUrl,
                    }).catch(() => {});
                  }}
                >
                  <ExternalLink size={12} /> {t("system.viewGitHub")}
                </button>
              </div>
            </div>
          )}

          {updateProgress && (installingUpdate || updateProgress.stage !== "ready") && (
            <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  fontSize: 11,
                  color: "rgba(255,255,255,0.75)",
                }}
              >
                <span>{updateProgress.message}</span>
                <span>
                  {updateProgress.totalBytes > 0
                    ? `${(updateProgress.downloadedBytes / (1024 * 1024)).toFixed(2)} / ${(updateProgress.totalBytes / (1024 * 1024)).toFixed(2)} MB`
                    : `${Math.round(updateProgress.percent)}%`}
                </span>
              </div>
              <div
                style={{
                  height: 6,
                  borderRadius: 999,
                  background: "rgba(255,255,255,0.12)",
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    height: "100%",
                    width: `${Math.max(2, Math.min(100, updateProgress.percent))}%`,
                    borderRadius: 999,
                    background: "var(--accent)",
                    transition: "width 140ms ease",
                  }}
                />
              </div>
            </div>
          )}

          {updateError && (
            <div style={{ fontSize: 11, color: "#fca5a5" }}>{updateError}</div>
          )}
        </div>
      </SettingsGroup>

      {/* Profile Backup */}
      <SettingsGroup
        id="system-backup"
        title={t("system.backupCard")}
        description={t("system.backupDesc")}
        index={3}
        highlighted={highlightedGroupId === "system-backup"}
      >
        <input
          ref={importFileRef}
          type="file"
          accept=".json,application/json"
          style={{ display: "none" }}
          onChange={(e) => {
            const file = e.target.files?.[0] ?? null;
            void handleImportProfileFile(file);
          }}
        />
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            className="shelf-seg-btn active glass-press"
            disabled={profileBusy}
            onClick={() => void handleExportProfile()}
          >
            <Download size={12} /> {t("system.exportProfileBtn")}
          </button>
          <button
            type="button"
            className="shelf-seg-btn glass-press"
            disabled={profileBusy}
            onClick={() => importFileRef.current?.click()}
          >
            <Upload size={12} /> {t("system.importProfileBtn")}
          </button>
        </div>
      </SettingsGroup>

      {/* Diagnostics */}
      <SettingsGroup
        id="system-diagnostics"
        title={t("system.diagCard")}
        index={4}
        highlighted={highlightedGroupId === "system-diagnostics"}
        action={
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <button
              type="button"
              className="shelf-seg-btn"
              disabled={trimming}
              onClick={() => {
                setTrimming(true);
                void invoke<AppMemoryStats>("trim_app_memory")
                  .then((stats) => {
                    setMemStats(stats);
                    flashStatus(t("toast.memOptimized", { mb: stats.totalRamMb.toFixed(1) }));
                  })
                  .catch(() => {})
                  .finally(() => setTrimming(false));
              }}
            >
              <Sparkles size={11.5} /> {trimming ? t("system.trimmingBtn") : t("system.trimBtn")}
            </button>
            <button
              type="button"
              className="shelf-seg-btn"
              onClick={() => {
                void invoke("reload_dxgi_and_displays")
                  .then(() => {
                    if (diagRefreshTimerRef.current !== null) {
                      window.clearTimeout(diagRefreshTimerRef.current);
                    }
                    diagRefreshTimerRef.current = window.setTimeout(() => {
                      diagRefreshTimerRef.current = null;
                      refreshSystemProbe();
                      invoke<MonitorInfoDto[]>("list_monitors").then(setMonitors).catch(() => {});
                    }, 300);
                    flashStatus(t("toast.dxgiReloaded"));
                  })
                  .catch(() => {});
              }}
            >
              <RefreshCw size={11.5} /> {t("system.reloadDxgiBtn")}
            </button>
            <button
              type="button"
              className="shelf-seg-btn"
              disabled={exportingDiag}
              onClick={() => {
                setExportingDiag(true);
                void invoke<string>("export_diagnostic_report")
                  .then(() => {
                    flashStatus(t("toast.diagExported"));
                  })
                  .catch(() => {
                    flashStatus(t("toast.diagExportError"));
                  })
                  .finally(() => setExportingDiag(false));
              }}
            >
              <FileText size={11.5} />{" "}
              {exportingDiag ? t("system.exportingDiagBtn") : t("system.exportDiagBtn")}
            </button>
            <button
              type="button"
              className="shelf-seg-btn"
              onClick={() => void invoke("open_logs_folder").catch(() => {})}
            >
              <Folder size={11.5} /> {t("system.openLogsBtn")}
            </button>
          </div>
        }
      >
        <div className="settings-diag-grid">
          <DiagItem
            label={t("system.diagBackend")}
            value={
              currentPerfMode === "solid"
                ? t("system.diagSolidBackend")
                : (diag?.backend ?? t("system.diagLoading"))
            }
          />
          <DiagItem label={t("system.diagGpu")} value={diag?.adapterName ?? "—"} />
          <DiagItem
            label={t("system.diagRes")}
            value={diag ? `${diag.monitorWidth} × ${diag.monitorHeight}` : "—"}
          />
          <DiagItem
            label={t("system.diagBrightness")}
            value={
              brightness
                ? `${brightness.level}% (${brightness.source}${
                    brightness.wmiCount !== undefined || brightness.ddcCount !== undefined
                      ? ` · WMI:${brightness.wmiCount ?? 0} DDC:${brightness.ddcCount ?? 0}`
                      : ""
                  })`
                : "—"
            }
          />
          <DiagItem
            label={t("system.diagAudio")}
            value={
              audio
                ? `${Math.round(audio.volume * 100)}%${audio.muted ? t("system.diagMuted") : ""}`
                : "—"
            }
          />
          <DiagItem label={t("system.diagRegions")} value={diag ? `${diag.activeRegions}` : "—"} />
          <DiagItem
            label={t("system.diagRam")}
            value={memStats ? `${memStats.totalRamMb.toFixed(1)} MB` : "—"}
            sub={
              memStats
                ? t("system.diagRamSub", {
                    rust: memStats.rustRamMb.toFixed(1),
                    web: memStats.webviewRamMb.toFixed(1),
                    procs: memStats.processCount,
                  })
                : t("system.diagCalculating")
            }
          />
        </div>
      </SettingsGroup>

      {/* Maintenance & Recovery */}
      <SettingsGroup
        id="system-maintenance"
        title={t("system.maintenanceCard")}
        index={5}
        highlighted={highlightedGroupId === "system-maintenance"}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <button
            type="button"
            className="shelf-seg-btn"
            onClick={() => {
              void invoke<AppSettings>("restore_windows_taskbar")
                .then((saved) => {
                  lastCommittedRef.current = saved;
                  settingsRef.current = saved;
                  setSettings(saved);
                  flashStatus(t("toast.taskbarRestored"));
                })
                .catch(() => {});
            }}
          >
            <RotateCcw size={12} /> {t("system.restoreTaskbarBtn")}
          </button>

          {confirmQuitApp ? (
            <div
              className="settings-confirm-enter"
              style={{ display: "flex", alignItems: "center", gap: 6 }}
            >
              <span style={{ fontSize: 11.5, color: "#fca5a5" }}>
                {t("system.quitConfirmPrompt")}
              </span>
              <button
                type="button"
                className="shelf-seg-btn active"
                style={{
                  background: "rgba(239,68,68,0.3)",
                  borderColor: "rgba(248,113,113,0.6)",
                  color: "#fee2e2",
                }}
                onClick={() => void invoke("quit_app").catch(() => {})}
              >
                {t("shell.quitConfirmYes")}
              </button>
              <button
                type="button"
                className="shelf-seg-btn"
                onClick={() => setConfirmQuitApp(false)}
              >
                {t("shell.cancel")}
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="shelf-seg-btn"
              style={{
                color: "#fca5a5",
                background: "rgba(239,68,68,0.12)",
                borderColor: "rgba(248,113,113,0.32)",
              }}
              onClick={() => setConfirmQuitApp(true)}
            >
              <Power size={12} /> {t("system.quitBtn")}
            </button>
          )}

          {confirmResetAll ? (
            <div
              className="settings-confirm-enter"
              style={{ display: "flex", alignItems: "center", gap: 6 }}
            >
              <span style={{ fontSize: 11.5, color: "#fca5a5" }}>
                {t("system.resetAllPrompt")}
              </span>
              <button
                type="button"
                className="shelf-seg-btn active"
                style={{
                  background: "rgba(239,68,68,0.28)",
                  borderColor: "rgba(248,113,113,0.55)",
                }}
                onClick={() => {
                  setConfirmResetAll(false);
                  const resetOptics = { ...DEFAULT_OPTICS };
                  applyOptics(resetOptics, false);
                  commitSettings(
                    { ...DEFAULT_APP_SETTINGS, glassOptics: resetOptics },
                    true
                  );
                  flashStatus(t("toast.allReset"));
                }}
              >
                {t("system.resetAllYes")}
              </button>
              <button
                type="button"
                className="shelf-seg-btn"
                onClick={() => setConfirmResetAll(false)}
              >
                {t("shell.cancel")}
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="shelf-seg-btn"
              style={{ color: "#fca5a5" }}
              onClick={() => setConfirmResetAll(true)}
            >
              {t("system.resetAllBtn")}
            </button>
          )}
        </div>
      </SettingsGroup>
    </div>
  );
}
