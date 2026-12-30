import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  Bluetooth,
  Camera,
  ChevronRight,
  Headphones,
  Leaf,
  Loader2,
  Lock,
  LogOut,
  Mic,
  MicOff,
  Moon,
  Music2,
  Pause,
  Play,
  Power,
  RotateCcw,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AnimatedSunIcon, AnimatedVolumeIcon } from "../../components/AnimatedSliderIcons";
import { AudioDevicesSubmenu } from "../../components/AudioDevicesSubmenu";
import {
  ConnectivitySubmenu,
  invokeWithTimeout,
  type BluetoothMenuStateDto,
} from "../../components/ConnectivitySubmenu";
import { createTranslator, type ResolvedLanguage } from "../../shared/i18n";
import { NOTCH_I18N } from "../../shared/i18n/notch";
import type { MediaState } from "./MusicTab";

export interface SystemStatusDto {
  keyboardLayout: string;
  hasBattery: boolean;
  batteryPct: number;
  batteryCharging: boolean;
  wifiConnected: boolean;
  wifiSsid: string;
  wifiSignal: number;
  wifiQualityLabel: string;
  energySaverOn?: boolean;
}

interface AudioState {
  volume: number;
  muted: boolean;
}

interface BrightnessState {
  level: number;
  supported: boolean;
}

type ConfirmablePowerAction = "signout" | "restart" | "shutdown";

interface HorizontalGlassSliderProps {
  label: string;
  value: number; // 0..100
  disabled?: boolean;
  muted?: boolean;
  mutedLabel: string;
  muteTooltip: string;
  icon: ReactNode | ((state: { value: number; isDragging: boolean; muted: boolean }) => ReactNode);
  onChange: (nextValue: number) => void;
  onDragStateChange?: (dragging: boolean) => void;
  onIconClick?: () => void;
}

function HorizontalGlassSlider({
  label,
  value,
  disabled = false,
  muted = false,
  mutedLabel,
  muteTooltip,
  icon,
  onChange,
  onDragStateChange,
  onIconClick,
}: HorizontalGlassSliderProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const [isDragging, setIsDragging] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const [isPulsing, setIsPulsing] = useState(false);
  const prevValRef = useRef<number | null>(null);
  const pulseTimerRef = useRef<number | null>(null);

  const clamped = Math.max(0, Math.min(100, Math.round(value)));
  const fillPct = muted ? 0 : clamped;

  useEffect(() => {
    if (prevValRef.current === null) {
      prevValRef.current = clamped;
      return;
    }
    if (prevValRef.current === clamped) return;
    prevValRef.current = clamped;
    if (isDragging) return;
    setIsPulsing(true);
    if (pulseTimerRef.current !== null) {
      window.clearTimeout(pulseTimerRef.current);
    }
    pulseTimerRef.current = window.setTimeout(() => {
      pulseTimerRef.current = null;
      setIsPulsing(false);
    }, 340);
  }, [clamped, isDragging]);

  useEffect(() => {
    return () => {
      if (pulseTimerRef.current !== null) {
        window.clearTimeout(pulseTimerRef.current);
        pulseTimerRef.current = null;
      }
    };
  }, []);
  const iconOnWhite = fillPct >= 14;
  const textOnWhite = fillPct >= 82;
  const renderedIcon =
    typeof icon === "function" ? icon({ value: clamped, isDragging, muted }) : icon;

  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const clampedRef = useRef(clamped);
  clampedRef.current = clamped;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onDragRef = useRef(onDragStateChange);
  onDragRef.current = onDragStateChange;

  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (disabledRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      const raw = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : -e.deltaY;
      const step = raw >= 0 ? 3 : -3;
      onChangeRef.current(Math.max(0, Math.min(100, clampedRef.current + step)));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      if (draggingRef.current) {
        draggingRef.current = false;
        onDragRef.current?.(false);
      }
    };
  }, []);

  const computeFromClientX = (clientX: number) => {
    const el = trackRef.current;
    if (!el) return clamped;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return clamped;
    const ratio = (clientX - rect.left) / rect.width;
    return Math.max(0, Math.min(100, Math.round(ratio * 100)));
  };

  return (
    <div
      ref={trackRef}
      role="slider"
      data-wheel-capture="true"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={clamped}
      aria-disabled={disabled}
      onFocus={() => setIsFocused(true)}
      onBlur={() => setIsFocused(false)}
      onKeyDown={(e) => {
        if (disabled) return;
        const step = e.shiftKey ? 10 : 3;
        if (e.key === "ArrowRight" || e.key === "ArrowUp") {
          e.preventDefault();
          onChange(Math.min(100, clamped + step));
        } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
          e.preventDefault();
          onChange(Math.max(0, clamped - step));
        } else if (e.key === "Home") {
          e.preventDefault();
          onChange(0);
        } else if (e.key === "End") {
          e.preventDefault();
          onChange(100);
        }
      }}
      onPointerDown={(e) => {
        if (disabled) return;
        if ((e.target as HTMLElement).closest("[data-slider-icon-btn='true']")) {
          return;
        }
        e.currentTarget.setPointerCapture(e.pointerId);
        draggingRef.current = true;
        setIsDragging(true);
        onDragStateChange?.(true);
        onChange(computeFromClientX(e.clientX));
      }}
      onPointerMove={(e) => {
        if (!draggingRef.current || disabled) return;
        onChange(computeFromClientX(e.clientX));
      }}
      onPointerUp={(e) => {
        if (!draggingRef.current) return;
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
        draggingRef.current = false;
        setIsDragging(false);
        onDragStateChange?.(false);
      }}
      onPointerCancel={() => {
        if (!draggingRef.current) return;
        draggingRef.current = false;
        setIsDragging(false);
        onDragStateChange?.(false);
      }}
      style={{
        position: "relative",
        height: 44,
        minHeight: 44,
        borderRadius: 14,
        background: "rgba(255, 255, 255, 0.085)",
        border:
          isDragging || isFocused
            ? "1px solid var(--accent-border)"
            : "1px solid rgba(255, 255, 255, 0.14)",
        boxShadow: isFocused ? "0 0 0 2px var(--accent-soft)" : undefined,
        outline: "none",
        overflow: "hidden",
        cursor: disabled ? "not-allowed" : isDragging ? "grabbing" : "pointer",
        opacity: disabled ? 0.45 : 1,
        transform: isDragging ? "scale(1.015)" : "scale(1)",
        transition: "transform 130ms cubic-bezier(0.22, 1, 0.36, 1), border-color 130ms ease",
        touchAction: "none",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "0 11px 0 6px",
      }}
    >
      {/* Crisp white left-to-right liquid pill fill */}
      <div
        className={`slider-fill-liquid slider-fill-horizontal${isDragging ? " is-dragging" : ""}${isPulsing ? " is-pulsing" : ""}`}
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          bottom: 0,
          width: `${fillPct}%`,
          borderRadius: fillPct > 94 ? 13 : "13px 4px 4px 13px",
          zIndex: 1,
          pointerEvents: "none",
        }}
      />

      <div
        style={{
          position: "relative",
          zIndex: 2,
          display: "flex",
          alignItems: "center",
          gap: 6,
          minWidth: 0,
        }}
      >
        {onIconClick ? (
          <button
            type="button"
            data-slider-icon-btn="true"
            onClick={(e) => {
              if (disabled) return;
              e.stopPropagation();
              onIconClick();
            }}
            title={muteTooltip}
            aria-label={muteTooltip}
            style={{
              width: 28,
              height: 28,
              border: "none",
              borderRadius: 999,
              background: "transparent",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              color: iconOnWhite ? "rgba(16, 20, 28, 0.92)" : "rgba(255, 255, 255, 0.9)",
              cursor: "pointer",
              padding: 0,
              transition: "color 140ms ease",
              flexShrink: 0,
            }}
          >
            {renderedIcon}
          </button>
        ) : (
          <span
            aria-hidden="true"
            style={{
              width: 28,
              height: 28,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              color: iconOnWhite ? "rgba(16, 20, 28, 0.92)" : "rgba(255, 255, 255, 0.9)",
              pointerEvents: "none",
              transition: "color 140ms ease",
              flexShrink: 0,
            }}
          >
            {renderedIcon}
          </span>
        )}
        <span
          style={{
            fontSize: 11,
            fontWeight: 600,
            color: fillPct >= 44 ? "rgba(16, 20, 28, 0.88)" : "rgba(255, 255, 255, 0.9)",
            pointerEvents: "none",
            transition: "color 140ms ease",
            whiteSpace: "nowrap",
          }}
        >
          {label}
        </span>
      </div>

      <span
        className={`tabular-nums${isDragging ? " slider-pct-dragging" : ""}`}
        style={{
          position: "relative",
          zIndex: 2,
          fontSize: muted ? 9 : 11,
          fontWeight: 700,
          letterSpacing: muted ? "0.03em" : "-0.01em",
          color: textOnWhite ? "rgba(16, 20, 28, 0.86)" : "rgba(255, 255, 255, 0.82)",
          pointerEvents: "none",
          transition: "color 140ms ease",
          flexShrink: 0,
        }}
      >
        {muted ? mutedLabel : `${clamped}%`}
      </span>
    </div>
  );
}

let cachedBtTileState: BluetoothMenuStateDto | null = null;

function normalizeBtTileState(st: BluetoothMenuStateDto): BluetoothMenuStateDto {
  const radioOn = Boolean(st.radioOn);
  return {
    ...st,
    radioOn,
    radioAvailable: st.radioAvailable !== false,
    devices: radioOn ? st.devices ?? [] : [],
  };
}

function formatDuration(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

interface NotchControlTabProps {
  lang?: ResolvedLanguage;
  sysStatus: SystemStatusDto;
  btState?: BluetoothMenuStateDto | null;
  onBtStateChange?: (next: BluetoothMenuStateDto) => void;
  media: MediaState;
  livePosition?: number;
  seekHint?: string | null;
  trackSwapSeq?: number;
  trackSwapDir?: 1 | -1;
  sourceSwapSeq?: number;
  mediaArtBgOpacity?: number;
  audioBands?: number[];
  dndEnabled?: boolean;
  onToggleDnd?: () => void;
  micMuted?: boolean;
  onToggleMic?: () => void;
  onMediaPrev: () => void;
  onMediaPlayPause: () => void;
  onMediaNext: () => void;
  onSeek?: (sec: number) => void;
  onUnsupportedSeek?: () => void;
  onCloseNotch: () => void;
  onScrubbingChange?: (scrubbing: boolean) => void;
  onStatusChanged?: () => void;
}

export function NotchControlTab({
  lang = "es",
  sysStatus,
  btState: btStateProp,
  onBtStateChange,
  media,
  livePosition,
  seekHint,
  trackSwapSeq = 0,
  trackSwapDir = 1,
  mediaArtBgOpacity = 0.25,
  audioBands,
  dndEnabled = false,
  onToggleDnd,
  micMuted = false,
  onToggleMic,
  onMediaPrev,
  onMediaPlayPause,
  onMediaNext,
  onSeek,
  onUnsupportedSeek,
  onCloseNotch,
  onScrubbingChange,
  onStatusChanged,
}: NotchControlTabProps) {
  const [submenu, setSubmenu] = useState<"wifi" | "bluetooth" | "audio" | null>(null);
  const t = useMemo(() => createTranslator(NOTCH_I18N, lang), [lang]);
  const [audio, setAudio] = useState<AudioState>({ volume: 0.5, muted: false });
  const [brightness, setBrightness] = useState<BrightnessState>({
    level: 70,
    supported: true,
  });
  const [energySaverOn, setEnergySaverOn] = useState(Boolean(sysStatus.energySaverOn));
  const [energyBusy, setEnergyBusy] = useState(false);
  const [btState, setBtState] = useState<BluetoothMenuStateDto | null>(
    () => btStateProp ?? cachedBtTileState
  );
  const btStateRef = useRef<BluetoothMenuStateDto | null>(btState);
  btStateRef.current = btState;
  const onBtStateChangeRef = useRef(onBtStateChange);
  onBtStateChangeRef.current = onBtStateChange;
  const [btPending, setBtPending] = useState(false);
  const [brokenThumbUrl, setBrokenThumbUrl] = useState<string | null>(null);
  const [confirmPower, setConfirmPower] = useState<ConfirmablePowerAction | null>(null);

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

  const draggingAudioRef = useRef(false);
  const draggingBrightRef = useRef(false);
  const seekBarRef = useRef<HTMLDivElement | null>(null);
  const draggingSeekRef = useRef(false);
  const [seekDragPct, setSeekDragPct] = useState<number | null>(null);
  const [hoverSeekBar, setHoverSeekBar] = useState(false);
  const [mediaHovered, setMediaHovered] = useState(false);
  const [prevBtnPulse, setPrevBtnPulse] = useState(0);
  const [nextBtnPulse, setNextBtnPulse] = useState(0);
  const showTimeline = mediaHovered || seekDragPct !== null || Boolean(seekHint);
  const artBgOpacity = Math.max(0, Math.min(0.85, mediaArtBgOpacity ?? 0.25));
  const cleanSource =
    media.sourceApp && !/screensketch/i.test(media.sourceApp) ? media.sourceApp : "";
  const hasRealMedia =
    media.hasSession &&
    (Boolean(media.title.trim()) ||
      Boolean(media.artist.trim()) ||
      (media.isPlaying && Boolean(cleanSource)));
  const displayTitle = hasRealMedia
    ? media.title.trim() || cleanSource || t("control.playingFallback")
    : t("control.noMedia");
  const displayArtist = hasRealMedia
    ? media.artist.trim() || (media.title.trim() ? cleanSource : "")
    : t("control.music");
  const isMediaPlaying = hasRealMedia && media.isPlaying;
  const latestVolumeRef = useRef(50);
  const latestBrightRef = useRef(70);
  const lastAudioSendRef = useRef(0);
  const lastBrightSendRef = useRef(0);
  const audioTimerRef = useRef<number | null>(null);
  const brightTimerRef = useRef<number | null>(null);
  const confirmTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const onScrubbingChangeRef = useRef(onScrubbingChange);
  onScrubbingChangeRef.current = onScrubbingChange;

  const emitScrubbingState = () => {
    onScrubbingChange?.(
      draggingAudioRef.current || draggingBrightRef.current || draggingSeekRef.current
    );
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (draggingSeekRef.current) {
        draggingSeekRef.current = false;
        onScrubbingChangeRef.current?.(
          draggingAudioRef.current || draggingBrightRef.current
        );
      }
    };
  }, []);

  useEffect(() => {
    setEnergySaverOn(Boolean(sysStatus.energySaverOn));
  }, [sysStatus.energySaverOn]);

  const refreshBtState = useCallback(async () => {
    try {
      const st = await invoke<BluetoothMenuStateDto>("get_bluetooth_menu_state", {
        rescan: false,
      });
      if (!st) return;
      const normalized = normalizeBtTileState(st);
      cachedBtTileState = normalized;
      if (mountedRef.current) {
        setBtState(normalized);
      }
      onBtStateChangeRef.current?.(normalized);
    } catch {
      // Keep current state synced via bluetooth:changed
    }
  }, []);

  useEffect(() => {
    if (!btStateProp) return;
    const normalized = normalizeBtTileState(btStateProp);
    cachedBtTileState = normalized;
    setBtState(normalized);
  }, [btStateProp]);

  useEffect(() => {
    let cancelled = false;
    void refreshBtState();

    const unlistenBt = listen<BluetoothMenuStateDto>("bluetooth:changed", (ev) => {
      if (cancelled || !ev.payload) return;
      const normalized = normalizeBtTileState(ev.payload);
      cachedBtTileState = normalized;
      setBtState(normalized);
      onBtStateChangeRef.current?.(normalized);
    });

    return () => {
      cancelled = true;
      void unlistenBt.then((f) => f()).catch(() => {});
    };
  }, [refreshBtState]);

  useEffect(() => {
    let cancelled = false;

    invoke<AudioState>("get_audio_state")
      .then((aud) => {
        if (cancelled || draggingAudioRef.current) return;
        latestVolumeRef.current = Math.round(aud.volume * 100);
        setAudio(aud);
      })
      .catch(() => {});

    invoke<BrightnessState>("get_brightness_state")
      .then((br) => {
        if (cancelled || draggingBrightRef.current) return;
        latestBrightRef.current = br.level;
        setBrightness(br);
      })
      .catch(() => {});

    const unlistenAudio = listen<AudioState>("audio:changed", (ev) => {
      if (draggingAudioRef.current) return;
      latestVolumeRef.current = Math.round(ev.payload.volume * 100);
      setAudio(ev.payload);
    });

    const unlistenBright = listen<BrightnessState>("brightness:changed", (ev) => {
      if (draggingBrightRef.current) return;
      latestBrightRef.current = ev.payload.level;
      setBrightness(ev.payload);
    });

    return () => {
      cancelled = true;
      void unlistenAudio.then((f) => f()).catch(() => {});
      void unlistenBright.then((f) => f()).catch(() => {});
      if (audioTimerRef.current !== null) {
        window.clearTimeout(audioTimerRef.current);
        audioTimerRef.current = null;
      }
      if (brightTimerRef.current !== null) {
        window.clearTimeout(brightTimerRef.current);
        brightTimerRef.current = null;
      }
      if (confirmTimerRef.current !== null) {
        window.clearTimeout(confirmTimerRef.current);
        confirmTimerRef.current = null;
      }
    };
  }, []);

  const clearConfirmTimer = () => {
    if (confirmTimerRef.current !== null) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
  };

  const requestPowerConfirm = (action: ConfirmablePowerAction) => {
    clearConfirmTimer();
    setConfirmPower(action);
    confirmTimerRef.current = window.setTimeout(() => {
      confirmTimerRef.current = null;
      setConfirmPower(null);
    }, 3000);
  };

  const handleBrightnessChange = (val: number) => {
    latestBrightRef.current = val;
    setBrightness((prev) => ({ ...prev, level: val }));
    const now = performance.now();
    if (now - lastBrightSendRef.current >= 35) {
      lastBrightSendRef.current = now;
      if (brightTimerRef.current !== null) {
        window.clearTimeout(brightTimerRef.current);
        brightTimerRef.current = null;
      }
      void invoke("set_brightness", { level: val }).catch(() => {});
    } else {
      if (brightTimerRef.current !== null) {
        window.clearTimeout(brightTimerRef.current);
      }
      brightTimerRef.current = window.setTimeout(() => {
        brightTimerRef.current = null;
        lastBrightSendRef.current = performance.now();
        void invoke("set_brightness", { level: latestBrightRef.current }).catch(() => {});
      }, 35);
    }
  };

  const handleVolumeChange = (val: number) => {
    latestVolumeRef.current = val;
    setAudio((prev) => ({
      volume: val / 100,
      muted: val > 0 ? false : prev.muted,
    }));
    const now = performance.now();
    if (now - lastAudioSendRef.current >= 35) {
      lastAudioSendRef.current = now;
      if (audioTimerRef.current !== null) {
        window.clearTimeout(audioTimerRef.current);
        audioTimerRef.current = null;
      }
      void invoke("set_audio_volume", { volume: val / 100 }).catch(() => {});
    } else {
      if (audioTimerRef.current !== null) {
        window.clearTimeout(audioTimerRef.current);
      }
      audioTimerRef.current = window.setTimeout(() => {
        audioTimerRef.current = null;
        lastAudioSendRef.current = performance.now();
        void invoke("set_audio_volume", { volume: latestVolumeRef.current / 100 }).catch(() => {});
      }, 35);
    }
  };

  const handleDragChange = (kind: "audio" | "brightness", dragging: boolean) => {
    if (kind === "audio") {
      draggingAudioRef.current = dragging;
      if (!dragging) {
        if (audioTimerRef.current !== null) {
          window.clearTimeout(audioTimerRef.current);
          audioTimerRef.current = null;
        }
        void invoke("set_audio_volume", { volume: latestVolumeRef.current / 100 }).catch(() => {});
      }
    } else {
      draggingBrightRef.current = dragging;
      if (!dragging) {
        if (brightTimerRef.current !== null) {
          window.clearTimeout(brightTimerRef.current);
          brightTimerRef.current = null;
        }
        void invoke("set_brightness", { level: latestBrightRef.current }).catch(() => {});
      }
    }
    emitScrubbingState();
  };

  const toggleMute = () => {
    const next = !audio.muted;
    setAudio((prev) => ({ ...prev, muted: next }));
    invoke<AudioState>("set_audio_mute", { muted: next })
      .then((updated) => {
        latestVolumeRef.current = Math.round(updated.volume * 100);
        setAudio(updated);
      })
      .catch(() => {});
  };

  const toggleEnergySaver = async () => {
    if (energyBusy) return;
    const next = !energySaverOn;
    setEnergyBusy(true);
    setEnergySaverOn(next);
    try {
      const confirmed = await invoke<boolean>("set_energy_saver", { enabled: next });
      setEnergySaverOn(Boolean(confirmed));
      onStatusChanged?.();
    } catch {
      setEnergySaverOn(!next);
    } finally {
      setEnergyBusy(false);
    }
  };

  const handleQuickToggleBt = async () => {
    const current = btStateRef.current;
    if (btPending || current?.radioAvailable === false) return;
    const next = !(current?.radioOn ?? false);
    setBtPending(true);
    try {
      const result = await invokeWithTimeout(
        invoke<boolean>("set_bluetooth_radio", { enabled: next }),
        10_000,
        t("control.btTimeout")
      );
      const confirmed = typeof result === "boolean" ? result : next;
      const prev = btStateRef.current;
      const updated: BluetoothMenuStateDto = {
        radioOn: confirmed,
        radioAvailable: prev ? prev.radioAvailable !== false : true,
        devices: confirmed ? prev?.devices ?? [] : [],
        error: null,
      };
      cachedBtTileState = updated;
      if (mountedRef.current) {
        setBtState(updated);
      }
      onBtStateChangeRef.current?.(updated);
    } catch {
      void refreshBtState();
    } finally {
      if (mountedRef.current) {
        setBtPending(false);
      }
    }
  };

  const handleScreenshot = async () => {
    onCloseNotch();
    try {
      await invoke("prepare_screenshot_capture");
    } catch {
      // Proceed to open ScreenClip even if helper is unavailable
    }
    window.setTimeout(() => {
      void invoke("open_system_uri", { uri: "ms-screenclip:" }).catch(() => {});
    }, 120);
  };

  if (submenu === "audio") {
    return (
      <div style={{ flex: 1, height: 221, minHeight: 0, display: "flex", flexDirection: "column" }}>
        <AudioDevicesSubmenu
          lang={lang}
          compact
          onBack={() => setSubmenu(null)}
          onStatusChanged={onStatusChanged}
        />
      </div>
    );
  }

  if (submenu !== null) {
    return (
      <div style={{ flex: 1, height: 221, minHeight: 0, display: "flex", flexDirection: "column" }}>
        <ConnectivitySubmenu
          lang={lang}
          mode={submenu}
          compact
          onBack={() => {
            setSubmenu(null);
            void refreshBtState();
          }}
          onStatusChanged={onStatusChanged}
        />
      </div>
    );
  }

  const handleToggleDndClick = () => {
    if (onToggleDnd) {
      onToggleDnd();
      return;
    }
    void invoke("set_dnd_enabled", { enabled: !dndEnabled })
      .then(() => onStatusChanged?.())
      .catch(() => {});
  };

  const handleToggleMicClick = () => {
    if (onToggleMic) {
      onToggleMic();
      return;
    }
    void invoke("toggle_mic_mute")
      .then(() => onStatusChanged?.())
      .catch(() => {});
  };

  const hasLiveFft = Boolean(audioBands && audioBands.length >= 8 && audioBands.some((b) => b > 0.02));
  const miniEqHeights =
    hasLiveFft && audioBands
      ? [
          Math.max(2, Math.round(((audioBands[0] + audioBands[1]) / 2) * 10)),
          Math.max(2, Math.round(((audioBands[2] + audioBands[3]) / 2) * 10)),
          Math.max(2, Math.round(((audioBands[4] + audioBands[5]) / 2) * 10)),
          Math.max(2, Math.round(((audioBands[6] + audioBands[7]) / 2) * 10)),
        ]
      : null;

  const volumePct = Math.round(audio.volume * 100);
  const btRadioAvailable = btState ? btState.radioAvailable !== false : true;
  const btRadioOn = Boolean(btState?.radioOn);
  const btConnectedDevices = btRadioOn
    ? (btState?.devices ?? []).filter((d) => d.connected)
    : [];
  const btSubtitle = !btRadioAvailable
    ? t("control.btUnavailable")
    : !btRadioOn
    ? t("control.btOff")
    : btConnectedDevices.length === 0
    ? t("control.btOn")
    : btConnectedDevices.length === 1
    ? btConnectedDevices[0].name
    : `${btConnectedDevices[0].name} +${btConnectedDevices.length - 1}`;

  const mediaDuration = media.hasSession ? Math.max(0, media.durationSec) : 0;
  const baseMediaPos = livePosition ?? media.positionSec;
  const effectiveMediaPos =
    seekDragPct !== null
      ? seekDragPct * mediaDuration
      : Math.min(baseMediaPos, mediaDuration || baseMediaPos);
  const mediaProgressPct =
    mediaDuration > 0
      ? Math.max(0, Math.min(100, (effectiveMediaPos / mediaDuration) * 100))
      : 0;

  const pctFromSeekClientX = (clientX: number) => {
    const el = seekBarRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  return (
    <div
      style={{
        flex: 1,
        height: 221,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      {/* Fila 1 (~122px): Izquierda (Wi-Fi + BT arriba, 6 tiles rápidos 3x2 abajo) / Derecha (Mini Reproductor) */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "grid",
          gridTemplateColumns: "238px 1fr",
          gap: 8,
        }}
      >
        {/* Izquierda */}
        <div style={{ display: "flex", flexDirection: "column", gap: 6, minHeight: 0 }}>
          {/* Arriba: Wi-Fi + Bluetooth */}
          <div style={{ flex: 1, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 7, minHeight: 0 }}>
            <button
              type="button"
              className="cc-tile-btn"
              onClick={() => setSubmenu("wifi")}
              style={{
                padding: "6px 8px",
                gap: 3,
                borderRadius: 14,
                alignItems: "flex-start",
                justifyContent: "center",
                textAlign: "left",
              }}
              title={
                sysStatus.wifiConnected
                  ? t("control.wifiConnected", {
                      ssid: sysStatus.wifiSsid || t("control.connected"),
                      quality: sysStatus.wifiQualityLabel,
                    })
                  : t("control.wifiOpen")
              }
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", gap: 4 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                  <span
                    style={{
                      width: 22,
                      height: 22,
                      borderRadius: "50%",
                      background: sysStatus.wifiConnected
                        ? "var(--accent)"
                        : "rgba(255,255,255,0.14)",
                      color: "#ffffff",
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      flexShrink: 0,
                    }}
                  >
                    {sysStatus.wifiConnected ? <Wifi size={11.5} /> : <WifiOff size={11.5} />}
                  </span>
                  <span style={{ fontSize: 11, fontWeight: 650 }}>Wi-Fi</span>
                </div>
                <ChevronRight size={11} opacity={0.5} style={{ flexShrink: 0 }} />
              </div>
              <span
                style={{
                  fontSize: 9.5,
                  color: "var(--text-secondary)",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  width: "100%",
                  paddingLeft: 1,
                }}
              >
                {sysStatus.wifiConnected
                  ? sysStatus.wifiSsid || t("control.connected")
                  : t("control.noNetwork")}
              </span>
            </button>

            <div
              className="cc-tile-btn"
              style={{
                padding: "6px 8px",
                gap: 3,
                borderRadius: 14,
                flexDirection: "column",
                alignItems: "stretch",
                justifyContent: "center",
                minWidth: 0,
                cursor: "default",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  width: "100%",
                  gap: 5,
                  minWidth: 0,
                }}
              >
                <button
                  type="button"
                  disabled={btPending || !btRadioAvailable}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleQuickToggleBt();
                  }}
                  aria-label={btRadioOn ? t("control.btTurnOff") : t("control.btTurnOn")}
                  aria-pressed={btRadioOn}
                  title={
                    !btRadioAvailable
                      ? t("control.btUnavailableTooltip")
                      : btRadioOn
                      ? t("control.btTurnOff")
                      : t("control.btTurnOn")
                  }
                  style={{
                    width: 22,
                    height: 22,
                    borderRadius: "50%",
                    border: "none",
                    padding: 0,
                    background: btRadioOn
                      ? "rgba(96, 165, 250, 0.30)"
                      : "rgba(255,255,255,0.14)",
                    color: btRadioOn ? "#93c5fd" : "rgba(255,255,255,0.55)",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    cursor: btPending || !btRadioAvailable ? "not-allowed" : "pointer",
                    flexShrink: 0,
                    transition: "background 140ms ease, color 140ms ease",
                  }}
                >
                  {btPending ? (
                    <Loader2 size={11} className="spin-anim" />
                  ) : (
                    <Bluetooth size={11.5} />
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => setSubmenu("bluetooth")}
                  title={
                    btConnectedDevices.length > 0
                      ? `Bluetooth: ${btConnectedDevices.map((d) => d.name).join(", ")}`
                      : t("control.btOpen")
                  }
                  style={{
                    flex: 1,
                    minWidth: 0,
                    border: "none",
                    background: "transparent",
                    color: "inherit",
                    fontFamily: "inherit",
                    padding: 0,
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 2,
                    textAlign: "left",
                  }}
                >
                  <span
                    style={{
                      fontSize: 10.6,
                      fontWeight: 650,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    Bluetooth
                  </span>
                  <ChevronRight size={11} opacity={0.5} style={{ flexShrink: 0 }} />
                </button>
              </div>

              <button
                type="button"
                onClick={() => setSubmenu("bluetooth")}
                title={
                  btConnectedDevices.length > 0
                    ? btConnectedDevices.map((d) => d.name).join(", ")
                    : btSubtitle
                }
                style={{
                  width: "100%",
                  border: "none",
                  background: "transparent",
                  fontFamily: "inherit",
                  padding: "0 0 0 1px",
                  cursor: "pointer",
                  textAlign: "left",
                  fontSize: 9.5,
                  color:
                    btConnectedDevices.length > 0
                      ? "#bfdbfe"
                      : "var(--text-secondary)",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  display: "block",
                }}
              >
                {btSubtitle}
              </button>
            </div>
          </div>

          {/* Abajo: 3×2 acciones rápidas (Captura, Silenciar, Ahorro, No Molestar, Micrófono, Audio) */}
          <div
            style={{
              height: 62,
              display: "grid",
              gridTemplateColumns: "repeat(3, 1fr)",
              gridTemplateRows: "repeat(2, 1fr)",
              gap: 4,
              flexShrink: 0,
            }}
          >
            <button
              type="button"
              className="cc-tile-btn"
              onClick={() => {
                void handleScreenshot();
              }}
              style={{
                padding: "0 4px",
                borderRadius: 10,
                flexDirection: "row",
                justifyContent: "center",
                gap: 3.5,
                fontSize: 9.2,
                fontWeight: 620,
                minWidth: 0,
              }}
              title={t("control.tile.screenshotTooltip")}
            >
              <Camera size={11.5} style={{ flexShrink: 0 }} />
              <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {t("control.tile.screenshot")}
              </span>
            </button>

            <button
              type="button"
              className={`cc-tile-btn ${audio.muted ? "active" : ""}`}
              onClick={toggleMute}
              style={{
                padding: "0 4px",
                borderRadius: 10,
                flexDirection: "row",
                justifyContent: "center",
                gap: 3.5,
                fontSize: 9.2,
                fontWeight: 620,
                minWidth: 0,
              }}
              aria-pressed={audio.muted}
              title={audio.muted ? t("control.tile.unmuteTooltip") : t("control.tile.muteTooltip")}
            >
              {audio.muted ? (
                <VolumeX size={11.5} style={{ flexShrink: 0 }} />
              ) : (
                <Volume2 size={11.5} style={{ flexShrink: 0 }} />
              )}
              <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {t("control.tile.mute")}
              </span>
            </button>

            <button
              type="button"
              className={`cc-tile-btn ${energySaverOn ? "active" : ""}`}
              onClick={() => {
                void toggleEnergySaver();
              }}
              disabled={energyBusy}
              style={{
                padding: "0 4px",
                borderRadius: 10,
                flexDirection: "row",
                justifyContent: "center",
                gap: 3.5,
                fontSize: 9.2,
                fontWeight: 620,
                minWidth: 0,
                background: energySaverOn ? "rgba(52, 211, 153, 0.88)" : undefined,
                borderColor: energySaverOn ? "rgba(110, 231, 183, 0.9)" : undefined,
                color: energySaverOn ? "#062118" : undefined,
              }}
              aria-pressed={energySaverOn}
              title={energySaverOn ? t("control.tile.saverOffTooltip") : t("control.tile.saverOnTooltip")}
            >
              <Leaf size={11.5} style={{ flexShrink: 0 }} />
              <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {t("control.tile.saver")}
              </span>
            </button>

            <button
              type="button"
              className={`cc-tile-btn ${dndEnabled ? "active" : ""}`}
              onClick={handleToggleDndClick}
              style={{
                padding: "0 4px",
                borderRadius: 10,
                flexDirection: "row",
                justifyContent: "center",
                gap: 3.5,
                fontSize: 9,
                fontWeight: 620,
                minWidth: 0,
                background: dndEnabled ? "rgba(139, 92, 246, 0.38)" : undefined,
                borderColor: dndEnabled ? "rgba(167, 139, 250, 0.65)" : undefined,
                color: dndEnabled ? "#ede9fe" : undefined,
              }}
              aria-pressed={dndEnabled}
              title={dndEnabled ? t("control.tile.dndOffTooltip") : t("control.tile.dndOnTooltip")}
            >
              <Moon size={11} style={{ flexShrink: 0 }} />
              <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {t("control.tile.dnd")}
              </span>
            </button>

            <button
              type="button"
              className={`cc-tile-btn ${micMuted ? "active" : ""}`}
              onClick={handleToggleMicClick}
              style={{
                padding: "0 4px",
                borderRadius: 10,
                flexDirection: "row",
                justifyContent: "center",
                gap: 3.5,
                fontSize: 9,
                fontWeight: 620,
                minWidth: 0,
                background: micMuted ? "rgba(239, 68, 68, 0.32)" : undefined,
                borderColor: micMuted ? "rgba(248, 113, 113, 0.55)" : undefined,
                color: micMuted ? "#fecaca" : undefined,
              }}
              aria-pressed={micMuted}
              title={micMuted ? t("control.tile.micOnTooltip") : t("control.tile.micOffTooltip")}
            >
              {micMuted ? (
                <MicOff size={11} style={{ flexShrink: 0 }} />
              ) : (
                <Mic size={11} style={{ flexShrink: 0 }} />
              )}
              <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {t("control.tile.mic")}
              </span>
            </button>

            <button
              type="button"
              className="cc-tile-btn"
              onClick={() => setSubmenu("audio")}
              style={{
                padding: "0 4px",
                borderRadius: 10,
                flexDirection: "row",
                justifyContent: "center",
                gap: 3.5,
                fontSize: 9.2,
                fontWeight: 620,
                minWidth: 0,
              }}
              title={t("control.tile.audioTooltip")}
            >
              <Headphones size={11.5} style={{ flexShrink: 0 }} />
              <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {t("control.tile.audio")}
              </span>
            </button>
          </div>
        </div>

        {/* Derecha: Mini Reproductor igual al del Centro de Control del Dock */}
        <div
          className="cc-card notch-media-card"
          onMouseEnter={() => setMediaHovered(true)}
          onMouseLeave={() => setMediaHovered(false)}
          style={{
            position: "relative",
            overflow: "hidden",
            padding: "9px 11px",
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            minWidth: 0,
            minHeight: 0,
          }}
        >
          {prevThumb && (
            <div
              className={isMediaPlaying ? "media-ambient-breathe" : undefined}
              style={{
                position: "absolute",
                inset: -14,
                backgroundImage: `url("${prevThumb}")`,
                backgroundSize: "cover",
                backgroundPosition: "center",
                filter: "blur(20px) saturate(1.4)",
                opacity: artBgOpacity,
                transition: "opacity 260ms ease",
                pointerEvents: "none",
              }}
            />
          )}
          {validThumb && (
            <div
              key={validThumb}
              className={[
                prevThumb ? "media-art-swap" : "",
                isMediaPlaying ? "media-ambient-breathe" : "",
              ]
                .filter(Boolean)
                .join(" ") || undefined}
              style={{
                position: "absolute",
                inset: -14,
                backgroundImage: `url("${validThumb}")`,
                backgroundSize: "cover",
                backgroundPosition: "center",
                filter: "blur(20px) saturate(1.4)",
                opacity: artBgOpacity,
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
              gap: showTimeline ? 8 : 10,
              minWidth: 0,
              transition: "gap 260ms var(--ease-spring)",
            }}
          >
            <button
              type="button"
              disabled={!media.hasSession}
              aria-label={
                media.hasSession
                  ? media.sourceApp
                    ? t("media.openAppTooltip", { app: media.sourceApp })
                    : t("media.openPlayerTooltip")
                  : undefined
              }
              title={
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
              style={{
                appearance: "none",
                padding: 0,
                position: "relative",
                width: showTimeline ? 32 : 54,
                height: showTimeline ? 32 : 54,
                borderRadius: showTimeline ? 9 : 13,
                overflow: "hidden",
                background: "rgba(255,255,255,0.12)",
                border: "1px solid rgba(255,255,255,0.16)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
                cursor: media.hasSession ? "pointer" : "default",
                transform: isMediaPlaying ? "scale(1.03)" : "scale(0.98)",
                boxShadow: isMediaPlaying
                  ? "0 8px 20px rgba(0, 0, 0, 0.42), 0 0 0 1px rgba(255,255,255,0.16)"
                  : "0 4px 12px rgba(0, 0, 0, 0.24)",
                transition:
                  "width 280ms var(--ease-spring), height 280ms var(--ease-spring), border-radius 240ms ease, transform 260ms var(--ease-spring), box-shadow 260ms ease",
              }}
              onMouseEnter={(e) => {
                if (media.hasSession) {
                  e.currentTarget.style.transform = "scale(1.07)";
                }
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.transform = isMediaPlaying ? "scale(1.03)" : "scale(0.98)";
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
                  alt=""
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
                !prevThumb && (
                  <Music2
                    size={showTimeline ? 15 : 22}
                    color="rgba(255,255,255,0.85)"
                    className={!media.hasSession ? "media-idle-float" : undefined}
                  />
                )
              )}
            </button>
            <div
              key={trackSwapSeq}
              className={trackSwapSeq > 0 ? "media-track-swap" : undefined}
              style={{
                minWidth: 0,
                flex: 1,
                ["--swap-dir" as string]: trackSwapDir,
              }}
            >
              <div
                style={{
                  fontSize: showTimeline ? 11.5 : 12.5,
                  fontWeight: 650,
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  transition: "font-size 220ms ease",
                }}
              >
                {displayTitle}
              </div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  minWidth: 0,
                  marginTop: 1,
                }}
              >
                <span
                  style={{
                    minWidth: 0,
                    flex: 1,
                    fontSize: 10,
                    color: "rgba(255,255,255,0.65)",
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {displayArtist}
                </span>
                {hasRealMedia && (
                  <div
                    className={`eq-bars ${media.isPlaying ? "" : "paused"}`}
                    style={{ height: 10, flexShrink: 0 }}
                  >
                    {(miniEqHeights ?? [null, null, null, null]).map((h, i) => (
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
                )}
              </div>
            </div>
          </div>

          {/* Línea de tiempo interactiva (visible al pasar el cursor) */}
          <div
            style={{
              position: "relative",
              zIndex: 1,
              display: "flex",
              flexDirection: "column",
              gap: 1,
              maxHeight: showTimeline ? 28 : 0,
              opacity: showTimeline ? (media.hasSession ? 1 : 0.45) : 0,
              transform: showTimeline ? "translateY(0) scaleY(1)" : "translateY(5px) scaleY(0.85)",
              transformOrigin: "center bottom",
              overflow: "hidden",
              pointerEvents: showTimeline ? "auto" : "none",
              transition:
                "max-height 260ms var(--ease-fluid), opacity 200ms ease, transform 260ms var(--ease-spring)",
            }}
          >
            <div
              ref={seekBarRef}
              role="slider"
              tabIndex={media.hasSession && mediaDuration > 0 ? 0 : -1}
              aria-label={t("media.seekAria")}
              aria-valuemin={0}
              aria-valuemax={Math.round(mediaDuration)}
              aria-valuenow={Math.round(effectiveMediaPos)}
              aria-disabled={!media.hasSession || !media.canSeek || mediaDuration <= 0}
              onMouseEnter={() => setHoverSeekBar(true)}
              onMouseLeave={() => setHoverSeekBar(false)}
              onKeyDown={(e) => {
                if (!media.hasSession || mediaDuration <= 0) return;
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
                  onSeek?.(Math.max(0, effectiveMediaPos - (e.shiftKey ? 15 : 5)));
                } else if (e.key === "ArrowRight") {
                  e.preventDefault();
                  onSeek?.(Math.min(mediaDuration, effectiveMediaPos + (e.shiftKey ? 15 : 5)));
                } else if (e.key === "Home") {
                  e.preventDefault();
                  onSeek?.(0);
                } else if (e.key === "End") {
                  e.preventDefault();
                  onSeek?.(mediaDuration);
                }
              }}
              title={
                !media.hasSession
                  ? t("control.noActiveMedia")
                  : media.canSeek
                  ? t("media.seekTooltip")
                  : t("media.seekUnsupportedShort", {
                      source: media.sourceApp || t("media.thisPlayer"),
                    })
              }
              onPointerDown={(e) => {
                if (!media.hasSession || mediaDuration <= 0) return;
                if (!media.canSeek) {
                  onUnsupportedSeek?.();
                  return;
                }
                e.currentTarget.setPointerCapture(e.pointerId);
                const pct = pctFromSeekClientX(e.clientX);
                draggingSeekRef.current = true;
                setSeekDragPct(pct);
                emitScrubbingState();
              }}
              onPointerMove={(e) => {
                if (!draggingSeekRef.current) return;
                const pct = pctFromSeekClientX(e.clientX);
                setSeekDragPct(pct);
              }}
              onPointerUp={(e) => {
                if (!draggingSeekRef.current) return;
                if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                }
                const pct = pctFromSeekClientX(e.clientX);
                draggingSeekRef.current = false;
                setSeekDragPct(null);
                emitScrubbingState();
                onSeek?.(pct * mediaDuration);
              }}
              onPointerCancel={() => {
                if (!draggingSeekRef.current) return;
                draggingSeekRef.current = false;
                setSeekDragPct(null);
                emitScrubbingState();
              }}
              style={{
                position: "relative",
                height: 14,
                display: "flex",
                alignItems: "center",
                cursor:
                  media.hasSession && mediaDuration > 0
                    ? media.canSeek
                      ? "pointer"
                      : "not-allowed"
                    : "default",
                touchAction: "none",
              }}
            >
              <div
                style={{
                  position: "relative",
                  width: "100%",
                  height: hoverSeekBar || seekDragPct !== null ? 5 : 4,
                  borderRadius: 999,
                  background: "rgba(255, 255, 255, 0.16)",
                  transition: "height 120ms ease",
                }}
              >
                <div
                  style={{
                    width: `${mediaProgressPct}%`,
                    height: "100%",
                    borderRadius: 999,
                    background:
                      hoverSeekBar || seekDragPct !== null
                        ? "var(--accent)"
                        : "rgba(255, 255, 255, 0.9)",
                    transition:
                      seekDragPct !== null
                        ? "none"
                        : "width 140ms linear, background 120ms ease",
                  }}
                />
                {media.hasSession && media.canSeek && (hoverSeekBar || seekDragPct !== null) && (
                  <div
                    className="media-scrubber-knob-pop"
                    style={{
                      position: "absolute",
                      left: `${mediaProgressPct}%`,
                      top: "50%",
                      width: 10,
                      height: 10,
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
                fontSize: 9.5,
                lineHeight: 1.1,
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
                  <span>{formatDuration(effectiveMediaPos)}</span>
                  <span>
                    {mediaDuration > 0
                      ? `-${formatDuration(Math.max(0, mediaDuration - effectiveMediaPos))}`
                      : "--:--"}
                  </span>
                </>
              )}
            </div>
          </div>

          <div
            style={{
              position: "relative",
              zIndex: 1,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-around",
              paddingTop: 0,
            }}
          >
            <button
              type="button"
              className="media-btn"
              disabled={!media.hasSession}
              title={t("control.prevTrack")}
              aria-label={t("control.prevTrack")}
              style={{
                width: showTimeline ? 26 : 30,
                height: showTimeline ? 26 : 30,
                transition:
                  "width 240ms var(--ease-spring), height 240ms var(--ease-spring), box-shadow 220ms ease, background 200ms ease, transform 180ms var(--ease-spring)",
              }}
              onClick={() => {
                setPrevBtnPulse((n) => n + 1);
                onMediaPrev();
              }}
            >
              <SkipBack
                key={`prev-${prevBtnPulse}`}
                className={prevBtnPulse > 0 ? "media-nudge-left" : undefined}
                size={showTimeline ? 13 : 14}
                fill="currentColor"
              />
            </button>
            <button
              type="button"
              className="media-btn"
              disabled={!media.hasSession}
              title={media.isPlaying ? t("control.pause") : t("control.play")}
              aria-label={media.isPlaying ? t("control.pause") : t("control.play")}
              style={{
                width: showTimeline ? 30 : 34,
                height: showTimeline ? 30 : 34,
                background: isMediaPlaying
                  ? "rgba(255,255,255,0.2)"
                  : media.hasSession
                  ? "rgba(255,255,255,0.14)"
                  : "transparent",
                border: isMediaPlaying
                  ? "1px solid var(--accent-border)"
                  : "1px solid transparent",
                boxShadow: isMediaPlaying ? "0 0 14px var(--accent-glow)" : "none",
                transition:
                  "width 240ms var(--ease-spring), height 240ms var(--ease-spring), box-shadow 240ms ease, background 200ms ease, border-color 220ms ease, transform 180ms var(--ease-spring)",
              }}
              onClick={onMediaPlayPause}
            >
              <span
                key={media.isPlaying ? "pause" : "play"}
                className="media-icon-pop"
                style={{ display: "inline-flex" }}
              >
                {media.isPlaying ? (
                  <Pause size={showTimeline ? 14 : 15} fill="currentColor" />
                ) : (
                  <Play size={showTimeline ? 14 : 15} fill="currentColor" style={{ marginLeft: 1 }} />
                )}
              </span>
            </button>
            <button
              type="button"
              className="media-btn"
              disabled={!media.hasSession}
              title={t("control.nextTrack")}
              aria-label={t("control.nextTrack")}
              style={{
                width: showTimeline ? 26 : 30,
                height: showTimeline ? 26 : 30,
                transition:
                  "width 240ms var(--ease-spring), height 240ms var(--ease-spring), box-shadow 220ms ease, background 200ms ease, transform 180ms var(--ease-spring)",
              }}
              onClick={() => {
                setNextBtnPulse((n) => n + 1);
                onMediaNext();
              }}
            >
              <SkipForward
                key={`next-${nextBtnPulse}`}
                className={nextBtnPulse > 0 ? "media-nudge-right" : undefined}
                size={showTimeline ? 13 : 14}
                fill="currentColor"
              />
            </button>
          </div>
        </div>
      </div>

      {/* Fila 2 (44px): Sliders de Brillo y Volumen lado a lado */}
      <div
        style={{
          height: 44,
          flexShrink: 0,
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          gap: 8,
        }}
      >
        <HorizontalGlassSlider
          label={t("control.brightness")}
          value={brightness.level}
          disabled={!brightness.supported}
          mutedLabel={t("control.muted")}
          muteTooltip={t("control.muteToggle", { label: t("control.brightness") })}
          icon={({ value: v, isDragging }) => (
            <AnimatedSunIcon value={v} active={isDragging} size={14} />
          )}
          onChange={handleBrightnessChange}
          onDragStateChange={(d) => handleDragChange("brightness", d)}
        />

        <HorizontalGlassSlider
          label={t("control.volume")}
          value={volumePct}
          muted={audio.muted}
          mutedLabel={t("control.muted")}
          muteTooltip={t("control.muteToggle", { label: t("control.volume") })}
          icon={({ value: v, muted: m, isDragging }) => (
            <AnimatedVolumeIcon value={v} muted={m} active={isDragging} size={14} />
          )}
          onChange={handleVolumeChange}
          onDragStateChange={(d) => handleDragChange("audio", d)}
          onIconClick={toggleMute}
        />
      </div>

      {/* Fila 3 (39px): Barra de 5 acciones de energía con confirmación inline de 3s */}
      {confirmPower ? (
        <div
          className="cc-card"
          style={{
            height: 39,
            flexShrink: 0,
            padding: "0 10px",
            borderRadius: 12,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            background: "rgba(239, 68, 68, 0.14)",
            borderColor: "rgba(248, 113, 113, 0.42)",
          }}
        >
          <span style={{ fontSize: 11, fontWeight: 600, color: "#fee2e2" }}>
            {t("control.confirmPrompt", {
              action: t(
                confirmPower === "signout"
                  ? "control.confirmAction.signout"
                  : confirmPower === "restart"
                  ? "control.confirmAction.restart"
                  : "control.confirmAction.shutdown"
              ),
            })}
          </span>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className="shelf-seg-btn"
              onClick={() => {
                clearConfirmTimer();
                setConfirmPower(null);
              }}
            >
              {t("control.cancel")}
            </button>
            <button
              type="button"
              className="shelf-seg-btn active"
              style={{
                background: "rgba(239, 68, 68, 0.42)",
                borderColor: "rgba(248, 113, 113, 0.65)",
                color: "#ffffff",
              }}
              onClick={() => {
                const action = confirmPower;
                clearConfirmTimer();
                setConfirmPower(null);
                void invoke("trigger_power_action", { action }).catch(() => {});
                onCloseNotch();
              }}
            >
              {t("control.confirm")}
            </button>
          </div>
        </div>
      ) : (
        <div
          style={{
            height: 39,
            flexShrink: 0,
            display: "grid",
            gridTemplateColumns: "repeat(5, 1fr)",
            gap: 6,
          }}
        >
          <button
            type="button"
            className="cc-power-btn"
            style={{ height: 39, padding: "3px 2px", borderRadius: 11, gap: 2, fontSize: 9.5 }}
            onClick={() => {
              void invoke("trigger_power_action", { action: "lock" }).catch(() => {});
              onCloseNotch();
            }}
          >
            <Lock size={12} />
            <span>{t("control.power.lock")}</span>
          </button>
          <button
            type="button"
            className="cc-power-btn"
            style={{ height: 39, padding: "3px 2px", borderRadius: 11, gap: 2, fontSize: 9.5 }}
            onClick={() => {
              void invoke("trigger_power_action", { action: "sleep" }).catch(() => {});
              onCloseNotch();
            }}
          >
            <Moon size={12} />
            <span>{t("control.power.sleep")}</span>
          </button>
          <button
            type="button"
            className="cc-power-btn"
            style={{ height: 39, padding: "3px 2px", borderRadius: 11, gap: 2, fontSize: 9.5 }}
            onClick={() => requestPowerConfirm("signout")}
          >
            <LogOut size={12} />
            <span>{t("control.power.signout")}</span>
          </button>
          <button
            type="button"
            className="cc-power-btn"
            style={{ height: 39, padding: "3px 2px", borderRadius: 11, gap: 2, fontSize: 9.5 }}
            onClick={() => requestPowerConfirm("restart")}
          >
            <RotateCcw size={12} />
            <span>{t("control.power.restart")}</span>
          </button>
          <button
            type="button"
            className="cc-power-btn"
            style={{ height: 39, padding: "3px 2px", borderRadius: 11, gap: 2, fontSize: 9.5 }}
            onClick={() => requestPowerConfirm("shutdown")}
          >
            <Power size={12} />
            <span>{t("control.power.shutdown")}</span>
          </button>
        </div>
      )}
    </div>
  );
}
