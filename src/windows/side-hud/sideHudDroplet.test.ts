import { describe, expect, it } from "vitest";
import {
  SIDE_HUD_H,
  SIDE_HUD_RADIUS,
  SIDE_HUD_RESTING_X,
  SIDE_HUD_W,
  SIDE_HUD_Y,
  computeSideHudDropletFrame,
  createSideHudDropletState,
  kickSideHudDroplet,
  stepSideHudDroplet,
} from "./sideHudDroplet";

describe("Side HUD liquid droplet animation", () => {
  it("starts hidden with empty capsules and opens to exact resting geometry", () => {
    const state = createSideHudDropletState();
    const hidden = computeSideHudDropletFrame(state, 12, true);
    expect(hidden.hidden).toBe(true);
    expect(hidden.settled).toBe(true);
    expect(hidden.capsules).toEqual([]);
    expect(hidden.panelOpacity).toBe(0);

    kickSideHudDroplet(state, true);
    for (let i = 0; i < 80; i++) {
      const res = stepSideHudDroplet(state, true, 0.016, 1, false);
      if (res.settled) break;
    }

    const open = computeSideHudDropletFrame(state, 12, true);
    expect(open.hidden).toBe(false);
    expect(open.settled).toBe(true);
    expect(open.smoothK).toBe(12);
    expect(open.panelOpacity).toBe(1);
    expect(open.capsules).toEqual([
      {
        x: SIDE_HUD_RESTING_X,
        y: SIDE_HUD_Y,
        w: SIDE_HUD_W,
        h: SIDE_HUD_H,
        radius: SIDE_HUD_RADIUS,
      },
    ]);
  });

  it("pinches into a rounded teardrop fused with right-edge meniscus while hiding", () => {
    const state = createSideHudDropletState();
    stepSideHudDroplet(state, true, 0.016, 1, true);

    kickSideHudDroplet(state, false);
    // Advance ~110ms into the hide animation
    for (let i = 0; i < 7; i++) {
      stepSideHudDroplet(state, false, 0.016, 1, false);
    }

    expect(state.pShape).toBeLessThan(state.pPos);

    const glassFrame = computeSideHudDropletFrame(state, 12, true);
    expect(glassFrame.hidden).toBe(false);
    expect(glassFrame.capsules.length).toBe(2);
    expect(glassFrame.smoothK).toBeGreaterThan(12);
    expect(glassFrame.capsules[0].h).toBeLessThan(SIDE_HUD_H);
    expect(glassFrame.capsules[0].w).toBeLessThan(SIDE_HUD_W);
    expect(glassFrame.capsules[0].radius).toBeGreaterThan(SIDE_HUD_RADIUS);
    expect(glassFrame.panelTransformOrigin).toBe("100% 50%");

    // Solid mode emits only a single droplet capsule (no unblended meniscus box)
    const solidFrame = computeSideHudDropletFrame(state, 12, false);
    expect(solidFrame.capsules.length).toBe(1);
    expect(solidFrame.smoothK).toBe(12);

    // Content fades quickly ahead of droplet absorption
    for (let i = 0; i < 5; i++) {
      stepSideHudDroplet(state, false, 0.016, 1, false);
    }
    const lateFrame = computeSideHudDropletFrame(state, 12, true);
    expect(lateFrame.panelOpacity).toBe(0);

    // Settles completely hidden
    for (let i = 0; i < 80; i++) {
      const res = stepSideHudDroplet(state, false, 0.016, 1, false);
      if (res.settled) break;
    }
    const finalFrame = computeSideHudDropletFrame(state, 12, true);
    expect(finalFrame.hidden).toBe(true);
    expect(finalFrame.settled).toBe(true);
    expect(finalFrame.capsules).toEqual([]);
  });

  it("recovers cleanly when interrupted mid-hide back to open", () => {
    const state = createSideHudDropletState();
    stepSideHudDroplet(state, true, 0.016, 1, true);
    kickSideHudDroplet(state, false);
    for (let i = 0; i < 5; i++) {
      stepSideHudDroplet(state, false, 0.016, 1, false);
    }

    kickSideHudDroplet(state, true);
    for (let i = 0; i < 80; i++) {
      const res = stepSideHudDroplet(state, true, 0.016, 1, false);
      expect(Number.isFinite(state.pPos)).toBe(true);
      expect(Number.isFinite(state.pShape)).toBe(true);
      if (res.settled) break;
    }
    expect(state.phase).toBe("open");
    expect(state.pPos).toBe(1);
    expect(state.pShape).toBe(1);
  });

  it("snaps immediately when reduced motion is enabled", () => {
    const state = createSideHudDropletState();
    const opened = stepSideHudDroplet(state, true, 0.016, 1, true);
    expect(opened).toEqual({ settled: true, hidden: false });
    expect(state.phase).toBe("open");

    const hidden = stepSideHudDroplet(state, false, 0.016, 1, true);
    expect(hidden).toEqual({ settled: true, hidden: true });
    expect(state.phase).toBe("hidden");
  });
});
