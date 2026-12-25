import { Disc3, Music2, Pause, Play, SkipBack, SkipForward } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export interface MediaState {
  hasSession: boolean;
  title: string;
  artist: string;
  album: string;
  sourceApp: string;
  isPlaying: boolean;
  positionSec: number;
  durationSec: number;
  canSeek: boolean;
  thumbnailDataUrl: string | null;
  anchorPositionSec: number;
  anchorUpdatedUnixMs: number;
  playbackRate: number;
  seekRejected?: boolean;
}

export const EMPTY_MEDIA_STATE: MediaState = {
  hasSession: false,
  title: "",
  artist: "",
  album: "",
  sourceApp: "",
  isPlaying: false,
  positionSec: 0,
  durationSec: 0,
  canSeek: false,
  thumbnailDataUrl: null,
  anchorPositionSec: 0,
  anchorUpdatedUnixMs: 0,
  playbackRate: 1,
  seekRejected: false,
};

interface MusicTabProps {
  media: MediaState;
  livePosition: number;
  seekHint?: string | null;
  trackSwapSeq?: number;
  trackSwapDir?: 1 | -1;
  sourceSwapSeq?: number;
  onPlayPause: () => void;
  onNext: () => void;
  onPrev: () => void;
  onSeek: (sec: number) => void;
  onUnsupportedSeek?: () => void;
  onScrubbingChange?: (scrubbing: boolean) => void;
}

function formatDuration(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export function MusicTab({
  media,
  livePosition,
  seekHint,
  trackSwapSeq = 0,
  trackSwapDir = 1,
  sourceSwapSeq = 0,
  onPlayPause,
  onNext,
  onPrev,
  onSeek,
  onUnsupportedSeek,
  onScrubbingChange,
}: MusicTabProps) {
  const barRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const dragPctRef = useRef(0);
  const [dragPct, setDragPct] = useState<number | null>(null);
  const [hoverBar, setHoverBar] = useState(false);
  const [brokenThumbUrl, setBrokenThumbUrl] = useState<string | null>(null);

  const validThumb =
    media.thumbnailDataUrl && brokenThumbUrl !== media.thumbnailDataUrl
      ? media.thumbnailDataUrl
      : null;

  const [prevThumb, setPrevThumb] = useState<string | null>(null);
  const lastThumbRef = useRef<string | null>(validThumb);
  const thumbTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const prev = lastThumbRef.current;
    if (prev === validThumb) return;
    if (thumbTimerRef.current !== null) {
      window.clearTimeout(thumbTimerRef.current);
      thumbTimerRef.current = null;
    }
    if (prev) {
      setPrevThumb(prev);
      thumbTimerRef.current = window.setTimeout(() => {
        thumbTimerRef.current = null;
        setPrevThumb(null);
      }, 320);
    } else {
      setPrevThumb(null);
    }
    lastThumbRef.current = validThumb;
  }, [validThumb]);

  useEffect(() => {
    return () => {
      if (thumbTimerRef.current !== null) {
        window.clearTimeout(thumbTimerRef.current);
        thumbTimerRef.current = null;
      }
    };
  }, []);

  if (!media.hasSession) {
    return (
      <div
        className="glass-tile"
        style={{
          flex: 1,
          padding: 16,
          display: "flex",
          alignItems: "center",
          gap: 14,
        }}
      >
        <div
          style={{
            width: 66,
            height: 66,
            borderRadius: 16,
            background: "rgba(255, 255, 255, 0.06)",
            border: "1px solid rgba(255, 255, 255, 0.1)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            color: "rgba(255, 255, 255, 0.45)",
            flexShrink: 0,
          }}
        >
          <Disc3 size={28} />
        </div>
        <div>
          <div style={{ fontSize: 13.5, fontWeight: 650 }}>Sin reproducción activa</div>
          <div style={{ fontSize: 11.5, color: "var(--text-secondary)", marginTop: 4, lineHeight: 1.4 }}>
            Reproduce música o video en Spotify, Chrome, Edge o Apple Music para ver la carátula y controlarlo desde aquí.
          </div>
        </div>
      </div>
    );
  }

  const duration = Math.max(0, media.durationSec);
  const effectivePos =
    dragPct !== null
      ? dragPct * duration
      : Math.min(livePosition, duration || livePosition);
  const progressPct =
    duration > 0 ? Math.max(0, Math.min(100, (effectivePos / duration) * 100)) : 0;

  const pctFromClientX = (clientX: number) => {
    const el = barRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  return (
    <div
      className="glass-tile"
      style={{
        flex: 1,
        padding: "12px 14px",
        position: "relative",
        overflow: "hidden",
        display: "flex",
        alignItems: "center",
        gap: 14,
      }}
    >
      {/* Subtle ambient artwork glow with independent crossfade */}
      {prevThumb && (
        <div
          style={{
            position: "absolute",
            inset: -20,
            backgroundImage: `url("${prevThumb}")`,
            backgroundSize: "cover",
            backgroundPosition: "center",
            filter: "blur(28px) saturate(1.5)",
            opacity: 0.22,
            pointerEvents: "none",
          }}
        />
      )}
      {validThumb && (
        <div
          key={validThumb}
          className={prevThumb ? "media-art-swap" : undefined}
          style={{
            position: "absolute",
            inset: -20,
            backgroundImage: `url("${validThumb}")`,
            backgroundSize: "cover",
            backgroundPosition: "center",
            filter: "blur(28px) saturate(1.5)",
            opacity: 0.22,
            pointerEvents: "none",
          }}
        />
      )}

      {/* Left: Album Art with independent crossfade */}
      <div
        style={{
          position: "relative",
          width: 88,
          height: 88,
          borderRadius: 16,
          overflow: "hidden",
          background: "rgba(255, 255, 255, 0.08)",
          border: "1px solid rgba(255, 255, 255, 0.16)",
          boxShadow: "0 8px 20px rgba(0, 0, 0, 0.35)",
          flexShrink: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 1,
        }}
      >
        {prevThumb && (
          <img
            src={prevThumb}
            alt=""
            draggable={false}
            style={{
              position: "absolute",
              inset: 0,
              width: "100%",
              height: "100%",
              objectFit: "cover",
            }}
          />
        )}
        {validThumb ? (
          <img
            key={validThumb}
            src={validThumb}
            alt={media.title || "Album Art"}
            draggable={false}
            className={prevThumb ? "media-art-swap" : undefined}
            onError={() => setBrokenThumbUrl(media.thumbnailDataUrl)}
            style={{
              position: "absolute",
              inset: 0,
              width: "100%",
              height: "100%",
              objectFit: "cover",
            }}
          />
        ) : (
          !prevThumb && <Music2 size={30} color="rgba(255,255,255,0.55)" />
        )}
      </div>

      {/* Right: Metadata, Scrubber & Transport */}
      <div
        style={{
          position: "relative",
          zIndex: 1,
          flex: 1,
          minWidth: 0,
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          height: "100%",
          gap: 5,
        }}
      >
        {/* Source App + Equalizer */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <span
            key={sourceSwapSeq}
            className={sourceSwapSeq > 0 ? "media-source-pop" : undefined}
            style={{
              fontSize: 10,
              fontWeight: 650,
              letterSpacing: "0.06em",
              textTransform: "uppercase",
              color: "rgba(255, 255, 255, 0.65)",
              background: "rgba(255, 255, 255, 0.09)",
              padding: "2px 7px",
              borderRadius: 999,
            }}
          >
            {media.sourceApp || "Media"}
          </span>

          <div className={`eq-bars ${media.isPlaying ? "" : "paused"}`}>
            <span className="eq-bar" />
            <span className="eq-bar" />
            <span className="eq-bar" />
            <span className="eq-bar" />
          </div>
        </div>

        {/* Track Title + Artist */}
        <div
          key={trackSwapSeq}
          className={trackSwapSeq > 0 ? "media-track-swap" : undefined}
          style={{
            minWidth: 0,
            ["--swap-dir" as string]: trackSwapDir,
          }}
        >
          <div
            title={media.title}
            style={{
              fontSize: 14,
              fontWeight: 650,
              color: "rgba(255, 255, 255, 0.96)",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {media.title || "Pista desconocida"}
          </div>
          <div
            title={media.artist}
            style={{
              fontSize: 11.5,
              color: "var(--text-secondary)",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              marginTop: 1,
            }}
          >
            {media.artist || media.album || "Artista desconocido"}
          </div>
        </div>

        {/* Scrubber Bar */}
        <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
          <div
            ref={barRef}
            role="slider"
            tabIndex={duration > 0 ? 0 : -1}
            aria-label="Posición de reproducción"
            aria-valuemin={0}
            aria-valuemax={Math.round(duration)}
            aria-valuenow={Math.round(effectivePos)}
            aria-disabled={!media.canSeek || duration <= 0}
            onMouseEnter={() => setHoverBar(true)}
            onMouseLeave={() => setHoverBar(false)}
            onKeyDown={(e) => {
              if (duration <= 0) return;
              if (!media.canSeek) {
                if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") {
                  e.preventDefault();
                  onUnsupportedSeek?.();
                }
                return;
              }
              if (e.key === "ArrowLeft") {
                e.preventDefault();
                onSeek(Math.max(0, effectivePos - (e.shiftKey ? 15 : 5)));
              } else if (e.key === "ArrowRight") {
                e.preventDefault();
                onSeek(Math.min(duration, effectivePos + (e.shiftKey ? 15 : 5)));
              } else if (e.key === "Home") {
                e.preventDefault();
                onSeek(0);
              } else if (e.key === "End") {
                e.preventDefault();
                onSeek(duration);
              }
            }}
            title={
              media.canSeek
                ? "Clic o arrastra para mover la posición"
                : `${media.sourceApp || "Este reproductor"} no permite mover la posición desde Windows`
            }
            onPointerDown={(e) => {
              if (duration <= 0) return;
              if (!media.canSeek) {
                onUnsupportedSeek?.();
                return;
              }
              e.currentTarget.setPointerCapture(e.pointerId);
              const pct = pctFromClientX(e.clientX);
              draggingRef.current = true;
              dragPctRef.current = pct;
              setDragPct(pct);
              onScrubbingChange?.(true);
            }}
            onPointerMove={(e) => {
              if (!draggingRef.current) return;
              const pct = pctFromClientX(e.clientX);
              dragPctRef.current = pct;
              setDragPct(pct);
            }}
            onPointerUp={(e) => {
              if (!draggingRef.current) return;
              if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId);
              }
              const pct = pctFromClientX(e.clientX);
              draggingRef.current = false;
              dragPctRef.current = pct;
              setDragPct(null);
              onScrubbingChange?.(false);
              onSeek(pct * duration);
            }}
            onPointerCancel={() => {
              if (!draggingRef.current) return;
              draggingRef.current = false;
              setDragPct(null);
              onScrubbingChange?.(false);
            }}
            style={{
              position: "relative",
              height: 18,
              display: "flex",
              alignItems: "center",
              cursor: duration > 0 ? (media.canSeek ? "pointer" : "not-allowed") : "default",
              touchAction: "none",
            }}
          >
            <div
              style={{
                position: "relative",
                width: "100%",
                height: hoverBar || dragPct !== null ? 6 : 5,
                borderRadius: 999,
                background: "rgba(255, 255, 255, 0.16)",
                transition: "height 120ms ease",
              }}
            >
              <div
                style={{
                  width: `${progressPct}%`,
                  height: "100%",
                  borderRadius: 999,
                  background: hoverBar || dragPct !== null ? "var(--accent)" : "rgba(255, 255, 255, 0.92)",
                  transition: dragPct !== null ? "none" : "width 140ms linear, background 120ms ease",
                }}
              />
              {media.canSeek && (hoverBar || dragPct !== null) && (
                <div
                  style={{
                    position: "absolute",
                    left: `${progressPct}%`,
                    top: "50%",
                    width: 11,
                    height: 11,
                    borderRadius: "50%",
                    background: "#ffffff",
                    boxShadow: "0 1px 6px rgba(0, 0, 0, 0.5)",
                    transform: "translate(-50%, -50%)",
                    pointerEvents: "none",
                  }}
                />
              )}
            </div>
          </div>

          <div
            className="tabular-nums"
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              fontSize: 10,
              color: seekHint ? "#fbbf24" : "rgba(255, 255, 255, 0.55)",
            }}
          >
            {seekHint ? (
              <span
                style={{
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  fontWeight: 600,
                }}
              >
                {seekHint}
              </span>
            ) : (
              <>
                <span>{formatDuration(effectivePos)}</span>
                <span>
                  {duration > 0
                    ? `-${formatDuration(Math.max(0, duration - effectivePos))}`
                    : "--:--"}
                </span>
              </>
            )}
          </div>
        </div>

        {/* Transport Controls */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 16,
          }}
        >
          <button
            type="button"
            className="media-btn"
            style={{ width: 30, height: 30 }}
            onClick={onPrev}
            title="Anterior"
          >
            <SkipBack size={16} fill="currentColor" />
          </button>
          <button
            type="button"
            className="media-play-btn"
            onClick={onPlayPause}
            title={media.isPlaying ? "Pausar" : "Reproducir"}
          >
            {media.isPlaying ? (
              <Pause size={17} fill="currentColor" />
            ) : (
              <Play size={17} fill="currentColor" style={{ marginLeft: 2 }} />
            )}
          </button>
          <button
            type="button"
            className="media-btn"
            style={{ width: 30, height: 30 }}
            onClick={onNext}
            title="Siguiente"
          >
            <SkipForward size={16} fill="currentColor" />
          </button>
        </div>
      </div>
    </div>
  );
}
