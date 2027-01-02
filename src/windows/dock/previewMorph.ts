import type { GlassCapsule } from "../../engine/LiquidGlassCanvas";

export interface PreviewRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PreviewMorphState {
  x: number;
  y: number;
  w: number;
  h: number;
  r: number;
  vx: number;
  vy: number;
  vw: number;
  vh: number;
  vr: number;
  phase: "closed" | "opening" | "morphing" | "closing";
  enterAlpha: number;
  exitAlpha: number;
  pW: number;
  vW: number;
  pY: number;
  vY: number;
  contentAlpha: number;
  morphElapsed: number;
  fromX: number;
  fromY: number;
  anchorX: number;
  anchorY: number;
  closeStartW: number;
  closeStartH: number;
  closeStartCenterX: number;
  closeStartBottomY: number;
  lastItemId: string | null;
  lastSeq: number;
}

export interface PreviewMorphStepResult {
  capsule: GlassCapsule | null;
  smoothKBoost: number;
  activeTransform: string;
  activeOpacity: number;
  activePointerEvents: "auto" | "none";
  exitTransform: string;
  exitOpacity: number;
  settled: boolean;
  closedComplete: boolean;
  clearExiting: boolean;
}

const PREVIEW_TARGET_RADIUS = 18;
const OPEN_START_W = 54;
const OPEN_START_H = 32;
const CLOSE_END_W = 28;
const CLOSE_END_H = 14;
const CLOSE_SINK_PX = 18;

export function createInitialPreviewMorph(): PreviewMorphState {
  return {
    x: 0,
    y: 0,
    w: 0,
    h: 0,
    r: PREVIEW_TARGET_RADIUS,
    vx: 0,
    vy: 0,
    vw: 0,
    vh: 0,
    vr: 0,
    phase: "closed",
    enterAlpha: 0,
    exitAlpha: 0,
    pW: 0,
    vW: 0,
    pY: 0,
    vY: 0,
    contentAlpha: 0,
    morphElapsed: 0,
    fromX: 0,
    fromY: 0,
    anchorX: 0,
    anchorY: 0,
    closeStartW: OPEN_START_W,
    closeStartH: OPEN_START_H,
    closeStartCenterX: 0,
    closeStartBottomY: 0,
    lastItemId: null,
    lastSeq: 0,
  };
}

export function beginPreviewMorphTransition(
  mp: PreviewMorphState,
  targetGeom: PreviewRect,
  anchorX: number,
  anchorY: number,
  itemId: string,
  seq: number
): void {
  const prevItemId = mp.lastItemId;
  const isAlreadyVisible =
    (mp.phase === "opening" || mp.phase === "morphing") && mp.w > 24 && mp.h > 24;
  const isMidClose = mp.phase === "closing" && mp.w > 24 && mp.h > 24;

  mp.anchorX = anchorX;
  mp.anchorY = anchorY;
  mp.lastItemId = itemId;
  mp.lastSeq = seq;

  if (isAlreadyVisible || isMidClose) {
    const switchingApps = prevItemId !== itemId;
    mp.phase = "morphing";
    mp.fromX = mp.x + mp.w * 0.5;
    mp.fromY = mp.y + mp.h * 0.5;
    mp.morphElapsed = 0;
    if (switchingApps) {
      mp.exitAlpha = 1;
      mp.enterAlpha = 0;
    } else {
      mp.exitAlpha = 0;
      mp.enterAlpha = Math.max(mp.enterAlpha, mp.contentAlpha, 0.85);
    }
  } else {
    mp.phase = "opening";
    mp.pW = 0;
    mp.pY = 0;
    mp.vW = 2.0;
    mp.vY = 3.8;
    mp.contentAlpha = 0;
    mp.exitAlpha = 0;
    mp.enterAlpha = 0;
    mp.morphElapsed = 0;
    mp.x = anchorX - OPEN_START_W * 0.5;
    mp.y = anchorY - OPEN_START_H;
    mp.w = OPEN_START_W;
    mp.h = OPEN_START_H;
    mp.r = PREVIEW_TARGET_RADIUS;
    mp.vx = 0;
    mp.vy = 0;
    mp.vw = 0;
    mp.vh = 0;
    mp.vr = 0;
  }
  // Suppress unused-variable warning if targetGeom is only inspected on step.
  void targetGeom;
}

export function beginPreviewClose(
  mp: PreviewMorphState,
  currentTargetGeom: PreviewRect
): void {
  if (mp.phase === "closed") {
    mp.lastItemId = null;
    return;
  }
  const hasLiveRect = mp.w > 8 && mp.h > 8;
  const startW = hasLiveRect ? mp.w : currentTargetGeom.w;
  const startH = hasLiveRect ? mp.h : currentTargetGeom.h;
  const startCenterX = hasLiveRect
    ? mp.x + mp.w * 0.5
    : currentTargetGeom.x + currentTargetGeom.w * 0.5;
  const startBottomY = hasLiveRect
    ? mp.y + mp.h
    : currentTargetGeom.y + currentTargetGeom.h;

  mp.closeStartW = Math.max(CLOSE_END_W, startW);
  mp.closeStartH = Math.max(CLOSE_END_H, startH);
  mp.closeStartCenterX = startCenterX;
  mp.closeStartBottomY = startBottomY;

  if (mp.phase === "morphing") {
    mp.contentAlpha = Math.max(mp.enterAlpha, mp.exitAlpha * 0.5);
    mp.exitAlpha = 0;
  }
  // Reset progress cleanly from the exact visual rect to avoid any mid-morph jump.
  mp.pW = 1;
  mp.pY = 1;
  mp.vW = -0.35;
  mp.vY = -0.2;
  mp.vx = 0;
  mp.vy = 0;
  mp.vw = 0;
  mp.vh = 0;
  mp.vr = 0;
  mp.lastItemId = null;
  mp.phase = "closing";
}

export function stepPreviewMorph(
  mp: PreviewMorphState,
  targetGeom: PreviewRect,
  exitingGeom: PreviewRect | null,
  dt: number,
  speed: number,
  settledFloatingK: number
): PreviewMorphStepResult {
  const safeDt = Math.max(0.001, Math.min(0.05, dt));
  const safeSpeed = Math.max(0.5, Math.min(2.0, speed));
  const subSteps = Math.max(1, Math.ceil(safeDt / 0.004));
  const h = safeDt / subSteps;
  const dampScale = Math.sqrt(safeSpeed);

  const emptyResult: PreviewMorphStepResult = {
    capsule: null,
    smoothKBoost: 0,
    activeTransform: "translate3d(0px, 0px, 0)",
    activeOpacity: 0,
    activePointerEvents: "none",
    exitTransform: "translate3d(0px, 0px, 0)",
    exitOpacity: 0,
    settled: true,
    closedComplete: false,
    clearExiting: false,
  };

  if (mp.phase === "closed") {
    return emptyResult;
  }

  let clearExiting = false;

  if (mp.phase === "morphing") {
    mp.morphElapsed += safeDt * safeSpeed;
    const stiffness = 420 * safeSpeed;
    const damping = 30 * dampScale;
    const fade = Math.exp(-damping * h);

    for (let s = 0; s < subSteps; s++) {
      mp.vx = (mp.vx + (targetGeom.x - mp.x) * stiffness * h) * fade;
      mp.vy = (mp.vy + (targetGeom.y - mp.y) * stiffness * h) * fade;
      mp.vw = (mp.vw + (targetGeom.w - mp.w) * stiffness * h) * fade;
      mp.vh = (mp.vh + (targetGeom.h - mp.h) * stiffness * h) * fade;
      mp.vr = (mp.vr + (PREVIEW_TARGET_RADIUS - mp.r) * stiffness * h) * fade;

      mp.x += mp.vx * h;
      mp.y += mp.vy * h;
      mp.w = Math.max(24, mp.w + mp.vw * h);
      mp.h = Math.max(24, mp.h + mp.vh * h);
      mp.r = Math.max(8, mp.r + mp.vr * h);
    }

    if (mp.exitAlpha > 0) {
      mp.exitAlpha = Math.max(0, mp.exitAlpha - (safeDt * safeSpeed) / 0.11);
      if (mp.exitAlpha <= 0.01) {
        mp.exitAlpha = 0;
        clearExiting = true;
      }
    }

    const toCX = targetGeom.x + targetGeom.w * 0.5;
    const toCY = targetGeom.y + targetGeom.h * 0.5;
    const curCX = mp.x + mp.w * 0.5;
    const curCY = mp.y + mp.h * 0.5;
    const startDist = Math.hypot(toCX - mp.fromX, toCY - mp.fromY);
    const distProgress =
      startDist > 8 ? 1 - Math.min(1, Math.hypot(toCX - curCX, toCY - curCY) / startDist) : 1;

    if (mp.morphElapsed >= 0.04 || distProgress >= 0.25) {
      mp.enterAlpha = Math.min(1, mp.enterAlpha + (safeDt * safeSpeed) / 0.18);
    }

    let exitTransform = "translate3d(0px, 0px, 0)";
    if (exitingGeom && mp.exitAlpha > 0.01) {
      const exitScale = 1 - (1 - mp.exitAlpha) * 0.04;
      const exitDx = (toCX - mp.fromX) * (1 - mp.exitAlpha) * 0.14;
      const exitDy = (toCY - mp.fromY) * (1 - mp.exitAlpha) * 0.08;
      const exitLeft = curCX - exitingGeom.w * exitScale * 0.5 + exitDx;
      const exitTop = curCY - exitingGeom.h * exitScale * 0.5 + exitDy;
      exitTransform = `translate3d(${exitLeft.toFixed(1)}px, ${exitTop.toFixed(1)}px, 0) scale(${exitScale.toFixed(4)})`;
    }

    const morphDone =
      Math.abs(targetGeom.x - mp.x) < 0.25 &&
      Math.abs(targetGeom.y - mp.y) < 0.25 &&
      Math.abs(targetGeom.w - mp.w) < 0.25 &&
      Math.abs(targetGeom.h - mp.h) < 0.25 &&
      Math.abs(PREVIEW_TARGET_RADIUS - mp.r) < 0.2 &&
      Math.abs(mp.vx) < 0.2 &&
      Math.abs(mp.vy) < 0.2 &&
      Math.abs(mp.vw) < 0.2 &&
      Math.abs(mp.vh) < 0.2 &&
      mp.enterAlpha >= 0.999 &&
      mp.exitAlpha <= 0.01;

    const capsule: GlassCapsule = {
      x: morphDone ? targetGeom.x : mp.x,
      y: morphDone ? targetGeom.y : mp.y,
      w: morphDone ? targetGeom.w : mp.w,
      h: morphDone ? targetGeom.h : mp.h,
      radius: morphDone ? PREVIEW_TARGET_RADIUS : mp.r,
    };

    if (morphDone) {
      mp.x = targetGeom.x;
      mp.y = targetGeom.y;
      mp.w = targetGeom.w;
      mp.h = targetGeom.h;
      mp.r = PREVIEW_TARGET_RADIUS;
      mp.vx = 0;
      mp.vy = 0;
      mp.vw = 0;
      mp.vh = 0;
      mp.vr = 0;
      mp.pW = 1;
      mp.pY = 1;
      mp.vW = 0;
      mp.vY = 0;
      mp.contentAlpha = 1;
      mp.enterAlpha = 1;
      mp.exitAlpha = 0;
      mp.phase = "opening";
      return {
        capsule,
        smoothKBoost: 0,
        activeTransform: `translate(${Math.round(targetGeom.x)}px, ${Math.round(targetGeom.y)}px)`,
        activeOpacity: 1,
        activePointerEvents: "auto",
        exitTransform,
        exitOpacity: 0,
        settled: true,
        closedComplete: false,
        clearExiting: true,
      };
    }

    const enterScale = 0.96 + 0.04 * mp.enterAlpha;
    const enterDx = (mp.fromX - toCX) * (1 - mp.enterAlpha) * 0.12;
    const enterDy = (mp.fromY - toCY) * (1 - mp.enterAlpha) * 0.08;
    const enterLeft = curCX - targetGeom.w * enterScale * 0.5 + enterDx;
    const enterTop = curCY - targetGeom.h * enterScale * 0.5 + enterDy;

    return {
      capsule,
      smoothKBoost: 0,
      activeTransform: `translate3d(${enterLeft.toFixed(1)}px, ${enterTop.toFixed(1)}px, 0) scale(${enterScale.toFixed(4)})`,
      activeOpacity: mp.enterAlpha,
      activePointerEvents: mp.enterAlpha > 0.45 ? "auto" : "none",
      exitTransform,
      exitOpacity: mp.exitAlpha,
      settled: false,
      closedComplete: false,
      clearExiting,
    };
  }

  if (mp.phase === "opening") {
    const yStiff = 390 * safeSpeed;
    const yDamp = 22 * dampScale;
    const wStiff = 340 * safeSpeed;
    const wDamp = 21 * dampScale;
    const yFade = Math.exp(-yDamp * h);
    const wFade = Math.exp(-wDamp * h);

    for (let s = 0; s < subSteps; s++) {
      mp.vY = (mp.vY + (1.0 - mp.pY) * yStiff * h) * yFade;
      mp.pY = Math.max(0, mp.pY + mp.vY * h);
      mp.vW = (mp.vW + (1.0 - mp.pW) * wStiff * h) * wFade;
      mp.pW = Math.max(0, mp.pW + mp.vW * h);
    }

    const ready = Math.min(mp.pW, mp.pY);
    if (ready > 0.42) {
      mp.contentAlpha = Math.min(1, mp.contentAlpha + safeDt * 10 * safeSpeed);
    }
  } else {
    // Liquid reabsorption close: fade smoothly with uniform scale while pinching into a droplet
    // that sinks inside the Dock pill's top edge (zero pop at completion).
    mp.contentAlpha *= Math.exp(-15 * safeSpeed * safeDt);
    if (mp.contentAlpha < 0.015) {
      mp.contentAlpha = 0;
    }
    const wFade = Math.exp(-25 * dampScale * h);
    const yFade = Math.exp(-22.5 * dampScale * h);
    for (let s = 0; s < subSteps; s++) {
      mp.vW = (mp.vW + (0.0 - mp.pW) * 340 * safeSpeed * h) * wFade;
      mp.pW = Math.max(0, mp.pW + mp.vW * h);
      mp.vY = (mp.vY + (0.0 - mp.pY) * 270 * safeSpeed * h) * yFade;
      mp.pY = Math.max(0, mp.pY + mp.vY * h);
    }

    if (mp.pW <= 0.015 && mp.pY <= 0.015) {
      mp.pW = 0;
      mp.pY = 0;
      mp.vW = 0;
      mp.vY = 0;
      mp.w = 0;
      mp.h = 0;
      mp.contentAlpha = 0;
      mp.exitAlpha = 0;
      mp.enterAlpha = 0;
      mp.phase = "closed";
      return {
        ...emptyResult,
        closedComplete: true,
        clearExiting: true,
      };
    }

    const cw = Math.max(CLOSE_END_W, CLOSE_END_W + (mp.closeStartW - CLOSE_END_W) * mp.pW);
    const ch = Math.max(CLOSE_END_H, CLOSE_END_H + (mp.closeStartH - CLOSE_END_H) * mp.pY);
    const sinkBottomY = mp.anchorY + CLOSE_SINK_PX;
    const centerX = mp.anchorX + (mp.closeStartCenterX - mp.anchorX) * Math.min(1, mp.pW);
    const bottomY = sinkBottomY + (mp.closeStartBottomY - sinkBottomY) * Math.min(1, mp.pY);
    const cx = centerX - cw * 0.5;
    const cy = bottomY - ch;
    const dropFactor = 1 - Math.min(1, Math.min(mp.pW, mp.pY));
    const maxRadius = Math.min(cw, ch) * 0.5;
    const cr = Math.max(
      6,
      Math.min(maxRadius, PREVIEW_TARGET_RADIUS + (maxRadius - PREVIEW_TARGET_RADIUS) * dropFactor)
    );

    mp.x = cx;
    mp.y = cy;
    mp.w = cw;
    mp.h = ch;
    mp.r = cr;
    mp.vx = 0;
    mp.vy = 0;
    mp.vw = 0;
    mp.vh = 0;
    mp.vr = 0;

    // Bell-shaped metaball neck boost: peaks while crossing the Dock edge, tapers smoothly to 0
    // so removing the capsule leaves zero edge jitter on the Dock pill.
    const yClamped = Math.max(0, Math.min(1, mp.pY));
    const bell = yClamped > 0 && yClamped < 0.85 ? Math.sin((yClamped / 0.85) * Math.PI) : 0;
    const smoothKBoost = 24.0 * bell;

    const closeScale = 0.9 + 0.1 * mp.contentAlpha;
    const cardDriftY = (1 - mp.contentAlpha) * 10;
    const cardLeft = centerX - targetGeom.w * closeScale * 0.5;
    const cardTop = bottomY - targetGeom.h * closeScale + cardDriftY;

    void settledFloatingK;

    return {
      capsule: { x: cx, y: cy, w: cw, h: ch, radius: cr },
      smoothKBoost,
      activeTransform: `translate3d(${cardLeft.toFixed(1)}px, ${cardTop.toFixed(1)}px, 0) scale(${closeScale.toFixed(4)})`,
      activeOpacity: mp.contentAlpha,
      activePointerEvents: "none",
      exitTransform: "translate3d(0px, 0px, 0)",
      exitOpacity: 0,
      settled: false,
      closedComplete: false,
      clearExiting,
    };
  }

  const cw = Math.max(24, OPEN_START_W + (targetGeom.w - OPEN_START_W) * mp.pW);
  const ch = Math.max(24, OPEN_START_H + (targetGeom.h - OPEN_START_H) * mp.pY);
  const posXProgress = Math.min(1.03, Math.max(0, mp.pW));
  const posYProgress = Math.min(1.04, Math.max(0, mp.pY));
  const centerX = mp.anchorX + (targetGeom.x + targetGeom.w * 0.5 - mp.anchorX) * posXProgress;
  const bottomY = mp.anchorY + (targetGeom.y + targetGeom.h - mp.anchorY) * posYProgress;
  const cx = centerX - cw * 0.5;
  const cy = bottomY - ch;
  const fusionProgress = Math.min(1, Math.max(0, Math.min(mp.pW, mp.pY)));
  const cr = 16 + (PREVIEW_TARGET_RADIUS - 16) * fusionProgress;
  const sx = cw / Math.max(1, targetGeom.w);
  const sy = ch / Math.max(1, targetGeom.h);

  mp.x = cx;
  mp.y = cy;
  mp.w = cw;
  mp.h = ch;
  mp.r = cr;
  mp.vx = 0;
  mp.vy = 0;
  mp.vw = 0;
  mp.vh = 0;
  mp.vr = 0;

  const smoothKBoost =
    fusionProgress < 0.78 ? 18.0 * (1.0 - fusionProgress / 0.78) : 0;

  const isSettled =
    mp.phase === "opening" &&
    Math.abs(1.0 - mp.pW) < 0.0015 &&
    Math.abs(1.0 - mp.pY) < 0.0015 &&
    Math.abs(mp.vW) < 0.015 &&
    Math.abs(mp.vY) < 0.015 &&
    mp.contentAlpha >= 0.999;

  if (isSettled) {
    mp.pW = 1;
    mp.pY = 1;
    mp.vW = 0;
    mp.vY = 0;
    mp.contentAlpha = 1;
    mp.enterAlpha = 1;
    mp.x = targetGeom.x;
    mp.y = targetGeom.y;
    mp.w = targetGeom.w;
    mp.h = targetGeom.h;
    mp.r = PREVIEW_TARGET_RADIUS;
  }

  const capsule: GlassCapsule | null = isSettled
    ? {
        x: targetGeom.x,
        y: targetGeom.y,
        w: targetGeom.w,
        h: targetGeom.h,
        radius: PREVIEW_TARGET_RADIUS,
      }
    : mp.pW > 0.015 || mp.pY > 0.015
    ? { x: cx, y: cy, w: cw, h: ch, radius: cr }
    : null;

  void settledFloatingK;

  return {
    capsule,
    smoothKBoost,
    activeTransform: isSettled
      ? `translate(${Math.round(targetGeom.x)}px, ${Math.round(targetGeom.y)}px)`
      : `translate3d(${cx.toFixed(1)}px, ${cy.toFixed(1)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`,
    activeOpacity: mp.contentAlpha,
    activePointerEvents: mp.phase === "opening" && mp.contentAlpha > 0.45 ? "auto" : "none",
    exitTransform: "translate3d(0px, 0px, 0)",
    exitOpacity: 0,
    settled: isSettled,
    closedComplete: false,
    clearExiting,
  };
}
