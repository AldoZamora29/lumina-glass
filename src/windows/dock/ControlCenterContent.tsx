import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  Bluetooth,
  ChevronRight,
  Headphones,
  Leaf,
  Loader2,
  Mic,
  MicOff,
  Moon,
  Music2,
  Pause,
  Play,
  Scan,
  Search,
  Settings,
  SkipBack,
  SkipForward,
  Timer,
  VolumeX,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatedSunIcon, AnimatedVolumeIcon } from "../../components/AnimatedSliderIcons";
import { AudioDevicesSubmenu } from "../../components/AudioDevicesSubmenu";
import {
  ConnectivitySubmenu,
  invokeWithTimeout,
  type BluetoothMenuStateDto,
} from "../../components/ConnectivitySubmenu";
import { MediaScrubber } from "../../components/MediaScrubber";
import { createTranslator, resolveLanguage, type ResolvedLanguage } from "../../shared/i18n";
import { APPS_I18N } from "../../shared/i18n/apps";
import type { AppSettings } from "../../shared/settings";
import { EMPTY_MEDIA_STATE, type MediaState } from "../notch/MusicTab";
import { computeLivePosition } from "../notch/types";
import { VerticalGlassSlider } from "../side-hud/VerticalGlassSlider";
import type { AudioStateDto, SystemStatusDto, TimerStateDto } from "./DockApp";

interface BrightnessState {
  level: number;
  supported: boolean;
}

interface AppAudioSessionDto {
  id: string;
  name: string;
  volume: number;
  muted: boolean;
  active: boolean;
}

interface MicStateDto {
  muted: boolean;
  available: boolean;
}

function normalizeMicState(raw: unknown): MicStateDto {
  if (typeof raw === "boolean") {
    return { muted: raw, available: true };
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    return {
      muted: Boolean(obj.muted),
      available: obj.available !== false,
    };
  }
  return { muted: false, available: false };
}

interface ControlCenterContentProps {
  openSeq: number;
  isOpen: boolean;
  lang?: ResolvedLanguage;
  sysStatus: SystemStatusDto;
  audio: AudioStateDto;
  onAudioChange: (next: AudioStateDto) => void;
  onRefreshStatus?: () => void;
  timer: TimerStateDto;
  onSelectTimerMinutes: (mins: number) => void;
  onToggleTimer: () => void;
  onResetTimer: () => void;
  mediaArtBgOpacity?: number;
  onClose: () => void;
}

let cachedBtMenuState: BluetoothMenuStateDto | null = null;

function normalizeBtState(st: BluetoothMenuStateDto): BluetoothMenuStateDto {
  const radioOn = Boolean(st.radioOn);
  return {
    ...st,
    radioOn,
    radioAvailable: st.radioAvailable !== false,
    devices: radioOn ? st.devices ?? [] : [],
  };
}

function mergeAppSessions(
  prev: AppAudioSessionDto[],
  incoming: AppAudioSessionDto[],
  draggingId: string | null,
  pending: Record<string, number>
): AppAudioSessionDto[] {
  const prevById = new Map(prev.map((s) => [s.id, s]));
  return incoming.map((sess) => {
    if (sess.id === draggingId || Object.prototype.hasOwnProperty.call(pending, sess.id)) {
      const local = prevById.get(sess.id);
      if (local) {
        return {
          ...sess,
          volume: Object.prototype.hasOwnProperty.call(pending, sess.id)
            ? pending[sess.id]
            : local.volume,
          muted: local.muted,
        };
      }
    }
    return sess;
  });
}

export function ControlCenterContent({
  openSeq,
  isOpen,
  lang,
  sysStatus,
  audio,
  onAudioChange,
  onRefreshStatus,
  timer,
  onSelectTimerMinutes,
  onToggleTimer,
  onResetTimer,
  mediaArtBgOpacity = 0.25,
  onClose,
}: ControlCenterContentProps) {
  const resolvedLang = lang ?? resolveLanguage("auto");
  const t = createTranslator(APPS_I18N, resolvedLang);
  const [media, setMedia] = useState<MediaState>(EMPTY_MEDIA_STATE);
  const [livePosition, setLivePosition] = useState(0);
  const [mediaHovered, setMediaHovered] = useState(false);
  const [mediaScrubbing, setMediaScrubbing] = useState(false);
  const [seekHint, setSeekHint] = useState<string | null>(null);
  const mediaRef = useRef<MediaState>(EMPTY_MEDIA_STATE);
  mediaRef.current = media;
  const mediaScrubbingRef = useRef(false);
  mediaScrubbingRef.current = mediaScrubbing;
  const seekHintTimerRef = useRef<number | null>(null);
  const [brokenThumbUrl, setBrokenThumbUrl] = useState<string | null>(null);
  const [brightness, setBrightness] = useState<BrightnessState>({
    level: 50,
    supported: true,
  });
  const [appSessions, setAppSessions] = useState<AppAudioSessionDto[]>([]);
  const [activeSubmenu, setActiveSubmenu] = useState<"wifi" | "bluetooth" | "audio" | null>(null);
  const [energySaverPending, setEnergySaverPending] = useState<boolean | null>(null);
  const [dndEnabled, setDndEnabled] = useState(false);
  const [micState, setMicState] = useState<MicStateDto>({ muted: false, available: true });
  const [micBusy, setMicBusy] = useState(false);
  const [draggingAppId, setDraggingAppId] = useState<string | null>(null);
  const [wifiHovered, setWifiHovered] = useState(false);
  const [wifiPressed, setWifiPressed] = useState(false);
  const [hoveredAppRowId, setHoveredAppRowId] = useState<string | null>(null);
  const [btState, setBtState] = useState<BluetoothMenuStateDto | null>(() => cachedBtMenuState);
  const [btToggling, setBtToggling] = useState(false);
  const [btIconHovered, setBtIconHovered] = useState(false);
  const [btBodyHovered, setBtBodyHovered] = useState(false);

  const mountedRef = useRef(true);
  const volumePendingRef = useRef<number | null>(null);
  const volumeSendingRef = useRef(false);
  const brightnessPendingRef = useRef<number | null>(null);
  const brightnessSendingRef = useRef(false);
  const draggingSessionPidRef = useRef<string | null>(null);
  const appVolPendingRef = useRef<Record<string, number>>({});
  const appVolTimerRef = useRef<number | null>(null);
  const appVolInFlightRef = useRef(false);

  const flushAppVolumeQueue = useCallback(() => {
    if (appVolTimerRef.current !== null) {
      window.clearTimeout(appVolTimerRef.current);
      appVolTimerRef.current = null;
    }
    if (appVolInFlightRef.current) {
      appVolTimerRef.current = window.setTimeout(() => {
        appVolTimerRef.current = null;
        flushAppVolumeQueue();
      }, 30);
      return;
    }
    const entries = Object.entries(appVolPendingRef.current);
    if (entries.length === 0) return;
    appVolPendingRef.current = {};
    appVolInFlightRef.current = true;
    void Promise.allSettled(
      entries.map(([appId, volume]) =>
        invoke<AppAudioSessionDto[]>("set_app_audio_volume", { appId, volume })
      )
    )
      .then((results) => {
        for (let i = results.length - 1; i >= 0; i--) {
          const r = results[i];
          if (r.status === "fulfilled") {
            setAppSessions((prev) =>
              mergeAppSessions(prev, r.value, draggingSessionPidRef.current, appVolPendingRef.current)
            );
            break;
          }
        }
      })
      .finally(() => {
        appVolInFlightRef.current = false;
        if (Object.keys(appVolPendingRef.current).length > 0 && appVolTimerRef.current === null) {
          appVolTimerRef.current = window.setTimeout(() => {
            appVolTimerRef.current = null;
            flushAppVolumeQueue();
          }, 30);
        }
      });
  }, []);

  const scheduleAppVolume = useCallback(
    (appId: string, val: number) => {
      appVolPendingRef.current[appId] = val;
      if (appVolTimerRef.current === null) {
        appVolTimerRef.current = window.setTimeout(() => {
          appVolTimerRef.current = null;
          flushAppVolumeQueue();
        }, 30);
      }
    },
    [flushAppVolumeQueue]
  );

  useEffect(() => {
    const endDrag = () => {
      if (draggingSessionPidRef.current !== null) {
        draggingSessionPidRef.current = null;
        setDraggingAppId(null);
        if (Object.keys(appVolPendingRef.current).length > 0) {
          flushAppVolumeQueue();
        }
      }
    };
    window.addEventListener("pointerup", endDrag);
    window.addEventListener("pointercancel", endDrag);
    return () => {
      window.removeEventListener("pointerup", endDrag);
      window.removeEventListener("pointercancel", endDrag);
      if (appVolTimerRef.current !== null) {
        window.clearTimeout(appVolTimerRef.current);
        appVolTimerRef.current = null;
      }
    };
  }, [flushAppVolumeQueue]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const unlistenMedia = listen<MediaState>("media:changed", (ev) => {
      setMedia(ev.payload);
      if (!mediaScrubbingRef.current) {
        setLivePosition(computeLivePosition(ev.payload, Date.now()));
      }
    });
    const unlistenBright = listen<BrightnessState>("brightness:changed", (ev) =>
      setBrightness(ev.payload)
    );
    const unlistenBt = listen<BluetoothMenuStateDto>("bluetooth:changed", (ev) => {
      if (cancelled || !ev.payload) return;
      const normalized = normalizeBtState(ev.payload);
      cachedBtMenuState = normalized;
      setBtState(normalized);
    });
    const unlistenSettings = listen<AppSettings>("settings:changed", (ev) => {
      if (cancelled || !ev.payload) return;
      setDndEnabled(Boolean(ev.payload.dndEnabled));
    });

    invoke<BluetoothMenuStateDto>("get_bluetooth_menu_state", { rescan: false })
      .then((st) => {
        if (cancelled || !st) return;
        const normalized = normalizeBtState(st);
        cachedBtMenuState = normalized;
        setBtState(normalized);
      })
      .catch(() => {});
    invoke<AppSettings>("get_app_settings")
      .then((s) => {
        if (cancelled || !s) return;
        setDndEnabled(Boolean(s.dndEnabled));
      })
      .catch(() => {});
    invoke<unknown>("get_mic_state")
      .then((raw) => {
        if (cancelled) return;
        setMicState(normalizeMicState(raw));
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      void unlistenMedia.then((f) => f());
      void unlistenBright.then((f) => f());
      void unlistenBt.then((f) => f());
      void unlistenSettings.then((f) => f());
    };
  }, []);

  useEffect(() => {
    setEnergySaverPending(null);
  }, [sysStatus.energySaverOn]);

  useEffect(() => {
    if (!isOpen) {
      const tid = window.setTimeout(() => {
        setActiveSubmenu(null);
      }, 160);
      return () => window.clearTimeout(tid);
    }
    setActiveSubmenu(null);
    invoke<MediaState>("get_media_state")
      .then((st) => {
        setMedia(st);
        if (!mediaScrubbingRef.current) {
          setLivePosition(computeLivePosition(st, Date.now()));
        }
      })
      .catch(() => {});
    invoke<AudioStateDto>("get_audio_state").then(onAudioChange).catch(() => {});
    invoke<BrightnessState>("get_brightness_state").then(setBrightness).catch(() => {});
    invoke<AppSettings>("get_app_settings")
      .then((s) => {
        if (!mountedRef.current || !s) return;
        setDndEnabled(Boolean(s.dndEnabled));
      })
      .catch(() => {});
    invoke<unknown>("get_mic_state")
      .then((raw) => {
        if (!mountedRef.current) return;
        setMicState(normalizeMicState(raw));
      })
      .catch(() => {});
    invoke<BluetoothMenuStateDto>("get_bluetooth_menu_state", { rescan: false })
      .then((st) => {
        if (!mountedRef.current || !st) return;
        const normalized = normalizeBtState(st);
        cachedBtMenuState = normalized;
        setBtState(normalized);
      })
      .catch(() => {});
    invoke<AppAudioSessionDto[]>("get_app_audio_sessions")
      .then((list) =>
        setAppSessions((prev) =>
          mergeAppSessions(prev, list, draggingSessionPidRef.current, appVolPendingRef.current)
        )
      )
      .catch(() => {});

    const id = window.setInterval(() => {
      invoke<AppAudioSessionDto[]>("get_app_audio_sessions")
        .then((list) =>
          setAppSessions((prev) =>
            mergeAppSessions(prev, list, draggingSessionPidRef.current, appVolPendingRef.current)
          )
        )
        .catch(() => {});
    }, 1500);
    return () => clearInterval(id);
  }, [isOpen, openSeq, onAudioChange]);

  const flushVolumeQueue = () => {
    if (volumeSendingRef.current || volumePendingRef.current === null) return;
    const pct = volumePendingRef.current;
    volumePendingRef.current = null;
    volumeSendingRef.current = true;
    invoke<AudioStateDto>("set_audio_volume", { volume: pct / 100 })
      .then((st) => {
        if (volumePendingRef.current === null) onAudioChange(st);
      })
      .catch(() => {})
      .finally(() => {
        volumeSendingRef.current = false;
        if (volumePendingRef.current !== null) flushVolumeQueue();
      });
  };

  const handleVolumeChange = (pct: number) => {
    onAudioChange({ volume: pct / 100, muted: false });
    volumePendingRef.current = pct;
    flushVolumeQueue();
  };

  const flushBrightnessQueue = () => {
    if (brightnessSendingRef.current || brightnessPendingRef.current === null) return;
    const level = brightnessPendingRef.current;
    brightnessPendingRef.current = null;
    brightnessSendingRef.current = true;
    invoke<BrightnessState>("set_brightness", { level })
      .then((st) => {
        if (brightnessPendingRef.current === null) setBrightness(st);
      })
      .catch(() => {})
      .finally(() => {
        brightnessSendingRef.current = false;
        if (brightnessPendingRef.current !== null) flushBrightnessQueue();
      });
  };

  const handleBrightnessChange = (level: number) => {
    setBrightness((prev) => ({ ...prev, level }));
    brightnessPendingRef.current = level;
    flushBrightnessQueue();
  };

  const validThumb =
    media.thumbnailDataUrl && brokenThumbUrl !== media.thumbnailDataUrl
      ? media.thumbnailDataUrl
      : null;

  const [displayedThumb, setDisplayedThumb] = useState<string | null>(validThumb);
  const [prevThumb, setPrevThumb] = useState<string | null>(null);
  const [thumbFading, setThumbFading] = useState(true);
  const prevThumbRef = useRef<string | null>(validThumb);
  useEffect(() => {
    if (prevThumbRef.current === validThumb) return;
    const oldThumb = prevThumbRef.current;
    prevThumbRef.current = validThumb;
    setPrevThumb(oldThumb);
    setDisplayedThumb(validThumb);
    setThumbFading(false);
    const rafId = window.requestAnimationFrame(() => {
      setThumbFading(true);
    });
    const tid = window.setTimeout(() => {
      setPrevThumb((cur) => (cur === oldThumb ? null : cur));
    }, 340);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(tid);
    };
  }, [validThumb]);

  useEffect(() => {
    if (!isOpen || !media.hasSession || !media.isPlaying) return;
    setLivePosition(computeLivePosition(mediaRef.current, Date.now()));
    const id = window.setInterval(() => {
      if (!mediaScrubbingRef.current) {
        setLivePosition(computeLivePosition(mediaRef.current, Date.now()));
      }
    }, 200);
    return () => clearInterval(id);
  }, [isOpen, media.hasSession, media.isPlaying, media.anchorPositionSec, media.anchorUpdatedUnixMs]);

  useEffect(() => {
    return () => {
      if (seekHintTimerRef.current !== null) {
        window.clearTimeout(seekHintTimerRef.current);
        seekHintTimerRef.current = null;
      }
    };
  }, []);

  const showSeekHint = (msg: string) => {
    setSeekHint(msg);
    if (seekHintTimerRef.current !== null) {
      window.clearTimeout(seekHintTimerRef.current);
    }
    seekHintTimerRef.current = window.setTimeout(() => {
      seekHintTimerRef.current = null;
      setSeekHint(null);
    }, 2600);
  };

  const showMediaTimeline = mediaHovered || mediaScrubbing || Boolean(seekHint);
  const mediaTrackResetKey = `${media.sourceAumid ?? media.sourceApp}|${media.title}|${media.artist}`;

  const artBgOpacity = Math.max(0, Math.min(0.85, mediaArtBgOpacity ?? 0.25));

  const volumePct = Math.round(audio.volume * 100);
  const energySaverOn = energySaverPending ?? Boolean(sysStatus.energySaverOn);
  const timerTotalSec = timer.totalSec;
  const timerRemainingSec = timer.remainingSec;
  const timerRunning = timer.running;

  const btRadioAvailable = btState ? btState.radioAvailable !== false : true;
  const btRadioOn = Boolean(btState?.radioOn);
  const btConnectedDevices = btRadioOn
    ? (btState?.devices ?? []).filter((d) => d.connected)
    : [];
  const btExtraCount = Math.max(0, btConnectedDevices.length - 1);
  const btPrimaryLabel = btRadioOn
    ? btConnectedDevices.length > 0
      ? btConnectedDevices[0].name
      : t("cc.btOn")
    : t("cc.btOff");
  const btSubtitleSummary =
    btExtraCount > 0 ? `${btPrimaryLabel} +${btExtraCount}` : btPrimaryLabel;
  const btConnectedTooltip =
    btConnectedDevices.length > 0
      ? btConnectedDevices.map((d) => d.name).join(", ")
      : btPrimaryLabel;

  const handleToggleBluetoothRadio = () => {
    if (btToggling || !btRadioAvailable) return;
    const next = !btRadioOn;
    setBtToggling(true);
    void invokeWithTimeout(
      invoke<boolean>("set_bluetooth_radio", { enabled: next }),
      10_000,
      t("conn.btToggleTimeout")
    )
      .then((result) => {
        const confirmed = typeof result === "boolean" ? result : next;
        setBtState((prev) => {
          const updated: BluetoothMenuStateDto = {
            radioOn: confirmed,
            radioAvailable: prev ? prev.radioAvailable !== false : true,
            devices: confirmed ? prev?.devices ?? [] : [],
            error: null,
          };
          cachedBtMenuState = updated;
          return updated;
        });
        onRefreshStatus?.();
        return invoke<BluetoothMenuStateDto>("get_bluetooth_menu_state", { rescan: false })
          .then((st) => {
            if (!mountedRef.current || !st) return;
            const normalized = normalizeBtState(st);
            cachedBtMenuState = normalized;
            setBtState(normalized);
          })
          .catch(() => {});
      })
      .catch(() => {
        void invoke<BluetoothMenuStateDto>("get_bluetooth_menu_state", { rescan: false })
          .then((st) => {
            if (!mountedRef.current || !st) return;
            const normalized = normalizeBtState(st);
            cachedBtMenuState = normalized;
            setBtState(normalized);
          })
          .catch(() => {});
      })
      .finally(() => {
        if (mountedRef.current) {
          setBtToggling(false);
        }
      });
  };

  const handleToggleEnergySaver = () => {
    const next = !energySaverOn;
    setEnergySaverPending(next);
    void invoke<boolean>("set_energy_saver", { enabled: next })
      .then(() => {
        setEnergySaverPending(null);
        onRefreshStatus?.();
      })
      .catch(() => {
        setEnergySaverPending(null);
      });
  };

  const handleToggleDnd = () => {
    const next = !dndEnabled;
    setDndEnabled(next);
    void invoke("set_dnd_enabled", { enabled: next }).catch(() => {
      if (mountedRef.current) setDndEnabled(!next);
    });
  };

  const handleToggleMic = () => {
    if (micBusy) return;
    setMicBusy(true);
    void invoke<unknown>("toggle_mic_mute")
      .then((raw) => {
        if (!mountedRef.current) return;
        setMicState(normalizeMicState(raw));
        onRefreshStatus?.();
      })
      .catch(() => {})
      .finally(() => {
        if (mountedRef.current) setMicBusy(false);
      });
  };

  if (activeSubmenu === "audio") {
    return (
      <div
        style={{
          width: "100%",
          height: "100%",
          padding: 13,
          display: "flex",
          flexDirection: "column",
          minHeight: 0,
        }}
      >
        <AudioDevicesSubmenu
          compact={false}
          lang={resolvedLang}
          onBack={() => setActiveSubmenu(null)}
          onStatusChanged={onRefreshStatus}
        />
      </div>
    );
  }

  if (activeSubmenu !== null) {
    return (
      <div
        style={{
          width: "100%",
          height: "100%",
          padding: 13,
          display: "flex",
          flexDirection: "column",
          minHeight: 0,
        }}
      >
        <ConnectivitySubmenu
          mode={activeSubmenu}
          compact={false}
          lang={resolvedLang}
          onBack={() => {
            if (activeSubmenu === "bluetooth") {
              void invoke<BluetoothMenuStateDto>("get_bluetooth_menu_state", { rescan: false })
                .then((st) => {
                  if (!mountedRef.current || !st) return;
                  const normalized = normalizeBtState(st);
                  cachedBtMenuState = normalized;
                  setBtState(normalized);
                })
                .catch(() => {});
            }
            setActiveSubmenu(null);
          }}
          onStatusChanged={onRefreshStatus}
        />
      </div>
    );
  }

  return (
    <div
      style={{
        width: "100%",
        height: "100%",
        padding: 12,
        display: "flex",
        flexDirection: "column",
        gap: 7,
      }}
    >
      {/* Row 1: Wi-Fi Card + Music Card */}
      <div
        key={`r1-${openSeq}`}
        className="cc-row-bounce"
        style={
          {
            "--cc-delay": "25ms",
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gap: 10,
          } as React.CSSProperties
        }
      >
        <button
          type="button"
          className="cc-card"
          onClick={() => setActiveSubmenu("wifi")}
          onMouseEnter={() => setWifiHovered(true)}
          onMouseLeave={() => {
            setWifiHovered(false);
            setWifiPressed(false);
          }}
          onPointerDown={() => setWifiPressed(true)}
          onPointerUp={() => setWifiPressed(false)}
          onPointerCancel={() => setWifiPressed(false)}
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "flex-start",
            justifyContent: "space-between",
            padding: 11,
            minHeight: 90,
            textAlign: "left",
            cursor: "pointer",
            transform: wifiPressed
              ? "scale(0.965)"
              : wifiHovered
              ? "translateY(-1.5px)"
              : "none",
            boxShadow: wifiHovered ? "0 8px 20px rgba(0, 0, 0, 0.24)" : "none",
            transition:
              "transform 170ms cubic-bezier(0.34, 1.56, 0.64, 1), background 140ms ease, border-color 140ms ease, box-shadow 180ms ease",
          }}
        >
          <div
            style={{
              width: 34,
              height: 34,
              borderRadius: "50%",
              background: sysStatus.wifiConnected ? "var(--accent)" : "rgba(255,255,255,0.14)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "#ffffff",
              boxShadow: sysStatus.wifiConnected ? "0 3px 10px var(--accent-glow)" : "none",
              transform: wifiPressed
                ? "scale(0.92)"
                : wifiHovered
                ? "scale(1.06)"
                : "scale(1)",
              transition:
                "background 220ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 220ms ease, transform 200ms cubic-bezier(0.34, 1.56, 0.64, 1)",
            }}
          >
            {sysStatus.wifiConnected ? <Wifi size={16} /> : <WifiOff size={16} />}
          </div>
          <div style={{ minWidth: 0, width: "100%" }}>
            <div
              style={{
                fontSize: 13,
                fontWeight: 650,
                color: "#ffffff",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {sysStatus.wifiConnected ? sysStatus.wifiSsid || t("cc.wifiConnected") : t("cc.noWifi")}
            </div>
            <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.68)", marginTop: 1 }}>
              Wi-Fi · {sysStatus.wifiQualityLabel}
            </div>
          </div>
        </button>

        <div
          className="cc-card"
          onMouseEnter={() => setMediaHovered(true)}
          onMouseLeave={() => setMediaHovered(false)}
          style={{
            position: "relative",
            overflow: "hidden",
            padding: showMediaTimeline ? "8px 11px" : 11,
            minHeight: 90,
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            transition: "padding 220ms cubic-bezier(0.22, 1, 0.36, 1)",
          }}
        >
          {prevThumb && (
            <div
              key={`prev-${prevThumb}`}
              aria-hidden="true"
              style={{
                position: "absolute",
                inset: -14,
                backgroundImage: `url("${prevThumb}")`,
                backgroundSize: "cover",
                backgroundPosition: "center",
                filter: "blur(20px) saturate(1.4)",
                opacity: thumbFading ? 0 : artBgOpacity,
                transition: "opacity 320ms ease",
                pointerEvents: "none",
              }}
            />
          )}
          {displayedThumb && (
            <div
              key={`cur-${displayedThumb}`}
              aria-hidden="true"
              style={{
                position: "absolute",
                inset: -14,
                backgroundImage: `url("${displayedThumb}")`,
                backgroundSize: "cover",
                backgroundPosition: "center",
                filter: "blur(20px) saturate(1.4)",
                opacity: thumbFading ? artBgOpacity : 0,
                transition: "opacity 260ms ease",
                pointerEvents: "none",
              }}
            />
          )}
          <div
            style={{
              position: "relative",
              zIndex: 1,
              display: "flex",
              alignItems: "center",
              gap: 8,
            }}
          >
            <button
              type="button"
              disabled={!media.hasSession}
              aria-label={
                media.hasSession
                  ? media.sourceApp && !/screensketch/i.test(media.sourceApp)
                    ? t("cc.openPlayerNamed", { app: media.sourceApp })
                    : t("cc.openPlayer")
                  : undefined
              }
              title={
                media.hasSession
                  ? media.sourceApp && !/screensketch/i.test(media.sourceApp)
                    ? t("cc.openPlayerNamed", { app: media.sourceApp })
                    : t("cc.openPlayer")
                  : undefined
              }
              onClick={(e) => {
                if (!media.hasSession) return;
                e.stopPropagation();
                void invoke("open_media_source_app").catch(() => {});
              }}
              onMouseEnter={(e) => {
                if (media.hasSession) {
                  e.currentTarget.style.transform = "scale(1.07)";
                }
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.transform = "scale(1)";
              }}
              style={{
                appearance: "none",
                padding: 0,
                width: showMediaTimeline ? 28 : 34,
                height: showMediaTimeline ? 28 : 34,
                borderRadius: showMediaTimeline ? 8 : 10,
                overflow: "hidden",
                background: "rgba(255,255,255,0.12)",
                border: "1px solid rgba(255,255,255,0.16)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
                cursor: media.hasSession ? "pointer" : "default",
                transition:
                  "width 240ms cubic-bezier(0.22, 1, 0.36, 1), height 240ms cubic-bezier(0.22, 1, 0.36, 1), border-radius 200ms ease, transform 180ms cubic-bezier(0.22, 1, 0.36, 1)",
              }}
            >
              {validThumb ? (
                <img
                  src={validThumb}
                  alt=""
                  draggable={false}
                  onError={() => setBrokenThumbUrl(media.thumbnailDataUrl)}
                  style={{ width: "100%", height: "100%", objectFit: "cover" }}
                />
              ) : (
                <Music2 size={16} color="rgba(255,255,255,0.85)" />
              )}
            </button>
            <div style={{ minWidth: 0, flex: 1 }}>
              {(() => {
                const cleanSource =
                  media.sourceApp && !/screensketch/i.test(media.sourceApp) ? media.sourceApp : "";
                const hasRealMedia =
                  media.hasSession &&
                  (Boolean(media.title.trim()) ||
                    Boolean(media.artist.trim()) ||
                    (media.isPlaying && Boolean(cleanSource)));
                const displayTitle = hasRealMedia
                  ? media.title.trim() || cleanSource || t("cc.playing")
                  : t("cc.noMedia");
                const displayArtist = hasRealMedia
                  ? media.artist.trim() || (media.title.trim() ? cleanSource : "")
                  : t("cc.music");
                return (
                  <>
                    <div
                      style={{
                        fontSize: 12,
                        fontWeight: 650,
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {displayTitle}
                    </div>
                    <div
                      style={{
                        fontSize: 10.5,
                        color: "rgba(255,255,255,0.65)",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {displayArtist}
                    </div>
                  </>
                );
              })()}
            </div>
          </div>

          <div
            style={{
              position: "relative",
              zIndex: 1,
              maxHeight: showMediaTimeline ? 26 : 0,
              opacity: showMediaTimeline ? (media.hasSession ? 1 : 0.45) : 0,
              transform: showMediaTimeline ? "translateY(0)" : "translateY(4px)",
              overflow: "hidden",
              pointerEvents: showMediaTimeline ? "auto" : "none",
              transition:
                "max-height 240ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease, transform 220ms cubic-bezier(0.22, 1, 0.36, 1)",
            }}
          >
            <MediaScrubber
              hasSession={media.hasSession}
              durationSec={media.durationSec}
              livePosition={livePosition}
              canSeek={media.canSeek}
              trackResetKey={mediaTrackResetKey}
              seekHint={seekHint}
              compact
              accentOnHover
              labels={{
                seekAria: t("cc.seekAria"),
                seekTooltip: t("cc.seekTooltip"),
                seekUnsupported: t("cc.seekUnsupported", {
                  source: media.sourceApp || t("cc.thisPlayer"),
                }),
                noActiveMedia: t("cc.noMedia"),
              }}
              onSeek={(sec) => {
                setLivePosition(sec);
                invoke<MediaState>("media_seek", { positionSec: sec })
                  .then((st) => {
                    if (!st) return;
                    setMedia(st);
                    setLivePosition(computeLivePosition(st, Date.now()));
                    if (st.seekRejected) {
                      showSeekHint(
                        t("cc.seekRejected", {
                          source: st.sourceApp || t("cc.thisPlayer"),
                        })
                      );
                    }
                  })
                  .catch(() => {});
              }}
              onUnsupportedSeek={() =>
                showSeekHint(
                  t("cc.seekUnsupported", {
                    source: media.sourceApp || t("cc.thisPlayer"),
                  })
                )
              }
              onScrubbingChange={setMediaScrubbing}
            />
          </div>

          <div
            style={{
              position: "relative",
              zIndex: 1,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-around",
              paddingTop: showMediaTimeline ? 0 : 2,
            }}
          >
            <button
              type="button"
              className="media-btn"
              disabled={!media.hasSession}
              title={t("cc.prevTrack")}
              aria-label={t("cc.prevTrack")}
              style={{ width: 26, height: 26 }}
              onClick={() => void invoke("media_prev").catch(() => {})}
            >
              <SkipBack size={13} fill="currentColor" />
            </button>
            <button
              type="button"
              className="media-btn"
              disabled={!media.hasSession}
              title={media.isPlaying ? t("cc.pause") : t("cc.play")}
              aria-label={media.isPlaying ? t("cc.pause") : t("cc.play")}
              style={{ width: 28, height: 28 }}
              onClick={() => void invoke("media_play_pause").catch(() => {})}
            >
              {media.isPlaying ? (
                <Pause size={15} fill="currentColor" />
              ) : (
                <Play size={15} fill="currentColor" style={{ marginLeft: 1 }} />
              )}
            </button>
            <button
              type="button"
              className="media-btn"
              disabled={!media.hasSession}
              title={t("cc.nextTrack")}
              aria-label={t("cc.nextTrack")}
              style={{ width: 26, height: 26 }}
              onClick={() => void invoke("media_next").catch(() => {})}
            >
              <SkipForward size={13} fill="currentColor" />
            </button>
          </div>
        </div>
      </div>

      {/* Row 2: Brightness + Volume Vertical Sliders + 2x2 Quick Tiles */}
      <div
        key={`r2-${openSeq}`}
        className="cc-row-bounce"
        style={
          {
            "--cc-delay": "55ms",
            display: "grid",
            gridTemplateColumns: "auto auto 1fr",
            gap: 10,
            alignItems: "stretch",
          } as React.CSSProperties
        }
      >
        <VerticalGlassSlider
          label={t("sideHud.brightness")}
          width={74}
          height={140}
          value={brightness.level}
          disabled={!brightness.supported}
          icon={({ value, isDragging }) => (
            <AnimatedSunIcon value={value} active={isDragging} size={18} />
          )}
          onChange={handleBrightnessChange}
        />
        <VerticalGlassSlider
          label={t("sideHud.volume")}
          width={74}
          height={140}
          value={volumePct}
          muted={audio.muted}
          icon={({ value, isDragging, muted: m }) => (
            <AnimatedVolumeIcon value={value} muted={m} active={isDragging} size={18} />
          )}
          onChange={handleVolumeChange}
          onIconClick={() => {
            const next = !audio.muted;
            onAudioChange({ ...audio, muted: next });
            void invoke<AudioStateDto>("set_audio_mute", { muted: next })
              .then(onAudioChange)
              .catch(() => {});
          }}
        />

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gridTemplateRows: "1fr 1fr 32px",
            gap: 7,
            height: 140,
          }}
        >
          <button
            type="button"
            className="cc-tile-btn"
            onClick={async () => {
              await invoke("prepare_screenshot_capture").catch(() => {});
              void invoke("open_system_uri", { uri: "ms-screenclip:" }).catch(() => {});
              onClose();
            }}
          >
            <Scan size={16} />
            <span>{t("cc.screenshot")}</span>
          </button>
          <button
            type="button"
            className={`cc-tile-btn ${audio.muted ? "active" : ""}`}
            onClick={() => {
              const next = !audio.muted;
              onAudioChange({ ...audio, muted: next });
              void invoke<AudioStateDto>("set_audio_mute", { muted: next })
                .then(onAudioChange)
                .catch(() => {});
            }}
          >
            <VolumeX size={16} />
            <span>{audio.muted ? t("audio.muted") : t("cc.mute")}</span>
          </button>
          <div
            className="cc-tile-btn"
            style={{
              position: "relative",
              padding: 0,
              overflow: "hidden",
              alignItems: "stretch",
              justifyContent: "stretch",
              gap: 0,
              cursor: "default",
              minWidth: 0,
              transform: btIconHovered
                ? "translateY(0)"
                : btBodyHovered
                ? "translateY(-1px)"
                : undefined,
              transition:
                "background 200ms cubic-bezier(0.22, 1, 0.36, 1), border-color 200ms ease, box-shadow 200ms ease, transform 150ms cubic-bezier(0.34, 1.56, 0.64, 1)",
              ...(btRadioOn
                ? {
                    background: btBodyHovered
                      ? "rgba(59, 130, 246, 0.28)"
                      : "rgba(59, 130, 246, 0.2)",
                    borderColor: btBodyHovered
                      ? "rgba(96, 165, 250, 0.62)"
                      : "rgba(96, 165, 250, 0.44)",
                    boxShadow: btBodyHovered
                      ? "0 4px 16px rgba(59, 130, 246, 0.26)"
                      : "0 0 12px rgba(59, 130, 246, 0.16)",
                  }
                : btBodyHovered
                ? {
                    background: "rgba(255, 255, 255, 0.15)",
                    borderColor: "rgba(255, 255, 255, 0.24)",
                  }
                : {}),
            }}
          >
            <button
              type="button"
              onClick={() => setActiveSubmenu("bluetooth")}
              onMouseEnter={() => setBtBodyHovered(true)}
              onMouseLeave={() => setBtBodyHovered(false)}
              title={t("cc.btOpenTitle", { summary: btConnectedTooltip })}
              aria-label={t("cc.btOpenAria", { summary: btSubtitleSummary })}
              style={{
                position: "absolute",
                inset: 0,
                width: "100%",
                height: "100%",
                border: "none",
                background: "transparent",
                color: "inherit",
                fontFamily: "inherit",
                padding: "4px 6px 5px",
                display: "flex",
                flexDirection: "column",
                alignItems: "flex-start",
                justifyContent: "flex-end",
                textAlign: "left",
                cursor: "pointer",
                minWidth: 0,
              }}
            >
              <ChevronRight
                size={11}
                style={{
                  position: "absolute",
                  top: 8,
                  right: 5,
                  color: btRadioOn ? "#bfdbfe" : "rgba(255, 255, 255, 0.65)",
                  opacity: btBodyHovered ? 0.95 : btRadioOn ? 0.78 : 0.48,
                  transform: btBodyHovered ? "translateX(1.5px)" : "translateX(0)",
                  transition: "transform 160ms ease, opacity 160ms ease, color 160ms ease",
                  pointerEvents: "none",
                }}
              />
              <span
                style={{
                  width: "100%",
                  display: "flex",
                  alignItems: "baseline",
                  gap: 2,
                  fontSize: 10,
                  fontWeight: 580,
                  lineHeight: 1.15,
                  color: btRadioOn ? "#eff6ff" : "rgba(255, 255, 255, 0.78)",
                  pointerEvents: "none",
                }}
              >
                <span
                  style={{
                    minWidth: 0,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {btPrimaryLabel}
                </span>
                {btExtraCount > 0 && (
                  <span
                    style={{
                      flexShrink: 0,
                      fontSize: 9,
                      fontWeight: 650,
                      color: "#93c5fd",
                    }}
                  >
                    +{btExtraCount}
                  </span>
                )}
              </span>
            </button>

            <button
              type="button"
              onClick={handleToggleBluetoothRadio}
              onMouseEnter={() => setBtIconHovered(true)}
              onMouseLeave={() => setBtIconHovered(false)}
              disabled={btToggling || !btRadioAvailable}
              aria-pressed={btRadioOn}
              aria-label={btRadioOn ? t("cc.btDisable") : t("cc.btEnable")}
              title={
                !btRadioAvailable
                  ? t("cc.btUnavailable")
                  : btRadioOn
                  ? t("cc.btDisable")
                  : t("cc.btEnable")
              }
              style={{
                position: "relative",
                zIndex: 1,
                margin: "4px 0 0 5px",
                width: 22,
                height: 22,
                borderRadius: "50%",
                border: btRadioOn
                  ? "1px solid rgba(147, 197, 253, 0.62)"
                  : "1px solid rgba(255, 255, 255, 0.14)",
                background: btRadioOn
                  ? btIconHovered
                    ? "rgba(59, 130, 246, 0.92)"
                    : "rgba(59, 130, 246, 0.78)"
                  : btIconHovered
                  ? "rgba(255, 255, 255, 0.22)"
                  : "rgba(255, 255, 255, 0.12)",
                color: btRadioOn ? "#ffffff" : "rgba(255, 255, 255, 0.72)",
                boxShadow: btRadioOn
                  ? btIconHovered
                    ? "0 0 12px rgba(96, 165, 250, 0.65)"
                    : "0 2px 8px rgba(59, 130, 246, 0.45)"
                  : "none",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
                alignSelf: "flex-start",
                padding: 0,
                cursor: btToggling || !btRadioAvailable ? "default" : "pointer",
                opacity: !btRadioAvailable ? 0.45 : btToggling ? 0.85 : 1,
                transform:
                  btIconHovered && !btToggling && btRadioAvailable
                    ? "scale(1.08)"
                    : "scale(1)",
                transition:
                  "background 180ms cubic-bezier(0.22, 1, 0.36, 1), border-color 180ms ease, box-shadow 180ms ease, color 180ms ease, transform 150ms cubic-bezier(0.34, 1.56, 0.64, 1)",
              }}
            >
              {btToggling ? (
                <Loader2 size={11} className="spin-anim" />
              ) : (
                <Bluetooth size={12} />
              )}
            </button>
          </div>
          <button
            type="button"
            className="cc-tile-btn"
            onClick={() => {
              void invoke("open_settings_window", { section: null, origin: "dock" }).catch(() => {});
              onClose();
            }}
          >
            <Settings size={16} />
            <span>{t("cc.settings")}</span>
          </button>
          <button
            type="button"
            className={`cc-tile-btn ${energySaverOn ? "active" : ""}`}
            aria-pressed={energySaverOn}
            title={t("cc.energySaverTitle")}
            onClick={handleToggleEnergySaver}
            style={{
              gridColumn: "1 / span 2",
              flexDirection: "row",
              justifyContent: "space-between",
              padding: "0 12px",
              borderRadius: 12,
              gap: 6,
              transition:
                "background 220ms cubic-bezier(0.22, 1, 0.36, 1), border-color 220ms ease, color 220ms ease, box-shadow 220ms ease, transform 150ms cubic-bezier(0.34, 1.56, 0.64, 1)",
              ...(energySaverOn
                ? {
                    background: "rgba(52, 211, 153, 0.24)",
                    borderColor: "rgba(52, 211, 153, 0.55)",
                    color: "#d1fae5",
                    boxShadow: "0 0 14px rgba(52, 211, 153, 0.16)",
                  }
                : {}),
            }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
              <Leaf
                size={14}
                color={energySaverOn ? "#6ee7b7" : undefined}
                style={{
                  transform: energySaverOn ? "scale(1.1) rotate(-8deg)" : "scale(1) rotate(0deg)",
                  transition: "color 220ms ease, transform 240ms cubic-bezier(0.34, 1.56, 0.64, 1)",
                }}
              />
              <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {t("cc.energySaver")}
              </span>
            </span>
            <span
              style={{
                fontSize: 10,
                fontWeight: 650,
                opacity: energySaverOn ? 1 : 0.6,
                transition: "opacity 180ms ease, color 180ms ease",
                flexShrink: 0,
              }}
            >
              {energySaverOn ? t("audio.active") : t("cc.off")}
            </span>
          </button>
        </div>
      </div>

      {/* Row 2b: Ecosystem Quick Controls (DND, Audio, Mic, Spotlight) */}
      <div
        key={`r2b-${openSeq}`}
        className="cc-row-bounce"
        style={
          {
            "--cc-delay": "70ms",
            display: "grid",
            gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
            gap: 7,
          } as React.CSSProperties
        }
      >
        <button
          type="button"
          className={`cc-tile-btn ${dndEnabled ? "active" : ""}`}
          aria-pressed={dndEnabled}
          title={dndEnabled ? t("cc.dndDisable") : t("cc.dndEnable")}
          onClick={handleToggleDnd}
          style={{
            height: 36,
            padding: "0 4px",
            borderRadius: 12,
            gap: 2,
            fontSize: 9.5,
            ...(dndEnabled
              ? {
                  background: "rgba(129, 140, 248, 0.28)",
                  borderColor: "rgba(165, 180, 252, 0.58)",
                  color: "#e0e7ff",
                  boxShadow: "0 0 12px rgba(129, 140, 248, 0.24)",
                }
              : {}),
          }}
        >
          <Moon size={13.5} />
          <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: "100%" }}>
            {dndEnabled ? t("cc.dndActive") : t("cc.dndShort")}
          </span>
        </button>

        <button
          type="button"
          className="cc-tile-btn"
          title={t("cc.audioDevicesTitle")}
          onClick={() => setActiveSubmenu("audio")}
          style={{
            height: 36,
            padding: "0 4px",
            borderRadius: 12,
            gap: 2,
            fontSize: 9.5,
          }}
        >
          <Headphones size={13.5} />
          <span>{t("audio.title")}</span>
        </button>

        <button
          type="button"
          className={`cc-tile-btn ${micState.muted ? "active" : ""}`}
          disabled={micBusy || !micState.available}
          aria-pressed={micState.muted}
          title={
            !micState.available
              ? t("cc.micUnavailable")
              : micState.muted
              ? t("audio.micUnmute")
              : t("audio.micMute")
          }
          onClick={handleToggleMic}
          style={{
            height: 36,
            padding: "0 4px",
            borderRadius: 12,
            gap: 2,
            fontSize: 9.5,
            opacity: !micState.available ? 0.45 : micBusy ? 0.78 : 1,
            ...(micState.muted
              ? {
                  background: "rgba(239, 68, 68, 0.26)",
                  borderColor: "rgba(248, 113, 113, 0.55)",
                  color: "#fecaca",
                  boxShadow: "0 0 12px rgba(239, 68, 68, 0.2)",
                }
              : {}),
          }}
        >
          {micState.muted ? <MicOff size={13.5} /> : <Mic size={13.5} />}
          <span>{micState.muted ? t("cc.micOff") : t("cc.mic")}</span>
        </button>

        <button
          type="button"
          className="cc-tile-btn"
          title={t("cc.spotlightTitle")}
          onClick={() => {
            void invoke("toggle_spotlight").catch(() => {});
            onClose();
          }}
          style={{
            height: 36,
            padding: "0 4px",
            borderRadius: 12,
            gap: 2,
            fontSize: 9.5,
          }}
        >
          <Search size={13.5} />
          <span>Spotlight</span>
        </button>
      </div>

      {/* Row 3: Quick Timer Card */}
      <div
        key={`r3-${openSeq}`}
        className="cc-card cc-row-bounce"
        style={
          {
            "--cc-delay": "95ms",
            padding: "8px 11px",
            display: "flex",
            flexDirection: "column",
            gap: 6,
          } as React.CSSProperties
        }
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div
              style={{
                width: 28,
                height: 28,
                borderRadius: "50%",
                background: "var(--accent-soft)",
                border: "1px solid var(--accent-border)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "var(--accent)",
                boxShadow: timerRunning ? "0 0 12px var(--accent-glow)" : "none",
                transition: "box-shadow 220ms ease, background 200ms ease, border-color 200ms ease",
              }}
            >
              <Timer size={14} className={timerRunning ? "cc-timer-active-icon" : undefined} />
            </div>
            <div>
              <div style={{ fontSize: 12.5, fontWeight: 650 }}>{t("cc.timerTitle")}</div>
              <div
                className="tabular-nums"
                style={{ fontSize: 10.5, color: "rgba(255,255,255,0.65)" }}
              >
                {timerTotalSec > 0
                  ? `${Math.floor(timerRemainingSec / 60)
                      .toString()
                      .padStart(2, "0")}:${(timerRemainingSec % 60)
                      .toString()
                      .padStart(2, "0")}${timer.label ? ` · ${timer.label}` : ""}`
                  : t("cc.timerChoose")}
              </div>
            </div>
          </div>

          {timerTotalSec > 0 && (
            <div style={{ display: "flex", gap: 5 }}>
              <button
                type="button"
                className="cal-nav-btn timer-pill-pop"
                onClick={onToggleTimer}
                title={timerRunning ? t("cc.pause") : t("cc.timerResume")}
                aria-label={timerRunning ? t("cc.timerPauseAria") : t("cc.timerResumeAria")}
              >
                {timerRunning ? <Pause size={11} /> : <Play size={11} />}
              </button>
              <button
                type="button"
                className="cal-nav-btn timer-pill-pop"
                style={{ animationDelay: "40ms" }}
                onClick={onResetTimer}
                title={t("cc.cancel")}
                aria-label={t("cc.timerCancelAria")}
              >
                <X size={11} />
              </button>
            </div>
          )}
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(6, 1fr)", gap: 6 }}>
          {[1, 5, 10, 15, 30, 60].map((mins) => {
            const isActive = timerTotalSec === mins * 60 && timerRunning;
            return (
              <button
                key={mins}
                type="button"
                className={`cc-preset-btn ${isActive ? "active" : ""}`}
                style={
                  isActive
                    ? {
                        background: "var(--accent-soft)",
                        borderColor: "var(--accent-border)",
                        color: "var(--accent)",
                      }
                    : undefined
                }
                onClick={() => onSelectTimerMinutes(mins)}
              >
                {mins}
              </button>
            );
          })}
        </div>
      </div>

      {/* Row 4: Per-App Volume Mixer */}
      <div
        key={`r4-${openSeq}`}
        className="cc-card cc-row-bounce"
        style={
          {
            "--cc-delay": "115ms",
            flex: 1,
            minHeight: 70,
            padding: "8px 12px",
            display: "flex",
            flexDirection: "column",
            gap: 5,
          } as React.CSSProperties
        }
      >
        <div
          style={{
            fontSize: 10,
            fontWeight: 700,
            letterSpacing: "0.06em",
            color: "rgba(255,255,255,0.58)",
          }}
        >
          {t("cc.appVolumeHeader")}
        </div>
        <div
          className="glass-scroll-hidden"
          style={{
            flex: 1,
            minHeight: 0,
            overflowX: "hidden",
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          {appSessions.length === 0 ? (
            <div style={{ fontSize: 11, color: "rgba(255,255,255,0.5)", paddingTop: 4 }}>
              {t("cc.noAppAudio")}
            </div>
          ) : (
            appSessions.map((sess, idx) => {
              const pct = Math.round(sess.volume * 100);
              const isDraggingApp = draggingAppId === sess.id;
              const isRowHovered = hoveredAppRowId === sess.id || isDraggingApp;
              return (
                <div
                  key={sess.id}
                  className="cc-row-enter"
                  onMouseEnter={() => setHoveredAppRowId(sess.id)}
                  onMouseLeave={() =>
                    setHoveredAppRowId((cur) => (cur === sess.id ? null : cur))
                  }
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "2px 2px",
                    width: "100%",
                    minWidth: 0,
                    borderRadius: 8,
                    background: isRowHovered ? "rgba(255, 255, 255, 0.065)" : "transparent",
                    transition: "background 140ms ease",
                    animationDelay: `${Math.min(idx, 10) * 20}ms`,
                  }}
                >
                  <span
                    title={sess.name}
                    style={{
                      width: 72,
                      fontSize: 11.5,
                      fontWeight: 550,
                      color: "rgba(255,255,255,0.92)",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      flexShrink: 0,
                    }}
                  >
                    {sess.name}
                  </span>
                  <div className="cc-app-slider-wrap">
                    <div
                      className={`cc-app-slider-fill${isDraggingApp ? " is-dragging" : ""}`}
                      style={{ width: `${sess.muted ? 0 : pct}%` }}
                    />
                    <input
                      type="range"
                      className="cc-app-slider-overlay"
                      min={0}
                      max={100}
                      value={sess.muted ? 0 : pct}
                      aria-label={t("cc.appVolumeAria", { name: sess.name })}
                      title={t("cc.appVolumeTitle", { name: sess.name, pct: sess.muted ? 0 : pct })}
                      onPointerDown={() => {
                        draggingSessionPidRef.current = sess.id;
                        setDraggingAppId(sess.id);
                      }}
                      onPointerUp={() => {
                        draggingSessionPidRef.current = null;
                        setDraggingAppId(null);
                        if (Object.keys(appVolPendingRef.current).length > 0) {
                          flushAppVolumeQueue();
                        }
                      }}
                      onPointerCancel={() => {
                        draggingSessionPidRef.current = null;
                        setDraggingAppId(null);
                      }}
                      onBlur={() => {
                        if (draggingSessionPidRef.current === sess.id) {
                          draggingSessionPidRef.current = null;
                          setDraggingAppId(null);
                        }
                      }}
                      onChange={(e) => {
                        const val = Number(e.target.value) / 100;
                        setAppSessions((prev) =>
                          prev.map((x) =>
                            x.id === sess.id ? { ...x, volume: val, muted: false } : x
                          )
                        );
                        scheduleAppVolume(sess.id, val);
                      }}
                    />
                  </div>
                  <button
                    type="button"
                    className="shelf-icon-btn"
                    onClick={() => {
                      void invoke<AppAudioSessionDto[]>("set_app_audio_mute", {
                        appId: sess.id,
                        muted: !sess.muted,
                      })
                        .then((list) =>
                          setAppSessions((prev) =>
                            mergeAppSessions(
                              prev,
                              list,
                              draggingSessionPidRef.current,
                              appVolPendingRef.current
                            )
                          )
                        )
                        .catch(() => {});
                    }}
                    title={sess.muted ? t("cc.unmuteApp") : t("cc.muteApp")}
                    aria-label={
                      sess.muted
                        ? t("cc.unmuteAppAria", { name: sess.name })
                        : t("cc.muteAppAria", { name: sess.name })
                    }
                  >
                    <AnimatedVolumeIcon
                      value={pct}
                      muted={sess.muted}
                      active={isDraggingApp}
                      size={13}
                    />
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
