use crate::system::weather_geo::{
    detect_windows_geolocation, parse_open_meteo_city_options, rank_city_options_with_hint,
    reverse_geocode_coords, split_city_and_region_hint, WindowsGeoOutcome,
};
use serde::{Deserialize, Serialize};
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
use windows::core::{w, HSTRING, PCWSTR};
use windows::Win32::Networking::WinHttp::{
    WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryDataAvailable,
    WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest,
    WinHttpSetTimeouts, INTERNET_DEFAULT_HTTPS_PORT, WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
    WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_FLAG_REFRESH, WINHTTP_FLAG_SECURE,
    WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
};

const GEO_CACHE_TTL_SECS: u64 = 12 * 60 * 60;
const WEATHER_REFRESH_NORMAL: Duration = Duration::from_secs(15 * 60);
const WEATHER_REFRESH_POWER_SAVER: Duration = Duration::from_secs(30 * 60);
const WEATHER_RETRY_INITIAL: Duration = Duration::from_secs(60);
const MAX_RESPONSE_BYTES: usize = 128 * 1024;
const HOURLY_SLICE_LEN: usize = 10;
const DAILY_SLICE_LEN: usize = 5;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct HourlyForecastDto {
    pub time_label: String,
    pub temp_c: f32,
    pub weather_code: u16,
    pub precip_prob: u8,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DailyForecastDto {
    pub date: String,
    pub weather_code: u16,
    pub temp_max_c: f32,
    pub temp_min_c: f32,
    pub precip_prob_max: u8,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct WeatherStateDto {
    pub available: bool,
    pub temp_c: f32,
    pub apparent_temp_c: f32,
    pub humidity_pct: u8,
    pub wind_speed_kmh: f32,
    pub weather_code: u16,
    pub is_day: bool,
    pub city: String,
    pub updated_at_unix: u64,
    pub hourly: Vec<HourlyForecastDto>,
    pub daily: Vec<DailyForecastDto>,
    pub location_source: String,
    pub location_permission_needed: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct GeoLocation {
    lat: f64,
    lon: f64,
    city: String,
    fetched_at_unix: u64,
    #[serde(default)]
    manual: bool,
    #[serde(default)]
    source: String,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct SystemTimeWin {
    year: u16,
    month: u16,
    day_of_week: u16,
    day: u16,
    hour: u16,
    minute: u16,
    second: u16,
    milliseconds: u16,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct DynamicTimeZoneInfo {
    bias: i32,
    standard_name: [u16; 32],
    standard_date: SystemTimeWin,
    standard_bias: i32,
    daylight_name: [u16; 32],
    daylight_date: SystemTimeWin,
    daylight_bias: i32,
    time_zone_key_name: [u16; 128],
    dynamic_daylight_time_disabled: u8,
}

impl Default for DynamicTimeZoneInfo {
    fn default() -> Self {
        unsafe { std::mem::zeroed() }
    }
}

#[link(name = "kernel32")]
extern "system" {
    fn GetDynamicTimeZoneInformation(info: *mut DynamicTimeZoneInfo) -> u32;
}

fn utf16_z_to_string(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end]).trim().to_string()
}

fn map_windows_tz_to_city(tz_key: &str, bias_minutes: i32) -> String {
    let k = tz_key.trim().to_ascii_lowercase();
    let mapped = match k.as_str() {
        "central standard time (mexico)" | "mexico standard time" => Some("Ciudad de México"),
        "mountain standard time (mexico)" | "mexico standard time 2" => Some("Chihuahua"),
        "pacific standard time (mexico)" => Some("Tijuana"),
        "eastern standard time (mexico)" => Some("Cancún"),
        "romance standard time" => Some("Madrid"),
        "sa pacific standard time" => Some("Bogotá"),
        "argentina standard time" => Some("Buenos Aires"),
        "pacific sa standard time" => Some("Santiago"),
        "venezuela standard time" => Some("Caracas"),
        "e. south america standard time" => Some("São Paulo"),
        "montevideo standard time" => Some("Montevideo"),
        "paraguay standard time" => Some("Asunción"),
        "central america standard time" => Some("Guatemala"),
        "cuba standard time" => Some("La Habana"),
        "gmt standard time" => Some("Londres"),
        "w. europe standard time" => Some("Berlín"),
        "central europe standard time" => Some("Praga"),
        "central european standard time" => Some("Varsovia"),
        "e. europe standard time" => Some("Bucarest"),
        "eastern standard time" => Some("New York"),
        "central standard time" => Some("Chicago"),
        "mountain standard time" => Some("Denver"),
        "pacific standard time" => Some("Los Angeles"),
        "atlantic standard time" => Some("Halifax"),
        "alaskan standard time" => Some("Anchorage"),
        "hawaiian standard time" => Some("Honolulu"),
        "tokyo standard time" => Some("Tokyo"),
        "korea standard time" => Some("Seoul"),
        "china standard time" => Some("Beijing"),
        "singapore standard time" => Some("Singapore"),
        "india standard time" => Some("New Delhi"),
        "aus eastern standard time" => Some("Sydney"),
        "new zealand standard time" => Some("Auckland"),
        "arabian standard time" => Some("Dubai"),
        "russian standard time" => Some("Moscow"),
        "south africa standard time" => Some("Johannesburg"),
        "egypt standard time" => Some("Cairo"),
        "turkey standard time" => Some("Istanbul"),
        "greenwich standard time" => Some("Lisboa"),
        _ => None,
    };
    if let Some(city) = mapped {
        return city.to_string();
    }
    // Bias in Windows is UTC = local + bias (so Madrid UTC+1 is -60, CDMX UTC-6 is +360).
    if (-180..=60).contains(&bias_minutes) {
        "Madrid".to_string()
    } else {
        "Ciudad de México".to_string()
    }
}

fn default_fallback_geo(bias_minutes: i32, now_unix: u64) -> GeoLocation {
    if (-180..=60).contains(&bias_minutes) {
        GeoLocation {
            lat: 40.4168,
            lon: -3.7038,
            city: "Madrid".to_string(),
            fetched_at_unix: now_unix,
            manual: false,
            source: "fallback".to_string(),
        }
    } else {
        GeoLocation {
            lat: 19.4326,
            lon: -99.1332,
            city: "Ciudad de México".to_string(),
            fetched_at_unix: now_unix,
            manual: false,
            source: "fallback".to_string(),
        }
    }
}

fn read_windows_timezone() -> (String, i32) {
    let mut info = DynamicTimeZoneInfo::default();
    let res = unsafe { GetDynamicTimeZoneInformation(&mut info) };
    if res == u32::MAX {
        return (String::new(), 360);
    }
    (utf16_z_to_string(&info.time_zone_key_name), info.bias)
}

fn unix_now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn url_encode_query(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 3);
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            b' ' => out.push_str("%20"),
            other => {
                out.push('%');
                out.push(hex_upper((other >> 4) & 0xF));
                out.push(hex_upper(other & 0xF));
            }
        }
    }
    out
}

fn hex_upper(nibble: u8) -> char {
    match nibble {
        0..=9 => (b'0' + nibble) as char,
        10..=15 => (b'A' + (nibble - 10)) as char,
        _ => '0',
    }
}

fn parse_f64_value(v: &serde_json::Value) -> Option<f64> {
    if let Some(n) = v.as_f64() {
        return n.is_finite().then_some(n);
    }
    if let Some(s) = v.as_str() {
        let parsed = s.trim().parse::<f64>().ok()?;
        return parsed.is_finite().then_some(parsed);
    }
    None
}

fn parse_u8_clamped(v: Option<&serde_json::Value>, max_val: u8) -> u8 {
    let n = v
        .and_then(|val| val.as_f64().or_else(|| val.as_u64().map(|u| u as f64)))
        .unwrap_or(0.0);
    if !n.is_finite() {
        return 0;
    }
    n.round().clamp(0.0, max_val as f64) as u8
}

fn parse_u16_code(v: Option<&serde_json::Value>) -> u16 {
    v.and_then(|val| val.as_u64())
        .unwrap_or(0)
        .min(u16::MAX as u64) as u16
}

fn extract_hour_label(iso_time: &str) -> String {
    if let Some((_, rest)) = iso_time.split_once('T') {
        let trimmed = rest.trim();
        if trimmed.len() >= 5 {
            return trimmed[..5].to_string();
        }
        return trimmed.to_string();
    }
    iso_time.trim().to_string()
}

fn parse_geocoding_response_with_hint(
    body: &str,
    hint: Option<&str>,
    now_unix: u64,
) -> Option<GeoLocation> {
    let opts = parse_open_meteo_city_options(body);
    let best = rank_city_options_with_hint(opts, hint).into_iter().next()?;
    Some(GeoLocation {
        lat: best.lat,
        lon: best.lon,
        city: best.name,
        fetched_at_unix: now_unix,
        manual: true,
        source: "manual".to_string(),
    })
}

#[cfg(test)]
fn parse_geocoding_response(body: &str, now_unix: u64) -> Option<GeoLocation> {
    parse_geocoding_response_with_hint(body, None, now_unix)
}

fn parse_ipwho_response(body: &str, now_unix: u64) -> Option<GeoLocation> {
    let val: serde_json::Value = serde_json::from_str(body).ok()?;
    if val.get("success").and_then(|v| v.as_bool()) == Some(false) {
        return None;
    }
    let lat = parse_f64_value(val.get("latitude")?)?;
    let lon = parse_f64_value(val.get("longitude")?)?;
    if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
        return None;
    }
    let city = val
        .get("city")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if city.is_empty() {
        return None;
    }
    Some(GeoLocation {
        lat,
        lon,
        city,
        fetched_at_unix: now_unix,
        manual: false,
        source: "ip".to_string(),
    })
}

fn parse_geojs_response(body: &str, now_unix: u64) -> Option<GeoLocation> {
    let val: serde_json::Value = serde_json::from_str(body).ok()?;
    let lat = parse_f64_value(val.get("latitude")?)?;
    let lon = parse_f64_value(val.get("longitude")?)?;
    if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
        return None;
    }
    let city = val
        .get("city")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if city.is_empty() {
        return None;
    }
    Some(GeoLocation {
        lat,
        lon,
        city,
        fetched_at_unix: now_unix,
        manual: false,
        source: "ip".to_string(),
    })
}

fn detect_ip_geolocation(now_unix: u64) -> Option<GeoLocation> {
    if let Some(body) = winhttp_get_https("ipwho.is", "/") {
        if let Some(geo) = parse_ipwho_response(&body, now_unix) {
            return Some(geo);
        }
    }
    if let Some(body) = winhttp_get_https("get.geojs.io", "/v1/ip/geo.json") {
        if let Some(geo) = parse_geojs_response(&body, now_unix) {
            return Some(geo);
        }
    }
    None
}

pub(crate) fn should_prompt_location_permission(outcome: WindowsGeoOutcome) -> bool {
    matches!(outcome, WindowsGeoOutcome::PermissionDenied)
}

/// Attempts exact Windows Location API (`Geolocator`) + reverse geocoding first,
/// then falls back to IP geolocation while indicating whether Windows Location needs permission.
fn detect_best_auto_geo(now_unix: u64) -> (Option<GeoLocation>, bool) {
    let win_outcome = detect_windows_geolocation();
    if let WindowsGeoOutcome::Coords { lat, lon } = win_outcome {
        let city = reverse_geocode_coords(lat, lon)
            .or_else(|| detect_ip_geolocation(now_unix).map(|g| g.city))
            .unwrap_or_else(|| format!("{lat:.2}, {lon:.2}"));
        return (
            Some(GeoLocation {
                lat,
                lon,
                city,
                fetched_at_unix: now_unix,
                manual: false,
                source: "gps".to_string(),
            }),
            false,
        );
    }
    let perm_needed = should_prompt_location_permission(win_outcome);
    (detect_ip_geolocation(now_unix), perm_needed)
}

fn parse_open_meteo_response(body: &str, city: &str, now_unix: u64) -> Option<WeatherStateDto> {
    let val: serde_json::Value = serde_json::from_str(body).ok()?;
    let current = val.get("current")?;
    let temp_c = parse_f64_value(current.get("temperature_2m")?)? as f32;
    let apparent_temp_c = current
        .get("apparent_temperature")
        .and_then(parse_f64_value)
        .unwrap_or(temp_c as f64) as f32;
    let humidity_pct = parse_u8_clamped(current.get("relative_humidity_2m"), 100);
    let wind_speed_kmh = current
        .get("wind_speed_10m")
        .and_then(parse_f64_value)
        .unwrap_or(0.0) as f32;
    let weather_code = parse_u16_code(current.get("weather_code"));
    let is_day = match current.get("is_day") {
        Some(v) => v.as_i64().map(|n| n != 0).or_else(|| v.as_bool()).unwrap_or(true),
        None => true,
    };
    let current_time = current
        .get("time")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let current_hour_prefix = if current_time.len() >= 13 {
        &current_time[..13]
    } else {
        current_time
    };

    let mut hourly = Vec::new();
    if let Some(h_obj) = val.get("hourly") {
        let times = h_obj.get("time").and_then(|v| v.as_array());
        let temps = h_obj.get("temperature_2m").and_then(|v| v.as_array());
        let codes = h_obj.get("weather_code").and_then(|v| v.as_array());
        let precips = h_obj
            .get("precipitation_probability")
            .and_then(|v| v.as_array());

        if let (Some(times), Some(temps)) = (times, temps) {
            let start_idx = if !current_hour_prefix.is_empty() {
                times
                    .iter()
                    .position(|t| {
                        t.as_str()
                            .map(|s| s.len() >= 13 && &s[..13] >= current_hour_prefix)
                            .unwrap_or(false)
                    })
                    .unwrap_or(0)
            } else {
                0
            };

            let end_idx = times.len().min(temps.len()).min(start_idx + HOURLY_SLICE_LEN);
            for i in start_idx..end_idx {
                let Some(t_str) = times[i].as_str() else {
                    continue;
                };
                let Some(t_val) = parse_f64_value(&temps[i]) else {
                    continue;
                };
                hourly.push(HourlyForecastDto {
                    time_label: extract_hour_label(t_str),
                    temp_c: t_val as f32,
                    weather_code: parse_u16_code(codes.and_then(|arr| arr.get(i))),
                    precip_prob: parse_u8_clamped(precips.and_then(|arr| arr.get(i)), 100),
                });
            }
        }
    }

    let mut daily = Vec::new();
    if let Some(d_obj) = val.get("daily") {
        let dates = d_obj.get("time").and_then(|v| v.as_array());
        let maxs = d_obj.get("temperature_2m_max").and_then(|v| v.as_array());
        let mins = d_obj.get("temperature_2m_min").and_then(|v| v.as_array());
        let codes = d_obj.get("weather_code").and_then(|v| v.as_array());
        let precips = d_obj
            .get("precipitation_probability_max")
            .and_then(|v| v.as_array());

        if let (Some(dates), Some(maxs), Some(mins)) = (dates, maxs, mins) {
            let count = dates.len().min(maxs.len()).min(mins.len()).min(DAILY_SLICE_LEN);
            for i in 0..count {
                let Some(date_str) = dates[i].as_str() else {
                    continue;
                };
                let Some(max_val) = parse_f64_value(&maxs[i]) else {
                    continue;
                };
                let Some(min_val) = parse_f64_value(&mins[i]) else {
                    continue;
                };
                daily.push(DailyForecastDto {
                    date: date_str.trim().to_string(),
                    weather_code: parse_u16_code(codes.and_then(|arr| arr.get(i))),
                    temp_max_c: max_val as f32,
                    temp_min_c: min_val as f32,
                    precip_prob_max: parse_u8_clamped(precips.and_then(|arr| arr.get(i)), 100),
                });
            }
        }
    }

    Some(WeatherStateDto {
        available: true,
        temp_c,
        apparent_temp_c,
        humidity_pct,
        wind_speed_kmh,
        weather_code,
        is_day,
        city: city.trim().to_string(),
        updated_at_unix: now_unix,
        hourly,
        daily,
        location_source: String::new(),
        location_permission_needed: false,
    })
}

struct WinHttpHandle(*mut c_void);

impl Drop for WinHttpHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = WinHttpCloseHandle(self.0);
            }
        }
    }
}

fn winhttp_get_https(host: &str, path_and_query: &str) -> Option<String> {
    unsafe {
        let mut session_ptr = WinHttpOpen(
            w!("LuminaGlass/1.0"),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            PCWSTR::null(),
            PCWSTR::null(),
            0,
        );
        if session_ptr.is_null() {
            session_ptr = WinHttpOpen(
                w!("LuminaGlass/1.0"),
                WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                PCWSTR::null(),
                PCWSTR::null(),
                0,
            );
        }
        if session_ptr.is_null() {
            return None;
        }
        let _session = WinHttpHandle(session_ptr);

        // resolve=5s, connect=5s, send=5s, receive=8s
        let _ = WinHttpSetTimeouts(session_ptr, 5000, 5000, 5000, 8000);

        let h_host = HSTRING::from(host);
        let connect_ptr = WinHttpConnect(session_ptr, &h_host, INTERNET_DEFAULT_HTTPS_PORT, 0);
        if connect_ptr.is_null() {
            return None;
        }
        let _connect = WinHttpHandle(connect_ptr);

        let h_path = HSTRING::from(path_and_query);
        let req_ptr = WinHttpOpenRequest(
            connect_ptr,
            w!("GET"),
            &h_path,
            PCWSTR::null(),
            PCWSTR::null(),
            std::ptr::null(),
            WINHTTP_FLAG_SECURE | WINHTTP_FLAG_REFRESH,
        );
        if req_ptr.is_null() {
            return None;
        }
        let _req = WinHttpHandle(req_ptr);

        if WinHttpSendRequest(req_ptr, None, None, 0, 0, 0).is_err() {
            return None;
        }
        if WinHttpReceiveResponse(req_ptr, std::ptr::null_mut()).is_err() {
            return None;
        }

        let mut status_code = 0u32;
        let mut status_len = std::mem::size_of::<u32>() as u32;
        let mut header_idx = 0u32;
        if WinHttpQueryHeaders(
            req_ptr,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            PCWSTR::null(),
            Some(&mut status_code as *mut u32 as *mut c_void),
            &mut status_len,
            &mut header_idx,
        )
        .is_err()
            || !(200..300).contains(&status_code)
        {
            return None;
        }

        let mut body = Vec::new();
        loop {
            let mut avail = 0u32;
            if WinHttpQueryDataAvailable(req_ptr, &mut avail).is_err() || avail == 0 {
                break;
            }
            let to_read = (avail as usize).min(MAX_RESPONSE_BYTES.saturating_sub(body.len()));
            if to_read == 0 {
                break;
            }
            let mut chunk = vec![0u8; to_read];
            let mut read = 0u32;
            if WinHttpReadData(
                req_ptr,
                chunk.as_mut_ptr() as *mut c_void,
                to_read as u32,
                &mut read,
            )
            .is_err()
                || read == 0
            {
                break;
            }
            body.extend_from_slice(&chunk[..read as usize]);
        }

        if body.is_empty() {
            None
        } else {
            String::from_utf8(body).ok()
        }
    }
}

fn load_cached_geo(cache_path: &Path) -> Option<GeoLocation> {
    let raw = std::fs::read_to_string(cache_path).ok()?;
    let geo: GeoLocation = serde_json::from_str(&raw).ok()?;
    if (-90.0..=90.0).contains(&geo.lat) && (-180.0..=180.0).contains(&geo.lon) && !geo.city.is_empty() {
        Some(geo)
    } else {
        None
    }
}

fn save_cached_geo(cache_path: &Path, geo: &GeoLocation) {
    if let Some(parent) = cache_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(geo) {
        let _ = std::fs::write(cache_path, json);
    }
}

fn geocode_city(query: &str, now_unix: u64) -> Option<GeoLocation> {
    let (city_part, hint) = split_city_and_region_hint(query);
    if city_part.is_empty() {
        return None;
    }
    let path = format!(
        "/v1/search?name={}&count=10&language=es",
        url_encode_query(&city_part)
    );
    let body = winhttp_get_https("geocoding-api.open-meteo.com", &path)?;
    parse_geocoding_response_with_hint(&body, hint.as_deref(), now_unix)
}

/// Computes the initial geo without persisting to disk, returning `(geo, perm_needed, should_save)`.
fn resolve_initial_geo_no_save(cache_path: &Path) -> (GeoLocation, bool, bool) {
    let now = unix_now_secs();
    let cached = load_cached_geo(cache_path);
    if let Some(ref g) = cached {
        if g.manual {
            return (
                GeoLocation {
                    source: if g.source.is_empty() {
                        "manual".to_string()
                    } else {
                        g.source.clone()
                    },
                    ..g.clone()
                },
                false,
                false,
            );
        }
    }
    let (auto_geo, perm_needed) = detect_best_auto_geo(now);
    if let Some(geo) = auto_geo {
        return (geo, perm_needed, true);
    }
    if let Some(g) = cached {
        return (g, perm_needed, false);
    }
    let (tz_key, bias) = read_windows_timezone();
    let guess_city = map_windows_tz_to_city(&tz_key, bias);
    let geo = geocode_city(&guess_city, now)
        .map(|g| GeoLocation {
            manual: false,
            source: "fallback".to_string(),
            ..g
        })
        .unwrap_or_else(|| default_fallback_geo(bias, now));
    (geo, perm_needed, true)
}

fn resolve_initial_geo(cache_path: &Path) -> (GeoLocation, bool) {
    let (geo, perm_needed, should_save) = resolve_initial_geo_no_save(cache_path);
    if should_save {
        save_cached_geo(cache_path, &geo);
    }
    (geo, perm_needed)
}

fn fetch_weather_for_geo(geo: &GeoLocation, permission_needed: bool) -> Option<WeatherStateDto> {
    let now = unix_now_secs();
    let path = format!(
        "/v1/forecast?latitude={:.4}&longitude={:.4}&current=temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code,is_day&hourly=temperature_2m,weather_code,precipitation_probability&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&forecast_days=5&timezone=auto",
        geo.lat, geo.lon
    );
    let body = winhttp_get_https("api.open-meteo.com", &path)?;
    let mut dto = parse_open_meteo_response(&body, &geo.city, now)?;
    dto.location_source = if !geo.source.is_empty() {
        geo.source.clone()
    } else if geo.manual {
        "manual".to_string()
    } else {
        "ip".to_string()
    };
    dto.location_permission_needed = !geo.manual && dto.location_source != "gps" && permission_needed;
    Some(dto)
}

#[derive(Debug, Default)]
struct WeatherControlFlags {
    power_saver: bool,
    fullscreen_paused: bool,
    force_refresh: bool,
    pending_geo: Option<(GeoLocation, bool)>,
    skip_next_fetch: bool,
    geo_generation: u64,
    shutdown: bool,
}

pub struct WeatherController {
    app: AppHandle,
    cache_path: PathBuf,
    state: Arc<RwLock<WeatherStateDto>>,
    flags: Arc<(Mutex<WeatherControlFlags>, Condvar)>,
}

impl WeatherController {
    pub fn new(app: AppHandle, app_data_dir: PathBuf) -> Arc<Self> {
        let _ = std::fs::create_dir_all(&app_data_dir);
        let cache_path = app_data_dir.join("weather_geo.json");
        let state = Arc::new(RwLock::new(WeatherStateDto::default()));
        let flags = Arc::new((Mutex::new(WeatherControlFlags::default()), Condvar::new()));

        let app_bg = app.clone();
        let cache_path_bg = cache_path.clone();
        let state_bg = Arc::clone(&state);
        let flags_bg = Arc::clone(&flags);

        let _ = thread::Builder::new()
            .name("lumina-weather".to_string())
            .spawn(move || {
                let mut cached_geo: Option<GeoLocation> = None;
                let mut cached_perm_needed = false;
                let mut has_retried_initial = false;
                let mut has_succeeded_once = false;

                loop {
                    let (paused, power_saver, forced, pending_geo, skip_fetch, gen_before, shutdown) = {
                        let mut guard = flags_bg.0.lock().unwrap_or_else(|e| e.into_inner());
                        let f = guard.force_refresh;
                        guard.force_refresh = false;
                        let pg = guard.pending_geo.take();
                        let skip = guard.skip_next_fetch;
                        guard.skip_next_fetch = false;
                        (
                            guard.fullscreen_paused,
                            guard.power_saver,
                            f,
                            pg,
                            skip,
                            guard.geo_generation,
                            guard.shutdown,
                        )
                    };
                    if shutdown {
                        break;
                    }
                    if let Some((geo, perm_needed)) = pending_geo {
                        cached_geo = Some(geo);
                        cached_perm_needed = perm_needed;
                        has_succeeded_once = true;
                        has_retried_initial = false;
                    }

                    let mut wait_dur = if power_saver {
                        WEATHER_REFRESH_POWER_SAVER
                    } else {
                        WEATHER_REFRESH_NORMAL
                    };

                    if !skip_fetch && (!paused || forced) {
                        let now = unix_now_secs();
                        let need_geo = match cached_geo.as_ref() {
                            Some(g) => now.saturating_sub(g.fetched_at_unix) >= GEO_CACHE_TTL_SECS,
                            None => true,
                        };
                        let mut superseded = false;
                        if need_geo {
                            if let Some(existing) = cached_geo.take() {
                                let persisted = load_cached_geo(&cache_path_bg).unwrap_or(existing);
                                if persisted.manual {
                                    cached_perm_needed = false;
                                    cached_geo = Some(GeoLocation {
                                        fetched_at_unix: now,
                                        ..persisted
                                    });
                                } else {
                                    let (auto_geo, perm_needed) = detect_best_auto_geo(now);
                                    let cur_gen = flags_bg
                                        .0
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner())
                                        .geo_generation;
                                    if cur_gen != gen_before {
                                        superseded = true;
                                    } else {
                                        cached_perm_needed = perm_needed;
                                        let refreshed = if let Some(g) = auto_geo {
                                            save_cached_geo(&cache_path_bg, &g);
                                            g
                                        } else {
                                            persisted
                                        };
                                        cached_geo = Some(GeoLocation {
                                            fetched_at_unix: now,
                                            ..refreshed
                                        });
                                    }
                                }
                            } else {
                                let (geo, perm_needed, should_save) =
                                    resolve_initial_geo_no_save(&cache_path_bg);
                                let cur_gen = flags_bg
                                    .0
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .geo_generation;
                                if cur_gen != gen_before {
                                    superseded = true;
                                } else {
                                    if should_save {
                                        save_cached_geo(&cache_path_bg, &geo);
                                    }
                                    cached_geo = Some(geo);
                                    cached_perm_needed = perm_needed;
                                }
                            }
                        }

                        if superseded {
                            continue;
                        }

                        if let Some(ref geo) = cached_geo {
                            if let Some(next) = fetch_weather_for_geo(geo, cached_perm_needed) {
                                let cur_gen = flags_bg
                                    .0
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .geo_generation;
                                if cur_gen != gen_before {
                                    continue;
                                }
                                has_succeeded_once = true;
                                has_retried_initial = false;
                                let changed = {
                                    let mut guard =
                                        state_bg.write().unwrap_or_else(|e| e.into_inner());
                                    if *guard != next {
                                        *guard = next.clone();
                                        true
                                    } else {
                                        false
                                    }
                                };
                                if changed || forced {
                                    let _ = app_bg.emit("weather:changed", next);
                                }
                            } else if !has_succeeded_once && !has_retried_initial {
                                has_retried_initial = true;
                                wait_dur = WEATHER_RETRY_INITIAL;
                            }
                        }
                    }

                    let (lock, cvar) = &*flags_bg;
                    let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                    if guard.shutdown {
                        break;
                    }
                    if guard.force_refresh {
                        continue;
                    }
                    let (guard, _) = cvar
                        .wait_timeout(guard, wait_dur)
                        .unwrap_or_else(|e| e.into_inner());
                    if guard.shutdown {
                        break;
                    }
                }
            });

        Arc::new(Self {
            app,
            cache_path,
            state,
            flags,
        })
    }

    pub fn get_state(&self) -> WeatherStateDto {
        self.state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn force_refresh(&self) {
        let (lock, cvar) = &*self.flags;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        guard.force_refresh = true;
        cvar.notify_all();
    }

    pub fn refresh_now(&self) -> Result<WeatherStateDto, String> {
        let now = unix_now_secs();
        let cached = load_cached_geo(&self.cache_path);
        let (geo, perm_needed) = match cached {
            Some(g) if g.manual => (g, false),
            Some(g) => {
                let (auto_geo, pn) = detect_best_auto_geo(now);
                if let Some(found) = auto_geo {
                    save_cached_geo(&self.cache_path, &found);
                    (found, pn)
                } else {
                    (g, pn)
                }
            }
            None => resolve_initial_geo(&self.cache_path),
        };
        let next = fetch_weather_for_geo(&geo, perm_needed).ok_or_else(|| {
            "No se pudo actualizar el clima. Verifica tu conexión.".to_string()
        })?;
        {
            let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
            *guard = next.clone();
        }
        {
            let (lock, cvar) = &*self.flags;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            guard.pending_geo = Some((geo, perm_needed));
            guard.skip_next_fetch = true;
            guard.geo_generation = guard.geo_generation.wrapping_add(1);
            cvar.notify_all();
        }
        let _ = self.app.emit("weather:changed", next.clone());
        Ok(next)
    }

    pub fn detect_current_location(&self) -> Result<WeatherStateDto, String> {
        let now = unix_now_secs();
        let (auto_geo, perm_needed) = detect_best_auto_geo(now);
        let geo = auto_geo.ok_or_else(|| {
            "No se pudo detectar tu ubicación actual. Verifica tu conexión.".to_string()
        })?;
        save_cached_geo(&self.cache_path, &geo);
        let next = fetch_weather_for_geo(&geo, perm_needed).ok_or_else(|| {
            "No se pudo obtener el clima para tu ubicación actual.".to_string()
        })?;
        {
            let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
            *guard = next.clone();
        }
        {
            let (lock, cvar) = &*self.flags;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            guard.pending_geo = Some((geo, perm_needed));
            guard.skip_next_fetch = true;
            guard.geo_generation = guard.geo_generation.wrapping_add(1);
            cvar.notify_all();
        }
        let _ = self.app.emit("weather:changed", next.clone());
        Ok(next)
    }

    pub fn set_coordinates(&self, lat: f64, lon: f64, city: &str) -> Result<WeatherStateDto, String> {
        let clean_city = city.trim();
        if clean_city.is_empty()
            || !lat.is_finite()
            || !lon.is_finite()
            || !(-90.0..=90.0).contains(&lat)
            || !(-180.0..=180.0).contains(&lon)
        {
            return Err("Coordenadas o ciudad inválidas.".to_string());
        }
        let geo = GeoLocation {
            lat,
            lon,
            city: clean_city.to_string(),
            fetched_at_unix: unix_now_secs(),
            manual: true,
            source: "manual".to_string(),
        };
        save_cached_geo(&self.cache_path, &geo);
        let next = fetch_weather_for_geo(&geo, false)
            .ok_or_else(|| "No se pudo obtener el pronóstico para la ciudad seleccionada.".to_string())?;
        {
            let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
            *guard = next.clone();
        }
        {
            let (lock, cvar) = &*self.flags;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            guard.pending_geo = Some((geo, false));
            guard.skip_next_fetch = true;
            guard.geo_generation = guard.geo_generation.wrapping_add(1);
            cvar.notify_all();
        }
        let _ = self.app.emit("weather:changed", next.clone());
        Ok(next)
    }

    pub fn set_city(&self, query: &str) -> Result<WeatherStateDto, String> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Err("Ingresa el nombre de una ciudad.".to_string());
        }
        let now = unix_now_secs();
        let mut geo = geocode_city(trimmed, now)
            .ok_or_else(|| format!("No se encontró la ciudad '{trimmed}'."))?;
        geo.manual = true;
        geo.source = "manual".to_string();
        save_cached_geo(&self.cache_path, &geo);

        let next = fetch_weather_for_geo(&geo, false)
            .ok_or_else(|| "No se pudo obtener el pronóstico para la ciudad seleccionada.".to_string())?;

        {
            let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
            *guard = next.clone();
        }
        {
            let (lock, cvar) = &*self.flags;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            guard.pending_geo = Some((geo, false));
            guard.skip_next_fetch = true;
            guard.geo_generation = guard.geo_generation.wrapping_add(1);
            cvar.notify_all();
        }

        let _ = self.app.emit("weather:changed", next.clone());
        Ok(next)
    }

    pub fn set_power_saver(&self, enabled: bool) {
        let (lock, cvar) = &*self.flags;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        if guard.power_saver != enabled {
            guard.power_saver = enabled;
            cvar.notify_all();
        }
    }

    pub fn set_fullscreen_paused(&self, paused: bool) {
        let (lock, cvar) = &*self.flags;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        if guard.fullscreen_paused != paused {
            guard.fullscreen_paused = paused;
            cvar.notify_all();
        }
    }

    pub fn shutdown(&self) {
        let (lock, cvar) = &*self.flags;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        guard.shutdown = true;
        cvar.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_windows_timezones_to_cities() {
        assert_eq!(
            map_windows_tz_to_city("Central Standard Time (Mexico)", 360),
            "Ciudad de México"
        );
        assert_eq!(map_windows_tz_to_city("Romance Standard Time", -60), "Madrid");
        assert_eq!(map_windows_tz_to_city("SA Pacific Standard Time", 300), "Bogotá");
        assert_eq!(map_windows_tz_to_city("Tokyo Standard Time", -540), "Tokyo");
        assert_eq!(map_windows_tz_to_city("Unknown TZ", -60), "Madrid");
        assert_eq!(map_windows_tz_to_city("Unknown TZ", 360), "Ciudad de México");
    }

    #[test]
    fn url_encodes_city_queries() {
        assert_eq!(
            url_encode_query("Ciudad de México"),
            "Ciudad%20de%20M%C3%A9xico"
        );
        assert_eq!(url_encode_query("São Paulo"), "S%C3%A3o%20Paulo");
    }

    #[test]
    fn parses_geocoding_response() {
        let body = r#"{"results":[{"name":"Madrid","latitude":40.4165,"longitude":-3.70256,"country":"España"}]}"#;
        let geo = parse_geocoding_response(body, 555).expect("should parse geocoding");
        assert_eq!(geo.city, "Madrid");
        assert!((geo.lat - 40.4165).abs() < 1e-4);
        assert!((geo.lon + 3.70256).abs() < 1e-4);
        assert_eq!(geo.fetched_at_unix, 555);
    }

    #[test]
    fn parses_open_meteo_full_forecast() {
        let body = r#"{
            "current": {
                "time": "2026-12-23T14:15",
                "temperature_2m": 21.4,
                "apparent_temperature": 20.1,
                "relative_humidity_2m": 48,
                "wind_speed_10m": 13.7,
                "weather_code": 2,
                "is_day": 1
            },
            "hourly": {
                "time": [
                    "2026-12-23T13:00","2026-12-23T14:00","2026-12-23T15:00","2026-12-23T16:00",
                    "2026-12-23T17:00","2026-12-23T18:00","2026-12-23T19:00","2026-12-23T20:00",
                    "2026-12-23T21:00","2026-12-23T22:00","2026-12-23T23:00","2026-12-24T00:00"
                ],
                "temperature_2m": [20.0,21.4,22.0,21.5,20.2,18.9,17.5,16.8,16.0,15.5,15.0,14.2],
                "weather_code": [1,2,2,3,3,61,61,2,1,0,0,0],
                "precipitation_probability": [0,5,10,20,30,65,50,20,10,0,0,0]
            },
            "daily": {
                "time": ["2026-12-23","2026-12-24","2026-12-25","2026-12-26","2026-12-27","2026-12-28"],
                "weather_code": [2,61,3,1,0,0],
                "temperature_2m_max": [22.0,19.5,18.0,20.0,21.5,23.0],
                "temperature_2m_min": [12.0,11.0,10.5,11.2,12.1,13.0],
                "precipitation_probability_max": [65,80,30,10,0,0]
            }
        }"#;
        let st = parse_open_meteo_response(body, "Madrid", 9999).expect("should parse full forecast");
        assert!(st.available);
        assert!((st.temp_c - 21.4).abs() < 1e-3);
        assert!((st.apparent_temp_c - 20.1).abs() < 1e-3);
        assert_eq!(st.humidity_pct, 48);
        assert!((st.wind_speed_kmh - 13.7).abs() < 1e-3);
        assert_eq!(st.weather_code, 2);
        assert!(st.is_day);
        assert_eq!(st.city, "Madrid");
        assert_eq!(st.updated_at_unix, 9999);

        assert_eq!(st.hourly.len(), 10);
        assert_eq!(st.hourly[0].time_label, "14:00");
        assert_eq!(st.hourly[0].precip_prob, 5);
        assert_eq!(st.hourly[4].weather_code, 61);
        assert_eq!(st.hourly[9].time_label, "23:00");

        assert_eq!(st.daily.len(), 5);
        assert_eq!(st.daily[0].date, "2026-12-23");
        assert_eq!(st.daily[1].precip_prob_max, 80);
        assert!((st.daily[4].temp_max_c - 21.5).abs() < 1e-3);
    }

    #[test]
    fn rejects_invalid_geocoding_and_weather_payloads() {
        assert!(parse_geocoding_response(r#"{"results":[]}"#, 10).is_none());
        assert!(
            parse_geocoding_response(r#"{"results":[{"name":"X","latitude":999,"longitude":0}]}"#, 10)
                .is_none()
        );
        assert!(parse_open_meteo_response(r#"{"current":{}}"#, "X", 10).is_none());
        assert!(parse_open_meteo_response("not json", "X", 10).is_none());
    }

    #[test]
    fn parses_ipwho_and_geojs_and_defaults_manual_false() {
        let ipwho = r#"{"success":true,"city":"Monclova","region":"Coahuila","country":"Mexico","latitude":26.90687,"longitude":-101.42056}"#;
        let g1 = parse_ipwho_response(ipwho, 100).expect("ipwho should parse");
        assert_eq!(g1.city, "Monclova");
        assert!((g1.lat - 26.90687).abs() < 1e-4);
        assert!((g1.lon + 101.42056).abs() < 1e-4);
        assert!(!g1.manual);
        assert!(parse_ipwho_response(r#"{"success":false,"city":"X","latitude":1,"longitude":1}"#, 100).is_none());

        let geojs_str = r#"{"city":"Monclova","latitude":"26.9345","longitude":"-101.3757"}"#;
        let g2 = parse_geojs_response(geojs_str, 200).expect("geojs string coords should parse");
        assert_eq!(g2.city, "Monclova");
        assert!((g2.lat - 26.9345).abs() < 1e-4);
        assert!((g2.lon + 101.3757).abs() < 1e-4);
        assert!(!g2.manual);

        let geojs_num = r#"{"city":"Monterrey","latitude":25.6866,"longitude":-100.3161}"#;
        let g3 = parse_geojs_response(geojs_num, 200).expect("geojs numeric coords should parse");
        assert_eq!(g3.city, "Monterrey");
        assert!(!g3.manual);

        let legacy_json = r#"{"lat":19.4326,"lon":-99.1332,"city":"Ciudad de México","fetched_at_unix":123}"#;
        let legacy: GeoLocation = serde_json::from_str(legacy_json).expect("legacy geo should deserialize");
        assert!(!legacy.manual);
    }

    #[test]
    fn only_prompts_location_permission_when_explicitly_denied() {
        assert!(should_prompt_location_permission(
            WindowsGeoOutcome::PermissionDenied
        ));
        assert!(!should_prompt_location_permission(
            WindowsGeoOutcome::Unavailable
        ));
        assert!(!should_prompt_location_permission(
            WindowsGeoOutcome::Coords { lat: 27.0, lon: -101.5 }
        ));
    }

    #[test]
    fn geocodes_with_region_hint_and_preserves_fallback_order() {
        let body = r#"{"results":[
            {"name":"San Buenaventura","admin1":"Estado de Chihuahua","country":"México","latitude":29.84348,"longitude":-107.46078},
            {"name":"San Buenaventura","admin1":"Estado de Coahuila de Zaragoza","country":"México","latitude":27.06193,"longitude":-101.54891}
        ]}"#;
        let (city_q, hint_coah) = split_city_and_region_hint("San Buenaventura, Coahuila");
        assert_eq!(city_q, "San Buenaventura");
        let coah = parse_geocoding_response_with_hint(body, hint_coah.as_deref(), 100)
            .expect("should select Coahuila");
        assert_eq!(coah.city, "San Buenaventura");
        assert!((coah.lat - 27.06193).abs() < 1e-4);
        assert!((coah.lon + 101.54891).abs() < 1e-4);

        let (_, hint_none) = split_city_and_region_hint("San Buenaventura");
        let default_pick = parse_geocoding_response_with_hint(body, hint_none.as_deref(), 100)
            .expect("should pick first result");
        assert!((default_pick.lat - 29.84348).abs() < 1e-4);

        let cdmx_body = r#"{"results":[
            {"name":"Ciudad de México","admin1":"Ciudad de México","country":"México","latitude":19.42847,"longitude":-99.12766}
        ]}"#;
        let (cdmx_q, cdmx_hint) = split_city_and_region_hint("Ciudad de México");
        assert_eq!(cdmx_q, "Ciudad de México");
        let cdmx = parse_geocoding_response_with_hint(cdmx_body, cdmx_hint.as_deref(), 100)
            .expect("should parse CDMX");
        assert_eq!(cdmx.city, "Ciudad de México");
        assert!((cdmx.lat - 19.42847).abs() < 1e-4);
    }
}
