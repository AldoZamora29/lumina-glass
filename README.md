# Lumina Glass

Suite de escritorio de nueva generación para **Windows 11** con renderizado **Liquid Glass** en tiempo real (WebGL2 + desenfoque Dual-Kawase + refracción Snell + dispersión cromática RGB + deformación reactiva a la música) e interfaz bilingüe **Español / Inglés**.

[![Descargar v2.10.2](https://img.shields.io/badge/Descargar-Lumina%20Glass%20v2.10.2%20(.exe)-0ea5e9?style=for-the-badge&logo=windows)](https://github.com/AldoZamora29/lumina-glass/releases/latest/download/Lumina-Glass-2.10.2-x64-setup.exe)
[![Ver Releases](https://img.shields.io/badge/GitHub-Releases-1f2937?style=for-the-badge&logo=github)](https://github.com/AldoZamora29/lumina-glass/releases/latest)
[![Licencia GPLv3](https://img.shields.io/badge/Licencia-GPLv3-blue?style=for-the-badge)](LICENSE)

---

## Descargar e instalar

1. Ve a la sección [**Releases (v2.10.2)**](https://github.com/AldoZamora29/lumina-glass/releases/latest) o haz clic en [**Descargar `Lumina-Glass-2.10.2-x64-setup.exe`**](https://github.com/AldoZamora29/lumina-glass/releases/latest/download/Lumina-Glass-2.10.2-x64-setup.exe).
2. Ejecuta el instalador NSIS (instalación por usuario, sin permisos de administrador, selector de idioma **Español / Inglés**).
3. Inicia **Lumina Glass** desde el menú Inicio.

---

## Novedades de la versión 2.10.2

- **Liquid Glass reactivo a la música (`audio_reactive.rs`, `audio.rs`, `lib.rs`, `NotchApp.tsx`, `DockApp.tsx`):**
  - Se extrajo el subsistema reactivo a `src-tauri/src/system/audio_reactive.rs` y se reemplazó la bandera compartida `endpoint_dirty: Arc<AtomicBool>` por un contador monotónico `endpoint_generation: Arc<AtomicU64>` para eliminar la condición de carrera con `core-audio-worker` que dejaba atascada la captura WASAPI tras cambiar de dispositivo de audio.
  - Se añadió verificación periódica del dispositivo predeterminado (`≥2 s` en reposo) y fallback automático a `IAudioMeterInformation` cuando el loopback silencioso se bloquea (`≥6` ticks con pico real `≥0.008` en el medidor).
  - Se reforzó el guard `performance_mode == "full"` en `overlay:fullscreen` y `lumina-auto-profiles`, se sincronizó `settingsRef.current` al recibir `settings:changed` en Notch y Dock, y se suavizó `musicBandsRef` con `bandsSettled` en `NotchApp.tsx`.
- **Estilos y efectos de notificación en prueba en vivo (`capabilities/default.json`, `screen_fx.rs`, `ScreenFxApp.tsx`, `system_cmds.rs`, `NotchNotificationsCard.tsx`, `notifDroplet.ts`, `useNotchLiveActivities.ts`, `useNotchNotifications.ts`, `NotchApp.tsx`):**
  - Se agregó `"screen-fx"` a `src-tauri/capabilities/default.json` (antes Tauri v2 bloqueaba `listen("screen-fx:play")` y `mark_overlay_ready`), se cambió a `app.emit_to("screen-fx", ...)` y se esperó el registro del listener antes de reportar lista la ventana para que `edge-glow`, `top-ripple` y `corner-halo` se muestren siempre desde el primer disparo.
  - `trigger_test_notification` ahora recibe `overrideConfig` directamente desde Ajustes (cero carrera con el debounce de 60 ms), incluye un icono de muestra (`TEST_NOTIF_SAMPLE_ICON_DATA_URL`) para distinguir `"Color de la app"` frente a `"Color de acento"`, prioriza la notificación de prueba (`forcePreempt`) sobre otros banners activos y reinicia la animación de entrada (`p = 0 → 1`) con física claramente diferenciada entre `droplet` y `classic`.
- **Cierre fluido de previsualizaciones en el Dock (`previewMorph.ts`, `DockApp.tsx`, `DockPreviewPopover.tsx`):**
  - Se rediseñó la cinemática de cierre para que la cápsula se comprima en una gota redondeada y se reabsorba dentro del borde superior del Dock (`CLOSE_SINK_PX = 18`) con puente metaball `smoothKBoost` en campana que vuelve a `0`, desvanecimiento exponencial con escala uniforme (sin deformar las tarjetas) y transición sin saltos desde mitad de un *morph*.
  - Se conectó `closePreviewAnimated()` al hacer clic en una tarjeta, cerrar la última ventana (`X`), pulsar `Escape`, pasar a un icono no-app y activar/cerrar desde el Dock (manteniendo `hidePreviewImmediately()` solo para cambios instantáneos de panel/pantalla completa).

---

## Novedades de la versión 2.10.1

- **Corrección crítica — Deadlock en el hilo principal al crear ventanas efímeras (`system_cmds.rs`, `screen_fx.rs`, `overlay.rs`):**
  - `trigger_notif_screen_fx`, `trigger_test_notification` (fallback) y `toggle_spotlight` ahora son comandos `async` que ejecutan `WebviewWindowBuilder::build()` dentro de `tauri::async_runtime::spawn_blocking`, evitando el bloqueo del bucle de mensajes de Windows/WebView2 que dejaba sin respuesta los clics en Notch, Dock y Ajustes y provocaba que el Notch se contrajera al bajar el cursor.
  - Se añadió `SCREEN_FX_BUILD_LOCK` para serializar la creación/reutilización de `screen-fx` ante notificaciones simultáneas.
  - Se blindó `WS_EX_TRANSPARENT | WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE` dentro del guard `WM_STYLECHANGING` (`enforce_overlay_ex_style_with_click_through` y `set_overlay_force_click_through` en `overlay.rs`) para que ni `tao`, DWM ni WebView2 puedan revocar el modo click-through del overlay de efectos.

---

## Novedades de la versión 2.10.0

- **Paquete B — Notch 100% Líquido (selector `Líquido` / `Sutil` / `Off` en Ajustes → Notch):**
  - **Dos micro-motores reutilizables 100% GPU (`src/components/`):**
    - `useLiquidPillSpring.ts` (+ pruebas unitarias): resorte con sub-pasos (`dt <= 4 ms`) idéntico en 60/120/144/165/240 Hz, *squash & stretch* proporcional a la velocidad, destello suave `--pill-glow` y 0% CPU en reposo.
    - `useLiquidTapRipple.ts` y `liquid-interactions.css`: onda radial táctil GPU desde el punto exacto del clic (`--tap-x`, `--tap-y`) y *press squash* sin `backdrop-filter`.
  - **Refactor quirúrgico de `NotchControlTab.tsx` → `NotchControlQuickTiles.tsx`:** tiles rápidos con ondas táctiles y micro-gestos GPU en los iconos (inclinación de luna en No Molestar, pulso de ondas en Wi-Fi/Bluetooth, rebote elástico en Micrófono).
  - **Física líquida extendida a todo el Notch (`notch-liquid-ui.css`):** pestañas principales (`NotchExpandedHeader`), selector y *splash*/tensión superficial en File Shelf (`ShelfTab`), botón Play/Pause con *morphing* elástico, selector multi-sesión SMTC y rebote direccional en carátula (`MusicTab`), selector Pomodoro + pulso respiratorio en ejecución + triple onda al finalizar (`ClockPomodoroTab`), *droplet pop* en chips dinámicos y menisco de descargas activas (`NotchCompactView`), colapso líquido suave al descartar notificaciones (`NotchNotificationsTab`) y cascada/reflejo especular en Clima (`NotchWeatherTab`).
  - **Retrocompatibilidad y accesibilidad:** `notchLiquidUiStyle` con `#[serde(default)]`, validación en `sanitize_settings`, tests de regresión `.json` (`v2.0`–`v2.6.4`) y respeto total a `full`/`eco`/`solid` y `prefers-reduced-motion`.

---

## Novedades de la versión 2.9.0

- **Paquete A — Notificaciones "Wow" configurables desde Ajustes → Notch → Notificaciones:**
  - **Motor sintético *Glass Foley* (`src/shared/soundEngine.ts`):** Web Audio API pura (0 dependencias, 0 archivos externos) con **4 perfiles** (`liquid-drop`, `crystal-chime`, `soft-bubble`, `glass-tap`), volumen ajustable (`0%–100%`), micro-tonos sutiles en **Live Activities** (conexión/desconexión Bluetooth y USB, y acorde discreto al terminar un agente IA), respeto estricto de **No Molestar**, cooldown anti-ráfaga (`400 ms`) y vista previa instantánea al cambiar.
  - **Efectos efímeros en toda la pantalla 100% click-through (`screen_fx.rs`, `ScreenFxApp.tsx`):** overlay bajo demanda (`?window=screen-fx`) sobre el monitor del Notch con `WS_EX_TRANSPARENT | WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`, guards anti-flash/Windhawk y descarga automática por `EphemeralWindowReaper` (**0% CPU/GPU y 0 RAM en reposo**). Renderizado GPU puro CSS/SVG (sin WebGL2 ni `backdrop-filter`, compatible con `full`/`eco`/`solid` y `prefers-reduced-motion`) con **3 efectos** (`edge-glow`, `top-ripple`, `corner-halo`), intensidad (`subtle` / `medium` / `vivid`) y color de la app (`extractDominantColor`) o de acento.
  - **Física de gota líquida y pulso cromático en el Notch (`notifDroplet.ts`, `shaders.ts`, `SolidBackdropLayer.tsx`):** modo **Toast** con *Droplet Detach* (puente metaball `sminPoly` real con *squash & stretch* y reabsorción al cerrarse), modo **Inline** con *Droplet Merge* (gota satélite circular), pulso prismático `uNotifPulse`/`uNotifPhase` de `540 ms` (borde/glow CSS en modo `solid`) y barra de progreso líquida **pausable al hover** (`scaleX`, 0 re-renders por frame).
  - **Panel dedicado y prueba en vivo (`NotchNotificationsCard.tsx`):** todos los ajustes integrados con i18n completo ES/EN, retrocompatibilidad de perfiles `.json` (`v2.0`–`v2.6.4`) y botón **"Probar notificación"** que dispara sonido, efecto de pantalla y gota líquida al instante.

---

## Novedades de la versión 2.8.1

- **Transición hacia Ajustes idéntica al morphing entre menús del Dock (`settingsMotion.ts`, `settings_win.rs`, `SettingsApp.tsx`):**
  - Se reemplazó el deslizamiento por la física exacta de **4 ejes** del cambio `Control Center ↔ Launchpad` / `Tray Overflow` (`stiffness = 420 × speed`, `damping = 30 × √speed`, subpasos de `4 ms`, fusión de las 2 cápsulas de Launchpad con `lpSplit: 1 → 0`).
  - *Crossfade* direccional superpuesto sin congelamiento previo: el panel de origen permanece nítido mientras Ajustes prepara su fotograma 0, y luego se desvanece en `110 ms` (`scale 1.00 → 0.96`, desplazamiento `12%`) mientras Ajustes entra en `180 ms` (`scale 0.96 → 1.00`, desplazamiento `10%`, compuerta `45 ms` / `25%`), sin doble cápsula de cristal.
  - Reutilización en caliente de la ventana de Ajustes (`CloseRequested` oculta con `prevent_close()` y `notify_settings_morph_ready` coordina el relevo tras 2 `rAF`, liberando VRAM tras `3 s` y respetando `EphemeralWindowReaper`).
- **Corrección real del modo No Molestar sincronizado con Windows 11 (`notifications.rs`, `app_state.rs`, `system_cmds.rs`, `NotchSection.tsx`):**
  - Se eliminó el secuestro de `QuietHours` (`AlarmsOnly`) ligado a `notch_suppress_windows_toasts`, que dejaba el modo No Molestar de Windows 11 activado permanentemente y creaba `notif_dnd.lock`.
  - Al iniciar se recupera automáticamente cualquier `notif_dnd.lock` heredado (`<= v2.8.0`) restaurando el perfil previo y el interruptor **No Molestar** ahora alterna nativamente entre `Microsoft.QuietHoursProfile.PriorityOnly` y `Microsoft.QuietHoursProfile.Unrestricted` en Windows 11 (con sincronización bidireccional cada `2 s` y soporte desde Ajustes, Centro de Control del Dock, Notch, Spotlight y Pomodoro).
  - `notchSuppressWindowsToasts` pasa a `false` por defecto (preservando retrocompatibilidad de perfiles `.json`) y se quitó el interruptor engañoso en Ajustes del Notch.

---

## Novedades de la versión 2.8.0

- **Morphing dinámico al estilo Glass Dock al abrir Ajustes (`settings_win.rs`, `settingsMotion.ts`, `settingsMorphClient.ts`):**
  - Al pulsar Ajustes desde **Launchpad** (menú Inicio), el **Centro de Control del Dock** o el **Notch**, el panel de origen ya no se colapsa antes de tiempo ni Ajustes aparece de la nada: la cápsula de cristal líquida sostiene su geometría exacta, desvanece suavemente su contenido interior (`95 ms`), fusiona las dos cápsulas de Launchpad y transfiere el testigo en el instante exacto en que Ajustes se revela.
  - La ventana de Ajustes (`940 × 660`) se posiciona sobre el monitor y rectángulo exacto del origen (`resolve_source_rect_on_monitor`, soporte multimonitor) y se desliza en **2D (X e Y)** con una curva de resorte analítica compartida entre Rust (`DwmFlush`) y WebGL2 + `clipPath` sincronizado (`evalSettingsMorphProgress`), liberando además el *fillet* superior cuando proviene del Notch en modo Mac.
  - Incluye fallback limpio en modo *reduced motion* y cuando la ventana de Ajustes ya estaba visible.
- **Ocultación y aparición líquida en gota para los sliders del borde derecho (`sideHudDroplet.ts`, `SideHudApp.tsx`):**
  - Al ocultarse el HUD derecho de brillo y volumen, el panel deja de deslizarse rígidamente: ahora se contrae verticalmente con tensión superficial, redondea sus esquinas en forma de gota y es absorbido hacia el borde derecho mediante una **segunda cápsula de menisco** fusionada dinámicamente por `sminPoly` (`smoothK` elevado hasta `32` en `full`/`eco`).
  - El contenido de los sliders se desvanece anticipadamente (`transformOrigin: "100% 50%"`) y la aparición invierte la física haciendo brotar la gota desde el borde. En modo **Sólido** se usa una sola cápsula en gota (sin menisco separado) y con `prefers-reduced-motion` hace cambio instantáneo.
  - Se amplió la gracia de ocultación/cloak en `edge_watcher.rs` y `hide_side_hud` (`280 ms` → `480 ms`) manteniendo `set_ignore_cursor_events(true)` inmediato para que la animación líquida se complete siempre antes de pausar el renderizado.

---

## Novedades de la versión 2.7.0

- **Rediseño integral del Studio de Ajustes (Liquid Glass aéreo + barra lateral vertical):**
  - Se conserva la orientación de la **barra lateral izquierda**, ahora organizada en 3 grupos (**General**, **Superficies** y **Sistema**) con nueva vista de **Inicio** (`OverviewSection.tsx`) que incluye resumen de estado, controles rápidos, presets en 1 clic y selector de perfil de rendimiento.
  - Barra superior estilizada de `52 px` con **buscador rápido (`Ctrl+K`)** que salta y resalta cualquier grupo de ajustes sin importar acentos (`settingsSearch.ts`), selector rápido de idioma (`AUTO` / `ES` / `EN`) y botones circulares de cristal.
  - Reorganización de **Óptica**, **Dock**, **Isla Dinámica**, **Panel Lateral**, **Widgets** y **Sistema** en tarjetas `SettingsGroup` translúcidas, rejillas pareadas de 2 columnas (sin muros verticales de switches), controles segmentados deslizables (`SettingSegmented`) y switches luminosos `38×22 px`, respetando el modo **Sólido** (sin `backdrop-filter: blur()`).
- **Animaciones al estilo Glass Dock (`settingsMotion.ts`, `smoothScroll.ts`):**
  - **Apertura y cierre fluidos:** expansión con escala uniforme (`0.93 → 1.00`, sin deformar el texto) desde `notch`, `dock` o `center` con radio de ventana `20 px` y disolución retráctil de `170 ms` al cerrar (`×` o `Escape`).
  - **Píldora luminosa elástica en la barra lateral:** resorte en `requestAnimationFrame` con estiramiento vertical proporcional a la velocidad (0% CPU en reposo).
  - **Transición direccional en cascada y scroll inercial:** cada sección entra en la dirección de navegación con efecto cascada y el desplazamiento por rueda usa interpolación exponencial a Hz nativos con máscaras de desvanecimiento superior/inferior.

---

## Novedades de la versión 2.6.4

- **Modularización del Dock (`DockApp.tsx`: `4,783` → `3,551` líneas):**
  - Se extrajeron `types.ts`, `DockTrayOverflowPopover.tsx`, `DockPreviewPopover.tsx`, `DockStackPopover.tsx`, `DockContextMenu.tsx` y `DockStatusTray.tsx`, preservando todos los `ref`s de animación GPU y re-exportando los tipos públicos desde `DockApp.tsx`.
  - Se añadieron **4 pruebas unitarias** en `src/windows/dock/dockGeometry.test.ts` para los helpers de geometría y altura de menús.
- **Modularización del Notch (`NotchApp.tsx`: `2,636` → `2,159` líneas) y corrección de timers:**
  - Se extrajeron `useNotchMedia.ts` (SMTC, multi-sesión, línea de tiempo, crossfade y wake en modo Smart) y `useNotchNotifications.ts` (lista de notificaciones, toast efímero y sincronización de estilo).
  - Al cerrar un toast de notificación ya no se cancelan accidentalmente los timers de animación musical.
- **Tests de regresión para perfiles `.json` heredados (`app_state.rs`, `settings_win.rs`):**
  - Nuevo helper `parse_profile_bundle_json` conectado en `import_profile_json` con sanitización automática.
  - **4 nuevas pruebas unitarias en Rust** que garantizan la importación y migración retrocompatible de perfiles desde `v2.0`, `v2.1`, `v2.2`, `v2.3` y round-trip de la versión actual.

---

## Novedades de la versión 2.6.3

- **Menú de Audio del Notch fluido y scroll vertical corregido:**
  - Las filas de salida y entrada mantienen un orden estable al cambiar de dispositivo predeterminado (`mergeAudioDeviceList`) sin saltos bruscos, con actualización optimista, rollback ante error, spinner diferido (`140 ms`), brillo sutil al seleccionar (`.just-selected`), insignia circular animada y marca de verificación siempre montada que entra/sale con escala y opacidad elástica.
  - Se bloquea el cambio accidental de pestañas del Notch con la rueda vertical dentro de los submenús de **Audio** y **Conectividad** (`data-vertical-scroll-lock="true"`) y en cualquier lista desplazable (`.glass-scroll`, `.glass-scroll-hidden`), conservando el cambio con scroll horizontal.
- **Previsualizaciones del Dock en Liquid Glass real y morphing elástico:**
  - El contenedor `.dock-preview-popover` ahora es completamente transparente para que la cápsula WebGL2 Liquid Glass renderice refracción, dispersión cromática y sombra reales, eliminando el fondo oscuro sólido y la barra horizontal nativa de Windows.
  - Nuevo motor `previewMorph.ts` con la misma física de resorte acoplada y fusión `sminPoly` de los menús del Dock: apertura/cierre desde el icono, deslizamiento rápido (`60 ms`) y *morphing* con *crossfade* suave al pasar entre previsualizaciones de distintas apps (y reajuste fluido al cerrar una ventana).

---

## Novedades de la versión 2.6.2

- **Live Activity de Antigravity autoritativa y sin falsos positivos (`ai_agents_antigravity.rs`):**
  - Detección basada en las transcripciones locales de conversación (`~/.gemini/{antigravity,antigravity-ide,antigravity-cli}/brain/<id>/.system_generated/logs/transcript.jsonl`), con descubrimiento rápido en `conversations/`, lectura eficiente de la cola (`64 KiB`–`1 MiB` tolerando líneas parciales) y caché por `(mtime, tamaño)` que re-evalúa expiración sin releer archivos sin cambios.
  - Antigravity deja de usar heurísticas de CPU/IO del árbol Electron/`language_server.exe` y palabras clave del título de ventana (evitando también falsos positivos por pestañas del navegador que mencionen «Antigravity»).
  - Respeta estados terminales (`PLANNER_RESPONSE` sin `tool_calls`, `CANCELED`, `CANCELLED`, `ERROR_MESSAGE`, `ERROR` y esperas al usuario como `ask_question` / `notify_user`) y aplica topes de antigüedad (`120 s` pensando / `180 s` trabajando).
  - Verifica que exista una ventana o proceso de Antigravity (`Antigravity.exe` / `agy.exe` / `language_server`) y conserva prioridad para hooks explícitos (`agent_activity.json`).

---

## Novedades de la versión 2.6.1

- **Live Activity de agentes IA más precisa y sin superposición:**
  - Se excluye el tráfico IPC de Chromium/Electron (`OtherTransferCount`), se rastrean deltas por subproceso *worker* real y se exigen **2 sondeos heurísticos consecutivos** para eliminar falsos positivos cuando Antigravity/Cursor/navegadores están en reposo.
  - Se añade guardia contra nombres de archivo (`thinking.ts`, `working.rs`, rutas) y detalle limpio (sin `"20 subprocess active"`).
  - La píldora compacta `.notch-agent-pill` ahora se mueve dentro de `headerInnerRef` para desvanecerse junto con la cabecera cuando aparece una Live Activity inline (modo compacto de solo orbe mientras suena música).
- **Letras en el tercio superior y traducción sincronizada:**
  - Re-anclaje vertical de la línea activa al ~19–23% superior (estilo Apple Music) eliminando el desplazamiento por `padding-top`, con máscara superior ajustada y `ResizeObserver`.
  - La traducción ahora comparte las mismas clases de profundidad, desenfoque y escala, y anima cada palabra con progreso sincronizado a los Hz nativos del monitor en el mismo `requestAnimationFrame`.
- **Sliders líquidos 100% GPU y auditoría de micro-animaciones:**
  - Relleno, menisco luminoso y thumb reescritos para moverse exclusivamente con `translate3d` a los Hz del monitor (`stepLiquidFillSpring`, sin `width`/`height` ni `skewX`/`skewY`, con `0` re-renders por frame y `prefers-reduced-motion` que preserva el valor real).
  - Corregidos los bugs de normalización en `HorizontalGlassSlider` y `SettingSlider`, eliminadas transiciones en conflicto de `global.css` y deduplicadas/limpiadas las reglas de `micro-animations.css` y `onboarding.css` (`animation-fill-mode: backwards`).

---

## Novedades de la versión 2.6.0

- **Live Activity de agentes IA en el Notch (`ai_agents.rs`):**
  - Detección automática en tiempo real de agentes de IA (Antigravity, Claude, ChatGPT, Gemini, Cursor, Codex, Windsurf, Perplexity, Copilot, DeepSeek y Grok) usando APIs documentadas de Win32 (`EnumWindows`, `CreateToolhelp32Snapshot`, `GetProcessTimes`, `GetProcessIoCounters`, señales de título/spinner braille y hook opcional `agent_activity.json`).
  - Píldora compacta y banner inline con orbe animado según el estado (**Pensando…**, **Trabajando…**, **Listo**), temporizador en vivo, clic para enfocar la ventana del agente, prioridad ordenada en la cola de Live Activities y toggle en **Ajustes → Notch** (`notchShowAgentActivity`).
- **Letras sincronizadas a Hz nativos + YRC palabra por palabra + Traducción con Google Translate:**
  - Reloj monotónico de alta resolución (`performance.now()`) y desplazamiento analítico críticamente amortiguado (`translate3d`) sin límite de 60 fps para pantallas de 60/120/144/165/240Hz+, además de eliminar `filter: drop-shadow` por frame en `.apple-lyric-word`.
  - Soporte NetEase YRC palabra por palabra (`yv=1`, `durationSec`, `joinPrev` para puntuación y contracciones) con mejora automática en modo *Auto*, más ajuste manual de sincronía (`±0.10s` / `Shift ±0.25s`) persistido por canción (LRU 40).
  - Traducción integrada desde **Música** (`lyrics_translate.rs`) con orden de respaldo verificado (`clients5.google.com` → `translate.google.com` → `translate.googleapis.com` → MyMemory), caché LRU 40, intercambio automático de idioma si coincide con el idioma detectado y toggle persistente entre pistas.
- **Sliders líquidos elásticos y micro-animaciones en toda la app:**
  - Hook `useSliderLiquidDeform` con física de resorte sub-amortiguada (`k = 290, c = 17.5`) y variables CSS en GPU (`0` re-renders por frame, soporte de `prefers-reduced-motion`) conectado en `VerticalGlassSlider`, `HorizontalGlassSlider`, `MediaScrubber`, `AppAudioSlider` y los 23 sliders de Ajustes (`SettingSlider`).
  - Nueva hoja `micro-animations.css` y correcciones de transiciones faltantes en `NotchNotificationsTab` (`195ms`), `SystemSection` (`spin-anim`), `ConnectivitySubmenu`, `AudioDevicesSubmenu`, `SpotlightApp`, `OnboardingApp`, `DesktopWidgetApp`, `SettingsApp`, `ClockPomodoroTab`, `MetricsTab` y `ShelfTab`.

---

## Novedades de la versión 2.5.2

- **Clima — Edición de ciudad estable sin cerrar el Notch:**
  - Activación real del foco de teclado en Win32/WebView2 (`window.set_focusable`, `SWP_FRAMECHANGED`, `AllowSetForegroundWindow` y `Webview::set_focus()` en el hilo principal) evitando el falso blur que provocaba el colapso del Notch al hacer clic en la ciudad o al usar `Enter`/`Escape`.
  - Gestión unificada de foco entre `NotchApp` y `NotchWeatherTab` (`data-notch-managed-edit="true"`), soporte `onMouseDown` en sugerencias y botones para no perder el foco antes del clic, y navegación por teclado (`ArrowUp` / `ArrowDown` / `Enter` / `Escape`).
  - Preservación de la zona interactiva expandida (`notch_hit_rect`) al recalcular `rcWork`, emisión de `notch:reposition`, búsqueda con región (`"San Buenaventura, Coahuila"`), deduplicación de peticiones HTTP de clima y protección contra sobrescritura de ciudad manual al iniciar.
- **Música — Tiempo restante y barra interactiva siempre disponibles:**
  - Corrección del bloqueo en `media_timeline.rs` que suprimía `duration_sec` a `0.0` (`--:--` y `can_seek = false`) con reproductores Electron/Chromium como *BitChord* cuando `LastUpdatedTime` no se actualiza continuamente.
  - Detección de timestamps obsoletos usando posición extrapolada real, prevención de envenenamiento de `stale_duration_sec`, ventana de supresión acotada, manejo correcto de cambios entre apps (`aumid`) y actualizaciones SMTC fuera de orden, y protección contra rebote (*snap-back*) al arrastrar/soltar la barra en `NotchApp` y `ControlCenterContent`.
  - Corrección de orden de hooks en `MusicTab.tsx` (evita crash al alternar `hasSession`), previsualización de letras al arrastrar el scrubber (`onScrubPreview`), mejoras en caché/parsing/filtrado de letras (duración en cubetas, TTL en `not_found`, palabras líderes Enhanced LRC, corchetes post-timestamp, entidades latinas y umbrales mínimos contra falsos positivos) y eliminación de doble blur y saltos al pausar en `AmbientArtBackdrop`.

---

## Novedades de la versión 2.5.1

- **Clima y teclado en el Notch:** se corrigió la detección de `PositionStatus` de Windows (`Disabled` vs `NotAvailable`) para ocultar el aviso amarillo de IP cuando Ubicación ya está activada en el sistema, y se añadió `set_notch_keyboard_focus` para poder escribir, borrar (`Backspace`) y usar cualquier campo de texto dentro del Notch (incluido el buscador de ciudad y contraseñas Wi-Fi).
- **Línea de tiempo blanca uniforme en los Centros de Control:** los atajos multimedia del Notch y del Dock ahora usan el mismo estilo blanco limpio con resplandor sutil que la pestaña **Música**.
- **Transición sedosa del fondo de carátula (`AmbientArtBackdrop`):** doble capa con pre-decodificación GPU antes del *crossfade* de 720 ms y retención breve ante nulos momentáneos, evitando saltos bruscos de color (más interpolación suave del tinte adaptativo del cristal en el Notch).
- **Letras limpias y línea de tiempo blindada:** decodificación de entidades HTML (`&apos;`, `&quot;`, `&amp;`, numéricas y doble codificación) en todos los proveedores de letras, gradiente desplazado (`[-24%, 0%]` → `[100%, 124%]`) sin fuga blanca en la primera letra y guardián SMTC reforzado para rechazar flushes tardíos de fin de pista y suprimir duraciones obsoletas hasta recibir los datos reales de la nueva canción.

---

## Novedades de la versión 2.5.0

- **Línea de tiempo sincronizada al cambiar de canción (`media_timeline.rs`):** guardián anti-arrastre que detecta timestamps SMTC obsoletos al pasar de pista (evitando que la barra quede atrapada en el tiempo de la canción anterior) y arranca fluidamente desde `0:00` hasta recibir la posición fresca del reproductor.
- **Letras más completas y animación cinética palabra por palabra:**
  - Límite HTTP ampliado de `256 KB` a `2 MB` para no truncar búsquedas extensas de LRCLIB.
  - Nuevos servidores sincronizados sin clave: **Kugou Music** y **Kuwo Music**, además de respaldo `/suggest` en **Lyrics.ovh** y limpieza de modificadores (`slowed down`, `sped up`, `reverb`, `remix`) en cascada automática **LRCLIB → NetEase → Kugou → Kuwo → Lyrics.ovh**.
  - Soporte de etiquetas **Enhanced LRC** (`<mm:ss.xx>palabra`), animación 60 FPS por palabra con elevación y brillo vocal, desplazamiento con física de resorte de segundo orden, puntos de interludio instrumental y micro-ajuste de sincronización (`-0.25s` / `+0.25s`) al pasar el cursor.
- **Paridad de línea de tiempo (`MediaScrubber`):** el atajo multimedia del **Centro de Control del Dock** ahora incluye la misma línea de tiempo interactiva (visible al pasar el cursor, con seek por clic/arrastre/teclado y reseteo automático al cambiar de pista).
- **Notificaciones integradas como Live Activities:** las notificaciones emergentes ahora se morphing dentro del Notch por defecto, con opción en **Ajustes → Notch** para volver al **Banner clásico** flotante debajo de la isla.
- **Botón "Activar" ubicación corregido:** se habilitaron `ms-settings:privacy-location`, `ms-settings:privacy-notifications` y `ms-settings:sound` en la lista permitida del backend; además, al volver de Configuración de Windows tras activar Ubicación, el clima detecta tu ubicación exacta automáticamente.
- **Cabecera expandida del Notch sin recortes:** pestañas y botones de acción (`Pin`, `Buscar`, `Notificaciones`, `Ajustes`) compactados para mantener margen limpio en todas las pestañas tanto en Español como en Inglés.

---

## Novedades de la versión 2.4.2

- **Abrir reproductor al hacer clic en la carátula:** en los atajos multimedia del **Centro de Control del Notch**, el **Centro de Control del Dock**, la pestaña **Música** y el **widget de Música del escritorio**, hacer clic en la carátula enfoca la ventana de la app reproductora (incluyendo Electron, navegadores y Store apps como *Spotify*, *Apple Music* o *BitChord*) o la inicia si estaba cerrada.

---

## Novedades de la versión 2.4.1

| Música · Estética Apple Music sin bordes | Clima · Ubicación exacta (Windows GPS + Selector) |
| :---: | :---: |
| ![Música v2.4.1](docs/media/music-apple-lyrics-v241.png) | ![Clima San Buenaventura](docs/media/weather-exact-v241.png) |

- **Música más limpia y sincronizada a 60 FPS:** se eliminó el texto de la fuente de audio (`IN.BITCHORD.DESKT` / `Spotify`), el recuadro de las letras y la barra de proveedores; ahora las letras flotan directamente sobre el **fondo uniforme animado de la carátula**, la carátula creció a **`84×84`** (`124×124` sin letras) con animación de escala play/pausa y pop al cambiar de pista, y un motor `requestAnimationFrame` impulsa el relleno progresivo y el desplazamiento suave a 60 FPS.
- **Mejor sincronización y cambio automático de proveedor:** soporte de etiqueta LRC `[offset:N]`, normalización de espacios `\u{00A0}` y puntuación inteligente en LRCLIB `/api/search` (evita rips con prefijo de pista o duración distinta). El cambio entre **LRCLIB → NetEase → Lyrics.ovh** es 100% automático y silencioso.
- **Ubicación exacta para Clima (Windows Location API):** integración nativa de `Windows.Devices.Geolocation.Geolocator` con *reverse geocoding* (`BigDataCloud` → `Nominatim`), aviso con enlace de 1 clic a *Configuración → Privacidad → Ubicación* si está desactivada, y buscador de ciudades con desambiguación (ej. *San Buenaventura · Coahuila, México*), tanto en el Notch como en el widget de escritorio.

---

## Novedades de la versión 2.4.0

| Live Activity integrado en el Notch (PNG + Estuche) | Clima · Geolocalización real |
| :---: | :---: |
| ![Live Activity Audífonos](docs/media/live-activity-earbuds-v240.png) | ![Clima Monclova](docs/media/weather-monclova-v240.png) |

| Música · Letras estilo Apple Music multi-proveedor |
| :---: |
| ![Música Apple Lyrics](docs/media/music-apple-lyrics-v240.png) |

- **Clima con ubicación real:** detección automática por geolocalización IP (`ipwho.is` → `get.geojs.io` → fallback zona horaria solo sin red), botón dedicado de ubicación actual (`LocateFixed`) en el Notch y campo `manual` retrocompatible para respetar ciudades elegidas manualmente.
- **Música rediseñada y letras estilo Apple Music:** nuevo módulo `AppleLyricsPanel` con profundidad de campo por distancia, desenfoque suave que se aclara al pasar el cursor, relleno progresivo horizontal sincronizado, auto-centrado fluido, limpieza automática de ruido en metadatos y soporte multi-proveedor (**Auto · LRCLIB · NetEase · Lyrics.ovh**).
- **Live Activities integrados dentro del Notch:** el propio Notch se morfea elásticamente como Dynamic Island (sin segunda cápsula flotante abajo). Los dispositivos Bluetooth de audio muestran PNGs transparentes de estudio (`earbuds.png`, `headphones.png`, `speaker.png`) y, para audífonos in-ear, icono de estuche de carga (`earbuds-case.png`) con lectura real de batería cuando Windows la expone (`—` honesto cuando no se reporta).

---

## Novedades de la versión 2.2.0

| Asistente de bienvenida (Liquid Glass) | Live Activity · Escritorios virtuales |
| :---: | :---: |
| ![Demo Onboarding](docs/media/demo-onboarding.gif) | ![Escritorios virtuales](docs/media/live-virtual-desktop.png) |

| Paso 3 · Estética en vivo | Ajustes · Live Activities y Bienvenida |
| :---: | :---: |
| ![Onboarding Estética](docs/media/onboarding-liquid-glass.png) | ![Ajustes Notch](docs/media/settings-notch-live.png) |

- **Asistente de primera vez (Onboarding):** tour guiado de 4 pasos en Liquid Glass real con vista previa en vivo (idioma, estilo Notch/Dock, barra de tareas, inicio automático, presets ópticos y acentos), detección inteligente de instalación nueva vs actualización desde `v2.1.0` y botón para reabrirlo en **Ajustes → Sistema y Diagnóstico**.
- **Nuevas Live Activities en el Notch:**
  - **Bluetooth:** conexión/desconexión con icono por categoría y `%` de batería.
  - **USB removibles:** detección automática con botones interactivos **Abrir** y **Expulsar** de forma segura (`FSCTL_LOCK_VOLUME` / `FSCTL_DISMOUNT_VOLUME` / `IOCTL_STORAGE_EJECT_MEDIA`).
  - **Escritorios virtuales de Windows 11:** píldora `Escritorio X / N` con indicadores de puntos y navegación `<` / `>` (`Ctrl + Win + Flecha`).
  - Interruptor dedicado en **Ajustes → Notch**.
- **Selector de fuente multimedia (SMTC multi-sesión):** cambia en un clic entre reproductores activos desde la pestaña *Música*.
- **Licencia y CI:** texto oficial multilínea **GNU GPLv3** y verificación `cargo clippy --lib -- -D warnings` en GitHub Actions (0 warnings).

---

## Demos animadas

| Notch dinámico y pestañas | Magnificación Liquid Glass del Dock | Buscador universal Spotlight (`Alt + Espacio`) |
| :---: | :---: | :---: |
| ![Demo Notch](docs/media/demo-notch.gif) | ![Demo Dock](docs/media/demo-dock.gif) | ![Demo Spotlight](docs/media/demo-spotlight.gif) |

---

## Galería de interfaz

| Notch · Centro de Control | Notch · Música y FFT |
| :---: | :---: |
| ![Notch Control](docs/media/notch-control.png) | ![Notch Música](docs/media/notch-music.png) |

| Dock · Centro de Control | Dock · Launchpad y perfil |
| :---: | :---: |
| ![Dock Control Center](docs/media/dock-control-center.png) | ![Dock Launchpad](docs/media/dock-launchpad.png) |

| Spotlight (`Alt + Espacio`) | Studio de Personalización (Liquid Glass puro) |
| :---: | :---: |
| ![Spotlight](docs/media/spotlight.png) | ![Ajustes](docs/media/settings-studio.png) |

---

## Novedades de la versión 2.0.0

### 1. Live Activities e inteligencia en el Notch
- **Indicador de privacidad (micrófono y cámara):** punto naranja (clic para silenciar/activar micrófono global) y verde en tiempo real mediante `ConsentStore` + respaldo WASAPI, mostrando qué apps están usándolos.
- **Progreso de descargas en vivo:** detección automática en *Descargas* (`.crdownload`, `.part`, `.opdownload`, `.tmp`) con velocidad y acceso directo al finalizar.
- **Espectro de audio FFT real (256 puntos / 8 bandas):** loopback WASAPI con ventana Hann que impulsa las barras de ecualización, el visualizador de la pestaña *Música* y la deformación orgánica `uMusicBands` del shader WebGL2 (con interruptor `musicReactiveGlass`).
- **Modo No Molestar / Enfoque:** silencia banners flotantes desde Notch y Dock Control Center, con enlace automático opcional al Pomodoro.
- **Letras sincronizadas:** búsqueda vía LRCLIB con parser LRC, caché LRU, resaltado automático y clic en cualquier línea para saltar a ese momento.

### 2. Dock y multitarea avanzada
- **Vistas previas en vivo:** miniaturas reales (`PrintWindow`) al pasar el cursor por cualquier app abierta, con enfoque y cierre individual.
- **Carpetas / *Stacks* en el Dock:** abanico en Liquid Glass con vista cuadrícula/lista, arrastre nativo de archivos y creación automática al soltar una carpeta sobre el Dock.
- **Selector de dispositivos de audio y mute de micrófono:** cambia en un clic entre salidas (audífonos, bocinas, monitor) y micrófonos (`IPolicyConfig`), además de silenciar el micrófono desde Notch o Dock.
- **Soporte multi-monitor completo:** selector de monitor para Notch y Dock, replicación del Dock en pantallas secundarias, HUD lateral que sigue al cursor y captura de respaldo GDI para pantallas secundarias.

### 3. Buscador universal Spotlight (`Alt + Espacio`)
- Cápsula flotante en Liquid Glass que combina **apps instaladas**, **búsqueda local de archivos**, **historial del portapapeles**, **acciones rápidas** (presets de óptica, energía, No Molestar, captura, ajustes, bloqueo) y **calculadora/conversor seguro al vuelo** (`18% de 450`, unidades, bases numéricas y colores `#hex ↔ rgb`).

### 4. Súper-poderes del Shelf
- **Drop Actions:** convierte imágenes a **PNG / JPG / WebP**, redimensiona al **50%**, comprime archivos y carpetas a **ZIP puro en Rust** (CRC-32 IEEE) o copia la ruta al instante.
- **Envío rápido al celular por Wi-Fi local (QR):** servidor HTTP temporal con token y expiración automática de 5 minutos + generador de código QR en SVG puro.

### 5. Personalización, automatización y nuevos widgets
- **Perfiles automáticos:** cambio Día/Noche por horario, pausa automática de reactividad musical en juegos a pantalla completa y modo económico en ahorro de batería.
- **Color adaptativo del cristal (`uAdaptiveTint`):** tintado sutil del borde y refracción a partir de la carátula de la canción o del fondo de pantalla.
- **4 nuevos Widgets de escritorio (9 en total):** *Lista de tareas (To-Do)*, *Clima compacto*, *Calendario mensual* y *Monitor de velocidad de red* (PDH `↓/↑`), junto a *Reloj*, *Música*, *Métricas*, *Pomodoro* y *Notas*.
- **Exportar e importar perfiles (`.json`):** respalda y comparte tus ajustes, presets ópticos, pines, stacks y widgets desde *Sistema y Diagnóstico*.

### 6. Pulido visual y estabilidad
- Animaciones elásticas tipo Launchpad sub-escalonadas (sin reflow de `width`/`height`) en Notch, Dock y Ajustes.
- Protección `WM_STYLECHANGING` para evitar flashes o recuadros negros con animaciones de sistema / Windhawk.
- Relleno líquido animado en sliders y eliminación de scrollbar en **Volumen por app**.
- Filtro de sesiones utilitarias (como `Microsoft.ScreenSketch`) y retención suave al cambiar de canción en el Notch.
- **Zero dependencias externas nuevas** (solo crates y paquetes base del proyecto).

---

## Requisitos

- **Windows 11** con **Microsoft Edge WebView2**
- **Para compilar desde código:** Node.js 18+ y Rust (`rustup` / `cargo`)

## Comandos de desarrollo

```powershell
# Instalar dependencias
npm install

# Ejecutar en modo desarrollo
npm run tauri dev

# Ejecutar pruebas unitarias del frontend (Vitest)
npm test

# Ejecutar pruebas unitarias del backend (Rust)
cargo test --manifest-path src-tauri/Cargo.toml --lib

# Compilar instalador de producción (NSIS)
npm run tauri build
```

El instalador NSIS se genera en:

```text
src-tauri/target/release/bundle/nsis/Lumina Glass_2.6.4_x64-setup.exe
```

## Idioma (Español / Inglés)

- Selector **Auto / Español / English** en **Ajustes → Sistema y Diagnóstico** sincronizado al instante en Notch, Dock, Launchpad, Centro de Control, Spotlight (incluyendo subtítulos de calculadora), Panel Lateral, los 9 Widgets de escritorio, menú del tray y fechas locales.

## Logs y diagnóstico

- Los registros persistentes con rotación automática (máx. 2 archivos × 1.5 MiB = 3 MiB) se guardan en `%APPDATA%\com.luminaglass.app\logs\lumina-glass.log`.
- Desde **Ajustes → Sistema y Diagnóstico** puedes **abrir la carpeta de logs** o **exportar un reporte `.txt`** con el estado de DXGI, monitores, configuración y las últimas líneas de log.

## Actualizaciones automáticas

Lumina Glass incluye un **auto-actualizador nativo en Rust** (WinHTTP + verificación criptográfica **SHA-256**, sin dependencias externas):

- Disponible en **Ajustes → Sistema y Diagnóstico → Actualizaciones de Lumina Glass**.
- Comprobación silenciosa opcional al iniciar la app desde `releases/latest/download/latest.json` (con respaldo a GitHub Releases API).
- Verifica el hash SHA-256 antes y después de descargar, cierra ordenadamente el Dock/barra de tareas y ejecuta el instalador NSIS en modo actualización (`/P /UPDATE /R`).

## CI/CD con GitHub Actions

- **`.github/workflows/ci.yml`:** en cada `push` o `pull_request` a `main` ejecuta `npm ci`, `npx tsc --noEmit`, `npm test`, `npm run build`, `cargo test --lib` y `cargo clippy --lib -- -D warnings` en Windows.
- **`.github/workflows/release.yml`:** al publicar un tag `v*` (ej. `v2.2.0`), valida que las versiones coincidan (`package.json`, `Cargo.toml`, `tauri.conf.json`), ejecuta pruebas, compila el instalador NSIS, genera `latest.json` con SHA-256 y crea/actualiza la GitHub Release automáticamente.

## Firma local opcional

Para firmar localmente los binarios con Authenticode en tu equipo:

```powershell
scripts/sign-local.ps1
```

## Licencia

Distribuido bajo la licencia **GNU General Public License v3.0 (GPL-3.0-only)**. Consulta el archivo [LICENSE](LICENSE) para más detalles.
