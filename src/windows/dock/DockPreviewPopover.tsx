import { invoke } from "@tauri-apps/api/core";
import { AppWindow, X } from "lucide-react";
import type { RefObject } from "react";
import {
  PREVIEW_CARD_GAP,
  PREVIEW_CARD_W,
  PREVIEW_POPOVER_PAD,
  PREVIEW_POPOVER_RADIUS,
  computePreviewPopoverGeom,
  type AppsTranslator,
  type PreviewPopoverState,
} from "./types";

export interface DockPreviewPopoverProps {
  renderedPreview: PreviewPopoverState | null;
  exitingPreview: PreviewPopoverState | null;
  previewShellRef: RefObject<HTMLDivElement | null>;
  exitingPreviewShellRef: RefObject<HTMLDivElement | null>;
  hoveredPreviewHwnd: number | null;
  onHoveredPreviewHwndChange: (hwnd: number | null | ((cur: number | null) => number | null)) => void;
  winWidth: number;
  onCancelClose: () => void;
  onScheduleClose: () => void;
  onHideImmediately: () => void;
  onCloseWindow: (pv: PreviewPopoverState, hwnd: number) => void;
  onShowToast: (err: unknown) => void;
  t: AppsTranslator;
}

export function DockPreviewPopover({
  renderedPreview,
  exitingPreview,
  previewShellRef,
  exitingPreviewShellRef,
  hoveredPreviewHwnd,
  onHoveredPreviewHwndChange,
  winWidth,
  onCancelClose,
  onScheduleClose,
  onHideImmediately,
  onCloseWindow,
  onShowToast,
  t,
}: DockPreviewPopoverProps) {
  if (!renderedPreview && !exitingPreview) return null;

  const renderPreviewCards = (pv: PreviewPopoverState, interactive: boolean) => {
    const pg = computePreviewPopoverGeom(pv, winWidth);
    const contentW =
      PREVIEW_POPOVER_PAD * 2 +
      pv.previews.length * PREVIEW_CARD_W +
      Math.max(0, pv.previews.length - 1) * PREVIEW_CARD_GAP;
    const overflows = contentW > pg.w + 1;
    return (
      <div
        className="dock-preview-strip"
        onWheel={
          interactive && overflows
            ? (e) => {
                if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                  e.currentTarget.scrollLeft += e.deltaY;
                }
              }
            : undefined
        }
        style={{
          overflowX: overflows ? "auto" : "hidden",
        }}
      >
        {pv.previews.map((prev) => {
          const isHoveredCard = interactive && hoveredPreviewHwnd === prev.hwnd;
          return (
            <div
              key={prev.hwnd}
              role={interactive ? "button" : undefined}
              tabIndex={interactive ? 0 : -1}
              className={`dock-preview-card${prev.active ? " active" : ""}`}
              onMouseEnter={interactive ? () => onHoveredPreviewHwndChange(prev.hwnd) : undefined}
              onMouseLeave={
                interactive
                  ? () => onHoveredPreviewHwndChange((cur) => (cur === prev.hwnd ? null : cur))
                  : undefined
              }
              onClick={
                interactive
                  ? (e) => {
                      e.stopPropagation();
                      onHideImmediately();
                      void invoke("focus_window_hwnd", { hwnd: prev.hwnd }).catch(onShowToast);
                    }
                  : undefined
              }
              onKeyDown={
                interactive
                  ? (e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onHideImmediately();
                        void invoke("focus_window_hwnd", { hwnd: prev.hwnd }).catch(onShowToast);
                      }
                    }
                  : undefined
              }
              title={interactive ? prev.title || pv.item.name : undefined}
              style={{
                width: PREVIEW_CARD_W,
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 5,
                  minWidth: 0,
                  paddingRight: 18,
                }}
              >
                {pv.item.iconDataUrl ? (
                  <img
                    src={pv.item.iconDataUrl}
                    alt=""
                    draggable={false}
                    style={{ width: 13, height: 13, objectFit: "contain", flexShrink: 0 }}
                  />
                ) : (
                  <AppWindow size={12} color="rgba(255,255,255,0.78)" />
                )}
                <span
                  style={{
                    fontSize: 10.5,
                    fontWeight: prev.active ? 680 : 580,
                    color: "rgba(255,255,255,0.92)",
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {prev.title || pv.item.name}
                </span>
              </div>

              {interactive && (
                <button
                  type="button"
                  className="dock-preview-close"
                  aria-label={t("dock.closeWindowAria", { name: prev.title || pv.item.name })}
                  title={t("dock.closeWindow")}
                  style={{
                    opacity: isHoveredCard ? 1 : 0,
                    transform: isHoveredCard ? "scale(1)" : "scale(0.84)",
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseWindow(pv, prev.hwnd);
                  }}
                >
                  <X size={10} strokeWidth={2.4} />
                </button>
              )}

              <div
                style={{
                  flex: 1,
                  minHeight: 0,
                  borderRadius: 7,
                  overflow: "hidden",
                  background: "rgba(10, 14, 24, 0.28)",
                  border: "1px solid rgba(255,255,255,0.09)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                {prev.thumbnailDataUrl && !prev.minimized ? (
                  <img
                    src={prev.thumbnailDataUrl}
                    alt=""
                    draggable={false}
                    style={{
                      width: "100%",
                      height: "100%",
                      objectFit: "cover",
                      display: "block",
                    }}
                  />
                ) : (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "center",
                      gap: 4,
                      color: "rgba(255,255,255,0.68)",
                    }}
                  >
                    {pv.item.iconDataUrl ? (
                      <img
                        src={pv.item.iconDataUrl}
                        alt=""
                        draggable={false}
                        style={{ width: 28, height: 28, objectFit: "contain", opacity: 0.85 }}
                      />
                    ) : (
                      <AppWindow size={24} />
                    )}
                    <span style={{ fontSize: 9.5, fontWeight: 560 }}>
                      {prev.minimized ? t("dock.minimized") : t("dock.noPreview")}
                    </span>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <>
      {exitingPreview && (() => {
        const eg = computePreviewPopoverGeom(exitingPreview, winWidth);
        return (
          <div
            ref={exitingPreviewShellRef}
            className="dock-preview-popover"
            aria-hidden="true"
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              width: eg.w,
              height: eg.h,
              borderRadius: PREVIEW_POPOVER_RADIUS,
              opacity: 0,
              pointerEvents: "none",
              visibility: "hidden",
              zIndex: 6,
            }}
          >
            {renderPreviewCards(exitingPreview, false)}
          </div>
        );
      })()}
      {renderedPreview && (() => {
        const pg = computePreviewPopoverGeom(renderedPreview, winWidth);
        return (
          <div
            ref={previewShellRef}
            className="dock-preview-popover"
            onMouseEnter={onCancelClose}
            onMouseLeave={onScheduleClose}
            onClick={(e) => e.stopPropagation()}
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              width: pg.w,
              height: pg.h,
              borderRadius: PREVIEW_POPOVER_RADIUS,
              opacity: 0,
              pointerEvents: "none",
              visibility: "hidden",
              zIndex: 6,
            }}
          >
            {renderPreviewCards(renderedPreview, true)}
          </div>
        );
      })()}
    </>
  );
}
