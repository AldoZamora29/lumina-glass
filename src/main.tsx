import { invoke } from "@tauri-apps/api/core";
import { Component, StrictMode, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { createTranslator, resolveLanguage } from "./shared/i18n";
import { APPS_I18N } from "./shared/i18n/apps";
import "./styles/global.css";
import "./components/slider-liquid.css";
import "./components/liquid-interactions.css";
import "./styles/micro-animations.css";
import { DesktopWidgetApp } from "./windows/desktop-widget/DesktopWidgetApp";
import { DockApp } from "./windows/dock/DockApp";
import { NotchApp } from "./windows/notch/NotchApp";
import { OnboardingApp } from "./windows/onboarding/OnboardingApp";
import { ScreenFxApp } from "./windows/screen-fx/ScreenFxApp";
import { SettingsApp } from "./windows/settings/SettingsApp";
import { parseInitialSourceCapsule } from "./windows/settings/types";
import { SideHudApp } from "./windows/side-hud/SideHudApp";
import { SpotlightApp } from "./windows/spotlight/SpotlightApp";

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, message: "" };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    const t = createTranslator(APPS_I18N, resolveLanguage("auto"));
    return { hasError: true, message: error?.message || t("error.fallbackMessage") };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[Lumina ErrorBoundary]", error, info);
    void invoke("log_frontend_error", {
      source: "ErrorBoundary",
      message: `${error?.message || "Unknown"} | ${info.componentStack?.slice(0, 300) ?? ""}`,
    }).catch(() => {});
  }

  render() {
    if (this.state.hasError) {
      const t = createTranslator(APPS_I18N, resolveLanguage("auto"));
      return (
        <div
          style={{
            width: "100vw",
            height: "100vh",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 12,
            padding: 20,
            background: "rgba(12, 15, 22, 0.94)",
            color: "rgba(255, 255, 255, 0.92)",
            fontFamily: "system-ui, -apple-system, sans-serif",
            textAlign: "center",
            boxSizing: "border-box",
          }}
        >
          <div style={{ fontSize: 15, fontWeight: 700 }}>{t("error.title")}</div>
          <div
            style={{
              fontSize: 12,
              color: "rgba(255, 255, 255, 0.65)",
              maxWidth: 320,
              wordBreak: "break-word",
            }}
          >
            {this.state.message}
          </div>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              marginTop: 4,
              padding: "7px 16px",
              borderRadius: 999,
              border: "1px solid rgba(255, 255, 255, 0.2)",
              background: "rgba(255, 255, 255, 0.14)",
              color: "#fff",
              fontSize: 12,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            {t("error.reload")}
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

const params = new URLSearchParams(window.location.search);
const windowType = params.get("window") ?? "notch";
const widgetId = params.get("id") ?? "widget-clock";
const widgetKind = params.get("kind") ?? "clock";
const settingsTab = params.get("tab");
const settingsOrigin = params.get("origin");
const settingsSourceCapsule = parseInitialSourceCapsule(params);
const isSecondary = params.get("secondary") === "1";
const rawMonitorIndex = Number(params.get("monitor") ?? "-1");
const monitorIndex = Number.isFinite(rawMonitorIndex) ? rawMonitorIndex : -1;

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      {windowType === "side-hud" ? (
        <SideHudApp />
      ) : windowType === "widget" ? (
        <DesktopWidgetApp widgetId={widgetId} kind={widgetKind} />
      ) : windowType === "dock" ? (
        <DockApp isSecondary={isSecondary} monitorIndex={monitorIndex} />
      ) : windowType === "spotlight" ? (
        <SpotlightApp />
      ) : windowType === "onboarding" ? (
        <OnboardingApp />
      ) : windowType === "screen-fx" ? (
        <ScreenFxApp />
      ) : windowType === "settings" ? (
        <SettingsApp
          initialTab={settingsTab}
          initialOrigin={settingsOrigin}
          initialSourceCapsule={settingsSourceCapsule}
        />
      ) : (
        <NotchApp />
      )}
    </ErrorBoundary>
  </StrictMode>
);
