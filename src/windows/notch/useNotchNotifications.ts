import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import type { AppSettings } from "../../shared/settings";
import {
  EMPTY_NOTIFICATIONS_STATE,
  type NotificationItemDto,
  type NotificationsStateDto,
} from "./NotchNotificationsTab";

export const TOAST_DURATION_MS = 5000;

export interface UseNotchNotificationsOptions {
  settingsRef: MutableRefObject<AppSettings>;
  notchNotificationStyle?: AppSettings["notchNotificationStyle"];
  expandedRef: MutableRefObject<boolean>;
  showNotificationsRef: MutableRefObject<boolean>;
  onWakeSmart: () => void;
  onWakeSpring: () => void;
  onOpenNotifications: () => void;
  onNewNotification?: (
    item: NotificationItemDto,
    meta: { forcePreview: boolean }
  ) => void;
  pushInlineNotification: (
    item: NotificationItemDto,
    options?: { forcePreview?: boolean }
  ) => void;
  dismissInlineNotificationById: (id: string | number) => void;
  clearInlineNotifications: () => void;
}

export function useNotchNotifications({
  settingsRef,
  notchNotificationStyle,
  expandedRef,
  showNotificationsRef,
  onWakeSmart,
  onWakeSpring,
  onOpenNotifications,
  onNewNotification,
  pushInlineNotification,
  dismissInlineNotificationById,
  clearInlineNotifications,
}: UseNotchNotificationsOptions) {
  const onWakeSmartRef = useRef(onWakeSmart);
  onWakeSmartRef.current = onWakeSmart;
  const onWakeSpringRef = useRef(onWakeSpring);
  onWakeSpringRef.current = onWakeSpring;
  const onOpenNotificationsRef = useRef(onOpenNotifications);
  onOpenNotificationsRef.current = onOpenNotifications;
  const onNewNotificationRef = useRef(onNewNotification);
  onNewNotificationRef.current = onNewNotification;

  const [notifications, setNotifications] = useState<NotificationsStateDto>(
    EMPTY_NOTIFICATIONS_STATE
  );
  const [notifToast, setNotifToast] = useState<NotificationItemDto | null>(null);
  const [renderedToast, setRenderedToast] = useState<NotificationItemDto | null>(null);
  const [toastIconBroken, setToastIconBroken] = useState(false);
  const [toastSeq, setToastSeq] = useState(0);
  const [toastHovered, setToastHoveredState] = useState(false);
  const [notifPulseSeq, setNotifPulseSeq] = useState(0);
  const [notifRinging, setNotifRinging] = useState(false);

  const lastSeenNotifIdRef = useRef<string | null>(null);
  const notifToastTimerRef = useRef<number | null>(null);
  const toastRemainingMsRef = useRef(TOAST_DURATION_MS);
  const toastStartedAtRef = useRef(0);
  const toastPausedRef = useRef(false);
  const notifPulseTimerRef = useRef<number | null>(null);
  const notifHydratedRef = useRef(false);
  const notifToastRef = useRef<NotificationItemDto | null>(null);
  notifToastRef.current = notifToast;
  const renderedToastRef = useRef<NotificationItemDto | null>(null);
  renderedToastRef.current = renderedToast;
  const toastCardRef = useRef<HTMLDivElement | null>(null);
  const toastHeightRef = useRef(58);
  const toastMorphRef = useRef({ p: 0, v: 0 });

  const clearToastTimer = useCallback(() => {
    if (notifToastTimerRef.current !== null) {
      window.clearTimeout(notifToastTimerRef.current);
      notifToastTimerRef.current = null;
    }
  }, []);

  const scheduleToastDismiss = useCallback(
    (ms: number) => {
      clearToastTimer();
      const clampedMs = Math.max(80, ms);
      toastRemainingMsRef.current = clampedMs;
      toastStartedAtRef.current = performance.now();
      notifToastTimerRef.current = window.setTimeout(() => {
        notifToastTimerRef.current = null;
        toastRemainingMsRef.current = TOAST_DURATION_MS;
        toastPausedRef.current = false;
        setToastHoveredState(false);
        setNotifToast(null);
      }, clampedMs);
    },
    [clearToastTimer]
  );

  const setToastHovered = useCallback(
    (hovered: boolean) => {
      setToastHoveredState(hovered);
      if (hovered) {
        if (!toastPausedRef.current && notifToastRef.current) {
          toastPausedRef.current = true;
          if (notifToastTimerRef.current !== null) {
            const elapsed = performance.now() - toastStartedAtRef.current;
            toastRemainingMsRef.current = Math.max(
              150,
              toastRemainingMsRef.current - elapsed
            );
            clearToastTimer();
          }
        }
      } else if (toastPausedRef.current) {
        toastPausedRef.current = false;
        if (notifToastRef.current) {
          scheduleToastDismiss(toastRemainingMsRef.current);
        }
      }
    },
    [clearToastTimer, scheduleToastDismiss]
  );

  const presentNotification = useCallback(
    (
      item: NotificationItemDto,
      forcePreview: boolean,
      styleOverride?: "inline" | "toast"
    ) => {
      setNotifPulseSeq((n) => n + 1);
      setNotifRinging(true);
      if (notifPulseTimerRef.current !== null) {
        window.clearTimeout(notifPulseTimerRef.current);
      }
      notifPulseTimerRef.current = window.setTimeout(() => {
        notifPulseTimerRef.current = null;
        setNotifRinging(false);
      }, 650);

      onNewNotificationRef.current?.(item, { forcePreview });

      if (forcePreview || !expandedRef.current || !showNotificationsRef.current) {
        onWakeSmartRef.current();
        const style = styleOverride ?? settingsRef.current.notchNotificationStyle ?? "inline";
        if (style === "toast") {
          toastPausedRef.current = false;
          setToastHoveredState(false);
          setToastSeq((n) => n + 1);
          setNotifToast(item);
          scheduleToastDismiss(TOAST_DURATION_MS);
        } else {
          pushInlineNotification(item, { forcePreview });
        }
      }
    },
    [
      expandedRef,
      pushInlineNotification,
      scheduleToastDismiss,
      settingsRef,
      showNotificationsRef,
    ]
  );

  const triggerSimulatedNotification = useCallback(
    (
      item: NotificationItemDto,
      options?: { forcePreview?: boolean; styleOverride?: "inline" | "toast" }
    ) => {
      presentNotification(item, options?.forcePreview ?? true, options?.styleOverride);
    },
    [presentNotification]
  );

  // Keep renderedToast mounted until the exit spring completes
  useEffect(() => {
    if (notifToast) {
      renderedToastRef.current = notifToast;
      setRenderedToast(notifToast);
      onWakeSpringRef.current();
    }
  }, [notifToast]);

  useEffect(() => {
    const style = notchNotificationStyle ?? "inline";
    if (style === "inline") {
      clearToastTimer();
      toastPausedRef.current = false;
      setToastHoveredState(false);
      setNotifToast(null);
    } else {
      clearInlineNotifications();
    }
  }, [notchNotificationStyle, clearInlineNotifications, clearToastTimer]);

  // Reset broken icon flag when the rendered toast notification icon URL changes
  useEffect(() => {
    setToastIconBroken(false);
  }, [renderedToast?.iconDataUrl]);

  const applyNotificationsState = useCallback(
    (next: NotificationsStateDto) => {
      if (!next) return;
      setNotifications(next);
      const latest = next.latestNew ?? null;
      if (!notifHydratedRef.current) {
        notifHydratedRef.current = true;
        if (latest) {
          lastSeenNotifIdRef.current = String(latest.id);
        }
        return;
      }
      if (
        latest &&
        String(latest.id) !== lastSeenNotifIdRef.current &&
        settingsRef.current.notchHandleNotifications
      ) {
        lastSeenNotifIdRef.current = String(latest.id);
        if (settingsRef.current.dndEnabled) {
          return;
        }
        presentNotification(latest, false);
      }
    },
    [presentNotification, settingsRef]
  );

  // Subscribe to notifications:changed, hydrate initial state, and clean up timers
  useEffect(() => {
    let cancelled = false;
    const unlistenNotifications = listen<NotificationsStateDto>("notifications:changed", (ev) => {
      if (!cancelled && ev.payload) {
        applyNotificationsState(ev.payload);
      }
    });

    invoke<NotificationsStateDto>("get_notifications_state")
      .then((ns) => {
        if (!cancelled && ns) applyNotificationsState(ns);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      void unlistenNotifications.then((f) => f()).catch(() => {});
      clearToastTimer();
      if (notifPulseTimerRef.current !== null) {
        window.clearTimeout(notifPulseTimerRef.current);
        notifPulseTimerRef.current = null;
      }
    };
  }, [applyNotificationsState, clearToastTimer]);

  const dismissNotification = useCallback(
    (id: string | number) => {
      dismissInlineNotificationById(id);
      if (notifToastRef.current && String(notifToastRef.current.id) === String(id)) {
        clearToastTimer();
        toastPausedRef.current = false;
        setToastHoveredState(false);
        setNotifToast(null);
      }
      invoke<NotificationsStateDto>("dismiss_notification", { id })
        .then((ns) => {
          if (ns) setNotifications(ns);
        })
        .catch(() => {});
    },
    [clearToastTimer, dismissInlineNotificationById]
  );

  const clearAllNotifications = useCallback(() => {
    clearToastTimer();
    toastPausedRef.current = false;
    setToastHoveredState(false);
    setNotifToast(null);
    clearInlineNotifications();
    invoke<NotificationsStateDto>("clear_all_notifications")
      .then((ns) => {
        if (ns) setNotifications(ns);
      })
      .catch(() => {});
  }, [clearInlineNotifications, clearToastTimer]);

  const handleOpenToast = useCallback(() => {
    clearToastTimer();
    toastPausedRef.current = false;
    setToastHoveredState(false);
    setNotifToast(null);
    onOpenNotificationsRef.current();
  }, [clearToastTimer]);

  const clearToastBanner = useCallback(() => {
    clearToastTimer();
    toastPausedRef.current = false;
    setToastHoveredState(false);
    setNotifToast(null);
  }, [clearToastTimer]);

  return {
    notifications,
    notifToast,
    setNotifToast,
    renderedToast,
    setRenderedToast,
    toastIconBroken,
    setToastIconBroken,
    toastDurationMs: TOAST_DURATION_MS,
    toastSeq,
    toastHovered,
    setToastHovered,
    notifPulseSeq,
    notifRinging,
    notifToastRef,
    renderedToastRef,
    toastCardRef,
    toastHeightRef,
    toastMorphRef,
    dismissNotification,
    clearAllNotifications,
    handleOpenToast,
    clearToastBanner,
    triggerSimulatedNotification,
  };
}
