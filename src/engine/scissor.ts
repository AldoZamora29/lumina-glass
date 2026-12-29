import type { GlassCapsule } from "./LiquidGlassCanvas";

export interface ScissorRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Computes a conservative WebGL scissor rectangle (bottom-left pixel origin) that tightly
 * wraps all active glass capsules plus generous padding for ambient shadows, fillets,
 * dock hover bulge, music-reactive contour waves, and smooth-min metaball blending.
 *
 * Returns `null` if no valid scissor area overlaps the framebuffer.
 */
export function computeCapsulesScissorRect(
  caps: GlassCapsule[],
  count: number,
  physW: number,
  physH: number,
  dpr: number,
  dockBulge?: [number, number, number, number],
  musicReactive?: [number, number, number, number],
  smoothK?: number
): ScissorRect | null {
  const n = Math.min(4, Math.max(0, count));
  if (n === 0 || physW <= 0 || physH <= 0 || !Number.isFinite(dpr) || dpr <= 0) {
    return null;
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let anyValid = false;

  for (let i = 0; i < n; i++) {
    const c = caps[i];
    if (!c || c.w <= 0.5 || c.h <= 0.5) continue;
    const fillet = Math.max(0, c.topFillet ?? 0, c.bottomFillet ?? 0);
    minX = Math.min(minX, c.x - fillet);
    minY = Math.min(minY, c.y);
    maxX = Math.max(maxX, c.x + c.w + fillet);
    maxY = Math.max(maxY, c.y + c.h);
    anyValid = true;
  }

  if (!anyValid) return null;

  const extraMusic =
    musicReactive && musicReactive[3] > 0.001 ? 12 : 0;
  const extraBulge =
    dockBulge && dockBulge[2] > 0.25 ? Math.ceil(dockBulge[2]) + 10 : 0;
  const extraSmooth = Math.ceil(Math.max(0, smoothK ?? 0) * 0.35);

  const padX = 48 + extraMusic + extraSmooth;
  const padTop = 48 + extraBulge + extraMusic + extraSmooth;
  const padBottom = 56 + extraMusic + extraSmooth;

  const leftPx = Math.max(0, Math.floor((minX - padX) * dpr));
  const topPx = Math.max(0, Math.floor((minY - padTop) * dpr));
  const rightPx = Math.min(physW, Math.ceil((maxX + padX) * dpr));
  const bottomPx = Math.min(physH, Math.ceil((maxY + padBottom) * dpr));

  const sw = rightPx - leftPx;
  const sh = bottomPx - topPx;
  if (sw <= 0 || sh <= 0) return null;

  // Convert top-left DOM pixels to WebGL bottom-left origin.
  const sy = physH - bottomPx;
  return { x: leftPx, y: sy, w: sw, h: sh };
}
