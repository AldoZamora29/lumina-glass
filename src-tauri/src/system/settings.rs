use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use windows::core::w;
use windows::Win32::Foundation::ERROR_FILE_NOT_FOUND;
use windows::Win32::System::Registry::{
    RegCloseKey, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER,
    KEY_SET_VALUE, REG_SZ,
};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GlassOpticsDto {
    pub blur: f64,
    pub refraction: f64,
    pub chromatic: f64,
    pub tint_alpha: f64,
    pub rim_strength: f64,
    pub smooth_k: f64,
    pub saturation: f64,
    pub shadow_strength: f64,
    pub tint_hex: String,
}

impl Default for GlassOpticsDto {
    fn default() -> Self {
        Self {
            blur: 1.35,
            refraction: 1.15,
            chromatic: 1.05,
            tint_alpha: 0.58,
            rim_strength: 1.05,
            smooth_k: 12.0,
            saturation: 1.18,
            shadow_strength: 1.0,
            tint_hex: "#0e1016".to_string(),
        }
    }
}

fn clamp_finite(v: f64, default: f64, min: f64, max: f64) -> f64 {
    if v.is_finite() {
        v.clamp(min, max)
    } else {
        default
    }
}

pub fn sanitize_glass_optics(mut o: GlassOpticsDto) -> GlassOpticsDto {
    o.blur = clamp_finite(o.blur, 1.35, 0.10, 2.80);
    o.refraction = clamp_finite(o.refraction, 1.15, 0.0, 2.0);
    o.chromatic = clamp_finite(o.chromatic, 1.05, 0.0, 2.0);
    o.tint_alpha = clamp_finite(o.tint_alpha, 0.58, 0.25, 0.85);
    o.rim_strength = clamp_finite(o.rim_strength, 1.05, 0.0, 2.0);
    o.smooth_k = clamp_finite(o.smooth_k, 12.0, 0.0, 60.0);
    o.saturation = clamp_finite(o.saturation, 1.18, 0.5, 2.0);
    o.shadow_strength = clamp_finite(o.shadow_strength, 1.0, 0.0, 1.5);
    let trimmed = o.tint_hex.trim();
    o.tint_hex = if is_valid_hex_color(trimmed) {
        trimmed.to_ascii_lowercase()
    } else {
        "#0e1016".to_string()
    };
    o
}

pub fn optics_preset_by_id(id: &str) -> GlassOpticsDto {
    match id.trim().to_ascii_lowercase().as_str() {
        "crystal" => GlassOpticsDto {
            blur: 0.35,
            refraction: 1.35,
            chromatic: 0.85,
            tint_alpha: 0.32,
            rim_strength: 1.35,
            smooth_k: 12.0,
            saturation: 1.28,
            shadow_strength: 0.9,
            tint_hex: "#101622".to_string(),
        },
        "frosted" => GlassOpticsDto {
            blur: 2.15,
            refraction: 0.75,
            chromatic: 0.45,
            tint_alpha: 0.62,
            rim_strength: 0.9,
            smooth_k: 16.0,
            saturation: 1.32,
            shadow_strength: 1.05,
            tint_hex: "#161b26".to_string(),
        },
        "prism" => GlassOpticsDto {
            blur: 1.1,
            refraction: 1.65,
            chromatic: 1.85,
            tint_alpha: 0.46,
            rim_strength: 1.65,
            smooth_k: 14.0,
            saturation: 1.48,
            shadow_strength: 1.15,
            tint_hex: "#0c1324".to_string(),
        },
        "minimal" => GlassOpticsDto {
            blur: 1.6,
            refraction: 0.25,
            chromatic: 0.0,
            tint_alpha: 0.78,
            rim_strength: 0.45,
            smooth_k: 8.0,
            saturation: 0.95,
            shadow_strength: 0.75,
            tint_hex: "#101116".to_string(),
        },
        _ => GlassOpticsDto::default(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockStackConfig {
    pub id: String,
    pub name: String,
    pub path: String,
    pub view_mode: String, // "grid" | "list"
}

fn default_true() -> bool {
    true
}

fn default_notch_notification_style() -> String {
    "inline".to_string()
}

fn default_notif_sound_preset() -> String {
    "liquid-drop".to_string()
}

fn default_notif_sound_volume() -> f64 {
    0.65
}

fn default_notif_screen_effect() -> String {
    "edge-glow".to_string()
}

fn default_notif_screen_effect_intensity() -> String {
    "medium".to_string()
}

fn default_notif_screen_effect_color() -> String {
    "app".to_string()
}

fn default_notif_animation_style() -> String {
    "droplet".to_string()
}

fn default_notch_liquid_ui_style() -> String {
    "liquid".to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppSettings {
    pub edge_enabled: bool,
    pub edge_dwell_ms: u64,
    pub edge_hide_delay_ms: u64,
    pub edge_band_top: f64,
    pub edge_band_bottom: f64,
    pub edge_trigger_margin_px: i32,
    pub hide_in_fullscreen: bool,
    pub notch_enabled: bool,
    pub notch_auto_expand: bool,
    pub notch_collapse_delay_ms: u64,
    pub notch_compact_width: u32,
    pub notch_show_clock: bool,
    pub notch_show_media: bool,
    pub notch_default_tab: String,
    pub notch_visual_style: String,
    pub notch_display_mode: String,
    pub notch_smart_hide_delay_ms: u64,
    pub notch_handle_notifications: bool,
    pub notch_suppress_windows_toasts: bool,
    #[serde(default = "default_notch_notification_style")]
    pub notch_notification_style: String,
    #[serde(default = "default_notif_sound_preset")]
    pub notif_sound_preset: String,
    #[serde(default = "default_notif_sound_volume")]
    pub notif_sound_volume: f64,
    #[serde(default = "default_true")]
    pub notif_sound_live_activities: bool,
    #[serde(default = "default_notif_screen_effect")]
    pub notif_screen_effect: String,
    #[serde(default = "default_notif_screen_effect_intensity")]
    pub notif_screen_effect_intensity: String,
    #[serde(default = "default_notif_screen_effect_color")]
    pub notif_screen_effect_color: String,
    #[serde(default = "default_notif_animation_style")]
    pub notif_animation_style: String,
    #[serde(default = "default_notch_liquid_ui_style")]
    pub notch_liquid_ui_style: String,
    #[serde(default = "default_true")]
    pub notch_live_activities_enabled: bool,
    #[serde(default = "default_true")]
    pub notch_show_agent_activity: bool,
    pub media_art_bg_opacity: f64,
    pub launch_at_startup: bool,
    pub dock_enabled: bool,
    pub dock_visual_style: String,
    pub dock_liquid_deform: bool,
    pub dock_magnification: bool,
    pub dock_magnification_scale: f64,
    pub dock_icon_size: u32,
    pub dock_bottom_margin: i32,
    pub dock_hide_taskbar: bool,
    pub dock_auto_hide: bool,
    pub dock_auto_hide_delay_ms: u64,
    pub dock_display_mode: String,
    pub dock_smart_hide_delay_ms: u64,
    pub dock_intercept_win_key: bool,
    pub dock_show_status_tray: bool,
    pub dock_clock_24h: bool,
    pub launchpad_columns: u32,
    pub launchpad_show_metrics: bool,
    pub animation_speed: f64,
    pub accent_color: String,
    pub dock_schema_version: u32,
    pub power_saver_mode: bool,
    #[serde(default)]
    pub performance_mode: String,
    pub music_reactive_glass: bool,
    pub glass_optics: Option<GlassOpticsDto>,
    pub dnd_enabled: bool,
    pub dnd_link_pomodoro: bool,
    pub notch_show_lyrics: bool,
    pub notch_monitor_index: i32,
    pub dock_monitor_index: i32,
    pub dock_duplicate_secondary: bool,
    pub side_hud_follow_cursor_monitor: bool,
    pub spotlight_enabled: bool,
    pub adaptive_glass_color: String,
    pub auto_theme_schedule_enabled: bool,
    pub auto_theme_day_preset: String,
    pub auto_theme_night_preset: String,
    pub auto_theme_day_hour: u32,
    pub auto_theme_night_hour: u32,
    pub auto_game_mode_enabled: bool,
    pub auto_battery_optics_enabled: bool,
    pub auto_check_updates: bool,
    pub language: String,
    #[serde(default = "default_true")]
    pub onboarding_completed: bool,
    pub dock_stacks: Vec<DockStackConfig>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            edge_enabled: true,
            edge_dwell_ms: 85,
            edge_hide_delay_ms: 240,
            edge_band_top: 0.22,
            edge_band_bottom: 0.78,
            edge_trigger_margin_px: 3,
            hide_in_fullscreen: true,
            notch_enabled: true,
            notch_auto_expand: true,
            notch_collapse_delay_ms: 220,
            notch_compact_width: 220,
            notch_show_clock: true,
            notch_show_media: true,
            notch_default_tab: "control".to_string(),
            notch_visual_style: "island".to_string(),
            notch_display_mode: "fixed".to_string(),
            notch_smart_hide_delay_ms: 1500,
            notch_handle_notifications: true,
            notch_suppress_windows_toasts: false,
            notch_notification_style: default_notch_notification_style(),
            notif_sound_preset: default_notif_sound_preset(),
            notif_sound_volume: default_notif_sound_volume(),
            notif_sound_live_activities: true,
            notif_screen_effect: default_notif_screen_effect(),
            notif_screen_effect_intensity: default_notif_screen_effect_intensity(),
            notif_screen_effect_color: default_notif_screen_effect_color(),
            notif_animation_style: default_notif_animation_style(),
            notch_liquid_ui_style: default_notch_liquid_ui_style(),
            notch_live_activities_enabled: true,
            notch_show_agent_activity: true,
            media_art_bg_opacity: 0.25,
            launch_at_startup: false,
            dock_enabled: true,
            dock_visual_style: "floating".to_string(),
            dock_liquid_deform: true,
            dock_magnification: true,
            dock_magnification_scale: 1.48,
            dock_icon_size: 46,
            dock_bottom_margin: 10,
            dock_hide_taskbar: true,
            dock_auto_hide: false,
            dock_auto_hide_delay_ms: 340,
            dock_display_mode: "fixed".to_string(),
            dock_smart_hide_delay_ms: 1500,
            dock_intercept_win_key: true,
            dock_show_status_tray: true,
            dock_clock_24h: false,
            launchpad_columns: 9,
            launchpad_show_metrics: true,
            animation_speed: 1.0,
            accent_color: "#38bdf8".to_string(),
            dock_schema_version: 3,
            power_saver_mode: false,
            performance_mode: "full".to_string(),
            music_reactive_glass: true,
            glass_optics: None,
            dnd_enabled: false,
            dnd_link_pomodoro: false,
            notch_show_lyrics: true,
            notch_monitor_index: -1,
            dock_monitor_index: -1,
            dock_duplicate_secondary: false,
            side_hud_follow_cursor_monitor: true,
            spotlight_enabled: true,
            adaptive_glass_color: "off".to_string(),
            auto_theme_schedule_enabled: false,
            auto_theme_day_preset: "crystal".to_string(),
            auto_theme_night_preset: "obsidian".to_string(),
            auto_theme_day_hour: 7,
            auto_theme_night_hour: 19,
            auto_game_mode_enabled: true,
            auto_battery_optics_enabled: false,
            auto_check_updates: true,
            language: "auto".to_string(),
            onboarding_completed: false,
            dock_stacks: Vec::new(),
        }
    }
}

fn is_valid_hex_color(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(|b| b.is_ascii_hexdigit())
}

pub fn sanitize_settings(mut s: AppSettings) -> AppSettings {
    s.edge_dwell_ms = s.edge_dwell_ms.clamp(30, 300);
    s.edge_hide_delay_ms = s.edge_hide_delay_ms.clamp(100, 800);
    s.edge_band_top = if s.edge_band_top.is_nan() {
        0.22
    } else {
        s.edge_band_top.clamp(0.0, 0.45)
    };
    s.edge_band_bottom = if s.edge_band_bottom.is_nan() {
        0.78
    } else {
        s.edge_band_bottom.clamp(0.55, 1.0)
    };
    if s.edge_band_bottom <= s.edge_band_top + 0.1 {
        s.edge_band_bottom = (s.edge_band_top + 0.15).min(1.0);
    }
    s.edge_trigger_margin_px = s.edge_trigger_margin_px.clamp(2, 16);

    s.notch_collapse_delay_ms = s.notch_collapse_delay_ms.clamp(80, 1000);
    s.notch_compact_width = s.notch_compact_width.clamp(180, 320);
    if !matches!(
        s.notch_default_tab.as_str(),
        "control" | "weather" | "music" | "clock" | "metrics" | "shelf"
    ) {
        s.notch_default_tab = "control".to_string();
    }
    if !matches!(s.notch_visual_style.as_str(), "island" | "notch") {
        s.notch_visual_style = "island".to_string();
    }
    if !matches!(s.notch_display_mode.as_str(), "fixed" | "smart") {
        s.notch_display_mode = "fixed".to_string();
    }
    if !matches!(s.notch_notification_style.as_str(), "inline" | "toast") {
        s.notch_notification_style = "inline".to_string();
    }
    let sound_preset = s.notif_sound_preset.trim().to_ascii_lowercase();
    s.notif_sound_preset = match sound_preset.as_str() {
        "off" | "liquid-drop" | "crystal-chime" | "soft-bubble" | "glass-tap" => sound_preset,
        _ => default_notif_sound_preset(),
    };
    s.notif_sound_volume = clamp_finite(s.notif_sound_volume, default_notif_sound_volume(), 0.0, 1.0);
    let screen_effect = s.notif_screen_effect.trim().to_ascii_lowercase();
    s.notif_screen_effect = match screen_effect.as_str() {
        "off" | "edge-glow" | "top-ripple" | "corner-halo" => screen_effect,
        _ => default_notif_screen_effect(),
    };
    let screen_intensity = s.notif_screen_effect_intensity.trim().to_ascii_lowercase();
    s.notif_screen_effect_intensity = match screen_intensity.as_str() {
        "subtle" | "medium" | "vivid" => screen_intensity,
        _ => default_notif_screen_effect_intensity(),
    };
    let screen_color = s.notif_screen_effect_color.trim().to_ascii_lowercase();
    s.notif_screen_effect_color = match screen_color.as_str() {
        "app" | "accent" => screen_color,
        _ => default_notif_screen_effect_color(),
    };
    let anim_style = s.notif_animation_style.trim().to_ascii_lowercase();
    s.notif_animation_style = match anim_style.as_str() {
        "droplet" | "classic" => anim_style,
        _ => default_notif_animation_style(),
    };
    let liquid_ui = s.notch_liquid_ui_style.trim().to_ascii_lowercase();
    s.notch_liquid_ui_style = match liquid_ui.as_str() {
        "liquid" | "subtle" | "off" => liquid_ui,
        _ => default_notch_liquid_ui_style(),
    };
    s.notch_smart_hide_delay_ms = s.notch_smart_hide_delay_ms.clamp(300, 15000);
    s.media_art_bg_opacity = clamp_finite(s.media_art_bg_opacity, 0.25, 0.0, 0.85);

    s.dock_icon_size = s.dock_icon_size.clamp(36, 64);
    s.dock_magnification_scale = if s.dock_magnification_scale.is_nan() {
        1.48
    } else {
        s.dock_magnification_scale.clamp(1.05, 1.80)
    };
    s.dock_bottom_margin = s.dock_bottom_margin.clamp(0, 32);
    s.dock_auto_hide_delay_ms = s.dock_auto_hide_delay_ms.clamp(100, 1200);
    if !matches!(s.dock_display_mode.as_str(), "fixed" | "smart") {
        s.dock_display_mode = "fixed".to_string();
    }
    if !matches!(s.language.as_str(), "auto" | "es" | "en") {
        s.language = "auto".to_string();
    }
    if !matches!(s.performance_mode.as_str(), "full" | "eco" | "solid") {
        s.performance_mode = if s.power_saver_mode {
            "eco".to_string()
        } else {
            "full".to_string()
        };
    }
    s.power_saver_mode = s.performance_mode != "full";
    if !matches!(
        s.dock_visual_style.as_str(),
        "floating" | "notch" | "full-width"
    ) {
        s.dock_visual_style = "floating".to_string();
    }
    s.dock_smart_hide_delay_ms = s.dock_smart_hide_delay_ms.clamp(300, 15000);
    s.dock_auto_hide = s.dock_display_mode == "smart";
    s.launchpad_columns = s.launchpad_columns.clamp(6, 11);
    s.animation_speed = if s.animation_speed.is_nan() {
        1.0
    } else {
        s.animation_speed.clamp(0.6, 1.6)
    };
    if !is_valid_hex_color(s.accent_color.trim()) {
        s.accent_color = "#38bdf8".to_string();
    } else {
        s.accent_color = s.accent_color.trim().to_string();
    }

    if !s.dock_enabled {
        s.dock_hide_taskbar = false;
    }
    if s.dock_schema_version < 3 {
        s.dock_schema_version = 3;
    }
    s.glass_optics = s.glass_optics.map(sanitize_glass_optics);
    s.notch_monitor_index = s.notch_monitor_index.clamp(-1, 16);
    s.dock_monitor_index = s.dock_monitor_index.clamp(-1, 16);
    if !matches!(
        s.adaptive_glass_color.as_str(),
        "off" | "media" | "wallpaper"
    ) {
        s.adaptive_glass_color = "off".to_string();
    }
    if !matches!(
        s.auto_theme_day_preset.as_str(),
        "obsidian" | "crystal" | "frosted" | "prism" | "minimal"
    ) {
        s.auto_theme_day_preset = "crystal".to_string();
    }
    if !matches!(
        s.auto_theme_night_preset.as_str(),
        "obsidian" | "crystal" | "frosted" | "prism" | "minimal"
    ) {
        s.auto_theme_night_preset = "obsidian".to_string();
    }
    s.auto_theme_day_hour = s.auto_theme_day_hour.clamp(0, 23);
    s.auto_theme_night_hour = s.auto_theme_night_hour.clamp(0, 23);
    s.dock_stacks = s
        .dock_stacks
        .into_iter()
        .filter_map(|mut st| {
            let trimmed_path = st.path.trim().to_string();
            if trimmed_path.is_empty() {
                return None;
            }
            st.path = trimmed_path;
            st.id = st.id.trim().to_string();
            st.name = st.name.trim().to_string();
            if !matches!(st.view_mode.as_str(), "grid" | "list") {
                st.view_mode = "grid".to_string();
            }
            Some(st)
        })
        .take(12)
        .collect();
    s
}

pub fn sync_windows_startup(enabled: bool) -> Result<(), String> {
    unsafe {
        let mut hkey = HKEY::default();
        let res = RegOpenKeyExW(
            HKEY_CURRENT_USER,
            w!(r"Software\Microsoft\Windows\CurrentVersion\Run"),
            0,
            KEY_SET_VALUE,
            &mut hkey,
        );
        if res.is_err() {
            return Err(format!("RegOpenKeyExW failed: {:?}", res));
        }

        let op_res = if enabled {
            let exe = std::env::current_exe()
                .map_err(|e| format!("current_exe failed: {e}"))?;
            let val_str = format!("\"{}\"", exe.to_string_lossy());
            let mut utf16: Vec<u16> = val_str.encode_utf16().collect();
            utf16.push(0);
            let bytes = std::slice::from_raw_parts(utf16.as_ptr() as *const u8, utf16.len() * 2);
            let set_res = RegSetValueExW(hkey, w!("LuminaGlass"), 0, REG_SZ, Some(bytes));
            if set_res.is_err() {
                Err(format!("RegSetValueExW failed: {:?}", set_res))
            } else {
                Ok(())
            }
        } else {
            let del_res = RegDeleteValueW(hkey, w!("LuminaGlass"));
            if del_res.is_ok() || del_res == ERROR_FILE_NOT_FOUND {
                Ok(())
            } else {
                Err(format!("RegDeleteValueW failed: {:?}", del_res))
            }
        };

        let _ = RegCloseKey(hkey);
        op_res
    }
}

pub struct SettingsStore {
    path: PathBuf,
    current: RwLock<AppSettings>,
}

pub(crate) fn load_settings_from_path(path: &std::path::Path) -> (AppSettings, bool) {
    if !path.exists() {
        return (AppSettings::default(), false);
    }
    match std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<AppSettings>(&raw).ok())
    {
        Some(parsed) => migrate_settings(parsed),
        None => (
            AppSettings {
                onboarding_completed: true,
                ..AppSettings::default()
            },
            false,
        ),
    }
}

impl SettingsStore {
    pub fn load_or_default(app_data_dir: PathBuf) -> Arc<Self> {
        let _ = std::fs::create_dir_all(&app_data_dir);
        let path = app_data_dir.join("settings.json");

        let (loaded, migrated) = load_settings_from_path(&path);
        if migrated {
            if let Ok(json) = serde_json::to_string_pretty(&loaded) {
                let _ = std::fs::write(&path, json);
            }
        }

        if loaded.launch_at_startup {
            let _ = sync_windows_startup(true);
        }

        Arc::new(Self {
            path,
            current: RwLock::new(loaded),
        })
    }

    pub fn get(&self) -> AppSettings {
        self.current
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn update(&self, incoming: AppSettings) -> Result<AppSettings, String> {
        let clean = sanitize_settings(incoming);
        let prev_startup = self
            .current
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .launch_at_startup;
        if clean.launch_at_startup != prev_startup {
            sync_windows_startup(clean.launch_at_startup)?;
        }

        let json = serde_json::to_string_pretty(&clean)
            .map_err(|e| format!("Serialize settings failed: {e}"))?;
        if let Some(parent) = self.path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        std::fs::write(&self.path, json).map_err(|e| format!("Write settings failed: {e}"))?;
        *self.current.write().unwrap_or_else(|e| e.into_inner()) = clean.clone();
        Ok(clean)
    }
}

fn migrate_settings(mut parsed: AppSettings) -> (AppSettings, bool) {
    let mut migrated = false;
    if parsed.dock_schema_version < 2 {
        parsed.dock_hide_taskbar = parsed.dock_enabled;
        parsed.dock_schema_version = 2;
        migrated = true;
    }
    if parsed.dock_schema_version < 3 {
        parsed.dock_display_mode = if parsed.dock_auto_hide {
            "smart".to_string()
        } else {
            "fixed".to_string()
        };
        if parsed.notch_default_tab == "music" {
            parsed.notch_default_tab = "control".to_string();
        }
        parsed.dock_schema_version = 3;
        migrated = true;
    }
    (sanitize_settings(parsed), migrated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_settings_clamps_ranges_and_band_order() {
        let s = sanitize_settings(AppSettings {
            edge_enabled: true,
            edge_dwell_ms: 5,
            edge_hide_delay_ms: 2500,
            edge_band_top: -0.2,
            edge_band_bottom: 1.4,
            edge_trigger_margin_px: 50,
            hide_in_fullscreen: false,
            notch_enabled: true,
            notch_auto_expand: true,
            notch_collapse_delay_ms: 10,
            notch_compact_width: 900,
            notch_show_clock: false,
            notch_show_media: true,
            notch_default_tab: "invalid".to_string(),
            notch_visual_style: "capsule".to_string(),
            notch_display_mode: "unknown".to_string(),
            notch_smart_hide_delay_ms: 100,
            notch_handle_notifications: false,
            notch_suppress_windows_toasts: false,
            media_art_bg_opacity: 0.5,
            launch_at_startup: false,
            dock_enabled: true,
            dock_visual_style: "invalid-style".to_string(),
            dock_liquid_deform: false,
            dock_magnification: true,
            dock_magnification_scale: 3.0,
            dock_icon_size: 120,
            dock_bottom_margin: -5,
            dock_hide_taskbar: true,
            dock_auto_hide: true,
            dock_auto_hide_delay_ms: 5000,
            dock_display_mode: "floating".to_string(),
            dock_smart_hide_delay_ms: 50,
            dock_intercept_win_key: true,
            dock_show_status_tray: true,
            dock_clock_24h: true,
            launchpad_columns: 20,
            launchpad_show_metrics: false,
            animation_speed: 4.0,
            accent_color: "not-hex".to_string(),
            dock_schema_version: 3,
            power_saver_mode: false,
            performance_mode: "full".to_string(),
            music_reactive_glass: true,
            glass_optics: Some(GlassOpticsDto {
                blur: 9.0,
                refraction: -1.0,
                chromatic: f64::NAN,
                tint_alpha: 0.1,
                rim_strength: 5.0,
                smooth_k: 99.0,
                saturation: 0.2,
                shadow_strength: f64::INFINITY,
                tint_hex: "bad".to_string(),
            }),
            ..Default::default()
        });
        assert_eq!(s.edge_dwell_ms, 30);
        assert_eq!(s.edge_hide_delay_ms, 800);
        assert_eq!(s.edge_band_top, 0.0);
        assert_eq!(s.edge_band_bottom, 1.0);
        assert_eq!(s.edge_trigger_margin_px, 16);
        assert_eq!(s.notch_collapse_delay_ms, 80);
        assert_eq!(s.notch_compact_width, 320);
        assert_eq!(s.notch_default_tab, "control");
        assert_eq!(s.notch_visual_style, "island");
        assert_eq!(s.notch_display_mode, "fixed");
        assert_eq!(s.notch_smart_hide_delay_ms, 300);
        assert!((s.dock_magnification_scale - 1.80).abs() < 1e-6);
        assert_eq!(s.dock_icon_size, 64);
        assert_eq!(s.dock_bottom_margin, 0);
        assert_eq!(s.dock_auto_hide_delay_ms, 1200);
        assert_eq!(s.dock_display_mode, "fixed");
        assert_eq!(s.dock_visual_style, "floating");
        assert!(!s.dock_liquid_deform);
        assert!(!s.notch_handle_notifications);
        assert!(!s.notch_suppress_windows_toasts);
        assert_eq!(s.dock_smart_hide_delay_ms, 300);
        assert!(!s.dock_auto_hide);
        assert_eq!(s.launchpad_columns, 11);
        assert!((s.animation_speed - 1.6).abs() < 1e-6);
        assert_eq!(s.accent_color, "#38bdf8");
        assert!(s.dock_hide_taskbar);
        assert_eq!(s.dock_schema_version, 3);
        let optics = s.glass_optics.expect("optics should remain Some");
        assert!((optics.blur - 2.80).abs() < 1e-6);
        assert!((optics.refraction - 0.0).abs() < 1e-6);
        assert!((optics.chromatic - 1.05).abs() < 1e-6);
        assert!((optics.tint_alpha - 0.25).abs() < 1e-6);
        assert!((optics.rim_strength - 2.0).abs() < 1e-6);
        assert!((optics.smooth_k - 60.0).abs() < 1e-6);
        assert!((optics.saturation - 0.5).abs() < 1e-6);
        assert!((optics.shadow_strength - 1.0).abs() < 1e-6);
        assert_eq!(optics.tint_hex, "#0e1016");

        let default_optics = GlassOpticsDto::default();
        assert_eq!(default_optics.tint_hex, "#0e1016");
        assert!((default_optics.blur - 1.35).abs() < 1e-6);
        let defaults = AppSettings::default();
        assert!(!defaults.power_saver_mode);
        assert!(defaults.auto_check_updates);
        assert_eq!(defaults.language, "auto");
        assert_eq!(defaults.notch_visual_style, "island");
        assert_eq!(defaults.notch_default_tab, "control");
        assert_eq!(defaults.notch_display_mode, "fixed");
        assert_eq!(defaults.notch_smart_hide_delay_ms, 1500);
        assert_eq!(defaults.dock_display_mode, "fixed");
        assert_eq!(defaults.dock_visual_style, "floating");
        assert!(defaults.dock_liquid_deform);
        assert!(defaults.notch_handle_notifications);
        assert!(!defaults.notch_suppress_windows_toasts);
        assert_eq!(defaults.dock_smart_hide_delay_ms, 1500);
        assert_eq!(defaults.dock_schema_version, 3);

        let weather_and_notch = sanitize_settings(AppSettings {
            notch_default_tab: "weather".to_string(),
            dock_visual_style: "notch".to_string(),
            ..Default::default()
        });
        assert_eq!(weather_and_notch.notch_default_tab, "weather");
        assert_eq!(weather_and_notch.dock_visual_style, "notch");

        let full_width = sanitize_settings(AppSettings {
            dock_visual_style: "full-width".to_string(),
            ..Default::default()
        });
        assert_eq!(full_width.dock_visual_style, "full-width");

        let smart = sanitize_settings(AppSettings {
            notch_display_mode: "smart".to_string(),
            notch_smart_hide_delay_ms: 99000,
            dock_display_mode: "smart".to_string(),
            dock_smart_hide_delay_ms: 99000,
            notch_visual_style: "notch".to_string(),
            notch_default_tab: "music".to_string(),
            ..Default::default()
        });
        assert_eq!(smart.notch_display_mode, "smart");
        assert_eq!(smart.notch_smart_hide_delay_ms, 15000);
        assert_eq!(smart.dock_display_mode, "smart");
        assert_eq!(smart.dock_smart_hide_delay_ms, 15000);
        assert!(smart.dock_auto_hide);
        assert_eq!(smart.notch_visual_style, "notch");
        assert_eq!(smart.notch_default_tab, "music");

        let disabled = sanitize_settings(AppSettings {
            dock_enabled: false,
            dock_hide_taskbar: true,
            dock_icon_size: 10,
            dock_schema_version: 0,
            accent_color: "#a855f7".to_string(),
            ..Default::default()
        });
        assert_eq!(disabled.dock_icon_size, 36);
        assert!(!disabled.dock_hide_taskbar);
        assert_eq!(disabled.dock_schema_version, 3);
        assert_eq!(disabled.accent_color, "#a855f7");
    }

    #[test]
    fn migrate_settings_upgrades_v1_and_v2_to_v3() {
        let v1 = AppSettings {
            dock_enabled: true,
            dock_hide_taskbar: false,
            dock_auto_hide: true,
            notch_default_tab: "music".to_string(),
            dock_schema_version: 1,
            ..Default::default()
        };
        let (migrated_v1, did_migrate_v1) = migrate_settings(v1);
        assert!(did_migrate_v1);
        assert!(migrated_v1.dock_hide_taskbar);
        assert_eq!(migrated_v1.dock_display_mode, "smart");
        assert!(migrated_v1.dock_auto_hide);
        assert_eq!(migrated_v1.notch_default_tab, "control");
        assert_eq!(migrated_v1.dock_schema_version, 3);

        let v2_fixed = AppSettings {
            dock_enabled: true,
            dock_hide_taskbar: false,
            dock_auto_hide: false,
            notch_default_tab: "music".to_string(),
            dock_schema_version: 2,
            ..Default::default()
        };
        let (migrated_v2, did_migrate_v2) = migrate_settings(v2_fixed);
        assert!(did_migrate_v2);
        assert!(!migrated_v2.dock_hide_taskbar);
        assert_eq!(migrated_v2.dock_display_mode, "fixed");
        assert!(!migrated_v2.dock_auto_hide);
        assert_eq!(migrated_v2.notch_default_tab, "control");
        assert_eq!(migrated_v2.dock_schema_version, 3);

        let v3 = AppSettings {
            dock_schema_version: 3,
            notch_default_tab: "music".to_string(),
            dock_display_mode: "smart".to_string(),
            ..Default::default()
        };
        let (kept_v3, did_migrate_v3) = migrate_settings(v3);
        assert!(!did_migrate_v3);
        assert_eq!(kept_v3.notch_default_tab, "music");
        assert_eq!(kept_v3.dock_display_mode, "smart");
        assert!(kept_v3.dock_auto_hide);
    }

    #[test]
    fn media_art_bg_opacity_defaults_and_clamps() {
        let defaults = AppSettings::default();
        assert!((defaults.media_art_bg_opacity - 0.25).abs() < 1e-6);

        let low = sanitize_settings(AppSettings {
            media_art_bg_opacity: -0.4,
            ..Default::default()
        });
        assert!((low.media_art_bg_opacity - 0.0).abs() < 1e-6);

        let high = sanitize_settings(AppSettings {
            media_art_bg_opacity: 1.5,
            ..Default::default()
        });
        assert!((high.media_art_bg_opacity - 0.85).abs() < 1e-6);

        let nan = sanitize_settings(AppSettings {
            media_art_bg_opacity: f64::NAN,
            ..Default::default()
        });
        assert!((nan.media_art_bg_opacity - 0.25).abs() < 1e-6);
    }

    #[test]
    fn music_reactive_glass_defaults_true_and_roundtrips_false() {
        let defaults = AppSettings::default();
        assert!(defaults.music_reactive_glass);

        let from_empty: AppSettings =
            serde_json::from_str("{}").expect("empty JSON should deserialize with defaults");
        assert!(from_empty.music_reactive_glass);

        let disabled = AppSettings {
            music_reactive_glass: false,
            ..Default::default()
        };
        let json = serde_json::to_string(&disabled).expect("serialize settings");
        let parsed: AppSettings = serde_json::from_str(&json).expect("deserialize settings");
        assert!(!parsed.music_reactive_glass);
    }

    #[test]
    fn new_settings_defaults_and_sanitization_work() {
        let d = AppSettings::default();
        assert!(!d.dnd_enabled);
        assert!(!d.dnd_link_pomodoro);
        assert!(d.notch_show_lyrics);
        assert_eq!(d.notch_monitor_index, -1);
        assert_eq!(d.dock_monitor_index, -1);
        assert!(!d.dock_duplicate_secondary);
        assert!(d.side_hud_follow_cursor_monitor);
        assert!(d.spotlight_enabled);
        assert_eq!(d.adaptive_glass_color, "off");
        assert!(!d.auto_theme_schedule_enabled);
        assert_eq!(d.auto_theme_day_preset, "crystal");
        assert_eq!(d.auto_theme_night_preset, "obsidian");
        assert_eq!(d.auto_theme_day_hour, 7);
        assert_eq!(d.auto_theme_night_hour, 19);
        assert!(d.auto_game_mode_enabled);
        assert!(!d.auto_battery_optics_enabled);
        assert!(d.dock_stacks.is_empty());

        let stacks: Vec<DockStackConfig> = (0..15)
            .map(|i| DockStackConfig {
                id: format!("s{i}"),
                name: format!("Stack {i}"),
                path: if i == 0 {
                    "   ".to_string()
                } else {
                    format!("C:\\folder_{i}")
                },
                view_mode: if i % 2 == 0 {
                    "invalid".to_string()
                } else {
                    "list".to_string()
                },
            })
            .collect();

        let s = sanitize_settings(AppSettings {
            notch_monitor_index: -9,
            dock_monitor_index: 99,
            adaptive_glass_color: "neon".to_string(),
            auto_theme_day_preset: "unknown".to_string(),
            auto_theme_night_preset: "unknown".to_string(),
            auto_theme_day_hour: 40,
            auto_theme_night_hour: 25,
            dock_stacks: stacks,
            ..Default::default()
        });

        assert_eq!(s.notch_monitor_index, -1);
        assert_eq!(s.dock_monitor_index, 16);
        assert_eq!(s.adaptive_glass_color, "off");
        assert_eq!(s.auto_theme_day_preset, "crystal");
        assert_eq!(s.auto_theme_night_preset, "obsidian");
        assert_eq!(s.auto_theme_day_hour, 23);
        assert_eq!(s.auto_theme_night_hour, 23);
        assert_eq!(s.dock_stacks.len(), 12);
        assert_eq!(s.dock_stacks[0].id, "s1");
        assert_eq!(s.dock_stacks[0].view_mode, "list");
        assert_eq!(s.dock_stacks[1].view_mode, "grid");
    }

    #[test]
    fn optics_preset_by_id_matches_all_five_presets() {
        let crystal = optics_preset_by_id("crystal");
        assert!((crystal.blur - 0.35).abs() < 1e-6);
        assert!((crystal.refraction - 1.35).abs() < 1e-6);
        assert!((crystal.chromatic - 0.85).abs() < 1e-6);
        assert!((crystal.tint_alpha - 0.32).abs() < 1e-6);
        assert!((crystal.rim_strength - 1.35).abs() < 1e-6);
        assert!((crystal.smooth_k - 12.0).abs() < 1e-6);
        assert!((crystal.saturation - 1.28).abs() < 1e-6);
        assert!((crystal.shadow_strength - 0.9).abs() < 1e-6);
        assert_eq!(crystal.tint_hex, "#101622");

        let frosted = optics_preset_by_id("frosted");
        assert!((frosted.blur - 2.15).abs() < 1e-6);
        assert_eq!(frosted.tint_hex, "#161b26");

        let prism = optics_preset_by_id("prism");
        assert!((prism.chromatic - 1.85).abs() < 1e-6);
        assert_eq!(prism.tint_hex, "#0c1324");

        let minimal = optics_preset_by_id("minimal");
        assert!((minimal.chromatic - 0.0).abs() < 1e-6);
        assert_eq!(minimal.tint_hex, "#101116");

        assert_eq!(optics_preset_by_id("obsidian"), GlassOpticsDto::default());
        assert_eq!(optics_preset_by_id("unknown"), GlassOpticsDto::default());
    }

    #[test]
    fn onboarding_smart_detection_handles_fresh_and_upgrade_cases() {
        let dir = std::env::temp_dir().join(format!(
            "lumina-settings-onboarding-test-{}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&dir);
        let missing_path = dir.join("does-not-exist.json");
        let (fresh, _) = load_settings_from_path(&missing_path);
        assert!(!fresh.onboarding_completed);

        let upgrade_path = dir.join("v210-settings.json");
        std::fs::write(&upgrade_path, r##"{ "accentColor": "#ff6600", "dockSchemaVersion": 3 }"##)
            .unwrap();
        let (upgraded, _) = load_settings_from_path(&upgrade_path);
        assert!(upgraded.onboarding_completed);
        assert_eq!(upgraded.accent_color, "#ff6600");

        let explicit_false_path = dir.join("explicit-false.json");
        std::fs::write(&explicit_false_path, r#"{ "onboardingCompleted": false }"#).unwrap();
        let (exp_false, _) = load_settings_from_path(&explicit_false_path);
        assert!(!exp_false.onboarding_completed);

        let explicit_true_path = dir.join("explicit-true.json");
        std::fs::write(&explicit_true_path, r#"{ "onboardingCompleted": true }"#).unwrap();
        let (exp_true, _) = load_settings_from_path(&explicit_true_path);
        assert!(exp_true.onboarding_completed);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn performance_mode_preserves_backward_compat_with_power_saver() {
        let legacy_eco: AppSettings =
            serde_json::from_str(r#"{ "powerSaverMode": true }"#).unwrap();
        let legacy_eco = sanitize_settings(legacy_eco);
        assert_eq!(legacy_eco.performance_mode, "eco");
        assert!(legacy_eco.power_saver_mode);

        let legacy_full: AppSettings =
            serde_json::from_str(r#"{ "powerSaverMode": false }"#).unwrap();
        let legacy_full = sanitize_settings(legacy_full);
        assert_eq!(legacy_full.performance_mode, "full");
        assert!(!legacy_full.power_saver_mode);

        let solid: AppSettings =
            serde_json::from_str(r#"{ "performanceMode": "solid" }"#).unwrap();
        let solid = sanitize_settings(solid);
        assert_eq!(solid.performance_mode, "solid");
        assert!(solid.power_saver_mode);

        let bad: AppSettings =
            serde_json::from_str(r#"{ "performanceMode": "invalid", "powerSaverMode": true }"#)
                .unwrap();
        let bad = sanitize_settings(bad);
        assert_eq!(bad.performance_mode, "eco");
        assert!(bad.power_saver_mode);
    }

    #[test]
    fn notch_notification_style_defaults_to_inline_and_sanitizes() {
        let legacy: AppSettings = serde_json::from_str(r#"{ "notchEnabled": true }"#).unwrap();
        let legacy = sanitize_settings(legacy);
        assert_eq!(legacy.notch_notification_style, "inline");

        let toast: AppSettings =
            serde_json::from_str(r#"{ "notchNotificationStyle": "toast" }"#).unwrap();
        let toast = sanitize_settings(toast);
        assert_eq!(toast.notch_notification_style, "toast");

        let invalid: AppSettings =
            serde_json::from_str(r#"{ "notchNotificationStyle": "popup" }"#).unwrap();
        let invalid = sanitize_settings(invalid);
        assert_eq!(invalid.notch_notification_style, "inline");
    }

    #[test]
    fn notch_show_agent_activity_defaults_true_for_legacy_settings() {
        let legacy: AppSettings = serde_json::from_str(r#"{ "notchEnabled": true }"#).unwrap();
        assert!(legacy.notch_show_agent_activity);

        let disabled: AppSettings =
            serde_json::from_str(r#"{ "notchShowAgentActivity": false }"#).unwrap();
        assert!(!disabled.notch_show_agent_activity);
        assert!(!sanitize_settings(disabled).notch_show_agent_activity);
    }

    #[test]
    fn notif_package_a_settings_default_and_sanitize() {
        let legacy: AppSettings = serde_json::from_str(r#"{ "notchEnabled": true }"#).unwrap();
        assert_eq!(legacy.notif_sound_preset, "liquid-drop");
        assert!((legacy.notif_sound_volume - 0.65).abs() < 1e-6);
        assert!(legacy.notif_sound_live_activities);
        assert_eq!(legacy.notif_screen_effect, "edge-glow");
        assert_eq!(legacy.notif_screen_effect_intensity, "medium");
        assert_eq!(legacy.notif_screen_effect_color, "app");
        assert_eq!(legacy.notif_animation_style, "droplet");

        let invalid = sanitize_settings(AppSettings {
            notif_sound_preset: "airhorn".to_string(),
            notif_sound_volume: 2.5,
            notif_screen_effect: "laser".to_string(),
            notif_screen_effect_intensity: "extreme".to_string(),
            notif_screen_effect_color: "rainbow".to_string(),
            notif_animation_style: "bounce".to_string(),
            ..Default::default()
        });
        assert_eq!(invalid.notif_sound_preset, "liquid-drop");
        assert!((invalid.notif_sound_volume - 1.0).abs() < 1e-6);
        assert_eq!(invalid.notif_screen_effect, "edge-glow");
        assert_eq!(invalid.notif_screen_effect_intensity, "medium");
        assert_eq!(invalid.notif_screen_effect_color, "app");
        assert_eq!(invalid.notif_animation_style, "droplet");

        let low = sanitize_settings(AppSettings {
            notif_sound_volume: -0.5,
            ..Default::default()
        });
        assert!((low.notif_sound_volume - 0.0).abs() < 1e-6);

        let nan = sanitize_settings(AppSettings {
            notif_sound_volume: f64::NAN,
            ..Default::default()
        });
        assert!((nan.notif_sound_volume - 0.65).abs() < 1e-6);

        let valid = sanitize_settings(AppSettings {
            notif_sound_preset: " Crystal-Chime ".to_string(),
            notif_sound_volume: 0.42,
            notif_sound_live_activities: false,
            notif_screen_effect: " TOP-RIPPLE ".to_string(),
            notif_screen_effect_intensity: "VIVID".to_string(),
            notif_screen_effect_color: "Accent".to_string(),
            notif_animation_style: "Classic".to_string(),
            ..Default::default()
        });
        assert_eq!(valid.notif_sound_preset, "crystal-chime");
        assert!((valid.notif_sound_volume - 0.42).abs() < 1e-6);
        assert!(!valid.notif_sound_live_activities);
        assert_eq!(valid.notif_screen_effect, "top-ripple");
        assert_eq!(valid.notif_screen_effect_intensity, "vivid");
        assert_eq!(valid.notif_screen_effect_color, "accent");
        assert_eq!(valid.notif_animation_style, "classic");
    }

    #[test]
    fn notch_liquid_ui_style_defaults_and_sanitizes() {
        let legacy: AppSettings = serde_json::from_str(r#"{ "notchEnabled": true }"#).unwrap();
        assert_eq!(legacy.notch_liquid_ui_style, "liquid");

        let subtle = sanitize_settings(AppSettings {
            notch_liquid_ui_style: " SUBTLE ".to_string(),
            ..Default::default()
        });
        assert_eq!(subtle.notch_liquid_ui_style, "subtle");

        let off = sanitize_settings(AppSettings {
            notch_liquid_ui_style: "off".to_string(),
            ..Default::default()
        });
        assert_eq!(off.notch_liquid_ui_style, "off");

        let invalid = sanitize_settings(AppSettings {
            notch_liquid_ui_style: "bouncy".to_string(),
            ..Default::default()
        });
        assert_eq!(invalid.notch_liquid_ui_style, "liquid");
    }
}
