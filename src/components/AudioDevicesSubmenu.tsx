import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  ArrowLeft,
  Check,
  ExternalLink,
  Headphones,
  Loader2,
  Mic,
  MicOff,
  RefreshCw,
  Speaker,
  Volume2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createTranslator, resolveLanguage, type ResolvedLanguage } from "../shared/i18n";
import { APPS_I18N } from "../shared/i18n/apps";

export interface AudioDeviceItem {
  id: string;
  name: string;
  isDefault: boolean;
  kind: "output" | "input";
  formFactor?: string;
}

interface NormalizedAudioDevices {
  outputs: AudioDeviceItem[];
  inputs: AudioDeviceItem[];
  micMuted: boolean;
}

export interface AudioDevicesSubmenuProps {
  compact?: boolean;
  lang?: ResolvedLanguage;
  onBack: () => void;
  onStatusChanged?: () => void;
}

function normalizeAudioDevicesPayload(raw: unknown): NormalizedAudioDevices {
  const outputs: AudioDeviceItem[] = [];
  const inputs: AudioDeviceItem[] = [];
  let micMuted = false;

  const mapItem = (item: Record<string, unknown>, fallbackKind: "output" | "input"): AudioDeviceItem | null => {
    const id = typeof item.id === "string" ? item.id : "";
    const name = typeof item.name === "string" ? item.name : id;
    if (!id && !name) return null;
    const rawKind = String(item.kind ?? item.flow ?? item.direction ?? "").toLowerCase();
    const isInput =
      item.isInput === true ||
      rawKind === "input" ||
      rawKind === "capture" ||
      rawKind === "recording" ||
      fallbackKind === "input";
    return {
      id,
      name,
      isDefault: Boolean(item.isDefault ?? item.default ?? item.active),
      kind: isInput ? "input" : "output",
      formFactor: typeof item.formFactor === "string" ? item.formFactor : undefined,
    };
  };

  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") continue;
      const obj = entry as Record<string, unknown>;
      const mapped = mapItem(obj, "output");
      if (!mapped) continue;
      if (mapped.kind === "input") {
        inputs.push(mapped);
        if (mapped.isDefault && obj.muted === true) micMuted = true;
      } else {
        outputs.push(mapped);
      }
    }
  } else if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.micMuted === "boolean") {
      micMuted = obj.micMuted;
    } else if (typeof obj.inputMuted === "boolean") {
      micMuted = obj.inputMuted;
    }
    const rawOutputs = Array.isArray(obj.outputs)
      ? obj.outputs
      : Array.isArray(obj.renderDevices)
      ? obj.renderDevices
      : [];
    const rawInputs = Array.isArray(obj.inputs)
      ? obj.inputs
      : Array.isArray(obj.captureDevices)
      ? obj.captureDevices
      : [];
    for (const entry of rawOutputs) {
      if (!entry || typeof entry !== "object") continue;
      const mapped = mapItem(entry as Record<string, unknown>, "output");
      if (mapped) outputs.push(mapped);
    }
    for (const entry of rawInputs) {
      if (!entry || typeof entry !== "object") continue;
      const mapped = mapItem(entry as Record<string, unknown>, "input");
      if (mapped) inputs.push(mapped);
    }
  }

  return { outputs, inputs, micMuted };
}

function renderOutputIcon(name: string, formFactor?: string, size = 14) {
  const haystack = `${name} ${formFactor ?? ""}`.toLowerCase();
  if (
    haystack.includes("headphone") ||
    haystack.includes("headset") ||
    haystack.includes("auricular") ||
    haystack.includes("audífono") ||
    haystack.includes("audifono") ||
    haystack.includes("earbud") ||
    haystack.includes("airpod") ||
    haystack.includes("bluetooth")
  ) {
    return <Headphones size={size} />;
  }
  return <Speaker size={size} />;
}

export function mergeAudioDeviceList(
  prev: AudioDeviceItem[],
  incoming: AudioDeviceItem[]
): AudioDeviceItem[] {
  if (prev.length === 0) return incoming;
  const incomingMap = new Map<string, AudioDeviceItem>();
  for (const item of incoming) {
    incomingMap.set(item.id, item);
  }
  const merged: AudioDeviceItem[] = [];
  const seen = new Set<string>();
  for (const oldItem of prev) {
    const updated = incomingMap.get(oldItem.id);
    if (updated) {
      merged.push(updated);
      seen.add(oldItem.id);
    }
  }
  for (const item of incoming) {
    if (!seen.has(item.id)) {
      merged.push(item);
    }
  }
  return merged;
}

export function AudioDevicesSubmenu({
  compact = false,
  lang,
  onBack,
  onStatusChanged,
}: AudioDevicesSubmenuProps) {
  const resolvedLang = lang ?? resolveLanguage("auto");
  const t = createTranslator(APPS_I18N, resolvedLang);
  const tRef = useRef(t);
  tRef.current = t;
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [busyIndicatorId, setBusyIndicatorId] = useState<string | null>(null);
  const [justSelectedId, setJustSelectedId] = useState<string | null>(null);
  const [micBusy, setMicBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [outputs, setOutputs] = useState<AudioDeviceItem[]>([]);
  const [inputs, setInputs] = useState<AudioDeviceItem[]>([]);
  const [micMuted, setMicMuted] = useState(false);
  const mountedRef = useRef(true);
  const busyTimerRef = useRef<number | null>(null);
  const selectGlowTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (busyTimerRef.current !== null) {
        window.clearTimeout(busyTimerRef.current);
        busyTimerRef.current = null;
      }
      if (selectGlowTimerRef.current !== null) {
        window.clearTimeout(selectGlowTimerRef.current);
        selectGlowTimerRef.current = null;
      }
    };
  }, []);

  const loadDevices = useCallback(async (opts?: { silent?: boolean }) => {
    const silent = Boolean(opts?.silent);
    if (!silent && mountedRef.current) {
      setLoading(true);
      setErrorMsg(null);
    }
    try {
      const raw = await invoke<unknown>("list_audio_devices");
      const parsed = normalizeAudioDevicesPayload(raw);
      if (mountedRef.current) {
        setOutputs((prev) => mergeAudioDeviceList(prev, parsed.outputs));
        setInputs((prev) => mergeAudioDeviceList(prev, parsed.inputs));
        setMicMuted(parsed.micMuted);
      }
    } catch (err) {
      if (!mountedRef.current || silent) return;
      const msg = typeof err === "string" ? err : err instanceof Error ? err.message : null;
      setErrorMsg(msg || tRef.current("audio.loadError"));
    } finally {
      if (!silent && mountedRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadDevices();
    let cancelled = false;
    const unlistenPromise = listen<unknown>("audio:changed", () => {
      if (cancelled) return;
      void loadDevices({ silent: true });
    });
    return () => {
      cancelled = true;
      void unlistenPromise.then((fn) => fn()).catch(() => {});
    };
  }, [loadDevices]);

  const handleSelectDevice = async (dev: AudioDeviceItem) => {
    if (dev.isDefault || busyId !== null) return;
    const prevOutputs = outputs;
    const prevInputs = inputs;
    setBusyId(dev.id);
    setErrorMsg(null);

    // Optimistic transition so the active highlight, icon badge, and check glide immediately.
    if (dev.kind === "output") {
      setOutputs((prev) => prev.map((d) => ({ ...d, isDefault: d.id === dev.id })));
    } else {
      setInputs((prev) => prev.map((d) => ({ ...d, isDefault: d.id === dev.id })));
    }
    setJustSelectedId(dev.id);
    if (selectGlowTimerRef.current !== null) {
      window.clearTimeout(selectGlowTimerRef.current);
    }
    selectGlowTimerRef.current = window.setTimeout(() => {
      selectGlowTimerRef.current = null;
      if (mountedRef.current) {
        setJustSelectedId((cur) => (cur === dev.id ? null : cur));
      }
    }, 420);

    // Delay spinner so instant switches never blink the icon into a loader.
    if (busyTimerRef.current !== null) {
      window.clearTimeout(busyTimerRef.current);
    }
    busyTimerRef.current = window.setTimeout(() => {
      busyTimerRef.current = null;
      if (mountedRef.current) {
        setBusyIndicatorId(dev.id);
      }
    }, 140);

    try {
      await invoke("set_default_audio_device", { deviceId: dev.id });
      onStatusChanged?.();
      void loadDevices({ silent: true });
    } catch (err) {
      if (!mountedRef.current) return;
      if (dev.kind === "output") {
        setOutputs(prevOutputs);
      } else {
        setInputs(prevInputs);
      }
      setJustSelectedId(null);
      const msg = typeof err === "string" ? err : err instanceof Error ? err.message : null;
      setErrorMsg(msg || t("audio.switchError", { name: dev.name }));
    } finally {
      if (busyTimerRef.current !== null) {
        window.clearTimeout(busyTimerRef.current);
        busyTimerRef.current = null;
      }
      if (mountedRef.current) {
        setBusyId(null);
        setBusyIndicatorId(null);
      }
    }
  };

  const handleToggleMicMute = async () => {
    if (micBusy) return;
    setMicBusy(true);
    setErrorMsg(null);
    try {
      const result = await invoke<unknown>("toggle_mic_mute");
      if (typeof result === "boolean" && mountedRef.current) {
        setMicMuted(result);
      } else if (mountedRef.current) {
        setMicMuted((v) => !v);
      }
      onStatusChanged?.();
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = typeof err === "string" ? err : err instanceof Error ? err.message : null;
      setErrorMsg(msg || t("audio.micToggleError"));
    } finally {
      if (mountedRef.current) {
        setMicBusy(false);
      }
    }
  };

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
            <Volume2 size={compact ? 13 : 15} color="var(--accent)" />
            {t("audio.title")}
          </span>
        </div>

        <button
          type="button"
          className="shelf-icon-btn"
          disabled={loading || busyId !== null}
          onClick={() => void loadDevices()}
          title={t("conn.refreshDevices")}
          aria-label={t("conn.refreshDevices")}
          style={{
            width: compact ? 24 : 28,
            height: compact ? 24 : 28,
            borderRadius: 999,
            background: "rgba(255,255,255,0.07)",
          }}
        >
          <RefreshCw size={compact ? 12 : 13} className={loading ? "spin-anim" : undefined} />
        </button>
      </div>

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

      <div
        className="glass-scroll"
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
          gap: compact ? 8 : 10,
          paddingRight: 2,
        }}
      >
        {loading && outputs.length === 0 && inputs.length === 0 ? (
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
            <span>{t("audio.loading")}</span>
          </div>
        ) : (
          <>
            {/* Salida de audio */}
            <div style={{ display: "flex", flexDirection: "column", gap: compact ? 4 : 5 }}>
              <div
                style={{
                  fontSize: compact ? 10 : 10.5,
                  fontWeight: 650,
                  letterSpacing: 0.4,
                  textTransform: "uppercase",
                  color: "var(--text-secondary)",
                  paddingLeft: 4,
                }}
              >
                {t("audio.outputHeader")}
              </div>
              {outputs.length === 0 ? (
                <div
                  className="glass-tile"
                  style={{
                    padding: compact ? 10 : 12,
                    textAlign: "center",
                    fontSize: compact ? 10.5 : 11.5,
                    color: "var(--text-secondary)",
                  }}
                >
                  {t("audio.noOutputs")}
                </div>
              ) : (
                outputs.map((dev, idx) => {
                  const showSpinner = busyIndicatorId === dev.id;
                  const rowClass = [
                    "shelf-row",
                    "audio-device-row",
                    "stagger-item",
                    dev.isDefault ? "is-active" : "",
                    justSelectedId === dev.id ? "just-selected" : "",
                  ]
                    .filter(Boolean)
                    .join(" ");
                  return (
                    <button
                      key={`out-${dev.id}`}
                      type="button"
                      className={rowClass}
                      aria-pressed={dev.isDefault}
                      onClick={() => void handleSelectDevice(dev)}
                      style={{
                        ["--stagger-i" as string]: Math.min(idx, 10),
                        width: "100%",
                        padding: compact ? "5px 8px" : "7px 10px",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        cursor: dev.isDefault ? "default" : "pointer",
                        textAlign: "left",
                        color: "#ffffff",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
                        <span
                          className="audio-device-badge"
                          style={{
                            width: compact ? 24 : 28,
                            height: compact ? 24 : 28,
                            borderRadius: "50%",
                            display: "inline-flex",
                            alignItems: "center",
                            justifyContent: "center",
                            flexShrink: 0,
                          }}
                        >
                          {showSpinner ? (
                            <Loader2 size={12} className="spin-anim" />
                          ) : (
                            renderOutputIcon(dev.name, dev.formFactor, compact ? 12 : 14)
                          )}
                        </span>
                        <span
                          style={{
                            fontSize: compact ? 11 : 12,
                            fontWeight: dev.isDefault ? 650 : 530,
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                          title={dev.name}
                        >
                          {dev.name}
                        </span>
                      </div>
                      <span className="audio-device-check" aria-hidden={!dev.isDefault}>
                        <Check size={compact ? 13 : 14} />
                      </span>
                    </button>
                  );
                })
              )}
            </div>

            {/* Entrada / Micrófono */}
            <div style={{ display: "flex", flexDirection: "column", gap: compact ? 4 : 5 }}>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingLeft: 4,
                  paddingRight: 2,
                }}
              >
                <span
                  style={{
                    fontSize: compact ? 10 : 10.5,
                    fontWeight: 650,
                    letterSpacing: 0.4,
                    textTransform: "uppercase",
                    color: "var(--text-secondary)",
                  }}
                >
                  {t("audio.inputHeader")}
                </span>
                <button
                  type="button"
                  disabled={micBusy}
                  onClick={() => void handleToggleMicMute()}
                  className={`shelf-seg-btn audio-mic-toggle${micMuted ? " is-muted" : ""}`}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    fontSize: compact ? 9.5 : 10.5,
                    padding: compact ? "2.5px 7px" : "3px 8px",
                  }}
                  title={micMuted ? t("audio.micUnmute") : t("audio.micMute")}
                >
                  {micBusy ? (
                    <Loader2 size={10} className="spin-anim" />
                  ) : micMuted ? (
                    <MicOff size={10} />
                  ) : (
                    <Mic size={10} />
                  )}
                  {micMuted ? t("audio.muted") : t("audio.active")}
                </button>
              </div>

              {inputs.length === 0 ? (
                <div
                  className="glass-tile"
                  style={{
                    padding: compact ? 10 : 12,
                    textAlign: "center",
                    fontSize: compact ? 10.5 : 11.5,
                    color: "var(--text-secondary)",
                  }}
                >
                  {t("audio.noInputs")}
                </div>
              ) : (
                inputs.map((dev, idx) => {
                  const showSpinner = busyIndicatorId === dev.id;
                  const rowClass = [
                    "shelf-row",
                    "audio-device-row",
                    "stagger-item",
                    dev.isDefault ? "is-active" : "",
                    dev.isDefault && micMuted ? "is-muted" : "",
                    justSelectedId === dev.id ? "just-selected" : "",
                  ]
                    .filter(Boolean)
                    .join(" ");
                  return (
                    <button
                      key={`in-${dev.id}`}
                      type="button"
                      className={rowClass}
                      aria-pressed={dev.isDefault}
                      onClick={() => void handleSelectDevice(dev)}
                      style={{
                        ["--stagger-i" as string]: Math.min(idx, 10),
                        width: "100%",
                        padding: compact ? "5px 8px" : "7px 10px",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        cursor: dev.isDefault ? "default" : "pointer",
                        textAlign: "left",
                        color: "#ffffff",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
                        <span
                          className="audio-device-badge"
                          style={{
                            width: compact ? 24 : 28,
                            height: compact ? 24 : 28,
                            borderRadius: "50%",
                            display: "inline-flex",
                            alignItems: "center",
                            justifyContent: "center",
                            flexShrink: 0,
                          }}
                        >
                          {showSpinner ? (
                            <Loader2 size={12} className="spin-anim" />
                          ) : dev.isDefault && micMuted ? (
                            <MicOff size={compact ? 12 : 14} />
                          ) : (
                            <Mic size={compact ? 12 : 14} />
                          )}
                        </span>
                        <span
                          style={{
                            fontSize: compact ? 11 : 12,
                            fontWeight: dev.isDefault ? 650 : 530,
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                          title={dev.name}
                        >
                          {dev.name}
                        </span>
                      </div>
                      <span className="audio-device-check" aria-hidden={!dev.isDefault}>
                        <Check size={compact ? 13 : 14} />
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </>
        )}
      </div>

      {/* Footer link to Windows Sound Settings */}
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
            void invoke("open_system_uri", { uri: "ms-settings:sound" }).catch(() => {});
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
          <span>{t("audio.settings")}</span>
          <ExternalLink size={10} />
        </button>
      </div>
    </div>
  );
}
