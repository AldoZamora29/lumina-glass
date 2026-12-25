# Lumina Glass v1.0.0

Suite de utilidades de escritorio para **Windows 11** con renderizado **Liquid Glass** en tiempo real (WebGL2 + desenfoque Dual-Kawase + refracción y aberración cromática).

## Características principales

- **Notch dinámico / Isla superior**: Centro de Control, clima, reproductor de música (SMTC), reloj y Pomodoro, métricas del sistema (CPU/GPU/RAM), bandeja de archivos y portapapeles, y notificaciones de Windows con iconos reales.
- **Dock inferior Liquid Glass**: Launchpad con menú de perfil y acciones de energía, acceso rápido al Centro de Control, menú de procesos en segundo plano, reemplazo/restauración segura de la barra de tareas de Windows, modos *Fijo* / *Inteligente* y estilos *Flotante* / *Notch* / *Ancho completo*.
- **Panel lateral deslizante e indicadores OSD**: Control de brillo (sincronizado mediante WMI + DDC/CI) y volumen, además de OSD de cambio de idioma (`Win + Espacio`).
- **Widgets flotantes de escritorio**: Widgets independientes con estética *Liquid Glass* o *Minimal*: **Reloj**, **Música**, **Métricas**, **Pomodoro** y **Notas**.

## Requisitos

- **Windows 11** con **Microsoft Edge WebView2**
- **Node.js 18+**
- **Rust toolchain** (`rustup` / `cargo`)

## Comandos

```powershell
# Instalar dependencias
npm install

# Ejecutar en modo desarrollo
npm run tauri dev

# Compilar build de producción (genera el instalador NSIS)
npm run tauri build
```

El instalador NSIS se genera en:

```text
src-tauri/target/release/bundle/nsis/
```

## Firma local opcional

Para firmar localmente los binarios con Authenticode en tu equipo, puedes usar el script opcional:

```powershell
scripts/sign-local.ps1
```
