import type { PerformanceMode } from "../shared/settings";
import {
  LiquidGlassCanvas,
  type LiquidGlassCanvasProps,
} from "./LiquidGlassCanvas";
import { SolidBackdropLayer } from "./SolidBackdropLayer";

export interface BackdropSurfaceProps extends LiquidGlassCanvasProps {
  performanceMode?: PerformanceMode;
}

/**
 * Unified backdrop surface switcher:
 * - `"solid"`: unmounts `<LiquidGlassCanvas />` completely (zero WebGL2 / ANGLE VRAM) and renders
 *   the pure-CSS `<SolidBackdropLayer />` (no `backdrop-filter: blur()`).
 * - `"eco"`: mounts WebGL2 with DPR capped to `1.0`, 2-pass blur, and reduced capture FPS.
 * - `"full"`: mounts full-quality WebGL2 Liquid Glass with scissor culling and push IPC.
 */
export function BackdropSurface({
  performanceMode,
  powerSaver = false,
  ...props
}: BackdropSurfaceProps) {
  const effectiveMode: PerformanceMode =
    performanceMode === "solid" || performanceMode === "eco" || performanceMode === "full"
      ? performanceMode
      : powerSaver
      ? "eco"
      : "full";

  if (effectiveMode === "solid") {
    return (
      <SolidBackdropLayer
        windowId={props.windowId}
        active={props.active}
        capsulesRef={props.capsulesRef}
        notifPulseRef={props.notifPulseRef}
        animatingRef={props.animatingRef}
        requestRenderRef={props.requestRenderRef}
      />
    );
  }

  return (
    <LiquidGlassCanvas
      {...props}
      performanceMode={effectiveMode}
      powerSaver={effectiveMode === "eco"}
    />
  );
}
