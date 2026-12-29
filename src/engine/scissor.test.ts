import { describe, expect, it } from "vitest";
import type { GlassCapsule } from "./LiquidGlassCanvas";
import { computeCapsulesScissorRect } from "./scissor";

describe("computeCapsulesScissorRect", () => {
  it("converts top-left logical capsule bounds to bottom-left WebGL scissor pixels", () => {
    const caps: GlassCapsule[] = [{ x: 150, y: 10, w: 220, h: 36, radius: 18 }];
    // dpr = 1.0, padX = 48, padTop = 48, padBottom = 56
    // left = 102, right = 418 -> w = 316
    // top = max(0, 10 - 48) = 0, bottom = min(340, 10 + 36 + 56) = 102 -> h = 102, sy = 340 - 102 = 238
    const rect = computeCapsulesScissorRect(caps, 1, 520, 340, 1.0);
    expect(rect).toEqual({ x: 102, y: 238, w: 316, h: 102 });
  });

  it("includes fillets, dock bulge, music waves, smoothK, and HiDPI scaling", () => {
    const caps: GlassCapsule[] = [
      { x: 200, y: 500, w: 400, h: 64, radius: 22, bottomFillet: 12 },
    ];
    const rect = computeCapsulesScissorRect(
      caps,
      1,
      1470,
      972,
      1.5,
      [400, 120, 24, 18],
      [0.5, 0.4, 1.0, 1.0],
      12
    );
    expect(rect).not.toBeNull();
    // extraMusic = 12, extraBulge = 34, extraSmooth = ceil(4.2) = 5
    // padX = 65 -> minX = 188 - 65 = 123 -> 184.5 -> floor 184
    // padTop = 48 + 34 + 12 + 5 = 99 -> minY = 500 - 99 = 401 -> floor 601
    // bottom = min(972, ceil((564 + 73) * 1.5)) = min(972, 956) = 956
    expect(rect!.x).toBe(184);
    expect(rect!.y).toBe(972 - 956);
    expect(rect!.h).toBe(956 - 601);
  });

  it("unions multiple capsules and returns null when empty", () => {
    expect(computeCapsulesScissorRect([], 0, 520, 340, 1)).toBeNull();
    const caps: GlassCapsule[] = [
      { x: 150, y: 6, w: 220, h: 36, radius: 18 },
      { x: 86, y: 50, w: 348, h: 64, radius: 16 },
    ];
    const rect = computeCapsulesScissorRect(caps, 2, 520, 340, 1.0);
    expect(rect).not.toBeNull();
    expect(rect!.x).toBe(86 - 48);
    expect(rect!.w).toBe(348 + 96);
    expect(rect!.h).toBe(64 + 50 + 56);
  });
});
