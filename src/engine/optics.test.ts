import { describe, expect, it } from "vitest";
import {
  DEFAULT_OPTICS,
  hexToRgb01,
  OPTICS_PRESETS,
  sanitizeOptics,
} from "./LiquidGlassCanvas";

describe("Liquid Glass optics helpers", () => {
  it("defines 5 valid unique presets within shader bounds", () => {
    expect(OPTICS_PRESETS).toHaveLength(5);
    const ids = new Set(OPTICS_PRESETS.map((p) => p.id));
    expect(ids.size).toBe(5);
    for (const preset of OPTICS_PRESETS) {
      const o = preset.optics;
      expect(o.blur).toBeGreaterThanOrEqual(0.1);
      expect(o.blur).toBeLessThanOrEqual(2.8);
      expect(o.refraction).toBeGreaterThanOrEqual(0);
      expect(o.refraction).toBeLessThanOrEqual(2);
      expect(o.chromatic).toBeGreaterThanOrEqual(0);
      expect(o.chromatic).toBeLessThanOrEqual(2);
      expect(o.tintAlpha).toBeGreaterThanOrEqual(0.25);
      expect(o.tintAlpha).toBeLessThanOrEqual(0.85);
      expect(o.tintHex).toMatch(/^#[0-9a-fA-F]{6}$/);
    }
  });

  it("converts valid hex colors to normalized RGB and falls back safely", () => {
    expect(hexToRgb01("#ffffff")).toEqual([1, 1, 1]);
    expect(hexToRgb01("#000000")).toEqual([0, 0, 0]);
    expect(hexToRgb01("not-hex")).toEqual([0.055, 0.063, 0.088]);
  });

  it("clamps out-of-range values and replaces NaN/Infinity/invalid hex", () => {
    expect(sanitizeOptics(null)).toEqual(DEFAULT_OPTICS);
    expect(sanitizeOptics(undefined)).toEqual(DEFAULT_OPTICS);

    const low = sanitizeOptics({ blur: 0.01, refraction: -5, tintHex: "bad" });
    expect(low.blur).toBe(0.1);
    expect(low.refraction).toBe(0);
    expect(low.tintHex).toBe("#0e1016");

    const high = sanitizeOptics({
      blur: 99,
      chromatic: Number.NaN,
      tintAlpha: Number.POSITIVE_INFINITY,
      smoothK: 100,
    });
    expect(high.blur).toBe(2.8);
    expect(high.chromatic).toBe(DEFAULT_OPTICS.chromatic);
    expect(high.tintAlpha).toBe(DEFAULT_OPTICS.tintAlpha);
    expect(high.smoothK).toBe(32);
  });
});
