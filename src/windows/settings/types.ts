import {
  Activity,
  CalendarDays,
  CheckSquare,
  Clock,
  CloudSun,
  Music2,
  StickyNote,
  Timer,
  Wifi,
} from "lucide-react";
import { createElement, type ReactNode } from "react";
import type { GlassCapsule, OpticsPreset } from "../../engine/LiquidGlassCanvas";
import { createTranslator, type ResolvedLanguage } from "../../shared/i18n";
import { SETTINGS_I18N, type SettingsI18nKey } from "../../shared/i18n/settings";
import type { Diagnostics } from "../notch/MetricsTab";

export type { Diagnostics };

export type SettingsSection =
  | "overview"
  | "optics"
  | "dock"
  | "notch"
  | "edge"
  | "widgets"
  | "system";
export type SettingsOrigin = "notch" | "dock" | "center";

export interface SettingsSourceCapsule {
  x: number;
  y: number;
  w: number;
  h: number;
  radius: number;
  topFillet?: number;
  sourceSplit?: number;
}

export function parseInitialSourceCapsule(
  params: URLSearchParams
): SettingsSourceCapsule | null {
  const sx = Number(params.get("sx"));
  const sy = Number(params.get("sy"));
  const sw = Number(params.get("sw"));
  const sh = Number(params.get("sh"));
  const sr = Number(params.get("sr"));
  const rawSf = params.get("sf");
  const sf = rawSf === null ? 0 : Number(rawSf);
  const rawSs = params.get("ss");
  const ss = rawSs === null ? 0 : Number(rawSs);
  if (
    !Number.isFinite(sx) ||
    !Number.isFinite(sy) ||
    !Number.isFinite(sw) ||
    !Number.isFinite(sh) ||
    !Number.isFinite(sr) ||
    !Number.isFinite(sf) ||
    !Number.isFinite(ss) ||
    sw <= 1 ||
    sh <= 1
  ) {
    return null;
  }
  return {
    x: sx,
    y: sy,
    w: sw,
    h: sh,
    radius: Math.max(0, Math.min(40, sr)),
    topFillet: Math.max(0, Math.min(24, sf)),
    ...(ss > 0.01 ? { sourceSplit: Math.max(0, Math.min(1, ss)) } : {}),
  };
}

export interface BrightnessProbe {
  level: number;
  supported: boolean;
  source: string;
  wmiCount?: number;
  ddcCount?: number;
}

export interface AppMemoryStats {
  rustRamMb: number;
  webviewRamMb: number;
  totalRamMb: number;
  processCount: number;
}

export interface UpdateCheckResultDto {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  pubDate: string;
  notes: string;
  downloadUrl: string;
  sha256: string;
  sizeBytes: number;
  releaseUrl: string;
  checkedAtMs: number;
  source: string;
}

export interface UpdateProgressDto {
  stage: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  message: string;
}

export interface MonitorInfoDto {
  index: number;
  deviceName: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
  workX: number;
  workY: number;
  workW: number;
  workH: number;
  scale: number;
  isPrimary: boolean;
}

export function parseOrigin(origin?: string | null): SettingsOrigin {
  if (origin === "notch" || origin === "dock" || origin === "center") {
    return origin;
  }
  return "center";
}

export function getOriginCapsule(origin: SettingsOrigin, w: number, h: number): GlassCapsule {
  if (origin === "notch") {
    return { x: (w - 200) / 2, y: 6, w: 200, h: 42, radius: 24 };
  }
  if (origin === "dock") {
    return { x: (w - 224) / 2, y: h - 52, w: 224, h: 46, radius: 24 };
  }
  return { x: (w - 340) / 2, y: (h - 240) / 2, w: 340, h: 240, radius: 28 };
}

export function applyShellEmergeStyle(
  el: HTMLDivElement | null,
  origin: SettingsOrigin,
  pW: number,
  pY: number,
  contentAlpha: number
) {
  if (!el) return;
  const p = Math.max(0, Math.min(1, Math.min(pW, pY)));
  const maxP = Math.max(pW, pY);
  const overshoot = maxP > 1 ? Math.min(0.012, (maxP - 1) * 0.55) : 0;
  const scale = 0.93 + 0.07 * p + overshoot;
  const translateY =
    origin === "notch"
      ? -16 * (1 - p)
      : origin === "dock"
      ? 18 * (1 - p)
      : 12 * (1 - p);
  el.style.transformOrigin =
    origin === "notch" ? "50% 0%" : origin === "dock" ? "50% 100%" : "50% 50%";
  el.style.willChange = "transform, opacity";
  el.style.transform = `translate3d(0, ${translateY.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
  el.style.opacity = Math.max(0, Math.min(1, contentAlpha)).toFixed(3);
}

export function extractFolderName(rawPath: string, fallback = "Carpeta"): string {
  const cleaned = rawPath.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return fallback;
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cleaned;
}

export const HOURS_24 = Array.from({ length: 24 }, (_, h) => h);

export const VALID_SECTIONS: SettingsSection[] = [
  "overview",
  "optics",
  "dock",
  "notch",
  "edge",
  "widgets",
  "system",
];

export function parseInitialSection(tab: string | null): SettingsSection {
  if (tab && (VALID_SECTIONS as string[]).includes(tab)) {
    return tab as SettingsSection;
  }
  return "overview";
}

export interface SwatchDef {
  hex: string;
  name: string;
  labelKey: SettingsI18nKey;
}

export const ACCENT_SWATCHES: SwatchDef[] = [
  { hex: "#38bdf8", name: "Azul Cielo", labelKey: "accent.sky" },
  { hex: "#818cf8", name: "Índigo", labelKey: "accent.indigo" },
  { hex: "#a855f7", name: "Amatista", labelKey: "accent.amethyst" },
  { hex: "#ec4899", name: "Magenta", labelKey: "accent.magenta" },
  { hex: "#34d399", name: "Esmeralda", labelKey: "accent.emerald" },
  { hex: "#fbbf24", name: "Ámbar", labelKey: "accent.amber" },
  { hex: "#f87171", name: "Coral", labelKey: "accent.coral" },
];

export const ACCENT_PRESETS = ACCENT_SWATCHES;

export const TINT_SWATCHES: SwatchDef[] = [
  { hex: "#0e1016", name: "Obsidiana", labelKey: "tint.obsidian" },
  { hex: "#0c1324", name: "Noche Azul", labelKey: "tint.nightBlue" },
  { hex: "#141022", name: "Ciruela", labelKey: "tint.plum" },
  { hex: "#0b1716", name: "Bosque", labelKey: "tint.forest" },
  { hex: "#18181b", name: "Grafito", labelKey: "tint.graphite" },
  { hex: "#1b1412", name: "Cálido", labelKey: "tint.warm" },
];

export function getAccentSwatches(lang: ResolvedLanguage): Array<{ hex: string; name: string }> {
  const t = createTranslator(SETTINGS_I18N, lang);
  return ACCENT_SWATCHES.map((sw) => ({ hex: sw.hex, name: t(sw.labelKey) }));
}

export function getTintSwatches(lang: ResolvedLanguage): Array<{ hex: string; name: string }> {
  const t = createTranslator(SETTINGS_I18N, lang);
  return TINT_SWATCHES.map((sw) => ({ hex: sw.hex, name: t(sw.labelKey) }));
}

export function getLocalizedOpticsPreset(
  preset: OpticsPreset,
  lang: ResolvedLanguage
): { name: string; desc: string } {
  const t = createTranslator(SETTINGS_I18N, lang);
  const nameKey = `preset.${preset.id}.name` as SettingsI18nKey;
  const descKey = `preset.${preset.id}.desc` as SettingsI18nKey;
  if (nameKey in SETTINGS_I18N.es && descKey in SETTINGS_I18N.es) {
    return { name: t(nameKey), desc: t(descKey) };
  }
  return { name: preset.name, desc: preset.desc };
}

export interface WidgetCatalogEntry {
  kind: string;
  label: string;
  desc: string;
  labelKey: SettingsI18nKey;
  descKey: SettingsI18nKey;
  icon: ReactNode;
}

export const WIDGET_CATALOG: WidgetCatalogEntry[] = [
  {
    kind: "clock",
    label: "Reloj y Fecha",
    desc: "Hora y calendario minimalista",
    labelKey: "widget.clock.label",
    descKey: "widget.clock.desc",
    icon: createElement(Clock, { size: 15, color: "#38bdf8" }),
  },
  {
    kind: "music",
    label: "Reproductor SMTC",
    desc: "Carátula y controles multimedia",
    labelKey: "widget.music.label",
    descKey: "widget.music.desc",
    icon: createElement(Music2, { size: 15, color: "#a78bfa" }),
  },
  {
    kind: "metrics",
    label: "CPU / GPU / RAM",
    desc: "Telemetría en vivo del sistema",
    labelKey: "widget.metrics.label",
    descKey: "widget.metrics.desc",
    icon: createElement(Activity, { size: 15, color: "#34d399" }),
  },
  {
    kind: "pomodoro",
    label: "Pomodoro",
    desc: "Sincronizado con el Notch",
    labelKey: "widget.pomodoro.label",
    descKey: "widget.pomodoro.desc",
    icon: createElement(Timer, { size: 15, color: "#fbbf24" }),
  },
  {
    kind: "notes",
    label: "Notas rápidas",
    desc: "Post-it con guardado automático",
    labelKey: "widget.notes.label",
    descKey: "widget.notes.desc",
    icon: createElement(StickyNote, { size: 15, color: "#f472b6" }),
  },
  {
    kind: "todo",
    label: "Lista de tareas",
    desc: "Pendientes rápidos con barra de progreso",
    labelKey: "widget.todo.label",
    descKey: "widget.todo.desc",
    icon: createElement(CheckSquare, { size: 15, color: "#38bdf8" }),
  },
  {
    kind: "weather",
    label: "Clima compacto",
    desc: "Temperatura, condición y humedad en vivo",
    labelKey: "widget.weather.label",
    descKey: "widget.weather.desc",
    icon: createElement(CloudSun, { size: 15, color: "#fde68a" }),
  },
  {
    kind: "calendar",
    label: "Calendario mensual",
    desc: "Navegación de meses con día actual",
    labelKey: "widget.calendar.label",
    descKey: "widget.calendar.desc",
    icon: createElement(CalendarDays, { size: 15, color: "#818cf8" }),
  },
  {
    kind: "network",
    label: "Monitor de red",
    desc: "Descarga, subida y gráfica en vivo",
    labelKey: "widget.network.label",
    descKey: "widget.network.desc",
    icon: createElement(Wifi, { size: 15, color: "#34d399" }),
  },
];

export function getWidgetCatalog(
  lang: ResolvedLanguage
): Array<{ kind: string; label: string; desc: string; icon: ReactNode }> {
  const t = createTranslator(SETTINGS_I18N, lang);
  return WIDGET_CATALOG.map((item) => ({
    kind: item.kind,
    label: t(item.labelKey),
    desc: t(item.descKey),
    icon: item.icon,
  }));
}
