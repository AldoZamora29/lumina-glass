import { afterEach, describe, expect, it } from "vitest";
import {
  applyAccentColor,
  DEFAULT_APP_SETTINGS,
  resolveLiquidUiIntensity,
  resolvePerformanceMode,
} from "./settings";

const originalDocument = globalThis.document;

afterEach(() => {
  if (originalDocument === undefined) {
    delete (globalThis as { document?: Document }).document;
  } else {
    globalThis.document = originalDocument;
  }
});

describe("AppSettings defaults & accent color", () => {
  it("exposes valid defaults without deprecated captureMode", () => {
    expect(DEFAULT_APP_SETTINGS.autoCheckUpdates).toBe(true);
    expect(DEFAULT_APP_SETTINGS.accentColor).toMatch(/^#[0-9a-fA-F]{6}$/);
    expect(DEFAULT_APP_SETTINGS.edgeBandTop).toBeLessThan(DEFAULT_APP_SETTINGS.edgeBandBottom);
    expect(["island", "notch"]).toContain(DEFAULT_APP_SETTINGS.notchVisualStyle);
    expect(["fixed", "smart"]).toContain(DEFAULT_APP_SETTINGS.notchDisplayMode);
    expect(DEFAULT_APP_SETTINGS.notchNotificationStyle).toBe("inline");
    expect(DEFAULT_APP_SETTINGS.notifSoundPreset).toBe("liquid-drop");
    expect(DEFAULT_APP_SETTINGS.notifSoundVolume).toBe(0.65);
    expect(DEFAULT_APP_SETTINGS.notifSoundLiveActivities).toBe(true);
    expect(DEFAULT_APP_SETTINGS.notifScreenEffect).toBe("edge-glow");
    expect(DEFAULT_APP_SETTINGS.notifScreenEffectIntensity).toBe("medium");
    expect(DEFAULT_APP_SETTINGS.notifScreenEffectColor).toBe("app");
    expect(DEFAULT_APP_SETTINGS.notifAnimationStyle).toBe("droplet");
    expect(DEFAULT_APP_SETTINGS.notchLiquidUiStyle).toBe("liquid");
    expect(["fixed", "smart"]).toContain(DEFAULT_APP_SETTINGS.dockDisplayMode);
    expect(["floating", "notch", "full-width"]).toContain(DEFAULT_APP_SETTINGS.dockVisualStyle);
    expect("captureMode" in DEFAULT_APP_SETTINGS).toBe(false);
  });

  it("applies valid hex accent colors and falls back on invalid values", () => {
    const props: Record<string, string> = {};
    globalThis.document = {
      documentElement: {
        style: {
          setProperty: (k: string, v: string) => {
            props[k] = v;
          },
        },
      },
    } as unknown as Document;

    applyAccentColor("#ff6600");
    expect(props["--accent"]).toBe("#ff6600");
    expect(props["--accent-soft"]).toBe("rgba(255, 102, 0, 0.18)");
    expect(props["--accent-border"]).toBe("rgba(255, 102, 0, 0.45)");
    expect(props["--accent-glow"]).toBe("rgba(255, 102, 0, 0.36)");

    applyAccentColor("invalid-color");
    expect(props["--accent"]).toBe(DEFAULT_APP_SETTINGS.accentColor);
  });

  it("resolves performanceMode with backward compatibility for powerSaverMode", () => {
    expect(resolvePerformanceMode({ performanceMode: "solid", powerSaverMode: true })).toBe("solid");
    expect(resolvePerformanceMode({ performanceMode: "eco", powerSaverMode: true })).toBe("eco");
    expect(resolvePerformanceMode({ performanceMode: "full", powerSaverMode: false })).toBe("full");
    expect(
      resolvePerformanceMode({
        performanceMode: undefined as unknown as "full",
        powerSaverMode: true,
      })
    ).toBe("eco");
    expect(
      resolvePerformanceMode({
        performanceMode: "unknown" as "full",
        powerSaverMode: false,
      })
    ).toBe("full");
  });

  it("resolves notchLiquidUiStyle intensity and respects reduced motion", () => {
    expect(resolveLiquidUiIntensity("liquid", false)).toEqual({
      style: "liquid",
      intensity: 1,
    });
    expect(resolveLiquidUiIntensity("subtle", false)).toEqual({
      style: "subtle",
      intensity: 0.45,
    });
    expect(resolveLiquidUiIntensity("off", false)).toEqual({
      style: "off",
      intensity: 0,
    });
    expect(resolveLiquidUiIntensity("liquid", true)).toEqual({
      style: "off",
      intensity: 0,
    });
    expect(resolveLiquidUiIntensity("subtle", true)).toEqual({
      style: "off",
      intensity: 0,
    });
    expect(resolveLiquidUiIntensity("invalid", false)).toEqual({
      style: "liquid",
      intensity: 1,
    });
  });
});
