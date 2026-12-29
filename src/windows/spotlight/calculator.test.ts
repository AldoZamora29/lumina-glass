import { describe, expect, it } from "vitest";
import { evaluateSpotlightQuery } from "./calculator";

describe("Spotlight calculator & converter", () => {
  it("evaluates arithmetic expressions with precedence and parentheses", () => {
    expect(evaluateSpotlightQuery("2 + 3 * 4")?.result).toBe("14");
    expect(evaluateSpotlightQuery("(2 + 3) * 4")?.result).toBe("20");
    expect(evaluateSpotlightQuery("2^8")?.result).toBe("256");
    expect(evaluateSpotlightQuery("sqrt(81)")?.result).toBe("9");
    expect(evaluateSpotlightQuery("12 × 3")?.result).toBe("36");
    expect(evaluateSpotlightQuery("42 ÷ 7")?.result).toBe("6");
  });

  it("evaluates percentage phrases", () => {
    expect(evaluateSpotlightQuery("18% de 450")?.result).toBe("81");
    expect(evaluateSpotlightQuery("200 + 15%")?.result).toBe("230");
    expect(evaluateSpotlightQuery("200 - 10%")?.result).toBe("180");
  });

  it("converts common units and currencies", () => {
    const km = evaluateSpotlightQuery("10 km a mi");
    expect(km?.result).toMatch(/^6\.2137\d* mi$/);

    expect(evaluateSpotlightQuery("100 c a f")?.result).toBe("212 °F");
    expect(evaluateSpotlightQuery("2 gb a mb")?.result).toBe("2048 MB");
    expect(evaluateSpotlightQuery("10 usd a mxn")?.result).toBe("195.00 MXN");
  });

  it("converts numeric bases", () => {
    expect(evaluateSpotlightQuery("0xff")?.result).toBe("255");
    expect(evaluateSpotlightQuery("0xff a bin")?.result).toBe("0b11111111");
    expect(evaluateSpotlightQuery("0b1010 a hex")?.result).toBe("0xA");
  });

  it("converts HEX and RGB colors", () => {
    const fromHex = evaluateSpotlightQuery("#38bdf8");
    expect(fromHex?.result).toBe("rgb(56, 189, 248)");
    expect(fromHex?.colorHex).toBe("#38bdf8");

    expect(evaluateSpotlightQuery("#fff")?.result).toBe("rgb(255, 255, 255)");

    const fromRgb = evaluateSpotlightQuery("rgb(56, 189, 248)");
    expect(fromRgb?.result).toBe("#38bdf8");
    expect(fromRgb?.colorHex).toBe("#38bdf8");
  });

  it("returns localized English subtitles when lang is 'en'", () => {
    const pct = evaluateSpotlightQuery("18% de 450", "en");
    expect(pct?.result).toBe("81");
    expect(pct?.subtitle).toContain("Percentage");

    const km = evaluateSpotlightQuery("10 km a mi", "en");
    expect(km?.subtitle).toContain("Kilometers");

    const fx = evaluateSpotlightQuery("10 usd a mxn", "en");
    expect(fx?.subtitle).toContain("Approx.");
  });

  it("rejects empty, non-math, invalid, and unsafe inputs", () => {
    expect(evaluateSpotlightQuery("")).toBeNull();
    expect(evaluateSpotlightQuery("   ")).toBeNull();
    expect(evaluateSpotlightQuery("chrome")).toBeNull();
    expect(evaluateSpotlightQuery("42")).toBeNull();
    expect(evaluateSpotlightQuery("1/0")).toBeNull();
    expect(evaluateSpotlightQuery("2 + * 3")).toBeNull();
    expect(evaluateSpotlightQuery("process.exit(1)")).toBeNull();
  });
});
