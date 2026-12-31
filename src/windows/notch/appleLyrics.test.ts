import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LYRIC_SYNC_LRU_CAP,
  LYRIC_SYNC_STORAGE_KEY,
  computeAppleLyricsLineState,
  computeEffectiveLineProgress,
  computeLyricsScrollTarget,
  computeTranslationWordProgresses,
  computeWordGradientStops,
  computeWordProgresses,
  groupLyricWords,
  loadLyricSyncOffset,
  saveLyricSyncOffset,
  splitLineWords,
  stepCriticallyDampedSpring,
} from "./AppleLyricsPanel";
import { computeHighResPosition, createPerfMediaAnchor } from "./types";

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

describe("splitLineWords, groupLyricWords & computeWordProgresses", () => {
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

  it("uses YRC durationSec for exact word sweep timing", () => {
    const line = {
      timeSec: 5,
      text: "Fly away",
      words: [
        { timeSec: 5.0, durationSec: 2.0, text: "Fly" },
        { timeSec: 7.0, durationSec: 0.4, text: "away" },
      ],
    };
    const midFly = computeWordProgresses(line, 6.0, 0.5);
    expect(midFly[0]).toBeCloseTo(0.5, 3);
    expect(midFly[1]).toBe(0);

    const midAway = computeWordProgresses(line, 7.2, 0.9);
    expect(midAway[0]).toBe(1);
    expect(midAway[1]).toBeCloseTo(0.5, 3);
  });

  it("groups words marked with joinPrev so punctuation and contractions stick together", () => {
    const groups = groupLyricWords([
      { timeSec: 1, text: "Don" },
      { timeSec: 1.2, text: "'t", joinPrev: true },
      { timeSec: 1.4, text: "stop" },
      { timeSec: 1.8, text: ",", joinPrev: true },
      { timeSec: 2.0, text: "now" },
      { timeSec: 2.3, text: "!", joinPrev: true },
    ]);

    expect(groups).toHaveLength(3);
    expect(groups[0].items.map((x) => x.word.text)).toEqual(["Don", "'t"]);
    expect(groups[1].items.map((x) => x.word.text)).toEqual(["stop", ","]);
    expect(groups[2].items.map((x) => x.word.text)).toEqual(["now", "!"]);
    expect(groups[2].items.map((x) => x.index)).toEqual([4, 5]);
  });

  it("shifts word gradient stops cleanly so progress=0 has zero first-letter white bleed", () => {
    expect(computeWordGradientStops(0)).toEqual([-24, 0]);
    const mid = computeWordGradientStops(0.5);
    expect(mid[0]).toBeCloseTo(38, 1);
    expect(mid[1]).toBeCloseTo(62, 1);
    expect(computeWordGradientStops(1)).toEqual([100, 124]);
  });
});

describe("monotonic high-res anchor helpers", () => {
  it("advances smoothly with DOMHighResTimeStamp and playbackRate while playing", () => {
    const anchor = createPerfMediaAnchor(12.5, true, 1.5, 1000);
    expect(computeHighResPosition(anchor, 200, 1000)).toBeCloseTo(12.5, 4);
    expect(computeHighResPosition(anchor, 200, 2000)).toBeCloseTo(14.0, 4);
    // Clamps to durationSec
    expect(computeHighResPosition(anchor, 15, 10_000)).toBe(15);
  });

  it("freezes position when paused", () => {
    const anchor = createPerfMediaAnchor(42.25, false, 1, 5000);
    expect(computeHighResPosition(anchor, 180, 9999)).toBeCloseTo(42.25, 4);
  });
});

describe("stepCriticallyDampedSpring", () => {
  it("is frame-rate independent between 60Hz and 240Hz without overshoot", () => {
    let pos60 = 0;
    let vel60 = 0;
    for (let i = 0; i < 6; i++) {
      const s = stepCriticallyDampedSpring(pos60, vel60, 100, 1 / 60, 12);
      pos60 = s.position;
      vel60 = s.velocity;
    }

    let pos240 = 0;
    let vel240 = 0;
    let maxPos = 0;
    for (let i = 0; i < 24; i++) {
      const s = stepCriticallyDampedSpring(pos240, vel240, 100, 1 / 240, 12);
      pos240 = s.position;
      vel240 = s.velocity;
      maxPos = Math.max(maxPos, pos240);
    }

    expect(pos60).toBeCloseTo(pos240, 3);
    expect(vel60).toBeCloseTo(vel240, 2);
    expect(maxPos).toBeLessThanOrEqual(100);
  });

  it("settles exactly onto the target", () => {
    let pos = 0;
    let vel = 0;
    let settled = false;
    for (let i = 0; i < 180; i++) {
      const s = stepCriticallyDampedSpring(pos, vel, 120, 1 / 120, 12);
      pos = s.position;
      vel = s.velocity;
      if (s.settled) {
        settled = true;
        break;
      }
    }
    expect(settled).toBe(true);
    expect(pos).toBe(120);
    expect(vel).toBe(0);
  });
});

describe("sync offset LRU persistence", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("persists offsets per trackKey, promotes on read, removes on 0, and caps at 40 entries", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
    });

    expect(LYRIC_SYNC_LRU_CAP).toBe(40);
    for (let i = 0; i < 45; i++) {
      saveLyricSyncOffset(`track-${i}`, 0.1 * ((i % 5) + 1));
    }

    const raw = JSON.parse(store.get(LYRIC_SYNC_STORAGE_KEY) ?? "[]");
    expect(raw.length).toBe(40);
    // Oldest 5 evicted
    expect(loadLyricSyncOffset("track-0")).toBe(0);
    expect(loadLyricSyncOffset("track-4")).toBe(0);
    // Track 5 still present; reading promotes it
    expect(loadLyricSyncOffset("track-5")).toBeCloseTo(0.1, 2);

    // Adding a new entry evicts track-6 instead of promoted track-5
    saveLyricSyncOffset("track-45", -0.2);
    expect(loadLyricSyncOffset("track-5")).toBeCloseTo(0.1, 2);
    expect(loadLyricSyncOffset("track-6")).toBe(0);

    // Saving 0 deletes entry
    saveLyricSyncOffset("track-45", 0);
    expect(loadLyricSyncOffset("track-45")).toBe(0);
  });
});

describe("computeLyricsScrollTarget", () => {
  it("anchors higher when translations are visible than when hidden", () => {
    const noTrans = computeLyricsScrollTarget(120, 200, 600, false);
    const withTrans = computeLyricsScrollTarget(120, 200, 600, true);
    expect(noTrans).toBeCloseTo(120 - 200 * 0.23, 3);
    expect(withTrans).toBeCloseTo(120 - 200 * 0.19, 3);
    expect(withTrans).toBeGreaterThan(noTrans);
  });

  it("clamps at 0 and maxScroll", () => {
    expect(computeLyricsScrollTarget(10, 200, 600, false)).toBe(0);
    expect(computeLyricsScrollTarget(580, 200, 600, true)).toBe(400);
    expect(computeLyricsScrollTarget(50, 300, 200, false)).toBe(0);
  });
});

describe("computeEffectiveLineProgress", () => {
  it("uses YRC word timings and last word durationSec when available", () => {
    const line = {
      timeSec: 10,
      text: "Bright lights",
      words: [
        { timeSec: 10.0, durationSec: 1.0, text: "Bright" },
        { timeSec: 11.0, durationSec: 1.0, text: "lights" },
      ],
    };
    expect(computeEffectiveLineProgress(line, 9.5, 0.4)).toBe(0);
    expect(computeEffectiveLineProgress(line, 11.0, 0.2)).toBeCloseTo(0.5, 3);
    expect(computeEffectiveLineProgress(line, 12.5, 0.8)).toBe(1);
  });

  it("defaults last word durationSec to 0.45s and handles degenerate span safely", () => {
    const line = {
      timeSec: 5,
      text: "Go",
      words: [{ timeSec: 5.0, text: "Go" }],
    };
    expect(computeEffectiveLineProgress(line, 5.225, 0.1)).toBeCloseTo(0.5, 3);

    const degenerate = {
      timeSec: 5,
      text: "Bad",
      words: [
        { timeSec: 5.0, text: "Bad" },
        { timeSec: 4.5, durationSec: 0.1, text: "span" },
      ],
    };
    expect(computeEffectiveLineProgress(degenerate, 5.2, 0.65)).toBeCloseTo(0.65, 3);
  });

  it("falls back to clamped lineProgress when no word timings exist", () => {
    const line = { timeSec: 10, text: "Plain synced line" };
    expect(computeEffectiveLineProgress(line, 12, 0.42)).toBeCloseTo(0.42, 3);
    expect(computeEffectiveLineProgress(line, 12, -0.5)).toBe(0);
    expect(computeEffectiveLineProgress(line, 12, 1.5)).toBe(1);
  });
});

describe("computeTranslationWordProgresses", () => {
  it("handles empty text safely", () => {
    expect(computeTranslationWordProgresses("", 0.5)).toEqual([]);
    expect(computeTranslationWordProgresses("   ", 0.5)).toEqual([]);
  });

  it("progresses translated words from 0% to mid-line to 100%", () => {
    const text = "Hola mundo brillante";
    expect(computeTranslationWordProgresses(text, 0)).toEqual([0, 0, 0]);

    const mid = computeTranslationWordProgresses(text, 0.45);
    expect(mid).toHaveLength(3);
    expect(mid[0]).toBe(1);
    expect(mid[1]).toBeGreaterThan(0);
    expect(mid[2]).toBeLessThan(mid[1]);

    expect(computeTranslationWordProgresses(text, 1)).toEqual([1, 1, 1]);
  });
});
