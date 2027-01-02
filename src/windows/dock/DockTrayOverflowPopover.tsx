import { invoke } from "@tauri-apps/api/core";
import { AppWindow, FolderOpen, RefreshCw, Shield, X } from "lucide-react";
import type { RefObject } from "react";
import {
  TRAY_MENU_W,
  computeTrayMenuHeight,
  type AppsTranslator,
  type BackgroundAppDto,
  type TrayContextMenuState,
} from "./types";

export interface DockTrayOverflowPopoverProps {
  trayOverflowShellRef: RefObject<HTMLDivElement | null>;
  trayGeom: { tx: number; ty: number; tw: number; th: number };
  trayOverflowApps: BackgroundAppDto[];
  loadingTrayApps: boolean;
  trayCtxMenu: TrayContextMenuState | null;
  onTrayCtxMenuChange: (next: TrayContextMenuState | null) => void;
  onRefresh: () => void;
  onClosePanel: () => void;
  onScheduleTrayRefresh: () => void;
  onShowToast: (err: unknown) => void;
  t: AppsTranslator;
}

export function DockTrayOverflowPopover({
  trayOverflowShellRef,
  trayGeom,
  trayOverflowApps,
  loadingTrayApps,
  trayCtxMenu,
  onTrayCtxMenuChange,
  onRefresh,
  onClosePanel,
  onScheduleTrayRefresh,
  onShowToast,
  t,
}: DockTrayOverflowPopoverProps) {
  return (
    <div
      ref={trayOverflowShellRef}
      onClick={(e) => {
        e.stopPropagation();
        if (trayCtxMenu) onTrayCtxMenuChange(null);
      }}
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        width: trayGeom.tw,
        height: trayGeom.th,
        borderRadius: 20,
        overflow: "visible",
        transformOrigin: "0 0",
        contain: "layout style",
        opacity: 0,
        pointerEvents: "none",
        zIndex: 4,
      }}
    >
      <div
        style={{
          width: "100%",
          height: "100%",
          padding: "10px 12px 12px",
          borderRadius: 20,
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
          gap: 8,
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
          <span
            style={{
              fontSize: 11.5,
              fontWeight: 650,
              color: "rgba(255,255,255,0.88)",
              letterSpacing: "0.01em",
            }}
          >
            {t("dock.backgroundApps")}
          </span>
          <button
            type="button"
            className="shelf-icon-btn"
            onClick={(e) => {
              e.stopPropagation();
              onRefresh();
            }}
            disabled={loadingTrayApps}
            title={t("dock.refresh")}
            aria-label={t("dock.refreshBgAria")}
            style={{ opacity: loadingTrayApps ? 0.5 : 1 }}
          >
            <RefreshCw size={12} className={loadingTrayApps ? "spin-anim" : undefined} />
          </button>
        </div>

        {trayOverflowApps.length === 0 ? (
          <div
            style={{
              flex: 1,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: 11.5,
              color: "rgba(255,255,255,0.58)",
              textAlign: "center",
              padding: "0 8px",
            }}
          >
            {loadingTrayApps ? t("dock.scanning") : t("dock.noHiddenApps")}
          </div>
        ) : (
          <div
            className="glass-scroll"
            style={{
              flex: 1,
              minHeight: 0,
              display: "grid",
              gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
              gap: 8,
              alignContent: "start",
            }}
          >
            {trayOverflowApps.map((app, idx) => (
              <button
                key={app.id}
                type="button"
                className="tray-overflow-tile tray-tile-enter"
                style={idx < 12 ? { animationDelay: `${idx * 18}ms` } : undefined}
                title={app.tooltip || app.name}
                aria-label={app.tooltip || app.name}
                onClick={(e) => {
                  e.stopPropagation();
                  onTrayCtxMenuChange(null);
                  invoke("activate_background_app", {
                    exePath: app.exePath,
                    hwnds: app.hwnds,
                    elevated: app.elevated,
                    isSelf: app.isSelf,
                  })
                    .then(() => onClosePanel())
                    .catch(onShowToast);
                }}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    e.stopPropagation();
                  }
                }}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    e.stopPropagation();
                    onTrayCtxMenuChange(null);
                    if (app.isSelf) return;
                    invoke("close_background_app", {
                      pids: app.pids,
                      hwnds: app.hwnds,
                      force: false,
                      elevated: app.elevated,
                    })
                      .then(() => onScheduleTrayRefresh())
                      .catch(onShowToast);
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const shellRect = trayOverflowShellRef.current?.getBoundingClientRect();
                  const relX = shellRect ? e.clientX - shellRect.left : trayGeom.tw * 0.5;
                  const relY = shellRect ? e.clientY - shellRect.top : trayGeom.th * 0.5;
                  const menuH = computeTrayMenuHeight(app);
                  const maxX = Math.max(6, trayGeom.tw - TRAY_MENU_W - 6);
                  const x = Math.max(6, Math.min(maxX, relX));
                  let y = relY;
                  if (y + menuH > trayGeom.th - 6) {
                    y = relY - menuH;
                  }
                  const maxY = trayGeom.th - menuH - 6;
                  const minY = Math.min(maxY, Math.max(6 - trayGeom.ty, -(menuH - 12)));
                  y = Math.max(minY, Math.min(maxY, y));
                  onTrayCtxMenuChange({ app, x, y });
                }}
              >
                {app.iconDataUrl ? (
                  <img
                    src={app.iconDataUrl}
                    alt=""
                    draggable={false}
                    style={{
                      width: 24,
                      height: 24,
                      objectFit: "contain",
                    }}
                  />
                ) : (
                  <AppWindow size={20} color="rgba(255,255,255,0.82)" />
                )}
                {app.elevated && (
                  <span className="tray-overflow-shield" title={t("dock.requiresElevation")}>
                    <Shield size={8} strokeWidth={2.5} />
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
      </div>

      {trayCtxMenu && (
        <div
          className="tray-overflow-menu"
          style={{
            left: trayCtxMenu.x,
            top: trayCtxMenu.y,
            width: TRAY_MENU_W,
          }}
          onMouseDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div
            style={{
              fontSize: 10.5,
              fontWeight: 650,
              color: "rgba(255,255,255,0.58)",
              padding: "2px 8px 4px",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              borderBottom: "1px solid rgba(255,255,255,0.1)",
              marginBottom: 1,
            }}
          >
            {trayCtxMenu.app.name}
          </div>
          {trayCtxMenu.app.isSelf ? (
            <button
              type="button"
              className="dock-menu-btn danger"
              onMouseDown={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
              onClick={(e) => {
                e.stopPropagation();
                onTrayCtxMenuChange(null);
                void invoke("quit_app").catch(onShowToast);
              }}
            >
              <X size={12} /> {t("dock.quitApp")}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="dock-menu-btn"
                onMouseDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  const app = trayCtxMenu.app;
                  onTrayCtxMenuChange(null);
                  invoke("activate_background_app", {
                    exePath: app.exePath,
                    hwnds: app.hwnds,
                    elevated: app.elevated,
                    isSelf: app.isSelf,
                  })
                    .then(() => onClosePanel())
                    .catch(onShowToast);
                }}
              >
                <AppWindow size={12} /> {t("dock.showOrOpen")}
              </button>
              <button
                type="button"
                className="dock-menu-btn"
                onMouseDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  const app = trayCtxMenu.app;
                  onTrayCtxMenuChange(null);
                  invoke("close_background_app", {
                    pids: app.pids,
                    hwnds: app.hwnds,
                    force: false,
                    elevated: app.elevated,
                  })
                    .then(() => onScheduleTrayRefresh())
                    .catch(onShowToast);
                }}
              >
                <X size={12} /> {t("dock.close")}
              </button>
              <button
                type="button"
                className="dock-menu-btn danger"
                onMouseDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  const app = trayCtxMenu.app;
                  onTrayCtxMenuChange(null);
                  invoke("close_background_app", {
                    pids: app.pids,
                    hwnds: app.hwnds,
                    force: true,
                    elevated: app.elevated,
                  })
                    .then(() => onScheduleTrayRefresh())
                    .catch(onShowToast);
                }}
              >
                <X size={12} /> {t("dock.forceClose")}
              </button>
              {trayCtxMenu.app.exePath && (
                <button
                  type="button"
                  className="dock-menu-btn"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    const exePath = trayCtxMenu.app.exePath;
                    onTrayCtxMenuChange(null);
                    void invoke("reveal_in_explorer", { path: exePath }).catch(onShowToast);
                  }}
                >
                  <FolderOpen size={12} /> {t("dock.openLocation")}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
