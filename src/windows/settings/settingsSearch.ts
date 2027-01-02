import { createTranslator, type ResolvedLanguage } from "../../shared/i18n";
import { SETTINGS_I18N } from "../../shared/i18n/settings";
import type { SettingsSection } from "./types";

export interface SettingsSearchEntry {
  id: string;
  section: SettingsSection;
  groupId: string;
  title: string;
  subtitle: string;
  keywords: string;
}

export function normalizeSearchText(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildSettingsSearchCatalog(lang: ResolvedLanguage): SettingsSearchEntry[] {
  const t = createTranslator(SETTINGS_I18N, lang);
  return [
    {
      id: "overview-quick",
      section: "overview",
      groupId: "overview-quick",
      title: t("overview.quickToggles"),
      subtitle: t("nav.overview"),
      keywords: "inicio home resumen quick toggles dock notch spotlight dnd startup",
    },
    {
      id: "optics-preview",
      section: "optics",
      groupId: "optics-preview",
      title: t("optics.presetsCard"),
      subtitle: t("nav.optics"),
      keywords: "preset obsidian crystal frosted prism minimal cristal mate neon material",
    },
    {
      id: "optics-colors",
      section: "optics",
      groupId: "optics-colors",
      title: t("optics.accentCard"),
      subtitle: t("optics.tintCard"),
      keywords: "color acento accent tinte tint tema theme palette swatch",
    },
    {
      id: "optics-shader",
      section: "optics",
      groupId: "optics-shader",
      title: t("optics.shaderCard"),
      subtitle: t("nav.optics"),
      keywords: "blur desenfoque kawase refraccion refraction rgb chromatic aberracion rim smoothk saturacion sombra shadow",
    },
    {
      id: "optics-reactivity",
      section: "optics",
      groupId: "optics-reactivity",
      title: t("optics.reactivityCard"),
      subtitle: t("nav.optics"),
      keywords: "musica music reactive reactivo caratula cover art adaptativo adaptive wallpaper",
    },
    {
      id: "optics-profiles",
      section: "optics",
      groupId: "optics-profiles",
      title: t("optics.autoProfilesCard"),
      subtitle: t("nav.optics"),
      keywords: "horario schedule dia noche day night juego game bateria battery",
    },
    {
      id: "dock-style",
      section: "dock",
      groupId: "dock-style",
      title: t("dock.visualStyleCard"),
      subtitle: t("dock.displayModeCard"),
      keywords: "dock barra taskbar windows flotante floating notch ancho completo full width inteligente smart fijo fixed",
    },
    {
      id: "dock-behavior",
      section: "dock",
      groupId: "dock-behavior",
      title: t("dock.behaviorCard"),
      subtitle: t("nav.dock"),
      keywords: "lupa magnification deformacion liquid tecla win launchpad bandeja tray reloj 24h metricas",
    },
    {
      id: "dock-dimensions",
      section: "dock",
      groupId: "dock-dimensions",
      title: t("dock.dimensionsCard"),
      subtitle: t("nav.dock"),
      keywords: "tamano size iconos icons escala scale margen margin columnas columns animacion speed",
    },
    {
      id: "dock-monitors",
      section: "dock",
      groupId: "dock-monitors",
      title: t("dock.monitorsCard"),
      subtitle: t("nav.dock"),
      keywords: "monitor pantalla display secundario secondary duplicar replicate",
    },
    {
      id: "dock-pins",
      section: "dock",
      groupId: "dock-pins",
      title: t("dock.pinnedCard", { count: 0 }).replace(/\s*\(0\)/, ""),
      subtitle: t("nav.dock"),
      keywords: "fijadas pinned apps ordenar reorder quitar remove",
    },
    {
      id: "dock-stacks",
      section: "dock",
      groupId: "dock-stacks",
      title: t("dock.stacksCard", { count: 0 }).replace(/\s*\(0\)/, ""),
      subtitle: t("nav.dock"),
      keywords: "carpetas folders stacks cuadricula grid lista list",
    },
    {
      id: "notch-style",
      section: "notch",
      groupId: "notch-style",
      title: t("notch.visualStyleCard"),
      subtitle: t("notch.displayModeCard"),
      keywords: "notch isla island macos expand expandir hover inteligente smart fijo fixed liquido liquid gota droplet animaciones animations sutil subtle",
    },
    {
      id: "notch-media",
      section: "notch",
      groupId: "notch-media",
      title: t("notch.compactMediaCard"),
      subtitle: t("nav.notch"),
      keywords: "musica music letras lyrics live activities bluetooth usb escritorio agente ia ai agent antigravity claude reloj clock",
    },
    {
      id: "notch-notifications",
      section: "notch",
      groupId: "notch-notifications",
      title: t("notch.notificationsCard"),
      subtitle: t("nav.notch"),
      keywords:
        "notificaciones notifications toasts banner inline no molestar dnd pomodoro sonido sound volumen volume gota droplet cristal crystal burbuja bubble toque tap borde edge glow onda ripple halo probar test efecto effect",
    },
    {
      id: "notch-geometry",
      section: "notch",
      groupId: "notch-geometry",
      title: t("notch.geometryCard"),
      subtitle: t("nav.notch"),
      keywords: "ancho width colapsar collapse monitor pestana tab control musica clima shelf",
    },
    {
      id: "edge-general",
      section: "edge",
      groupId: "edge-general",
      title: t("edge.title"),
      subtitle: t("nav.edge"),
      keywords: "panel lateral side hud borde derecho right edge cursor brillo volumen",
    },
    {
      id: "edge-zone",
      section: "edge",
      groupId: "edge-zone",
      title: t("edge.previewLabel"),
      subtitle: t("nav.edge"),
      keywords: "sensibilidad dwell retardo delay franja band ancho margin preview probar",
    },
    {
      id: "widgets-catalog",
      section: "widgets",
      groupId: "widgets-catalog",
      title: t("widgets.catalogCard"),
      subtitle: t("nav.widgetsPlain"),
      keywords: "widgets reloj clock musica music cpu gpu ram pomodoro notas notes tareas todo clima weather calendario calendar red network",
    },
    {
      id: "system-performance",
      section: "system",
      groupId: "system-performance",
      title: t("system.performanceCard"),
      subtitle: t("system.languageLabel"),
      keywords: "rendimiento performance completo full eco solido solid idioma language espanol english auto",
    },
    {
      id: "system-windows",
      section: "system",
      groupId: "system-windows",
      title: t("system.windowsCard"),
      subtitle: t("nav.system"),
      keywords: "pantalla completa fullscreen juegos games inicio startup windows spotlight alt espacio bienvenida onboarding",
    },
    {
      id: "system-updates",
      section: "system",
      groupId: "system-updates",
      title: t("system.updatesCard"),
      subtitle: t("nav.system"),
      keywords: "actualizaciones updates version github descargar download instalar install",
    },
    {
      id: "system-backup",
      section: "system",
      groupId: "system-backup",
      title: t("system.backupCard"),
      subtitle: t("nav.system"),
      keywords: "respaldo backup exportar export importar import json perfil profile",
    },
    {
      id: "system-diagnostics",
      section: "system",
      groupId: "system-diagnostics",
      title: t("system.diagCard"),
      subtitle: t("nav.system"),
      keywords: "diagnostico diagnostics dxgi gpu ram memoria memory logs",
    },
    {
      id: "system-maintenance",
      section: "system",
      groupId: "system-maintenance",
      title: t("system.maintenanceCard"),
      subtitle: t("nav.system"),
      keywords: "restaurar restore taskbar barra salir quit reset restablecer fabrica factory",
    },
  ];
}

export function searchSettingsCatalog(
  catalog: SettingsSearchEntry[],
  query: string,
  limit = 8
): SettingsSearchEntry[] {
  const normalized = normalizeSearchText(query);
  if (!normalized) return [];
  const tokens = normalized.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  const scored: Array<{ entry: SettingsSearchEntry; score: number }> = [];
  for (const entry of catalog) {
    const titleNorm = normalizeSearchText(entry.title);
    const subNorm = normalizeSearchText(entry.subtitle);
    const kwNorm = normalizeSearchText(entry.keywords);
    const combined = `${titleNorm} ${subNorm} ${kwNorm}`;
    if (!tokens.every((tok) => combined.includes(tok))) continue;

    let score = 0;
    for (const tok of tokens) {
      if (titleNorm.startsWith(tok)) score += 12;
      else if (titleNorm.includes(tok)) score += 8;
      if (subNorm.includes(tok)) score += 4;
      if (kwNorm.includes(tok)) score += 2;
    }
    scored.push({ entry, score });
  }

  scored.sort((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title));
  return scored.slice(0, limit).map((s) => s.entry);
}
