import { invoke } from "@tauri-apps/api/core";
import {
  Archive,
  Check,
  Clipboard,
  Copy,
  ExternalLink,
  FolderOpen,
  GripVertical,
  Image as ImageIcon,
  Link2,
  Loader2,
  Pin,
  QrCode,
  Trash2,
  UploadCloud,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { QrCodeSvg } from "../../components/QrCodeSvg";
import {
  useLiquidPillSpring,
  useMeasuredPillTarget,
} from "../../components/useLiquidPillSpring";
import { createTranslator, type ResolvedLanguage } from "../../shared/i18n";
import { NOTCH_I18N } from "../../shared/i18n/notch";
import type { NotchLiquidUiStyle } from "../../shared/settings";

export interface LanDropSessionDto {
  active: boolean;
  url: string;
  label: string;
  expiresAtMs: number;
  kind: string;
}

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "bmp", "gif"]);

function isImageFile(file: ShelfFileInfo): boolean {
  if (file.isDir) return false;
  const ext = (file.ext || "").trim().replace(/^\./, "").toLowerCase();
  return IMAGE_EXTS.has(ext);
}

function formatTtl(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function extractErrorMsg(err: unknown, fallback: string): string {
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return fallback;
}

export interface ShelfFileInfo {
  path: string;
  name: string;
  ext: string;
  sizeBytes: number;
  sizeLabel: string;
  isDir: boolean;
  exists: boolean;
  thumbnailDataUrl?: string | null;
  isVisualThumb?: boolean;
}

export interface ClipboardEntryDto {
  id: number;
  kind: "text" | "link" | "image" | "files";
  preview: string;
  fullText: string | null;
  imageDataUrl: string | null;
  filePaths: string[];
  pinned: boolean;
  timestampMs: number;
}

interface ShelfTabProps {
  lang?: ResolvedLanguage;
  liquidStyle?: NotchLiquidUiStyle;
  subTab: "files" | "clipboard";
  onSubTabChange: (t: "files" | "clipboard") => void;
  shelfFiles: ShelfFileInfo[];
  isDragHovering: boolean;
  clipboard: ClipboardEntryDto[];
  onStartDragOut: (paths: string[]) => void;
  onCopyFiles: (paths: string[]) => void;
  onRevealFile: (path: string) => void;
  onOpenFile: (path: string) => void;
  onRemoveFile: (path: string) => void;
  onClearFiles: () => void;
  onAddShelfFiles?: (files: ShelfFileInfo[]) => void;
  onPasteClipboardFiles: () => void;
  onRestoreClip: (id: number) => void;
  onTogglePinClip: (id: number) => void;
  onRemoveClip: (id: number) => void;
  onClearClips: () => void;
}

export function ShelfTab({
  lang = "es",
  liquidStyle = "liquid",
  subTab,
  onSubTabChange,
  shelfFiles,
  isDragHovering,
  clipboard,
  onStartDragOut,
  onCopyFiles,
  onRevealFile,
  onOpenFile,
  onRemoveFile,
  onClearFiles,
  onAddShelfFiles,
  onPasteClipboardFiles,
  onRestoreClip,
  onTogglePinClip,
  onRemoveClip,
  onClearClips,
}: ShelfTabProps) {
  const [copiedId, setCopiedId] = useState<number | string | null>(null);
  const [subDir, setSubDir] = useState<1 | -1>(subTab === "clipboard" ? 1 : -1);
  const [hoveredRemoveKey, setHoveredRemoveKey] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lanDrop, setLanDrop] = useState<LanDropSessionDto | null>(null);
  const [lanNowMs, setLanNowMs] = useState<number>(() => Date.now());
  const [splashActive, setSplashActive] = useState(false);
  const [freshPaths, setFreshPaths] = useState<Set<string>>(() => new Set());
  const prevSubTabRef = useRef<"files" | "clipboard">(subTab);
  const subTabBtnRefs = useRef<Partial<Record<"files" | "clipboard", HTMLButtonElement | null>>>({});
  const prevFilePathsRef = useRef<Set<string>>(new Set(shelfFiles.map((f) => f.path)));
  const splashTimerRef = useRef<number | null>(null);
  const dragStartRef = useRef<{ x: number; y: number; paths: string[] } | null>(null);
  const suppressClickRef = useRef(false);
  const copiedTimerRef = useRef<number | null>(null);
  const errorTimerRef = useRef<number | null>(null);
  const t = useMemo(() => createTranslator(NOTCH_I18N, lang), [lang]);
  const subTabPillTarget = useMeasuredPillTarget(
    subTab,
    (k) => subTabBtnRefs.current[k as "files" | "clipboard"],
    [shelfFiles.length, clipboard.length, lang],
    true
  );
  const subTabPillRef = useLiquidPillSpring({
    target: subTabPillTarget,
    style: liquidStyle,
    enabled: true,
  });

  useEffect(() => {
    const prev = prevFilePathsRef.current;
    const added = new Set<string>();
    for (const f of shelfFiles) {
      if (!prev.has(f.path)) {
        added.add(f.path);
      }
    }
    prevFilePathsRef.current = new Set(shelfFiles.map((f) => f.path));
    if (added.size > 0) {
      setFreshPaths(added);
      setSplashActive(true);
      if (splashTimerRef.current !== null) {
        window.clearTimeout(splashTimerRef.current);
      }
      splashTimerRef.current = window.setTimeout(() => {
        splashTimerRef.current = null;
        setSplashActive(false);
        setFreshPaths(new Set());
      }, 540);
    }
  }, [shelfFiles]);

  useEffect(() => {
    return () => {
      if (splashTimerRef.current !== null) {
        window.clearTimeout(splashTimerRef.current);
        splashTimerRef.current = null;
      }
    };
  }, []);

  const showError = (err: unknown, fallback: string) => {
    setErrorMsg(extractErrorMsg(err, fallback));
    if (errorTimerRef.current) {
      window.clearTimeout(errorTimerRef.current);
    }
    errorTimerRef.current = window.setTimeout(() => {
      errorTimerRef.current = null;
      setErrorMsg(null);
    }, 3500);
  };

  useEffect(() => {
    if (!lanDrop?.active) return;
    setLanNowMs(Date.now());
    const id = window.setInterval(() => {
      const now = Date.now();
      setLanNowMs(now);
      if (lanDrop.expiresAtMs > 0 && now >= lanDrop.expiresAtMs) {
        setLanDrop(null);
        void invoke("stop_lan_drop").catch(() => {});
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [lanDrop]);

  const handleConvertImage = async (file: ShelfFileInfo, targetFormat: "png" | "jpg" | "webp") => {
    const key = `conv:${file.path}:${targetFormat}`;
    if (busyKey !== null) return;
    setBusyKey(key);
    setErrorMsg(null);
    try {
      const created = await invoke<ShelfFileInfo>("convert_shelf_image", {
        path: file.path,
        targetFormat,
      });
      if (created) onAddShelfFiles?.([created]);
    } catch (err) {
      showError(err, t("shelf.err.convert", { fmt: targetFormat.toUpperCase() }));
    } finally {
      setBusyKey((cur) => (cur === key ? null : cur));
    }
  };

  const handleResizeImage = async (file: ShelfFileInfo, scalePct: number) => {
    const key = `resize:${file.path}:${scalePct}`;
    if (busyKey !== null) return;
    setBusyKey(key);
    setErrorMsg(null);
    try {
      const created = await invoke<ShelfFileInfo>("resize_shelf_image", {
        path: file.path,
        scalePct,
      });
      if (created) onAddShelfFiles?.([created]);
    } catch (err) {
      showError(err, t("shelf.err.resize"));
    } finally {
      setBusyKey((cur) => (cur === key ? null : cur));
    }
  };

  const handleZipPaths = async (paths: string[], key: string) => {
    if (busyKey !== null || paths.length === 0) return;
    setBusyKey(key);
    setErrorMsg(null);
    try {
      const created = await invoke<ShelfFileInfo>("compress_shelf_zip", { paths });
      if (created) onAddShelfFiles?.([created]);
    } catch (err) {
      showError(err, t("shelf.err.zip"));
    } finally {
      setBusyKey((cur) => (cur === key ? null : cur));
    }
  };

  const handleCopyPath = async (file: ShelfFileInfo) => {
    try {
      await invoke("copy_text_to_clipboard", { text: file.path });
      flashCopied(`path:${file.path}`);
    } catch (err) {
      showError(err, t("shelf.err.copyPath"));
    }
  };

  const handleCopyLanUrl = async (url: string) => {
    try {
      await invoke("copy_text_to_clipboard", { text: url });
      flashCopied("lan-url");
    } catch (err) {
      showError(err, t("shelf.err.copyLanUrl"));
    }
  };

  const handleLanDropFile = async (file: ShelfFileInfo) => {
    const key = `qr:${file.path}`;
    if (busyKey !== null) return;
    setBusyKey(key);
    setErrorMsg(null);
    try {
      const session = await invoke<LanDropSessionDto>("start_lan_drop_file", {
        path: file.path,
      });
      if (session?.active) {
        setLanNowMs(Date.now());
        setLanDrop(session);
      }
    } catch (err) {
      showError(err, t("shelf.err.lanFile"));
    } finally {
      setBusyKey((cur) => (cur === key ? null : cur));
    }
  };

  const handleLanDropText = async (item: ClipboardEntryDto) => {
    const key = `qr-clip:${item.id}`;
    if (busyKey !== null) return;
    setBusyKey(key);
    setErrorMsg(null);
    try {
      const text = item.fullText ?? item.preview;
      const session = await invoke<LanDropSessionDto>("start_lan_drop_text", {
        text,
        label: item.preview.slice(0, 48),
      });
      if (session?.active) {
        setLanNowMs(Date.now());
        setLanDrop(session);
      }
    } catch (err) {
      showError(err, t("shelf.err.lanText"));
    } finally {
      setBusyKey((cur) => (cur === key ? null : cur));
    }
  };

  const handleStopLanDrop = async () => {
    setLanDrop(null);
    try {
      await invoke("stop_lan_drop");
    } catch {
      // Ignore cleanup errors
    }
  };

  useEffect(() => {
    if (prevSubTabRef.current !== subTab) {
      setSubDir(subTab === "clipboard" ? 1 : -1);
      prevSubTabRef.current = subTab;
    }
  }, [subTab]);

  const switchSubTab = (next: "files" | "clipboard") => {
    if (next === subTab) return;
    setSubDir(next === "clipboard" ? 1 : -1);
    prevSubTabRef.current = next;
    onSubTabChange(next);
  };

  useEffect(() => {
    const clearDrag = () => {
      dragStartRef.current = null;
    };
    window.addEventListener("blur", clearDrag);
    return () => {
      window.removeEventListener("blur", clearDrag);
      if (copiedTimerRef.current) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      if (errorTimerRef.current) {
        window.clearTimeout(errorTimerRef.current);
        errorTimerRef.current = null;
      }
    };
  }, []);

  const flashCopied = (key: number | string) => {
    setCopiedId(key);
    if (copiedTimerRef.current) {
      window.clearTimeout(copiedTimerRef.current);
    }
    copiedTimerRef.current = window.setTimeout(() => {
      setCopiedId((cur) => (cur === key ? null : cur));
      copiedTimerRef.current = null;
    }, 1200);
  };

  const hasClipboardFiles = clipboard.some((c) => c.kind === "files" && c.filePaths.length > 0);
  const lanRemainingMs = lanDrop?.expiresAtMs ? Math.max(0, lanDrop.expiresAtMs - lanNowMs) : 0;

  const pillBtnStyle = {
    border: "1px solid rgba(255, 255, 255, 0.13)",
    background: "rgba(255, 255, 255, 0.065)",
    color: "rgba(255, 255, 255, 0.84)",
    borderRadius: 6,
    padding: "1.5px 5.5px",
    fontSize: 9,
    fontWeight: 650,
    letterSpacing: "0.02em",
    cursor: "pointer",
    display: "inline-flex",
    alignItems: "center",
    gap: 2.5,
    lineHeight: 1.25,
    fontFamily: "inherit",
    transition: "background 130ms ease, border-color 130ms ease, color 130ms ease",
  } as const;

  return (
    <div style={{ position: "relative", flex: 1, display: "flex", flexDirection: "column", gap: 8, minHeight: 0 }}>
      {errorMsg && (
        <div
          style={{
            position: "absolute",
            bottom: 8,
            left: 8,
            right: 8,
            zIndex: 25,
            padding: "5px 9px",
            borderRadius: 9,
            background: "rgba(127, 29, 29, 0.9)",
            border: "1px solid rgba(248, 113, 113, 0.45)",
            color: "#fee2e2",
            fontSize: 10,
            fontWeight: 600,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            backdropFilter: "blur(14px)",
          }}
        >
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {errorMsg}
          </span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            style={{
              border: "none",
              background: "transparent",
              color: "#fecaca",
              cursor: "pointer",
              padding: 0,
              display: "inline-flex",
            }}
          >
            <X size={11} />
          </button>
        </div>
      )}

      {/* Top Sub-Tab Switcher + Contextual Action */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <div className="shelf-seg-track">
          {subTabPillTarget.ready && (
            <span
              ref={subTabPillRef}
              className="shelf-seg-indicator liquid-pill-indicator"
              aria-hidden="true"
            />
          )}
          <button
            ref={(el) => {
              subTabBtnRefs.current.files = el;
            }}
            type="button"
            className={`shelf-seg-btn ${subTab === "files" ? "active" : ""}`}
            onClick={() => switchSubTab("files")}
          >
            <FolderOpen size={12} /> {t("shelf.tab.files", { count: shelfFiles.length })}
          </button>
          <button
            ref={(el) => {
              subTabBtnRefs.current.clipboard = el;
            }}
            type="button"
            className={`shelf-seg-btn ${subTab === "clipboard" ? "active" : ""}`}
            onClick={() => switchSubTab("clipboard")}
          >
            <Clipboard size={12} /> {t("shelf.tab.clipboard", { count: clipboard.length })}
          </button>
        </div>

        {subTab === "files" ? (
          <div style={{ display: "flex", gap: 5 }}>
            {shelfFiles.length > 1 && (
              <button
                type="button"
                className="shelf-seg-btn"
                disabled={busyKey !== null}
                onClick={() => {
                  void handleZipPaths(
                    shelfFiles.map((f) => f.path),
                    "zip-all"
                  );
                }}
                title={t("shelf.zipAllTooltip")}
              >
                {busyKey === "zip-all" ? (
                  <Loader2 size={11} className="spin-anim" />
                ) : (
                  <Archive size={11} />
                )}
                ZIP
              </button>
            )}
            {shelfFiles.length > 1 && (
              <button
                type="button"
                className="shelf-seg-btn"
                onPointerDown={(e) => {
                  if (e.button !== 0) return;
                  suppressClickRef.current = false;
                  dragStartRef.current = {
                    x: e.clientX,
                    y: e.clientY,
                    paths: shelfFiles.map((f) => f.path),
                  };
                }}
                onPointerMove={(e) => {
                  if ((e.buttons & 1) !== 1) {
                    dragStartRef.current = null;
                    return;
                  }
                  const st = dragStartRef.current;
                  if (!st) return;
                  if (Math.hypot(e.clientX - st.x, e.clientY - st.y) > 5) {
                    dragStartRef.current = null;
                    suppressClickRef.current = true;
                    onStartDragOut(st.paths);
                  }
                }}
                onPointerUp={() => {
                  dragStartRef.current = null;
                }}
                onPointerCancel={() => {
                  dragStartRef.current = null;
                }}
                onClick={() => {
                  if (suppressClickRef.current) {
                    suppressClickRef.current = false;
                    return;
                  }
                  onCopyFiles(shelfFiles.map((f) => f.path));
                  flashCopied("all-files");
                }}
                title={t("shelf.dragAllTooltip")}
              >
                {copiedId === "all-files" ? (
                  <Check size={11} color="#34d399" className="copy-check-pop" />
                ) : (
                  <GripVertical size={11} />
                )}
                {t("shelf.all")}
              </button>
            )}
            {shelfFiles.length > 0 && (
              <button
                type="button"
                className="shelf-seg-btn"
                onClick={onClearFiles}
                title={t("shelf.clearFilesTooltip")}
              >
                <Trash2 size={11} /> {t("shelf.clear")}
              </button>
            )}
          </div>
        ) : (
          clipboard.length > 0 && (
            <button
              type="button"
              className="shelf-seg-btn"
              onClick={onClearClips}
              title={t("shelf.clearClipsTooltip")}
            >
              <Trash2 size={11} /> {t("shelf.clear")}
            </button>
          )
        )}
      </div>

      {/* FILES SHELF VIEW */}
      {subTab === "files" && (
        <div
          key={subTab}
          className={`glass-tile glass-scroll shelf-subtab-panel ${isDragHovering ? "shelf-liquid-tension" : ""} ${splashActive ? "shelf-drop-splash" : ""}`.trim()}
          style={{
            flex: 1,
            minHeight: 0,
            padding: 8,
            display: "flex",
            flexDirection: "column",
            gap: 6,
            borderColor: isDragHovering ? "var(--accent-border)" : undefined,
            background: isDragHovering ? "var(--accent-soft)" : undefined,
            boxShadow: isDragHovering ? "inset 0 0 24px var(--accent-soft)" : undefined,
            transition: "border-color 140ms ease, background 140ms ease",
            ["--sub-dir" as string]: subDir,
          }}
        >
          {shelfFiles.length === 0 ? (
            <div
              style={{
                flex: 1,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                textAlign: "center",
                gap: 7,
                padding: 12,
                color: isDragHovering ? "var(--accent)" : "var(--text-secondary)",
              }}
            >
              <UploadCloud
                size={26}
                className={isDragHovering ? "shelf-drag-cloud" : undefined}
                color={isDragHovering ? "var(--accent)" : "rgba(255,255,255,0.5)"}
              />
              <div style={{ fontSize: 12, fontWeight: 600, color: "rgba(255,255,255,0.9)" }}>
                {isDragHovering ? t("shelf.emptyDropTitle") : t("shelf.emptyTitle")}
              </div>
              <div style={{ fontSize: 10.5, lineHeight: 1.35, maxWidth: 330 }}>
                {t("shelf.emptyBody")}
              </div>
              {hasClipboardFiles && (
                <button
                  type="button"
                  className="shelf-seg-btn active"
                  onClick={onPasteClipboardFiles}
                >
                  <Clipboard size={11} /> {t("shelf.addFromClipboard")}
                </button>
              )}
            </div>
          ) : (
            shelfFiles.map((file, i) => (
              <div
                key={file.path}
                className={`shelf-row ${freshPaths.has(file.path) ? "shelf-droplet-pop" : i < 8 ? "shelf-item-enter" : ""}`.trim()}
                onPointerDown={(e) => {
                  if (e.button !== 0) return;
                  if ((e.target as HTMLElement).closest("button")) return;
                  dragStartRef.current = {
                    x: e.clientX,
                    y: e.clientY,
                    paths: [file.path],
                  };
                }}
                onPointerMove={(e) => {
                  if ((e.buttons & 1) !== 1) {
                    dragStartRef.current = null;
                    return;
                  }
                  const st = dragStartRef.current;
                  if (!st) return;
                  if (Math.hypot(e.clientX - st.x, e.clientY - st.y) > 6) {
                    dragStartRef.current = null;
                    onStartDragOut(st.paths);
                  }
                }}
                onPointerUp={() => {
                  dragStartRef.current = null;
                }}
                onPointerCancel={() => {
                  dragStartRef.current = null;
                }}
                title={t("shelf.rowDragTooltip")}
                style={{
                  padding: "6px 8px",
                  display: "flex",
                  flexDirection: "column",
                  gap: 5,
                  cursor: "grab",
                  animationDelay: i < 8 ? `${i * 26}ms` : undefined,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", minWidth: 0 }}>
                  <GripVertical size={13} color="rgba(255,255,255,0.35)" style={{ flexShrink: 0 }} />
                  {file.thumbnailDataUrl ? (
                    <div
                      style={{
                        width: 34,
                        height: 34,
                        borderRadius: 9,
                        overflow: "hidden",
                        background: "rgba(255, 255, 255, 0.06)",
                        border: "1px solid rgba(255, 255, 255, 0.14)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                      }}
                    >
                      <img
                        src={file.thumbnailDataUrl}
                        alt=""
                        draggable={false}
                        style={{
                          width: "100%",
                          height: "100%",
                          objectFit: file.isVisualThumb ? "cover" : "contain",
                          padding: file.isVisualThumb ? 0 : 3,
                        }}
                      />
                    </div>
                  ) : (
                    <span
                      style={{
                        fontSize: 9.5,
                        fontWeight: 700,
                        padding: "2px 6px",
                        borderRadius: 6,
                        background: file.isDir ? "rgba(251, 191, 36, 0.16)" : "var(--accent-soft)",
                        color: file.isDir ? "#fde68a" : "var(--accent)",
                        flexShrink: 0,
                      }}
                    >
                      {file.ext.slice(0, 5)}
                    </span>
                  )}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                      style={{
                        fontSize: 11.5,
                        fontWeight: 600,
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {file.name}
                    </div>
                    <div style={{ fontSize: 10, color: "var(--text-secondary)" }}>
                      {file.isDir ? t("shelf.folder") : `${file.ext} · ${file.sizeLabel}`}
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="shelf-icon-btn"
                      title={t("shelf.copyFile")}
                      onClick={() => {
                        onCopyFiles([file.path]);
                        flashCopied(file.path);
                      }}
                    >
                      {copiedId === file.path ? (
                        <Check size={12} color="#34d399" className="copy-check-pop" />
                      ) : (
                        <Copy size={12} />
                      )}
                    </button>
                    <button
                      type="button"
                      className="shelf-icon-btn"
                      title={t("shelf.revealExplorer")}
                      onClick={() => onRevealFile(file.path)}
                    >
                      <FolderOpen size={12} />
                    </button>
                    <button
                      type="button"
                      className="shelf-icon-btn"
                      title={t("shelf.openFile")}
                      onClick={() => onOpenFile(file.path)}
                    >
                      <ExternalLink size={12} />
                    </button>
                    <button
                      type="button"
                      className="shelf-icon-btn"
                      title={t("shelf.removeFromShelf")}
                      onMouseEnter={() => setHoveredRemoveKey(`file:${file.path}`)}
                      onMouseLeave={() => setHoveredRemoveKey(null)}
                      onClick={() => onRemoveFile(file.path)}
                      style={{
                        background:
                          hoveredRemoveKey === `file:${file.path}`
                            ? "rgba(239, 68, 68, 0.22)"
                            : undefined,
                        color:
                          hoveredRemoveKey === `file:${file.path}` ? "#fca5a5" : undefined,
                        transition: "background 140ms ease, color 140ms ease",
                      }}
                    >
                      <X size={12} />
                    </button>
                  </div>
                </div>

                {/* Inline Drop Actions pills */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    flexWrap: "wrap",
                    gap: 4,
                    paddingLeft: 21,
                  }}
                >
                  {isImageFile(file) && (
                    <>
                      {(["png", "jpg", "webp"] as const).map((fmt) => {
                        const k = `conv:${file.path}:${fmt}`;
                        return (
                          <button
                            key={fmt}
                            type="button"
                            className="glass-press"
                            disabled={busyKey !== null}
                            style={pillBtnStyle}
                            title={t("shelf.convertTo", { fmt: fmt.toUpperCase() })}
                            onClick={() => {
                              void handleConvertImage(file, fmt);
                            }}
                          >
                            {busyKey === k && <Loader2 size={8} className="spin-anim" />}
                            {fmt.toUpperCase()}
                          </button>
                        );
                      })}
                      <button
                        type="button"
                        className="glass-press"
                        disabled={busyKey !== null}
                        style={pillBtnStyle}
                        title={t("shelf.resize50")}
                        onClick={() => {
                          void handleResizeImage(file, 50);
                        }}
                      >
                        {busyKey === `resize:${file.path}:50` && (
                          <Loader2 size={8} className="spin-anim" />
                        )}
                        50%
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="glass-press"
                    disabled={busyKey !== null}
                    style={pillBtnStyle}
                    title={t("shelf.zipOne")}
                    onClick={() => {
                      void handleZipPaths([file.path], `zip:${file.path}`);
                    }}
                  >
                    {busyKey === `zip:${file.path}` ? (
                      <Loader2 size={8} className="spin-anim" />
                    ) : (
                      <Archive size={8.5} />
                    )}
                    ZIP
                  </button>
                  <button
                    type="button"
                    className="glass-press"
                    style={pillBtnStyle}
                    title={t("shelf.copyFullPath")}
                    onClick={() => {
                      void handleCopyPath(file);
                    }}
                  >
                    {copiedId === `path:${file.path}` ? (
                      <Check size={8.5} color="#34d399" className="copy-check-pop" />
                    ) : (
                      <Copy size={8.5} />
                    )}
                    {t("shelf.path")}
                  </button>
                  {!file.isDir && (
                    <button
                      type="button"
                      className="glass-press"
                      disabled={busyKey !== null}
                      style={{
                        ...pillBtnStyle,
                        borderColor: "var(--accent-border)",
                        color: "var(--accent)",
                        background: "var(--accent-soft)",
                      }}
                      title={t("shelf.qrShareFile")}
                      onClick={() => {
                        void handleLanDropFile(file);
                      }}
                    >
                      {busyKey === `qr:${file.path}` ? (
                        <Loader2 size={8.5} className="spin-anim" />
                      ) : (
                        <QrCode size={8.5} />
                      )}
                      QR
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* CLIPBOARD HISTORY VIEW */}
      {subTab === "clipboard" && (
        <div
          key={subTab}
          className="glass-tile glass-scroll shelf-subtab-panel"
          style={{
            flex: 1,
            minHeight: 0,
            padding: 8,
            display: "flex",
            flexDirection: "column",
            gap: 6,
            ["--sub-dir" as string]: subDir,
          }}
        >
          {clipboard.length === 0 ? (
            <div
              style={{
                flex: 1,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                textAlign: "center",
                gap: 6,
                color: "var(--text-secondary)",
              }}
            >
              <Clipboard size={24} color="rgba(255,255,255,0.45)" />
              <div style={{ fontSize: 12, fontWeight: 600, color: "rgba(255,255,255,0.88)" }}>
                {t("shelf.clipEmptyTitle")}
              </div>
              <div style={{ fontSize: 10.5 }}>
                {t("shelf.clipEmptyBody")}
              </div>
            </div>
          ) : (
            clipboard.map((item, i) => (
              <div
                key={item.id}
                className={`shelf-row ${i < 8 ? "shelf-item-enter" : ""}`.trim()}
                onClick={() => {
                  onRestoreClip(item.id);
                  flashCopied(item.id);
                }}
                title={t("shelf.clipClickToCopy")}
                style={{
                  padding: "6px 8px",
                  display: "flex",
                  alignItems: "center",
                  gap: 9,
                  cursor: "pointer",
                  animationDelay: i < 8 ? `${i * 26}ms` : undefined,
                }}
              >
                {item.kind === "image" && item.imageDataUrl ? (
                  <img
                    src={item.imageDataUrl}
                    alt=""
                    draggable={false}
                    style={{
                      width: 34,
                      height: 34,
                      borderRadius: 7,
                      objectFit: "cover",
                      border: "1px solid rgba(255,255,255,0.14)",
                      flexShrink: 0,
                    }}
                  />
                ) : (
                  <div
                    style={{
                      width: 28,
                      height: 28,
                      borderRadius: 8,
                      background: "rgba(255,255,255,0.08)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      color:
                        item.kind === "link"
                          ? "var(--accent)"
                          : item.kind === "files"
                          ? "#fbbf24"
                          : item.kind === "image"
                          ? "#a78bfa"
                          : "rgba(255,255,255,0.75)",
                      flexShrink: 0,
                    }}
                  >
                    {item.kind === "link" ? (
                      <Link2 size={13} />
                    ) : item.kind === "files" ? (
                      <FolderOpen size={13} />
                    ) : item.kind === "image" ? (
                      <ImageIcon size={13} />
                    ) : (
                      <Clipboard size={13} />
                    )}
                  </div>
                )}

                <div style={{ flex: 1, minWidth: 0 }}>
                  <div
                    style={{
                      fontSize: 11.5,
                      fontWeight: 550,
                      color: "rgba(255,255,255,0.92)",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {item.preview}
                  </div>
                  <div style={{ fontSize: 9.5, color: "var(--text-secondary)", marginTop: 1 }}>
                    {copiedId === item.id ? (
                      <span
                        style={{
                          color: "#34d399",
                          fontWeight: 650,
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 3,
                        }}
                      >
                        <Check size={10} className="copy-check-pop" />
                        {t("shelf.copied")}
                      </span>
                    ) : (
                      item.kind === "link"
                        ? t("shelf.kind.link")
                        : item.kind === "image"
                        ? t("shelf.kind.image")
                        : item.kind === "files"
                        ? t("shelf.kind.files", { count: item.filePaths.length })
                        : t("shelf.kind.text")
                    )}
                  </div>
                </div>

                <div
                  style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}
                  onClick={(e) => e.stopPropagation()}
                >
                  {(item.kind === "text" || item.kind === "link") && (
                    <button
                      type="button"
                      className="shelf-icon-btn"
                      disabled={busyKey !== null}
                      title={t("shelf.qrShareClip")}
                      onClick={() => {
                        void handleLanDropText(item);
                      }}
                      style={{ color: "var(--accent)" }}
                    >
                      {busyKey === `qr-clip:${item.id}` ? (
                        <Loader2 size={11} className="spin-anim" />
                      ) : (
                        <QrCode size={12} />
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    className="shelf-icon-btn"
                    title={item.pinned ? t("shelf.unpin") : t("shelf.pin")}
                    onClick={() => onTogglePinClip(item.id)}
                    style={{ color: item.pinned ? "#fbbf24" : undefined }}
                  >
                    <Pin size={12} />
                  </button>
                  <button
                    type="button"
                    className="shelf-icon-btn"
                    title={t("shelf.delete")}
                    onMouseEnter={() => setHoveredRemoveKey(`clip:${item.id}`)}
                    onMouseLeave={() => setHoveredRemoveKey(null)}
                    onClick={() => onRemoveClip(item.id)}
                    style={{
                      background:
                        hoveredRemoveKey === `clip:${item.id}`
                          ? "rgba(239, 68, 68, 0.22)"
                          : undefined,
                      color:
                        hoveredRemoveKey === `clip:${item.id}` ? "#fca5a5" : undefined,
                      transition: "background 140ms ease, color 140ms ease",
                    }}
                  >
                    <X size={12} />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* Inline Liquid Glass QR LAN Drop Popover */}
      {lanDrop && lanDrop.active && (
        <div
          className="lan-drop-overlay"
          style={{
            position: "absolute",
            inset: 0,
            zIndex: 20,
            borderRadius: 14,
            background: "rgba(10, 14, 24, 0.92)",
            backdropFilter: "blur(22px)",
            border: "1px solid rgba(255, 255, 255, 0.16)",
            boxShadow: "0 14px 36px rgba(0, 0, 0, 0.52)",
            padding: 12,
            display: "flex",
            alignItems: "center",
            gap: 13,
          }}
        >
          <div
            style={{
              padding: 6,
              borderRadius: 12,
              background: "#ffffff",
              flexShrink: 0,
              boxShadow: "0 6px 18px rgba(0, 0, 0, 0.35)",
            }}
          >
            <QrCodeSvg value={lanDrop.url} size={118} />
          </div>

          <div
            style={{
              flex: 1,
              minWidth: 0,
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              gap: 8,
              height: "100%",
              padding: "4px 0",
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  color: "var(--accent)",
                  display: "flex",
                  alignItems: "center",
                  gap: 5,
                }}
              >
                <QrCode size={12} />
                <span>{t("shelf.lanActive")}</span>
              </div>
              <div
                title={lanDrop.label}
                style={{
                  fontSize: 12,
                  fontWeight: 650,
                  color: "#ffffff",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  marginTop: 2,
                }}
              >
                {lanDrop.label ||
                  (lanDrop.kind === "text" ? t("shelf.lanSharedText") : t("shelf.lanSharedFile"))}
              </div>
            </div>

            <button
              type="button"
              onClick={() => {
                void handleCopyLanUrl(lanDrop.url);
              }}
              title={t("shelf.lanCopyUrlTooltip")}
              style={{
                border: "1px solid rgba(255, 255, 255, 0.14)",
                background: "rgba(255, 255, 255, 0.07)",
                borderRadius: 8,
                padding: "5px 8px",
                color: copiedId === "lan-url" ? "#6ee7b7" : "rgba(255, 255, 255, 0.88)",
                fontSize: 10,
                fontFamily: "ui-monospace, SFMono-Regular, Consolas, monospace",
                textAlign: "left",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
                minWidth: 0,
              }}
            >
              <span
                style={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  flex: 1,
                }}
              >
                {lanDrop.url}
              </span>
              {copiedId === "lan-url" ? (
                <Check size={11} color="#34d399" style={{ flexShrink: 0 }} />
              ) : (
                <Copy size={11} style={{ flexShrink: 0, opacity: 0.7 }} />
              )}
            </button>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <span
                className="tabular-nums"
                style={{ fontSize: 10.5, color: "var(--text-secondary)" }}
              >
                {t("shelf.lanExpiresIn", { time: formatTtl(lanRemainingMs) })}
              </span>
              <button
                type="button"
                className="shelf-seg-btn"
                onClick={() => {
                  void handleStopLanDrop();
                }}
                style={{
                  background: "rgba(239, 68, 68, 0.22)",
                  borderColor: "rgba(248, 113, 113, 0.45)",
                  color: "#fecaca",
                }}
              >
                {t("shelf.lanStop")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
