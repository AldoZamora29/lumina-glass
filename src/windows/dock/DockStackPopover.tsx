import { invoke } from "@tauri-apps/api/core";
import { Folder, FolderOpen, LayoutGrid, List, Trash2, X } from "lucide-react";
import type { MutableRefObject } from "react";
import type { DockStackConfig } from "../../shared/settings";
import type { ShelfFileInfo } from "../notch/ShelfTab";
import {
  STACK_MENU_H,
  STACK_MENU_W,
  computeStackPopoverGeom,
  type ActiveStackState,
  type AppsTranslator,
  type StackContextMenuState,
} from "./types";

export interface DockStackPopoverProps {
  activeStack: ActiveStackState | null;
  showPopover: boolean;
  stackFiles: ShelfFileInfo[];
  stackLoading: boolean;
  stackCtxMenu: StackContextMenuState | null;
  winWidth: number;
  stackDragStartRef: MutableRefObject<{ x: number; y: number; path: string } | null>;
  stackSuppressClickRef: MutableRefObject<boolean>;
  onCloseStack: () => void;
  onCloseStackCtxMenu: () => void;
  onToggleStackViewMode: (stack: DockStackConfig) => void;
  onRemoveStack: (stackId: string) => void;
  onShowToast: (err: unknown) => void;
  t: AppsTranslator;
}

export function DockStackPopover({
  activeStack,
  showPopover,
  stackFiles,
  stackLoading,
  stackCtxMenu,
  winWidth,
  stackDragStartRef,
  stackSuppressClickRef,
  onCloseStack,
  onCloseStackCtxMenu,
  onToggleStackViewMode,
  onRemoveStack,
  onShowToast,
  t,
}: DockStackPopoverProps) {
  return (
    <>
      {activeStack && showPopover && (() => {
        const sg = computeStackPopoverGeom(activeStack, stackFiles.length, winWidth);
        const isList = activeStack.stack.viewMode === "list";
        return (
          <div
            className="dock-stack-popover"
            onClick={(e) => e.stopPropagation()}
            style={{
              position: "absolute",
              left: sg.x,
              top: sg.y,
              width: sg.w,
              height: sg.h,
              padding: "10px 12px 12px",
              borderRadius: 18,
              display: "flex",
              flexDirection: "column",
              gap: 8,
              zIndex: 6,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                flexShrink: 0,
              }}
            >
              <div
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  minWidth: 0,
                  flex: 1,
                }}
              >
                <Folder size={14} color="var(--accent)" style={{ flexShrink: 0 }} />
                <span
                  title={activeStack.stack.path}
                  style={{
                    fontSize: 12,
                    fontWeight: 670,
                    color: "rgba(255,255,255,0.92)",
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {activeStack.stack.name}
                </span>
              </div>

              <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                <button
                  type="button"
                  className="shelf-icon-btn"
                  title={isList ? t("dock.gridView") : t("dock.listView")}
                  aria-label={isList ? t("dock.gridView") : t("dock.listView")}
                  onClick={() => onToggleStackViewMode(activeStack.stack)}
                >
                  {isList ? <LayoutGrid size={12.5} /> : <List size={12.5} />}
                </button>
                <button
                  type="button"
                  className="shelf-icon-btn"
                  title={t("dock.openFolder")}
                  aria-label={t("dock.openFolder")}
                  onClick={() => {
                    const p = activeStack.stack.path;
                    onCloseStack();
                    void invoke("open_file_default", { path: p }).catch(onShowToast);
                  }}
                >
                  <FolderOpen size={12.5} />
                </button>
                <button
                  type="button"
                  className="shelf-icon-btn"
                  title={t("dock.close")}
                  aria-label={t("dock.closeStackAria")}
                  onClick={onCloseStack}
                >
                  <X size={12.5} />
                </button>
              </div>
            </div>

            {stackLoading ? (
              <div
                style={{
                  flex: 1,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontSize: 11.5,
                  color: "rgba(255,255,255,0.62)",
                }}
              >
                {t("dock.loadingFolder")}
              </div>
            ) : stackFiles.length === 0 ? (
              <div
                style={{
                  flex: 1,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontSize: 11.5,
                  color: "rgba(255,255,255,0.58)",
                }}
              >
                {t("dock.emptyFolder")}
              </div>
            ) : (
              <div
                className="glass-scroll"
                style={{
                  flex: 1,
                  minHeight: 0,
                  display: isList ? "flex" : "grid",
                  flexDirection: isList ? "column" : undefined,
                  gridTemplateColumns: isList ? undefined : "repeat(4, minmax(0, 1fr))",
                  gap: isList ? 5 : 8,
                  alignContent: "start",
                  paddingRight: 2,
                }}
              >
                {stackFiles.map((file) => (
                  <button
                    key={file.path}
                    type="button"
                    className="tray-overflow-tile"
                    title={`${file.name}${file.sizeLabel ? ` · ${file.sizeLabel}` : ""}\n${t("dock.stackFileHint")}`}
                    onPointerDown={(e) => {
                      if (e.button === 0) {
                        stackSuppressClickRef.current = false;
                        stackDragStartRef.current = { x: e.clientX, y: e.clientY, path: file.path };
                      }
                    }}
                    onPointerMove={(e) => {
                      const start = stackDragStartRef.current;
                      if (!start || start.path !== file.path) return;
                      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 6) {
                        stackDragStartRef.current = null;
                        stackSuppressClickRef.current = true;
                        void invoke("start_file_drag", { paths: [file.path] }).catch(onShowToast);
                      }
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (stackSuppressClickRef.current) {
                        stackSuppressClickRef.current = false;
                        return;
                      }
                      onCloseStack();
                      void invoke("open_file_default", { path: file.path }).catch(onShowToast);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onCloseStack();
                      void invoke("reveal_in_explorer", { path: file.path }).catch(onShowToast);
                    }}
                    style={{
                      width: "100%",
                      height: isList ? 36 : 76,
                      padding: isList ? "4px 8px" : "6px 4px",
                      borderRadius: 11,
                      display: "flex",
                      flexDirection: isList ? "row" : "column",
                      alignItems: "center",
                      justifyContent: isList ? "flex-start" : "center",
                      gap: isList ? 8 : 5,
                      textAlign: isList ? "left" : "center",
                      minWidth: 0,
                    }}
                  >
                    <div
                      style={{
                        width: isList ? 24 : 38,
                        height: isList ? 24 : 38,
                        borderRadius: 7,
                        overflow: "hidden",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                        background: file.thumbnailDataUrl
                          ? "rgba(255,255,255,0.06)"
                          : "rgba(255,255,255,0.08)",
                      }}
                    >
                      {file.thumbnailDataUrl ? (
                        <img
                          src={file.thumbnailDataUrl}
                          alt=""
                          draggable={false}
                          style={{
                            width: "100%",
                            height: "100%",
                            objectFit: file.isVisualThumb ? "cover" : "contain",
                          }}
                        />
                      ) : file.isDir ? (
                        <Folder size={isList ? 14 : 20} color="var(--accent)" />
                      ) : (
                        <FolderOpen size={isList ? 14 : 18} color="rgba(255,255,255,0.75)" />
                      )}
                    </div>
                    <div
                      style={{
                        minWidth: 0,
                        flex: isList ? 1 : undefined,
                        width: isList ? undefined : "100%",
                        display: "flex",
                        flexDirection: "column",
                      }}
                    >
                      <span
                        style={{
                          fontSize: isList ? 11.5 : 10,
                          fontWeight: 560,
                          color: "rgba(255,255,255,0.92)",
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {file.name}
                      </span>
                      {isList && file.sizeLabel && (
                        <span style={{ fontSize: 9.5, color: "rgba(255,255,255,0.52)" }}>
                          {file.sizeLabel}
                        </span>
                      )}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        );
      })()}

      {stackCtxMenu && (
        <div
          className="dock-context-menu"
          onClick={(e) => e.stopPropagation()}
          style={{
            position: "absolute",
            left: Math.max(
              8,
              Math.min(winWidth - STACK_MENU_W - 8, stackCtxMenu.centerX - STACK_MENU_W * 0.5)
            ),
            top: Math.max(8, stackCtxMenu.anchorY - STACK_MENU_H - 10),
            width: STACK_MENU_W,
            padding: 6,
            borderRadius: 14,
            display: "flex",
            flexDirection: "column",
            gap: 2,
            zIndex: 7,
          }}
        >
          <div
            style={{
              fontSize: 10.5,
              fontWeight: 650,
              color: "rgba(255,255,255,0.55)",
              padding: "3px 8px 4px",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              borderBottom: "1px solid rgba(255,255,255,0.1)",
              marginBottom: 2,
            }}
          >
            {stackCtxMenu.stack.name}
          </div>
          <button
            type="button"
            className="dock-menu-btn"
            onClick={() => {
              const p = stackCtxMenu.stack.path;
              onCloseStackCtxMenu();
              void invoke("open_file_default", { path: p }).catch(onShowToast);
            }}
          >
            <FolderOpen size={12} /> {t("dock.openFolder")}
          </button>
          <button
            type="button"
            className="dock-menu-btn"
            onClick={() => onToggleStackViewMode(stackCtxMenu.stack)}
          >
            {stackCtxMenu.stack.viewMode === "list" ? (
              <>
                <LayoutGrid size={12} /> {t("dock.gridView")}
              </>
            ) : (
              <>
                <List size={12} /> {t("dock.listView")}
              </>
            )}
          </button>
          <button
            type="button"
            className="dock-menu-btn danger"
            onClick={() => onRemoveStack(stackCtxMenu.stack.id)}
          >
            <Trash2 size={12} /> {t("dock.removeStack")}
          </button>
        </div>
      )}
    </>
  );
}
