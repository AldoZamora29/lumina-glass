import { Loader2 } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { createTranslator, type ResolvedLanguage } from "../../shared/i18n";
import { NOTCH_I18N } from "../../shared/i18n/notch";
import type { LyricLineDto, SyncedLyricsDto } from "./MusicTab";
import "./notch-music.css";

export type LyricsProviderId = "auto" | "lrclib" | "netease" | "lyrics.ovh";

export const LYRICS_PROVIDERS: ReadonlyArray<{ id: LyricsProviderId; labelKey?: string; label: string; title?: string }> = [
  { id: "auto", label: "Auto", title: "Auto (LRCLIB → NetEase → Lyrics.ovh)" },
  { id: "lrclib", label: "LRCLIB", title: "LRCLIB" },
  { id: "netease", label: "NetEase", title: "NetEase Cloud Music" },
  { id: "lyrics.ovh", label: "OVH", title: "Lyrics.ovh" },
];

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
  if (pos + 0.14 < lines[0].timeSec) {
    return { activeIdx: -1, lineProgress: 0, interlude: lines[0].timeSec >= 2.5 };
  }

  let activeIdx = 0;
  for (let i = 0; i < lines.length; i++) {
    if (pos + 0.14 >= lines[i].timeSec) {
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

function formatProviderLabel(id: string | null | undefined): string {
  switch ((id || "").toLowerCase()) {
    case "lrclib":
      return "LRCLIB";
    case "netease":
      return "NetEase";
    case "lyrics.ovh":
      return "Lyrics.ovh";
    default:
      return id || "";
  }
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
  livePosition: number;
  canSeek: boolean;
  provider: LyricsProviderId;
  onProviderChange: (next: LyricsProviderId) => void;
  onSeek: (sec: number) => void;
  onUnsupportedSeek?: () => void;
}

export function AppleLyricsPanel({
  lang,
  lyrics,
  loading,
  error,
  livePosition,
  canSeek,
  provider,
  onProviderChange,
  onSeek,
  onUnsupportedSeek,
}: AppleLyricsPanelProps) {
  const t = useMemo(() => createTranslator(NOTCH_I18N, lang), [lang]);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const activeElRef = useRef<HTMLButtonElement | null>(null);
  const userScrollUntilRef = useRef(0);

  const lineState = useMemo(() => {
    if (!lyrics?.synced || !lyrics.lines.length) {
      return { activeIdx: -1, lineProgress: 0, interlude: false };
    }
    return computeAppleLyricsLineState(lyrics.lines, livePosition);
  }, [lyrics, livePosition]);

  useEffect(() => {
    if (!lyrics?.synced || lineState.activeIdx < 0) return;
    if (performance.now() < userScrollUntilRef.current) return;
    const container = scrollRef.current;
    const activeEl = activeElRef.current;
    if (!container || !activeEl) return;
    // Apple Music centers the active line around 36% from top for strong lookahead
    const targetTop =
      activeEl.offsetTop - container.clientHeight * 0.36 + activeEl.offsetHeight / 2;
    container.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
  }, [lyrics?.synced, lineState.activeIdx]);

  const handleWheel = () => {
    userScrollUntilRef.current = performance.now() + 3500;
  };

  const nextProviderId: LyricsProviderId =
    provider === "auto"
      ? "netease"
      : provider === "lrclib"
      ? "netease"
      : provider === "netease"
      ? "lyrics.ovh"
      : "lrclib";

  const activeProviderBadge = lyrics?.found
    ? formatProviderLabel(lyrics.provider)
    : "";

  return (
    <div className="apple-lyrics-panel" data-wheel-capture="true">
      <div className="apple-lyrics-header">
        <div
          className="apple-provider-pills"
          role="tablist"
          aria-label={t("music.providerLabel")}
        >
          {LYRICS_PROVIDERS.map((p) => (
            <button
              key={p.id}
              type="button"
              role="tab"
              aria-selected={provider === p.id}
              title={p.title || p.label}
              className={`apple-provider-pill ${provider === p.id ? "active" : ""}`}
              onClick={() => onProviderChange(p.id)}
            >
              {p.id === "auto" ? t("music.providerAuto") : p.label}
            </button>
          ))}
        </div>

        {activeProviderBadge && provider === "auto" && (
          <span
            className={`apple-provider-badge ${lyrics?.synced ? "synced" : ""}`}
            title={t("music.lyricsSourceBadge", { provider: activeProviderBadge })}
          >
            {lyrics?.synced ? activeProviderBadge : t("music.lyricsPlain")}
          </span>
        )}
      </div>

      <div
        ref={scrollRef}
        className="apple-lyrics-scroll"
        onWheel={handleWheel}
        onTouchMove={handleWheel}
      >
        {loading ? (
          <div className="apple-lyrics-state">
            <Loader2 size={14} className="spin-anim" />
            <span>{t("music.lyricsLoading")}</span>
          </div>
        ) : lyrics?.synced && lyrics.lines.length > 0 ? (
          <>
            {lineState.interlude && lineState.activeIdx < 0 && (
              <div className="apple-interlude-dots" aria-hidden="true">
                <span className="apple-interlude-dot" />
                <span className="apple-interlude-dot" />
                <span className="apple-interlude-dot" />
              </div>
            )}
            {lyrics.lines.map((line, idx) => {
              const isActive = idx === lineState.activeIdx;
              const isPast = lineState.activeIdx >= 0 && idx < lineState.activeIdx;
              const dist =
                lineState.activeIdx >= 0
                  ? Math.abs(idx - lineState.activeIdx)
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
              const fillPct = isActive
                ? Math.round(Math.min(100, Math.max(4, lineState.lineProgress * 100)))
                : 100;

              return (
                <button
                  key={`${line.timeSec}-${idx}`}
                  ref={isActive ? activeElRef : undefined}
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
                      className="apple-lyric-text-fill"
                      style={{ ["--line-fill" as string]: `${fillPct}%` }}
                    >
                      {line.text || "♪"}
                    </span>
                  ) : (
                    line.text || "♪"
                  )}
                </button>
              );
            })}
          </>
        ) : lyrics?.plainText ? (
          <div className="apple-lyrics-plain">{lyrics.plainText}</div>
        ) : (
          <div className="apple-lyrics-state">
            <span>{error ? t("music.lyricsError") : t("music.lyricsEmpty")}</span>
            <button
              type="button"
              className="apple-lyrics-retry-btn"
              onClick={() => onProviderChange(nextProviderId)}
            >
              {t("music.tryAnotherProvider")} ({formatProviderLabel(nextProviderId)})
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
