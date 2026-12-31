import { describe, expect, it } from "vitest";
import {
  LIQUID_FILL_DRAG_OMEGA,
  LIQUID_FILL_SPRING_C,
  LIQUID_FILL_SPRING_K,
  LIQUID_SPRING_C,
  LIQUID_SPRING_K,
  applyLiquidEdgeBump,
  applyLiquidImpulse,
  createLiquidSpringState,
  stepLiquidFillSpring,
  stepLiquidSpring,
} from "./useSliderLiquidDeform";

describe("useSliderLiquidDeform pure physics", () => {
  it("uses expected spring constants", () => {
    expect(LIQUID_SPRING_K).toBe(290);
    expect(LIQUID_SPRING_C).toBe(17.5);
    expect(LIQUID_FILL_DRAG_OMEGA).toBe(46);
    expect(LIQUID_FILL_SPRING_K).toBe(310);
    expect(LIQUID_FILL_SPRING_C).toBe(29);
    // Damping ratio zeta = c / (2 * sqrt(k)) < 1 guarantees lively deformation overshoot
    const zeta = LIQUID_SPRING_C / (2 * Math.sqrt(LIQUID_SPRING_K));
    expect(zeta).toBeGreaterThan(0.45);
    expect(zeta).toBeLessThan(0.6);
    // Fill spring is smooth, nearly critically damped (no harsh snap)
    const fillZeta = LIQUID_FILL_SPRING_C / (2 * Math.sqrt(LIQUID_FILL_SPRING_K));
    expect(fillZeta).toBeGreaterThan(0.75);
    expect(fillZeta).toBeLessThan(0.95);
  });

  it("stepLiquidFillSpring snaps instantly in direct mode and guards invalid values", () => {
    expect(stepLiquidFillSpring(0.1, 2.5, 0.72, 1 / 120, "direct")).toEqual({
      value: 0.72,
      velocity: 0,
      settled: true,
    });
    expect(stepLiquidFillSpring(0.1, 0, 1.5, 1 / 120, "direct")).toEqual({
      value: 1,
      velocity: 0,
      settled: true,
    });
    expect(stepLiquidFillSpring(0.1, 0, -0.4, 1 / 120, "direct")).toEqual({
      value: 0,
      velocity: 0,
      settled: true,
    });
    const nanSafe = stepLiquidFillSpring(Number.NaN, Number.NaN, 0.5, Number.NaN, "spring");
    expect(Number.isFinite(nanSafe.value)).toBe(true);
    expect(Number.isFinite(nanSafe.velocity)).toBe(true);
  });

  it("stepLiquidFillSpring follows monotonically and converges tightly in drag mode", () => {
    let value = 0.2;
    let velocity = 0;
    const target = 0.85;
    let settled = false;

    for (let i = 0; i < 120; i++) {
      const prev = value;
      const res = stepLiquidFillSpring(value, velocity, target, 1 / 120, "drag");
      value = res.value;
      velocity = res.velocity;
      expect(Number.isFinite(value)).toBe(true);
      expect(Number.isFinite(velocity)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(prev - 1e-6);
      expect(value).toBeLessThanOrEqual(target + 1e-4);
      if (res.settled) {
        settled = true;
        break;
      }
    }

    expect(settled).toBe(true);
    expect(value).toBe(target);
    expect(velocity).toBe(0);
  });

  it("stepLiquidFillSpring converges cleanly in spring mode without NaN", () => {
    let value = 0.1;
    let velocity = 0;
    const target = 0.9;
    let settled = false;

    for (let i = 0; i < 180; i++) {
      const res = stepLiquidFillSpring(value, velocity, target, 1 / 120, "spring");
      value = res.value;
      velocity = res.velocity;
      expect(Number.isFinite(value)).toBe(true);
      expect(Number.isFinite(velocity)).toBe(true);
      if (res.settled) {
        settled = true;
        break;
      }
    }

    expect(settled).toBe(true);
    expect(value).toBe(target);
    expect(velocity).toBe(0);
  });

  it("stepLiquidFillSpring is frame-rate independent across 60Hz, 120Hz, and 240Hz", () => {
    const run = (hz: number, mode: "drag" | "spring") => {
      let value = 0;
      let velocity = 0;
      const frames = Math.round(hz * 0.1); // 100ms total
      for (let i = 0; i < frames; i++) {
        const res = stepLiquidFillSpring(value, velocity, 1, 1 / hz, mode);
        value = res.value;
        velocity = res.velocity;
      }
      return { value, velocity };
    };

    for (const mode of ["drag", "spring"] as const) {
      const r60 = run(60, mode);
      const r120 = run(120, mode);
      const r240 = run(240, mode);
      expect(Math.abs(r60.value - r120.value)).toBeLessThan(0.015);
      expect(Math.abs(r120.value - r240.value)).toBeLessThan(0.015);
      expect(Math.abs(r60.value - r240.value)).toBeLessThan(0.02);
    }
  });

  it("applies directional impulses with zero diagonal skew and ignores zero/invalid deltas", () => {
    const rest = createLiquidSpringState();
    expect(applyLiquidImpulse(rest, 0, "drag")).toEqual(rest);
    expect(applyLiquidImpulse(rest, Number.NaN, "click")).toEqual(rest);

    const pos = applyLiquidImpulse(rest, 0.25, "click");
    expect(pos.stretch).toBeGreaterThan(0);
    expect(pos.stretchVel).toBeGreaterThan(0);
    expect(pos.bulge).toBeGreaterThan(0);
    expect(pos.skew).toBe(0);
    expect(pos.skewVel).toBe(0);
    expect(pos.glow).toBeGreaterThan(0.1);

    const neg = applyLiquidImpulse(rest, -0.25, "wheel");
    expect(neg.stretch).toBeLessThan(0);
    expect(neg.stretchVel).toBeLessThan(0);
    expect(neg.skew).toBe(0);
  });

  it("overshoots past zero before settling due to underdamped deformation spring", () => {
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
    expect(minBump.skew).toBe(0);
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
    expect(coarse.glow).toBeCloseTo(fine.glow, 3);
  });
});
