import { invoke } from "@tauri-apps/api/core";
import {
  AlignLeft,
  Disc3,
  Loader2,
  Music2,
  Pause,
  Play,
  SkipBack,
  SkipForward,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createTranslator, type ResolvedLanguage } from "../../shared/i18n";
import { NOTCH_I18N } from "../../shared/i18n/notch";
import type { MediaSessionInfoDto } from "./useNotchLiveActivities";
import "./notch-live.css";

export interface LyricLineDto {
  timeSec: number;
  text: string;
}

export interface SyncedLyricsDto {
  found: boolean;
  synced: boolean;
  trackKey: string;
  lines: LyricLineDto[];
  plainText: string | null;
}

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
  lang?: ResolvedLanguage;
  media: MediaState;
  livePosition: number;
  seekHint?: string | null;
  trackSwapSeq?: number;
  trackSwapDir?: 1 | -1;
  sourceSwapSeq?: number;
  audioBands?: number[];
  showLyrics?: boolean;
  sessions?: MediaSessionInfoDto[];
  onSelectSession?: (aumid: string | null) => void;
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
  lang = "es",
  media,
  livePosition,
  seekHint,
  trackSwapSeq = 0,
  trackSwapDir = 1,
  sourceSwapSeq = 0,
  audioBands,
  showLyrics = true,
  sessions,
  onSelectSession,
  onPlayPause,
  onNext,
  onPrev,
  onSeek,
  onUnsupportedSeek,
  onScrubbingChange,
}: MusicTabProps) {
  const barRef = useRef<HTMLDivElement | null>(null);
  const lyricsScrollRef = useRef<HTMLDivElement | null>(null);
  const activeLyricRef = useRef<HTMLButtonElement | null>(null);
  const draggingRef = useRef(false);
  const dragPctRef = useRef(0);
  const [dragPct, setDragPct] = useState<number | null>(null);
  const [hoverBar, setHoverBar] = useState(false);
  const [brokenThumbUrl, setBrokenThumbUrl] = useState<string | null>(null);
  const [lyricsOpen, setLyricsOpen] = useState<boolean>(showLyrics !== false);
  const [lyrics, setLyrics] = useState<SyncedLyricsDto | null>(null);
  const [lyricsLoading, setLyricsLoading] = useState(false);
  const [lyricsError, setLyricsError] = useState(false);
  const lastFetchedKeyRef = useRef<string>("");
  const t = useMemo(() => createTranslator(NOTCH_I18N, lang), [lang]);

  useEffect(() => {
    setLyricsOpen(showLyrics !== false);
  }, [showLyrics]);

  const lyricsQueryKey =
    media.hasSession && media.title.trim()
      ? `${media.title.trim()}|${media.artist.trim()}|${media.album.trim()}|${Math.round(media.durationSec || 0)}`
      : "";

  useEffect(() => {
    if (!lyricsOpen || !lyricsQueryKey) return;
    if (lastFetchedKeyRef.current === lyricsQueryKey) return;
    let cancelled = false;
    setLyricsLoading(true);
    setLyricsError(false);
    invoke<SyncedLyricsDto>("get_synced_lyrics", {
      title: media.title,
      artist: media.artist,
      album: media.album,
      durationSec: media.durationSec,
    })
      .then((res) => {
        if (cancelled) return;
        lastFetchedKeyRef.current = lyricsQueryKey;
        setLyrics(res ?? null);
      })
      .catch(() => {
        if (cancelled) return;
        lastFetchedKeyRef.current = "";
        setLyrics(null);
        setLyricsError(true);
      })
      .finally(() => {
        if (!cancelled) setLyricsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [lyricsOpen, lyricsQueryKey, media.title, media.artist, media.album, media.durationSec]);

  useEffect(() => {
    if (!lyricsQueryKey) {
      lastFetchedKeyRef.current = "";
      setLyrics(null);
      setLyricsError(false);
      setLyricsLoading(false);
    }
  }, [lyricsQueryKey]);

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
          <div style={{ fontSize: 13.5, fontWeight: 650 }}>{t("music.emptyTitle")}</div>
          <div style={{ fontSize: 11.5, color: "var(--text-secondary)", marginTop: 4, lineHeight: 1.4 }}>
            {t("music.emptyBody")}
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

  const activeLyricIndex = useMemo(() => {
    if (!lyrics?.synced || !lyrics.lines.length) return -1;
    let idx = -1;
    for (let i = 0; i < lyrics.lines.length; i++) {
      if (effectivePos + 0.12 >= lyrics.lines[i].timeSec) {
        idx = i;
      } else {
        break;
      }
    }
    return idx;
  }, [lyrics, effectivePos]);

  useEffect(() => {
    if (!lyricsOpen || activeLyricIndex < 0) return;
    const container = lyricsScrollRef.current;
    const activeEl = activeLyricRef.current;
    if (!container || !activeEl) return;
    const targetTop =
      activeEl.offsetTop - container.clientHeight / 2 + activeEl.offsetHeight / 2;
    container.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
  }, [lyricsOpen, activeLyricIndex]);

  const normalizedBands = useMemo(() => {
    const out = new Array<number>(8).fill(0);
    if (audioBands && audioBands.length > 0) {
      for (let i = 0; i < 8; i++) {
        const v = audioBands[i] ?? 0;
        out[i] = Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
      }
    }
    return out;
  }, [audioBands]);
  const hasLiveFft = normalizedBands.some((b) => b > 0.02);

  const pctFromClientX = (clientX: number) => {
    const el = barRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  const eqHeights = hasLiveFft
    ? [
        Math.max(3, Math.round(((normalizedBands[0] + normalizedBands[1]) / 2) * 14)),
        Math.max(3, Math.round(((normalizedBands[2] + normalizedBands[3]) / 2) * 14)),
        Math.max(3, Math.round(((normalizedBands[4] + normalizedBands[5]) / 2) * 14)),
        Math.max(3, Math.round(((normalizedBands[6] + normalizedBands[7]) / 2) * 14)),
      ]
    : null;

  const fftStrip = (
    <div
      className="fft-spectrum"
      aria-hidden="true"
      style={{
        display: "flex",
        alignItems: "flex-end",
        gap: 3,
        height: 16,
        padding: "0 2px",
      }}
    >
      {normalizedBands.map((val, idx) => {
        const h = hasLiveFft
          ? Math.max(3, Math.round(3 + val * 13))
          : media.isPlaying
          ? 4 + ((idx * 3) % 5)
          : 3;
        return (
          <span
            key={idx}
            className="fft-bar"
            style={{
              flex: 1,
              height: `${h}px`,
              borderRadius: 999,
              background: hasLiveFft
                ? `linear-gradient(180deg, var(--accent) 0%, rgba(255,255,255,0.65) 100%)`
                : "rgba(255,255,255,0.22)",
              opacity: hasLiveFft ? 0.5 + val * 0.5 : 0.45,
              transition: "height 90ms linear, opacity 120ms ease",
            }}
          />
        );
      })}
    </div>
  );

  return (
    <div
      className="glass-tile"
      style={{
        flex: 1,
        height: 221,
        minHeight: 0,
        padding: lyricsOpen ? "10px 12px" : "12px 14px",
        position: "relative",
        overflow: "hidden",
        display: "flex",
        flexDirection: "column",
        gap: 6,
      }}
    >
      {sessions && sessions.length > 1 && onSelectSession && (
        <div
          className="music-source-bar"
          role="tablist"
          aria-label={t("music.sourcesLabel")}
          style={{ position: "relative", zIndex: 2, flexShrink: 0 }}
        >
          <span className="music-source-label">{t("music.sourcesLabel")}</span>
          {sessions.map((sess) => (
            <button
              key={sess.aumid}
              type="button"
              role="tab"
              aria-selected={sess.isSelected}
              aria-label={t("music.switchSourceAria", { source: sess.appName })}
              title={sess.title ? `${sess.appName} — ${sess.title}` : sess.appName}
              className={`music-source-chip ${sess.isSelected ? "active" : ""}`}
              onClick={() => onSelectSession(sess.aumid)}
            >
              <span className={`music-source-dot ${sess.isPlaying ? "playing" : ""}`} />
              <span>{sess.appName}</span>
            </button>
          ))}
        </div>
      )}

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

      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          alignItems: "stretch",
          gap: lyricsOpen ? 11 : 14,
          position: "relative",
          zIndex: 1,
        }}
      >

      {/* Left player column */}
      <div
        style={{
          position: "relative",
          zIndex: 1,
          display: "flex",
          flexDirection: lyricsOpen ? "column" : "row",
          alignItems: lyricsOpen ? "stretch" : "center",
          justifyContent: "space-between",
          gap: lyricsOpen ? 6 : 14,
          width: lyricsOpen ? 204 : "100%",
          flexShrink: lyricsOpen ? 0 : 1,
          minWidth: 0,
        }}
      >
        {/* Artwork + Header when lyricsOpen */}
        {lyricsOpen ? (
          <div style={{ display: "flex", alignItems: "center", gap: 9, minWidth: 0 }}>
            <div
              style={{
                position: "relative",
                width: 48,
                height: 48,
                borderRadius: 11,
                overflow: "hidden",
                background: "rgba(255, 255, 255, 0.08)",
                border: "1px solid rgba(255, 255, 255, 0.16)",
                boxShadow: "0 6px 14px rgba(0, 0, 0, 0.35)",
                flexShrink: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {prevThumb && (
                <img
                  src={prevThumb}
                  alt=""
                  draggable={false}
                  style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover" }}
                />
              )}
              {validThumb ? (
                <img
                  key={validThumb}
                  src={validThumb}
                  alt={media.title || t("music.albumArtAlt")}
                  draggable={false}
                  className={prevThumb ? "media-art-swap" : undefined}
                  onError={() => setBrokenThumbUrl(media.thumbnailDataUrl)}
                  style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover" }}
                />
              ) : (
                !prevThumb && <Music2 size={20} color="rgba(255,255,255,0.55)" />
              )}
            </div>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
                <span
                  key={sourceSwapSeq}
                  className={sourceSwapSeq > 0 ? "media-source-pop" : undefined}
                  style={{
                    fontSize: 9,
                    fontWeight: 650,
                    letterSpacing: "0.05em",
                    textTransform: "uppercase",
                    color: "rgba(255, 255, 255, 0.65)",
                    background: "rgba(255, 255, 255, 0.09)",
                    padding: "1.5px 6px",
                    borderRadius: 999,
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {media.sourceApp || t("music.mediaFallback")}
                </span>
                <button
                  type="button"
                  className="shelf-icon-btn"
                  title={t("music.hideLyrics")}
                  aria-label={t("music.hideLyrics")}
                  aria-pressed={lyricsOpen}
                  onClick={() => setLyricsOpen(false)}
                  style={{
                    width: 22,
                    height: 22,
                    color: "var(--accent)",
                    background: "var(--accent-soft)",
                    flexShrink: 0,
                  }}
                >
                  <AlignLeft size={12} />
                </button>
              </div>
              <div
                key={trackSwapSeq}
                className={trackSwapSeq > 0 ? "media-track-swap" : undefined}
                style={{ minWidth: 0, marginTop: 3, ["--swap-dir" as string]: trackSwapDir }}
              >
                <div
                  title={media.title}
                  style={{
                    fontSize: 12,
                    fontWeight: 650,
                    color: "rgba(255, 255, 255, 0.96)",
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {media.title || t("music.unknownTrack")}
                </div>
                <div
                  title={media.artist}
                  style={{
                    fontSize: 10.5,
                    color: "var(--text-secondary)",
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {media.artist || media.album || t("music.unknownArtist")}
                </div>
              </div>
            </div>
          </div>
        ) : (
          /* Classic Left: Album Art with independent crossfade */
          <div
            style={{
              position: "relative",
              width: 96,
              height: 96,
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
                alt={media.title || t("music.albumArtAlt")}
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
        )}

        {/* Metadata (classic), FFT, Scrubber & Transport */}
        <div
          style={{
            position: "relative",
            zIndex: 1,
            flex: 1,
            minWidth: 0,
            display: "flex",
            flexDirection: "column",
            justifyContent: lyricsOpen ? "flex-end" : "space-between",
            height: lyricsOpen ? undefined : "100%",
            gap: lyricsOpen ? 7 : 5,
          }}
        >
          {!lyricsOpen && (
            <>
              {/* Source App + Lyrics Toggle + Equalizer */}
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
                  {media.sourceApp || t("music.mediaFallback")}
                </span>

                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <button
                    type="button"
                    className="shelf-seg-btn"
                    title={t("music.showLyricsTooltip")}
                    aria-label={t("music.lyricsAria")}
                    aria-pressed={lyricsOpen}
                    onClick={() => setLyricsOpen(true)}
                    style={{
                      padding: "2px 7px",
                      fontSize: 9.5,
                      gap: 4,
                    }}
                  >
                    <AlignLeft size={10.5} />
                    {t("music.lyrics")}
                  </button>

                  <div className={`eq-bars ${media.isPlaying ? "" : "paused"}`}>
                    {(eqHeights ?? [null, null, null, null]).map((h, i) => (
                      <span
                        key={i}
                        className="eq-bar"
                        style={
                          h !== null
                            ? { height: `${h}px`, animation: "none", transition: "height 80ms linear" }
                            : undefined
                        }
                      />
                    ))}
                  </div>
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
                  {media.title || t("music.unknownTrack")}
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
                  {media.artist || media.album || t("music.unknownArtist")}
                </div>
              </div>
            </>
          )}

          {/* Live 8-band FFT Spectrum Visualizer */}
          {fftStrip}

          {/* Scrubber Bar */}
          <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
            <div
              ref={barRef}
              role="slider"
              tabIndex={duration > 0 ? 0 : -1}
              aria-label={t("media.seekAria")}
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
                  ? t("media.seekTooltip")
                  : t("media.seekUnsupportedShort", {
                      source: media.sourceApp || t("media.thisPlayer"),
                    })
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
                height: 16,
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
              gap: lyricsOpen ? 14 : 16,
            }}
          >
            <button
              type="button"
              className="media-btn"
              style={{ width: lyricsOpen ? 28 : 30, height: lyricsOpen ? 28 : 30 }}
              onClick={onPrev}
              title={t("music.prev")}
            >
              <SkipBack size={lyricsOpen ? 14 : 16} fill="currentColor" />
            </button>
            <button
              type="button"
              className="media-play-btn"
              style={lyricsOpen ? { width: 34, height: 34 } : undefined}
              onClick={onPlayPause}
              title={media.isPlaying ? t("music.pause") : t("music.play")}
            >
              {media.isPlaying ? (
                <Pause size={lyricsOpen ? 15 : 17} fill="currentColor" />
              ) : (
                <Play size={lyricsOpen ? 15 : 17} fill="currentColor" style={{ marginLeft: 2 }} />
              )}
            </button>
            <button
              type="button"
              className="media-btn"
              style={{ width: lyricsOpen ? 28 : 30, height: lyricsOpen ? 28 : 30 }}
              onClick={onNext}
              title={t("music.next")}
            >
              <SkipForward size={lyricsOpen ? 14 : 16} fill="currentColor" />
            </button>
          </div>
        </div>
      </div>

      {/* Right panel: Scrollable Synced Lyrics */}
      {lyricsOpen && (
        <div
          style={{
            position: "relative",
            zIndex: 1,
            flex: 1,
            minWidth: 0,
            minHeight: 0,
            borderRadius: 13,
            background: "rgba(0, 0, 0, 0.22)",
            border: "1px solid rgba(255, 255, 255, 0.1)",
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              padding: "5px 9px",
              borderBottom: "1px solid rgba(255, 255, 255, 0.08)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              fontSize: 9.5,
              fontWeight: 650,
              letterSpacing: "0.05em",
              textTransform: "uppercase",
              color: "rgba(255, 255, 255, 0.62)",
              flexShrink: 0,
            }}
          >
            <span>{t("music.lyrics")}</span>
            {lyrics?.synced && (
              <span style={{ color: "var(--accent)", fontSize: 9 }}>{t("music.lyricsSynced")}</span>
            )}
          </div>

          <div
            ref={lyricsScrollRef}
            className="glass-scroll"
            style={{
              flex: 1,
              minHeight: 0,
              overflowY: "auto",
              padding: "8px 9px",
              display: "flex",
              flexDirection: "column",
              gap: 4,
            }}
          >
            {lyricsLoading ? (
              <div
                style={{
                  flex: 1,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 6,
                  fontSize: 10.5,
                  color: "var(--text-secondary)",
                }}
              >
                <Loader2 size={13} className="spin-anim" />
                <span>{t("music.lyricsLoading")}</span>
              </div>
            ) : lyrics?.synced && lyrics.lines.length > 0 ? (
              lyrics.lines.map((line, idx) => {
                const isActive = idx === activeLyricIndex;
                const isPast = activeLyricIndex >= 0 && idx < activeLyricIndex;
                return (
                  <button
                    key={`${line.timeSec}-${idx}`}
                    ref={isActive ? activeLyricRef : undefined}
                    type="button"
                    onClick={() => {
                      if (media.canSeek) {
                        onSeek(line.timeSec);
                      } else {
                        onUnsupportedSeek?.();
                      }
                    }}
                    title={
                      media.canSeek
                        ? t("music.jumpTo", { time: formatDuration(line.timeSec) })
                        : t("media.seekUnsupportedPlain")
                    }
                    style={{
                      border: "none",
                      background: isActive ? "rgba(255, 255, 255, 0.08)" : "transparent",
                      borderRadius: 7,
                      padding: "3px 6px",
                      textAlign: "left",
                      cursor: media.canSeek ? "pointer" : "default",
                      fontSize: isActive ? 11.5 : 10.5,
                      fontWeight: isActive ? 700 : 500,
                      lineHeight: 1.32,
                      color: isActive
                        ? "#ffffff"
                        : isPast
                        ? "rgba(255, 255, 255, 0.42)"
                        : "rgba(255, 255, 255, 0.62)",
                      transition: "color 180ms ease, background 180ms ease, font-size 160ms ease",
                    }}
                  >
                    {line.text || "♪"}
                  </button>
                );
              })
            ) : lyrics?.plainText ? (
              <div
                style={{
                  whiteSpace: "pre-wrap",
                  fontSize: 10.5,
                  lineHeight: 1.48,
                  color: "rgba(255, 255, 255, 0.78)",
                }}
              >
                {lyrics.plainText}
              </div>
            ) : (
              <div
                style={{
                  flex: 1,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  textAlign: "center",
                  padding: 8,
                  fontSize: 10.5,
                  color: "var(--text-secondary)",
                  lineHeight: 1.4,
                }}
              >
                {lyricsError
                  ? t("music.lyricsError")
                  : t("music.lyricsEmpty")}
              </div>
            )}
          </div>
        </div>
      )}
      </div>
    </div>
  );
}
