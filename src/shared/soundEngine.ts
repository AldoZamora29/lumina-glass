import type { NotifSoundPreset } from "./settings";

export type ActiveNotifSoundPreset = Exclude<NotifSoundPreset, "off">;
export type LiveActivitySoundKind =
  | "bt-connect"
  | "bt-disconnect"
  | "usb-connect"
  | "usb-disconnect"
  | "agent-done";

export const NOTIF_SOUND_COOLDOWN_MS = 400;
export const LIVE_SOUND_COOLDOWN_MS = 350;
export const DEFAULT_SOUND_VOLUME = 0.65;

export interface ShouldPlaySoundInput {
  enabled: boolean;
  dndEnabled: boolean;
  forcePreview?: boolean;
  volume: number;
  nowMs: number;
  lastPlayedMs: number;
  cooldownMs: number;
}

export interface ToneVoice {
  type: OscillatorType;
  startOffsetSec: number;
  attackSec: number;
  durationSec: number;
  startFreq: number;
  peakFreq?: number;
  peakOffsetSec?: number;
  endFreq: number;
  gain: number;
}

export interface GlassToneSpec {
  preset: ActiveNotifSoundPreset;
  voices: ToneVoice[];
}

export function clampSoundVolume(volume: number): number {
  if (!Number.isFinite(volume)) return DEFAULT_SOUND_VOLUME;
  return Math.max(0, Math.min(1, volume));
}

export function shouldPlaySound(input: ShouldPlaySoundInput): boolean {
  if (!input.enabled) return false;
  const force = Boolean(input.forcePreview);
  if (input.dndEnabled && !force) return false;
  const vol = clampSoundVolume(input.volume);
  if (vol <= 0.001) return false;
  if (!force && input.lastPlayedMs > 0 && input.nowMs - input.lastPlayedMs < input.cooldownMs) {
    return false;
  }
  return true;
}

export function computeGlassToneParams(
  preset: ActiveNotifSoundPreset,
  volume: number
): GlassToneSpec {
  const v = clampSoundVolume(volume);
  switch (preset) {
    case "liquid-drop":
      return {
        preset,
        voices: [
          {
            type: "sine",
            startOffsetSec: 0,
            attackSec: 0.008,
            durationSec: 0.14,
            startFreq: 420,
            peakFreq: 940,
            peakOffsetSec: 0.055,
            endFreq: 760,
            gain: 0.24 * v,
          },
          {
            type: "triangle",
            startOffsetSec: 0.012,
            attackSec: 0.006,
            durationSec: 0.16,
            startFreq: 1980,
            endFreq: 1620,
            gain: 0.09 * v,
          },
          {
            type: "sine",
            startOffsetSec: 0,
            attackSec: 0.004,
            durationSec: 0.045,
            startFreq: 210,
            endFreq: 140,
            gain: 0.11 * v,
          },
        ],
      };
    case "crystal-chime":
      return {
        preset,
        voices: [
          {
            type: "sine",
            startOffsetSec: 0,
            attackSec: 0.008,
            durationSec: 0.3,
            startFreq: 1174.66,
            endFreq: 1174.66,
            gain: 0.16 * v,
          },
          {
            type: "sine",
            startOffsetSec: 0.075,
            attackSec: 0.008,
            durationSec: 0.32,
            startFreq: 1760,
            endFreq: 1760,
            gain: 0.15 * v,
          },
          {
            type: "triangle",
            startOffsetSec: 0.08,
            attackSec: 0.01,
            durationSec: 0.28,
            startFreq: 2637,
            endFreq: 2620,
            gain: 0.05 * v,
          },
        ],
      };
    case "soft-bubble":
      return {
        preset,
        voices: [
          {
            type: "sine",
            startOffsetSec: 0,
            attackSec: 0.006,
            durationSec: 0.11,
            startFreq: 280,
            peakFreq: 620,
            peakOffsetSec: 0.068,
            endFreq: 540,
            gain: 0.24 * v,
          },
          {
            type: "sine",
            startOffsetSec: 0.008,
            attackSec: 0.008,
            durationSec: 0.095,
            startFreq: 560,
            endFreq: 840,
            gain: 0.06 * v,
          },
        ],
      };
    case "glass-tap":
      return {
        preset,
        voices: [
          {
            type: "sine",
            startOffsetSec: 0,
            attackSec: 0.005,
            durationSec: 0.085,
            startFreq: 1320,
            endFreq: 1290,
            gain: 0.18 * v,
          },
          {
            type: "triangle",
            startOffsetSec: 0,
            attackSec: 0.004,
            durationSec: 0.075,
            startFreq: 2840,
            endFreq: 2760,
            gain: 0.07 * v,
          },
          {
            type: "sine",
            startOffsetSec: 0,
            attackSec: 0.003,
            durationSec: 0.032,
            startFreq: 520,
            endFreq: 390,
            gain: 0.09 * v,
          },
        ],
      };
  }
}

export function computeLiveToneVoices(
  kind: LiveActivitySoundKind,
  volume: number
): ToneVoice[] {
  const v = clampSoundVolume(volume);
  switch (kind) {
    case "bt-connect":
    case "usb-connect":
      return [
        {
          type: "sine",
          startOffsetSec: 0,
          attackSec: 0.008,
          durationSec: 0.12,
          startFreq: 587.33,
          endFreq: 880,
          gain: 0.115 * v,
        },
        {
          type: "triangle",
          startOffsetSec: 0.035,
          attackSec: 0.006,
          durationSec: 0.11,
          startFreq: 1174.66,
          endFreq: 1318.51,
          gain: 0.036 * v,
        },
      ];
    case "bt-disconnect":
    case "usb-disconnect":
      return [
        {
          type: "sine",
          startOffsetSec: 0,
          attackSec: 0.008,
          durationSec: 0.125,
          startFreq: 739.99,
          endFreq: 493.88,
          gain: 0.11 * v,
        },
      ];
    case "agent-done":
      return [
        {
          type: "sine",
          startOffsetSec: 0,
          attackSec: 0.008,
          durationSec: 0.24,
          startFreq: 659.25,
          endFreq: 659.25,
          gain: 0.085 * v,
        },
        {
          type: "sine",
          startOffsetSec: 0.06,
          attackSec: 0.008,
          durationSec: 0.26,
          startFreq: 987.77,
          endFreq: 987.77,
          gain: 0.08 * v,
        },
        {
          type: "sine",
          startOffsetSec: 0.12,
          attackSec: 0.008,
          durationSec: 0.28,
          startFreq: 1318.51,
          endFreq: 1318.51,
          gain: 0.075 * v,
        },
      ];
  }
}

let sharedAudioCtx: AudioContext | null = null;
let lastNotifPlayedMs = 0;
let lastLivePlayedMs = 0;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const AudioCtxCtor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtxCtor) return null;
  if (!sharedAudioCtx) {
    try {
      sharedAudioCtx = new AudioCtxCtor();
    } catch {
      return null;
    }
  }
  if (sharedAudioCtx.state === "suspended") {
    void sharedAudioCtx.resume().catch(() => {});
  }
  return sharedAudioCtx;
}

function scheduleVoices(voices: ToneVoice[]): boolean {
  const ctx = getAudioContext();
  if (!ctx || voices.length === 0) return false;
  const baseTime = ctx.currentTime + 0.005;

  for (const voice of voices) {
    if (voice.gain <= 0.0002) continue;
    const t0 = baseTime + Math.max(0, voice.startOffsetSec);
    const tPeak = t0 + Math.max(0.002, voice.attackSec);
    const tEnd = t0 + Math.max(voice.attackSec + 0.015, voice.durationSec);

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = voice.type;

    const startHz = Math.max(40, voice.startFreq);
    const endHz = Math.max(40, voice.endFreq);
    osc.frequency.setValueAtTime(startHz, t0);
    if (voice.peakFreq !== undefined && voice.peakOffsetSec !== undefined) {
      const tMid = t0 + Math.max(0.005, Math.min(voice.durationSec * 0.85, voice.peakOffsetSec));
      osc.frequency.exponentialRampToValueAtTime(Math.max(40, voice.peakFreq), tMid);
      if (Math.abs(endHz - voice.peakFreq) > 0.5) {
        osc.frequency.exponentialRampToValueAtTime(endHz, tEnd);
      }
    } else if (Math.abs(endHz - startHz) > 0.5) {
      osc.frequency.exponentialRampToValueAtTime(endHz, tEnd);
    }

    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, voice.gain), tPeak);
    gain.gain.exponentialRampToValueAtTime(0.0001, tEnd);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t0);
    osc.stop(tEnd + 0.01);
  }
  return true;
}

export interface PlayNotifSoundOptions {
  volume: number;
  dndEnabled: boolean;
  forcePreview?: boolean;
  nowMs?: number;
}

export function playNotifSound(
  preset: NotifSoundPreset,
  options: PlayNotifSoundOptions
): boolean {
  if (preset === "off") return false;
  const nowMs = options.nowMs ?? (typeof performance !== "undefined" ? performance.now() : Date.now());
  if (
    !shouldPlaySound({
      enabled: true,
      dndEnabled: options.dndEnabled,
      forcePreview: options.forcePreview,
      volume: options.volume,
      nowMs,
      lastPlayedMs: lastNotifPlayedMs,
      cooldownMs: NOTIF_SOUND_COOLDOWN_MS,
    })
  ) {
    return false;
  }
  const spec = computeGlassToneParams(preset, options.volume);
  const played = scheduleVoices(spec.voices);
  if (played && !options.forcePreview) {
    lastNotifPlayedMs = nowMs;
  }
  return played;
}

export function previewNotifSound(preset: NotifSoundPreset, volume: number): boolean {
  if (preset === "off") return false;
  return playNotifSound(preset, {
    volume,
    dndEnabled: false,
    forcePreview: true,
  });
}

export interface PlayLiveSoundOptions {
  enabled: boolean;
  volume: number;
  dndEnabled: boolean;
  nowMs?: number;
}

export function playLiveActivitySound(
  kind: LiveActivitySoundKind,
  options: PlayLiveSoundOptions
): boolean {
  const nowMs = options.nowMs ?? (typeof performance !== "undefined" ? performance.now() : Date.now());
  if (
    !shouldPlaySound({
      enabled: options.enabled,
      dndEnabled: options.dndEnabled,
      volume: options.volume,
      nowMs,
      lastPlayedMs: lastLivePlayedMs,
      cooldownMs: LIVE_SOUND_COOLDOWN_MS,
    })
  ) {
    return false;
  }
  const voices = computeLiveToneVoices(kind, options.volume);
  const played = scheduleVoices(voices);
  if (played) {
    lastLivePlayedMs = nowMs;
  }
  return played;
}

export function resetSoundCooldownsForTests(): void {
  lastNotifPlayedMs = 0;
  lastLivePlayedMs = 0;
  sharedAudioCtx = null;
}
