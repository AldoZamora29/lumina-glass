import { describe, expect, it } from "vitest";
import {
  LIQUID_SPRING_C,
  LIQUID_SPRING_K,
  applyLiquidEdgeBump,
  applyLiquidImpulse,
  createLiquidSpringState,
  stepLiquidSpring,
} from "./useSliderLiquidDeform";

describe("useSliderLiquidDeform pure physics", () => {
  it("uses expected underdamped spring constants", () => {
    expect(LIQUID_SPRING_K).toBe(290);
    expect(LIQUID_SPRING_C).toBe(17.5);
    // Damping ratio zeta = c / (2 * sqrt(k)) < 1 guarantees lively overshoot
    const zeta = LIQUID_SPRING_C / (2 * Math.sqrt(LIQUID_SPRING_K));
    expect(zeta).toBeGreaterThan(0.45);
    expect(zeta).toBeLessThan(0.6);
  });

  it("applies directional impulses and ignores zero/invalid deltas", () => {
    const rest = createLiquidSpringState();
    expect(applyLiquidImpulse(rest, 0, "drag")).toEqual(rest);
    expect(applyLiquidImpulse(rest, Number.NaN, "click")).toEqual(rest);

    const pos = applyLiquidImpulse(rest, 0.25, "click");
    expect(pos.stretch).toBeGreaterThan(0);
    expect(pos.stretchVel).toBeGreaterThan(0);
    expect(pos.bulge).toBeGreaterThan(0);
    expect(pos.skew).toBeGreaterThan(0);
    expect(pos.glow).toBeGreaterThan(0.1);

    const neg = applyLiquidImpulse(rest, -0.25, "wheel");
    expect(neg.stretch).toBeLessThan(0);
    expect(neg.stretchVel).toBeLessThan(0);
    expect(neg.skew).toBeLessThan(0);
  });

  it("overshoots past zero before settling due to underdamped spring", () => {
    let state = applyLiquidImpulse(createLiquidSpringState(), 0.35, "click");
    let minStretch = state.stretch;
    let settled = false;

    for (let i = 0; i < 180; i++) {
      const res = stepLiquidSpring(state, 1 / 120);
      state = res.state;
      minStretch = Math.min(minStretch, state.stretch);
      if (res.settled) {
        settled = true;
        break;
      }
    }

    expect(minStretch).toBeLessThan(-0.005);
    expect(settled).toBe(true);
    expect(state).toEqual(createLiquidSpringState());
  });

  it("applies tactile edge bumps for min (-1) and max (+1) boundaries and settles", () => {
    const minBump = applyLiquidEdgeBump(createLiquidSpringState(), -1);
    expect(minBump.edge).toBeLessThan(0);
    expect(minBump.edgeVel).toBeLessThan(0);
    expect(minBump.stretch).toBeLessThan(0);
    expect(minBump.bulge).toBeGreaterThan(0);
    expect(minBump.glow).toBeGreaterThan(0.5);

    const maxBump = applyLiquidEdgeBump(createLiquidSpringState(), 1);
    expect(maxBump.edge).toBeGreaterThan(0);
    expect(maxBump.edgeVel).toBeGreaterThan(0);

    let state = maxBump;
    let settled = false;
    for (let i = 0; i < 240; i++) {
      const res = stepLiquidSpring(state, 1 / 120);
      state = res.state;
      if (res.settled) {
        settled = true;
        break;
      }
    }
    expect(settled).toBe(true);
    expect(state).toEqual(createLiquidSpringState());
  });

  it("sub-steps large frame deltas deterministically without divergence", () => {
    const initial = applyLiquidImpulse(createLiquidSpringState(), 0.4, "drag");

    let coarse = initial;
    for (let i = 0; i < 5; i++) {
      coarse = stepLiquidSpring(coarse, 0.04).state;
    }

    let fine = initial;
    for (let i = 0; i < 50; i++) {
      fine = stepLiquidSpring(fine, 0.004).state;
    }

    expect(coarse.stretch).toBeCloseTo(fine.stretch, 4);
    expect(coarse.bulge).toBeCloseTo(fine.bulge, 4);
    expect(coarse.skew).toBeCloseTo(fine.skew, 3);
    expect(coarse.glow).toBeCloseTo(fine.glow, 3);
  });
});
