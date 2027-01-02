import { describe, expect, it } from "vitest";
import { mergeAudioDeviceList, type AudioDeviceItem } from "./AudioDevicesSubmenu";

const makeDev = (
  id: string,
  name: string,
  isDefault: boolean,
  kind: "output" | "input" = "output"
): AudioDeviceItem => ({ id, name, isDefault, kind });

describe("mergeAudioDeviceList", () => {
  it("keeps incoming order when previous list is empty", () => {
    const incoming = [
      makeDev("b", "Headphones", true),
      makeDev("a", "Speakers", false),
    ];
    expect(mergeAudioDeviceList([], incoming)).toEqual(incoming);
  });

  it("preserves existing row order when default device switches", () => {
    const prev = [
      makeDev("spk", "Realtek Speakers", true),
      makeDev("steam-mic", "Steam Streaming Microphone", false),
      makeDev("steam-spk", "Steam Streaming Speakers", false),
    ];
    // Backend re-sorts default device to index 0
    const incoming = [
      makeDev("steam-spk", "Steam Streaming Speakers", true),
      makeDev("spk", "Realtek Speakers", false),
      makeDev("steam-mic", "Steam Streaming Microphone", false),
    ];

    const merged = mergeAudioDeviceList(prev, incoming);
    expect(merged.map((d) => d.id)).toEqual(["spk", "steam-mic", "steam-spk"]);
    expect(merged.find((d) => d.id === "spk")?.isDefault).toBe(false);
    expect(merged.find((d) => d.id === "steam-spk")?.isDefault).toBe(true);
  });

  it("updates metadata, drops unplugged devices, and appends newly connected ones", () => {
    const prev = [
      makeDev("a", "Old Name", true),
      makeDev("b", "Unplugged Headset", false),
      makeDev("c", "Speakers", false),
    ];
    const incoming = [
      makeDev("c", "Speakers", true),
      makeDev("d", "New USB Mic", false, "input"),
      makeDev("a", "Renamed Device", false),
    ];

    const merged = mergeAudioDeviceList(prev, incoming);
    expect(merged.map((d) => d.id)).toEqual(["a", "c", "d"]);
    expect(merged[0].name).toBe("Renamed Device");
    expect(merged[0].isDefault).toBe(false);
    expect(merged[1].isDefault).toBe(true);
    expect(merged[2].name).toBe("New USB Mic");
  });
});
