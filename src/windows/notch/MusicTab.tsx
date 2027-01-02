import { invoke } from "@tauri-apps/api/core";
import {
  AlignLeft,
  Disc3,
  Languages,
  Music2,
  Pause,
  Play,
  SkipBack,
  SkipForward,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { AmbientArtBackdrop } from "../../components/AmbientArtBackdrop";
import { MediaScrubber } from "../../components/MediaScrubber";
import {
  useLiquidPillSpring,
  useMeasuredPillTarget,
} from "../../components/useLiquidPillSpring";
import { useLiquidTapRipple } from "../../components/useLiquidTapRipple";
import { createTranslator, type ResolvedLanguage } from "../../shared/i18n";
import { NOTCH_I18N } from "../../shared/i18n/notch";
import type { NotchLiquidUiStyle } from "../../shared/settings";
import { AppleLyricsPanel } from "./AppleLyricsPanel";
import type { TranslatedLyricsDto } from "./types";
import type { MediaSessionInfoDto } from "./useNotchLiveActivities";
import "./notch-live.css";
import "./notch-music.css";

export interface LyricWordDto {
  timeSec: number;
  text: string;
  durationSec?: number;
  joinPrev?: boolean;
}

export interface LyricLineDto {
  timeSec: number;
  text: string;
  words?: LyricWordDto[];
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
  sourceAumid?: string;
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
  liquidStyle?: NotchLiquidUiStyle;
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

export function MusicTab({
  lang = "es",
  liquidStyle = "liquid",
  media,
  livePosition,
  seekHint,
  trackSwapSeq = 0,
  trackSwapDir = 1,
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
  const [brokenThumbUrl, setBrokenThumbUrl] = useState<string | null>(null);
  const [scrubPos, setScrubPos] = useState<number | null>(null);
  const [lyricsOpen, setLyricsOpen] = useState<boolean>(showLyrics !== false);
  const [lyrics, setLyrics] = useState<SyncedLyricsDto | null>(null);
  const [lyricsLoading, setLyricsLoading] = useState(false);
  const [lyricsError, setLyricsError] = useState(false);
  const [translationEnabled, setTranslationEnabled] = useState(false);
  const [showTranslation, setShowTranslation] = useState(false);
  const [translated, setTranslated] = useState<TranslatedLyricsDto | null>(null);
  const [translating, setTranslating] = useState(false);
  const [translateError, setTranslateError] = useState(false);
  const lastFetchedKeyRef = useRef<string>("");
  const lastBaseTrackRef = useRef<string>("");
  const lyricsRef = useRef<SyncedLyricsDto | null>(null);
  lyricsRef.current = lyrics;
  const translateReqIdRef = useRef(0);
  const sessionBtnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const t = useMemo(() => createTranslator(NOTCH_I18N, lang), [lang]);
  const tapRipple = useLiquidTapRipple(liquidStyle);
  const activeSessionKey =
    sessions && sessions.length > 1
      ? sessions.find((s) => s.isSelected)?.aumid ?? sessions[0]?.aumid ?? null
      : null;
  const sessionPillTarget = useMeasuredPillTarget(
    activeSessionKey,
    (k) => sessionBtnRefs.current[k],
    [sessions?.length ?? 0, lang],
    Boolean(sessions && sessions.length > 1)
  );
  const sessionPillRef = useLiquidPillSpring({
    target: sessionPillTarget,
    style: liquidStyle,
    enabled: Boolean(sessions && sessions.length > 1),
  });
  const defaultTargetLang = lang === "es" ? "es" : "en";

  const runTranslateLyrics = useCallback(
    async (targetLyrics: SyncedLyricsDto, preferredLang: string) => {
      if (!targetLyrics.synced || targetLyrics.lines.length === 0) return;
      const reqId = ++translateReqIdRef.current;
      const lines = targetLyrics.lines.map((l) => l.text);
      setTranslating(true);
      setTranslateError(false);

      const normalizeLang = (raw: string | undefined | null): string =>
        (raw ?? "").trim().toLowerCase().slice(0, 2);

      try {
        let res = await invoke<TranslatedLyricsDto>("translate_lyrics", {
          trackKey: targetLyrics.trackKey,
          targetLang: preferredLang,
          lines,
        });
        if (reqId !== translateReqIdRef.current) return;

        // If the source language already matches the UI language, swap en <-> es once
        const detected = normalizeLang(res?.detectedLang);
        if (detected && detected === normalizeLang(preferredLang)) {
          const swappedLang = normalizeLang(preferredLang) === "es" ? "en" : "es";
          res = await invoke<TranslatedLyricsDto>("translate_lyrics", {
            trackKey: targetLyrics.trackKey,
            targetLang: swappedLang,
            lines,
          });
          if (reqId !== translateReqIdRef.current) return;
        }

        setTranslated(res ?? null);
        setShowTranslation(Boolean(res?.lines?.length));
      } catch {
        if (reqId !== translateReqIdRef.current) return;
        setTranslated(null);
        setShowTranslation(false);
        setTranslateError(true);
      } finally {
        if (reqId === translateReqIdRef.current) {
          setTranslating(false);
        }
      }
    },
    []
  );

  useEffect(() => {
    setLyricsOpen(showLyrics !== false);
  }, [showLyrics]);

  const trackResetKey = `${media.sourceAumid ?? media.sourceApp}|${media.title}|${media.artist}|${trackSwapSeq}`;

  useEffect(() => {
    setScrubPos(null);
  }, [trackResetKey]);

  const baseLyricsTrackKey =
    media.hasSession && media.title.trim()
      ? `${media.title.trim()}|${media.artist.trim()}|${media.album.trim()}`
      : "";
  const durBucket = media.durationSec > 1 ? Math.round(media.durationSec / 3) * 3 : 0;
  const lyricsQueryKey = baseLyricsTrackKey ? `${baseLyricsTrackKey}|${durBucket}` : "";

  // Immediately clear old-track lyrics whenever the base track changes (no stale flash during debounce).
  useEffect(() => {
    if (lastBaseTrackRef.current === baseLyricsTrackKey) return;
    lastBaseTrackRef.current = baseLyricsTrackKey;
    lastFetchedKeyRef.current = "";
    translateReqIdRef.current += 1;
    lyricsRef.current = null;
    setLyrics(null);
    setLyricsError(false);
    setLyricsLoading(Boolean(baseLyricsTrackKey));
    setTranslated(null);
    setTranslateError(false);
    setTranslating(false);
    if (!translationEnabled) {
      setShowTranslation(false);
    }
  }, [baseLyricsTrackKey, translationEnabled]);

  // Sticky auto-translation across tracks when translationEnabled is active
  useEffect(() => {
    if (!translationEnabled || !lyricsOpen || !lyrics?.synced || lyrics.lines.length === 0) {
      return;
    }
    if (translated?.trackKey === lyrics.trackKey) return;
    void runTranslateLyrics(lyrics, defaultTargetLang);
  }, [
    translationEnabled,
    lyricsOpen,
    lyrics,
    translated?.trackKey,
    defaultTargetLang,
    runTranslateLyrics,
  ]);

  // Always queries in "auto" mode: backend seamlessly falls back LRCLIB -> NetEase -> Kugou -> Kuwo -> Lyrics.ovh
  // Debounce briefly when durationSec <= 0 so a fresh duration update avoids a redundant lookup.
  useEffect(() => {
    if (!lyricsOpen || !lyricsQueryKey) return;
    if (lastFetchedKeyRef.current === lyricsQueryKey) return;
    let cancelled = false;
    const isBackgroundRefetch = Boolean(lyricsRef.current?.synced);
    const delayMs = media.durationSec > 0 ? 0 : 350;
    const tid = window.setTimeout(() => {
      if (cancelled) return;
      if (!isBackgroundRefetch) {
        setLyricsLoading(true);
        setLyricsError(false);
      }
      invoke<SyncedLyricsDto>("get_synced_lyrics", {
        title: media.title,
        artist: media.artist,
        album: media.album,
        durationSec: media.durationSec,
        provider: "auto",
      })
        .then((res) => {
          if (cancelled) return;
          lastFetchedKeyRef.current = lyricsQueryKey;
          if (!isBackgroundRefetch || res?.synced) {
            setLyrics(res ?? null);
          }
        })
        .catch(() => {
          if (cancelled) return;
          if (!isBackgroundRefetch) {
            lastFetchedKeyRef.current = "";
            setLyrics(null);
            setLyricsError(true);
          }
        })
        .finally(() => {
          if (!cancelled && !isBackgroundRefetch) setLyricsLoading(false);
        });
    }, delayMs);
    return () => {
      cancelled = true;
      window.clearTimeout(tid);
    };
  }, [lyricsOpen, lyricsQueryKey, media.title, media.artist, media.album, media.durationSec]);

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
      }, 360);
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

  const renderArtwork = (sizeClass: "lg" | "sm", iconSize: number) => (
    <button
      type="button"
      key={trackSwapSeq > 0 ? `art-${trackSwapSeq}` : "art"}
      className={`music-art-frame ${sizeClass} ${media.isPlaying ? "playing" : ""} ${
        trackSwapSeq > 0 ? "liquid-art-bounce" : ""
      } ${media.hasSession ? "clickable" : ""}`}
      style={{ ["--swap-dir" as string]: trackSwapDir } as CSSProperties}
      disabled={!media.hasSession}
      title={
        media.hasSession
          ? media.sourceApp
            ? t("media.openAppTooltip", { app: media.sourceApp })
            : t("media.openPlayerTooltip")
          : undefined
      }
      aria-label={
        media.hasSession
          ? media.sourceApp
            ? t("media.openAppTooltip", { app: media.sourceApp })
            : t("media.openPlayerTooltip")
          : undefined
      }
      onClick={(e) => {
        if (!media.hasSession) return;
        e.stopPropagation();
        void invoke("open_media_source_app").catch(() => {});
      }}
    >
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
    </button>
  );

  const fftStrip = (
    <div
      className="fft-spectrum"
      aria-hidden="true"
      style={{
        display: "flex",
        alignItems: "flex-end",
        gap: 3.5,
        height: 15,
        padding: "0 1px",
      }}
    >
      {normalizedBands.map((val, idx) => {
        if (hasLiveFft) {
          const h = Math.max(3, Math.round(3 + val * 12));
          return (
            <span
              key={idx}
              className="music-wave-bar"
              style={{
                height: `${h}px`,
                opacity: 0.52 + val * 0.48,
              }}
            />
          );
        }
        return (
          <span
            key={idx}
            className={`music-wave-bar ${media.isPlaying ? "idle-wave" : "paused"}`}
            style={
              media.isPlaying
                ? {
                    animationDelay: `${((idx * 140) % 720)}ms`,
                    animationDuration: `${1.05 + ((idx % 3) * 0.22)}s`,
                  }
                : undefined
            }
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
          <div className="music-source-pills">
            {sessionPillTarget.ready && (
              <span
                ref={sessionPillRef}
                className="music-source-indicator liquid-pill-indicator"
                aria-hidden="true"
              />
            )}
            {sessions.map((sess) => (
              <button
                key={sess.aumid}
                ref={(el) => {
                  sessionBtnRefs.current[sess.aumid] = el;
                }}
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
        </div>
      )}

      {/* Uniform GPU-crossfaded animated album-art backdrop covering the entire Music card */}
      <AmbientArtBackdrop
        imageUrl={validThumb}
        opacity={0.44}
        playing={media.isPlaying}
        blurPx={36}
        saturate={1.55}
        brightness={0.76}
        insetPx={-44}
        driftClassName="music-ambient-drift-wrap"
        zIndex={0}
      />
      <div className="music-ambient-vignette" />

      <div className={`music-main-row ${lyricsOpen ? "lyrics-open" : ""}`}>
        {/* Player column */}
        <div className={`music-player-col ${lyricsOpen ? "lyrics-open" : ""}`}>
          {lyricsOpen ? (
            <div className="music-hero-row">
              {renderArtwork("sm", 26)}
              <div
                key={trackSwapSeq}
                className={trackSwapSeq > 0 ? "media-track-swap" : undefined}
                style={{ minWidth: 0, flex: 1, ["--swap-dir" as string]: trackSwapDir }}
              >
                <div className="music-track-title" title={media.title}>
                  {media.title || t("music.unknownTrack")}
                </div>
                <div className="music-track-artist" title={media.artist}>
                  {media.artist || media.album || t("music.unknownArtist")}
                </div>
              </div>
            </div>
          ) : (
            renderArtwork("lg", 38)
          )}

          {/* Visualizer, scrubber & transport */}
          <div
            style={{
              flex: 1,
              minWidth: 0,
              display: "flex",
              flexDirection: "column",
              justifyContent: lyricsOpen ? "flex-end" : "center",
              height: lyricsOpen ? undefined : "100%",
              gap: lyricsOpen ? 7 : 10,
            }}
          >
            {!lyricsOpen && (
              <div
                key={trackSwapSeq}
                className={trackSwapSeq > 0 ? "media-track-swap" : undefined}
                style={{ minWidth: 0, ["--swap-dir" as string]: trackSwapDir }}
              >
                <div className="music-track-title lg" title={media.title}>
                  {media.title || t("music.unknownTrack")}
                </div>
                <div className="music-track-artist lg" title={media.artist}>
                  {media.artist || media.album || t("music.unknownArtist")}
                </div>
              </div>
            )}

            {fftStrip}

            {/* Shared minimalist scrubber (resets cleanly on track switch) */}
            <MediaScrubber
              hasSession={media.hasSession}
              durationSec={duration}
              livePosition={livePosition}
              canSeek={media.canSeek}
              trackResetKey={trackResetKey}
              seekHint={seekHint}
              accentOnHover={false}
              labels={{
                seekAria: t("media.seekAria"),
                seekTooltip: t("media.seekTooltip"),
                seekUnsupported: t("media.seekUnsupportedShort", {
                  source: media.sourceApp || t("media.thisPlayer"),
                }),
                noActiveMedia: t("control.noActiveMedia"),
              }}
              onSeek={(sec) => {
                setScrubPos(null);
                onSeek(sec);
              }}
              onUnsupportedSeek={onUnsupportedSeek}
              onScrubPreview={setScrubPos}
              onScrubbingChange={(scrubbing) => {
                if (!scrubbing) setScrubPos(null);
                onScrubbingChange?.(scrubbing);
              }}
            />

            {/* Transport controls + sleek lyrics toggle icon */}
            <div className="music-transport-row">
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
                className={`media-play-btn liquid-tap-target liquid-play-morph ${
                  media.isPlaying ? "is-playing" : "is-paused"
                }`}
                style={lyricsOpen ? { width: 35, height: 35 } : { width: 40, height: 40 }}
                onPointerDown={tapRipple.onPointerDown}
                onClick={onPlayPause}
                title={media.isPlaying ? t("music.pause") : t("music.play")}
              >
                {media.isPlaying ? (
                  <Pause size={lyricsOpen ? 15 : 18} fill="currentColor" />
                ) : (
                  <Play size={lyricsOpen ? 15 : 18} fill="currentColor" style={{ marginLeft: 2 }} />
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

              {lyricsOpen && lyrics?.synced && lyrics.lines.length > 0 && (
                <button
                  type="button"
                  className={`music-translate-icon-btn ${
                    translationEnabled && showTranslation ? "active" : ""
                  }`}
                  title={
                    translating
                      ? t("lyricsTranslating")
                      : translationEnabled
                      ? showTranslation
                        ? t("lyricsShowOriginal")
                        : t("lyricsShowTranslation")
                      : t("lyricsTranslate")
                  }
                  aria-label={t("lyricsTranslate")}
                  aria-pressed={translationEnabled && showTranslation}
                  disabled={translating}
                  onClick={() => {
                    if (!lyrics?.synced || lyrics.lines.length === 0) return;
                    if (!translationEnabled) {
                      setTranslationEnabled(true);
                      if (translated?.trackKey === lyrics.trackKey) {
                        setShowTranslation(true);
                      } else {
                        void runTranslateLyrics(lyrics, defaultTargetLang);
                      }
                    } else if (translated?.trackKey === lyrics.trackKey) {
                      setTranslationEnabled(false);
                      setShowTranslation(false);
                    } else {
                      void runTranslateLyrics(lyrics, defaultTargetLang);
                    }
                  }}
                >
                  <Languages size={13} />
                </button>
              )}

              <button
                type="button"
                className={`music-lyrics-icon-btn ${lyricsOpen ? "active" : ""}`}
                title={lyricsOpen ? t("music.hideLyrics") : t("music.showLyricsTooltip")}
                aria-label={lyricsOpen ? t("music.hideLyrics") : t("music.lyricsAria")}
                aria-pressed={lyricsOpen}
                onClick={() => setLyricsOpen((v) => !v)}
              >
                <AlignLeft size={13} />
              </button>
            </div>
          </div>
        </div>

        {/* Right panel: Borderless native-Hz Apple Music synced lyrics over uniform artwork canvas */}
        {lyricsOpen && (
          <AppleLyricsPanel
            lang={lang}
            lyrics={lyrics}
            loading={lyricsLoading}
            error={lyricsError}
            media={media}
            scrubPos={scrubPos}
            canSeek={media.canSeek}
            onSeek={onSeek}
            onUnsupportedSeek={onUnsupportedSeek}
            translatedLines={
              translated && lyrics && translated.trackKey === lyrics.trackKey
                ? translated.lines
                : null
            }
            showTranslation={
              Boolean(
                showTranslation &&
                  translated &&
                  lyrics &&
                  translated.trackKey === lyrics.trackKey
              )
            }
            detectedLang={
              translated && lyrics && translated.trackKey === lyrics.trackKey
                ? translated.detectedLang
                : null
            }
            translating={translating}
            translateError={translateError}
            onToggleShowTranslation={() => {
              if (!lyrics) return;
              if (translated?.trackKey === lyrics.trackKey) {
                setShowTranslation((prev) => !prev);
              } else {
                setTranslationEnabled(true);
                void runTranslateLyrics(lyrics, defaultTargetLang);
              }
            }}
          />
        )}
      </div>
    </div>
  );
}
