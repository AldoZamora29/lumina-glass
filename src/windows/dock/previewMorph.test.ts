import { describe, expect, it } from "vitest";
import {
  beginPreviewClose,
  beginPreviewMorphTransition,
  createInitialPreviewMorph,
  stepPreviewMorph,
  type PreviewRect,
} from "./previewMorph";

const RECT_A: PreviewRect = { x: 200, y: 420, w: 216, h: 152 };
const RECT_B: PreviewRect = { x: 380, y: 420, w: 420, h: 152 };

describe("Dock preview spring morph engine", () => {
  it("opens from closed with metaball boost and converges to settled target rect", () => {
    const mp = createInitialPreviewMorph();
    beginPreviewMorphTransition(mp, RECT_A, 308, 586, "app-a", 1);
    expect(mp.phase).toBe("opening");

    const first = stepPreviewMorph(mp, RECT_A, null, 0.016, 1.0, 14);
    expect(first.capsule).not.toBeNull();
    expect(first.smoothKBoost).toBeGreaterThan(0);
    expect(first.settled).toBe(false);

    let last = first;
    for (let i = 0; i < 120; i++) {
      last = stepPreviewMorph(mp, RECT_A, null, 0.016, 1.0, 14);
      if (last.settled) break;
    }

    expect(last.settled).toBe(true);
    expect(last.activeOpacity).toBe(1);
    expect(last.activePointerEvents).toBe("auto");
    expect(last.smoothKBoost).toBe(0);
    expect(last.capsule).toEqual({ x: 200, y: 420, w: 216, h: 152, radius: 18 });
  });

  it("morphs smoothly between two different apps with crossfade", () => {
    const mp = createInitialPreviewMorph();
    beginPreviewMorphTransition(mp, RECT_A, 308, 586, "app-a", 1);
    for (let i = 0; i < 120; i++) {
      if (stepPreviewMorph(mp, RECT_A, null, 0.016, 1.0, 14).settled) break;
    }

    beginPreviewMorphTransition(mp, RECT_B, 590, 586, "app-b", 2);
    expect(mp.phase).toBe("morphing");

    const mid = stepPreviewMorph(mp, RECT_B, RECT_A, 0.016, 1.0, 14);
    expect(mid.capsule).not.toBeNull();
    expect(mid.capsule!.x).toBeGreaterThan(RECT_A.x);
    expect(mid.capsule!.x).toBeLessThan(RECT_B.x);
    expect(mid.capsule!.w).toBeGreaterThan(RECT_A.w);
    expect(mid.capsule!.w).toBeLessThan(RECT_B.w);
    expect(mid.exitOpacity).toBeGreaterThan(0);
    expect(mid.settled).toBe(false);

    let last = mid;
    let sawExitClear = mid.clearExiting;
    for (let i = 0; i < 120; i++) {
      last = stepPreviewMorph(mp, RECT_B, RECT_A, 0.016, 1.0, 14);
      if (last.clearExiting) sawExitClear = true;
      if (last.settled) break;
    }

    expect(sawExitClear).toBe(true);
    expect(last.settled).toBe(true);
    expect(last.activeOpacity).toBe(1);
    expect(last.exitOpacity).toBe(0);
    expect(last.capsule).toEqual({ x: 380, y: 420, w: 420, h: 152, radius: 18 });
  });

  it("closes smoothly back to closedComplete and can be caught mid-close into morphing", () => {
    const mp = createInitialPreviewMorph();
    beginPreviewMorphTransition(mp, RECT_A, 308, 586, "app-a", 1);
    for (let i = 0; i < 120; i++) {
      if (stepPreviewMorph(mp, RECT_A, null, 0.016, 1.0, 14).settled) break;
    }

    beginPreviewClose(mp, RECT_A);
    expect(mp.phase).toBe("closing");

    // Step twice then catch mid-close with a new app
    stepPreviewMorph(mp, RECT_A, null, 0.016, 1.0, 14);
    stepPreviewMorph(mp, RECT_A, null, 0.016, 1.0, 14);
    beginPreviewMorphTransition(mp, RECT_B, 590, 586, "app-b", 2);
    expect(mp.phase).toBe("morphing");

    // Now close completely from mid-morph and verify smooth reabsorption into Dock pill
    for (let i = 0; i < 6; i++) {
      stepPreviewMorph(mp, RECT_B, RECT_A, 0.016, 1.0, 14);
    }
    const prevW = mp.w;
    const prevH = mp.h;
    beginPreviewClose(mp, RECT_B);
    expect(mp.phase).toBe("closing");
    expect(mp.closeStartW).toBeCloseTo(prevW, 1);
    expect(mp.closeStartH).toBeCloseTo(prevH, 1);

    let closed = false;
    let sawUniformCloseScale = false;
    let sawBoostPeak = false;
    let sawSinkBelowAnchor = false;
    let lastBoostBeforeClose = 0;
    for (let i = 0; i < 150; i++) {
      const res = stepPreviewMorph(mp, RECT_B, null, 0.016, 1.0, 14);
      if (res.closedComplete) {
        closed = true;
        break;
      }
      if (/scale\(\d+\.\d+\)/.test(res.activeTransform)) {
        sawUniformCloseScale = true;
      }
      if (res.smoothKBoost > 4) {
        sawBoostPeak = true;
      }
      if (res.capsule && res.capsule.y + res.capsule.h > mp.anchorY) {
        sawSinkBelowAnchor = true;
      }
      lastBoostBeforeClose = res.smoothKBoost;
    }
    expect(closed).toBe(true);
    expect(sawUniformCloseScale).toBe(true);
    expect(sawBoostPeak).toBe(true);
    expect(sawSinkBelowAnchor).toBe(true);
    expect(lastBoostBeforeClose).toBeLessThan(2);
    expect(mp.phase).toBe("closed");
  });
});
