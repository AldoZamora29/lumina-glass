import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, type MutableRefObject } from "react";
import type { PerformanceMode } from "../shared/settings";
import { computeCapsulesScissorRect } from "./scissor";
import { FULLSCREEN_VERT, KAWASE_FRAG, LIQUID_GLASS_FRAG } from "./shaders";

export interface GlassCapsule {
  x: number;
  y: number;
  w: number;
  h: number;
  radius: number;
  topFillet?: number;
  bottomFillet?: number;
}

export interface GlassOptics {
  blur: number;           // 0.1..2.8 (default 1.35)
  refraction: number;     // 0.0..2.0 (default 1.15)
  chromatic: number;      // 0.0..2.0 (default 1.05)
  tintAlpha: number;      // 0.25..0.85 (default 0.58)
  rimStrength: number;    // 0.0..2.0 (default 1.05)
  smoothK: number;        // 0..32 (default 12)
  saturation: number;     // 0.5..2.0 (default 1.18)
  shadowStrength: number; // 0.0..1.5 (default 1.0)
  tintHex: string;        // "#0e1016"
}

export const DEFAULT_OPTICS: GlassOptics = {
  blur: 1.35,
  refraction: 1.15,
  chromatic: 1.05,
  tintAlpha: 0.58,
  rimStrength: 1.05,
  smoothK: 12,
  saturation: 1.18,
  shadowStrength: 1.0,
  tintHex: "#0e1016",
};

export interface OpticsPreset {
  id: string;
  name: string;
  desc: string;
  optics: GlassOptics;
}

export const OPTICS_PRESETS: OpticsPreset[] = [
  {
    id: "obsidian",
    name: "Obsidian Liquid",
    desc: "Equilibrio oscuro con refracción profunda",
    optics: { ...DEFAULT_OPTICS },
  },
  {
    id: "crystal",
    name: "Cristal Puro",
    desc: "Ultra nítido con tinte ligero y borde vítreo",
    optics: {
      blur: 0.35,
      refraction: 1.35,
      chromatic: 0.85,
      tintAlpha: 0.32,
      rimStrength: 1.35,
      smoothK: 12,
      saturation: 1.28,
      shadowStrength: 0.9,
      tintHex: "#101622",
    },
  },
  {
    id: "frosted",
    name: "Apple Frosted",
    desc: "Esmerilado suave con difusión amplia",
    optics: {
      blur: 2.15,
      refraction: 0.75,
      chromatic: 0.45,
      tintAlpha: 0.62,
      rimStrength: 0.9,
      smoothK: 16,
      saturation: 1.32,
      shadowStrength: 1.05,
      tintHex: "#161b26",
    },
  },
  {
    id: "prism",
    name: "Neón Prismático",
    desc: "Alta dispersión RGB y brillo especular intenso",
    optics: {
      blur: 1.1,
      refraction: 1.65,
      chromatic: 1.85,
      tintAlpha: 0.46,
      rimStrength: 1.65,
      smoothK: 14,
      saturation: 1.48,
      shadowStrength: 1.15,
      tintHex: "#0c1324",
    },
  },
  {
    id: "minimal",
    name: "Mate Minimal",
    desc: "Sobrio, opaco y sin aberración cromática",
    optics: {
      blur: 1.6,
      refraction: 0.25,
      chromatic: 0,
      tintAlpha: 0.78,
      rimStrength: 0.45,
      smoothK: 8,
      saturation: 0.95,
      shadowStrength: 0.75,
      tintHex: "#101116",
    },
  },
];

export function hexToRgb01(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    return [r, g, b];
  }
  return [0.055, 0.063, 0.088];
}

export const OPTICS_STORAGE_KEY = "lumina-glass-optics-v1";

export function sanitizeOptics(parsed?: Partial<GlassOptics> | null): GlassOptics {
  if (!parsed || typeof parsed !== "object") return { ...DEFAULT_OPTICS };
  return {
    blur:
      typeof parsed.blur === "number" && Number.isFinite(parsed.blur)
        ? Math.max(0.1, Math.min(2.8, parsed.blur))
        : DEFAULT_OPTICS.blur,
    refraction:
      typeof parsed.refraction === "number" && Number.isFinite(parsed.refraction)
        ? Math.max(0, Math.min(2, parsed.refraction))
        : DEFAULT_OPTICS.refraction,
    chromatic:
      typeof parsed.chromatic === "number" && Number.isFinite(parsed.chromatic)
        ? Math.max(0, Math.min(2, parsed.chromatic))
        : DEFAULT_OPTICS.chromatic,
    tintAlpha:
      typeof parsed.tintAlpha === "number" && Number.isFinite(parsed.tintAlpha)
        ? Math.max(0.25, Math.min(0.85, parsed.tintAlpha))
        : DEFAULT_OPTICS.tintAlpha,
    rimStrength:
      typeof parsed.rimStrength === "number" && Number.isFinite(parsed.rimStrength)
        ? Math.max(0, Math.min(2, parsed.rimStrength))
        : DEFAULT_OPTICS.rimStrength,
    smoothK:
      typeof parsed.smoothK === "number" && Number.isFinite(parsed.smoothK)
        ? Math.max(0, Math.min(32, parsed.smoothK))
        : DEFAULT_OPTICS.smoothK,
    saturation:
      typeof parsed.saturation === "number" && Number.isFinite(parsed.saturation)
        ? Math.max(0.5, Math.min(2.0, parsed.saturation))
        : DEFAULT_OPTICS.saturation,
    shadowStrength:
      typeof parsed.shadowStrength === "number" && Number.isFinite(parsed.shadowStrength)
        ? Math.max(0, Math.min(1.5, parsed.shadowStrength))
        : DEFAULT_OPTICS.shadowStrength,
    tintHex:
      typeof parsed.tintHex === "string" && /^#[0-9a-fA-F]{6}$/.test(parsed.tintHex)
        ? parsed.tintHex
        : DEFAULT_OPTICS.tintHex,
  };
}

export function loadSavedOptics(): GlassOptics {
  try {
    const raw = window.localStorage.getItem(OPTICS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_OPTICS };
    const parsed = JSON.parse(raw) as Partial<GlassOptics>;
    return sanitizeOptics(parsed);
  } catch {
    return { ...DEFAULT_OPTICS };
  }
}

export function saveOptics(optics: GlassOptics): void {
  try {
    window.localStorage.setItem(OPTICS_STORAGE_KEY, JSON.stringify(optics));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function applyOpticsFromSettings(saved?: GlassOptics | null): GlassOptics {
  if (saved) {
    const resolved = sanitizeOptics(saved);
    saveOptics(resolved);
    return resolved;
  }
  return loadSavedOptics();
}

export interface FrameTelemetry {
  seq: number;
  avgLuma: number;
  texWidth: number;
  texHeight: number;
}

export interface LiquidGlassCanvasProps {
  windowId: string;
  active: boolean;
  capsulesRef: MutableRefObject<GlassCapsule[]>;
  opticsRef: MutableRefObject<GlassOptics>;
  dockBulgeRef?: MutableRefObject<[number, number, number, number]>;
  musicReactiveRef?: MutableRefObject<[number, number, number, number]>;
  musicBandsRef?: MutableRefObject<[number, number, number, number]>;
  adaptiveTintRef?: MutableRefObject<[number, number, number, number]>;
  notifPulseRef?: MutableRefObject<[number, number, number, number, number]>;
  onTelemetry?: (t: FrameTelemetry) => void;
  powerSaver?: boolean;
  performanceMode?: PerformanceMode;
  animatingRef?: MutableRefObject<boolean>;
  requestRenderRef?: MutableRefObject<(() => void) | null>;
}

const dominantColorCache = new Map<string, [number, number, number]>();
const DOMINANT_COLOR_CACHE_MAX = 24;

export async function extractDominantColor(
  dataUrl: string
): Promise<[number, number, number] | null> {
  if (!dataUrl) return null;
  const cached = dominantColorCache.get(dataUrl);
  if (cached) return cached;

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.crossOrigin = "anonymous";
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Image load failed"));
      el.src = dataUrl;
    });

    const size = 16;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;

    ctx.drawImage(img, 0, 0, size, size);
    const { data } = ctx.getImageData(0, 0, size, size);

    let vibR = 0;
    let vibG = 0;
    let vibB = 0;
    let vibWeight = 0;

    let avgR = 0;
    let avgG = 0;
    let avgB = 0;
    let avgCount = 0;

    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3];
      if (a < 128) continue;
      const r = data[i] / 255;
      const g = data[i + 1] / 255;
      const b = data[i + 2] / 255;

      avgR += r;
      avgG += g;
      avgB += b;
      avgCount += 1;

      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const sat = max === 0 ? 0 : (max - min) / max;
      if (sat > 0.18 && max > 0.12 && max < 0.96) {
        const w = 0.5 + sat;
        vibR += r * w;
        vibG += g * w;
        vibB += b * w;
        vibWeight += w;
      }
    }

    let result: [number, number, number] | null = null;
    if (vibWeight > 0) {
      result = [vibR / vibWeight, vibG / vibWeight, vibB / vibWeight];
    } else if (avgCount > 0) {
      result = [avgR / avgCount, avgG / avgCount, avgB / avgCount];
    }

    if (result) {
      if (dominantColorCache.size >= DOMINANT_COLOR_CACHE_MAX) {
        const oldestKey = dominantColorCache.keys().next().value;
        if (oldestKey !== undefined) {
          dominantColorCache.delete(oldestKey);
        }
      }
      dominantColorCache.set(dataUrl, result);
    }
    return result;
  } catch {
    return null;
  }
}

const EMPTY_PIXEL = new Uint8Array(4);
const VRAM_RELEASE_GRACE_MS = 3000;

function computeCapsuleFingerprint(
  caps: GlassCapsule[],
  count: number,
  bulge?: [number, number, number, number],
  music?: [number, number, number, number],
  musicBands?: [number, number, number, number],
  adaptiveTint?: [number, number, number, number],
  notifPulse?: [number, number, number, number, number]
): string {
  let fp = count === 0 ? "0" : String(count);
  for (let i = 0; i < count; i++) {
    const c = caps[i];
    fp += `|${Math.round(c.x * 20)},${Math.round(c.y * 20)},${Math.round(c.w * 20)},${Math.round(c.h * 20)},${Math.round(c.radius * 20)},${Math.round((c.topFillet ?? 0) * 20)},${Math.round((c.bottomFillet ?? 0) * 20)}`;
  }
  if (bulge && (bulge[2] > 0.05 || bulge[1] > 0.05)) {
    fp += `|B:${Math.round(bulge[0] * 10)},${Math.round(bulge[1] * 10)},${Math.round(bulge[2] * 10)},${Math.round(bulge[3] * 10)}`;
  }
  const hasMusicReactive =
    Boolean(music && music[3] > 0.001 && (music[0] > 0.002 || music[1] > 0.002));
  const hasMusicBands =
    Boolean(
      music &&
        music[3] > 0.001 &&
        musicBands &&
        (musicBands[0] > 0.002 ||
          musicBands[1] > 0.002 ||
          musicBands[2] > 0.002 ||
          musicBands[3] > 0.002)
    );
  if (hasMusicReactive && music) {
    fp += `|M:${Math.round(music[0] * 100)},${Math.round(music[1] * 100)},${Math.round(music[2] * 50)},${Math.round(music[3] * 100)}`;
  }
  if (hasMusicBands && musicBands) {
    fp += `|MB:${Math.round(musicBands[0] * 100)},${Math.round(musicBands[1] * 100)},${Math.round(musicBands[2] * 100)},${Math.round(musicBands[3] * 100)}`;
  }
  if (adaptiveTint && Math.abs(adaptiveTint[3]) > 0.001) {
    fp += `|AT:${Math.round(adaptiveTint[0] * 100)},${Math.round(adaptiveTint[1] * 100)},${Math.round(adaptiveTint[2] * 100)},${Math.round(adaptiveTint[3] * 100)}`;
  }
  if (notifPulse && notifPulse[3] > 0.002) {
    fp += `|NP:${Math.round(notifPulse[0] * 100)},${Math.round(notifPulse[1] * 100)},${Math.round(notifPulse[2] * 100)},${Math.round(notifPulse[3] * 100)},${Math.round(notifPulse[4] * 100)}`;
  }
  return fp;
}

function computeOpticsFingerprint(o: GlassOptics): string {
  return `${o.blur.toFixed(3)}|${o.refraction.toFixed(3)}|${o.chromatic.toFixed(3)}|${o.tintAlpha.toFixed(3)}|${o.rimStrength.toFixed(3)}|${o.smoothK.toFixed(2)}|${(o.saturation ?? DEFAULT_OPTICS.saturation).toFixed(3)}|${(o.shadowStrength ?? DEFAULT_OPTICS.shadowStrength).toFixed(3)}|${o.tintHex ?? DEFAULT_OPTICS.tintHex}`;
}

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)!;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error(`Shader compile error: ${log}`);
  }
  return sh;
}

function createProgram(gl: WebGL2RenderingContext, vertSrc: string, fragSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  const prog = gl.createProgram()!;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog);
    gl.deleteProgram(prog);
    throw new Error(`Program link error: ${log}`);
  }
  return prog;
}

export function LiquidGlassCanvas({
  windowId,
  active,
  capsulesRef,
  opticsRef,
  dockBulgeRef,
  musicReactiveRef,
  musicBandsRef,
  adaptiveTintRef,
  notifPulseRef,
  onTelemetry,
  powerSaver = false,
  performanceMode = "full",
  animatingRef,
  requestRenderRef,
}: LiquidGlassCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const dockBulgePropRef = useRef<MutableRefObject<[number, number, number, number]> | undefined>(
    dockBulgeRef
  );
  dockBulgePropRef.current = dockBulgeRef;
  const musicReactivePropRef = useRef<MutableRefObject<[number, number, number, number]> | undefined>(
    musicReactiveRef
  );
  musicReactivePropRef.current = musicReactiveRef;
  const musicBandsPropRef = useRef<MutableRefObject<[number, number, number, number]> | undefined>(
    musicBandsRef
  );
  musicBandsPropRef.current = musicBandsRef;
  const adaptiveTintPropRef = useRef<MutableRefObject<[number, number, number, number]> | undefined>(
    adaptiveTintRef
  );
  adaptiveTintPropRef.current = adaptiveTintRef;
  const notifPulsePropRef = useRef<
    MutableRefObject<[number, number, number, number, number]> | undefined
  >(notifPulseRef);
  notifPulsePropRef.current = notifPulseRef;
  const telemetryRef = useRef(onTelemetry);
  telemetryRef.current = onTelemetry;
  const powerSaverRef = useRef(Boolean(powerSaver) || performanceMode === "eco");
  powerSaverRef.current = Boolean(powerSaver) || performanceMode === "eco";
  const perfModeRef = useRef<PerformanceMode>(performanceMode);
  perfModeRef.current = performanceMode;
  const animatingPropRef = useRef<MutableRefObject<boolean> | undefined>(animatingRef);
  animatingPropRef.current = animatingRef;
  const wakeLoopRef = useRef<(() => void) | null>(null);
  const powerSaverChangedRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    wakeLoopRef.current?.();
  }, [active, capsulesRef]);

  useEffect(() => {
    powerSaverChangedRef.current?.();
  }, [powerSaver, performanceMode]);

  useEffect(() => {
    if (!requestRenderRef) return;
    requestRenderRef.current = () => {
      wakeLoopRef.current?.();
    };
    return () => {
      requestRenderRef.current = null;
    };
  }, [requestRenderRef]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const gl = canvas.getContext("webgl2", {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      powerPreference: "low-power",
    });
    if (!gl) return;

    interface GlResources {
      vao: WebGLVertexArrayObject | null;
      kawaseProg: WebGLProgram;
      glassProg: WebGLProgram;
      rawTex: WebGLTexture;
      fboTexA: WebGLTexture;
      fboTexB: WebGLTexture;
      fboA: WebGLFramebuffer;
      fboB: WebGLFramebuffer;
      kTex: WebGLUniformLocation | null;
      kTexel: WebGLUniformLocation | null;
      kOffset: WebGLUniformLocation | null;
      kFirst: WebGLUniformLocation | null;
      gRawTex: WebGLUniformLocation | null;
      gBlurTex: WebGLUniformLocation | null;
      gRes: WebGLUniformLocation | null;
      gDpr: WebGLUniformLocation | null;
      gLuma: WebGLUniformLocation | null;
      gHasFrame: WebGLUniformLocation | null;
      gRoiRect: WebGLUniformLocation | null;
      gRects: WebGLUniformLocation | null;
      gRadii: WebGLUniformLocation | null;
      gTopFillets: WebGLUniformLocation | null;
      gBottomFillets: WebGLUniformLocation | null;
      gDockBulge: WebGLUniformLocation | null;
      gMusicReactive: WebGLUniformLocation | null;
      gMusicBands: WebGLUniformLocation | null;
      gAdaptiveTint: WebGLUniformLocation | null;
      gNotifPulse: WebGLUniformLocation | null;
      gNotifPhase: WebGLUniformLocation | null;
      gRectCount: WebGLUniformLocation | null;
      gSmoothK: WebGLUniformLocation | null;
      gBlur: WebGLUniformLocation | null;
      gRefraction: WebGLUniformLocation | null;
      gChromatic: WebGLUniformLocation | null;
      gTintAlpha: WebGLUniformLocation | null;
      gRim: WebGLUniformLocation | null;
      gSaturation: WebGLUniformLocation | null;
      gShadowStrength: WebGLUniformLocation | null;
      gTintColor: WebGLUniformLocation | null;
    }

    const createTex = (): WebGLTexture | null => {
      const tex = gl.createTexture();
      if (!tex) return null;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return tex;
    };

    const initResources = (): GlResources | null => {
      let vao: WebGLVertexArrayObject | null = null;
      let kawaseProg: WebGLProgram | null = null;
      let glassProg: WebGLProgram | null = null;
      let rawTex: WebGLTexture | null = null;
      let fboTexA: WebGLTexture | null = null;
      let fboTexB: WebGLTexture | null = null;
      let fboA: WebGLFramebuffer | null = null;
      let fboB: WebGLFramebuffer | null = null;

      try {
        vao = gl.createVertexArray();
        gl.bindVertexArray(vao);

        kawaseProg = createProgram(gl, FULLSCREEN_VERT, KAWASE_FRAG);
        glassProg = createProgram(gl, FULLSCREEN_VERT, LIQUID_GLASS_FRAG);

        rawTex = createTex();
        fboTexA = createTex();
        fboTexB = createTex();
        fboA = gl.createFramebuffer();
        fboB = gl.createFramebuffer();

        if (!rawTex || !fboTexA || !fboTexB || !fboA || !fboB) {
          throw new Error("Failed to allocate WebGL2 textures or framebuffers");
        }

        return {
          vao,
          kawaseProg,
          glassProg,
          rawTex,
          fboTexA,
          fboTexB,
          fboA,
          fboB,
          kTex: gl.getUniformLocation(kawaseProg, "uTex"),
          kTexel: gl.getUniformLocation(kawaseProg, "uTexelSize"),
          kOffset: gl.getUniformLocation(kawaseProg, "uOffset"),
          kFirst: gl.getUniformLocation(kawaseProg, "uFirstPass"),
          gRawTex: gl.getUniformLocation(glassProg, "uRawTex"),
          gBlurTex: gl.getUniformLocation(glassProg, "uBlurTex"),
          gRes: gl.getUniformLocation(glassProg, "uResolution"),
          gDpr: gl.getUniformLocation(glassProg, "uDpr"),
          gLuma: gl.getUniformLocation(glassProg, "uAvgLuma"),
          gHasFrame: gl.getUniformLocation(glassProg, "uHasFrame"),
          gRoiRect: gl.getUniformLocation(glassProg, "uRoiRect"),
          gRects: gl.getUniformLocation(glassProg, "uRects"),
          gRadii: gl.getUniformLocation(glassProg, "uRadii"),
          gTopFillets: gl.getUniformLocation(glassProg, "uTopFillets"),
          gBottomFillets: gl.getUniformLocation(glassProg, "uBottomFillets"),
          gDockBulge: gl.getUniformLocation(glassProg, "uDockBulge"),
          gMusicReactive: gl.getUniformLocation(glassProg, "uMusicReactive"),
          gMusicBands: gl.getUniformLocation(glassProg, "uMusicBands"),
          gAdaptiveTint: gl.getUniformLocation(glassProg, "uAdaptiveTint"),
          gNotifPulse: gl.getUniformLocation(glassProg, "uNotifPulse"),
          gNotifPhase: gl.getUniformLocation(glassProg, "uNotifPhase"),
          gRectCount: gl.getUniformLocation(glassProg, "uRectCount"),
          gSmoothK: gl.getUniformLocation(glassProg, "uSmoothK"),
          gBlur: gl.getUniformLocation(glassProg, "uBlur"),
          gRefraction: gl.getUniformLocation(glassProg, "uRefraction"),
          gChromatic: gl.getUniformLocation(glassProg, "uChromatic"),
          gTintAlpha: gl.getUniformLocation(glassProg, "uTintAlpha"),
          gRim: gl.getUniformLocation(glassProg, "uRimStrength"),
          gSaturation: gl.getUniformLocation(glassProg, "uSaturation"),
          gShadowStrength: gl.getUniformLocation(glassProg, "uShadowStrength"),
          gTintColor: gl.getUniformLocation(glassProg, "uTintColor"),
        };
      } catch (err) {
        console.warn("[LiquidGlassCanvas] WebGL2 init failed:", err);
        if (rawTex) gl.deleteTexture(rawTex);
        if (fboTexA) gl.deleteTexture(fboTexA);
        if (fboTexB) gl.deleteTexture(fboTexB);
        if (fboA) gl.deleteFramebuffer(fboA);
        if (fboB) gl.deleteFramebuffer(fboB);
        if (kawaseProg) gl.deleteProgram(kawaseProg);
        if (glassProg) gl.deleteProgram(glassProg);
        if (vao) gl.deleteVertexArray(vao);
        return null;
      }
    };

    const disposeResources = (r: GlResources | null) => {
      if (!r) return;
      gl.deleteTexture(r.rawTex);
      gl.deleteTexture(r.fboTexA);
      gl.deleteTexture(r.fboTexB);
      gl.deleteFramebuffer(r.fboA);
      gl.deleteFramebuffer(r.fboB);
      gl.deleteProgram(r.kawaseProg);
      gl.deleteProgram(r.glassProg);
      if (r.vao) gl.deleteVertexArray(r.vao);
    };

    let res = initResources();
    let texW = 0;
    let texH = 0;
    let blurW = 0;
    let blurH = 0;
    let lastSeq = 0;
    let avgLuma = 0.25;
    let roiRect: [number, number, number, number] = [0, 0, 1, 1];
    let hasFrame = false;
    let blurDirty = true;
    let needsDraw = true;
    let needsFetchImmediate = true;
    let vramReleased = false;
    let inFlight = false;
    let disposed = false;
    let overlayReadyMarked = false;
    let contextLost = gl.isContextLost();
    let lastBlurSetting = -1;
    let lastPowerSaver = powerSaverRef.current;
    let lastCapsFingerprint = "";
    let lastOpticsFingerprint = "";
    let lastPhysW = 0;
    let lastPhysH = 0;
    let lastDpr = 0;
    let lastFetchAt = 0;
    let rafId = 0;
    let pollTimerId = 0;
    let releaseVramTimerId = 0;
    let readyRafId = 0;
    let readyFallbackTimerId = 0;

    // Pre-allocated uniform buffers (zero per-frame heap allocation)
    const rectsBuf = new Float32Array(16);
    const radiiBuf = new Float32Array(4);
    const topFilletsBuf = new Float32Array(4);
    const bottomFilletsBuf = new Float32Array(4);

    const cancelPollTimer = () => {
      if (pollTimerId !== 0) {
        window.clearTimeout(pollTimerId);
        pollTimerId = 0;
      }
    };

    const cancelReleaseVramTimer = () => {
      if (releaseVramTimerId !== 0) {
        window.clearTimeout(releaseVramTimerId);
        releaseVramTimerId = 0;
      }
    };

    const cancelReadyScheduling = () => {
      if (readyRafId !== 0) {
        cancelAnimationFrame(readyRafId);
        readyRafId = 0;
      }
      if (readyFallbackTimerId !== 0) {
        window.clearTimeout(readyFallbackTimerId);
        readyFallbackTimerId = 0;
      }
    };

    const markReadyAfterFrames = (frames: number) => {
      if (disposed) return;
      if (frames <= 0) {
        readyRafId = 0;
        void invoke("mark_overlay_ready", { windowId }).catch(() => {});
        return;
      }
      readyRafId = requestAnimationFrame(() => {
        readyRafId = 0;
        markReadyAfterFrames(frames - 1);
      });
    };

    const ensureBlurTargets = (w: number, h: number) => {
      if (!res) return;
      const ps = powerSaverRef.current;
      const div = ps ? 4 : 2;
      const bw = Math.max(2, Math.floor(w / div));
      const bh = Math.max(2, Math.floor(h / div));
      if (bw === blurW && bh === blurH && ps === lastPowerSaver) return;
      blurW = bw;
      blurH = bh;
      lastPowerSaver = ps;

      gl.bindTexture(gl.TEXTURE_2D, res.fboTexA);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, bw, bh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, res.fboA);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, res.fboTexA, 0);

      gl.bindTexture(gl.TEXTURE_2D, res.fboTexB);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, bw, bh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, res.fboB);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, res.fboTexB, 0);

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    };

    const runBlurPasses = (blurScale: number) => {
      if (!res || !hasFrame || blurW === 0 || blurH === 0) return;
      const safeScale = Math.max(0.05, blurScale);

      gl.useProgram(res.kawaseProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform1i(res.kTex, 0);
      gl.uniform2f(res.kTexel, 1 / blurW, 1 / blurH);

      if (powerSaverRef.current) {
        // Power saver: 2-pass Dual-Kawase at quarter resolution
        gl.bindFramebuffer(gl.FRAMEBUFFER, res.fboA);
        gl.viewport(0, 0, blurW, blurH);
        gl.bindTexture(gl.TEXTURE_2D, res.rawTex);
        gl.uniform1i(res.kFirst, 1);
        gl.uniform1f(res.kOffset, 1.4 * safeScale);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        gl.bindFramebuffer(gl.FRAMEBUFFER, res.fboB);
        gl.bindTexture(gl.TEXTURE_2D, res.fboTexA);
        gl.uniform1i(res.kFirst, 0);
        gl.uniform1f(res.kOffset, 2.8 * safeScale);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      } else {
        // Normal: 4-pass Dual-Kawase at half resolution
        // Pass 1: rawTex (BGRA + flipY) -> fboA
        gl.bindFramebuffer(gl.FRAMEBUFFER, res.fboA);
        gl.viewport(0, 0, blurW, blurH);
        gl.bindTexture(gl.TEXTURE_2D, res.rawTex);
        gl.uniform1i(res.kFirst, 1);
        gl.uniform1f(res.kOffset, 1.0 * safeScale);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        // Pass 2: fboA -> fboB
        gl.bindFramebuffer(gl.FRAMEBUFFER, res.fboB);
        gl.bindTexture(gl.TEXTURE_2D, res.fboTexA);
        gl.uniform1i(res.kFirst, 0);
        gl.uniform1f(res.kOffset, 2.2 * safeScale);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        // Pass 3: fboB -> fboA
        gl.bindFramebuffer(gl.FRAMEBUFFER, res.fboA);
        gl.bindTexture(gl.TEXTURE_2D, res.fboTexB);
        gl.uniform1f(res.kOffset, 3.6 * safeScale);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        // Pass 4: fboA -> fboB (final soft blur in fboTexB)
        gl.bindFramebuffer(gl.FRAMEBUFFER, res.fboB);
        gl.bindTexture(gl.TEXTURE_2D, res.fboTexA);
        gl.uniform1f(res.kOffset, 1.4 * safeScale);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      blurDirty = false;
    };

    const releaseVram = () => {
      if (!res || vramReleased) return;
      cancelPollTimer();
      cancelReleaseVramTimer();
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      gl.bindTexture(gl.TEXTURE_2D, res.rawTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, EMPTY_PIXEL);
      gl.bindTexture(gl.TEXTURE_2D, res.fboTexA);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, EMPTY_PIXEL);
      gl.bindTexture(gl.TEXTURE_2D, res.fboTexB);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, EMPTY_PIXEL);

      texW = 0;
      texH = 0;
      blurW = 0;
      blurH = 0;
      hasFrame = false;
      blurDirty = true;
      lastSeq = 0;
      roiRect = [0, 0, 1, 1];
      lastCapsFingerprint = "";
      vramReleased = true;
    };

    const scheduleReleaseVram = () => {
      if (disposed || contextLost || !res || vramReleased || releaseVramTimerId !== 0) return;
      releaseVramTimerId = window.setTimeout(() => {
        releaseVramTimerId = 0;
        if (disposed || contextLost || !res) return;
        if (!activeRef.current && capsulesRef.current.length === 0) {
          releaseVram();
        }
      }, VRAM_RELEASE_GRACE_MS);
    };

    const scheduleNext = () => {
      if (disposed || contextLost || !res || rafId !== 0) return;
      rafId = requestAnimationFrame(render);
    };

    const schedulePoll = () => {
      if (disposed || contextLost || !res || pollTimerId !== 0 || rafId !== 0) return;
      if (!activeRef.current || hasFrame) return;
      // Cold-start fallback only: once the first frame arrives, updates are strictly push-driven
      // via `backdrop:ready` (0 IPC calls/sec when idle).
      pollTimerId = window.setTimeout(() => {
        pollTimerId = 0;
        if (disposed || contextLost || !res || !activeRef.current || hasFrame) return;
        fetchFrameIfIdle();
        if (rafId === 0 && !hasFrame) {
          schedulePoll();
        }
      }, 1500);
    };

    const fetchFrameIfIdle = () => {
      if (!activeRef.current || inFlight || disposed || contextLost || !res) return;
      const now = performance.now();
      const minFetchGapMs = powerSaverRef.current ? 50 : 32;
      if (!needsFetchImmediate && now - lastFetchAt < minFetchGapMs) return;
      needsFetchImmediate = false;
      lastFetchAt = now;
      inFlight = true;
      invoke<ArrayBuffer>("get_backdrop_frame", { windowId, lastSeq })
        .then((buf) => {
          if (disposed || contextLost || !res || !buf || buf.byteLength < 36) return;
          if (!activeRef.current && capsulesRef.current.length === 0) return;
          const view = new DataView(buf);
          const seq = Number(view.getBigUint64(0, true));
          const w = view.getUint32(8, true);
          const h = view.getUint32(12, true);
          const luma = view.getFloat32(16, true);
          const roiX = view.getFloat32(20, true);
          const roiY = view.getFloat32(24, true);
          const roiW = view.getFloat32(28, true);
          const roiH = view.getFloat32(32, true);
          const pixels = new Uint8Array(buf, 36);
          if (w === 0 || h === 0 || pixels.byteLength < w * h * 4) return;

          lastSeq = seq;
          avgLuma = luma;
          roiRect = [
            Number.isFinite(roiX) ? roiX : 0,
            Number.isFinite(roiY) ? roiY : 0,
            Number.isFinite(roiW) && roiW > 0.001 ? roiW : 1,
            Number.isFinite(roiH) && roiH > 0.001 ? roiH : 1,
          ];
          hasFrame = true;
          vramReleased = false;
          blurDirty = true;
          needsDraw = true;

          gl.bindTexture(gl.TEXTURE_2D, res.rawTex);
          if (w !== texW || h !== texH) {
            texW = w;
            texH = h;
            gl.texImage2D(
              gl.TEXTURE_2D,
              0,
              gl.RGBA,
              w,
              h,
              0,
              gl.RGBA,
              gl.UNSIGNED_BYTE,
              pixels
            );
            ensureBlurTargets(w, h);
          } else {
            gl.texSubImage2D(
              gl.TEXTURE_2D,
              0,
              0,
              0,
              w,
              h,
              gl.RGBA,
              gl.UNSIGNED_BYTE,
              pixels
            );
            if (lastPowerSaver !== powerSaverRef.current) {
              ensureBlurTargets(w, h);
            }
          }

          telemetryRef.current?.({
            seq,
            avgLuma: luma,
            texWidth: w,
            texHeight: h,
          });

          cancelPollTimer();
          scheduleNext();
        })
        .catch(() => {
          // Ignore transient IPC errors during shutdown
        })
        .finally(() => {
          inFlight = false;
        });
    };

    const render = () => {
      rafId = 0;
      if (disposed || contextLost || !res) return;

      const caps = capsulesRef.current;
      const count = Math.min(4, caps.length);

      if (!activeRef.current && count === 0) {
        cancelPollTimer();
        // Clear the visible backbuffer while keeping rawTex/hasFrame alive across short pauses
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        scheduleReleaseVram();
        return;
      }
      cancelReleaseVramTimer();

      const rawDpr = window.devicePixelRatio || 1;
      const dpr = perfModeRef.current === "eco" ? Math.min(rawDpr, 1.0) : rawDpr;
      const cssW = window.innerWidth;
      const cssH = window.innerHeight;
      const physW = Math.max(1, Math.round(cssW * dpr));
      const physH = Math.max(1, Math.round(cssH * dpr));

      if (canvas.width !== physW || canvas.height !== physH || physW !== lastPhysW || physH !== lastPhysH || dpr !== lastDpr) {
        canvas.width = physW;
        canvas.height = physH;
        lastPhysW = physW;
        lastPhysH = physH;
        lastDpr = dpr;
        needsDraw = true;
      }

      const optics = opticsRef.current;
      const isAnimating = animatingPropRef.current?.current === true;
      const bulge = dockBulgePropRef.current?.current;
      const music = musicReactivePropRef.current?.current;
      const musicBands = musicBandsPropRef.current?.current;
      const adaptiveTint = adaptiveTintPropRef.current?.current;
      const notifPulse = notifPulsePropRef.current?.current;
      const capsFp = computeCapsuleFingerprint(
        caps,
        count,
        bulge,
        music,
        musicBands,
        adaptiveTint,
        notifPulse
      );
      const opticsFp = computeOpticsFingerprint(optics);

      if (capsFp !== lastCapsFingerprint) {
        lastCapsFingerprint = capsFp;
        needsDraw = true;
      }
      if (opticsFp !== lastOpticsFingerprint) {
        lastOpticsFingerprint = opticsFp;
        needsDraw = true;
      }
      if (lastPowerSaver !== powerSaverRef.current) {
        if (hasFrame && texW > 0 && texH > 0) {
          ensureBlurTargets(texW, texH);
        } else {
          lastPowerSaver = powerSaverRef.current;
        }
        blurDirty = true;
        needsDraw = true;
      }
      if (isAnimating) {
        needsDraw = true;
      }

      if (activeRef.current) {
        fetchFrameIfIdle();
      }

      if (needsDraw) {
        needsDraw = false;
        if (count > 0 && hasFrame && (blurDirty || Math.abs(optics.blur - lastBlurSetting) > 0.01)) {
          lastBlurSetting = optics.blur;
          runBlurPasses(optics.blur);
        }

        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.disable(gl.SCISSOR_TEST);
        gl.viewport(0, 0, physW, physH);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);

        if (count > 0) {
          vramReleased = false;
          for (let i = 0; i < count; i++) {
            rectsBuf[i * 4] = caps[i].x;
            rectsBuf[i * 4 + 1] = caps[i].y;
            rectsBuf[i * 4 + 2] = caps[i].w;
            rectsBuf[i * 4 + 3] = caps[i].h;
            radiiBuf[i] = caps[i].radius;
            topFilletsBuf[i] = caps[i].topFillet ?? 0;
            bottomFilletsBuf[i] = caps[i].bottomFillet ?? 0;
          }
          for (let i = count; i < 4; i++) {
            topFilletsBuf[i] = 0;
            bottomFilletsBuf[i] = 0;
          }

          gl.useProgram(res.glassProg);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, res.rawTex);
          gl.uniform1i(res.gRawTex, 0);

          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, res.fboTexB);
          gl.uniform1i(res.gBlurTex, 1);

          gl.uniform2f(res.gRes, physW, physH);
          gl.uniform1f(res.gDpr, dpr);
          gl.uniform1f(res.gLuma, avgLuma);
          gl.uniform1f(res.gHasFrame, hasFrame ? 1.0 : 0.0);
          gl.uniform4f(res.gRoiRect, roiRect[0], roiRect[1], roiRect[2], roiRect[3]);
          gl.uniform4fv(res.gRects, rectsBuf);
          gl.uniform1fv(res.gRadii, radiiBuf);
          gl.uniform1fv(res.gTopFillets, topFilletsBuf);
          gl.uniform1fv(res.gBottomFillets, bottomFilletsBuf);
          const b = dockBulgePropRef.current?.current;
          gl.uniform4f(
            res.gDockBulge,
            b ? b[0] : 0,
            b ? b[1] : 0,
            b ? b[2] : 0,
            b ? b[3] : 0
          );
          const m = musicReactivePropRef.current?.current;
          gl.uniform4f(
            res.gMusicReactive,
            m ? m[0] : 0,
            m ? m[1] : 0,
            m ? m[2] : 0,
            m ? m[3] : 0
          );
          const mb = musicBandsPropRef.current?.current;
          gl.uniform4f(
            res.gMusicBands,
            mb ? mb[0] : 0,
            mb ? mb[1] : 0,
            mb ? mb[2] : 0,
            mb ? mb[3] : 0
          );
          const at = adaptiveTintPropRef.current?.current;
          gl.uniform4f(
            res.gAdaptiveTint,
            at ? at[0] : 0,
            at ? at[1] : 0,
            at ? at[2] : 0,
            at ? at[3] : 0
          );
          const np = notifPulsePropRef.current?.current;
          gl.uniform4f(
            res.gNotifPulse,
            np ? np[0] : 0,
            np ? np[1] : 0,
            np ? np[2] : 0,
            np ? np[3] : 0
          );
          gl.uniform1f(res.gNotifPhase, np ? np[4] : 0);
          gl.uniform1i(res.gRectCount, count);
          gl.uniform1f(res.gSmoothK, optics.smoothK);
          gl.uniform1f(res.gBlur, optics.blur);
          gl.uniform1f(res.gRefraction, optics.refraction);
          gl.uniform1f(res.gChromatic, optics.chromatic);
          gl.uniform1f(res.gTintAlpha, optics.tintAlpha);
          gl.uniform1f(res.gRim, optics.rimStrength);
          gl.uniform1f(res.gSaturation, optics.saturation ?? DEFAULT_OPTICS.saturation);
          gl.uniform1f(res.gShadowStrength, optics.shadowStrength ?? DEFAULT_OPTICS.shadowStrength);
          const [tr, tg, tb] = hexToRgb01(optics.tintHex ?? DEFAULT_OPTICS.tintHex);
          gl.uniform3f(res.gTintColor, tr, tg, tb);

          const scissor = computeCapsulesScissorRect(
            caps,
            count,
            physW,
            physH,
            dpr,
            b,
            m,
            optics.smoothK
          );
          const useScissor =
            scissor !== null &&
            (scissor.x > 0 || scissor.y > 0 || scissor.w < physW || scissor.h < physH);
          if (useScissor && scissor) {
            gl.enable(gl.SCISSOR_TEST);
            gl.scissor(scissor.x, scissor.y, scissor.w, scissor.h);
          }
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          if (useScissor) {
            gl.disable(gl.SCISSOR_TEST);
          }

          if (hasFrame && !overlayReadyMarked) {
            overlayReadyMarked = true;
            gl.flush();
            if (readyFallbackTimerId !== 0) {
              window.clearTimeout(readyFallbackTimerId);
              readyFallbackTimerId = 0;
            }
            markReadyAfterFrames(3);
          }
        }
      }

      if (isAnimating || needsDraw) {
        cancelPollTimer();
        scheduleNext();
      } else if (activeRef.current && !hasFrame) {
        schedulePoll();
      }
    };

    const wakeLoop = () => {
      if (disposed || contextLost || !res) return;
      cancelReleaseVramTimer();
      needsDraw = true;
      needsFetchImmediate = true;
      cancelPollTimer();
      scheduleNext();
    };
    wakeLoopRef.current = wakeLoop;

    powerSaverChangedRef.current = () => {
      if (disposed || contextLost || !res) return;
      if (hasFrame && texW > 0 && texH > 0) {
        ensureBlurTargets(texW, texH);
      }
      blurDirty = true;
      wakeLoop();
    };

    const onContextLost = (e: Event) => {
      e.preventDefault();
      contextLost = true;
      cancelPollTimer();
      cancelReleaseVramTimer();
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      res = null;
    };

    const onContextRestored = () => {
      if (disposed) return;
      contextLost = false;
      texW = 0;
      texH = 0;
      blurW = 0;
      blurH = 0;
      lastSeq = 0;
      roiRect = [0, 0, 1, 1];
      hasFrame = false;
      blurDirty = true;
      needsDraw = true;
      needsFetchImmediate = true;
      vramReleased = false;
      lastBlurSetting = -1;
      lastCapsFingerprint = "";
      lastOpticsFingerprint = "";
      lastPhysW = 0;
      lastPhysH = 0;
      lastDpr = 0;
      res = initResources();
      if (res && (activeRef.current || capsulesRef.current.length > 0)) {
        wakeLoop();
      }
    };

    const onResize = () => {
      if (activeRef.current || capsulesRef.current.length > 0) {
        wakeLoop();
      }
    };

    canvas.addEventListener("webglcontextlost", onContextLost);
    canvas.addEventListener("webglcontextrestored", onContextRestored);
    window.addEventListener("resize", onResize);

    const unlistenBackdropReady = listen<number>("backdrop:ready", (ev) => {
      if (disposed || contextLost || !res || !activeRef.current) return;
      const incomingSeq = typeof ev.payload === "number" ? ev.payload : 0;
      if (incomingSeq <= lastSeq && hasFrame) return;
      needsFetchImmediate = true;
      fetchFrameIfIdle();
    });

    if (res && !contextLost && (activeRef.current || capsulesRef.current.length > 0)) {
      scheduleNext();
    }

    if (windowId !== "side-hud") {
      readyFallbackTimerId = window.setTimeout(() => {
        readyFallbackTimerId = 0;
        if (!overlayReadyMarked && !disposed) {
          overlayReadyMarked = true;
          markReadyAfterFrames(2);
        }
      }, 2600);
    }

    return () => {
      disposed = true;
      wakeLoopRef.current = null;
      powerSaverChangedRef.current = null;
      cancelPollTimer();
      cancelReleaseVramTimer();
      cancelReadyScheduling();
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      canvas.removeEventListener("webglcontextlost", onContextLost);
      canvas.removeEventListener("webglcontextrestored", onContextRestored);
      window.removeEventListener("resize", onResize);
      void unlistenBackdropReady.then((f) => f()).catch(() => {});
      if (!gl.isContextLost()) {
        disposeResources(res);
      }
      canvas.width = 0;
      canvas.height = 0;
      res = null;
    };
  }, [windowId, capsulesRef, opticsRef]);

  return (
    <canvas
      ref={canvasRef}
      style={{
        position: "fixed",
        inset: 0,
        width: "100vw",
        height: "100vh",
        pointerEvents: "none",
        zIndex: 0,
      }}
    />
  );
}
