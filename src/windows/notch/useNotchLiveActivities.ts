import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import type { NotificationItemDto } from "./NotchNotificationsTab";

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
      return 4;
    case "bluetooth":
      return 3;
    case "notification":
      return 2;
    case "virtual-desktop":
      return 1;
  }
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
 * - `usb` (4) > `bluetooth` (3) > `notification` (2) > `virtual-desktop` (1)
 * - Same-kind `virtual-desktop` and `notification` updates replace in-place cleanly.
 * - Higher priority events preempt lower ones and push the displaced item back to queue.
 */
export function enqueueLiveActivity(
  state: LiveActivityQueueState,
  incoming: LiveActivityItem
): LiveActivityQueueState {
  const { active, queue } = state;

  if (!active) {
    return { active: incoming, queue };
  }

  if (incoming.kind === "virtual-desktop" && active.kind === "virtual-desktop") {
    return { active: incoming, queue };
  }

  if (incoming.kind === "notification" && active.kind === "notification") {
    return { active: incoming, queue };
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
      return true;
    });
    const nextQueue = [active, ...filteredQueue].slice(0, 6);
    return { active: incoming, queue: nextQueue };
  }

  if (incoming.kind === "virtual-desktop") {
    const withoutVd = queue.filter((item) => item.kind !== "virtual-desktop");
    return { active, queue: [...withoutVd, incoming].slice(0, 6) };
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
}

export function useNotchLiveActivities({
  enabled,
  expanded,
  dndEnabled,
}: UseNotchLiveActivitiesOptions) {
  const [state, setState] = useState<LiveActivityQueueState>({ active: null, queue: [] });
  const [hovered, setHovered] = useState(false);
  const timerRef = useRef<number | null>(null);
  const enabledRef = useRef(enabled);
  const expandedRef = useRef(expanded);
  const dndRef = useRef(dndEnabled);
  enabledRef.current = enabled;
  expandedRef.current = expanded;
  dndRef.current = dndEnabled;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const push = useCallback((item: LiveActivityItem) => {
    if (item.kind !== "notification" && !enabledRef.current) return;
    if (dndRef.current && item.kind !== "virtual-desktop") return;
    if (expandedRef.current) return;
    setState((prev) => enqueueLiveActivity(prev, item));
  }, []);

  const pushNotification = useCallback(
    (notif: NotificationItemDto) => {
      push({
        key: `notif-${String(notif.id)}-${Date.now()}`,
        kind: "notification",
        createdAt: Date.now(),
        durationMs: 5000,
        payload: notif,
      });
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

  // When expanded, clear everything. When non-notification Live Activities toggle turns off, keep inline notifications.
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
    clearTimer();
    if (!state.active || hovered) return;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setState((prev) => dequeueNextLiveActivity(prev));
    }, state.active.durationMs);
    return clearTimer;
  }, [state.active, hovered, clearTimer]);

  useEffect(() => {
    const unBt = listen<BluetoothLiveEventDto>("live:bluetooth-device", (ev) => {
      if (!ev.payload) return;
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

    return () => {
      void unBt.then((f) => f()).catch(() => {});
      void unUsb.then((f) => f()).catch(() => {});
      void unVd.then((f) => f()).catch(() => {});
      clearTimer();
    };
  }, [push, clearTimer]);

  return {
    activeActivity: state.active,
    dismissActivity,
    pushNotification,
    dismissNotificationById,
    clearInlineNotifications,
    updateVirtualDesktop,
    setBannerHovered: setHovered,
  };
}
