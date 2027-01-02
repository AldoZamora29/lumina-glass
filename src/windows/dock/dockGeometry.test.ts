import { describe, expect, it } from "vitest";
import {
  PREVIEW_CARD_GAP,
  PREVIEW_CARD_W,
  PREVIEW_POPOVER_H,
  PREVIEW_POPOVER_PAD,
  computeMenuHeight,
  computePreviewPopoverGeom,
  computeStackPopoverGeom,
  computeTrayMenuHeight,
  type ActiveStackState,
  type BackgroundAppDto,
  type DockItemDto,
  type PreviewPopoverState,
} from "./types";

function makeDockItem(overrides: Partial<DockItemDto> = {}): DockItemDto {
  return {
    id: "app-test",
    name: "Test",
    exePath: "C:\\test.exe",
    iconDataUrl: null,
    pinned: false,
    running: false,
    active: false,
    minimized: false,
    windowCount: 0,
    hwnds: [],
    ...overrides,
  };
}

function makeBgApp(overrides: Partial<BackgroundAppDto> = {}): BackgroundAppDto {
  return {
    id: "bg-1",
    name: "BG",
    tooltip: "",
    exePath: "C:\\bg.exe",
    iconDataUrl: null,
    pids: [],
    hwnds: [],
    hasVisibleWindow: false,
    isTrayRegistered: true,
    elevated: false,
    isSelf: false,
    ...overrides,
  };
}

describe("Dock geometry & menu helpers", () => {
  it("computes multi-card preview popover geometry and clamps to viewport edges", () => {
    const pv: PreviewPopoverState = {
      item: makeDockItem(),
      centerX: 500,
      anchorY: 580,
      previews: [
        { hwnd: 1, title: "One", minimized: false, active: true },
        { hwnd: 2, title: "Two", minimized: false, active: false },
      ],
    };
    const g = computePreviewPopoverGeom(pv, 980);
    expect(g.w).toBe(PREVIEW_POPOVER_PAD * 2 + 2 * PREVIEW_CARD_W + PREVIEW_CARD_GAP);
    expect(g.h).toBe(PREVIEW_POPOVER_H);
    expect(g.x).toBe(Math.round(500 - g.w * 0.5));
    expect(g.y).toBe(580 - g.h - 12);

    const clampedLeft = computePreviewPopoverGeom({ ...pv, centerX: 0 }, 980);
    expect(clampedLeft.x).toBe(12);

    const clampedRight = computePreviewPopoverGeom({ ...pv, centerX: 2000 }, 980);
    expect(clampedRight.x).toBe(980 - g.w - 12);

    const clampedWidth = computePreviewPopoverGeom(
      {
        ...pv,
        previews: Array.from({ length: 6 }, (_, i) => ({
          hwnd: i,
          title: `W${i}`,
          minimized: false,
          active: false,
        })),
      },
      600
    );
    expect(clampedWidth.w).toBe(576);
  });

  it("computes stack popover geometry for grid and list modes with clamping", () => {
    const gridStack: ActiveStackState = {
      stack: { id: "s1", name: "Docs", path: "C:\\Docs", viewMode: "grid" },
      centerX: 400,
      anchorY: 580,
    };
    const gridGeom = computeStackPopoverGeom(gridStack, 5, 980);
    expect(gridGeom.w).toBe(376);
    expect(gridGeom.h).toBe(58 + 2 * 86);

    const gridLarge = computeStackPopoverGeom(gridStack, 40, 980);
    expect(gridLarge.h).toBe(344);

    const listStack: ActiveStackState = {
      ...gridStack,
      stack: { ...gridStack.stack, viewMode: "list" },
    };
    const listGeom = computeStackPopoverGeom(listStack, 3, 980);
    expect(listGeom.w).toBe(308);
    expect(listGeom.h).toBe(56 + 3 * 42);

    const listEmpty = computeStackPopoverGeom(listStack, 0, 980);
    expect(listEmpty.h).toBe(146);
  });

  it("computes tray menu height for self, exePath, and no-exePath entries", () => {
    expect(computeTrayMenuHeight(makeBgApp({ isSelf: true }))).toBe(72);
    expect(computeTrayMenuHeight(makeBgApp({ isSelf: false, exePath: "C:\\a.exe" }))).toBe(158);
    expect(computeTrayMenuHeight(makeBgApp({ isSelf: false, exePath: "" }))).toBe(128);
  });

  it("computes dock item context menu height from item flags", () => {
    expect(computeMenuHeight(makeDockItem({ exePath: "", pinned: false, running: false }))).toBe(
      14 + 2 * 28
    );
    expect(computeMenuHeight(makeDockItem({ exePath: "", pinned: true, running: false }))).toBe(
      14 + 3 * 28
    );
    expect(computeMenuHeight(makeDockItem({ exePath: "C:\\a.exe", pinned: true, running: true }))).toBe(
      14 + 5 * 28
    );
  });
});
