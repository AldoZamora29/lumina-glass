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

export interface UseNotchNotificationsOptions {
  settingsRef: MutableRefObject<AppSettings>;
  notchNotificationStyle?: AppSettings["notchNotificationStyle"];
  expandedRef: MutableRefObject<boolean>;
  showNotificationsRef: MutableRefObject<boolean>;
  onWakeSmart: () => void;
  onWakeSpring: () => void;
  onOpenNotifications: () => void;
  pushInlineNotification: (item: NotificationItemDto) => void;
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

  const [notifications, setNotifications] = useState<NotificationsStateDto>(
    EMPTY_NOTIFICATIONS_STATE
  );
  const [notifToast, setNotifToast] = useState<NotificationItemDto | null>(null);
  const [renderedToast, setRenderedToast] = useState<NotificationItemDto | null>(null);
  const [toastIconBroken, setToastIconBroken] = useState(false);
  const [notifPulseSeq, setNotifPulseSeq] = useState(0);
  const [notifRinging, setNotifRinging] = useState(false);

  const lastSeenNotifIdRef = useRef<string | null>(null);
  const notifToastTimerRef = useRef<number | null>(null);
  const notifPulseTimerRef = useRef<number | null>(null);
  const notifHydratedRef = useRef(false);
  const notifToastRef = useRef<NotificationItemDto | null>(null);
  notifToastRef.current = notifToast;
  const renderedToastRef = useRef<NotificationItemDto | null>(null);
  renderedToastRef.current = renderedToast;
  const toastCardRef = useRef<HTMLDivElement | null>(null);
  const toastHeightRef = useRef(58);
  const toastMorphRef = useRef({ p: 0, v: 0 });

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
      setNotifToast(null);
    } else {
      clearInlineNotifications();
    }
  }, [notchNotificationStyle, clearInlineNotifications]);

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
        setNotifPulseSeq((n) => n + 1);
        setNotifRinging(true);
        if (notifPulseTimerRef.current !== null) {
          window.clearTimeout(notifPulseTimerRef.current);
        }
        notifPulseTimerRef.current = window.setTimeout(() => {
          notifPulseTimerRef.current = null;
          setNotifRinging(false);
        }, 650);
        if (!expandedRef.current || !showNotificationsRef.current) {
          onWakeSmartRef.current();
          const style = settingsRef.current.notchNotificationStyle ?? "inline";
          if (style === "toast") {
            setNotifToast(latest);
            if (notifToastTimerRef.current !== null) {
              window.clearTimeout(notifToastTimerRef.current);
            }
            notifToastTimerRef.current = window.setTimeout(() => {
              notifToastTimerRef.current = null;
              setNotifToast(null);
            }, 5000);
          } else {
            pushInlineNotification(latest);
          }
        }
      }
    },
    [expandedRef, pushInlineNotification, settingsRef, showNotificationsRef]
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
      if (notifToastTimerRef.current !== null) {
        window.clearTimeout(notifToastTimerRef.current);
        notifToastTimerRef.current = null;
      }
      if (notifPulseTimerRef.current !== null) {
        window.clearTimeout(notifPulseTimerRef.current);
        notifPulseTimerRef.current = null;
      }
    };
  }, [applyNotificationsState]);

  const dismissNotification = useCallback(
    (id: string | number) => {
      dismissInlineNotificationById(id);
      if (notifToastRef.current && String(notifToastRef.current.id) === String(id)) {
        setNotifToast(null);
        if (notifToastTimerRef.current !== null) {
          window.clearTimeout(notifToastTimerRef.current);
          notifToastTimerRef.current = null;
        }
      }
      invoke<NotificationsStateDto>("dismiss_notification", { id })
        .then((ns) => {
          if (ns) setNotifications(ns);
        })
        .catch(() => {});
    },
    [dismissInlineNotificationById]
  );

  const clearAllNotifications = useCallback(() => {
    setNotifToast(null);
    if (notifToastTimerRef.current !== null) {
      window.clearTimeout(notifToastTimerRef.current);
      notifToastTimerRef.current = null;
    }
    clearInlineNotifications();
    invoke<NotificationsStateDto>("clear_all_notifications")
      .then((ns) => {
        if (ns) setNotifications(ns);
      })
      .catch(() => {});
  }, [clearInlineNotifications]);

  const handleOpenToast = useCallback(() => {
    setNotifToast(null);
    if (notifToastTimerRef.current !== null) {
      window.clearTimeout(notifToastTimerRef.current);
      notifToastTimerRef.current = null;
    }
    onOpenNotificationsRef.current();
  }, []);

  const clearToastBanner = useCallback(() => {
    setNotifToast(null);
  }, []);

  return {
    notifications,
    notifToast,
    setNotifToast,
    renderedToast,
    setRenderedToast,
    toastIconBroken,
    setToastIconBroken,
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
  };
}
