import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import type { LiveActivitySoundKind } from "../../shared/soundEngine";
import type { NotificationItemDto } from "./NotchNotificationsTab";

export interface AiAgentActivityDto {
  active: boolean;
  agentId: string;
  agentName: string;
  status: "thinking" | "working" | "done" | "idle";
  detail: string;
  accentHex: string;
  startedAtUnixMs: number;
  hwnd: number;
}

export const AGENT_DONE_DISMISS_MS = 3500;
const AGENT_BANNER_DURATION_MS = 6500;

export interface BluetoothLiveEventDto {
  id: string;
  name: string;
  category: string;
  connected: boolean;
  batteryPct: number | null;
  caseBatteryPct?: number | null;
  isAudio: boolean;
}

export interface UsbDriveDto {
  letter: string;
  rootPath: string;
  label: string;
  fileSystem: string;
  totalBytes: number;
  freeBytes: number;
}

export interface UsbLiveEventDto {
  action: "connected" | "disconnected" | string;
  drive: UsbDriveDto;
}

export interface VirtualDesktopStateDto {
  currentIndex: number;
  totalCount: number;
  currentName: string;
  available: boolean;
}

export interface MediaSessionInfoDto {
  aumid: string;
  appName: string;
  title: string;
  artist: string;
  isPlaying: boolean;
  isSelected: boolean;
}

export type LiveActivityItem =
  | {
      key: string;
      kind: "usb";
      createdAt: number;
      durationMs: number;
      payload: UsbLiveEventDto;
    }
  | {
      key: string;
      kind: "bluetooth";
      createdAt: number;
      durationMs: number;
      payload: BluetoothLiveEventDto;
    }
  | {
      key: string;
      kind: "ai-agent";
      createdAt: number;
      durationMs: number;
      payload: AiAgentActivityDto;
    }
  | {
      key: string;
      kind: "notification";
      createdAt: number;
      durationMs: number;
      payload: NotificationItemDto;
    }
  | {
      key: string;
      kind: "virtual-desktop";
      createdAt: number;
      durationMs: number;
      payload: VirtualDesktopStateDto;
    };

export function getLiveActivityPriority(kind: LiveActivityItem["kind"]): number {
  switch (kind) {
    case "usb":
      return 5;
    case "bluetooth":
      return 4;
    case "ai-agent":
      return 3;
    case "notification":
      return 2;
    case "virtual-desktop":
      return 1;
  }
}

export function isAiAgentActive(
  dto: AiAgentActivityDto | null | undefined
): dto is AiAgentActivityDto {
  return Boolean(dto && dto.active && dto.status !== "idle");
}

export function removeLiveActivitiesByKind(
  state: LiveActivityQueueState,
  kind: LiveActivityItem["kind"]
): LiveActivityQueueState {
  const nextQueue = state.queue.filter((item) => item.kind !== kind);
  if (state.active?.kind === kind) {
    return dequeueNextLiveActivity({ active: state.active, queue: nextQueue });
  }
  return nextQueue.length === state.queue.length ? state : { ...state, queue: nextQueue };
}

export interface AiAgentTransitionResult {
  nextQueue: LiveActivityQueueState;
  nextAgent: AiAgentActivityDto | null;
  scheduleDoneClear: boolean;
  wasAgentActive: boolean;
}

export function applyAiAgentTransition(
  state: LiveActivityQueueState,
  dto: AiAgentActivityDto | null | undefined,
  opts: {
    enabled?: boolean;
    agentActivityEnabled?: boolean;
    expanded?: boolean;
    dndEnabled?: boolean;
    now?: number;
  } = {}
): AiAgentTransitionResult {
  const enabled = opts.enabled ?? true;
  const agentEnabled = opts.agentActivityEnabled ?? true;
  const expanded = opts.expanded ?? false;
  const dndEnabled = opts.dndEnabled ?? false;
  const now = opts.now ?? Date.now();
  const wasAgentActive = state.active?.kind === "ai-agent";

  if (!agentEnabled || !isAiAgentActive(dto)) {
    return {
      nextQueue: removeLiveActivitiesByKind(state, "ai-agent"),
      nextAgent: null,
      scheduleDoneClear: false,
      wasAgentActive,
    };
  }

  const durationMs =
    dto.status === "done" ? AGENT_DONE_DISMISS_MS : AGENT_BANNER_DURATION_MS;
  const shouldEnqueue = enabled && !dndEnabled && !expanded;
  const nextQueue = shouldEnqueue
    ? enqueueLiveActivity(state, {
        key: `ai-agent-${dto.agentId}-${now}`,
        kind: "ai-agent",
        createdAt: now,
        durationMs,
        payload: dto,
      })
    : state;

  return {
    nextQueue,
    nextAgent: dto,
    scheduleDoneClear: dto.status === "done",
    wasAgentActive,
  };
}

export function formatDriveCapacity(totalBytes: number, freeBytes: number): string {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return "";
  const gb = totalBytes / (1024 * 1024 * 1024);
  const freeGb = Math.max(0, freeBytes) / (1024 * 1024 * 1024);
  if (gb >= 1) {
    return `${freeGb >= 10 ? freeGb.toFixed(0) : freeGb.toFixed(1)} / ${
      gb >= 10 ? gb.toFixed(0) : gb.toFixed(1)
    } GB`;
  }
  const mb = Math.max(1, Math.round(totalBytes / (1024 * 1024)));
  return `${mb} MB`;
}

export interface LiveActivityQueueState {
  active: LiveActivityItem | null;
  queue: LiveActivityItem[];
}

/**
 * Pure priority queue reducer for ephemeral Notch Live Activities.
 * - `usb` (5) > `bluetooth` (4) > `ai-agent` (3) > `notification` (2) > `virtual-desktop` (1)
 * - Same-kind `ai-agent`, `virtual-desktop`, and `notification` updates replace in-place cleanly.
 * - Higher priority events preempt lower ones and push the displaced item back to queue.
 */
export function enqueueLiveActivity(
  state: LiveActivityQueueState,
  incoming: LiveActivityItem,
  options?: { forcePreempt?: boolean }
): LiveActivityQueueState {
  const { active, queue } = state;

  if (!active) {
    return { active: incoming, queue };
  }

  if (options?.forcePreempt) {
    if (active.kind === incoming.kind) {
      return { active: incoming, queue: queue.filter((i) => i.kind !== incoming.kind) };
    }
    const filteredQueue = queue.filter((i) => i.kind !== incoming.kind);
    return { active: incoming, queue: [active, ...filteredQueue].slice(0, 6) };
  }

  if (incoming.kind === "virtual-desktop" && active.kind === "virtual-desktop") {
    return { active: incoming, queue };
  }

  if (incoming.kind === "notification" && active.kind === "notification") {
    return { active: incoming, queue };
  }

  if (incoming.kind === "ai-agent" && active.kind === "ai-agent") {
    const sameAgent = active.payload.agentId === incoming.payload.agentId;
    const withoutDuplicateAgent = queue.filter((item) => item.kind !== "ai-agent");
    return {
      active: sameAgent ? { ...incoming, key: active.key } : incoming,
      queue: withoutDuplicateAgent,
    };
  }

  // Update visible Bluetooth pill in-place when delayed HFP/case battery percentage arrives.
  if (
    active.kind === "bluetooth" &&
    incoming.kind === "bluetooth" &&
    active.payload.id === incoming.payload.id &&
    active.payload.connected === incoming.payload.connected
  ) {
    return {
      active: {
        ...incoming,
        key: active.key,
        payload: {
          ...incoming.payload,
          batteryPct: incoming.payload.batteryPct ?? active.payload.batteryPct,
          caseBatteryPct:
            incoming.payload.caseBatteryPct ?? active.payload.caseBatteryPct ?? null,
        },
      },
      queue,
    };
  }

  const incomingPrio = getLiveActivityPriority(incoming.kind);
  const activePrio = getLiveActivityPriority(active.kind);

  if (incomingPrio > activePrio) {
    const filteredQueue = queue.filter((item) => {
      if (incoming.kind === "virtual-desktop" && item.kind === "virtual-desktop") return false;
      if (incoming.kind === "notification" && item.kind === "notification") return false;
      if (incoming.kind === "ai-agent" && item.kind === "ai-agent") return false;
      return true;
    });
    const nextQueue = [active, ...filteredQueue]
      .sort((a, b) => getLiveActivityPriority(b.kind) - getLiveActivityPriority(a.kind))
      .slice(0, 6);
    return { active: incoming, queue: nextQueue };
  }

  if (incoming.kind === "virtual-desktop") {
    const withoutVd = queue.filter((item) => item.kind !== "virtual-desktop");
    return { active, queue: [...withoutVd, incoming].slice(0, 6) };
  }

  if (incoming.kind === "ai-agent") {
    const withoutAgent = queue.filter((item) => item.kind !== "ai-agent");
    const nextQueue = [...withoutAgent, incoming]
      .sort((a, b) => getLiveActivityPriority(b.kind) - getLiveActivityPriority(a.kind))
      .slice(0, 6);
    return { active, queue: nextQueue };
  }

  if (incoming.kind === "notification") {
    const withoutNotif = queue.filter((item) => item.kind !== "notification");
    const nextQueue = [...withoutNotif, incoming]
      .sort((a, b) => getLiveActivityPriority(b.kind) - getLiveActivityPriority(a.kind))
      .slice(0, 6);
    return { active, queue: nextQueue };
  }

  const nextQueue = [...queue, incoming]
    .sort((a, b) => getLiveActivityPriority(b.kind) - getLiveActivityPriority(a.kind))
    .slice(0, 6);
  return { active, queue: nextQueue };
}

export function dequeueNextLiveActivity(
  state: LiveActivityQueueState
): LiveActivityQueueState {
  if (state.queue.length === 0) {
    return { active: null, queue: [] };
  }
  const [next, ...rest] = state.queue;
  return { active: next, queue: rest };
}

export interface UseNotchLiveActivitiesOptions {
  enabled: boolean;
  expanded: boolean;
  dndEnabled: boolean;
  agentActivityEnabled?: boolean;
  onLiveSound?: (kind: LiveActivitySoundKind) => void;
}

export function useNotchLiveActivities({
  enabled,
  expanded,
  dndEnabled,
  agentActivityEnabled = true,
  onLiveSound,
}: UseNotchLiveActivitiesOptions) {
  const [state, setState] = useState<LiveActivityQueueState>({ active: null, queue: [] });
  const [activeAgent, setActiveAgent] = useState<AiAgentActivityDto | null>(null);
  const [hovered, setHovered] = useState(false);
  const timerRef = useRef<number | null>(null);
  const activeKeyRef = useRef<string | null>(null);
  const remainingMsRef = useRef(0);
  const startedAtRef = useRef(0);
  const agentDoneTimerRef = useRef<number | null>(null);
  const prevAgentSoundStatusRef = useRef<string>("idle");
  const enabledRef = useRef(enabled);
  const expandedRef = useRef(expanded);
  const dndRef = useRef(dndEnabled);
  const agentEnabledRef = useRef(agentActivityEnabled);
  const onLiveSoundRef = useRef(onLiveSound);
  enabledRef.current = enabled;
  expandedRef.current = expanded;
  dndRef.current = dndEnabled;
  agentEnabledRef.current = agentActivityEnabled;
  onLiveSoundRef.current = onLiveSound;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const clearAgentDoneTimer = useCallback(() => {
    if (agentDoneTimerRef.current !== null) {
      window.clearTimeout(agentDoneTimerRef.current);
      agentDoneTimerRef.current = null;
    }
  }, []);

  const push = useCallback((item: LiveActivityItem) => {
    if (item.kind !== "notification" && !enabledRef.current) return;
    if (item.kind === "ai-agent" && !agentEnabledRef.current) return;
    if (dndRef.current && item.kind !== "virtual-desktop") return;
    if (expandedRef.current) return;
    setState((prev) => enqueueLiveActivity(prev, item));
  }, []);

  const applyAiAgentEvent = useCallback(
    (dto: AiAgentActivityDto | null | undefined, options?: { isHydration?: boolean }) => {
      clearAgentDoneTimer();
      const nextStatus = dto && dto.active ? dto.status : "idle";
      const prevStatus = prevAgentSoundStatusRef.current;
      prevAgentSoundStatusRef.current = nextStatus;
      if (
        !options?.isHydration &&
        agentEnabledRef.current &&
        nextStatus === "done" &&
        prevStatus !== "done"
      ) {
        onLiveSoundRef.current?.("agent-done");
      }
      let scheduleDone = false;
      let clearedActive = false;

      setState((prev) => {
        const res = applyAiAgentTransition(prev, dto, {
          enabled: enabledRef.current,
          agentActivityEnabled: agentEnabledRef.current,
          expanded: expandedRef.current,
          dndEnabled: dndRef.current,
        });
        setActiveAgent(res.nextAgent);
        scheduleDone = res.scheduleDoneClear;
        clearedActive = res.nextAgent === null && res.wasAgentActive;
        return res.nextQueue;
      });

      if (clearedActive) {
        clearTimer();
        setHovered(false);
      }

      if (scheduleDone) {
        agentDoneTimerRef.current = window.setTimeout(() => {
          agentDoneTimerRef.current = null;
          setActiveAgent(null);
          setState((prev) => {
            const wasAgentActive = prev.active?.kind === "ai-agent";
            const next = removeLiveActivitiesByKind(prev, "ai-agent");
            if (wasAgentActive) {
              clearTimer();
              setHovered(false);
            }
            return next;
          });
        }, AGENT_DONE_DISMISS_MS);
      }
    },
    [clearTimer, clearAgentDoneTimer]
  );

  const pushNotification = useCallback(
    (notif: NotificationItemDto, options?: { forcePreview?: boolean }) => {
      const item: LiveActivityItem = {
        key: `notif-${String(notif.id)}-${Date.now()}`,
        kind: "notification",
        createdAt: Date.now(),
        durationMs: 5000,
        payload: notif,
      };
      if (options?.forcePreview) {
        setState((prev) => enqueueLiveActivity(prev, item, { forcePreempt: true }));
      } else {
        push(item);
      }
    },
    [push]
  );

  const dismissNotificationById = useCallback(
    (id: string | number) => {
      const targetId = String(id);
      setState((prev) => {
        const nextQueue = prev.queue.filter(
          (item) => !(item.kind === "notification" && String(item.payload.id) === targetId)
        );
        if (
          prev.active &&
          prev.active.kind === "notification" &&
          String(prev.active.payload.id) === targetId
        ) {
          clearTimer();
          setHovered(false);
          return dequeueNextLiveActivity({ active: prev.active, queue: nextQueue });
        }
        return nextQueue.length === prev.queue.length ? prev : { ...prev, queue: nextQueue };
      });
    },
    [clearTimer]
  );

  const clearInlineNotifications = useCallback(() => {
    setState((prev) => {
      const nextQueue = prev.queue.filter((item) => item.kind !== "notification");
      if (prev.active?.kind === "notification") {
        clearTimer();
        setHovered(false);
        return dequeueNextLiveActivity({ active: prev.active, queue: nextQueue });
      }
      return nextQueue.length === prev.queue.length ? prev : { ...prev, queue: nextQueue };
    });
  }, [clearTimer]);

  const dismissActivity = useCallback(() => {
    clearTimer();
    setHovered(false);
    setState((prev) => dequeueNextLiveActivity(prev));
  }, [clearTimer]);

  const updateVirtualDesktop = useCallback((next: VirtualDesktopStateDto) => {
    const item: LiveActivityItem = {
      key: `vd-${next.currentIndex}-${next.totalCount}-${Date.now()}`,
      kind: "virtual-desktop",
      createdAt: Date.now(),
      durationMs: 2800,
      payload: next,
    };
    setState((prev) => enqueueLiveActivity(prev, item));
  }, []);

  // When expanded, clear ephemeral banners. Keep activeAgent pill tracking live unless disabled.
  useEffect(() => {
    if (expanded) {
      clearTimer();
      setHovered(false);
      setState({ active: null, queue: [] });
      return;
    }
    if (!enabled) {
      setState((prev) => {
        const nextQueue = prev.queue.filter((item) => item.kind === "notification");
        if (prev.active && prev.active.kind !== "notification") {
          clearTimer();
          setHovered(false);
          return dequeueNextLiveActivity({ active: prev.active, queue: nextQueue });
        }
        return nextQueue.length === prev.queue.length ? prev : { ...prev, queue: nextQueue };
      });
    }
  }, [enabled, expanded, clearTimer]);

  useEffect(() => {
    if (agentActivityEnabled) return;
    clearAgentDoneTimer();
    setActiveAgent(null);
    setState((prev) => {
      const wasAgentActive = prev.active?.kind === "ai-agent";
      const next = removeLiveActivitiesByKind(prev, "ai-agent");
      if (wasAgentActive) {
        clearTimer();
        setHovered(false);
      }
      return next;
    });
  }, [agentActivityEnabled, clearAgentDoneTimer, clearTimer]);

  // Hydrate initial AI agent state cleanly (ignored outside Tauri / in tests).
  useEffect(() => {
    if (!agentActivityEnabled) return;
    let cancelled = false;
    try {
      void Promise.resolve(invoke<AiAgentActivityDto | null>("get_ai_agent_activity"))
        .then((initial) => {
          if (cancelled) return;
          if (initial && isAiAgentActive(initial)) {
            applyAiAgentEvent(initial, { isHydration: true });
          }
        })
        .catch(() => {});
    } catch {
      // Non-Tauri environment or mocked runtime without command handler
    }
    return () => {
      cancelled = true;
    };
  }, [agentActivityEnabled, applyAiAgentEvent]);

  useEffect(() => {
    clearTimer();
    if (!state.active) {
      activeKeyRef.current = null;
      remainingMsRef.current = 0;
      return;
    }
    if (state.active.durationMs <= 0 || !Number.isFinite(state.active.durationMs)) return;
    if (activeKeyRef.current !== state.active.key) {
      activeKeyRef.current = state.active.key;
      remainingMsRef.current = state.active.durationMs;
      startedAtRef.current = performance.now();
    }
    if (hovered) {
      if (startedAtRef.current > 0) {
        const elapsed = performance.now() - startedAtRef.current;
        remainingMsRef.current = Math.max(150, remainingMsRef.current - elapsed);
        startedAtRef.current = 0;
      }
      return;
    }
    const waitMs = Math.max(120, remainingMsRef.current || state.active.durationMs);
    startedAtRef.current = performance.now();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      activeKeyRef.current = null;
      remainingMsRef.current = 0;
      startedAtRef.current = 0;
      setState((prev) => dequeueNextLiveActivity(prev));
    }, waitMs);
    return clearTimer;
  }, [state.active, hovered, clearTimer]);

  useEffect(() => {
    const unBt = listen<BluetoothLiveEventDto>("live:bluetooth-device", (ev) => {
      if (!ev.payload) return;
      if (enabledRef.current) {
        onLiveSoundRef.current?.(ev.payload.connected ? "bt-connect" : "bt-disconnect");
      }
      push({
        key: `bt-${ev.payload.id}-${ev.payload.connected ? "on" : "off"}-${Date.now()}`,
        kind: "bluetooth",
        createdAt: Date.now(),
        durationMs: 4200,
        payload: ev.payload,
      });
    });
    const unUsb = listen<UsbLiveEventDto>("live:usb-device", (ev) => {
      if (!ev.payload?.drive) return;
      const connected = ev.payload.action === "connected";
      if (enabledRef.current) {
        onLiveSoundRef.current?.(connected ? "usb-connect" : "usb-disconnect");
      }
      push({
        key: `usb-${ev.payload.drive.letter}-${ev.payload.action}-${Date.now()}`,
        kind: "usb",
        createdAt: Date.now(),
        durationMs: connected ? 6800 : 3200,
        payload: ev.payload,
      });
    });
    const unVd = listen<VirtualDesktopStateDto>("live:virtual-desktop", (ev) => {
      if (!ev.payload || !ev.payload.available) return;
      push({
        key: `vd-${ev.payload.currentIndex}-${ev.payload.totalCount}-${Date.now()}`,
        kind: "virtual-desktop",
        createdAt: Date.now(),
        durationMs: 2600,
        payload: ev.payload,
      });
    });
    const unAgent = listen<AiAgentActivityDto>("live:ai-agent", (ev) => {
      if (!ev.payload) return;
      applyAiAgentEvent(ev.payload);
    });

    return () => {
      void unBt.then((f) => f()).catch(() => {});
      void unUsb.then((f) => f()).catch(() => {});
      void unVd.then((f) => f()).catch(() => {});
      void unAgent.then((f) => f()).catch(() => {});
      clearTimer();
      clearAgentDoneTimer();
    };
  }, [push, applyAiAgentEvent, clearTimer, clearAgentDoneTimer]);

  return {
    activeActivity: state.active,
    activeAgent,
    dismissActivity,
    pushNotification,
    dismissNotificationById,
    clearInlineNotifications,
    updateVirtualDesktop,
    bannerHovered: hovered,
    setBannerHovered: setHovered,
  };
}
