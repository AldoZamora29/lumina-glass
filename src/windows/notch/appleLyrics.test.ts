import { describe, expect, it } from "vitest";
import {
  computeAppleLyricsLineState,
  computeWordGradientStops,
  computeWordProgresses,
  splitLineWords,
} from "./AppleLyricsPanel";

describe("computeAppleLyricsLineState", () => {
  const sampleLines = [
    { timeSec: 10, text: "First line" },
    { timeSec: 14, text: "Second line" },
    { timeSec: 26, text: "After interlude" },
    { timeSec: 30, text: "Final line" },
  ];

  it("handles empty lyrics safely", () => {
    expect(computeAppleLyricsLineState([], 12)).toEqual({
      activeIdx: -1,
      lineProgress: 0,
      interlude: false,
    });
  });

  it("shows intro interlude before the first line when lead-in >= 2.5s", () => {
    const state = computeAppleLyricsLineState(sampleLines, 3);
    expect(state.activeIdx).toBe(-1);
    expect(state.interlude).toBe(true);
    expect(state.lineProgress).toBe(0);
  });

  it("computes active line index and clamped progressive horizontal fill", () => {
    const mid = computeAppleLyricsLineState(sampleLines, 12);
    expect(mid.activeIdx).toBe(0);
    expect(mid.lineProgress).toBeCloseTo(0.5, 2);
    expect(mid.interlude).toBe(false);

    const last = computeAppleLyricsLineState(sampleLines, 32);
    expect(last.activeIdx).toBe(3);
    expect(last.lineProgress).toBeCloseTo(0.5, 2);
  });

  it("flags mid-track instrumental interludes", () => {
    const state = computeAppleLyricsLineState(sampleLines, 21);
    expect(state.activeIdx).toBe(1);
    expect(state.interlude).toBe(true);
  });

  it("does not show premature interlude dots during slow ballad lines", () => {
    const balladLines = [
      { timeSec: 10, text: "Holding on softly through the night" },
      { timeSec: 16.5, text: "Next line arrives gently" },
      { timeSec: 28.5, text: "After a real instrumental break" },
    ];
    const duringBallad = computeAppleLyricsLineState(balladLines, 13.8);
    expect(duringBallad.activeIdx).toBe(0);
    expect(duringBallad.interlude).toBe(false);

    const duringBreak = computeAppleLyricsLineState(balladLines, 23.5);
    expect(duringBreak.activeIdx).toBe(1);
    expect(duringBreak.interlude).toBe(true);
  });
});

describe("splitLineWords & computeWordProgresses", () => {
  it("splits words and falls back to music note for blanks", () => {
    expect(splitLineWords("  Hello   bright world ")).toEqual([
      "Hello",
      "bright",
      "world",
    ]);
    expect(splitLineWords("   ")).toEqual(["♪"]);
  });

  it("sweeps sequentially by character weight when no word timestamps exist", () => {
    const line = { timeSec: 0, text: "Oh show me love" };
    const early = computeWordProgresses(line, 0.5, 0.12);
    expect(early.length).toBe(4);
    expect(early[0]).toBeGreaterThan(0.5);
    expect(early[3]).toBe(0);

    const end = computeWordProgresses(line, 3.8, 1.0);
    expect(end.every((p) => p >= 0.99)).toBe(true);
  });

  it("uses Enhanced LRC word timestamps when provided", () => {
    const line = {
      timeSec: 10,
      text: "Hello world",
      words: [
        { timeSec: 10.0, text: "Hello" },
        { timeSec: 11.0, text: "world" },
      ],
    };
    const p = computeWordProgresses(line, 11.25, 0.5);
    expect(p[0]).toBe(1);
    expect(p[1]).toBeGreaterThan(0.4);
    expect(p[1]).toBeLessThan(1);
  });

  it("shifts word gradient stops cleanly so progress=0 has zero first-letter white bleed", () => {
    expect(computeWordGradientStops(0)).toEqual([-24, 0]);
    const mid = computeWordGradientStops(0.5);
    expect(mid[0]).toBeCloseTo(38, 1);
    expect(mid[1]).toBeCloseTo(62, 1);
    expect(computeWordGradientStops(1)).toEqual([100, 124]);
  });
});
