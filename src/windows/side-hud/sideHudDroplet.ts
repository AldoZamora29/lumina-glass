import type { GlassCapsule } from "../../engine/LiquidGlassCanvas";

export const SIDE_HUD_WIN_W = 228;
export const SIDE_HUD_WIN_H = 310;
export const SIDE_HUD_W = 128;
export const SIDE_HUD_H = 264;
export const SIDE_HUD_RADIUS = 28;
export const SIDE_HUD_RESTING_X = 86; // 86 + 128 = 214 (14px margin inside 228px window)
export const SIDE_HUD_Y = 23; // vertically centered inside 310px window
export const SIDE_HUD_CENTER_Y = SIDE_HUD_Y + SIDE_HUD_H * 0.5; // 155
export const SIDE_HUD_RESTING_RIGHT = SIDE_HUD_RESTING_X + SIDE_HUD_W; // 214
export const SIDE_HUD_HIDDEN_X = 244;

export interface SideHudDropletState {
  pPos: number; // 0 = absorbed into right screen border, 1 = resting open
  vPos: number;
  pShape: number; // 0 = pinched droplet bead, 1 = full tall 264px sliders pill
  vShape: number;
  phase: "hidden" | "opening" | "open" | "hiding";
}

export interface SideHudDropletFrame {
  capsules: GlassCapsule[];
  smoothK: number;
  panelTransform: string;
  panelOpacity: number;
  panelTransformOrigin: string;
  settled: boolean;
  hidden: boolean;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function createSideHudDropletState(): SideHudDropletState {
  return {
    pPos: 0,
    vPos: 0,
    pShape: 0,
    vShape: 0,
    phase: "hidden",
  };
}

/**
 * Adds a brief surface-tension impulse so hiding pinches into a liquid droplet
 * before retracting into the right screen edge, and opening pours out organically.
 */
export function kickSideHudDroplet(state: SideHudDropletState, open: boolean): void {
  if (open) {
    if (state.phase === "opening" || state.phase === "open") return;
    state.phase = "opening";
    state.vPos = Math.max(state.vPos, 1.9);
    state.vShape = Math.max(state.vShape, 1.1);
  } else {
    if (state.phase === "hiding" || state.phase === "hidden") return;
    state.phase = "hiding";
    state.vShape = Math.min(state.vShape, -2.1);
    state.vPos = Math.min(state.vPos, -0.75);
  }
}

/**
 * Sub-stepped coupled spring solver for the right-edge liquid droplet sliders panel.
 * Sleeps cleanly once snapped to exact `0` (hidden) or `1` (open).
 */
export function stepSideHudDroplet(
  state: SideHudDropletState,
  open: boolean,
  dt: number,
  speed = 1,
  reducedMotion = false
): { settled: boolean; hidden: boolean } {
  const target = open ? 1 : 0;

  if (reducedMotion) {
    state.pPos = target;
    state.vPos = 0;
    state.pShape = target;
    state.vShape = 0;
    state.phase = open ? "open" : "hidden";
    return { settled: true, hidden: !open };
  }

  state.phase = open ? "opening" : "hiding";

  const safeDt = clamp(Number.isFinite(dt) ? dt : 0.016, 0.001, 0.032);
  const safeSpeed = clamp(Number.isFinite(speed) ? speed : 1, 0.6, 1.6);
  const dampScale = Math.sqrt(safeSpeed);
  const subSteps = Math.max(1, Math.ceil(safeDt / 0.004));
  const h = safeDt / subSteps;

  const posStiff = (open ? 385 : 195) * safeSpeed;
  const posDamp = (open ? 23.5 : 19.5) * dampScale;
  const shapeStiff = (open ? 315 : 290) * safeSpeed;
  const shapeDamp = (open ? 21.5 : 23.0) * dampScale;

  const posFade = Math.exp(-posDamp * h);
  const shapeFade = Math.exp(-shapeDamp * h);

  for (let i = 0; i < subSteps; i++) {
    state.vPos = (state.vPos + (target - state.pPos) * posStiff * h) * posFade;
    state.pPos = clamp(state.pPos + state.vPos * h, 0, 1.08);

    state.vShape = (state.vShape + (target - state.pShape) * shapeStiff * h) * shapeFade;
    state.pShape = clamp(state.pShape + state.vShape * h, 0, 1.08);
  }

  const posDone = Math.abs(target - state.pPos) < 0.005 && Math.abs(state.vPos) < 0.02;
  const shapeDone = Math.abs(target - state.pShape) < 0.005 && Math.abs(state.vShape) < 0.02;

  if (!open && state.pPos <= 0.012 && state.pShape <= 0.02) {
    state.pPos = 0;
    state.vPos = 0;
    state.pShape = 0;
    state.vShape = 0;
    state.phase = "hidden";
    return { settled: true, hidden: true };
  }

  if (posDone && shapeDone) {
    state.pPos = target;
    state.vPos = 0;
    state.pShape = target;
    state.vShape = 0;
    state.phase = open ? "open" : "hidden";
    return { settled: true, hidden: !open };
  }

  return { settled: false, hidden: false };
}

/**
 * Generates WebGL2 SDF capsules (main teardrop + optional right-edge meniscus bridge)
 * and matching GPU-composited DOM transform/opacity for the sliders content.
 */
export function computeSideHudDropletFrame(
  state: SideHudDropletState,
  baseSmoothK: number,
  includeLiquidMeniscus: boolean
): SideHudDropletFrame {
  const safeBaseK = clamp(Number.isFinite(baseSmoothK) ? baseSmoothK : 12, 0, 32);
  const openPos = clamp(state.pPos, 0, 1.08);
  const openShape = clamp(state.pShape, 0, 1.08);

  if (state.phase === "hidden" || (openPos <= 0.008 && openShape <= 0.008)) {
    return {
      capsules: [],
      smoothK: safeBaseK,
      panelTransform: `translate3d(${SIDE_HUD_HIDDEN_X}px, ${SIDE_HUD_Y}px, 0) scale(0.75, 0.5)`,
      panelOpacity: 0,
      panelTransformOrigin: "100% 50%",
      settled: true,
      hidden: true,
    };
  }

  if (state.phase === "open" && Math.abs(openPos - 1) < 0.002 && Math.abs(openShape - 1) < 0.002) {
    return {
      capsules: [
        {
          x: SIDE_HUD_RESTING_X,
          y: SIDE_HUD_Y,
          w: SIDE_HUD_W,
          h: SIDE_HUD_H,
          radius: SIDE_HUD_RADIUS,
        },
      ],
      smoothK: safeBaseK,
      panelTransform: `translate3d(${SIDE_HUD_RESTING_X}px, ${SIDE_HUD_Y}px, 0) scale(1, 1)`,
      panelOpacity: 1,
      panelTransformOrigin: "100% 50%",
      settled: true,
      hidden: false,
    };
  }

  // Main droplet body: pinches vertically and tapers into a rounded teardrop
  const bodyH = clamp(32 + (SIDE_HUD_H - 32) * openShape, 26, 274);
  const bodyW = clamp(
    34 + (SIDE_HUD_W - 34) * (0.42 * openShape + 0.58 * openPos),
    28,
    134
  );
  const maxR = Math.min(bodyW, bodyH) * 0.5;
  const roundness = 1 - clamp(openShape, 0, 1);
  const bodyR = clamp(maxR * roundness + SIDE_HUD_RADIUS * (1 - roundness), 4, maxR);

  // Pull right edge smoothly into and past the right screen border (x = 228)
  const clampedPos = clamp(openPos, 0, 1);
  const pullProgress = 1 - clampedPos;
  const easedPull = Math.pow(pullProgress, 1.18);
  const edgeOvershoot = openPos > 1 ? (openPos - 1) * 14 : 0;
  const targetAbsorbedRight = SIDE_HUD_WIN_W + bodyW * 0.92;
  const rightEdge =
    SIDE_HUD_RESTING_RIGHT +
    (targetAbsorbedRight - SIDE_HUD_RESTING_RIGHT) * easedPull -
    edgeOvershoot;
  const bodyX = rightEdge - bodyW;
  const bodyY = SIDE_HUD_CENTER_Y - bodyH * 0.5;

  const capsules: GlassCapsule[] = [
    {
      x: bodyX,
      y: bodyY,
      w: bodyW,
      h: bodyH,
      radius: bodyR,
    },
  ];

  let smoothK = safeBaseK;
  if (includeLiquidMeniscus && clampedPos > 0.02 && clampedPos < 0.94) {
    const bridge = Math.sin(clampedPos * Math.PI);
    const menW = 22;
    const menX = SIDE_HUD_WIN_W - 8 - 4 * bridge;
    const menH = clamp(bodyH * (0.55 + 0.45 * bridge), 22, 168);
    const menY = SIDE_HUD_CENTER_Y - menH * 0.5;
    capsules.push({
      x: menX,
      y: menY,
      w: menW,
      h: menH,
      radius: menW * 0.5,
    });
    smoothK = clamp(safeBaseK + (32 - safeBaseK) * bridge, 0, 32);
  }

  // Content fades quickly while subtly pulling rightward into the bead
  const contentGate = Math.min(clamp(openPos, 0, 1), clamp(openShape, 0, 1));
  const panelOpacity = clamp((contentGate - 0.5) / 0.4, 0, 1);
  const scaleX = 0.84 + 0.16 * clamp(openPos, 0, 1.04);
  const scaleY = 0.7 + 0.3 * clamp(openShape, 0, 1.04);
  const panelX = bodyX + bodyW - SIDE_HUD_W;
  const panelTransform = `translate3d(${panelX.toFixed(2)}px, ${SIDE_HUD_Y}px, 0) scale(${scaleX.toFixed(4)}, ${scaleY.toFixed(4)})`;

  return {
    capsules,
    smoothK,
    panelTransform,
    panelOpacity,
    panelTransformOrigin: "100% 50%",
    settled: false,
    hidden: false,
  };
}
