import { describe, expect, it } from "vitest";
import { computeAppleLyricsLineState } from "./AppleLyricsPanel";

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
});
