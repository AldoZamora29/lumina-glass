import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  ArrowLeft,
  Battery,
  Bluetooth,
  Check,
  ExternalLink,
  Eye,
  EyeOff,
  Gamepad2,
  Headphones,
  Keyboard,
  Laptop,
  Loader2,
  Lock,
  Mouse,
  RefreshCw,
  Smartphone,
  Speaker,
  Wifi,
  WifiHigh,
  WifiLow,
  WifiOff,
  WifiZero,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createTranslator, resolveLanguage, type ResolvedLanguage } from "../shared/i18n";
import { APPS_I18N } from "../shared/i18n/apps";

export interface WifiNetworkItem {
  ssid: string;
  signal: number;
  secured: boolean;
  connected: boolean;
  hasProfile?: boolean;
  saved?: boolean;
  auth?: string;
}

export interface WifiMenuStateDto {
  radioOn: boolean;
  radioAvailable: boolean;
  connectedSsid?: string | null;
  networks: WifiNetworkItem[];
  error?: string | null;
}

export interface BluetoothDeviceItem {
  id?: string;
  containerId: string;
  name: string;
  category?: string;
  connected: boolean;
  paired?: boolean;
  batteryPct?: number | null;
  isAudio?: boolean;
  canConnect?: boolean;
}

export interface BluetoothMenuStateDto {
  radioOn: boolean;
  radioAvailable: boolean;
  devices: BluetoothDeviceItem[];
  error?: string | null;
}

export interface ConnectivitySubmenuProps {
  mode: "wifi" | "bluetooth";
  compact?: boolean;
  lang?: ResolvedLanguage;
  onBack: () => void;
  onStatusChanged?: () => void;
}

const DEFAULT_WIFI_STATE: WifiMenuStateDto = {
  radioOn: true,
  radioAvailable: true,
  connectedSsid: "",
  networks: [],
};

const DEFAULT_BT_STATE: BluetoothMenuStateDto = {
  radioOn: true,
  radioAvailable: true,
  devices: [],
};

let cachedWifiState: WifiMenuStateDto | null = null;
let cachedBtState: BluetoothMenuStateDto | null = null;

export function invokeWithTimeout<T>(
  promise: Promise<T>,
  ms: number,
  timeoutMsg: string
): Promise<T> {
  let timerId: number | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timerId = window.setTimeout(() => {
      timerId = null;
      reject(new Error(timeoutMsg));
    }, ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timerId !== null) {
      window.clearTimeout(timerId);
      timerId = null;
    }
  });
}

function renderWifiSignalIcon(signal: number, size = 14) {
  if (signal >= 70) return <Wifi size={size} />;
  if (signal >= 45) return <WifiHigh size={size} />;
  if (signal >= 20) return <WifiLow size={size} />;
  return <WifiZero size={size} />;
}

function renderBluetoothCategoryIcon(category?: string, size = 14) {
  const c = (category ?? "").toLowerCase();
  if (c.includes("headphone") || c.includes("headset") || c.includes("earbud") || c.includes("audio")) {
    return <Headphones size={size} />;
  }
  if (c.includes("speaker")) return <Speaker size={size} />;
  if (c.includes("mouse")) return <Mouse size={size} />;
  if (c.includes("keyboard")) return <Keyboard size={size} />;
  if (c.includes("gamepad") || c.includes("controller") || c.includes("xbox")) {
    return <Gamepad2 size={size} />;
  }
  if (c.includes("phone")) return <Smartphone size={size} />;
  if (c.includes("computer") || c.includes("laptop") || c.includes("pc")) {
    return <Laptop size={size} />;
  }
  return <Bluetooth size={size} />;
}

export function ConnectivitySubmenu({
  mode,
  compact = false,
  lang,
  onBack,
  onStatusChanged,
}: ConnectivitySubmenuProps) {
  const resolvedLang = lang ?? resolveLanguage("auto");
  const t = createTranslator(APPS_I18N, resolvedLang);
  const tRef = useRef(t);
  tRef.current = t;
  const [loading, setLoading] = useState(() =>
    mode === "wifi" ? cachedWifiState === null : cachedBtState === null
  );
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [togglingRadio, setTogglingRadio] = useState(false);
  const [busyDeviceId, setBusyDeviceId] = useState<string | null>(null);
  const [pendingConnectTarget, setPendingConnectTarget] = useState<boolean | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const togglingRadioRef = useRef(false);
  const togglingTimerRef = useRef<number | null>(null);
  const pendingConnectRef = useRef<{ id: string; target: boolean } | null>(null);
  const connectTimerRef = useRef<number | null>(null);

  // Wi-Fi state (hydrated immediately from module cache)
  const [wifiState, setWifiState] = useState<WifiMenuStateDto>(
    () => cachedWifiState ?? DEFAULT_WIFI_STATE
  );
  const [passwordTargetSsid, setPasswordTargetSsid] = useState<string | null>(null);
  const [passwordDraft, setPasswordDraft] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  // Bluetooth state (hydrated immediately from module cache)
  const [btState, setBtState] = useState<BluetoothMenuStateDto>(
    () => cachedBtState ?? DEFAULT_BT_STATE
  );

  const clearTogglingRadio = useCallback(() => {
    if (togglingTimerRef.current !== null) {
      window.clearTimeout(togglingTimerRef.current);
      togglingTimerRef.current = null;
    }
    togglingRadioRef.current = false;
    if (mountedRef.current) {
      setTogglingRadio(false);
    }
  }, []);

  const clearPendingConnect = useCallback(() => {
    if (connectTimerRef.current !== null) {
      window.clearTimeout(connectTimerRef.current);
      connectTimerRef.current = null;
    }
    pendingConnectRef.current = null;
    if (mountedRef.current) {
      setBusyDeviceId(null);
      setPendingConnectTarget(null);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (togglingTimerRef.current !== null) {
        window.clearTimeout(togglingTimerRef.current);
        togglingTimerRef.current = null;
      }
      if (connectTimerRef.current !== null) {
        window.clearTimeout(connectTimerRef.current);
        connectTimerRef.current = null;
      }
    };
  }, []);

  const loadState = useCallback(
    async (rescan = false) => {
      if (mountedRef.current) {
        setLoading(true);
        setErrorMsg(null);
      }
      try {
        if (mode === "wifi") {
          const st = await invoke<WifiMenuStateDto>("get_wifi_menu_state", { rescan });
          const normalized: WifiMenuStateDto = {
            ...st,
            radioOn: Boolean(st.radioOn),
            radioAvailable: st.radioAvailable !== false,
            networks: st.radioOn ? st.networks ?? [] : [],
          };
          cachedWifiState = normalized;
          if (mountedRef.current) {
            setWifiState(normalized);
            if (normalized.error) setErrorMsg(normalized.error);
          }
        } else {
          const st = await invoke<BluetoothMenuStateDto>("get_bluetooth_menu_state", { rescan });
          const normalized: BluetoothMenuStateDto = {
            ...st,
            radioOn: Boolean(st.radioOn),
            radioAvailable: st.radioAvailable !== false,
            devices: st.radioOn ? st.devices ?? [] : [],
          };
          cachedBtState = normalized;
          if (mountedRef.current) {
            setBtState(normalized);
            if (normalized.error) setErrorMsg(normalized.error);
          }
          if (
            togglingRadioRef.current &&
            (!normalized.radioOn || normalized.devices.length > 0 || Boolean(normalized.error))
          ) {
            clearTogglingRadio();
          }
        }
      } catch (err) {
        if (!mountedRef.current) return;
        const msg = typeof err === "string" ? err : err instanceof Error ? err.message : null;
        setErrorMsg(
          msg || tRef.current("conn.readError", { target: mode === "wifi" ? "Wi-Fi" : "Bluetooth" })
        );
        if (togglingRadioRef.current) {
          clearTogglingRadio();
        }
      } finally {
        if (mountedRef.current && !togglingRadioRef.current) {
          setLoading(false);
        }
      }
    },
    [clearTogglingRadio, mode]
  );

  useEffect(() => {
    setPasswordTargetSsid(null);
    setPasswordDraft("");
    setShowPassword(false);
    setErrorMsg(null);
    clearTogglingRadio();
    clearPendingConnect();
    if (mode === "wifi") {
      if (cachedWifiState) setWifiState(cachedWifiState);
    } else {
      if (cachedBtState) setBtState(cachedBtState);
    }
    void loadState(false);
  }, [clearPendingConnect, clearTogglingRadio, loadState, mode]);

  useEffect(() => {
    if (mode !== "bluetooth") return;
    let cancelled = false;
    const unlistenPromise = listen<BluetoothMenuStateDto>("bluetooth:changed", (ev) => {
      if (cancelled || !ev.payload) return;
      const st = ev.payload;
      const normalized: BluetoothMenuStateDto = {
        ...st,
        radioOn: Boolean(st.radioOn),
        radioAvailable: st.radioAvailable !== false,
        devices: st.radioOn ? st.devices ?? [] : [],
      };
      cachedBtState = normalized;
      setBtState(normalized);
      if (normalized.error) setErrorMsg(normalized.error);

      if (togglingRadioRef.current) {
        if (!normalized.radioOn || normalized.devices.length > 0 || Boolean(normalized.error)) {
          clearTogglingRadio();
          setLoading(false);
        }
      } else {
        setLoading(false);
      }

      const pending = pendingConnectRef.current;
      if (pending) {
        if (!normalized.radioOn) {
          clearPendingConnect();
        } else {
          const matched = normalized.devices.find(
            (d) => (d.containerId || d.id) === pending.id
          );
          if (matched && matched.connected === pending.target) {
            clearPendingConnect();
          }
        }
      }
    });
    return () => {
      cancelled = true;
      void unlistenPromise.then((f) => f()).catch(() => {});
    };
  }, [clearPendingConnect, clearTogglingRadio, mode]);

  const isWifi = mode === "wifi";
  const hasCache = isWifi ? cachedWifiState !== null : cachedBtState !== null;
  const radioOn = isWifi ? Boolean(wifiState.radioOn) : Boolean(btState.radioOn);
  const radioAvailable = isWifi
    ? wifiState.radioAvailable !== false
    : btState.radioAvailable !== false;

  const handleToggleRadio = async () => {
    const next = !radioOn;
    setBusyKey("radio");
    setErrorMsg(null);
    try {
      if (isWifi) {
        const result = await invoke<boolean>("set_wifi_radio", { enabled: next });
        const confirmed = typeof result === "boolean" ? result : next;
        setWifiState((prev) => {
          const updated: WifiMenuStateDto = {
            ...prev,
            radioOn: confirmed,
            connectedSsid: confirmed ? prev.connectedSsid : "",
            networks: confirmed ? prev.networks : [],
          };
          cachedWifiState = updated;
          return updated;
        });
        onStatusChanged?.();
        void loadState(confirmed);
      } else if (next) {
        clearPendingConnect();
        clearTogglingRadio();
        togglingRadioRef.current = true;
        setTogglingRadio(true);
        setLoading(true);
        togglingTimerRef.current = window.setTimeout(() => {
          togglingTimerRef.current = null;
          togglingRadioRef.current = false;
          if (mountedRef.current) {
            setTogglingRadio(false);
            setLoading(false);
          }
        }, 4500);
        setBtState((prev) => {
          const updated: BluetoothMenuStateDto = {
            ...prev,
            radioOn: true,
            devices: [],
          };
          cachedBtState = updated;
          return updated;
        });

        const result = await invokeWithTimeout(
          invoke<boolean>("set_bluetooth_radio", { enabled: true }),
          10_000,
          t("conn.btToggleTimeout")
        );
        const confirmed = typeof result === "boolean" ? result : true;
        if (!confirmed) {
          clearTogglingRadio();
          setLoading(false);
          setBtState((prev) => {
            const updated: BluetoothMenuStateDto = {
              ...prev,
              radioOn: false,
              devices: [],
            };
            cachedBtState = updated;
            return updated;
          });
          onStatusChanged?.();
        } else {
          onStatusChanged?.();
          void loadState(false);
        }
      } else {
        clearPendingConnect();
        clearTogglingRadio();
        const result = await invokeWithTimeout(
          invoke<boolean>("set_bluetooth_radio", { enabled: false }),
          10_000,
          t("conn.btToggleTimeout")
        );
        const confirmed = typeof result === "boolean" ? result : false;
        if (confirmed) {
          setErrorMsg(t("conn.btDisableError"));
          setBtState((prev) => {
            const updated: BluetoothMenuStateDto = {
              ...prev,
              radioOn: true,
              radioAvailable: true,
            };
            cachedBtState = updated;
            return updated;
          });
          onStatusChanged?.();
          void loadState(false);
        } else {
          setLoading(false);
          setBtState((prev) => {
            const updated: BluetoothMenuStateDto = {
              ...prev,
              radioOn: false,
              radioAvailable: true,
              devices: [],
            };
            cachedBtState = updated;
            return updated;
          });
          onStatusChanged?.();
        }
      }
    } catch (err) {
      if (!isWifi) {
        clearTogglingRadio();
        setLoading(false);
        void loadState(false);
      }
      const msg = typeof err === "string" ? err : err instanceof Error ? err.message : null;
      setErrorMsg(msg || t("conn.adapterToggleError"));
    } finally {
      if (mountedRef.current) {
        setBusyKey(null);
      }
    }
  };

  const handleConnectWifi = async (ssid: string, password: string | null) => {
    setBusyKey(`wifi:${ssid}`);
    setErrorMsg(null);
    try {
      await invoke("connect_wifi_network", {
        ssid,
        password: password && password.length > 0 ? password : null,
      });
      setPasswordTargetSsid(null);
      setPasswordDraft("");
      onStatusChanged?.();
      void loadState(false);
    } catch (err) {
      const msg = typeof err === "string" ? err : err instanceof Error ? err.message : null;
      setErrorMsg(msg || t("conn.wifiConnectError", { ssid }));
    } finally {
      if (mountedRef.current) {
        setBusyKey(null);
      }
    }
  };

  const handleDisconnectWifi = async () => {
    setBusyKey("wifi:disconnect");
    setErrorMsg(null);
    try {
      await invoke("disconnect_wifi_network");
      onStatusChanged?.();
      void loadState(false);
    } catch (err) {
      const msg = typeof err === "string" ? err : err instanceof Error ? err.message : null;
      setErrorMsg(msg || t("conn.wifiDisconnectError"));
    } finally {
      if (mountedRef.current) {
        setBusyKey(null);
      }
    }
  };

  const handleToggleBtDevice = async (dev: BluetoothDeviceItem) => {
    const devKey = dev.containerId || dev.id || "";
    const nextConnect = !dev.connected;
    clearPendingConnect();
    pendingConnectRef.current = { id: devKey, target: nextConnect };
    setBusyDeviceId(devKey);
    setPendingConnectTarget(nextConnect);
    setErrorMsg(null);
    connectTimerRef.current = window.setTimeout(() => {
      connectTimerRef.current = null;
      pendingConnectRef.current = null;
      if (mountedRef.current) {
        setBusyDeviceId(null);
        setPendingConnectTarget(null);
      }
    }, 12_000);

    try {
      await invoke("toggle_bluetooth_device", {
        containerId: dev.containerId,
        connect: nextConnect,
      });
      onStatusChanged?.();
    } catch (err) {
      clearPendingConnect();
      if (!mountedRef.current) return;
      const msg = typeof err === "string" ? err : err instanceof Error ? err.message : null;
      setErrorMsg(
        msg ||
          t("conn.btDeviceToggleError", {
            action: nextConnect ? t("conn.actionConnect") : t("conn.actionDisconnect"),
            name: dev.name,
          })
      );
    }
  };

  const settingsUri = isWifi ? "ms-settings:network-wifi" : "ms-settings:bluetooth";

  return (
    <div
      className="submenu-slide-in"
      data-vertical-scroll-lock="true"
      style={{
        flex: 1,
        minHeight: 0,
        height: "100%",
        display: "flex",
        flexDirection: "column",
        gap: compact ? 6 : 9,
      }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          height: compact ? 28 : 34,
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <button
            type="button"
            className="shelf-icon-btn"
            onClick={onBack}
            title={t("conn.back")}
            aria-label={t("conn.back")}
            style={{
              width: compact ? 24 : 28,
              height: compact ? 24 : 28,
              borderRadius: 999,
              background: "rgba(255,255,255,0.08)",
              color: "rgba(255,255,255,0.92)",
            }}
          >
            <ArrowLeft size={compact ? 13 : 14} />
          </button>
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              fontSize: compact ? 12 : 13.5,
              fontWeight: 680,
              color: "#ffffff",
            }}
          >
            {isWifi ? (
              <Wifi size={compact ? 13 : 15} color="var(--accent)" />
            ) : (
              <Bluetooth size={compact ? 13 : 15} color="#93c5fd" />
            )}
            {isWifi ? "Wi-Fi" : "Bluetooth"}
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button
            type="button"
            className="shelf-icon-btn"
            disabled={loading || busyKey !== null || busyDeviceId !== null}
            onClick={() => void loadState(true)}
            title={isWifi ? t("conn.scanNetworks") : t("conn.refreshDevices")}
            aria-label={isWifi ? t("conn.scanNetworks") : t("conn.refreshDevices")}
            style={{
              width: compact ? 24 : 28,
              height: compact ? 24 : 28,
              borderRadius: 999,
              background: "rgba(255,255,255,0.07)",
            }}
          >
            <RefreshCw size={compact ? 12 : 13} className={loading ? "spin-anim" : undefined} />
          </button>

          <button
            type="button"
            role="switch"
            aria-checked={radioOn}
            aria-label={t("conn.toggleRadioAria", { target: isWifi ? "Wi-Fi" : "Bluetooth" })}
            disabled={!radioAvailable || busyKey === "radio"}
            onClick={() => void handleToggleRadio()}
            className={`settings-switch ${radioOn ? "on" : ""}`}
            style={{
              border: "none",
              cursor: !radioAvailable || busyKey === "radio" ? "not-allowed" : "pointer",
              background: radioOn ? "var(--accent)" : "rgba(255,255,255,0.18)",
              opacity: !radioAvailable ? 0.45 : 1,
            }}
          >
            <span className="settings-switch-knob" />
          </button>
        </div>
      </div>

      {/* Inline error notice */}
      {errorMsg && (
        <div
          style={{
            fontSize: compact ? 10 : 11,
            color: "#fecaca",
            background: "rgba(239, 68, 68, 0.16)",
            border: "1px solid rgba(248, 113, 113, 0.35)",
            borderRadius: 10,
            padding: compact ? "4px 8px" : "6px 10px",
            flexShrink: 0,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
          title={errorMsg}
        >
          {errorMsg}
        </div>
      )}

      {/* Main list */}
      <div
        className="glass-scroll"
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
          gap: compact ? 4 : 6,
          paddingRight: 2,
        }}
      >
        {!radioAvailable ? (
          <div
            className="glass-tile"
            style={{
              padding: compact ? 12 : 16,
              textAlign: "center",
              fontSize: compact ? 11 : 12,
              color: "var(--text-secondary)",
            }}
          >
            {t("conn.noAdapter", { target: isWifi ? "Wi-Fi" : "Bluetooth" })}
          </div>
        ) : !radioOn ? (
          <div
            className="glass-tile"
            style={{
              padding: compact ? 14 : 18,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 6,
              color: "var(--text-secondary)",
              fontSize: compact ? 11 : 12,
            }}
          >
            {isWifi ? <WifiOff size={20} opacity={0.6} /> : <Bluetooth size={20} opacity={0.6} />}
            <span>{isWifi ? t("conn.wifiOff") : t("conn.btOff")}</span>
          </div>
        ) : !isWifi && (togglingRadio || (!hasCache && loading)) && btState.devices.length === 0 ? (
          <div
            style={{
              flex: 1,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 7,
              fontSize: compact ? 11 : 12,
              color: "var(--text-secondary)",
            }}
          >
            <Loader2 size={14} className="spin-anim" />
            <span>
              {togglingRadio ? t("conn.btEnabling") : t("conn.loadingDevices")}
            </span>
          </div>
        ) : isWifi && !hasCache && loading && wifiState.networks.length === 0 ? (
          <div
            style={{
              flex: 1,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 7,
              fontSize: compact ? 11 : 12,
              color: "var(--text-secondary)",
            }}
          >
            <Loader2 size={14} className="spin-anim" />
            <span>{t("conn.scanningNetworks")}</span>
          </div>
        ) : isWifi ? (
          wifiState.networks.length === 0 ? (
            <div
              className="glass-tile"
              style={{
                padding: compact ? 12 : 16,
                textAlign: "center",
                fontSize: compact ? 11 : 12,
                color: "var(--text-secondary)",
              }}
            >
              {t("conn.noNetworks")}
            </div>
          ) : (
            wifiState.networks.map((net, idx) => {
              const isBusy = busyKey === `wifi:${net.ssid}`;
              const isSaved = Boolean(net.hasProfile ?? net.saved);
              const needsPassword = net.secured && !isSaved && !net.connected;
              const isPasswordOpen = passwordTargetSsid === net.ssid;

              return (
                <div
                  key={net.ssid}
                  className="shelf-row stagger-item"
                  style={{
                    ["--stagger-i" as string]: Math.min(idx, 10),
                    padding: compact ? "5px 8px" : "7px 10px",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    background: net.connected
                      ? "var(--accent-soft)"
                      : "rgba(255, 255, 255, 0.055)",
                    borderColor: net.connected
                      ? "var(--accent-border)"
                      : "rgba(255, 255, 255, 0.09)",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      minWidth: 0,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
                      <span
                        style={{
                          width: compact ? 24 : 28,
                          height: compact ? 24 : 28,
                          borderRadius: "50%",
                          background: net.connected ? "var(--accent)" : "rgba(255,255,255,0.1)",
                          color: net.connected ? "#ffffff" : "rgba(255,255,255,0.85)",
                          display: "inline-flex",
                          alignItems: "center",
                          justifyContent: "center",
                          flexShrink: 0,
                        }}
                      >
                        {isBusy ? (
                          <Loader2 size={12} className="spin-anim" />
                        ) : (
                          renderWifiSignalIcon(net.signal, compact ? 12 : 14)
                        )}
                      </span>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 4,
                            fontSize: compact ? 11 : 12,
                            fontWeight: net.connected ? 650 : 550,
                            color: "#ffffff",
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                        >
                          <span
                            style={{
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {net.ssid}
                          </span>
                          {net.secured && !net.connected && (
                            <Lock size={10} opacity={0.62} style={{ flexShrink: 0 }} />
                          )}
                        </div>
                        <div
                          className="tabular-nums"
                          style={{
                            fontSize: compact ? 9.5 : 10,
                            color: net.connected ? "rgba(255,255,255,0.78)" : "var(--text-secondary)",
                          }}
                        >
                          {net.connected
                            ? t("conn.connectedSignal", { signal: net.signal })
                            : isSaved
                            ? t("conn.savedSignal", { signal: net.signal })
                            : net.secured
                            ? t("conn.securedSignal", { signal: net.signal })
                            : t("conn.openSignal", { signal: net.signal })}
                        </div>
                      </div>
                    </div>

                    {net.connected ? (
                      <button
                        type="button"
                        className="shelf-seg-btn"
                        disabled={busyKey !== null}
                        onClick={() => void handleDisconnectWifi()}
                        style={{
                          fontSize: compact ? 9.5 : 10.5,
                          padding: compact ? "3px 7px" : "4px 9px",
                          background: "rgba(255,255,255,0.14)",
                          color: "#ffffff",
                          flexShrink: 0,
                        }}
                      >
                        {busyKey === "wifi:disconnect" ? (
                          <Loader2 size={11} className="spin-anim" />
                        ) : (
                          <>
                            <Check size={10} /> {t("conn.disconnect")}
                          </>
                        )}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="shelf-seg-btn"
                        disabled={busyKey !== null}
                        onClick={() => {
                          if (needsPassword) {
                            if (isPasswordOpen) {
                              setPasswordTargetSsid(null);
                              setPasswordDraft("");
                            } else {
                              setPasswordTargetSsid(net.ssid);
                              setPasswordDraft("");
                              setShowPassword(false);
                            }
                          } else {
                            void handleConnectWifi(net.ssid, null);
                          }
                        }}
                        style={{
                          fontSize: compact ? 9.5 : 10.5,
                          padding: compact ? "3px 8px" : "4px 10px",
                          flexShrink: 0,
                        }}
                      >
                        {t("conn.connect")}
                      </button>
                    )}
                  </div>

                  {isPasswordOpen && (
                    <form
                      className="wifi-pwd-enter"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!passwordDraft.trim()) return;
                        void handleConnectWifi(net.ssid, passwordDraft);
                      }}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 5,
                        paddingTop: 2,
                      }}
                    >
                      <div style={{ position: "relative", flex: 1, display: "flex", alignItems: "center" }}>
                        <input
                          type={showPassword ? "text" : "password"}
                          value={passwordDraft}
                          autoFocus
                          placeholder={t("conn.networkPassword")}
                          onChange={(e) => setPasswordDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") {
                              e.stopPropagation();
                              setPasswordTargetSsid(null);
                              setPasswordDraft("");
                            }
                          }}
                          style={{
                            width: "100%",
                            height: compact ? 25 : 28,
                            borderRadius: 8,
                            border: "1px solid rgba(255,255,255,0.22)",
                            background: "rgba(0,0,0,0.3)",
                            color: "#ffffff",
                            fontSize: compact ? 10.5 : 11.5,
                            padding: "0 26px 0 8px",
                            outline: "none",
                            userSelect: "text",
                          }}
                        />
                        <button
                          type="button"
                          onClick={() => setShowPassword((v) => !v)}
                          title={showPassword ? t("conn.hidePassword") : t("conn.showPassword")}
                          style={{
                            position: "absolute",
                            right: 4,
                            width: 18,
                            height: 18,
                            border: "none",
                            background: "transparent",
                            color: "rgba(255,255,255,0.6)",
                            display: "inline-flex",
                            alignItems: "center",
                            justifyContent: "center",
                            cursor: "pointer",
                            padding: 0,
                          }}
                        >
                          {showPassword ? <EyeOff size={11} /> : <Eye size={11} />}
                        </button>
                      </div>
                      <button
                        type="submit"
                        disabled={!passwordDraft.trim() || isBusy}
                        className="shelf-seg-btn active"
                        style={{
                          height: compact ? 25 : 28,
                          fontSize: compact ? 9.5 : 10.5,
                          padding: "0 9px",
                          background: "var(--accent)",
                          borderColor: "var(--accent-border)",
                          color: "#ffffff",
                        }}
                      >
                        {t("conn.join")}
                      </button>
                    </form>
                  )}
                </div>
              );
            })
          )
        ) : btState.devices.length === 0 ? (
          <div
            className="glass-tile"
            style={{
              padding: compact ? 12 : 16,
              textAlign: "center",
              fontSize: compact ? 11 : 12,
              color: "var(--text-secondary)",
            }}
          >
            {t("conn.noBtDevices")}
          </div>
        ) : (
          btState.devices.map((dev, idx) => {
            const devKey = dev.containerId || dev.id || "";
            const isBusy = busyDeviceId === devKey;
            const hasBattery =
              dev.connected &&
              dev.batteryPct != null &&
              Number.isFinite(dev.batteryPct) &&
              dev.batteryPct >= 0;
            const canToggle = Boolean(dev.isAudio);

            return (
              <div
                key={dev.containerId || dev.id}
                className="shelf-row stagger-item"
                style={{
                  ["--stagger-i" as string]: Math.min(idx, 10),
                  padding: compact ? "5px 8px" : "7px 10px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  background: dev.connected
                    ? "rgba(96, 165, 250, 0.16)"
                    : "rgba(255, 255, 255, 0.055)",
                  borderColor: dev.connected
                    ? "rgba(147, 197, 253, 0.42)"
                    : "rgba(255, 255, 255, 0.09)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
                  <span
                    style={{
                      width: compact ? 24 : 28,
                      height: compact ? 24 : 28,
                      borderRadius: "50%",
                      background: dev.connected ? "rgba(96, 165, 250, 0.85)" : "rgba(255,255,255,0.1)",
                      color: dev.connected ? "#0f172a" : "rgba(255,255,255,0.85)",
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      flexShrink: 0,
                    }}
                  >
                    {isBusy ? (
                      <Loader2 size={12} className="spin-anim" />
                    ) : (
                      renderBluetoothCategoryIcon(dev.category, compact ? 12 : 14)
                    )}
                  </span>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        fontSize: compact ? 11 : 12,
                        fontWeight: dev.connected ? 650 : 550,
                        color: "#ffffff",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                      title={dev.name}
                    >
                      {dev.name}
                    </div>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        fontSize: compact ? 9.5 : 10,
                        color: dev.connected ? "rgba(191, 219, 254, 0.92)" : "var(--text-secondary)",
                      }}
                    >
                      <span>{dev.connected ? t("conn.connected") : t("conn.paired")}</span>
                      {hasBattery && (
                        <span
                          className="tabular-nums"
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 2.5,
                            color:
                              (dev.batteryPct ?? 100) <= 20
                                ? "#fca5a5"
                                : "rgba(255,255,255,0.78)",
                          }}
                        >
                          <Battery size={11} />
                          {Math.round(dev.batteryPct ?? 0)}%
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {canToggle ? (
                  <button
                    type="button"
                    className="shelf-seg-btn"
                    disabled={busyKey !== null || busyDeviceId !== null}
                    onClick={() => void handleToggleBtDevice(dev)}
                    style={{
                      fontSize: compact ? 9.5 : 10.5,
                      padding: compact ? "3px 8px" : "4px 10px",
                      background: dev.connected ? "rgba(255,255,255,0.14)" : undefined,
                      color: dev.connected ? "#ffffff" : undefined,
                      flexShrink: 0,
                    }}
                  >
                    {isBusy ? (
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                        <Loader2 size={10} className="spin-anim" />
                        {pendingConnectTarget ? t("conn.connecting") : t("conn.disconnecting")}
                      </span>
                    ) : dev.connected ? (
                      t("conn.disconnect")
                    ) : (
                      t("conn.connect")
                    )}
                  </button>
                ) : (
                  <span
                    style={{
                      fontSize: compact ? 9.5 : 10,
                      fontWeight: 600,
                      padding: compact ? "2.5px 7px" : "3px 8px",
                      borderRadius: 999,
                      background: dev.connected
                        ? "rgba(96, 165, 250, 0.22)"
                        : "rgba(255, 255, 255, 0.08)",
                      border: dev.connected
                        ? "1px solid rgba(147, 197, 253, 0.4)"
                        : "1px solid rgba(255, 255, 255, 0.12)",
                      color: dev.connected
                        ? "rgba(219, 234, 254, 0.95)"
                        : "var(--text-secondary)",
                      flexShrink: 0,
                    }}
                  >
                    {dev.connected ? t("conn.connected") : t("conn.paired")}
                  </span>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Footer link to Windows Settings */}
      <div
        style={{
          display: "flex",
          justifyContent: "flex-end",
          flexShrink: 0,
          paddingTop: 1,
        }}
      >
        <button
          type="button"
          className="submenu-settings-link"
          onClick={() => {
            void invoke("open_system_uri", { uri: settingsUri }).catch(() => {});
          }}
          style={{
            border: "none",
            background: "transparent",
            color: "var(--text-secondary)",
            fontSize: compact ? 10 : 11,
            fontWeight: 550,
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            cursor: "pointer",
            padding: "2px 4px",
            borderRadius: 6,
            transition: "color 140ms ease",
          }}
        >
          <span>{isWifi ? t("conn.wifiSettings") : t("conn.btSettings")}</span>
          <ExternalLink size={10} />
        </button>
      </div>
    </div>
  );
}
