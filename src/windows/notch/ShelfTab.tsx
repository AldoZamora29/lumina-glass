import {
  Check,
  Clipboard,
  Copy,
  ExternalLink,
  FolderOpen,
  GripVertical,
  Image as ImageIcon,
  Link2,
  Pin,
  Trash2,
  UploadCloud,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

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
  onPasteClipboardFiles: () => void;
  onRestoreClip: (id: number) => void;
  onTogglePinClip: (id: number) => void;
  onRemoveClip: (id: number) => void;
  onClearClips: () => void;
}

export function ShelfTab({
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
  onPasteClipboardFiles,
  onRestoreClip,
  onTogglePinClip,
  onRemoveClip,
  onClearClips,
}: ShelfTabProps) {
  const [copiedId, setCopiedId] = useState<number | string | null>(null);
  const [subDir, setSubDir] = useState<1 | -1>(subTab === "clipboard" ? 1 : -1);
  const [hoveredRemoveKey, setHoveredRemoveKey] = useState<string | null>(null);
  const prevSubTabRef = useRef<"files" | "clipboard">(subTab);
  const dragStartRef = useRef<{ x: number; y: number; paths: string[] } | null>(null);
  const suppressClickRef = useRef(false);
  const copiedTimerRef = useRef<number | null>(null);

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

  return (
    <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 8, minHeight: 0 }}>
      {/* Top Sub-Tab Switcher + Contextual Action */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <div style={{ display: "flex", gap: 5 }}>
          <button
            type="button"
            className={`shelf-seg-btn ${subTab === "files" ? "active" : ""}`}
            onClick={() => switchSubTab("files")}
          >
            <FolderOpen size={12} /> Archivos ({shelfFiles.length})
          </button>
          <button
            type="button"
            className={`shelf-seg-btn ${subTab === "clipboard" ? "active" : ""}`}
            onClick={() => switchSubTab("clipboard")}
          >
            <Clipboard size={12} /> Portapapeles ({clipboard.length})
          </button>
        </div>

        {subTab === "files" ? (
          <div style={{ display: "flex", gap: 5 }}>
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
                title="Arrastra para llevar todos, o clic para copiar"
              >
                {copiedId === "all-files" ? (
                  <Check size={11} color="#34d399" className="copy-check-pop" />
                ) : (
                  <GripVertical size={11} />
                )}
                Todos
              </button>
            )}
            {shelfFiles.length > 0 && (
              <button
                type="button"
                className="shelf-seg-btn"
                onClick={onClearFiles}
                title="Vaciar bandeja"
              >
                <Trash2 size={11} /> Limpiar
              </button>
            )}
          </div>
        ) : (
          clipboard.length > 0 && (
            <button
              type="button"
              className="shelf-seg-btn"
              onClick={onClearClips}
              title="Borrar entradas sin fijar"
            >
              <Trash2 size={11} /> Limpiar
            </button>
          )
        )}
      </div>

      {/* FILES SHELF VIEW */}
      {subTab === "files" && (
        <div
          key={subTab}
          className={`glass-tile glass-scroll shelf-subtab-panel ${isDragHovering ? "shelf-drag-active" : ""}`.trim()}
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
                {isDragHovering ? "Suelta aquí para guardar en el Notch" : "Bandeja rápida de archivos"}
              </div>
              <div style={{ fontSize: 10.5, lineHeight: 1.35, maxWidth: 330 }}>
                Arrastra archivos desde el Explorador sobre el Notch para tenerlos a mano y arrastrarlos luego hacia Discord, Chrome o cualquier app.
              </div>
              {hasClipboardFiles && (
                <button
                  type="button"
                  className="shelf-seg-btn active"
                  onClick={onPasteClipboardFiles}
                >
                  <Clipboard size={11} /> Añadir archivos del portapapeles
                </button>
              )}
            </div>
          ) : (
            shelfFiles.map((file, i) => (
              <div
                key={file.path}
                className={`shelf-row ${i < 8 ? "shelf-item-enter" : ""}`.trim()}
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
                title="Arrastra hacia otra app o usa los botones"
                style={{
                  padding: "6px 8px",
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  cursor: "grab",
                  animationDelay: i < 8 ? `${i * 26}ms` : undefined,
                }}
              >
                <GripVertical size={13} color="rgba(255,255,255,0.35)" style={{ flexShrink: 0 }} />
                {file.thumbnailDataUrl ? (
                  <div
                    style={{
                      width: 36,
                      height: 36,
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
                    {file.isDir ? "Carpeta" : `${file.ext} · ${file.sizeLabel}`}
                  </div>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
                  <button
                    type="button"
                    className="shelf-icon-btn"
                    title="Copiar archivo"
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
                    title="Mostrar en Explorador"
                    onClick={() => onRevealFile(file.path)}
                  >
                    <FolderOpen size={12} />
                  </button>
                  <button
                    type="button"
                    className="shelf-icon-btn"
                    title="Abrir"
                    onClick={() => onOpenFile(file.path)}
                  >
                    <ExternalLink size={12} />
                  </button>
                  <button
                    type="button"
                    className="shelf-icon-btn"
                    title="Quitar de la bandeja"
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
                Historial vacío
              </div>
              <div style={{ fontSize: 10.5 }}>
                Copia texto, enlaces, imágenes o archivos y aparecerán aquí automáticamente.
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
                title="Clic para copiar al portapapeles"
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
                        Copiado
                      </span>
                    ) : (
                      item.kind === "link"
                        ? "Enlace"
                        : item.kind === "image"
                        ? "Imagen"
                        : item.kind === "files"
                        ? `${item.filePaths.length} archivo(s)`
                        : "Texto"
                    )}
                  </div>
                </div>

                <div
                  style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    className="shelf-icon-btn"
                    title={item.pinned ? "Desfijar" : "Fijar"}
                    onClick={() => onTogglePinClip(item.id)}
                    style={{ color: item.pinned ? "#fbbf24" : undefined }}
                  >
                    <Pin size={12} />
                  </button>
                  <button
                    type="button"
                    className="shelf-icon-btn"
                    title="Eliminar"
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
    </div>
  );
}
