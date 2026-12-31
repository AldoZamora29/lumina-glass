import { describe, expect, it } from "vitest";
import { computeInlineLiveCapsule, resolveBluetoothVisualKind } from "./btVisuals";

describe("resolveBluetoothVisualKind", () => {
  it("classifies earbuds, headphones, speakers, and peripherals accurately", () => {
    expect(resolveBluetoothVisualKind("realme Buds Air 5 Pro", "Audio", true)).toBe("earbuds");
    expect(resolveBluetoothVisualKind("AirPods Pro", "Communication.Headset.Bluetooth", true)).toBe("earbuds");
    expect(resolveBluetoothVisualKind("Sony WH-1000XM5", "Audio.Headphones", true)).toBe("headphones");
    expect(resolveBluetoothVisualKind("AirPods Max", "Audio.Headphones", true)).toBe("headphones");
    expect(resolveBluetoothVisualKind("Echo Dot-89K", "Audio", true)).toBe("speaker");
    expect(resolveBluetoothVisualKind("MX Master 3S", "Input.Mouse", false)).toBe("mouse");
    expect(resolveBluetoothVisualKind("Keychron K2", "Input.Keyboard", false)).toBe("keyboard");
    expect(resolveBluetoothVisualKind("Xbox Wireless Controller", "", false)).toBe("gamepad");
    expect(resolveBluetoothVisualKind("Unknown Audio Device", "", true)).toBe("earbuds");
  });
});

describe("computeInlineLiveCapsule", () => {
  it("sizes earbuds live activity wide enough for PNG + device battery + case battery", () => {
    const cap = computeInlineLiveCapsule(
      {
        key: "bt-1",
        kind: "bluetooth",
        createdAt: 0,
        durationMs: 4200,
        payload: {
          id: "bt-1",
          name: "realme Buds Air 5 Pro",
          category: "Audio",
          connected: true,
          batteryPct: 40,
          caseBatteryPct: 80,
          isAudio: true,
        },
      },
      true,
      8
    );
    expect(cap.w).toBeGreaterThanOrEqual(400);
    expect(cap.y).toBe(0);
    expect(cap.f).toBeGreaterThan(0);
  });

  it("floats island mode using compactY without top fillets", () => {
    const cap = computeInlineLiveCapsule(
      {
        key: "vd-1",
        kind: "virtual-desktop",
        createdAt: 0,
        durationMs: 2600,
        payload: {
          currentIndex: 2,
          totalCount: 4,
          currentName: "",
          available: true,
        },
      },
      false,
      10
    );
    expect(cap.y).toBe(10);
    expect(cap.f).toBe(0);
  });

  it("sizes inline notification capsule generously for icon, title, and body", () => {
    const cap = computeInlineLiveCapsule(
      {
        key: "notif-1",
        kind: "notification",
        createdAt: 0,
        durationMs: 5000,
        payload: {
          id: 1,
          appName: "WhatsApp",
          aumid: "WhatsApp",
          title: "Nuevo mensaje",
          body: "Hola!",
          timestampMs: 1,
        },
      },
      true,
      6
    );
    expect(cap.w).toBe(404);
    expect(cap.h).toBe(62);
    expect(cap.y).toBe(0);
    expect(cap.f).toBe(14);
  });
});
