import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SOUND_VOLUME,
  NOTIF_SOUND_COOLDOWN_MS,
  clampSoundVolume,
  computeGlassToneParams,
  computeLiveToneVoices,
  playLiveActivitySound,
  playNotifSound,
  previewNotifSound,
  resetSoundCooldownsForTests,
  shouldPlaySound,
} from "./soundEngine";

const originalWindow = globalThis.window;

function installMockAudioContext() {
  const createdOscillators: Array<{ type: OscillatorType; startedAt: number; stoppedAt: number }> = [];
  let ctorCalls = 0;

  class MockAudioContext {
    currentTime = 1.0;
    state: AudioContextState = "running";
    destination = {};

    constructor() {
      ctorCalls += 1;
    }

    resume() {
      return Promise.resolve();
    }

    createOscillator() {
      const osc = {
        type: "sine" as OscillatorType,
        frequency: {
          setValueAtTime: vi.fn(),
          exponentialRampToValueAtTime: vi.fn(),
        },
        connect: vi.fn(),
        start: (t: number) => {
          createdOscillators.push({ type: osc.type, startedAt: t, stoppedAt: 0 });
        },
        stop: (t: number) => {
          const last = createdOscillators[createdOscillators.length - 1];
          if (last) last.stoppedAt = t;
        },
      };
      return osc;
    }

    createGain() {
      return {
        gain: {
          setValueAtTime: vi.fn(),
          exponentialRampToValueAtTime: vi.fn(),
        },
        connect: vi.fn(),
      };
    }
  }

  globalThis.window = { AudioContext: MockAudioContext } as unknown as Window & typeof globalThis;
  return {
    createdOscillators,
    getCtorCalls: () => ctorCalls,
  };
}

afterEach(() => {
  resetSoundCooldownsForTests();
  if (originalWindow === undefined) {
    delete (globalThis as { window?: Window }).window;
  } else {
    globalThis.window = originalWindow;
  }
});

describe("soundEngine", () => {
  it("clamps volume cleanly and guards non-finite inputs", () => {
    expect(clampSoundVolume(-0.4)).toBe(0);
    expect(clampSoundVolume(1.8)).toBe(1);
    expect(clampSoundVolume(0.42)).toBeCloseTo(0.42);
    expect(clampSoundVolume(Number.NaN)).toBe(DEFAULT_SOUND_VOLUME);
    expect(clampSoundVolume(Number.POSITIVE_INFINITY)).toBe(DEFAULT_SOUND_VOLUME);
  });

  it("enforces DND, zero volume, and anti-burst cooldown while allowing forcePreview", () => {
    expect(
      shouldPlaySound({
        enabled: true,
        dndEnabled: true,
        volume: 0.65,
        nowMs: 1000,
        lastPlayedMs: 0,
        cooldownMs: NOTIF_SOUND_COOLDOWN_MS,
      })
    ).toBe(false);

    expect(
      shouldPlaySound({
        enabled: true,
        dndEnabled: true,
        forcePreview: true,
        volume: 0.65,
        nowMs: 1000,
        lastPlayedMs: 990,
        cooldownMs: NOTIF_SOUND_COOLDOWN_MS,
      })
    ).toBe(true);

    expect(
      shouldPlaySound({
        enabled: true,
        dndEnabled: false,
        volume: 0,
        nowMs: 1000,
        lastPlayedMs: 0,
        cooldownMs: NOTIF_SOUND_COOLDOWN_MS,
      })
    ).toBe(false);

    expect(
      shouldPlaySound({
        enabled: true,
        dndEnabled: false,
        volume: 0.5,
        nowMs: 1200,
        lastPlayedMs: 1000,
        cooldownMs: NOTIF_SOUND_COOLDOWN_MS,
      })
    ).toBe(false);

    expect(
      shouldPlaySound({
        enabled: true,
        dndEnabled: false,
        volume: 0.5,
        nowMs: 1450,
        lastPlayedMs: 1000,
        cooldownMs: NOTIF_SOUND_COOLDOWN_MS,
      })
    ).toBe(true);
  });

  it("computes valid oscillator specs for all 4 Glass Foley presets and live events", () => {
    for (const preset of ["liquid-drop", "crystal-chime", "soft-bubble", "glass-tap"] as const) {
      const spec = computeGlassToneParams(preset, 0.7);
      expect(spec.preset).toBe(preset);
      expect(spec.voices.length).toBeGreaterThanOrEqual(2);
      for (const v of spec.voices) {
        expect(v.startFreq).toBeGreaterThan(40);
        expect(v.endFreq).toBeGreaterThan(40);
        expect(v.gain).toBeGreaterThan(0);
        expect(v.durationSec).toBeGreaterThan(0.02);
      }
    }
    expect(computeLiveToneVoices("bt-connect", 0.5)[0].endFreq).toBeGreaterThan(
      computeLiveToneVoices("bt-connect", 0.5)[0].startFreq
    );
    expect(computeLiveToneVoices("usb-disconnect", 0.5)[0].endFreq).toBeLessThan(
      computeLiveToneVoices("usb-disconnect", 0.5)[0].startFreq
    );
    expect(computeLiveToneVoices("agent-done", 0.5).length).toBe(3);
  });

  it("does not initialize AudioContext when preset is off and respects cooldown on play", () => {
    const mock = installMockAudioContext();
    expect(playNotifSound("off", { volume: 0.8, dndEnabled: false, nowMs: 1000 })).toBe(false);
    expect(mock.getCtorCalls()).toBe(0);

    expect(playNotifSound("liquid-drop", { volume: 0.8, dndEnabled: true, nowMs: 1000 })).toBe(false);
    expect(mock.getCtorCalls()).toBe(0);

    expect(playNotifSound("liquid-drop", { volume: 0.8, dndEnabled: false, nowMs: 1000 })).toBe(true);
    expect(mock.getCtorCalls()).toBe(1);
    const firstCount = mock.createdOscillators.length;
    expect(firstCount).toBe(3);

    // Within 400ms cooldown -> blocked
    expect(playNotifSound("crystal-chime", { volume: 0.8, dndEnabled: false, nowMs: 1200 })).toBe(false);
    expect(mock.createdOscillators.length).toBe(firstCount);

    // Preview bypasses cooldown and DND
    expect(previewNotifSound("glass-tap", 0.7)).toBe(true);
    expect(mock.createdOscillators.length).toBe(firstCount + 3);

    // After cooldown -> plays again
    expect(playNotifSound("soft-bubble", { volume: 0.6, dndEnabled: false, nowMs: 1500 })).toBe(true);
    expect(mock.createdOscillators.length).toBe(firstCount + 5);

    // Live activity sound works when enabled and skips when disabled
    expect(playLiveActivitySound("agent-done", { enabled: false, volume: 0.7, dndEnabled: false, nowMs: 2000 })).toBe(false);
    expect(playLiveActivitySound("agent-done", { enabled: true, volume: 0.7, dndEnabled: false, nowMs: 2000 })).toBe(true);
    expect(mock.createdOscillators.length).toBe(firstCount + 8);
  });
});
