import {
  Bluetooth,
  Camera,
  ChevronRight,
  Headphones,
  Leaf,
  Loader2,
  Mic,
  MicOff,
  Moon,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLiquidTapRipple } from "../../components/useLiquidTapRipple";
import { createTranslator, type ResolvedLanguage } from "../../shared/i18n";
import { NOTCH_I18N } from "../../shared/i18n/notch";
import type { NotchLiquidUiStyle } from "../../shared/settings";

export interface NotchControlQuickTilesProps {
  lang: ResolvedLanguage;
  liquidStyle: NotchLiquidUiStyle;
  wifiConnected: boolean;
  wifiSsid: string;
  wifiQualityLabel: string;
  btRadioAvailable: boolean;
  btRadioOn: boolean;
  btPending: boolean;
  btConnectedNames: string[];
  btSubtitle: string;
  audioMuted: boolean;
  energySaverOn: boolean;
  energyBusy: boolean;
  dndEnabled: boolean;
  micMuted: boolean;
  onOpenWifiSubmenu: () => void;
  onOpenBluetoothSubmenu: () => void;
  onQuickToggleBt: () => void;
  onScreenshot: () => void;
  onToggleMute: () => void;
  onToggleEnergySaver: () => void;
  onToggleDnd: () => void;
  onToggleMic: () => void;
  onOpenAudioSubmenu: () => void;
}

export function NotchControlQuickTiles({
  lang,
  liquidStyle,
  wifiConnected,
  wifiSsid,
  wifiQualityLabel,
  btRadioAvailable,
  btRadioOn,
  btPending,
  btConnectedNames,
  btSubtitle,
  audioMuted,
  energySaverOn,
  energyBusy,
  dndEnabled,
  micMuted,
  onOpenWifiSubmenu,
  onOpenBluetoothSubmenu,
  onQuickToggleBt,
  onScreenshot,
  onToggleMute,
  onToggleEnergySaver,
  onToggleDnd,
  onToggleMic,
  onOpenAudioSubmenu,
}: NotchControlQuickTilesProps) {
  const t = useMemo(() => createTranslator(NOTCH_I18N, lang), [lang]);
  const tapRipple = useLiquidTapRipple(liquidStyle);

  // One-shot pulse seqs so icon micro-gestures fire only on state transitions (never idle loops)
  const [pulseSeq, setPulseSeq] = useState({
    wifi: 0,
    bt: 0,
    mute: 0,
    saver: 0,
    dnd: 0,
    mic: 0,
    shot: 0,
    audio: 0,
  });
  const [activeTilePulse, setActiveTilePulse] = useState<string | null>(null);
  const pulseTimerRef = useRef<number | null>(null);
  const prevRef = useRef({ wifiConnected, btRadioOn, audioMuted, energySaverOn, dndEnabled, micMuted });

  const triggerPulse = (key: keyof typeof pulseSeq) => {
    setPulseSeq((prev) => ({ ...prev, [key]: prev[key] + 1 }));
    setActiveTilePulse(key);
    if (pulseTimerRef.current !== null) {
      window.clearTimeout(pulseTimerRef.current);
    }
    pulseTimerRef.current = window.setTimeout(() => {
      pulseTimerRef.current = null;
      setActiveTilePulse(null);
    }, 460);
  };

  useEffect(() => {
    const p = prevRef.current;
    if (p.wifiConnected !== wifiConnected) triggerPulse("wifi");
    if (p.btRadioOn !== btRadioOn) triggerPulse("bt");
    if (p.audioMuted !== audioMuted) triggerPulse("mute");
    if (p.energySaverOn !== energySaverOn) triggerPulse("saver");
    if (p.dndEnabled !== dndEnabled) triggerPulse("dnd");
    if (p.micMuted !== micMuted) triggerPulse("mic");
    prevRef.current = { wifiConnected, btRadioOn, audioMuted, energySaverOn, dndEnabled, micMuted };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wifiConnected, btRadioOn, audioMuted, energySaverOn, dndEnabled, micMuted]);

  useEffect(() => {
    return () => {
      if (pulseTimerRef.current !== null) {
        window.clearTimeout(pulseTimerRef.current);
      }
    };
  }, []);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, minHeight: 0 }}>
      {/* Arriba: Wi-Fi + Bluetooth */}
      <div style={{ flex: 1, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 7, minHeight: 0 }}>
        <button
          type="button"
          className={`cc-tile-btn liquid-tap-target${activeTilePulse === "wifi" ? " is-active-pulse" : ""}`}
          onPointerDown={tapRipple.onPointerDown}
          onClick={onOpenWifiSubmenu}
          style={{
            padding: "6px 8px",
            gap: 3,
            borderRadius: 14,
            alignItems: "flex-start",
            justifyContent: "center",
            textAlign: "left",
          }}
          title={
            wifiConnected
              ? t("control.wifiConnected", {
                  ssid: wifiSsid || t("control.connected"),
                  quality: wifiQualityLabel,
                })
              : t("control.wifiOpen")
          }
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", gap: 4 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0 }}>
              <span
                key={`wifi-ico-${pulseSeq.wifi}`}
                className={pulseSeq.wifi > 0 ? "liquid-icon-signal is-active" : undefined}
                style={{
                  width: 22,
                  height: 22,
                  borderRadius: "50%",
                  background: wifiConnected ? "var(--accent)" : "rgba(255,255,255,0.14)",
                  color: "#ffffff",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                {wifiConnected ? <Wifi size={11.5} /> : <WifiOff size={11.5} />}
              </span>
              <span style={{ fontSize: 11, fontWeight: 650 }}>Wi-Fi</span>
            </div>
            <ChevronRight size={11} opacity={0.5} style={{ flexShrink: 0 }} />
          </div>
          <span
            style={{
              fontSize: 9.5,
              color: "var(--text-secondary)",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              width: "100%",
              paddingLeft: 1,
            }}
          >
            {wifiConnected ? wifiSsid || t("control.connected") : t("control.noNetwork")}
          </span>
        </button>

        <div
          className={`cc-tile-btn liquid-tap-target${activeTilePulse === "bt" ? " is-active-pulse" : ""}`}
          onPointerDown={tapRipple.onPointerDown}
          style={{
            padding: "6px 8px",
            gap: 3,
            borderRadius: 14,
            flexDirection: "column",
            alignItems: "stretch",
            justifyContent: "center",
            minWidth: 0,
            cursor: "default",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              width: "100%",
              gap: 5,
              minWidth: 0,
            }}
          >
            <button
              type="button"
              disabled={btPending || !btRadioAvailable}
              onClick={(e) => {
                e.stopPropagation();
                onQuickToggleBt();
              }}
              aria-label={btRadioOn ? t("control.btTurnOff") : t("control.btTurnOn")}
              aria-pressed={btRadioOn}
              title={
                !btRadioAvailable
                  ? t("control.btUnavailableTooltip")
                  : btRadioOn
                  ? t("control.btTurnOff")
                  : t("control.btTurnOn")
              }
              style={{
                width: 22,
                height: 22,
                borderRadius: "50%",
                border: "none",
                padding: 0,
                background: btRadioOn ? "rgba(96, 165, 250, 0.30)" : "rgba(255,255,255,0.14)",
                color: btRadioOn ? "#93c5fd" : "rgba(255,255,255,0.55)",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                cursor: btPending || !btRadioAvailable ? "not-allowed" : "pointer",
                flexShrink: 0,
                transition: "background 140ms ease, color 140ms ease",
              }}
            >
              {btPending ? (
                <Loader2 size={11} className="spin-anim" />
              ) : (
                <span
                  key={`bt-ico-${pulseSeq.bt}`}
                  className={pulseSeq.bt > 0 ? "liquid-icon-signal is-active" : undefined}
                  style={{ display: "inline-flex" }}
                >
                  <Bluetooth size={11.5} />
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={onOpenBluetoothSubmenu}
              title={
                btConnectedNames.length > 0
                  ? `Bluetooth: ${btConnectedNames.join(", ")}`
                  : t("control.btOpen")
              }
              style={{
                flex: 1,
                minWidth: 0,
                border: "none",
                background: "transparent",
                color: "inherit",
                fontFamily: "inherit",
                padding: 0,
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 2,
                textAlign: "left",
              }}
            >
              <span
                style={{
                  fontSize: 10.6,
                  fontWeight: 650,
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                Bluetooth
              </span>
              <ChevronRight size={11} opacity={0.5} style={{ flexShrink: 0 }} />
            </button>
          </div>

          <button
            type="button"
            onClick={onOpenBluetoothSubmenu}
            title={btConnectedNames.length > 0 ? btConnectedNames.join(", ") : btSubtitle}
            style={{
              width: "100%",
              border: "none",
              background: "transparent",
              fontFamily: "inherit",
              padding: "0 0 0 1px",
              cursor: "pointer",
              textAlign: "left",
              fontSize: 9.5,
              color: btConnectedNames.length > 0 ? "#bfdbfe" : "var(--text-secondary)",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              display: "block",
            }}
          >
            {btSubtitle}
          </button>
        </div>
      </div>

      {/* Abajo: 3×2 acciones rápidas (Captura, Silenciar, Ahorro, No Molestar, Micrófono, Audio) */}
      <div
        style={{
          height: 62,
          display: "grid",
          gridTemplateColumns: "repeat(3, 1fr)",
          gridTemplateRows: "repeat(2, 1fr)",
          gap: 4,
          flexShrink: 0,
        }}
      >
        <button
          type="button"
          className={`cc-tile-btn liquid-tap-target${activeTilePulse === "shot" ? " is-active-pulse" : ""}`}
          onPointerDown={tapRipple.onPointerDown}
          onClick={() => {
            triggerPulse("shot");
            onScreenshot();
          }}
          style={{
            padding: "0 4px",
            borderRadius: 10,
            flexDirection: "row",
            justifyContent: "center",
            gap: 3.5,
            fontSize: 9.2,
            fontWeight: 620,
            minWidth: 0,
          }}
          title={t("control.tile.screenshotTooltip")}
        >
          <span
            key={`shot-ico-${pulseSeq.shot}`}
            className={pulseSeq.shot > 0 ? "liquid-icon-pop is-active" : undefined}
            style={{ display: "inline-flex", flexShrink: 0 }}
          >
            <Camera size={11.5} />
          </span>
          <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {t("control.tile.screenshot")}
          </span>
        </button>

        <button
          type="button"
          className={`cc-tile-btn liquid-tap-target${audioMuted ? " active" : ""}${
            activeTilePulse === "mute" ? " is-active-pulse" : ""
          }`}
          onPointerDown={tapRipple.onPointerDown}
          onClick={onToggleMute}
          style={{
            padding: "0 4px",
            borderRadius: 10,
            flexDirection: "row",
            justifyContent: "center",
            gap: 3.5,
            fontSize: 9.2,
            fontWeight: 620,
            minWidth: 0,
          }}
          aria-pressed={audioMuted}
          title={audioMuted ? t("control.tile.unmuteTooltip") : t("control.tile.muteTooltip")}
        >
          <span
            key={`mute-ico-${pulseSeq.mute}`}
            className={pulseSeq.mute > 0 ? "liquid-icon-pop is-active" : undefined}
            style={{ display: "inline-flex", flexShrink: 0 }}
          >
            {audioMuted ? <VolumeX size={11.5} /> : <Volume2 size={11.5} />}
          </span>
          <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {t("control.tile.mute")}
          </span>
        </button>

        <button
          type="button"
          className={`cc-tile-btn liquid-tap-target${energySaverOn ? " active" : ""}${
            activeTilePulse === "saver" ? " is-active-pulse" : ""
          }`}
          onPointerDown={tapRipple.onPointerDown}
          onClick={onToggleEnergySaver}
          disabled={energyBusy}
          style={{
            padding: "0 4px",
            borderRadius: 10,
            flexDirection: "row",
            justifyContent: "center",
            gap: 3.5,
            fontSize: 9.2,
            fontWeight: 620,
            minWidth: 0,
            background: energySaverOn ? "rgba(52, 211, 153, 0.88)" : undefined,
            borderColor: energySaverOn ? "rgba(110, 231, 183, 0.9)" : undefined,
            color: energySaverOn ? "#062118" : undefined,
          }}
          aria-pressed={energySaverOn}
          title={energySaverOn ? t("control.tile.saverOffTooltip") : t("control.tile.saverOnTooltip")}
        >
          <span
            key={`saver-ico-${pulseSeq.saver}`}
            className={pulseSeq.saver > 0 ? "liquid-icon-pop is-active" : undefined}
            style={{ display: "inline-flex", flexShrink: 0 }}
          >
            <Leaf size={11.5} />
          </span>
          <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {t("control.tile.saver")}
          </span>
        </button>

        <button
          type="button"
          className={`cc-tile-btn liquid-tap-target${dndEnabled ? " active" : ""}${
            activeTilePulse === "dnd" ? " is-active-pulse" : ""
          }`}
          onPointerDown={tapRipple.onPointerDown}
          onClick={onToggleDnd}
          style={{
            padding: "0 4px",
            borderRadius: 10,
            flexDirection: "row",
            justifyContent: "center",
            gap: 3.5,
            fontSize: 9,
            fontWeight: 620,
            minWidth: 0,
            background: dndEnabled ? "rgba(139, 92, 246, 0.38)" : undefined,
            borderColor: dndEnabled ? "rgba(167, 139, 250, 0.65)" : undefined,
            color: dndEnabled ? "#ede9fe" : undefined,
          }}
          aria-pressed={dndEnabled}
          title={dndEnabled ? t("control.tile.dndOffTooltip") : t("control.tile.dndOnTooltip")}
        >
          <span
            key={`dnd-ico-${pulseSeq.dnd}`}
            className={pulseSeq.dnd > 0 ? "liquid-icon-moon is-active" : undefined}
            style={{ display: "inline-flex", flexShrink: 0 }}
          >
            <Moon size={11} />
          </span>
          <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {t("control.tile.dnd")}
          </span>
        </button>

        <button
          type="button"
          className={`cc-tile-btn liquid-tap-target${micMuted ? " active" : ""}${
            activeTilePulse === "mic" ? " is-active-pulse" : ""
          }`}
          onPointerDown={tapRipple.onPointerDown}
          onClick={onToggleMic}
          style={{
            padding: "0 4px",
            borderRadius: 10,
            flexDirection: "row",
            justifyContent: "center",
            gap: 3.5,
            fontSize: 9,
            fontWeight: 620,
            minWidth: 0,
            background: micMuted ? "rgba(239, 68, 68, 0.32)" : undefined,
            borderColor: micMuted ? "rgba(248, 113, 113, 0.55)" : undefined,
            color: micMuted ? "#fecaca" : undefined,
          }}
          aria-pressed={micMuted}
          title={micMuted ? t("control.tile.micOnTooltip") : t("control.tile.micOffTooltip")}
        >
          <span
            key={`mic-ico-${pulseSeq.mic}`}
            className={pulseSeq.mic > 0 ? "liquid-icon-mic is-active" : undefined}
            style={{ display: "inline-flex", flexShrink: 0 }}
          >
            {micMuted ? <MicOff size={11} /> : <Mic size={11} />}
          </span>
          <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {t("control.tile.mic")}
          </span>
        </button>

        <button
          type="button"
          className={`cc-tile-btn liquid-tap-target${activeTilePulse === "audio" ? " is-active-pulse" : ""}`}
          onPointerDown={tapRipple.onPointerDown}
          onClick={() => {
            triggerPulse("audio");
            onOpenAudioSubmenu();
          }}
          style={{
            padding: "0 4px",
            borderRadius: 10,
            flexDirection: "row",
            justifyContent: "center",
            gap: 3.5,
            fontSize: 9.2,
            fontWeight: 620,
            minWidth: 0,
          }}
          title={t("control.tile.audioTooltip")}
        >
          <span
            key={`audio-ico-${pulseSeq.audio}`}
            className={pulseSeq.audio > 0 ? "liquid-icon-pop is-active" : undefined}
            style={{ display: "inline-flex", flexShrink: 0 }}
          >
            <Headphones size={11.5} />
          </span>
          <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {t("control.tile.audio")}
          </span>
        </button>
      </div>
    </div>
  );
}
