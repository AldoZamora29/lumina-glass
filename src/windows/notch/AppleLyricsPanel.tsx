import { Loader2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createTranslator, type ResolvedLanguage } from "../../shared/i18n";
import { NOTCH_I18N } from "../../shared/i18n/notch";
import type { LyricLineDto, MediaState, SyncedLyricsDto } from "./MusicTab";
import { computeLivePosition } from "./types";
import "./notch-music.css";

export interface AppleLyricsLineState {
  activeIdx: number;
  lineProgress: number;
  interlude: boolean;
}

/**
 * Pure helper computing the active line index, progressive horizontal fill
 * (0..1) inside that line, and whether the track is in an instrumental interlude.
 */
export function computeAppleLyricsLineState(
  lines: LyricLineDto[],
  livePosition: number
): AppleLyricsLineState {
  if (!lines || lines.length === 0) {
    return { activeIdx: -1, lineProgress: 0, interlude: false };
  }
  const pos = Number.isFinite(livePosition) ? Math.max(0, livePosition) : 0;
  // Slight perceptual lead (+0.08s) so words illuminate right as vocals arrive
  if (pos + 0.08 < lines[0].timeSec) {
    return { activeIdx: -1, lineProgress: 0, interlude: lines[0].timeSec >= 2.5 };
  }

  let activeIdx = 0;
  for (let i = 0; i < lines.length; i++) {
    if (pos + 0.08 >= lines[i].timeSec) {
      activeIdx = i;
    } else {
      break;
    }
  }

  const start = lines[activeIdx].timeSec;
  const next = activeIdx + 1 < lines.length ? lines[activeIdx + 1].timeSec : start + 4.0;
  const span = Math.max(0.6, next - start);
  const rawProgress = (pos - start) / Math.min(span, 7.5);
  const lineProgress = Math.max(0, Math.min(1, rawProgress));
  const interlude = activeIdx + 1 < lines.length && span >= 6.5 && pos - start >= 4.2;

  return { activeIdx, lineProgress, interlude };
}

function formatDuration(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export interface AppleLyricsPanelProps {
  lang: ResolvedLanguage;
  lyrics: SyncedLyricsDto | null;
  loading: boolean;
  error: boolean;
  media: MediaState;
  scrubPos: number | null;
  canSeek: boolean;
  onSeek: (sec: number) => void;
  onUnsupportedSeek?: () => void;
}

export function AppleLyricsPanel({
  lang,
  lyrics,
  loading,
  error,
  media,
  scrubPos,
  canSeek,
  onSeek,
  onUnsupportedSeek,
}: AppleLyricsPanelProps) {
  const t = useMemo(() => createTranslator(NOTCH_I18N, lang), [lang]);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const lineRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const activeFillRef = useRef<HTMLSpanElement | null>(null);
  const userScrollUntilRef = useRef(0);
  const mediaRef = useRef(media);
  mediaRef.current = media;
  const scrubPosRef = useRef(scrubPos);
  scrubPosRef.current = scrubPos;
  const lyricsRef = useRef(lyrics);
  lyricsRef.current = lyrics;
  const scrollTargetRef = useRef<number | null>(null);
  const scrollFloatRef = useRef<number>(0);

  const [displayState, setDisplayState] = useState<{
    activeIdx: number;
    interlude: boolean;
  }>({ activeIdx: -1, interlude: false });
  const displayStateRef = useRef(displayState);
  displayStateRef.current = displayState;

  // Reset refs when track lyrics change
  useEffect(() => {
    lineRefs.current = [];
    scrollTargetRef.current = null;
    if (lyrics?.synced && lyrics.lines.length > 0) {
      const pos = scrubPosRef.current ?? computeLivePosition(mediaRef.current, Date.now());
      const st = computeAppleLyricsLineState(lyrics.lines, pos);
      const next = { activeIdx: st.activeIdx, interlude: st.interlude };
      displayStateRef.current = next;
      setDisplayState(next);
      if (scrollRef.current) {
        scrollFloatRef.current = scrollRef.current.scrollTop;
      }
    } else {
      const empty = { activeIdx: -1, interlude: false };
      displayStateRef.current = empty;
      setDisplayState(empty);
    }
  }, [lyrics]);

  // 60fps rAF sync engine: drives horizontal word fill + damped Apple Music scroll directly in DOM
  useEffect(() => {
    if (!lyrics?.synced || lyrics.lines.length === 0) return;

    let rafId = 0;
    let lastMs = performance.now();
    let disposed = false;

    const tick = (nowMs: number) => {
      if (disposed) return;
      const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastMs) / 1000));
      lastMs = nowMs;

      const curLyrics = lyricsRef.current;
      if (!curLyrics?.synced || curLyrics.lines.length === 0) return;

      const pos =
        scrubPosRef.current !== null
          ? scrubPosRef.current
          : computeLivePosition(mediaRef.current, Date.now());
      const st = computeAppleLyricsLineState(curLyrics.lines, pos);

      // Only trigger React re-render when the active line or interlude state changes
      if (
        st.activeIdx !== displayStateRef.current.activeIdx ||
        st.interlude !== displayStateRef.current.interlude
      ) {
        const next = { activeIdx: st.activeIdx, interlude: st.interlude };
        displayStateRef.current = next;
        setDisplayState(next);
      }

      // Direct 60fps DOM update for progressive horizontal fill on active line
      if (activeFillRef.current) {
        const pct = Math.min(100, Math.max(0, st.lineProgress * 100));
        activeFillRef.current.style.setProperty("--line-fill", `${pct.toFixed(2)}%`);
      }

      // Critically-damped exponential scroll glide toward ~38% viewport height
      let scrolling = false;
      const container = scrollRef.current;
      if (container && st.activeIdx >= 0 && nowMs >= userScrollUntilRef.current) {
        const el = lineRefs.current[st.activeIdx];
        if (el) {
          const target = Math.max(
            0,
            Math.min(
              container.scrollHeight - container.clientHeight,
              el.offsetTop - container.clientHeight * 0.38 + el.offsetHeight / 2
            )
          );
          if (scrollTargetRef.current === null) {
            scrollFloatRef.current = container.scrollTop;
          }
          scrollTargetRef.current = target;
          const diff = target - scrollFloatRef.current;
          if (Math.abs(diff) > 0.4) {
            scrollFloatRef.current += diff * (1 - Math.exp(-8.5 * dt));
            container.scrollTop = scrollFloatRef.current;
            scrolling = true;
          } else {
            scrollFloatRef.current = target;
            container.scrollTop = target;
          }
        }
      }

      if (mediaRef.current.isPlaying || scrubPosRef.current !== null || scrolling) {
        rafId = requestAnimationFrame(tick);
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      disposed = true;
      if (rafId !== 0) cancelAnimationFrame(rafId);
    };
  }, [
    lyrics,
    media.isPlaying,
    media.anchorPositionSec,
    media.anchorUpdatedUnixMs,
    media.playbackRate,
    scrubPos,
  ]);

  const handleWheel = () => {
    userScrollUntilRef.current = performance.now() + 3500;
    if (scrollRef.current) {
      scrollFloatRef.current = scrollRef.current.scrollTop;
    }
  };

  return (
    <div className="apple-lyrics-panel" data-wheel-capture="true">
      <div
        ref={scrollRef}
        className="apple-lyrics-scroll"
        onWheel={handleWheel}
        onTouchMove={handleWheel}
      >
        {loading ? (
          <div className="apple-lyrics-state">
            <Loader2 size={16} className="spin-anim" />
            <span>{t("music.lyricsLoading")}</span>
          </div>
        ) : lyrics?.synced && lyrics.lines.length > 0 ? (
          <>
            {displayState.interlude && displayState.activeIdx < 0 && (
              <div className="apple-interlude-dots" aria-hidden="true">
                <span className="apple-interlude-dot" />
                <span className="apple-interlude-dot" />
                <span className="apple-interlude-dot" />
              </div>
            )}
            {lyrics.lines.map((line, idx) => {
              const isActive = idx === displayState.activeIdx;
              const isPast = displayState.activeIdx >= 0 && idx < displayState.activeIdx;
              const dist =
                displayState.activeIdx >= 0
                  ? Math.abs(idx - displayState.activeIdx)
                  : idx;
              const stateCls = isActive
                ? "active"
                : isPast
                ? dist === 1
                  ? "dist-1"
                  : "past"
                : dist === 1
                ? "dist-1"
                : dist === 2
                ? "dist-2"
                : "dist-far";

              return (
                <button
                  key={`${line.timeSec}-${idx}`}
                  ref={(el) => {
                    lineRefs.current[idx] = el;
                  }}
                  type="button"
                  className={`apple-lyric-line ${stateCls}`}
                  onClick={() => {
                    userScrollUntilRef.current = 0;
                    if (canSeek) {
                      onSeek(line.timeSec);
                    } else {
                      onUnsupportedSeek?.();
                    }
                  }}
                  title={
                    canSeek
                      ? t("music.jumpTo", { time: formatDuration(line.timeSec) })
                      : t("media.seekUnsupportedPlain")
                  }
                  style={{ cursor: canSeek ? "pointer" : "default" }}
                >
                  {isActive ? (
                    <span
                      ref={activeFillRef}
                      className="apple-lyric-text-fill"
                    >
                      {line.text || "♪"}
                    </span>
                  ) : (
                    line.text || "♪"
                  )}
                </button>
              );
            })}
            {displayState.interlude && displayState.activeIdx >= 0 && (
              <div className="apple-interlude-dots" aria-hidden="true" style={{ display: "none" }} />
            )}
          </>
        ) : lyrics?.plainText ? (
          <div className="apple-lyrics-plain">{lyrics.plainText}</div>
        ) : (
          <div className="apple-lyrics-state">
            <span>{error ? t("music.lyricsError") : t("music.lyricsEmpty")}</span>
          </div>
        )}
      </div>
    </div>
  );
}
