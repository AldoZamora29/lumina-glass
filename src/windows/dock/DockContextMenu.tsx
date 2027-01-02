import { invoke } from "@tauri-apps/api/core";
import { AppWindow, ExternalLink, Pin, PinOff, X } from "lucide-react";
import {
  MENU_W,
  computeMenuHeight,
  type AppsTranslator,
  type ContextMenuState,
  type DockItemDto,
} from "./types";

export interface DockContextMenuProps {
  contextMenu: ContextMenuState;
  winWidth: number;
  onClose: () => void;
  onActivate: (item: DockItemDto) => void;
  onItemsChange: (items: DockItemDto[]) => void;
  onShowToast: (err: unknown) => void;
  t: AppsTranslator;
}

export function DockContextMenu({
  contextMenu,
  winWidth,
  onClose,
  onActivate,
  onItemsChange,
  onShowToast,
  t,
}: DockContextMenuProps) {
  return (
    <div
      className="dock-context-menu"
      onClick={(e) => e.stopPropagation()}
      style={{
        position: "absolute",
        left: Math.max(8, Math.min(winWidth - MENU_W - 8, contextMenu.centerX - MENU_W / 2)),
        top: Math.max(8, contextMenu.anchorY - computeMenuHeight(contextMenu.item) - 10),
        width: MENU_W,
        padding: 6,
        borderRadius: 14,
        display: "flex",
        flexDirection: "column",
        gap: 2,
        zIndex: 5,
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
        {contextMenu.item.name}
      </div>

      <button
        type="button"
        className="dock-menu-btn"
        onClick={() => onActivate(contextMenu.item)}
      >
        <AppWindow size={12} /> {contextMenu.item.running ? t("dock.focusWindow") : t("dock.open")}
      </button>

      {contextMenu.item.exePath && (
        <button
          type="button"
          className="dock-menu-btn"
          onClick={() => {
            const id = contextMenu.item.id;
            onClose();
            void invoke<DockItemDto[]>("dock_launch_new", { idOrPath: id })
              .then(onItemsChange)
              .catch(() => {});
          }}
        >
          <ExternalLink size={12} /> {t("dock.newWindow")}
        </button>
      )}

      {contextMenu.item.pinned ? (
        <button
          type="button"
          className="dock-menu-btn"
          onClick={() => {
            const id = contextMenu.item.id;
            onClose();
            void invoke<DockItemDto[]>("dock_unpin_item", { id })
              .then(onItemsChange)
              .catch(() => {});
          }}
        >
          <PinOff size={12} /> {t("lp.unpinFromDock")}
        </button>
      ) : (
        contextMenu.item.exePath && (
          <button
            type="button"
            className="dock-menu-btn"
            onClick={() => {
              const { exePath, name } = contextMenu.item;
              onClose();
              void invoke<DockItemDto[]>("dock_pin_item", { path: exePath, name })
                .then(onItemsChange)
                .catch(() => {});
            }}
          >
            <Pin size={12} /> {t("dock.pinInDock")}
          </button>
        )
      )}

      {contextMenu.item.running && (
        <button
          type="button"
          className="dock-menu-btn danger"
          onClick={() => {
            const id = contextMenu.item.id;
            onClose();
            void invoke<DockItemDto[]>("dock_close_item", { id })
              .then(onItemsChange)
              .catch(onShowToast);
          }}
        >
          <X size={12} />{" "}
          {contextMenu.item.windowCount > 1 ? t("dock.closeWindows") : t("dock.closeWindow")}
        </button>
      )}
    </div>
  );
}
