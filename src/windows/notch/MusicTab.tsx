import { invoke } from "@tauri-apps/api/core";
import {
  AlignLeft,
  Disc3,
  Music2,
  Pause,
  Play,
  SkipBack,
  SkipForward,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createTranslator, type ResolvedLanguage } from "../../shared/i18n";
import { NOTCH_I18N } from "../../shared/i18n/notch";
import {
  AppleLyricsPanel,
  type LyricsProviderId,
} from "./AppleLyricsPanel";
import type { MediaSessionInfoDto } from "./useNotchLiveActivities";
import "./notch-live.css";
import "./notch-music.css";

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
  provider?: string | null;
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
  const draggingRef = useRef(false);
  const [dragPct, setDragPct] = useState<number | null>(null);
  const [brokenThumbUrl, setBrokenThumbUrl] = useState<string | null>(null);
  const [lyricsOpen, setLyricsOpen] = useState<boolean>(showLyrics !== false);
  const [lyricsProvider, setLyricsProvider] = useState<LyricsProviderId>("auto");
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
      ? `${media.title.trim()}|${media.artist.trim()}|${media.album.trim()}|${Math.round(
          media.durationSec || 0
        )}|${lyricsProvider}`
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
      provider: lyricsProvider,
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
  }, [
    lyricsOpen,
    lyricsQueryKey,
    lyricsProvider,
    media.title,
    media.artist,
    media.album,
    media.durationSec,
  ]);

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

  if (!media.hasSession) {
    return (
      <div
        className="glass-tile"
        style={{
          flex: 1,
          padding: 18,
          display: "flex",
          alignItems: "center",
          gap: 14,
        }}
      >
        <div
          style={{
            width: 68,
            height: 68,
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
          <div style={{ fontSize: 13.5, fontWeight: 680 }}>{t("music.emptyTitle")}</div>
          <div
            style={{
              fontSize: 11.2,
              color: "var(--text-secondary)",
              marginTop: 4,
              lineHeight: 1.42,
            }}
          >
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

  const renderArtwork = (sizeClass: "lg" | "sm", iconSize: number) => (
    <div className={`music-art-frame ${sizeClass} ${media.isPlaying ? "playing" : ""}`}>
      {prevThumb && <img src={prevThumb} alt="" draggable={false} />}
      {validThumb ? (
        <img
          key={validThumb}
          src={validThumb}
          alt={media.title || t("music.albumArtAlt")}
          draggable={false}
          className={prevThumb ? "media-art-swap" : undefined}
          onError={() => setBrokenThumbUrl(media.thumbnailDataUrl)}
        />
      ) : (
        !prevThumb && <Music2 size={iconSize} color="rgba(255,255,255,0.55)" />
      )}
    </div>
  );

  const fftStrip = (
    <div
      className="fft-spectrum"
      aria-hidden="true"
      style={{
        display: "flex",
        alignItems: "flex-end",
        gap: 3,
        height: 14,
        padding: "0 1px",
      }}
    >
      {normalizedBands.map((val, idx) => {
        const h = hasLiveFft
          ? Math.max(3, Math.round(3 + val * 11))
          : media.isPlaying
          ? 3 + ((idx * 3) % 5)
          : 2.5;
        return (
          <span
            key={idx}
            className="fft-bar"
            style={{
              flex: 1,
              height: `${h}px`,
              borderRadius: 999,
              background: hasLiveFft
                ? "linear-gradient(180deg, rgba(255,255,255,0.92) 0%, rgba(255,255,255,0.34) 100%)"
                : "rgba(255,255,255,0.2)",
              opacity: hasLiveFft ? 0.55 + val * 0.45 : 0.4,
              transition: "height 90ms linear, opacity 120ms ease",
            }}
          />
        );
      })}
    </div>
  );

  return (
    <div className={`glass-tile music-root ${lyricsOpen ? "compact-open" : ""}`}>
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

      {/* Ambient blurred album backdrop */}
      {prevThumb && (
        <div
          className="music-ambient-layer"
          style={{ backgroundImage: `url("${prevThumb}")` }}
        />
      )}
      {validThumb && (
        <div
          key={validThumb}
          className={`music-ambient-layer ${prevThumb ? "media-art-swap" : ""}`}
          style={{ backgroundImage: `url("${validThumb}")` }}
        />
      )}
      <div className="music-ambient-vignette" />

      <div className={`music-main-row ${lyricsOpen ? "lyrics-open" : ""}`}>
        {/* Player column */}
        <div className={`music-player-col ${lyricsOpen ? "lyrics-open" : ""}`}>
          {lyricsOpen ? (
            <div style={{ display: "flex", alignItems: "center", gap: 9, minWidth: 0 }}>
              {renderArtwork("sm", 20)}
              <div style={{ minWidth: 0, flex: 1 }}>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 4,
                  }}
                >
                  <span
                    key={sourceSwapSeq}
                    className={`music-source-pill ${sourceSwapSeq > 0 ? "media-source-pop" : ""}`}
                  >
                    {media.sourceApp || t("music.mediaFallback")}
                  </span>
                  <button
                    type="button"
                    className="music-lyrics-toggle active"
                    title={t("music.hideLyrics")}
                    aria-label={t("music.hideLyrics")}
                    aria-pressed={lyricsOpen}
                    onClick={() => setLyricsOpen(false)}
                    style={{ padding: "2px 6px" }}
                  >
                    <AlignLeft size={10.5} />
                  </button>
                </div>
                <div
                  key={trackSwapSeq}
                  className={trackSwapSeq > 0 ? "media-track-swap" : undefined}
                  style={{ minWidth: 0, marginTop: 4, ["--swap-dir" as string]: trackSwapDir }}
                >
                  <div
                    title={media.title}
                    style={{
                      fontSize: 12.2,
                      fontWeight: 700,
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
                      fontSize: 10.6,
                      color: "rgba(255, 255, 255, 0.68)",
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
            renderArtwork("lg", 32)
          )}

          {/* Controls stack */}
          <div
            style={{
              flex: 1,
              minWidth: 0,
              display: "flex",
              flexDirection: "column",
              justifyContent: lyricsOpen ? "flex-end" : "space-between",
              height: lyricsOpen ? undefined : "100%",
              gap: lyricsOpen ? 7 : 6,
            }}
          >
            {!lyricsOpen && (
              <>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <span
                    key={sourceSwapSeq}
                    className={`music-source-pill ${sourceSwapSeq > 0 ? "media-source-pop" : ""}`}
                  >
                    {media.sourceApp || t("music.mediaFallback")}
                  </span>

                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <button
                      type="button"
                      className="music-lyrics-toggle"
                      title={t("music.showLyricsTooltip")}
                      aria-label={t("music.lyricsAria")}
                      aria-pressed={lyricsOpen}
                      onClick={() => setLyricsOpen(true)}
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
                              ? {
                                  height: `${h}px`,
                                  animation: "none",
                                  transition: "height 80ms linear",
                                }
                              : undefined
                          }
                        />
                      ))}
                    </div>
                  </div>
                </div>

                <div
                  key={trackSwapSeq}
                  className={trackSwapSeq > 0 ? "media-track-swap" : undefined}
                  style={{ minWidth: 0, ["--swap-dir" as string]: trackSwapDir }}
                >
                  <div
                    title={media.title}
                    style={{
                      fontSize: 15,
                      fontWeight: 720,
                      letterSpacing: "-0.015em",
                      color: "rgba(255, 255, 255, 0.98)",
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
                      fontSize: 11.8,
                      color: "rgba(255, 255, 255, 0.7)",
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

            {fftStrip}

            {/* Minimalist scrubber */}
            <div className="music-scrubber-wrap">
              <div
                ref={barRef}
                role="slider"
                tabIndex={duration > 0 ? 0 : -1}
                aria-label={t("media.seekAria")}
                aria-valuemin={0}
                aria-valuemax={Math.round(duration)}
                aria-valuenow={Math.round(effectivePos)}
                aria-disabled={!media.canSeek || duration <= 0}
                className={`music-scrubber-hit ${dragPct !== null ? "dragging" : ""}`}
                onKeyDown={(e) => {
                  if (duration <= 0) return;
                  if (!media.canSeek) {
                    if (
                      e.key === "ArrowLeft" ||
                      e.key === "ArrowRight" ||
                      e.key === "Home" ||
                      e.key === "End"
                    ) {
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
                  setDragPct(pct);
                  onScrubbingChange?.(true);
                }}
                onPointerMove={(e) => {
                  if (!draggingRef.current) return;
                  setDragPct(pctFromClientX(e.clientX));
                }}
                onPointerUp={(e) => {
                  if (!draggingRef.current) return;
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
                  const pct = pctFromClientX(e.clientX);
                  draggingRef.current = false;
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
                  cursor: duration > 0 ? (media.canSeek ? "pointer" : "not-allowed") : "default",
                }}
              >
                <div className="music-scrubber-track">
                  <div className="music-scrubber-fill" style={{ width: `${progressPct}%` }} />
                  {media.canSeek && (
                    <div className="music-scrubber-thumb" style={{ left: `${progressPct}%` }} />
                  )}
                </div>
              </div>

              <div
                className="tabular-nums"
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  fontSize: 9.8,
                  color: seekHint ? "#fbbf24" : "rgba(255, 255, 255, 0.56)",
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

            {/* Transport controls */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: lyricsOpen ? 12 : 16,
              }}
            >
              <button
                type="button"
                className="media-btn"
                style={{ width: lyricsOpen ? 28 : 32, height: lyricsOpen ? 28 : 32 }}
                onClick={onPrev}
                title={t("music.prev")}
              >
                <SkipBack size={lyricsOpen ? 14 : 16} fill="currentColor" />
              </button>
              <button
                type="button"
                className="media-play-btn"
                style={lyricsOpen ? { width: 34, height: 34 } : { width: 38, height: 38 }}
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
                style={{ width: lyricsOpen ? 28 : 32, height: lyricsOpen ? 28 : 32 }}
                onClick={onNext}
                title={t("music.next")}
              >
                <SkipForward size={lyricsOpen ? 14 : 16} fill="currentColor" />
              </button>
            </div>
          </div>
        </div>

        {/* Right panel: Apple Music-style synced lyrics */}
        {lyricsOpen && (
          <AppleLyricsPanel
            lang={lang}
            lyrics={lyrics}
            loading={lyricsLoading}
            error={lyricsError}
            livePosition={effectivePos}
            canSeek={media.canSeek}
            provider={lyricsProvider}
            onProviderChange={(next) => {
              if (next === lyricsProvider) return;
              lastFetchedKeyRef.current = "";
              setLyricsProvider(next);
            }}
            onSeek={onSeek}
            onUnsupportedSeek={onUnsupportedSeek}
          />
        )}
      </div>
    </div>
  );
}
