import { describe, expect, it } from "vitest";
import {
  INLINE_DROPLET_EXPAND_DELAY_MS,
  INLINE_DROPLET_MERGE_MS,
  NOTIF_PULSE_DURATION_MS,
  TEST_NOTIF_SAMPLE_ICON_DATA_URL,
  computeInlineDropletMergeFrame,
  computeNotifPulseFrame,
  computeToastDropletFrame,
  parseHexColorToRgb01,
  resolveNotificationColorRgb01,
  rgb01ToVibrantHex,
} from "./notifDroplet";

const SAMPLE_NOTCH = { x: 146, y: 8, w: 228, h: 38, r: 19 };

describe("notifDroplet", () => {
  it("resolves vibrant app color or falls back cleanly to accent color", () => {
    expect(parseHexColorToRgb01("#ff0000")[0]).toBeCloseTo(1);
    expect(parseHexColorToRgb01("invalid", "#10b981")).toEqual(
      parseHexColorToRgb01("#10b981")
    );

    // Very dark neutral lifts to visible luminous cyan-blue
    expect(rgb01ToVibrantHex([0.02, 0.02, 0.02])).toBe("#67b7f7");

    // Accent mode ignores extracted icon color
    const accentRes = resolveNotificationColorRgb01({
      mode: "accent",
      accentHex: "#a855f7",
      extractedRgb: [1, 0, 0],
    });
    expect(accentRes.hex).toBe("#a855f7");

    // App mode uses extracted color when present, else falls back to accent
    const fallbackRes = resolveNotificationColorRgb01({
      mode: "app",
      accentHex: "#38bdf8",
      extractedRgb: null,
    });
    expect(fallbackRes.hex).toBe("#38bdf8");

    const appRes = resolveNotificationColorRgb01({
      mode: "app",
      accentHex: "#38bdf8",
      extractedRgb: [0.1, 0.65, 0.3],
    });
    expect(appRes.hex).toMatch(/^#[0-9a-f]{6}$/);
    expect(appRes.rgb01[1]).toBeGreaterThan(appRes.rgb01[0]);
  });

  it("computes droplet detach/reabsorb with metaball smoothK boost and exact rest pose", () => {
    const hidden = computeToastDropletFrame({
      p: 0,
      velocity: 0,
      style: "droplet",
      notchRect: SAMPLE_NOTCH,
      toastW: 336,
      toastH: 58,
      winW: 520,
      baseSmoothK: 12,
    });
    expect(hidden.visible).toBe(false);
    expect(hidden.smoothK).toBe(12);

    // Early detach emerges merged inside the Notch bottom edge with elevated smoothK
    const emerging = computeToastDropletFrame({
      p: 0.25,
      velocity: 3.2,
      style: "droplet",
      notchRect: SAMPLE_NOTCH,
      toastW: 336,
      toastH: 58,
      winW: 520,
      baseSmoothK: 12,
    });
    expect(emerging.visible).toBe(true);
    expect(emerging.y).toBeLessThan(SAMPLE_NOTCH.y + SAMPLE_NOTCH.h);
    expect(emerging.smoothK).toBeGreaterThan(24);
    expect(emerging.radius).toBeGreaterThan(16);

    // Fully settled toast matches standard position & baseSmoothK
    const settled = computeToastDropletFrame({
      p: 1,
      velocity: 0,
      style: "droplet",
      notchRect: SAMPLE_NOTCH,
      toastW: 336,
      toastH: 58,
      winW: 520,
      baseSmoothK: 12,
    });
    expect(settled.y).toBeCloseTo(SAMPLE_NOTCH.y + SAMPLE_NOTCH.h + 8);
    expect(settled.w).toBeCloseTo(336);
    expect(settled.h).toBeCloseTo(58);
    expect(settled.radius).toBe(16);
    expect(settled.opacity).toBe(1);
    expect(settled.smoothK).toBeCloseTo(12);

    // Classic mode never boosts smoothK and uses clean uniform scale
    const classicMid = computeToastDropletFrame({
      p: 0.4,
      velocity: 2,
      style: "classic",
      notchRect: SAMPLE_NOTCH,
      toastW: 336,
      toastH: 58,
      winW: 520,
      baseSmoothK: 12,
    });
    expect(classicMid.smoothK).toBe(12);
    expect(classicMid.radius).toBe(16);
    expect(classicMid.scaleX).toBeCloseTo(classicMid.scaleY);

    // Droplet mode emerges deeper and more stretched than classic at the same progress
    const dropletMid = computeToastDropletFrame({
      p: 0.4,
      velocity: 2,
      style: "droplet",
      notchRect: SAMPLE_NOTCH,
      toastW: 336,
      toastH: 58,
      winW: 520,
      baseSmoothK: 12,
    });
    expect(dropletMid.y).toBeLessThan(classicMid.y);
    expect(dropletMid.smoothK).toBeGreaterThan(classicMid.smoothK);
    expect(dropletMid.scaleX).not.toBeCloseTo(dropletMid.scaleY);
    expect(TEST_NOTIF_SAMPLE_ICON_DATA_URL.startsWith("data:image/svg+xml")).toBe(true);
    expect(INLINE_DROPLET_EXPAND_DELAY_MS).toBeGreaterThan(0);
  });

  it("computes inline satellite droplet merge trajectory", () => {
    const start = computeInlineDropletMergeFrame({
      progress: -0.1,
      notchRect: SAMPLE_NOTCH,
      baseSmoothK: 12,
    });
    expect(start.visible).toBe(false);

    const peak = computeInlineDropletMergeFrame({
      progress: 0.42,
      notchRect: SAMPLE_NOTCH,
      baseSmoothK: 12,
    });
    expect(peak.visible).toBe(true);
    expect(peak.x).toBeGreaterThan(SAMPLE_NOTCH.x + SAMPLE_NOTCH.w - 40);
    expect(peak.smoothK).toBeGreaterThan(28);
    expect(peak.opacity).toBeGreaterThan(0.9);

    const end = computeInlineDropletMergeFrame({
      progress: 1.0,
      notchRect: SAMPLE_NOTCH,
      baseSmoothK: 12,
    });
    expect(end.visible).toBe(false);
    expect(end.smoothK).toBe(12);
    expect(INLINE_DROPLET_MERGE_MS).toBeGreaterThan(300);
  });

  it("computes chromatic glass pulse curve and settles to inactive", () => {
    const start = computeNotifPulseFrame(0, NOTIF_PULSE_DURATION_MS);
    expect(start.active).toBe(true);
    expect(start.strength).toBe(0);

    const peak = computeNotifPulseFrame(85, NOTIF_PULSE_DURATION_MS);
    expect(peak.active).toBe(true);
    expect(peak.strength).toBeGreaterThan(0.95);

    const mid = computeNotifPulseFrame(300, NOTIF_PULSE_DURATION_MS);
    expect(mid.active).toBe(true);
    expect(mid.strength).toBeLessThan(peak.strength);
    expect(mid.strength).toBeGreaterThan(0.05);

    const done = computeNotifPulseFrame(NOTIF_PULSE_DURATION_MS, NOTIF_PULSE_DURATION_MS);
    expect(done.active).toBe(false);
    expect(done.strength).toBe(0);
  });
});
