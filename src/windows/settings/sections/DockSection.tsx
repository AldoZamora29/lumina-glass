import { invoke } from "@tauri-apps/api/core";
import {
  AppWindow,
  ArrowDown,
  ArrowUp,
  Folder,
  Plus,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { useMemo, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { createTranslator, type ResolvedLanguage } from "../../../shared/i18n";
import { SETTINGS_I18N } from "../../../shared/i18n/settings";
import type { AppSettings } from "../../../shared/settings";
import type { DockItemDto } from "../../dock/DockApp";
import {
  SectionHeader,
  SettingRow,
  SettingSegmented,
  SettingSlider,
  SettingToggle,
  SettingsGroup,
} from "../components";
import type { MonitorInfoDto } from "../types";

export interface DockSectionProps {
  lang: ResolvedLanguage;
  settings: AppSettings;
  settingsRef: MutableRefObject<AppSettings>;
  lastCommittedRef: MutableRefObject<AppSettings>;
  monitors: MonitorInfoDto[];
  pinnedDockApps: DockItemDto[];
  stackPathDraft: string;
  highlightedGroupId?: string | null;
  setStackPathDraft: Dispatch<SetStateAction<string>>;
  stackViewModeDraft: "grid" | "list";
  setStackViewModeDraft: Dispatch<SetStateAction<"grid" | "list">>;
  setDockItems: Dispatch<SetStateAction<DockItemDto[]>>;
  setSettings: Dispatch<SetStateAction<AppSettings>>;
  commitSettings: (next: AppSettings, immediate?: boolean) => void;
  setField: <K extends keyof AppSettings>(key: K, val: AppSettings[K]) => void;
  movePinnedApp: (idx: number, dir: -1 | 1) => void;
  addDockStack: () => void;
  toggleStackViewMode: (id: string) => void;
  removeDockStack: (id: string) => void;
  flashStatus: (msg: string) => void;
}

export function DockSection({
  lang,
  settings,
  settingsRef,
  lastCommittedRef,
  monitors,
  pinnedDockApps,
  stackPathDraft,
  highlightedGroupId,
  setStackPathDraft,
  stackViewModeDraft,
  setStackViewModeDraft,
  setDockItems,
  setSettings,
  commitSettings,
  setField,
  movePinnedApp,
  addDockStack,
  toggleStackViewMode,
  removeDockStack,
  flashStatus,
}: DockSectionProps) {
  const t = useMemo(() => createTranslator(SETTINGS_I18N, lang), [lang]);

  return (
    <div className="settings-stack">
      <SectionHeader
        title={t("dock.title")}
        subtitle={t("dock.subtitle")}
        action={
          <button
            type="button"
            className="shelf-seg-btn glass-press"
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
            <RotateCcw size={11.5} /> {t("dock.restoreTaskbar")}
          </button>
        }
      />

      {/* Visual Style & Display Mode */}
      <SettingsGroup
        id="dock-style"
        title={t("dock.quickLookCard")}
        index={0}
        highlighted={highlightedGroupId === "dock-style"}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="settings-toggle-grid-2">
            <SettingToggle
              compact
              label={t("dock.enabledLabel")}
              desc={t("dock.enabledDesc")}
              checked={settings.dockEnabled}
              onChange={(v) =>
                commitSettings({
                  ...settings,
                  dockEnabled: v,
                  dockHideTaskbar: v ? settings.dockHideTaskbar : false,
                })
              }
            />
            <SettingToggle
              compact
              label={t("dock.hideTaskbarLabel")}
              desc={t("dock.hideTaskbarDesc")}
              checked={settings.dockHideTaskbar}
              disabled={!settings.dockEnabled}
              onChange={(v) => setField("dockHideTaskbar", v)}
            />
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
              gap: 8,
              opacity: settings.dockEnabled ? 1 : 0.45,
            }}
          >
            {(
              [
                {
                  id: "floating",
                  title: t("dock.styleFloatingTitle"),
                  desc: t("dock.styleFloatingDesc"),
                },
                {
                  id: "notch",
                  title: t("dock.styleNotchTitle"),
                  desc: t("dock.styleNotchDesc"),
                },
                {
                  id: "full-width",
                  title: t("dock.styleFullTitle"),
                  desc: t("dock.styleFullDesc"),
                },
              ] as const
            ).map((styleOpt) => (
              <button
                key={styleOpt.id}
                type="button"
                disabled={!settings.dockEnabled}
                className={`settings-preset-card ${
                  settings.dockVisualStyle === styleOpt.id ? "active" : ""
                }`}
                onClick={() => setField("dockVisualStyle", styleOpt.id)}
              >
                <div style={{ fontSize: 12.2, fontWeight: 650, marginBottom: 2 }}>
                  {styleOpt.title}
                </div>
                <div style={{ fontSize: 10.2, color: "rgba(255,255,255,0.58)", lineHeight: 1.32 }}>
                  {styleOpt.desc}
                </div>
              </button>
            ))}
          </div>

          <div style={{ opacity: settings.dockEnabled ? 1 : 0.45 }}>
            <div style={{ fontSize: 11, fontWeight: 650, color: "rgba(255,255,255,0.68)", marginBottom: 6 }}>
              {t("dock.displayModeCard")}
            </div>
            <SettingSegmented<"fixed" | "smart">
              fullWidth
              ariaLabel={t("dock.displayModeCard")}
              disabled={!settings.dockEnabled}
              value={settings.dockDisplayMode === "smart" ? "smart" : "fixed"}
              onChange={(mode) =>
                commitSettings({
                  ...settingsRef.current,
                  dockDisplayMode: mode,
                  dockAutoHide: mode === "smart",
                })
              }
              options={[
                { value: "fixed", label: t("dock.modeFixedTitle") },
                { value: "smart", label: t("dock.modeSmartTitle") },
              ]}
            />
            {settings.dockDisplayMode === "smart" && (
              <div className="settings-confirm-enter" style={{ marginTop: 10 }}>
                <SettingSlider
                  label={t("dock.smartDelayLabel")}
                  hint={t("dock.smartDelayHint")}
                  value={settings.dockSmartHideDelayMs}
                  min={300}
                  max={15000}
                  step={100}
                  digits={0}
                  suffix=" ms"
                  disabled={!settings.dockEnabled}
                  onChange={(v) => setField("dockSmartHideDelayMs", Math.round(v))}
                />
              </div>
            )}
          </div>
        </div>
      </SettingsGroup>

      {/* Interaction & Tray */}
      <SettingsGroup
        id="dock-behavior"
        title={t("dock.interactionCard")}
        index={1}
        highlighted={highlightedGroupId === "dock-behavior"}
      >
        <div className="settings-toggle-grid-2">
          <SettingToggle
            compact
            label={t("dock.magLabel")}
            desc={t("dock.magDesc")}
            checked={settings.dockMagnification}
            disabled={!settings.dockEnabled}
            onChange={(v) => setField("dockMagnification", v)}
          />
          <SettingToggle
            compact
            label={t("dock.liquidDeformLabel")}
            desc={t("dock.liquidDeformDesc")}
            checked={settings.dockLiquidDeform}
            disabled={!settings.dockEnabled || !settings.dockMagnification}
            onChange={(v) => setField("dockLiquidDeform", v)}
          />
          <SettingToggle
            compact
            label={t("dock.winKeyLabel")}
            desc={t("dock.winKeyDesc")}
            checked={settings.dockInterceptWinKey}
            disabled={!settings.dockEnabled}
            onChange={(v) => setField("dockInterceptWinKey", v)}
          />
          <SettingToggle
            compact
            label={t("dock.trayLabel")}
            desc={t("dock.trayDesc")}
            checked={settings.dockShowStatusTray}
            disabled={!settings.dockEnabled}
            onChange={(v) => setField("dockShowStatusTray", v)}
          />
          <SettingToggle
            compact
            label={t("dock.clock24hLabel")}
            desc={t("dock.clock24hDesc")}
            checked={settings.dockClock24h}
            disabled={!settings.dockEnabled && !settings.notchEnabled}
            onChange={(v) => setField("dockClock24h", v)}
          />
          <SettingToggle
            compact
            label={t("dock.launchpadMetricsLabel")}
            desc={t("dock.launchpadMetricsDesc")}
            checked={settings.launchpadShowMetrics}
            disabled={!settings.dockEnabled}
            onChange={(v) => setField("launchpadShowMetrics", v)}
          />
        </div>
      </SettingsGroup>

      {/* Dimensions & Animation */}
      <SettingsGroup
        id="dock-dimensions"
        title={t("dock.dimensionsCard")}
        index={2}
        highlighted={highlightedGroupId === "dock-dimensions"}
      >
        <div className="settings-grid-2">
          <SettingSlider
            label={t("dock.iconSizeLabel")}
            value={settings.dockIconSize}
            min={36}
            max={64}
            step={2}
            digits={0}
            suffix=" px"
            disabled={!settings.dockEnabled}
            onChange={(v) => setField("dockIconSize", Math.round(v))}
          />
          <SettingSlider
            label={t("dock.magScaleLabel")}
            value={settings.dockMagnificationScale}
            min={1.05}
            max={1.8}
            step={0.05}
            suffix="x"
            disabled={!settings.dockEnabled || !settings.dockMagnification}
            onChange={(v) => setField("dockMagnificationScale", v)}
          />
          <SettingSlider
            label={t("dock.bottomMarginLabel")}
            value={settings.dockBottomMargin}
            min={0}
            max={32}
            step={1}
            digits={0}
            suffix=" px"
            disabled={!settings.dockEnabled || settings.dockVisualStyle !== "floating"}
            onChange={(v) => setField("dockBottomMargin", Math.round(v))}
          />
          <SettingSlider
            label={t("dock.launchpadColsLabel")}
            value={settings.launchpadColumns}
            min={6}
            max={11}
            step={1}
            digits={0}
            disabled={!settings.dockEnabled}
            onChange={(v) => setField("launchpadColumns", Math.round(v))}
          />
          <SettingSlider
            label={t("dock.animSpeedLabel")}
            hint={t("dock.animSpeedHint")}
            value={settings.animationSpeed}
            min={0.6}
            max={1.6}
            step={0.05}
            suffix="x"
            onChange={(v) => setField("animationSpeed", v)}
          />
        </div>
      </SettingsGroup>

      {/* Monitors */}
      <SettingsGroup
        id="dock-monitors"
        title={t("dock.monitorsCard")}
        index={3}
        highlighted={highlightedGroupId === "dock-monitors"}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <SettingRow
            label={t("dock.monitorLabel")}
            desc={t("dock.monitorDesc")}
            disabled={!settings.dockEnabled}
          >
            <select
              className="settings-select"
              disabled={!settings.dockEnabled}
              value={settings.dockMonitorIndex ?? -1}
              onChange={(e) => setField("dockMonitorIndex", Number(e.target.value))}
            >
              <option value={-1}>{t("dock.monitorPrimary")}</option>
              {monitors.map((m) => (
                <option key={`${m.index}-${m.deviceName}`} value={m.index}>
                  {m.label || t("dock.monitorFallback", { index: m.index + 1 })} ({m.w}×{m.h})
                </option>
              ))}
            </select>
          </SettingRow>
          <SettingToggle
            compact
            label={t("dock.duplicateSecondaryLabel")}
            desc={t("dock.duplicateSecondaryDesc")}
            checked={Boolean(settings.dockDuplicateSecondary)}
            disabled={!settings.dockEnabled}
            onChange={(v) => setField("dockDuplicateSecondary", v)}
          />
        </div>
      </SettingsGroup>

      {/* Pinned Dock Apps Manager */}
      <SettingsGroup
        id="dock-pins"
        title={t("dock.pinnedCard", { count: pinnedDockApps.length })}
        index={4}
        highlighted={highlightedGroupId === "dock-pins"}
      >
        {pinnedDockApps.length === 0 ? (
          <div style={{ fontSize: 12, color: "rgba(255,255,255,0.55)" }}>
            {t("dock.pinnedEmpty")}
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {pinnedDockApps.map((item, idx) => (
              <div
                key={item.id}
                className="settings-pin-row"
              >
                <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                  {item.iconDataUrl ? (
                    <img
                      src={item.iconDataUrl}
                      alt=""
                      style={{ width: 22, height: 22, objectFit: "contain", flexShrink: 0 }}
                    />
                  ) : (
                    <AppWindow size={18} color="rgba(255,255,255,0.75)" />
                  )}
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 12.5, fontWeight: 600 }}>{item.name}</div>
                    <div
                      style={{
                        fontSize: 10,
                        color: "rgba(255,255,255,0.48)",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        maxWidth: 420,
                      }}
                    >
                      {item.exePath}
                    </div>
                  </div>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                  <button
                    type="button"
                    className="shelf-icon-btn"
                    title={t("dock.moveUp")}
                    disabled={idx === 0}
                    onClick={() => movePinnedApp(idx, -1)}
                  >
                    <ArrowUp size={13} />
                  </button>
                  <button
                    type="button"
                    className="shelf-icon-btn"
                    title={t("dock.moveDown")}
                    disabled={idx === pinnedDockApps.length - 1}
                    onClick={() => movePinnedApp(idx, 1)}
                  >
                    <ArrowDown size={13} />
                  </button>
                  <button
                    type="button"
                    className="shelf-icon-btn"
                    title={t("dock.removeFromDock")}
                    style={{ color: "#f87171" }}
                    onClick={() => {
                      void invoke<DockItemDto[]>("dock_unpin_item", { id: item.id })
                        .then(setDockItems)
                        .catch(() => {});
                    }}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </SettingsGroup>

      {/* Dock Stacks Manager */}
      <SettingsGroup
        id="dock-stacks"
        title={t("dock.stacksCard", { count: (settings.dockStacks ?? []).length })}
        description={t("dock.stacksDesc")}
        index={5}
        highlighted={highlightedGroupId === "dock-stacks"}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            addDockStack();
          }}
          style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 10 }}
        >
          <input
            type="text"
            className="settings-input"
            value={stackPathDraft}
            placeholder={t("dock.stackPlaceholder")}
            onChange={(e) => setStackPathDraft(e.target.value)}
            style={{ flex: 1, minWidth: 220 }}
          />
          <SettingSegmented<"grid" | "list">
            ariaLabel={t("dock.toggleStackView")}
            value={stackViewModeDraft}
            onChange={setStackViewModeDraft}
            options={[
              { value: "grid", label: t("dock.viewGrid") },
              { value: "list", label: t("dock.viewList") },
            ]}
          />
          <button
            type="submit"
            className="shelf-seg-btn active"
            disabled={!stackPathDraft.trim()}
          >
            <Plus size={12} /> {t("dock.addBtn")}
          </button>
        </form>

        {(settings.dockStacks ?? []).length === 0 ? (
          <div style={{ fontSize: 11.5, color: "rgba(255,255,255,0.48)" }}>
            {t("dock.stacksEmpty")}
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {(settings.dockStacks ?? []).map((st) => (
              <div key={st.id} className="settings-pin-row">
                <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                  <Folder size={16} color="var(--accent)" style={{ flexShrink: 0 }} />
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 12.5, fontWeight: 600 }}>{st.name}</div>
                    <div
                      style={{
                        fontSize: 10,
                        color: "rgba(255,255,255,0.48)",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        maxWidth: 400,
                      }}
                      title={st.path}
                    >
                      {st.path}
                    </div>
                  </div>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                  <button
                    type="button"
                    className="shelf-seg-btn"
                    onClick={() => toggleStackViewMode(st.id)}
                    title={t("dock.toggleStackView")}
                  >
                    {st.viewMode === "list" ? t("dock.viewList") : t("dock.viewGrid")}
                  </button>
                  <button
                    type="button"
                    className="shelf-icon-btn"
                    title={t("dock.removeStack")}
                    style={{ color: "#f87171" }}
                    onClick={() => removeDockStack(st.id)}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </SettingsGroup>
    </div>
  );
}
