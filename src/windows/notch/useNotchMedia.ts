import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import { createTranslator, type ResolvedLanguage } from "../../shared/i18n";
import { NOTCH_I18N } from "../../shared/i18n/notch";
import type { AppSettings } from "../../shared/settings";
import { EMPTY_MEDIA_STATE, type MediaState } from "./MusicTab";
import { computeLivePosition } from "./types";
import type { MediaSessionInfoDto } from "./useNotchLiveActivities";

export interface UseNotchMediaOptions {
  lang: ResolvedLanguage;
  notchShowMedia: boolean;
  settingsRef: MutableRefObject<AppSettings>;
  smartHiddenRef: MutableRefObject<boolean>;
  onWakeSmart: () => void;
}

export function useNotchMedia({
  lang,
  notchShowMedia,
  settingsRef,
  smartHiddenRef,
  onWakeSmart,
}: UseNotchMediaOptions) {
  const t = useMemo(() => createTranslator(NOTCH_I18N, lang), [lang]);
  const tRef = useRef(t);
  tRef.current = t;
  const onWakeSmartRef = useRef(onWakeSmart);
  onWakeSmartRef.current = onWakeSmart;

  const [media, setMedia] = useState<MediaState>(EMPTY_MEDIA_STATE);
  const [mediaSessions, setMediaSessions] = useState<MediaSessionInfoDto[]>([]);
  const [musicLiveHold, setMusicLiveHold] = useState(false);
  const lastLiveMediaRef = useRef<MediaState>(EMPTY_MEDIA_STATE);
  const musicHoldTimerRef = useRef<number | null>(null);
  const [livePosition, setLivePosition] = useState(0);
  const [seekHint, setSeekHint] = useState<string | null>(null);
  const [brokenThumbUrl, setBrokenThumbUrl] = useState<string | null>(null);
  const mediaRef = useRef<MediaState>(EMPTY_MEDIA_STATE);
  mediaRef.current = media;

  const rawShowMusicLive =
    notchShowMedia &&
    media.hasSession &&
    !/screensketch/i.test(media.sourceApp) &&
    (media.isPlaying || Boolean(media.title.trim()));
  const showMusicLive = rawShowMusicLive || (notchShowMedia && musicLiveHold);
  const compactMedia = rawShowMusicLive ? media : lastLiveMediaRef.current;
  const validThumb =
    compactMedia.thumbnailDataUrl && brokenThumbUrl !== compactMedia.thumbnailDataUrl
      ? compactMedia.thumbnailDataUrl
      : null;
  const trackKey = media.hasSession
    ? `${(media.sourceAumid || media.sourceApp).trim().toLowerCase()}\u0000${media.title.trim()}\u0000${media.artist.trim()}`
    : "";
  const sourceKey = media.hasSession
    ? (media.sourceAumid || media.sourceApp).trim().toLowerCase()
    : "";

  const [trackSwapSeq, setTrackSwapSeq] = useState(0);
  const [trackSwapDir, setTrackSwapDir] = useState<1 | -1>(1);
  const [sourceSwapSeq, setSourceSwapSeq] = useState(0);
  const [isMediaPulsing, setIsMediaPulsing] = useState(false);
  const [eqBurst, setEqBurst] = useState(false);
  const [prevThumb, setPrevThumb] = useState<string | null>(null);

  const mediaHydratedRef = useRef(false);
  const prevTrackKeyRef = useRef("");
  const prevSourceKeyRef = useRef("");
  const lastNavDirRef = useRef<1 | -1 | null>(null);
  const lastNavDirTimerRef = useRef<number | null>(null);
  const mediaPulseTimerRef = useRef<number | null>(null);
  const eqBurstTimerRef = useRef<number | null>(null);
  const lastThumbRef = useRef<string | null>(null);
  const thumbFadeTimerRef = useRef<number | null>(null);
  const mediaScrubbingRef = useRef(false);
  const pendingSeekRef = useRef<{ targetSec: number; untilMs: number } | null>(null);
  const mediaEventSeqRef = useRef(0);
  const seekHintTimerRef = useRef<number | null>(null);
  const prevMediaWakeRef = useRef<{
    sourceApp: string;
    title: string;
    artist: string;
    isPlaying: boolean;
  }>({
    sourceApp: "",
    title: "",
    artist: "",
    isPlaying: false,
  });

  const applyLivePosition = useCallback((st: MediaState, nowMs: number) => {
    if (mediaScrubbingRef.current) return;
    const computed = computeLivePosition(st, nowMs);
    const pending = pendingSeekRef.current;
    if (pending) {
      if (nowMs >= pending.untilMs || Math.abs(computed - pending.targetSec) <= 3.5) {
        pendingSeekRef.current = null;
        setLivePosition(computed);
      }
      return;
    }
    setLivePosition(computed);
  }, []);

  // Hold compact music pill width steady across brief gaps between tracks (zero contraction)
  useEffect(() => {
    if (rawShowMusicLive) {
      if (musicHoldTimerRef.current !== null) {
        window.clearTimeout(musicHoldTimerRef.current);
        musicHoldTimerRef.current = null;
      }
      lastLiveMediaRef.current = media;
      if (!musicLiveHold) {
        setMusicLiveHold(true);
      }
      return;
    }
    if (!notchShowMedia) {
      if (musicHoldTimerRef.current !== null) {
        window.clearTimeout(musicHoldTimerRef.current);
        musicHoldTimerRef.current = null;
      }
      if (musicLiveHold) {
        setMusicLiveHold(false);
      }
      return;
    }
    if (musicLiveHold && musicHoldTimerRef.current === null) {
      musicHoldTimerRef.current = window.setTimeout(() => {
        musicHoldTimerRef.current = null;
        setMusicLiveHold(false);
      }, 1600);
    }
  }, [rawShowMusicLive, media, musicLiveHold, notchShowMedia]);

  // Immediately re-sync livePosition whenever track, anchor, duration, playback state or rate updates
  useEffect(() => {
    applyLivePosition(mediaRef.current, Date.now());
  }, [
    applyLivePosition,
    trackKey,
    media.anchorPositionSec,
    media.anchorUpdatedUnixMs,
    media.durationSec,
    media.isPlaying,
    media.playbackRate,
  ]);

  // Smooth 200ms anchor-based extrapolation for live media timeline
  useEffect(() => {
    if (!media.hasSession || !media.isPlaying) return;
    const id = window.setInterval(() => {
      applyLivePosition(mediaRef.current, Date.now());
    }, 200);
    return () => clearInterval(id);
  }, [applyLivePosition, media.hasSession, media.isPlaying]);

  // Crossfade compact 22×22 thumbnail independently on validThumb change
  useEffect(() => {
    const prev = lastThumbRef.current;
    if (prev === validThumb) return;
    if (thumbFadeTimerRef.current !== null) {
      window.clearTimeout(thumbFadeTimerRef.current);
      thumbFadeTimerRef.current = null;
    }
    if (prev) {
      setPrevThumb(prev);
      thumbFadeTimerRef.current = window.setTimeout(() => {
        thumbFadeTimerRef.current = null;
        setPrevThumb(null);
      }, 320);
    } else {
      setPrevThumb(null);
    }
    lastThumbRef.current = validThumb;
  }, [validThumb]);

  // Animate track/source changes (guarded against first hydration)
  useEffect(() => {
    if (!mediaHydratedRef.current) return;

    if (trackKey !== prevTrackKeyRef.current) {
      prevTrackKeyRef.current = trackKey;
      if (trackKey) {
        const dir: 1 | -1 = lastNavDirRef.current ?? 1;
        lastNavDirRef.current = null;
        if (lastNavDirTimerRef.current !== null) {
          window.clearTimeout(lastNavDirTimerRef.current);
          lastNavDirTimerRef.current = null;
        }
        setTrackSwapDir(dir);
        setTrackSwapSeq((n) => n + 1);

        setIsMediaPulsing(true);
        if (mediaPulseTimerRef.current !== null) {
          window.clearTimeout(mediaPulseTimerRef.current);
        }
        mediaPulseTimerRef.current = window.setTimeout(() => {
          mediaPulseTimerRef.current = null;
          setIsMediaPulsing(false);
        }, 380);

        setEqBurst(true);
        if (eqBurstTimerRef.current !== null) {
          window.clearTimeout(eqBurstTimerRef.current);
        }
        eqBurstTimerRef.current = window.setTimeout(() => {
          eqBurstTimerRef.current = null;
          setEqBurst(false);
        }, 450);
      }
    }

    if (sourceKey !== prevSourceKeyRef.current) {
      prevSourceKeyRef.current = sourceKey;
      if (sourceKey) {
        setSourceSwapSeq((n) => n + 1);
      }
    }
  }, [trackKey, sourceKey]);

  // Briefly wake the Notch in Smart mode when a new song starts, source changes, or playback resumes
  useEffect(() => {
    const prev = prevMediaWakeRef.current;
    const sourceChanged = Boolean(media.sourceApp) && media.sourceApp !== prev.sourceApp;
    const trackChanged =
      Boolean(media.title) &&
      (sourceChanged || media.title !== prev.title || media.artist !== prev.artist);
    const resumed = media.isPlaying && !prev.isPlaying;
    prevMediaWakeRef.current = {
      sourceApp: media.sourceApp,
      title: media.title,
      artist: media.artist,
      isPlaying: media.isPlaying,
    };
    if (
      mediaHydratedRef.current &&
      settingsRef.current.notchDisplayMode === "smart" &&
      smartHiddenRef.current &&
      (trackChanged || sourceChanged || resumed)
    ) {
      onWakeSmartRef.current();
    }
  }, [media.sourceApp, media.title, media.artist, media.isPlaying, settingsRef, smartHiddenRef]);

  // Subscribe to SMTC media events, hydrate initial state, and clean up timers on unmount
  useEffect(() => {
    let cancelled = false;

    const hydrateMediaState = (st: MediaState) => {
      mediaEventSeqRef.current += 1;
      if (!mediaHydratedRef.current) {
        mediaHydratedRef.current = true;
        prevTrackKeyRef.current = st.hasSession
          ? `${(st.sourceAumid || st.sourceApp).trim().toLowerCase()}\u0000${st.title.trim()}\u0000${st.artist.trim()}`
          : "";
        prevSourceKeyRef.current = st.hasSession
          ? (st.sourceAumid || st.sourceApp).trim().toLowerCase()
          : "";
        prevMediaWakeRef.current = {
          sourceApp: st.sourceApp,
          title: st.title,
          artist: st.artist,
          isPlaying: st.isPlaying,
        };
      }
      const pending = pendingSeekRef.current;
      const nowMs = Date.now();
      if (pending && nowMs < pending.untilMs) {
        const incomingPos = computeLivePosition(st, nowMs);
        if (Math.abs(incomingPos - pending.targetSec) > 3.5 && !st.seekRejected) {
          // Preserve optimistic seek anchor until player converges or timeout expires
          mediaRef.current = {
            ...st,
            anchorPositionSec: pending.targetSec,
            anchorUpdatedUnixMs: nowMs,
            positionSec: pending.targetSec,
          };
          setMedia(st);
          return;
        }
        pendingSeekRef.current = null;
      }
      mediaRef.current = st;
      setMedia(st);
      applyLivePosition(st, nowMs);
    };

    const unlistenMedia = listen<MediaState>("media:changed", (ev) => {
      if (cancelled) return;
      hydrateMediaState(ev.payload);
    });
    const unlistenMediaSessions = listen<MediaSessionInfoDto[]>("media:sessions", (ev) => {
      if (!cancelled && Array.isArray(ev.payload)) {
        setMediaSessions(ev.payload);
      }
    });

    invoke<MediaState>("get_media_state")
      .then((st) => {
        if (cancelled) return;
        hydrateMediaState(st);
      })
      .catch(() => {});
    invoke<MediaSessionInfoDto[]>("get_media_sessions")
      .then((list) => {
        if (!cancelled && Array.isArray(list)) setMediaSessions(list);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      void unlistenMedia.then((f) => f()).catch(() => {});
      void unlistenMediaSessions.then((f) => f()).catch(() => {});
      if (seekHintTimerRef.current !== null) {
        window.clearTimeout(seekHintTimerRef.current);
        seekHintTimerRef.current = null;
      }
      if (lastNavDirTimerRef.current !== null) {
        window.clearTimeout(lastNavDirTimerRef.current);
        lastNavDirTimerRef.current = null;
      }
      if (mediaPulseTimerRef.current !== null) {
        window.clearTimeout(mediaPulseTimerRef.current);
        mediaPulseTimerRef.current = null;
      }
      if (eqBurstTimerRef.current !== null) {
        window.clearTimeout(eqBurstTimerRef.current);
        eqBurstTimerRef.current = null;
      }
      if (thumbFadeTimerRef.current !== null) {
        window.clearTimeout(thumbFadeTimerRef.current);
        thumbFadeTimerRef.current = null;
      }
      if (musicHoldTimerRef.current !== null) {
        window.clearTimeout(musicHoldTimerRef.current);
        musicHoldTimerRef.current = null;
      }
    };
  }, [applyLivePosition]);

  const showTemporarySeekHint = useCallback((msg: string) => {
    setSeekHint(msg);
    if (seekHintTimerRef.current) {
      window.clearTimeout(seekHintTimerRef.current);
    }
    seekHintTimerRef.current = window.setTimeout(() => {
      setSeekHint(null);
    }, 2800);
  }, []);

  const handleMediaAction = useCallback(
    (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "media_prev" || cmd === "media_next") {
        pendingSeekRef.current = null;
        lastNavDirRef.current = cmd === "media_prev" ? -1 : 1;
        if (lastNavDirTimerRef.current !== null) {
          window.clearTimeout(lastNavDirTimerRef.current);
        }
        lastNavDirTimerRef.current = window.setTimeout(() => {
          lastNavDirTimerRef.current = null;
          lastNavDirRef.current = null;
        }, 1500);
      }
      const seqAtCall = mediaEventSeqRef.current;
      invoke<MediaState>(cmd, args)
        .then((st) => {
          if (!st) return;
          if (st.seekRejected) {
            pendingSeekRef.current = null;
            showTemporarySeekHint(
              tRef.current("media.seekRejected", {
                source: st.sourceApp || tRef.current("media.thisPlayer"),
              })
            );
          }
          // Ignore stale IPC reply if a newer media:changed event already arrived
          if (mediaEventSeqRef.current !== seqAtCall && !st.seekRejected) {
            return;
          }
          const nowMs = Date.now();
          const pending = pendingSeekRef.current;
          if (pending && nowMs < pending.untilMs && !st.seekRejected) {
            const respPos = computeLivePosition(st, nowMs);
            if (Math.abs(respPos - pending.targetSec) > 3.5) {
              return;
            }
            pendingSeekRef.current = null;
          }
          mediaRef.current = st;
          setMedia(st);
          applyLivePosition(st, nowMs);
        })
        .catch(() => {
          if (cmd === "media_seek") {
            pendingSeekRef.current = null;
          }
        });
    },
    [applyLivePosition, showTemporarySeekHint]
  );

  const handleSeekMedia = useCallback(
    (sec: number) => {
      const nowMs = Date.now();
      pendingSeekRef.current = { targetSec: sec, untilMs: nowMs + 950 };
      mediaRef.current = {
        ...mediaRef.current,
        anchorPositionSec: sec,
        anchorUpdatedUnixMs: nowMs,
        positionSec: sec,
      };
      setLivePosition(sec);
      handleMediaAction("media_seek", { positionSec: sec });
    },
    [handleMediaAction]
  );

  const handleSelectSession = useCallback(
    (aumid: string | null) => {
      pendingSeekRef.current = null;
      invoke<MediaState>("select_media_session", { aumid })
        .then((st) => {
          if (st) {
            mediaRef.current = st;
            setMedia(st);
            applyLivePosition(st, Date.now());
          }
        })
        .catch(() => {});
    },
    [applyLivePosition]
  );

  const unsupportedSeekHint = t("media.seekUnsupported", {
    source: media.sourceApp || t("media.thisPlayer"),
  });

  return {
    media,
    mediaSessions,
    showMusicLive,
    compactMedia,
    validThumb,
    prevThumb,
    setBrokenThumbUrl,
    livePosition,
    seekHint,
    trackSwapSeq,
    trackSwapDir,
    sourceSwapSeq,
    isMediaPulsing,
    eqBurst,
    mediaScrubbingRef,
    unsupportedSeekHint,
    showTemporarySeekHint,
    handleMediaAction,
    handleSeekMedia,
    handleSelectSession,
  };
}
