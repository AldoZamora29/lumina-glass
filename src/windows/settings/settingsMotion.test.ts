import { describe, expect, it } from "vitest";
import { computeHandoffFadeAlpha, stepOutgoingMorphFade } from "./settingsMorphClient";
import {
  computeSettingsCloseFrame,
  computeSettingsMorphFrame,
  computeSettingsOpenFrame,
  createNavPillSpring,
  createSettingsDockMorphState,
  evalSettingsMorphProgress,
  stepNavPillSpring,
  stepSettingsDockMorph,
} from "./settingsMotion";
import { createSmoothScrollState, stepSmoothScroll } from "./smoothScroll";
import { parseInitialSourceCapsule } from "./types";

describe("Settings Studio motion & smooth scroll helpers", () => {
  it("initializes and elastically settles the vertical nav pill spring", () => {
    const spring = createNavPillSpring();
    const init = stepNavPillSpring(spring, 40, 36, 0.016, 1);
    expect(init.settled).toBe(true);
    expect(init.transform).toBe("translate3d(0, 40.00px, 0) scale(1, 1)");
    expect(init.height).toBe(36);

    const moving = stepNavPillSpring(spring, 180, 40, 0.016, 1);
    expect(moving.settled).toBe(false);
    expect(spring.y).toBeGreaterThan(40);
    expect(spring.y).toBeLessThan(180);
    expect(moving.transform).toContain("scale(");

    let last = moving;
    for (let i = 0; i < 120; i++) {
      last = stepNavPillSpring(spring, 180, 40, 0.016, 1);
      if (last.settled) break;
    }
    expect(last.settled).toBe(true);
    expect(last.transform).toBe("translate3d(0, 180.00px, 0) scale(1, 1)");
    expect(last.height).toBe(40);
  });

  it("computes uniform-scale open frames for notch, dock, and center origins", () => {
    const notchStart = computeSettingsOpenFrame("notch", 0, 940, 660, false);
    expect(notchStart.scale).toBeCloseTo(0.93, 4);
    expect(notchStart.translateY).toBeLessThan(0);
    expect(notchStart.opacity).toBe(0);

    const dockStart = computeSettingsOpenFrame("dock", 0, 940, 660, false);
    expect(dockStart.translateY).toBeGreaterThan(0);

    const centerEnd = computeSettingsOpenFrame("center", 1, 940, 660, false);
    expect(centerEnd.scale).toBeCloseTo(1, 4);
    expect(centerEnd.translateY).toBe(0);
    expect(centerEnd.opacity).toBe(1);
    expect(centerEnd.capsule).toEqual({ x: 0, y: 0, w: 940, h: 660, radius: 20 });

    const maximizedEnd = computeSettingsOpenFrame("center", 1, 1920, 1080, true);
    expect(maximizedEnd.capsule.radius).toBe(0);
  });

  it("computes retracting close frames cleanly", () => {
    const start = computeSettingsCloseFrame(0, 940, 660, false);
    expect(start.scale).toBe(1);
    expect(start.opacity).toBe(1);
    expect(start.capsule.radius).toBe(20);

    const end = computeSettingsCloseFrame(1, 940, 660, false);
    expect(end.scale).toBeCloseTo(0.955, 4);
    expect(end.translateY).toBeCloseTo(10, 4);
    expect(end.opacity).toBe(0);
    expect(end.capsule.radius).toBe(26);
  });

  it("interpolates smooth wheel scroll exponentially and clamps bounds", () => {
    const state = createSmoothScrollState();
    state.target = 300;
    const step1 = stepSmoothScroll(state, 500, 0.016, 1);
    expect(step1.settled).toBe(false);
    expect(step1.next).toBeGreaterThan(0);
    expect(step1.next).toBeLessThan(300);

    let last = step1;
    for (let i = 0; i < 80; i++) {
      last = stepSmoothScroll(state, 500, 0.016, 1);
      if (last.settled) break;
    }
    expect(last.settled).toBe(true);
    expect(last.next).toBe(300);

    state.target = 9999;
    const clamped = stepSmoothScroll(state, 500, 0.016, 1);
    expect(state.target).toBe(500);
    expect(clamped.next).toBeLessThanOrEqual(500);
  });

  it("matches Rust morph spring curve with exact endpoints and subtle overshoot", () => {
    expect(evalSettingsMorphProgress(0)).toBe(0);
    expect(evalSettingsMorphProgress(1)).toBe(1);
    const mid = evalSettingsMorphProgress(0.54);
    expect(mid).toBeGreaterThan(1);
    expect(mid).toBeLessThan(1.06);
  });

  it("morphs source capsule into full Settings window with matching clipPath and fillet release", () => {
    const source = { x: 46, y: 120, w: 484, h: 310, radius: 22, topFillet: 12 };
    const start = computeSettingsMorphFrame("notch", source, 0, 940, 660, false);
    expect(start.capsule).toMatchObject({
      x: 46,
      y: 120,
      w: 484,
      h: 310,
      radius: 22,
      topFillet: 12,
    });
    expect(start.opacity).toBe(0);
    expect(start.clipPath).toContain("inset(");

    const mid = computeSettingsMorphFrame("notch", source, 0.55, 940, 660, false);
    expect(mid.capsule.w).toBeGreaterThan(484);
    expect(mid.capsule.w).toBeLessThan(940);
    expect(mid.capsule.topFillet ?? 0).toBe(0);
    expect(mid.opacity).toBeGreaterThan(0);

    const end = computeSettingsMorphFrame("notch", source, 1, 940, 660, false);
    expect(end.capsule).toEqual({ x: 0, y: 0, w: 940, h: 660, radius: 20 });
    expect(end.opacity).toBe(1);
    expect(end.clipPath).toBe("none");
    expect(end.scale).toBeCloseTo(1, 4);

    // Null sourceCapsule delegates cleanly to origin open frame
    const fallback = computeSettingsMorphFrame("dock", null, 0, 940, 660, false);
    expect(fallback.translateY).toBeGreaterThan(0);
  });

  it("parses initial source capsule URL params and rejects invalid dimensions", () => {
    const valid = parseInitialSourceCapsule(
      new URLSearchParams("sx=46.5&sy=120&sw=484&sh=310&sr=22&sf=12")
    );
    expect(valid).toEqual({
      x: 46.5,
      y: 120,
      w: 484,
      h: 310,
      radius: 22,
      topFillet: 12,
    });

    expect(parseInitialSourceCapsule(new URLSearchParams("sx=0&sy=0&sw=0&sh=300&sr=20"))).toBeNull();
    expect(parseInitialSourceCapsule(new URLSearchParams("sx=NaN&sy=0&sw=300&sh=300&sr=20"))).toBeNull();
    expect(parseInitialSourceCapsule(new URLSearchParams("tab=dock"))).toBeNull();
  });

  it("fades handoff source content smoothly from 1 to 0", () => {
    expect(computeHandoffFadeAlpha(0)).toBe(1);
    const mid = computeHandoffFadeAlpha(47.5);
    expect(mid).toBeGreaterThan(0);
    expect(mid).toBeLessThan(0.5);
    expect(computeHandoffFadeAlpha(95)).toBe(0);
    expect(computeHandoffFadeAlpha(500)).toBe(0);
  });

  it("morphs Settings with Dock's 4-axis spring, Launchpad 2-capsule merge, and 45ms/180ms enter crossfade", () => {
    const source = { x: 46, y: 172, w: 848, h: 488, radius: 26, sourceSplit: 1 };
    const state = createSettingsDockMorphState(source, 940, 660, 1, 0, -240);

    // First frame (< 45ms): preserves 2 Launchpad capsules while fading in hasn't started yet
    const f1 = stepSettingsDockMorph(state, 940, 660, false, 0.016, 1);
    expect(f1.settled).toBe(false);
    expect(f1.capsules.length).toBe(2);
    expect(f1.clipPath).toContain("inset(");
    expect(f1.shellTransform).toContain("scale(");

    // After ~120ms: enters crossfade window (0 < opacity < 1)
    let mid = f1;
    for (let i = 0; i < 6; i++) {
      mid = stepSettingsDockMorph(state, 940, 660, false, 0.016, 1);
    }
    expect(mid.shellOpacity).toBeGreaterThan(0);
    expect(mid.shellOpacity).toBeLessThanOrEqual(1);

    // Converges cleanly to single full capsule with clipPath: "none" and opacity: 1
    let last = mid;
    for (let i = 0; i < 90; i++) {
      last = stepSettingsDockMorph(state, 940, 660, false, 0.016, 1);
      if (last.settled) break;
    }
    expect(last.settled).toBe(true);
    expect(last.capsules).toEqual([{ x: 0, y: 0, w: 940, h: 660, radius: 20 }]);
    expect(last.clipPath).toBe("none");
    expect(last.shellTransform).toBe("none");
    expect(last.shellOpacity).toBe(1);
  });

  it("drives Dock-identical 110ms outgoing crossfade with 1.00->0.96 scale and 12% directional drift", () => {
    const step1 = stepOutgoingMorphFade(1, 0.016, 1, -200, -100);
    expect(step1.done).toBe(false);
    expect(step1.exitAlpha).toBeLessThan(1);
    expect(step1.exitAlpha).toBeGreaterThan(0.8);
    expect(step1.scale).toBeLessThan(1);
    expect(step1.scale).toBeGreaterThan(0.96);
    expect(step1.dx).toBeLessThan(0);
    expect(step1.dy).toBeLessThan(0);

    let alpha = step1.exitAlpha;
    let last = step1;
    for (let i = 0; i < 12; i++) {
      last = stepOutgoingMorphFade(alpha, 0.016, 1, -200, -100);
      alpha = last.exitAlpha;
      if (last.done) break;
    }
    expect(last.done).toBe(true);
    expect(last.exitAlpha).toBe(0);
    expect(last.scale).toBeCloseTo(0.96, 4);
    expect(last.dx).toBeCloseTo(-24, 4);
    expect(last.dy).toBeCloseTo(-12, 4);
  });
});
