import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  AppWindow,
  BatteryCharging,
  Calculator,
  Camera,
  Clipboard,
  CornerDownLeft,
  FileText,
  Folder,
  Lock,
  Moon,
  Music2,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { BackdropSurface } from "../../engine/BackdropSurface";
import {
  OPTICS_PRESETS,
  applyOpticsFromSettings,
  loadSavedOptics,
  saveOptics,
  type GlassCapsule,
  type GlassOptics,
} from "../../engine/LiquidGlassCanvas";
import { createTranslator, useResolvedLanguage } from "../../shared/i18n";
import { APPS_I18N, type AppsI18nKey } from "../../shared/i18n/apps";
import {
  DEFAULT_APP_SETTINGS,
  applyAccentColor,
  type AppSettings,
} from "../../shared/settings";
import { evaluateSpotlightQuery } from "./calculator";

interface InstalledAppDto {
  name: string;
  targetPath: string;
  iconDataUrl: string | null;
}

interface SpotlightFileDto {
  name: string;
  path: string;
  isDir?: boolean;
  subtitle?: string;
}

interface ClipboardEntryDto {
  id: number;
  kind: string;
  preview: string;
  fullText?: string | null;
  imageDataUrl?: string | null;
  filePaths?: string[];
  pinned?: boolean;
  timestampMs?: number;
}

type ResultGroup = "calc" | "apps" | "files" | "clipboard" | "actions";

interface SpotlightItem {
  id: string;
  group: ResultGroup;
  title: string;
  subtitle: string;
  icon?: ReactNode;
  colorSwatch?: string;
  badge?: string;
  isFile?: boolean;
  filePath?: string;
  onExecute: (shiftKey: boolean) => Promise<void>;
}

const GROUP_LABEL_KEYS: Record<ResultGroup, AppsI18nKey> = {
  calc: "spot.groupCalc",
  apps: "spot.groupApps",
  files: "spot.groupFiles",
  clipboard: "spot.groupClipboard",
  actions: "spot.groupActions",
};

const PRESET_DESC_KEYS: Record<string, AppsI18nKey> = {
  obsidian: "spot.presetObsidianDesc",
  crystal: "spot.presetCrystalDesc",
  frosted: "spot.presetFrostedDesc",
  prism: "spot.presetPrismDesc",
  minimal: "spot.presetMinimalDesc",
};

const GROUP_ORDER: ResultGroup[] = ["calc", "apps", "files", "clipboard", "actions"];

let cachedInstalledApps: InstalledAppDto[] | null = null;

function isCommandNotFound(err: unknown): boolean {
  const msg = String(err ?? "").toLowerCase();
  return msg.includes("not found") || msg.includes("unknown command");
}

async function invokeWithFallback(
  primary: string,
  primaryArgs: Record<string, unknown>,
  fallback: string,
  fallbackArgs: Record<string, unknown>
): Promise<void> {
  try {
    await invoke(primary, primaryArgs);
  } catch (err) {
    if (isCommandNotFound(err)) {
      await invoke(fallback, fallbackArgs);
      return;
    }
    throw err;
  }
}

function normalizeFileResults(raw: unknown): SpotlightFileDto[] {
  if (!Array.isArray(raw)) return [];
  const out: SpotlightFileDto[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      const parts = entry.split(/[\\/]/);
      out.push({ name: parts[parts.length - 1] || entry, path: entry });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const path = typeof obj.path === "string" ? obj.path : "";
    if (!path) continue;
    const fallbackName = path.split(/[\\/]/).pop() || path;
    const name = typeof obj.name === "string" && obj.name ? obj.name : fallbackName;
    out.push({
      name,
      path,
      isDir: Boolean(obj.isDir ?? obj.isDirectory ?? obj.dir),
      subtitle: typeof obj.subtitle === "string" ? obj.subtitle : undefined,
    });
  }
  return out;
}

function scoreMatch(queryLower: string, text: string): number {
  const t = text.toLowerCase();
  if (!queryLower) return 1;
  if (t === queryLower) return 100;
  if (t.startsWith(queryLower)) return 80;
  if (t.includes(` ${queryLower}`)) return 60;
  if (t.includes(queryLower)) return 40;
  // Simple subsequence check
  let qi = 0;
  for (let i = 0; i < t.length && qi < queryLower.length; i++) {
    if (t[i] === queryLower[qi]) qi += 1;
  }
  return qi === queryLower.length ? 20 : 0;
}

export function SpotlightApp() {
  const [open, setOpen] = useState(true);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const [apps, setApps] = useState<InstalledAppDto[]>(() => cachedInstalledApps ?? []);
  const [files, setFiles] = useState<SpotlightFileDto[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [clipboardItems, setClipboardItems] = useState<ClipboardEntryDto[]>([]);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const lang = useResolvedLanguage(settings.language);
  const t = createTranslator(APPS_I18N, lang);
  const tRef = useRef(t);
  tRef.current = t;

  const opticsRef = useRef<GlassOptics>(loadSavedOptics());
  const capsulesRef = useRef<GlassCapsule[]>([]);
  const animatingRef = useRef(false);
  const requestRenderRef = useRef<(() => void) | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const openRef = useRef(open);
  openRef.current = open;
  const lastOpenAtRef = useRef(performance.now());
  const noticeTimerRef = useRef<number | null>(null);

  // Spring animation state (0 = closed, 1 = open)
  const springPosRef = useRef(0);
  const springVelRef = useRef(0);
  const springTargetRef = useRef(1);
  const springRafRef = useRef(0);

  const showNotice = useCallback((text: string) => {
    setStatusNotice(text);
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setStatusNotice(null);
    }, 1500);
  }, []);

  const hideSpotlight = useCallback(async () => {
    springTargetRef.current = 0;
    setOpen(false);
    try {
      await invoke("hide_spotlight");
    } catch {
      // Ignore if backend command is not ready
    }
  }, []);

  const loadSettingsAndClipboard = useCallback(async () => {
    try {
      const s = await invoke<AppSettings>("get_app_settings");
      if (s) {
        const merged: AppSettings = { ...DEFAULT_APP_SETTINGS, ...s };
        setSettings(merged);
        applyAccentColor(merged.accentColor);
        opticsRef.current = applyOpticsFromSettings(merged.glassOptics);
        requestRenderRef.current?.();
      }
    } catch {
      // Keep defaults
    }

    try {
      const history = await invoke<ClipboardEntryDto[]>("get_clipboard_history");
      if (Array.isArray(history)) {
        setClipboardItems(history);
      }
    } catch {
      // Ignore clipboard read errors
    }
  }, []);

  const ensureAppsLoaded = useCallback(async () => {
    if (cachedInstalledApps && cachedInstalledApps.length > 0) {
      setApps(cachedInstalledApps);
      return;
    }
    try {
      const list = await invoke<InstalledAppDto[]>("get_installed_apps", { forceRefresh: false });
      if (Array.isArray(list)) {
        cachedInstalledApps = list;
        setApps(list);
      }
    } catch {
      // Ignore errors
    }
  }, []);

  // Elastic spring driving both panel DOM transform and WebGL capsule geometry
  const runSpring = useCallback(() => {
    if (springRafRef.current !== 0) return;
    animatingRef.current = true;
    let lastTime = performance.now();

    const tick = (now: number) => {
      springRafRef.current = 0;
      const dt = Math.min(0.032, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;

      const target = springTargetRef.current;
      const stiffness = target > 0.5 ? 360 : 480;
      const damping = target > 0.5 ? 24 : 34; // Elastic Launchpad-style feel on open

      const x = springPosRef.current;
      const v = springVelRef.current;
      const force = (target - x) * stiffness - v * damping;
      const nextV = v + force * dt;
      const nextX = x + nextV * dt;
      springPosRef.current = nextX;
      springVelRef.current = nextV;

      const settled =
        Math.abs(target - nextX) < 0.002 && Math.abs(nextV) < 0.002;
      const p = settled ? target : nextX;
      if (settled) {
        springPosRef.current = target;
        springVelRef.current = 0;
      }

      const scale = 0.88 + 0.12 * p;
      const translateY = (1 - p) * -18;
      const opacity = Math.max(0, Math.min(1, p * 1.15));

      const panel = panelRef.current;
      if (panel) {
        panel.style.transform = `translate3d(0, ${translateY.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
        panel.style.opacity = opacity.toFixed(3);

        if (p <= 0.004 && target === 0) {
          capsulesRef.current = [];
        } else {
          const rect = panel.getBoundingClientRect();
          if (rect.width > 4 && rect.height > 4) {
            capsulesRef.current = [
              {
                x: rect.left,
                y: rect.top,
                w: rect.width,
                h: rect.height,
                radius: 22 * Math.max(0.85, scale),
              },
            ];
          }
        }
      }

      requestRenderRef.current?.();

      if (!settled) {
        springRafRef.current = requestAnimationFrame(tick);
      } else {
        animatingRef.current = false;
      }
    };

    springRafRef.current = requestAnimationFrame(tick);
  }, []);

  const syncCapsuleNow = useCallback(() => {
    const panel = panelRef.current;
    if (!panel || !openRef.current) return;
    const rect = panel.getBoundingClientRect();
    if (rect.width > 4 && rect.height > 4) {
      capsulesRef.current = [
        {
          x: rect.left,
          y: rect.top,
          w: rect.width,
          h: rect.height,
          radius: 22,
        },
      ];
      requestRenderRef.current?.();
    }
  }, []);

  useEffect(() => {
    void loadSettingsAndClipboard();
    void ensureAppsLoaded();
    lastOpenAtRef.current = performance.now();
    springTargetRef.current = 1;
    runSpring();
    const focusTimer = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 24);

    let disposed = false;
    const unlisteners: Array<() => void> = [];

    const register = async () => {
      const u1 = await listen("spotlight:open", () => {
        if (disposed) return;
        lastOpenAtRef.current = performance.now();
        setOpen(true);
        setQuery("");
        setActiveIndex(0);
        setFiles([]);
        springTargetRef.current = 1;
        runSpring();
        void loadSettingsAndClipboard();
        void ensureAppsLoaded();
        window.setTimeout(() => {
          inputRef.current?.focus();
        }, 20);
      });
      if (disposed) {
        u1();
        return;
      }
      unlisteners.push(u1);

      const u2 = await listen("spotlight:close", () => {
        if (disposed) return;
        springTargetRef.current = 0;
        setOpen(false);
        runSpring();
      });
      if (disposed) {
        u2();
        return;
      }
      unlisteners.push(u2);

      const u3 = await listen<AppSettings>("settings:changed", (ev) => {
        if (disposed || !ev.payload) return;
        const merged: AppSettings = { ...DEFAULT_APP_SETTINGS, ...ev.payload };
        setSettings(merged);
        applyAccentColor(merged.accentColor);
        opticsRef.current = applyOpticsFromSettings(merged.glassOptics);
        requestRenderRef.current?.();
      });
      if (disposed) {
        u3();
        return;
      }
      unlisteners.push(u3);
    };
    void register();

    const onBlur = () => {
      if (!openRef.current) return;
      // Ignore transient blur right after opening before focus settles
      if (performance.now() - lastOpenAtRef.current < 180) return;
      void hideSpotlight();
    };
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && openRef.current) {
        e.preventDefault();
        void hideSpotlight();
      }
    };
    const onWindowFocus = () => {
      if (openRef.current) {
        inputRef.current?.focus();
      }
    };
    window.addEventListener("blur", onBlur);
    window.addEventListener("keydown", onWindowKeyDown);
    window.addEventListener("focus", onWindowFocus);

    return () => {
      disposed = true;
      window.clearTimeout(focusTimer);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("keydown", onWindowKeyDown);
      window.removeEventListener("focus", onWindowFocus);
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
      if (springRafRef.current !== 0) {
        cancelAnimationFrame(springRafRef.current);
        springRafRef.current = 0;
      }
      for (const u of unlisteners) {
        try {
          u();
        } catch {
          // ignore
        }
      }
    };
  }, [ensureAppsLoaded, hideSpotlight, loadSettingsAndClipboard, runSpring]);

  // Kick spring whenever open toggles
  useEffect(() => {
    springTargetRef.current = open ? 1 : 0;
    runSpring();
  }, [open, runSpring]);

  // Debounced local file search (90ms)
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setFiles([]);
      setFilesLoading(false);
      return;
    }
    let cancelled = false;
    setFilesLoading(true);
    const timer = window.setTimeout(() => {
      invoke<unknown>("spotlight_search_files", { query: trimmed, limit: 8 })
        .then((res) => {
          if (cancelled) return;
          setFiles(normalizeFileResults(res));
        })
        .catch(() => {
          if (!cancelled) setFiles([]);
        })
        .finally(() => {
          if (!cancelled) setFilesLoading(false);
        });
    }, 90);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query]);

  const updateSettingsPartial = useCallback(
    async (patch: Partial<AppSettings>, label: string) => {
      const next: AppSettings = { ...settings, ...patch };
      setSettings(next);
      if (patch.glassOptics) {
        opticsRef.current = applyOpticsFromSettings(patch.glassOptics);
        saveOptics(opticsRef.current);
        requestRenderRef.current?.();
      }
      try {
        await invoke("update_app_settings", { settings: next });
        showNotice(label);
      } catch {
        showNotice(tRef.current("spot.saveError"));
      }
      void hideSpotlight();
    },
    [hideSpotlight, settings, showNotice]
  );

  // Build grouped spotlight results
  const items = useMemo<SpotlightItem[]>(() => {
    const q = query.trim();
    const qLower = q.toLowerCase();
    const list: SpotlightItem[] = [];

    // 1. Calculadora / Conversor
    const calc = evaluateSpotlightQuery(q, lang);
    if (calc) {
      list.push({
        id: "calc-result",
        group: "calc",
        title: calc.result,
        subtitle: `${calc.expression} · ${calc.subtitle}`,
        colorSwatch: calc.colorHex,
        icon: calc.colorHex ? undefined : <Calculator size={16} color="var(--accent)" />,
        badge: t("spot.badgeCopy"),
        onExecute: async () => {
          try {
            await navigator.clipboard.writeText(calc.result);
          } catch {
            // Fallback textarea copy if clipboard API unavailable
            const ta = document.createElement("textarea");
            ta.value = calc.result;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            document.execCommand("copy");
            document.body.removeChild(ta);
          }
          showNotice(t("spot.copiedNotice", { value: calc.result }));
          await hideSpotlight();
        },
      });
    }

    // 2. Apps instaladas
    const matchedApps = apps
      .map((app) => ({ app, score: scoreMatch(qLower, app.name) }))
      .filter((entry) => (qLower ? entry.score > 0 : true))
      .sort((a, b) => b.score - a.score || a.app.name.localeCompare(b.app.name))
      .slice(0, qLower ? 6 : 5);

    for (const { app } of matchedApps) {
      list.push({
        id: `app-${app.targetPath}`,
        group: "apps",
        title: app.name,
        subtitle: app.targetPath,
        icon: app.iconDataUrl ? (
          <img
            src={app.iconDataUrl}
            alt=""
            style={{ width: 22, height: 22, borderRadius: 5, objectFit: "contain" }}
          />
        ) : (
          <AppWindow size={16} color="rgba(255,255,255,0.82)" />
        ),
        badge: t("spot.badgeOpen"),
        onExecute: async () => {
          await invokeWithFallback(
            "dock_launch_app",
            { path: app.targetPath, idOrPath: app.targetPath },
            "dock_launch_new",
            { idOrPath: app.targetPath }
          ).catch(() => {});
          await hideSpotlight();
        },
      });
    }

    // 3. Archivos locales
    for (const f of files.slice(0, 6)) {
      list.push({
        id: `file-${f.path}`,
        group: "files",
        title: f.name,
        subtitle: f.subtitle || f.path,
        isFile: true,
        filePath: f.path,
        icon: f.isDir ? (
          <Folder size={16} color="#fbbf24" />
        ) : (
          <FileText size={16} color="#93c5fd" />
        ),
        badge: t("spot.badgeReveal"),
        onExecute: async (shiftKey) => {
          if (shiftKey) {
            await invokeWithFallback(
              "reveal_shelf_file",
              { path: f.path },
              "reveal_in_explorer",
              { path: f.path }
            ).catch(() => {});
          } else {
            await invokeWithFallback(
              "open_shelf_file",
              { path: f.path },
              "open_file_default",
              { path: f.path }
            ).catch(() => {});
          }
          await hideSpotlight();
        },
      });
    }

    // 4. Portapapeles
    const matchedClip = clipboardItems
      .filter((c) => {
        if (!qLower) return true;
        const hay = `${c.preview} ${c.fullText ?? ""}`.toLowerCase();
        return hay.includes(qLower);
      })
      .slice(0, qLower ? 4 : 3);

    for (const entry of matchedClip) {
      list.push({
        id: `clip-${entry.id}`,
        group: "clipboard",
        title: entry.preview || (entry.kind === "image" ? t("spot.clipImage") : t("spot.clipItem")),
        subtitle:
          entry.kind === "image"
            ? t("spot.clipImageSub")
            : entry.kind === "files"
            ? t("spot.clipFilesSub")
            : t("spot.clipTextSub"),
        icon: <Clipboard size={15} color="#a5b4fc" />,
        badge: t("spot.badgePaste"),
        onExecute: async () => {
          await invokeWithFallback(
            "restore_clipboard_entry",
            { id: entry.id },
            "clipboard_restore",
            { id: entry.id }
          ).catch(() => {});
          await hideSpotlight();
        },
      });
    }

    // 5. Acciones rápidas
    const quickActions: Array<{
      id: string;
      title: string;
      subtitle: string;
      keywords: string;
      icon: ReactNode;
      badge?: string;
      run: () => Promise<void>;
    }> = [
      ...OPTICS_PRESETS.map((preset) => ({
        id: `action-optics-${preset.id}`,
        title: t("spot.opticsTitle", { name: preset.name }),
        subtitle: PRESET_DESC_KEYS[preset.id] ? t(PRESET_DESC_KEYS[preset.id]) : preset.desc,
        keywords: `optica óptica optics tema theme cristal vidrio glass preset ${preset.id} ${preset.name}`,
        icon: <Sparkles size={15} color="var(--accent)" />,
        badge: t("spot.badgeTheme"),
        run: () =>
          updateSettingsPartial(
            { glassOptics: { ...preset.optics } },
            t("spot.opticsTitle", { name: preset.name })
          ),
      })),
      {
        id: "action-power-saver",
        title: settings.powerSaverMode ? t("spot.powerSaverDisable") : t("spot.powerSaverEnable"),
        subtitle: t("spot.powerSaverSub"),
        keywords: "ahorro energia batería battery power saver eco",
        icon: <BatteryCharging size={15} color={settings.powerSaverMode ? "#4ade80" : "#fcd34d"} />,
        badge: settings.powerSaverMode ? t("audio.active") : t("cc.off"),
        run: () =>
          updateSettingsPartial(
            { powerSaverMode: !settings.powerSaverMode },
            !settings.powerSaverMode ? t("spot.powerSaverOnNotice") : t("spot.powerSaverOffNotice")
          ),
      },
      {
        id: "action-dnd",
        title: settings.dndEnabled ? t("spot.dndDisable") : t("spot.dndEnable"),
        subtitle: t("spot.dndSub"),
        keywords: "no molestar dnd do not disturb silencio mute notificaciones notifications focus concentracion",
        icon: <Moon size={15} color={settings.dndEnabled ? "#c084fc" : "rgba(255,255,255,0.78)"} />,
        badge: settings.dndEnabled ? t("audio.active") : t("cc.off"),
        run: () =>
          updateSettingsPartial(
            { dndEnabled: !settings.dndEnabled },
            !settings.dndEnabled ? t("spot.dndOnNotice") : t("spot.dndOffNotice")
          ),
      },
      {
        id: "action-music-reactive",
        title: settings.musicReactiveGlass ? t("spot.reactiveDisable") : t("spot.reactiveEnable"),
        subtitle: t("spot.reactiveSub"),
        keywords: "musica music reactive reactivo audio ondas ripples beat glass",
        icon: <Music2 size={15} color={settings.musicReactiveGlass ? "#38bdf8" : "rgba(255,255,255,0.75)"} />,
        badge: settings.musicReactiveGlass ? t("audio.active") : t("cc.off"),
        run: () =>
          updateSettingsPartial(
            { musicReactiveGlass: !settings.musicReactiveGlass },
            !settings.musicReactiveGlass ? t("spot.reactiveOnNotice") : t("spot.reactiveOffNotice")
          ),
      },
      {
        id: "action-screenshot",
        title: t("spot.screenshotTitle"),
        subtitle: t("spot.screenshotSub"),
        keywords: "captura screenshot snip recorte pantalla screen foto",
        icon: <Camera size={15} color="#7dd3fc" />,
        run: async () => {
          await hideSpotlight();
          await invoke("prepare_screenshot_capture").catch(() => {});
          window.setTimeout(() => {
            void invoke("open_system_uri", { uri: "ms-screenclip:" }).catch(() => {});
          }, 120);
        },
      },
      {
        id: "action-settings",
        title: t("spot.settingsTitle"),
        subtitle: t("spot.settingsSub"),
        keywords: "ajustes configuracion settings preferences preferencias",
        icon: <Settings size={15} color="rgba(255,255,255,0.85)" />,
        run: async () => {
          await invoke("open_settings_window", { section: null, origin: "spotlight" }).catch(() => {});
          await hideSpotlight();
        },
      },
      {
        id: "action-lock",
        title: t("spot.lockTitle"),
        subtitle: t("spot.lockSub"),
        keywords: "bloquear lock pc sesion session pantalla screen windows",
        icon: <Lock size={15} color="#fca5a5" />,
        run: async () => {
          await hideSpotlight();
          await invoke("trigger_power_action", { action: "lock" }).catch(() => {});
        },
      },
      {
        id: "action-restart-explorer",
        title: t("spot.restartExplorerTitle"),
        subtitle: t("spot.restartExplorerSub"),
        keywords: "reiniciar restart explorer shell escritorio desktop taskbar",
        icon: <RefreshCw size={15} color="#fdba74" />,
        run: async () => {
          await hideSpotlight();
          await invokeWithFallback(
            "restart_explorer",
            {},
            "trigger_power_action",
            { action: "restart_explorer" }
          ).catch(() => {});
        },
      },
    ];

    const matchedActions = quickActions.filter((a) => {
      if (!qLower) return true;
      return (
        scoreMatch(qLower, a.title) > 0 ||
        a.keywords.toLowerCase().includes(qLower) ||
        a.subtitle.toLowerCase().includes(qLower)
      );
    });

    for (const action of qLower ? matchedActions : matchedActions.slice(0, 6)) {
      list.push({
        id: action.id,
        group: "actions",
        title: action.title,
        subtitle: action.subtitle,
        icon: action.icon,
        badge: action.badge,
        onExecute: async () => {
          await action.run();
        },
      });
    }

    return list;
  }, [apps, clipboardItems, files, hideSpotlight, lang, query, settings, showNotice, t, updateSettingsPartial]);

  // Clamp selection & resync glass capsule when result height changes
  useEffect(() => {
    setActiveIndex((prev) => (items.length === 0 ? 0 : Math.min(prev, items.length - 1)));
    const raf = requestAnimationFrame(syncCapsuleNow);
    return () => cancelAnimationFrame(raf);
  }, [items.length, syncCapsuleNow]);

  // Keep active row scrolled into view
  useEffect(() => {
    const el = itemRefs.current.get(activeIndex);
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      void hideSpotlight();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (items.length > 0) {
        setActiveIndex((idx) => (idx + 1) % items.length);
      }
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (items.length > 0) {
        setActiveIndex((idx) => (idx - 1 + items.length) % items.length);
      }
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const target = items[activeIndex];
      if (target) {
        void target.onExecute(e.shiftKey);
      }
    }
  };

  // Group items for rendering while keeping flat indices for keyboard navigation
  const groupedSections = useMemo(() => {
    const sections: Array<{ group: ResultGroup; entries: Array<{ item: SpotlightItem; flatIndex: number }> }> = [];
    const byGroup = new Map<ResultGroup, Array<{ item: SpotlightItem; flatIndex: number }>>();
    items.forEach((item, flatIndex) => {
      const arr = byGroup.get(item.group) ?? [];
      arr.push({ item, flatIndex });
      byGroup.set(item.group, arr);
    });
    for (const g of GROUP_ORDER) {
      const entries = byGroup.get(g);
      if (entries && entries.length > 0) {
        sections.push({ group: g, entries });
      }
    }
    return sections;
  }, [items]);

  const selectedItem = items[activeIndex];

  return (
    <div
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          void hideSpotlight();
        }
      }}
      style={{
        position: "fixed",
        inset: 0,
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "center",
        paddingTop: "13vh",
        paddingLeft: 16,
        paddingRight: 16,
        boxSizing: "border-box",
        background: "transparent",
        userSelect: "none",
      }}
    >
      <BackdropSurface
        windowId="spotlight"
        active={open}
        capsulesRef={capsulesRef}
        opticsRef={opticsRef}
        performanceMode={settings.performanceMode}
        powerSaver={settings.powerSaverMode}
        animatingRef={animatingRef}
        requestRenderRef={requestRenderRef}
      />

      <div
        ref={panelRef}
        style={{
          position: "relative",
          zIndex: 1,
          width: "min(640px, 100%)",
          maxHeight: "min(560px, 76vh)",
          display: "flex",
          flexDirection: "column",
          borderRadius: 22,
          border: "1px solid rgba(255, 255, 255, 0.16)",
          boxShadow: "0 24px 64px rgba(0, 0, 0, 0.42)",
          overflow: "hidden",
          transformOrigin: "center top",
          willChange: "transform, opacity",
          color: "#ffffff",
        }}
      >
        {/* Search Input Header */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
            padding: "14px 18px",
            borderBottom: "1px solid rgba(255, 255, 255, 0.1)",
            flexShrink: 0,
          }}
        >
          <Search size={19} color="rgba(255, 255, 255, 0.72)" style={{ flexShrink: 0 }} />
          <input
            ref={inputRef}
            type="text"
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleKeyDown}
            placeholder={t("spot.searchPlaceholder")}
            style={{
              flex: 1,
              minWidth: 0,
              border: "none",
              outline: "none",
              background: "transparent",
              color: "#ffffff",
              fontSize: 17,
              fontWeight: 480,
              letterSpacing: -0.2,
              userSelect: "text",
            }}
          />
          {query && (
            <button
              type="button"
              className="spotlight-clear-pop"
              onClick={() => {
                setQuery("");
                setActiveIndex(0);
                inputRef.current?.focus();
              }}
              title={t("spot.clear")}
              aria-label={t("lp.clearSearch")}
              style={{
                width: 24,
                height: 24,
                borderRadius: "50%",
                border: "none",
                background: "rgba(255, 255, 255, 0.12)",
                color: "rgba(255, 255, 255, 0.8)",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                cursor: "pointer",
                flexShrink: 0,
              }}
            >
              <X size={13} />
            </button>
          )}
          <span
            style={{
              fontSize: 10,
              fontWeight: 600,
              padding: "2px 6px",
              borderRadius: 6,
              background: "rgba(255, 255, 255, 0.08)",
              border: "1px solid rgba(255, 255, 255, 0.14)",
              color: "rgba(255, 255, 255, 0.62)",
              flexShrink: 0,
            }}
          >
            ESC
          </span>
        </div>

        {/* Grouped Results */}
        <div
          className="glass-scroll"
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            padding: "8px 10px 10px",
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          {groupedSections.length === 0 ? (
            <div
              style={{
                padding: "28px 16px",
                textAlign: "center",
                fontSize: 13,
                color: "rgba(255, 255, 255, 0.58)",
              }}
            >
              {filesLoading ? t("spot.searchingFiles") : t("spot.noResults")}
            </div>
          ) : (
            groupedSections.map((section) => (
              <div
                key={section.group}
                style={{ display: "flex", flexDirection: "column", gap: 3 }}
              >
                <div
                  style={{
                    fontSize: 10,
                    fontWeight: 680,
                    textTransform: "uppercase",
                    letterSpacing: 0.6,
                    color: "rgba(255, 255, 255, 0.52)",
                    padding: "2px 10px 3px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <span>{t(GROUP_LABEL_KEYS[section.group])}</span>
                  {section.group === "files" && filesLoading && (
                    <span style={{ fontSize: 9.5, opacity: 0.7 }}>{t("spot.searchingShort")}</span>
                  )}
                </div>

                {section.entries.map(({ item, flatIndex }) => {
                  const isActive = flatIndex === activeIndex;
                  const isCalc = item.group === "calc";
                  return (
                    <button
                      key={item.id}
                      ref={(el) => {
                        if (el) itemRefs.current.set(flatIndex, el);
                        else itemRefs.current.delete(flatIndex);
                      }}
                      type="button"
                      className="spotlight-row"
                      onMouseEnter={() => setActiveIndex(flatIndex)}
                      onClick={(e) => void item.onExecute(e.shiftKey)}
                      style={{
                        width: "100%",
                        display: "flex",
                        alignItems: "center",
                        gap: 11,
                        padding: isCalc ? "10px 12px" : "8px 12px",
                        borderRadius: 12,
                        border: isActive
                          ? "1px solid var(--accent-border)"
                          : "1px solid transparent",
                        background: isActive
                          ? "var(--accent-soft)"
                          : isCalc
                          ? "rgba(255, 255, 255, 0.06)"
                          : "transparent",
                        color: "#ffffff",
                        textAlign: "left",
                        cursor: "pointer",
                      }}
                    >
                      <span
                        style={{
                          width: isCalc ? 34 : 28,
                          height: isCalc ? 34 : 28,
                          borderRadius: isCalc ? 10 : 8,
                          background: item.colorSwatch
                            ? item.colorSwatch
                            : "rgba(255, 255, 255, 0.09)",
                          border: item.colorSwatch
                            ? "1px solid rgba(255, 255, 255, 0.3)"
                            : "1px solid rgba(255, 255, 255, 0.06)",
                          display: "inline-flex",
                          alignItems: "center",
                          justifyContent: "center",
                          flexShrink: 0,
                          overflow: "hidden",
                        }}
                      >
                        {item.icon}
                      </span>

                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div
                          style={{
                            fontSize: isCalc ? 19 : 13.5,
                            fontWeight: isCalc ? 700 : 580,
                            letterSpacing: isCalc ? -0.3 : 0,
                            color: "#ffffff",
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                        >
                          {item.title}
                        </div>
                        <div
                          style={{
                            fontSize: 11,
                            color: "rgba(255, 255, 255, 0.58)",
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            marginTop: isCalc ? 1 : 0,
                          }}
                        >
                          {item.subtitle}
                        </div>
                      </div>

                      {item.badge && (
                        <span
                          style={{
                            fontSize: 10,
                            fontWeight: 600,
                            padding: "2.5px 7px",
                            borderRadius: 999,
                            background: isActive
                              ? "rgba(255, 255, 255, 0.16)"
                              : "rgba(255, 255, 255, 0.07)",
                            color: isActive ? "#ffffff" : "rgba(255, 255, 255, 0.64)",
                            flexShrink: 0,
                          }}
                        >
                          {item.badge}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        {/* Footer Hints */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "8px 14px",
            borderTop: "1px solid rgba(255, 255, 255, 0.08)",
            fontSize: 10.5,
            color: "rgba(255, 255, 255, 0.55)",
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <kbd
                style={{
                  fontFamily: "inherit",
                  padding: "1px 4px",
                  borderRadius: 4,
                  background: "rgba(255,255,255,0.09)",
                }}
              >
                ↑↓
              </kbd>
              {t("spot.footerNav")}
            </span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <CornerDownLeft size={11} />
              {selectedItem?.group === "calc" ? t("spot.footerCopy") : t("spot.footerRun")}
            </span>
            {selectedItem?.isFile && (
              <span>{t("spot.footerReveal")}</span>
            )}
          </div>
          {statusNotice ? (
            <span
              key={statusNotice}
              className="spotlight-notice-enter"
              style={{ color: "var(--accent)", fontWeight: 600 }}
            >
              {statusNotice}
            </span>
          ) : (
            <span>Lumina Spotlight</span>
          )}
        </div>
      </div>
    </div>
  );
}
