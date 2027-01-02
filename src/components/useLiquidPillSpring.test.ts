import { describe, expect, it } from "vitest";
import {
  createLiquidPillState,
  stepLiquidPillSpring,
} from "./useLiquidPillSpring";

function simulate(hz: number, intensity: number) {
  const dt = 1 / hz;
  let state = createLiquidPillState(0, 60);
  let maxStretch = 1;
  let minSquash = 1;
  let maxGlow = 0;
  let settledAtSec = -1;

  for (let i = 1; i <= hz; i++) {
    const res = stepLiquidPillSpring(state, 180, 72, 60, dt, intensity);
    state = res.state;
    const stretchOnly = res.scaleX / (state.width / 60);
    if (stretchOnly > maxStretch) maxStretch = stretchOnly;
    if (res.scaleY < minSquash) minSquash = res.scaleY;
    if (res.glow > maxGlow) maxGlow = res.glow;
    if (res.settled && settledAtSec < 0) {
      settledAtSec = i * dt;
      break;
    }
  }
  return { state, maxStretch, minSquash, maxGlow, settledAtSec };
}

describe("useLiquidPillSpring", () => {
  it("converges equivalently across 60Hz, 120Hz, 144Hz, and 240Hz", () => {
    const r60 = simulate(60, 1);
    const r120 = simulate(120, 1);
    const r144 = simulate(144, 1);
    const r240 = simulate(240, 1);

    for (const r of [r60, r120, r144, r240]) {
      expect(r.settledAtSec).toBeGreaterThan(0.1);
      expect(r.settledAtSec).toBeLessThan(0.9);
      expect(r.state.left).toBeCloseTo(180, 1);
      expect(r.state.width).toBeCloseTo(72, 1);
      expect(r.maxStretch).toBeGreaterThan(1.05);
      expect(r.maxStretch).toBeLessThanOrEqual(1.28);
      expect(r.minSquash).toBeLessThan(0.95);
      expect(r.minSquash).toBeGreaterThanOrEqual(0.85);
    }

    // Settle time stays tightly aligned regardless of refresh rate
    expect(Math.abs(r60.settledAtSec - r240.settledAtSec)).toBeLessThan(0.05);
    expect(Math.abs(r120.settledAtSec - r144.settledAtSec)).toBeLessThan(0.04);
  });

  it("attenuates squash & stretch proportionally in subtle mode", () => {
    const full = simulate(120, 1.0);
    const subtle = simulate(120, 0.45);

    expect(subtle.maxStretch).toBeGreaterThan(1.01);
    expect(subtle.maxStretch).toBeLessThan(full.maxStretch);
    expect(subtle.minSquash).toBeGreaterThan(full.minSquash);
    expect(subtle.maxGlow).toBeLessThan(full.maxGlow);
  });

  it("snaps immediately with zero deformation in off mode", () => {
    const state = createLiquidPillState(10, 50);
    const res = stepLiquidPillSpring(state, 200, 80, 50, 1 / 120, 0);

    expect(res.settled).toBe(true);
    expect(res.state.left).toBe(200);
    expect(res.state.width).toBe(80);
    expect(res.scaleY).toBe(1);
    expect(res.glow).toBe(0);
    expect(res.tx).toBeCloseTo(200 + 40 - 25);
  });
});
