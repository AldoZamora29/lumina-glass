import { Languages, Loader2 } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { createTranslator, type ResolvedLanguage } from "../../shared/i18n";
import { NOTCH_I18N } from "../../shared/i18n/notch";
import type { LyricLineDto, LyricWordDto, MediaState, SyncedLyricsDto } from "./MusicTab";
import {
  computeHighResPosition,
  computeLivePosition,
  createPerfMediaAnchor,
  type PerfMediaAnchor,
} from "./types";
import "./notch-music.css";

export interface AppleLyricsLineState {
  activeIdx: number;
  lineProgress: number;
  interlude: boolean;
}

export interface LyricWordGroup {
  startIdx: number;
  items: { index: number; word: LyricWordDto }[];
}

export const LYRIC_SYNC_STORAGE_KEY = "lumina-lyrics-sync-offsets-v1";
export const LYRIC_SYNC_LRU_CAP = 40;
const LYRIC_SYNC_MIN = -5;
const LYRIC_SYNC_MAX = 5;

function clampOffset(sec: number): number {
  if (!Number.isFinite(sec)) return 0;
  return Math.max(LYRIC_SYNC_MIN, Math.min(LYRIC_SYNC_MAX, Math.round(sec * 100) / 100));
}

function readSyncOffsetEntries(): [string, number][] {
  try {
    if (typeof window === "undefined" || !window.localStorage) return [];
    const raw = window.localStorage.getItem(LYRIC_SYNC_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: [string, number][] = [];
    for (const entry of parsed) {
      if (
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "string" &&
        typeof entry[1] === "number" &&
        Number.isFinite(entry[1])
      ) {
        out.push([entry[0], clampOffset(entry[1])]);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function writeSyncOffsetEntries(entries: [string, number][], cap = LYRIC_SYNC_LRU_CAP): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    const trimmed = cap > 0 && entries.length > cap ? entries.slice(entries.length - cap) : entries;
    window.localStorage.setItem(LYRIC_SYNC_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota/access errors
  }
}

/**
 * Loads the persisted manual lyric sync offset (in seconds) for a given trackKey.
 * Promotes the entry in LRU order on read.
 */
export function loadLyricSyncOffset(trackKey: string): number {
  if (!trackKey) return 0;
  const entries = readSyncOffsetEntries();
  const idx = entries.findIndex(([k]) => k === trackKey);
  if (idx < 0) return 0;
  const found = entries[idx];
  // Touch LRU order
  entries.splice(idx, 1);
  entries.push(found);
  writeSyncOffsetEntries(entries, LYRIC_SYNC_LRU_CAP);
  return found[1];
}

/**
 * Saves a manual lyric sync offset for a trackKey in localStorage with an LRU cap.
 * Setting offset to 0 removes the entry to keep storage clean.
 */
export function saveLyricSyncOffset(
  trackKey: string,
  offsetSec: number,
  cap = LYRIC_SYNC_LRU_CAP
): void {
  if (!trackKey) return;
  const clamped = clampOffset(offsetSec);
  const entries = readSyncOffsetEntries().filter(([k]) => k !== trackKey);
  if (Math.abs(clamped) >= 0.005) {
    entries.push([trackKey, clamped]);
  }
  writeSyncOffsetEntries(entries, cap);
}

/**
 * Analytical critically damped spring step (frame-rate independent at 60/120/144/165/240Hz+).
 * Zero overshoot, unconditionally stable for any dtSec >= 0.
 */
export function stepCriticallyDampedSpring(
  current: number,
  velocity: number,
  target: number,
  dtSec: number,
  omega = 12
): { position: number; velocity: number; settled: boolean } {
  const dt = Math.max(0, Math.min(0.1, Number.isFinite(dtSec) ? dtSec : 0));
  const w = Math.max(0.1, Number.isFinite(omega) ? omega : 12);
  const x0 = current - target;
  if (Math.abs(x0) < 0.08 && Math.abs(velocity) < 0.6) {
    return { position: target, velocity: 0, settled: true };
  }
  const exp = Math.exp(-w * dt);
  const c1 = x0;
  const c2 = velocity + w * x0;
  const nextX = (c1 + c2 * dt) * exp;
  const nextV = (c2 - w * (c1 + c2 * dt)) * exp;
  const settled = Math.abs(nextX) < 0.08 && Math.abs(nextV) < 0.6;
  return settled
    ? { position: target, velocity: 0, settled: true }
    : { position: target + nextX, velocity: nextV, settled: false };
}

/**
 * Groups YRC / Enhanced LRC words so tokens marked with `joinPrev` (punctuation,
 * contractions, hyphenated continuations) attach seamlessly to the previous word
 * with zero flex column-gap.
 */
export function groupLyricWords(words: LyricWordDto[]): LyricWordGroup[] {
  const groups: LyricWordGroup[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word.joinPrev && groups.length > 0) {
      groups[groups.length - 1].items.push({ index: i, word });
    } else {
      groups.push({ startIdx: i, items: [{ index: i, word }] });
    }
  }
  return groups;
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
 * Computes the clamped scroll target that anchors the active lyric line in the
 * upper-third Apple Music framing (19% with translations visible, 23% without).
 */
export function computeLyricsScrollTarget(
  elOffsetTop: number,
  containerHeight: number,
  trackHeight: number,
  showTranslation: boolean
): number {
  const anchorRatio = showTranslation ? 0.19 : 0.23;
  const maxScroll = Math.max(0, trackHeight - containerHeight);
  return Math.max(0, Math.min(maxScroll, elOffsetTop - containerHeight * anchorRatio));
}

/**
 * Computes effective line progress (0..1) across a line's word timings when
 * word-level timestamps exist (falling back to clamped `lineProgress`).
 */
export function computeEffectiveLineProgress(
  line: LyricLineDto,
  livePos: number,
  lineProgress: number
): number {
  const fallback = Number.isFinite(lineProgress) ? Math.max(0, Math.min(1, lineProgress)) : 0;
  if (line.words && line.words.length > 0) {
    const firstWord = line.words[0];
    const lastWord = line.words[line.words.length - 1];
    const lastDur =
      typeof lastWord.durationSec === "number" &&
      Number.isFinite(lastWord.durationSec) &&
      lastWord.durationSec > 0
        ? lastWord.durationSec
        : 0.45;
    const start = firstWord.timeSec;
    const end = lastWord.timeSec + lastDur;
    const span = end - start;
    if (!Number.isFinite(span) || span <= 0.05) {
      return fallback;
    }
    const pos = Number.isFinite(livePos) ? livePos : start;
    return Math.max(0, Math.min(1, (pos - start) / span));
  }
  return fallback;
}

/**
 * Computes character-weighted sequential per-word progress (0..1) for a
 * translated lyric line with the same soft vocal overlap as `computeWordProgresses`.
 */
export function computeTranslationWordProgresses(
  translatedText: string,
  effectiveLineProgress: number
): number[] {
  const trimmed = (translatedText || "").trim();
  if (!trimmed) return [];
  const words = splitLineWords(trimmed);
  const totalWeight = words.reduce((acc, w) => acc + Math.max(2, w.length), 0);
  const lp = Number.isFinite(effectiveLineProgress)
    ? Math.max(0, Math.min(1, effectiveLineProgress))
    : 0;
  if (totalWeight <= 0) return [lp];
  if (lp <= 0) return words.map(() => 0);
  if (lp >= 0.999) return words.map(() => 1);
  const out: number[] = new Array(words.length);
  let cursor = 0;
  for (let i = 0; i < words.length; i++) {
    const weight = Math.max(2, words[i].length);
    const start = (cursor / totalWeight) * 0.88;
    const span = weight / totalWeight;
    cursor += weight;
    const denom = Math.max(0.04, span * 1.12);
    const raw = (lp - start) / denom;
    out[i] = Math.max(0, Math.min(1, raw));
  }
  return out;
}

/**
 * Computes per-word progress (0..1) for the active line:
 * - Uses YRC exact `durationSec` when available.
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
      const w = line.words[i];
      const start = w.timeSec;
      const rawDur =
        typeof w.durationSec === "number" &&
        Number.isFinite(w.durationSec) &&
        w.durationSec > 0
          ? w.durationSec
          : i + 1 < line.words.length
          ? line.words[i + 1].timeSec - start
          : 0.45;
      const dur = Math.max(0.08, rawDur);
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
  translatedLines?: string[] | null;
  showTranslation?: boolean;
  detectedLang?: string | null;
  translating?: boolean;
  translateError?: boolean;
  onToggleShowTranslation?: () => void;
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
  translatedLines,
  showTranslation = false,
  detectedLang,
  translating = false,
  translateError = false,
  onToggleShowTranslation,
}: AppleLyricsPanelProps) {
  const t = useMemo(() => createTranslator(NOTCH_I18N, lang), [lang]);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const lineRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const wordRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const translationWordRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const translatedLinesRef = useRef(translatedLines);
  translatedLinesRef.current = translatedLines;
  const showTranslationRef = useRef(showTranslation);
  showTranslationRef.current = showTranslation;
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
  const reducedMotionRef = useRef(false);
  const perfAnchorRef = useRef<PerfMediaAnchor>(
    createPerfMediaAnchor(
      computeLivePosition(media, Date.now()),
      media.isPlaying,
      media.playbackRate
    )
  );

  const trackKey = lyrics?.trackKey ?? "";
  const [syncOffsetSec, setSyncOffsetSec] = useState<number>(() =>
    trackKey ? loadLyricSyncOffset(trackKey) : 0
  );
  const syncOffsetRef = useRef(syncOffsetSec);
  syncOffsetRef.current = syncOffsetSec;

  const [displayState, setDisplayState] = useState<{
    activeIdx: number;
    interlude: boolean;
  }>({ activeIdx: -1, interlude: false });
  const displayStateRef = useRef(displayState);
  displayStateRef.current = displayState;

  const prevTransResetRef = useRef<{
    activeIdx: number;
    lyrics: SyncedLyricsDto | null;
    translatedLines: string[] | null | undefined;
    showTranslation: boolean;
  }>({
    activeIdx: -1,
    lyrics,
    translatedLines,
    showTranslation,
  });
  if (
    prevTransResetRef.current.activeIdx !== displayState.activeIdx ||
    prevTransResetRef.current.lyrics !== lyrics ||
    prevTransResetRef.current.translatedLines !== translatedLines ||
    prevTransResetRef.current.showTranslation !== showTranslation
  ) {
    translationWordRefs.current = [];
    prevTransResetRef.current = {
      activeIdx: displayState.activeIdx,
      lyrics,
      translatedLines,
      showTranslation,
    };
  }

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotionRef.current = mq.matches;
    const onChange = (e: MediaQueryListEvent) => {
      reducedMotionRef.current = e.matches;
    };
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    return undefined;
  }, []);

  const applyTrackTransform = useCallback((y: number) => {
    const track = trackRef.current;
    if (!track) return;
    track.style.transform = `translate3d(0, ${(-y).toFixed(3)}px, 0)`;
  }, []);

  // Refresh monotonic high-res anchor whenever authoritative media state updates
  useEffect(() => {
    const basePos =
      scrubPos !== null ? scrubPos : computeLivePosition(media, Date.now());
    perfAnchorRef.current = createPerfMediaAnchor(
      basePos,
      media.isPlaying && scrubPos === null,
      media.playbackRate
    );
  }, [
    media.anchorPositionSec,
    media.anchorUpdatedUnixMs,
    media.isPlaying,
    media.playbackRate,
    media.hasSession,
    scrubPos,
    lyrics,
  ]);

  // Reset refs and load persisted sync offset when track lyrics change
  useEffect(() => {
    lineRefs.current = [];
    wordRefs.current = [];
    scrollPosRef.current = 0;
    scrollVelRef.current = 0;
    scrollInitedRef.current = false;
    userScrollUntilRef.current = 0;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    applyTrackTransform(0);

    const saved = lyrics?.trackKey ? loadLyricSyncOffset(lyrics.trackKey) : 0;
    syncOffsetRef.current = saved;
    setSyncOffsetSec(saved);

    if (lyrics?.synced && lyrics.lines.length > 0) {
      const basePos =
        scrubPosRef.current !== null
          ? scrubPosRef.current
          : computeLivePosition(mediaRef.current, Date.now());
      perfAnchorRef.current = createPerfMediaAnchor(
        basePos,
        mediaRef.current.isPlaying && scrubPosRef.current === null,
        mediaRef.current.playbackRate
      );
      const pos = Math.max(0, basePos + saved);
      const st = computeAppleLyricsLineState(lyrics.lines, pos);
      const next = { activeIdx: st.activeIdx, interlude: st.interlude };
      displayStateRef.current = next;
      setDisplayState(next);
    } else {
      const empty = { activeIdx: -1, interlude: false };
      displayStateRef.current = empty;
      setDisplayState(empty);
    }
  }, [lyrics, applyTrackTransform]);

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
      const lift = p > 0 && p < 1 ? crest : p >= 1 ? 0.14 : 0;
      const [stopA, stopB] = computeWordGradientStops(p);
      el.style.setProperty("--wp-a", `${stopA.toFixed(1)}%`);
      el.style.setProperty("--wp-b", `${stopB.toFixed(1)}%`);
      el.style.setProperty("--wlift", lift.toFixed(3));
      el.style.setProperty("--wcrest", crest.toFixed(3));
    }

    if (showTranslationRef.current) {
      const rawT = translatedLinesRef.current?.[st.activeIdx];
      const tText = rawT?.trim() ?? "";
      if (tText && tText.toLowerCase() !== line.text.trim().toLowerCase()) {
        const effProgress = computeEffectiveLineProgress(line, pos, st.lineProgress);
        const tProgresses = computeTranslationWordProgresses(tText, effProgress);
        for (let i = 0; i < tProgresses.length; i++) {
          const el = translationWordRefs.current[i];
          if (!el) continue;
          const p = tProgresses[i];
          const crest = p > 0 && p < 1 ? Math.sin(p * Math.PI) : 0;
          const lift = p > 0 && p < 1 ? crest : p >= 1 ? 0.14 : 0;
          const [stopA, stopB] = computeWordGradientStops(p);
          el.style.setProperty("--wp-a", `${stopA.toFixed(1)}%`);
          el.style.setProperty("--wp-b", `${stopB.toFixed(1)}%`);
          el.style.setProperty("--wlift", lift.toFixed(3));
          el.style.setProperty("--wcrest", crest.toFixed(3));
        }
      }
    }
  }, []);

  // Immediately illuminate active line words on seeks or sync-offset changes even while paused
  useLayoutEffect(() => {
    const curLyrics = lyricsRef.current;
    if (!curLyrics?.synced || curLyrics.lines.length === 0) return;
    const basePos =
      scrubPosRef.current !== null
        ? scrubPosRef.current
        : computeHighResPosition(perfAnchorRef.current, mediaRef.current.durationSec);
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
    showTranslation,
    translatedLines,
    paintActiveWords,
  ]);

  // Native-Hz rAF kinetic engine (60/120/144/165/240Hz+): monotonic anchor + analytical critically damped spring
  useEffect(() => {
    if (!lyrics?.synced || lyrics.lines.length === 0) return;

    let rafId = 0;
    let lastMs: number | null = null;
    let disposed = false;

    const tick = (nowPerfMs: DOMHighResTimeStamp) => {
      rafId = 0;
      if (disposed) return;
      const dt =
        lastMs === null
          ? 0.008
          : Math.min(0.05, Math.max(0.0005, (nowPerfMs - lastMs) / 1000));
      lastMs = nowPerfMs;

      const curLyrics = lyricsRef.current;
      if (!curLyrics?.synced || curLyrics.lines.length === 0) return;

      const basePos =
        scrubPosRef.current !== null
          ? scrubPosRef.current
          : computeHighResPosition(
              perfAnchorRef.current,
              mediaRef.current.durationSec,
              nowPerfMs
            );
      const pos = Math.max(0, basePos + syncOffsetRef.current);
      const st = computeAppleLyricsLineState(curLyrics.lines, pos);

      // Only trigger React re-render when the active line or interlude state changes
      if (
        st.activeIdx !== displayStateRef.current.activeIdx ||
        st.interlude !== displayStateRef.current.interlude
      ) {
        if (st.activeIdx !== displayStateRef.current.activeIdx) {
          wordRefs.current = [];
          translationWordRefs.current = [];
        }
        const next = { activeIdx: st.activeIdx, interlude: st.interlude };
        displayStateRef.current = next;
        setDisplayState(next);
      }

      // Direct GPU-friendly DOM update for per-word illumination & micro-lift on active line
      paintActiveWords(pos, st);

      // Analytical critically damped spring scroll driving sub-pixel translate3d
      let scrolling = false;
      const container = scrollRef.current;
      const track = trackRef.current;
      if (container && track && st.activeIdx >= 0 && nowPerfMs >= userScrollUntilRef.current) {
        const el = lineRefs.current[st.activeIdx];
        if (el) {
          const maxScroll = Math.max(0, track.scrollHeight - container.clientHeight);
          const target = computeLyricsScrollTarget(
            el.offsetTop,
            container.clientHeight,
            track.scrollHeight,
            showTranslationRef.current
          );
          if (!scrollInitedRef.current || reducedMotionRef.current) {
            scrollPosRef.current = target;
            scrollVelRef.current = 0;
            scrollInitedRef.current = true;
            applyTrackTransform(target);
          } else {
            const stepped = stepCriticallyDampedSpring(
              scrollPosRef.current,
              scrollVelRef.current,
              target,
              dt,
              11.5
            );
            scrollPosRef.current = Math.max(0, Math.min(maxScroll, stepped.position));
            scrollVelRef.current = stepped.velocity;
            applyTrackTransform(scrollPosRef.current);
            scrolling = !stepped.settled;
          }
        }
      } else if (nowPerfMs < userScrollUntilRef.current) {
        scrolling = true;
      }

      if (mediaRef.current.isPlaying || scrubPosRef.current !== null || scrolling) {
        rafId = requestAnimationFrame(tick);
      }
    };

    const scheduleTick = () => {
      if (disposed || rafId !== 0) return;
      lastMs = null;
      rafId = requestAnimationFrame(tick);
    };

    scheduleTick();

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        scheduleTick();
      });
      if (scrollRef.current) resizeObserver.observe(scrollRef.current);
      if (trackRef.current) resizeObserver.observe(trackRef.current);
    }

    return () => {
      disposed = true;
      if (resizeObserver) resizeObserver.disconnect();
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
    showTranslation,
    paintActiveWords,
    applyTrackTransform,
  ]);

  const handleWheel = (e: ReactWheelEvent<HTMLDivElement>) => {
    if (!lyrics?.synced) return;
    const container = scrollRef.current;
    const track = trackRef.current;
    if (!container || !track) return;
    const maxScroll = Math.max(0, track.scrollHeight - container.clientHeight);
    if (maxScroll <= 0) return;
    userScrollUntilRef.current = performance.now() + 3500;
    scrollVelRef.current = 0;
    scrollPosRef.current = Math.max(0, Math.min(maxScroll, scrollPosRef.current + e.deltaY));
    applyTrackTransform(scrollPosRef.current);
  };

  const adjustOffset = (delta: number) => {
    setSyncOffsetSec((prev) => {
      const next = clampOffset(prev + delta);
      syncOffsetRef.current = next;
      if (lyrics?.trackKey) {
        saveLyricSyncOffset(lyrics.trackKey, next);
      }
      return next;
    });
  };

  const formattedOffset = `${syncOffsetSec > 0 ? "+" : ""}${syncOffsetSec
    .toFixed(2)
    .replace(/\.00$/, "")
    .replace(/(\.\d)0$/, "$1")}s`;

  const hasTranslation =
    Boolean(translatedLines && translatedLines.length > 0);
  const showTranslatePill =
    Boolean(lyrics?.synced && lyrics.lines.length > 0) &&
    (translating || translateError || (hasTranslation && onToggleShowTranslation));

  return (
    <div className="apple-lyrics-panel" data-wheel-capture="true">
      <div
        ref={scrollRef}
        className={`apple-lyrics-scroll ${lyrics?.synced ? "is-kinetic" : ""}`}
        onWheel={handleWheel}
      >
        {loading ? (
          <div className="apple-lyrics-state">
            <Loader2 size={16} className="spin-anim" />
            <span>{t("music.lyricsLoading")}</span>
          </div>
        ) : lyrics?.synced && lyrics.lines.length > 0 ? (
          <div ref={trackRef} className="apple-lyrics-track">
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

              const wordGroups = isActive
                ? line.words && line.words.length > 0
                  ? groupLyricWords(line.words)
                  : groupLyricWords(
                      splitLineWords(line.text).map((text) => ({
                        timeSec: line.timeSec,
                        text,
                      }))
                    )
                : null;

              const rawTranslation =
                showTranslation && translatedLines ? translatedLines[idx] : undefined;
              const trimmedTranslation = rawTranslation?.trim() ?? "";
              const displayTranslation =
                trimmedTranslation &&
                trimmedTranslation.toLowerCase() !== line.text.trim().toLowerCase()
                  ? trimmedTranslation
                  : "";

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
                    {isActive && wordGroups ? (
                      <span className="apple-lyric-words">
                        {wordGroups.map((group) => (
                          <span key={`g-${group.startIdx}`} className="apple-lyric-word-group">
                            {group.items.map(({ index: wIdx, word }) => (
                              <span
                                key={`${wIdx}-${word.text}`}
                                ref={(el) => {
                                  wordRefs.current[wIdx] = el;
                                }}
                                className="apple-lyric-word"
                              >
                                {word.text}
                              </span>
                            ))}
                          </span>
                        ))}
                      </span>
                    ) : (
                      line.text || "♪"
                    )}
                  </button>
                  {displayTranslation && (
                    <button
                      type="button"
                      className={`apple-lyric-translation ${stateCls}`}
                      style={
                        {
                          cursor: canSeek ? "pointer" : "default",
                          "--line-dist": Math.min(4, dist),
                        } as CSSProperties
                      }
                      data-lang={detectedLang ?? undefined}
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
                      {isActive ? (
                        <span className="apple-lyric-words apple-lyric-translation-words">
                          {splitLineWords(displayTranslation).map((tw, twIdx) => (
                            <span
                              key={`${twIdx}-${tw}`}
                              ref={(el) => {
                                translationWordRefs.current[twIdx] = el;
                              }}
                              className="apple-lyric-word apple-lyric-translation-word"
                            >
                              {tw}
                            </span>
                          ))}
                        </span>
                      ) : (
                        displayTranslation
                      )}
                    </button>
                  )}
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
          </div>
        ) : lyrics?.plainText ? (
          <div className="apple-lyrics-plain">{lyrics.plainText}</div>
        ) : (
          <div className="apple-lyrics-state">
            <span>{error ? t("music.lyricsError") : t("music.lyricsEmpty")}</span>
          </div>
        )}
      </div>

      {/* Compact translation status / toggle pill */}
      {showTranslatePill && (
        <div
          className={`apple-translate-pill ${showTranslation ? "active" : ""} ${
            translateError ? "error" : ""
          }`}
        >
          {translating ? (
            <>
              <Loader2 size={10} className="spin-anim" />
              <span>{t("lyricsTranslating")}</span>
            </>
          ) : translateError ? (
            <span>{t("lyricsTranslateError")}</span>
          ) : (
            <button
              type="button"
              className="apple-translate-pill-btn"
              onClick={onToggleShowTranslation}
              aria-pressed={showTranslation}
              title={
                showTranslation
                  ? t("lyricsShowOriginal")
                  : t("lyricsShowTranslation")
              }
            >
              <Languages size={10} />
              <span>
                {showTranslation
                  ? t("lyricsShowOriginal")
                  : t("lyricsShowTranslation")}
              </span>
            </button>
          )}
        </div>
      )}

      {/* Discreet hover-only sync micro-adjust control (±0.10s, Shift ±0.25s, reset to 0) */}
      {lyrics?.synced && lyrics.lines.length > 0 && (
        <div
          className={`apple-sync-pill ${syncOffsetSec !== 0 ? "modified" : ""}`}
          role="group"
          aria-label={t("lyricsSyncOffset")}
        >
          <button
            type="button"
            className="apple-sync-btn"
            title={t("lyricsSyncEarlier")}
            aria-label={t("lyricsSyncEarlier")}
            onClick={(e) => adjustOffset(e.shiftKey ? -0.25 : -0.1)}
          >
            −
          </button>
          <button
            type="button"
            className="apple-sync-readout tabular-nums"
            title={t("lyricsSyncReset")}
            aria-label={t("lyricsSyncReset")}
            onClick={() => adjustOffset(-syncOffsetSec)}
          >
            {syncOffsetSec === 0 ? "0s" : formattedOffset}
          </button>
          <button
            type="button"
            className="apple-sync-btn"
            title={t("lyricsSyncLater")}
            aria-label={t("lyricsSyncLater")}
            onClick={(e) => adjustOffset(e.shiftKey ? 0.25 : 0.1)}
          >
            +
          </button>
        </div>
      )}
    </div>
  );
}
