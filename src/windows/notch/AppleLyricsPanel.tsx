import { Loader2 } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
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
  const vocalDur = Math.min(span, 7.5);
  const rawProgress = (pos - start) / vocalDur;
  const lineProgress = Math.max(0, Math.min(1, rawProgress));
  const interlude =
    activeIdx + 1 < lines.length &&
    span >= 7.0 &&
    pos - start >= Math.min(span * 0.72, 6.2) &&
    next - pos >= 2.0;

  return { activeIdx, lineProgress, interlude };
}

/** Splits a lyric line into trimmed display words (fallback `["♪"]`). */
export function splitLineWords(text: string): string[] {
  const parts = (text || "").trim().split(/\s+/).filter(Boolean);
  return parts.length > 0 ? parts : ["♪"];
}

/**
 * Computes shifted dual linear-gradient stops `[a, b]` (in `%`) for a word fill.
 * At `progress = 0`, returns `[-24, 0]` so zero white bleeds onto the first character.
 * At `progress = 1`, returns `[100, 124]` so the entire word is crisp white.
 */
export function computeWordGradientStops(progress: number): [number, number] {
  const p = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 0;
  const feather = 24;
  const a = p * (100 + feather) - feather;
  return [a, a + feather];
}

/**
 * Computes per-word progress (0..1) for the active line:
 * - Uses Enhanced LRC `line.words` timestamps when available.
 * - Falls back to character-weighted sequential progress with soft overlap
 *   so multi-line wrapped lyrics sweep naturally top-left → bottom-right.
 */
export function computeWordProgresses(
  line: LyricLineDto,
  livePos: number,
  lineProgress: number
): number[] {
  if (line.words && line.words.length > 0) {
    const out: number[] = new Array(line.words.length);
    for (let i = 0; i < line.words.length; i++) {
      const start = line.words[i].timeSec;
      const next =
        i + 1 < line.words.length ? line.words[i + 1].timeSec : start + 0.45;
      const dur = Math.max(0.14, next - start);
      const raw = (livePos - start) / dur;
      out[i] = Math.max(0, Math.min(1, raw));
    }
    return out;
  }

  const words = splitLineWords(line.text);
  const totalWeight = words.reduce((acc, w) => acc + Math.max(2, w.length), 0);
  if (totalWeight <= 0) return [Math.max(0, Math.min(1, lineProgress))];

  const lp = Math.max(0, Math.min(1, lineProgress));
  if (lp >= 0.999) return words.map(() => 1);
  const out: number[] = new Array(words.length);
  let cursor = 0;
  for (let i = 0; i < words.length; i++) {
    const weight = Math.max(2, words[i].length);
    const start = (cursor / totalWeight) * 0.88;
    const span = weight / totalWeight;
    cursor += weight;
    // Slight soft lead/overlap makes transitions feel vocal and liquid, reaching 100% cleanly at line end
    const denom = Math.max(0.04, span * 1.12);
    const raw = (lp - start) / denom;
    out[i] = Math.max(0, Math.min(1, raw));
  }
  return out;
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
  const wordRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const userScrollUntilRef = useRef(0);
  const mediaRef = useRef(media);
  mediaRef.current = media;
  const scrubPosRef = useRef(scrubPos);
  scrubPosRef.current = scrubPos;
  const lyricsRef = useRef(lyrics);
  lyricsRef.current = lyrics;
  const scrollPosRef = useRef(0);
  const scrollVelRef = useRef(0);
  const scrollInitedRef = useRef(false);

  const [syncOffsetSec, setSyncOffsetSec] = useState(0);
  const syncOffsetRef = useRef(0);
  syncOffsetRef.current = syncOffsetSec;

  const [displayState, setDisplayState] = useState<{
    activeIdx: number;
    interlude: boolean;
  }>({ activeIdx: -1, interlude: false });
  const displayStateRef = useRef(displayState);
  displayStateRef.current = displayState;

  // Reset refs and manual sync offset when track lyrics change
  useEffect(() => {
    lineRefs.current = [];
    wordRefs.current = [];
    scrollPosRef.current = 0;
    scrollVelRef.current = 0;
    scrollInitedRef.current = false;
    userScrollUntilRef.current = 0;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    syncOffsetRef.current = 0;
    setSyncOffsetSec(0);
    if (lyrics?.synced && lyrics.lines.length > 0) {
      const pos = scrubPosRef.current ?? computeLivePosition(mediaRef.current, Date.now());
      const st = computeAppleLyricsLineState(lyrics.lines, pos);
      const next = { activeIdx: st.activeIdx, interlude: st.interlude };
      displayStateRef.current = next;
      setDisplayState(next);
    } else {
      const empty = { activeIdx: -1, interlude: false };
      displayStateRef.current = empty;
      setDisplayState(empty);
    }
  }, [lyrics]);

  const paintActiveWords = useCallback((pos: number, st: AppleLyricsLineState) => {
    const curLyrics = lyricsRef.current;
    if (!curLyrics?.synced || st.activeIdx < 0 || st.activeIdx >= curLyrics.lines.length) return;
    if (st.activeIdx !== displayStateRef.current.activeIdx) return;
    const line = curLyrics.lines[st.activeIdx];
    const progresses = computeWordProgresses(line, pos, st.lineProgress);
    for (let i = 0; i < progresses.length; i++) {
      const el = wordRefs.current[i];
      if (!el) continue;
      const p = progresses[i];
      // Smooth active crest peaks mid-word for Apple Music vocal buoyancy
      const crest = p > 0 && p < 1 ? Math.sin(p * Math.PI) : 0;
      const glow = p >= 1 ? 0.24 : 0.42 * crest;
      const lift = p > 0 && p < 1 ? crest : p >= 1 ? 0.14 : 0;
      const [stopA, stopB] = computeWordGradientStops(p);
      el.style.setProperty("--wp-a", `${stopA.toFixed(1)}%`);
      el.style.setProperty("--wp-b", `${stopB.toFixed(1)}%`);
      el.style.setProperty("--wglow", glow.toFixed(3));
      el.style.setProperty("--wlift", lift.toFixed(3));
    }
  }, []);

  // Immediately illuminate active line words on seeks or sync-offset changes even while paused
  useLayoutEffect(() => {
    const curLyrics = lyricsRef.current;
    if (!curLyrics?.synced || curLyrics.lines.length === 0) return;
    const basePos =
      scrubPosRef.current !== null
        ? scrubPosRef.current
        : computeLivePosition(mediaRef.current, Date.now());
    const pos = Math.max(0, basePos + syncOffsetRef.current);
    const st = computeAppleLyricsLineState(curLyrics.lines, pos);
    paintActiveWords(pos, st);
  }, [
    displayState.activeIdx,
    lyrics,
    media.anchorPositionSec,
    media.anchorUpdatedUnixMs,
    media.isPlaying,
    scrubPos,
    syncOffsetSec,
    paintActiveWords,
  ]);

  // 60fps rAF kinetic engine: per-word illumination + second-order spring scroll
  useEffect(() => {
    if (!lyrics?.synced || lyrics.lines.length === 0) return;

    let rafId = 0;
    let lastMs = performance.now();
    let disposed = false;

    const tick = (nowMs: number) => {
      if (disposed) return;
      const dt = Math.min(0.04, Math.max(0.001, (nowMs - lastMs) / 1000));
      lastMs = nowMs;

      const curLyrics = lyricsRef.current;
      if (!curLyrics?.synced || curLyrics.lines.length === 0) return;

      const basePos =
        scrubPosRef.current !== null
          ? scrubPosRef.current
          : computeLivePosition(mediaRef.current, Date.now());
      const pos = Math.max(0, basePos + syncOffsetRef.current);
      const st = computeAppleLyricsLineState(curLyrics.lines, pos);

      // Only trigger React re-render when the active line or interlude state changes
      if (
        st.activeIdx !== displayStateRef.current.activeIdx ||
        st.interlude !== displayStateRef.current.interlude
      ) {
        if (st.activeIdx !== displayStateRef.current.activeIdx) {
          wordRefs.current = [];
        }
        const next = { activeIdx: st.activeIdx, interlude: st.interlude };
        displayStateRef.current = next;
        setDisplayState(next);
      }

      // Direct 60fps DOM update for per-word illumination & micro-lift on active line
      paintActiveWords(pos, st);

      // Second-order spring scroll for organic Apple Music inertia
      let scrolling = false;
      const container = scrollRef.current;
      if (container && st.activeIdx >= 0 && nowMs >= userScrollUntilRef.current) {
        const el = lineRefs.current[st.activeIdx];
        if (el) {
          const target = Math.max(
            0,
            Math.min(
              container.scrollHeight - container.clientHeight,
              el.offsetTop - container.clientHeight * 0.36 + el.offsetHeight / 2
            )
          );
          if (!scrollInitedRef.current) {
            scrollPosRef.current = container.scrollTop;
            scrollVelRef.current = 0;
            scrollInitedRef.current = true;
          }
          const diff = target - scrollPosRef.current;
          if (Math.abs(diff) > 0.35 || Math.abs(scrollVelRef.current) > 1.2) {
            const k = 115;
            const c = 20;
            const acc = diff * k - scrollVelRef.current * c;
            scrollVelRef.current += acc * dt;
            scrollPosRef.current = Math.max(
              0,
              Math.min(
                container.scrollHeight - container.clientHeight,
                scrollPosRef.current + scrollVelRef.current * dt
              )
            );
            container.scrollTop = scrollPosRef.current;
            scrolling = true;
          } else {
            scrollPosRef.current = target;
            scrollVelRef.current = 0;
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
    syncOffsetSec,
    paintActiveWords,
  ]);

  const handleWheel = () => {
    userScrollUntilRef.current = performance.now() + 3500;
    if (scrollRef.current) {
      scrollPosRef.current = scrollRef.current.scrollTop;
      scrollVelRef.current = 0;
    }
  };

  const adjustOffset = (delta: number) => {
    setSyncOffsetSec((prev) => {
      const next = Math.max(-5, Math.min(5, Math.round((prev + delta) * 100) / 100));
      syncOffsetRef.current = next;
      return next;
    });
  };

  const formattedOffset = `${syncOffsetSec > 0 ? "+" : ""}${syncOffsetSec.toFixed(2).replace(/\.00$/, "")}s`;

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
                  ? "dist-1 past"
                  : "past"
                : dist === 1
                ? "dist-1"
                : dist === 2
                ? "dist-2"
                : "dist-far";
              const words = isActive
                ? line.words && line.words.length > 0
                  ? line.words.map((w) => w.text)
                  : splitLineWords(line.text)
                : null;

              return (
                <div key={`${line.timeSec}-${idx}`} className="apple-lyric-entry">
                  <button
                    ref={(el) => {
                      lineRefs.current[idx] = el;
                    }}
                    type="button"
                    className={`apple-lyric-line ${stateCls}`}
                    style={
                      {
                        cursor: canSeek ? "pointer" : "default",
                        "--line-dist": Math.min(4, dist),
                      } as CSSProperties
                    }
                    onClick={() => {
                      userScrollUntilRef.current = 0;
                      if (canSeek) {
                        onSeek(Math.max(0, line.timeSec - syncOffsetRef.current));
                      } else {
                        onUnsupportedSeek?.();
                      }
                    }}
                    title={
                      canSeek
                        ? t("music.jumpTo", { time: formatDuration(line.timeSec) })
                        : t("media.seekUnsupportedPlain")
                    }
                  >
                    {isActive && words ? (
                      <span className="apple-lyric-words">
                        {words.map((word, wIdx) => (
                          <span
                            key={`${wIdx}-${word}`}
                            ref={(el) => {
                              wordRefs.current[wIdx] = el;
                            }}
                            className="apple-lyric-word"
                          >
                            {word}
                          </span>
                        ))}
                      </span>
                    ) : (
                      line.text || "♪"
                    )}
                  </button>
                  {isActive && displayState.interlude && (
                    <div className="apple-interlude-dots inline" aria-hidden="true">
                      <span className="apple-interlude-dot" />
                      <span className="apple-interlude-dot" />
                      <span className="apple-interlude-dot" />
                    </div>
                  )}
                </div>
              );
            })}
          </>
        ) : lyrics?.plainText ? (
          <div className="apple-lyrics-plain">{lyrics.plainText}</div>
        ) : (
          <div className="apple-lyrics-state">
            <span>{error ? t("music.lyricsError") : t("music.lyricsEmpty")}</span>
          </div>
        )}
      </div>

      {/* Discreet hover-only sync micro-adjust control */}
      {lyrics?.synced && lyrics.lines.length > 0 && (
        <div
          className={`apple-sync-pill ${syncOffsetSec !== 0 ? "modified" : ""}`}
          role="group"
          aria-label={t("music.syncAdjustLabel")}
        >
          <button
            type="button"
            className="apple-sync-btn"
            title={t("music.syncDelay")}
            aria-label={t("music.syncDelay")}
            onClick={() => adjustOffset(-0.25)}
          >
            −
          </button>
          <button
            type="button"
            className="apple-sync-readout tabular-nums"
            title={t("music.syncReset")}
            onClick={() => adjustOffset(-syncOffsetSec)}
          >
            {syncOffsetSec === 0 ? "0s" : formattedOffset}
          </button>
          <button
            type="button"
            className="apple-sync-btn"
            title={t("music.syncAdvance")}
            aria-label={t("music.syncAdvance")}
            onClick={() => adjustOffset(0.25)}
          >
            +
          </button>
        </div>
      )}
    </div>
  );
}
