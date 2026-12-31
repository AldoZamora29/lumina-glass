import type { NotchCapsuleTarget } from "./types";
import type { LiveActivityItem } from "./useNotchLiveActivities";

export type BluetoothVisualKind =
  | "earbuds"
  | "headphones"
  | "speaker"
  | "mouse"
  | "keyboard"
  | "gamepad"
  | "generic";

/**
 * Classifies a Bluetooth device into its visual asset kind using name,
 * Windows AEP category, and audio endpoint status.
 */
export function resolveBluetoothVisualKind(
  name: string,
  category: string,
  isAudio: boolean
): BluetoothVisualKind {
  const n = (name || "").toLowerCase();
  const c = (category || "").toLowerCase();

  if (
    n.includes("mouse") ||
    n.includes("mx master") ||
    n.includes("mx anywhere") ||
    n.includes("ratón") ||
    c.includes("mouse")
  ) {
    return "mouse";
  }
  if (n.includes("keyboard") || n.includes("teclado") || c.includes("keyboard")) {
    return "keyboard";
  }
  if (
    n.includes("xbox") ||
    n.includes("dualsense") ||
    n.includes("dualshock") ||
    n.includes("controller") ||
    n.includes("gamepad") ||
    c.includes("game") ||
    c.includes("control")
  ) {
    return "gamepad";
  }
  if (
    n.includes("echo") ||
    n.includes("speaker") ||
    n.includes("bocina") ||
    n.includes("homepod") ||
    n.includes("soundbar") ||
    n.includes("jbl flip") ||
    n.includes("jbl charge") ||
    n.includes("jbl go") ||
    n.includes("bose soundlink") ||
    n.includes("marshall") ||
    c.includes("speak")
  ) {
    return "speaker";
  }
  if (
    n.includes("wh-") ||
    n.includes("headphone") ||
    n.includes("headset") ||
    n.includes("diadema") ||
    n.includes("qc45") ||
    n.includes("qc35") ||
    n.includes("momentum") ||
    n.includes("airpods max") ||
    n.includes("arctis") ||
    n.includes("hyperx") ||
    n.includes("razer") ||
    c.includes("headphone")
  ) {
    return "headphones";
  }
  if (
    n.includes("buds") ||
    n.includes("airpods") ||
    n.includes("earbud") ||
    n.includes("earphone") ||
    n.includes("freebuds") ||
    n.includes("wf-") ||
    n.includes("pods") ||
    n.includes("tws") ||
    n.includes("in-ear") ||
    n.includes("soundcore liberty") ||
    n.includes("audífono") ||
    c.includes("ear")
  ) {
    return "earbuds";
  }
  if (isAudio || c.includes("audio") || c.includes("headset")) {
    return "earbuds";
  }
  return "generic";
}

export function isBluetoothPngVisual(kind: BluetoothVisualKind): boolean {
  return kind === "earbuds" || kind === "headphones" || kind === "speaker";
}

/**
 * Computes the single morphed Notch capsule target when a Live Activity
 * is shown inline inside the primary Notch pill (no detached capsule below).
 */
export function computeInlineLiveCapsule(
  activity: LiveActivityItem,
  isMacNotch: boolean,
  compactY: number
): NotchCapsuleTarget {
  const y = isMacNotch ? 0 : compactY;
  const f = isMacNotch ? 14 : 0;

  if (activity.kind === "bluetooth") {
    const visual = resolveBluetoothVisualKind(
      activity.payload.name,
      activity.payload.category,
      activity.payload.isAudio
    );
    if (visual === "earbuds") {
      return {
        w: activity.payload.connected ? 408 : 352,
        h: isMacNotch ? 60 : 62,
        r: isMacNotch ? 22 : 24,
        y,
        f,
      };
    }
    if (visual === "headphones" || visual === "speaker") {
      return {
        w: activity.payload.connected ? 378 : 346,
        h: isMacNotch ? 58 : 60,
        r: isMacNotch ? 22 : 24,
        y,
        f,
      };
    }
    return {
      w: 356,
      h: isMacNotch ? 54 : 56,
      r: isMacNotch ? 20 : 22,
      y,
      f: isMacNotch ? 12 : 0,
    };
  }

  if (activity.kind === "usb") {
    return {
      w: activity.payload.action === "connected" ? 426 : 352,
      h: isMacNotch ? 58 : 60,
      r: isMacNotch ? 22 : 24,
      y,
      f,
    };
  }

  if (activity.kind === "notification") {
    return {
      w: 404,
      h: isMacNotch ? 62 : 64,
      r: isMacNotch ? 22 : 24,
      y,
      f,
    };
  }

  if (activity.kind === "ai-agent") {
    return {
      w: 396,
      h: isMacNotch ? 56 : 58,
      r: isMacNotch ? 22 : 24,
      y,
      f,
    };
  }

  return {
    w: 332,
    h: isMacNotch ? 50 : 52,
    r: isMacNotch ? 19 : 21,
    y,
    f: isMacNotch ? 12 : 0,
  };
}
