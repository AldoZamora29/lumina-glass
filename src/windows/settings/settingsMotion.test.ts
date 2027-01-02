import { describe, expect, it } from "vitest";
import {
  computeSettingsCloseFrame,
  computeSettingsOpenFrame,
  createNavPillSpring,
  stepNavPillSpring,
} from "./settingsMotion";
import { createSmoothScrollState, stepSmoothScroll } from "./smoothScroll";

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
});
