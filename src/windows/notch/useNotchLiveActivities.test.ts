import { describe, expect, it } from "vitest";
import {
  dequeueNextLiveActivity,
  enqueueLiveActivity,
  formatDriveCapacity,
  type LiveActivityItem,
} from "./useNotchLiveActivities";

const makeVd = (cur: number, total = 3): LiveActivityItem => ({
  key: `vd-${cur}`,
  kind: "virtual-desktop",
  createdAt: cur,
  durationMs: 2600,
  payload: { currentIndex: cur, totalCount: total, currentName: "", available: true },
});

const makeBt = (name: string): LiveActivityItem => ({
  key: `bt-${name}`,
  kind: "bluetooth",
  createdAt: 10,
  durationMs: 4200,
  payload: {
    id: name,
    name,
    category: "audio",
    connected: true,
    batteryPct: 85,
    isAudio: true,
  },
});

const makeUsb = (letter: string): LiveActivityItem => ({
  key: `usb-${letter}`,
  kind: "usb",
  createdAt: 20,
  durationMs: 6500,
  payload: {
    action: "connected",
    drive: {
      letter,
      rootPath: `${letter}:\\`,
      label: "KINGSTON",
      fileSystem: "exFAT",
      totalBytes: 32 * 1024 * 1024 * 1024,
      freeBytes: 12 * 1024 * 1024 * 1024,
    },
  },
});

describe("Notch Live Activities queue & helpers", () => {
  it("preempts lower priority activities and preserves queue order", () => {
    let st = enqueueLiveActivity({ active: null, queue: [] }, makeVd(2));
    expect(st.active?.kind).toBe("virtual-desktop");

    st = enqueueLiveActivity(st, makeBt("AirPods"));
    expect(st.active?.kind).toBe("bluetooth");
    expect(st.queue.map((i) => i.kind)).toEqual(["virtual-desktop"]);

    st = enqueueLiveActivity(st, makeUsb("E"));
    expect(st.active?.kind).toBe("usb");
    expect(st.queue.map((i) => i.kind)).toEqual(["bluetooth", "virtual-desktop"]);

    st = dequeueNextLiveActivity(st);
    expect(st.active?.kind).toBe("bluetooth");
    st = dequeueNextLiveActivity(st);
    expect(st.active?.kind).toBe("virtual-desktop");
    st = dequeueNextLiveActivity(st);
    expect(st.active).toBeNull();
  });

  it("replaces virtual desktop activity in-place when active", () => {
    let st = enqueueLiveActivity({ active: null, queue: [] }, makeVd(2, 4));
    st = enqueueLiveActivity(st, makeVd(3, 4));
    expect(st.active?.kind).toBe("virtual-desktop");
    if (st.active?.kind === "virtual-desktop") {
      expect(st.active.payload.currentIndex).toBe(3);
    }
    expect(st.queue).toHaveLength(0);
  });

  it("updates active Bluetooth activity in-place when delayed battery arrives", () => {
    const first: LiveActivityItem = {
      key: "bt-buds-initial",
      kind: "bluetooth",
      createdAt: 100,
      durationMs: 4200,
      payload: {
        id: "bt-buds",
        name: "realme Buds Air 5 Pro",
        category: "Communication.Headset.Bluetooth",
        connected: true,
        batteryPct: null,
        isAudio: true,
      },
    };
    const update: LiveActivityItem = {
      key: "bt-buds-battery",
      kind: "bluetooth",
      createdAt: 1800,
      durationMs: 4200,
      payload: {
        id: "bt-buds",
        name: "realme Buds Air 5 Pro",
        category: "Communication.Headset.Bluetooth",
        connected: true,
        batteryPct: 40,
        isAudio: true,
      },
    };
    let st = enqueueLiveActivity({ active: null, queue: [] }, first);
    st = enqueueLiveActivity(st, update);
    expect(st.active?.kind).toBe("bluetooth");
    expect(st.active?.key).toBe("bt-buds-initial");
    if (st.active?.kind === "bluetooth") {
      expect(st.active.payload.batteryPct).toBe(40);
    }
    expect(st.queue).toHaveLength(0);
  });

  it("formats removable drive capacities cleanly", () => {
    const gb = 1024 * 1024 * 1024;
    expect(formatDriveCapacity(32 * gb, 12 * gb)).toBe("12 / 32 GB");
    expect(formatDriveCapacity(4 * gb, 1.5 * gb)).toBe("1.5 / 4.0 GB");
    expect(formatDriveCapacity(512 * 1024 * 1024, 128 * 1024 * 1024)).toBe("512 MB");
    expect(formatDriveCapacity(0, 0)).toBe("");
  });

  it("orders notification priority between bluetooth and virtual desktop and replaces in-place", () => {
    const notif1: LiveActivityItem = {
      key: "notif-1",
      kind: "notification",
      createdAt: 1,
      durationMs: 5000,
      payload: {
        id: 1,
        appName: "Discord",
        aumid: "Discord",
        title: "Hey",
        body: "First",
        timestampMs: 1,
      },
    };
    const notif2: LiveActivityItem = {
      key: "notif-2",
      kind: "notification",
      createdAt: 2,
      durationMs: 5000,
      payload: {
        id: 2,
        appName: "Discord",
        aumid: "Discord",
        title: "Hey again",
        body: "Second",
        timestampMs: 2,
      },
    };

    let st = enqueueLiveActivity({ active: null, queue: [] }, makeVd(1));
    st = enqueueLiveActivity(st, notif1);
    expect(st.active?.kind).toBe("notification");
    expect(st.queue.map((i) => i.kind)).toEqual(["virtual-desktop"]);

    // Newer notification replaces active notification in-place
    st = enqueueLiveActivity(st, notif2);
    expect(st.active?.key).toBe("notif-2");
    expect(st.queue.map((i) => i.kind)).toEqual(["virtual-desktop"]);

    // Bluetooth preempts notification
    st = enqueueLiveActivity(st, makeBt("AirPods"));
    expect(st.active?.kind).toBe("bluetooth");
    expect(st.queue.map((i) => i.kind)).toEqual(["notification", "virtual-desktop"]);
  });
});
