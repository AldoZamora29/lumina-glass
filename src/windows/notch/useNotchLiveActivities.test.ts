import { describe, expect, it } from "vitest";
import {
  AGENT_DONE_DISMISS_MS,
  applyAiAgentTransition,
  dequeueNextLiveActivity,
  enqueueLiveActivity,
  formatDriveCapacity,
  getLiveActivityPriority,
  isAiAgentActive,
  removeLiveActivitiesByKind,
  type AiAgentActivityDto,
  type LiveActivityItem,
} from "./useNotchLiveActivities";

const makeAgent = (
  status: AiAgentActivityDto["status"],
  agentId = "claude",
  detail = "Analyzing files"
): LiveActivityItem => ({
  key: `ai-agent-${agentId}-${status}`,
  kind: "ai-agent",
  createdAt: 15,
  durationMs: status === "done" ? 3500 : 6500,
  payload: {
    active: status !== "idle",
    agentId,
    agentName: agentId === "claude" ? "Claude" : "Codex",
    status,
    detail,
    accentHex: "#8b5cf6",
    startedAtUnixMs: 1700000000000,
    hwnd: 12345,
  },
});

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

  it("enforces full priority ordering: usb=5 > bluetooth=4 > ai-agent=3 > notification=2 > virtual-desktop=1", () => {
    expect(getLiveActivityPriority("usb")).toBe(5);
    expect(getLiveActivityPriority("bluetooth")).toBe(4);
    expect(getLiveActivityPriority("ai-agent")).toBe(3);
    expect(getLiveActivityPriority("notification")).toBe(2);
    expect(getLiveActivityPriority("virtual-desktop")).toBe(1);

    const notif: LiveActivityItem = {
      key: "notif-1",
      kind: "notification",
      createdAt: 1,
      durationMs: 5000,
      payload: {
        id: 1,
        appName: "Slack",
        aumid: "Slack",
        title: "Ping",
        body: "Hello",
        timestampMs: 1,
      },
    };

    let st = enqueueLiveActivity({ active: null, queue: [] }, makeVd(1));
    st = enqueueLiveActivity(st, notif);
    st = enqueueLiveActivity(st, makeAgent("thinking"));
    expect(st.active?.kind).toBe("ai-agent");
    expect(st.queue.map((i) => i.kind)).toEqual(["notification", "virtual-desktop"]);

    st = enqueueLiveActivity(st, makeBt("AirPods"));
    expect(st.active?.kind).toBe("bluetooth");
    expect(st.queue.map((i) => i.kind)).toEqual([
      "ai-agent",
      "notification",
      "virtual-desktop",
    ]);

    st = enqueueLiveActivity(st, makeUsb("F"));
    expect(st.active?.kind).toBe("usb");
    expect(st.queue.map((i) => i.kind)).toEqual([
      "bluetooth",
      "ai-agent",
      "notification",
      "virtual-desktop",
    ]);
  });

  it("replaces ai-agent activity in-place without stacking duplicates", () => {
    let st = enqueueLiveActivity({ active: null, queue: [] }, makeAgent("thinking", "claude", "Reading"));
    const initialKey = st.active?.key;

    st = enqueueLiveActivity(st, makeAgent("working", "claude", "Editing"));
    expect(st.active?.kind).toBe("ai-agent");
    expect(st.active?.key).toBe(initialKey);
    if (st.active?.kind === "ai-agent") {
      expect(st.active.payload.status).toBe("working");
      expect(st.active.payload.detail).toBe("Editing");
    }
    expect(st.queue).toHaveLength(0);

    // Preempted by Bluetooth; subsequent ai-agent updates replace the queued entry in-place
    st = enqueueLiveActivity(st, makeBt("Sony WH"));
    st = enqueueLiveActivity(st, makeAgent("done", "claude", "Completed"));
    expect(st.active?.kind).toBe("bluetooth");
    const agentItems = st.queue.filter((i) => i.kind === "ai-agent");
    expect(agentItems).toHaveLength(1);
    if (agentItems[0]?.kind === "ai-agent") {
      expect(agentItems[0].payload.status).toBe("done");
    }
  });

  it("clears ai-agent on idle and schedules auto-dismiss on done", () => {
    const thinkingDto: AiAgentActivityDto = {
      active: true,
      agentId: "claude",
      agentName: "Claude",
      status: "thinking",
      detail: "Planning",
      accentHex: "#8b5cf6",
      startedAtUnixMs: 1700000000000,
      hwnd: 42,
    };
    const doneDto: AiAgentActivityDto = { ...thinkingDto, status: "done", detail: "Finished" };
    const idleDto: AiAgentActivityDto = { ...thinkingDto, active: false, status: "idle", detail: "" };

    expect(isAiAgentActive(thinkingDto)).toBe(true);
    expect(isAiAgentActive(doneDto)).toBe(true);
    expect(isAiAgentActive(idleDto)).toBe(false);

    // Start with background vd
    const base = enqueueLiveActivity({ active: null, queue: [] }, makeVd(2));
    const t1 = applyAiAgentTransition(base, thinkingDto, { now: 100 });
    expect(t1.nextAgent?.status).toBe("thinking");
    expect(t1.scheduleDoneClear).toBe(false);
    expect(t1.nextQueue.active?.kind).toBe("ai-agent");

    // Transition to done schedules brief auto-dismiss (~3.5s)
    const t2 = applyAiAgentTransition(t1.nextQueue, doneDto, { now: 200 });
    expect(t2.nextAgent?.status).toBe("done");
    expect(t2.scheduleDoneClear).toBe(true);
    expect(t2.nextQueue.active?.durationMs).toBe(AGENT_DONE_DISMISS_MS);

    // Transition to idle clears activeAgent and restores queued virtual-desktop
    const t3 = applyAiAgentTransition(t2.nextQueue, idleDto, { now: 300 });
    expect(t3.nextAgent).toBeNull();
    expect(t3.scheduleDoneClear).toBe(false);
    expect(t3.wasAgentActive).toBe(true);
    expect(t3.nextQueue.active?.kind).toBe("virtual-desktop");

    // Removing when queued does not disturb higher-priority active banner
    const withUsb = enqueueLiveActivity(t1.nextQueue, makeUsb("G"));
    const cleaned = removeLiveActivitiesByKind(withUsb, "ai-agent");
    expect(cleaned.active?.kind).toBe("usb");
    expect(cleaned.queue.some((i) => i.kind === "ai-agent")).toBe(false);
  });

  it("ignores and clears ai-agent events when agentActivityEnabled is false", () => {
    const workingDto: AiAgentActivityDto = {
      active: true,
      agentId: "codex",
      agentName: "Codex",
      status: "working",
      detail: "Running tests",
      accentHex: "#38bdf8",
      startedAtUnixMs: 1700000000000,
      hwnd: 99,
    };

    const base = enqueueLiveActivity({ active: null, queue: [] }, makeVd(1));
    const disabled = applyAiAgentTransition(base, workingDto, {
      agentActivityEnabled: false,
      now: 500,
    });
    expect(disabled.nextAgent).toBeNull();
    expect(disabled.scheduleDoneClear).toBe(false);
    expect(disabled.nextQueue.active?.kind).toBe("virtual-desktop");

    // Also clears an already-active ai-agent when toggled off
    const enabled = applyAiAgentTransition(base, workingDto, {
      agentActivityEnabled: true,
      now: 500,
    });
    expect(enabled.nextQueue.active?.kind).toBe("ai-agent");
    const turnedOff = applyAiAgentTransition(enabled.nextQueue, workingDto, {
      agentActivityEnabled: false,
      now: 600,
    });
    expect(turnedOff.nextAgent).toBeNull();
    expect(turnedOff.wasAgentActive).toBe(true);
    expect(turnedOff.nextQueue.active?.kind).toBe("virtual-desktop");
  });

  it("forcePreempt places preview notifications ahead of higher-priority active banners", () => {
    const notif: LiveActivityItem = {
      key: "notif-preview-1",
      kind: "notification",
      createdAt: 100,
      durationMs: 5000,
      payload: {
        id: "test-1",
        appName: "Lumina Glass",
        aumid: "",
        title: "Test",
        body: "Preview",
        timestampMs: 100,
      },
    };
    const withAgent = enqueueLiveActivity({ active: null, queue: [] }, makeAgent("working"));
    const preempted = enqueueLiveActivity(withAgent, notif, { forcePreempt: true });
    expect(preempted.active?.key).toBe("notif-preview-1");
    expect(preempted.queue[0]?.kind).toBe("ai-agent");
  });
});
