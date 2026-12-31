use crate::system::lyrics::url_encode;
use crate::system::lyrics_providers::winhttp_get_https_with_headers;
use serde::{Deserialize, Serialize};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;
use windows::Devices::Geolocation::{Geolocator, PositionAccuracy, PositionStatus};
use windows::Foundation::{AsyncOperationCompletedHandler, AsyncStatus};
use windows::Win32::Foundation::{S_FALSE, S_OK};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

const E_ACCESSDENIED_HR: i32 = 0x80070005_u32 as i32;
const ERROR_SERVICE_DISABLED_HR: i32 = 0x80070422_u32 as i32;
const ERROR_NOT_READY_HR: i32 = 0x80070015_u32 as i32;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeatherCityOptionDto {
    pub name: String,
    pub region: String,
    pub country: String,
    pub lat: f64,
    pub lon: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum WindowsGeoOutcome {
    Coords { lat: f64, lon: f64 },
    PermissionDenied,
    Unavailable,
}

fn classify_geo_hresult(code: i32) -> WindowsGeoOutcome {
    if code == E_ACCESSDENIED_HR || code == ERROR_SERVICE_DISABLED_HR || code == ERROR_NOT_READY_HR {
        WindowsGeoOutcome::PermissionDenied
    } else {
        WindowsGeoOutcome::Unavailable
    }
}

/// Requests exact coordinates from the official Windows Location API (`Geolocator`).
/// Never modifies OS privacy settings or services; returns `PermissionDenied` when
/// Windows Location is turned off so the UI can guide the user transparently.
pub fn detect_windows_geolocation() -> WindowsGeoOutcome {
    let (tx, rx) = mpsc::channel();
    let spawned = thread::Builder::new()
        .name("lumina-win-geo".to_string())
        .spawn(move || {
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            let com_ok = hr == S_OK || hr == S_FALSE;

            let outcome = (|| -> WindowsGeoOutcome {
                let Ok(locator) = Geolocator::new() else {
                    return WindowsGeoOutcome::Unavailable;
                };
                if let Ok(status) = locator.LocationStatus() {
                    if status == PositionStatus::Disabled {
                        return WindowsGeoOutcome::PermissionDenied;
                    }
                    if status == PositionStatus::NotAvailable {
                        return WindowsGeoOutcome::Unavailable;
                    }
                }
                let _ = locator.SetDesiredAccuracy(PositionAccuracy::Default);
                let op = match locator.GetGeopositionAsync() {
                    Ok(op) => op,
                    Err(e) => return classify_geo_hresult(e.code().0),
                };

                let (done_tx, done_rx) = mpsc::channel();
                let handler = AsyncOperationCompletedHandler::new(move |_, status| {
                    let _ = done_tx.send(status);
                    Ok(())
                });
                if op.SetCompleted(&handler).is_err() {
                    return WindowsGeoOutcome::Unavailable;
                }

                match done_rx.recv_timeout(Duration::from_secs(6)) {
                    Ok(AsyncStatus::Completed) => {
                        let Ok(pos) = op.GetResults() else {
                            return WindowsGeoOutcome::Unavailable;
                        };
                        let Ok(coord) = pos.Coordinate() else {
                            return WindowsGeoOutcome::Unavailable;
                        };
                        let Ok(point) = coord.Point() else {
                            return WindowsGeoOutcome::Unavailable;
                        };
                        let Ok(basic) = point.Position() else {
                            return WindowsGeoOutcome::Unavailable;
                        };
                        if basic.Latitude.is_finite()
                            && basic.Longitude.is_finite()
                            && (-90.0..=90.0).contains(&basic.Latitude)
                            && (-180.0..=180.0).contains(&basic.Longitude)
                        {
                            WindowsGeoOutcome::Coords {
                                lat: basic.Latitude,
                                lon: basic.Longitude,
                            }
                        } else {
                            WindowsGeoOutcome::Unavailable
                        }
                    }
                    Ok(AsyncStatus::Error) => match op.GetResults() {
                        Ok(_) => WindowsGeoOutcome::Unavailable,
                        Err(e) => classify_geo_hresult(e.code().0),
                    },
                    _ => {
                        let _ = op.Cancel();
                        WindowsGeoOutcome::Unavailable
                    }
                }
            })();

            if com_ok {
                unsafe {
                    CoUninitialize();
                }
            }
            let _ = tx.send(outcome);
        });

    if spawned.is_err() {
        return WindowsGeoOutcome::Unavailable;
    }

    rx.recv_timeout(Duration::from_secs(8))
        .unwrap_or(WindowsGeoOutcome::Unavailable)
}

/// Strips redundant administrative prefixes (e.g. `"Municipio de San Buenaventura"` -> `"San Buenaventura"`)
/// while preserving real city names such as `"Ciudad de México"`.
pub fn clean_locality_name(raw: &str) -> String {
    let trimmed = raw.trim();
    for prefix in [
        "municipio de ",
        "municipality of ",
        "alcaldía de ",
        "alcaldia de ",
        "alcaldía ",
        "alcaldia ",
    ] {
        let prefix_chars = prefix.chars().count();
        if let Some((byte_idx, _)) = trimmed.char_indices().nth(prefix_chars) {
            if trimmed[..byte_idx].to_lowercase() == prefix {
                let rest = trimmed[byte_idx..].trim();
                if !rest.is_empty() {
                    return rest.to_string();
                }
            }
        }
    }
    trimmed.to_string()
}

pub fn split_city_and_region_hint(query: &str) -> (String, Option<String>) {
    let trimmed = query.trim();
    if let Some((left, right)) = trimmed.split_once(',') {
        let city = left.trim().to_string();
        let hint = right.trim();
        if hint.is_empty() {
            (city, None)
        } else {
            (city, Some(hint.to_string()))
        }
    } else {
        (trimmed.to_string(), None)
    }
}

pub fn fold_ascii_lower(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars().flat_map(char::to_lowercase) {
        let mapped = match ch {
            'á' | 'à' | 'â' | 'ã' => 'a',
            'é' | 'è' | 'ê' => 'e',
            'í' | 'ì' | 'î' => 'i',
            'ó' | 'ò' | 'ô' | 'õ' => 'o',
            'ú' | 'ù' | 'û' | 'ü' => 'u',
            'ñ' => 'n',
            'ç' => 'c',
            other => other,
        };
        out.push(mapped);
    }
    out
}

pub fn rank_city_options_with_hint(
    mut opts: Vec<WeatherCityOptionDto>,
    hint: Option<&str>,
) -> Vec<WeatherCityOptionDto> {
    let Some(raw_hint) = hint else {
        return opts;
    };
    let tokens: Vec<String> = raw_hint
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(fold_ascii_lower)
        .filter(|s| !s.is_empty())
        .collect();
    if tokens.is_empty() {
        return opts;
    }

    opts.sort_by_key(|opt| {
        let region_f = fold_ascii_lower(&opt.region);
        let country_f = fold_ascii_lower(&opt.country);
        let matches = tokens
            .iter()
            .filter(|tok| region_f.contains(tok.as_str()) || country_f.contains(tok.as_str()))
            .count();
        std::cmp::Reverse(matches)
    });
    opts
}

pub fn parse_bigdatacloud_reverse(body: &str) -> Option<String> {
    let val: serde_json::Value = serde_json::from_str(body).ok()?;
    for key in ["locality", "city"] {
        if let Some(s) = val.get(key).and_then(|v| v.as_str()) {
            let cleaned = clean_locality_name(s);
            if !cleaned.is_empty() {
                return Some(cleaned);
            }
        }
    }
    None
}

pub fn parse_nominatim_reverse(body: &str) -> Option<String> {
    let val: serde_json::Value = serde_json::from_str(body).ok()?;
    let addr = val.get("address")?;
    for key in ["town", "city", "municipality", "village", "county"] {
        if let Some(s) = addr.get(key).and_then(|v| v.as_str()) {
            let cleaned = clean_locality_name(s);
            if !cleaned.is_empty() {
                return Some(cleaned);
            }
        }
    }
    None
}

pub fn reverse_geocode_coords(lat: f64, lon: f64) -> Option<String> {
    let bdc_path = format!(
        "/data/reverse-geocode-client?latitude={lat:.5}&longitude={lon:.5}&localityLanguage=es"
    );
    if let Some(body) = winhttp_get_https_with_headers("api.bigdatacloud.net", &bdc_path, &[]) {
        if let Some(name) = parse_bigdatacloud_reverse(&body) {
            return Some(name);
        }
    }

    let nom_path = format!("/reverse?format=jsonv2&lat={lat:.5}&lon={lon:.5}&accept-language=es");
    let headers = [("User-Agent", "LuminaGlass/2.4 (Windows Weather Widget)")];
    if let Some(body) =
        winhttp_get_https_with_headers("nominatim.openstreetmap.org", &nom_path, &headers)
    {
        if let Some(name) = parse_nominatim_reverse(&body) {
            return Some(name);
        }
    }

    None
}

pub fn parse_open_meteo_city_options(body: &str) -> Vec<WeatherCityOptionDto> {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(body) else {
        return Vec::new();
    };
    let Some(arr) = val.get("results").and_then(|v| v.as_array()) else {
        return Vec::new();
    };

    let mut out = Vec::with_capacity(arr.len().min(10));
    for item in arr.iter().take(10) {
        let Some(name) = item
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let Some(lat) = item.get("latitude").and_then(|v| v.as_f64()) else {
            continue;
        };
        let Some(lon) = item.get("longitude").and_then(|v| v.as_f64()) else {
            continue;
        };
        if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
            continue;
        }
        let region = item
            .get("admin1")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let country = item
            .get("country")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        out.push(WeatherCityOptionDto {
            name: name.to_string(),
            region,
            country,
            lat,
            lon,
        });
    }
    out
}

pub fn search_weather_cities(query: &str) -> Vec<WeatherCityOptionDto> {
    let (city_part, hint) = split_city_and_region_hint(query);
    if city_part.len() < 2 {
        return Vec::new();
    }
    let path = format!(
        "/v1/search?name={}&count=10&language=es",
        url_encode(&city_part)
    );
    let Some(body) = winhttp_get_https_with_headers("geocoding-api.open-meteo.com", &path, &[])
    else {
        return Vec::new();
    };
    let opts = parse_open_meteo_city_options(&body);
    rank_city_options_with_hint(opts, hint.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_administrative_prefixes_without_damaging_city_names() {
        assert_eq!(
            clean_locality_name("Municipio de San Buenaventura"),
            "San Buenaventura"
        );
        assert_eq!(clean_locality_name("Ciudad de México"), "Ciudad de México");
        assert_eq!(clean_locality_name("Alcaldía Coyoacán"), "Coyoacán");
    }

    #[test]
    fn parses_bigdatacloud_and_nominatim_reverse_responses() {
        let bdc = r#"{"city":"Municipio de San Buenaventura","locality":"Municipio de San Buenaventura","principalSubdivision":"Coahuila de Zaragoza"}"#;
        assert_eq!(
            parse_bigdatacloud_reverse(bdc).as_deref(),
            Some("San Buenaventura")
        );

        let nom = r#"{"address":{"town":"San Buenaventura","state":"Coahuila","country":"México"}}"#;
        assert_eq!(
            parse_nominatim_reverse(nom).as_deref(),
            Some("San Buenaventura")
        );
    }

    #[test]
    fn parses_open_meteo_city_options_with_disambiguation() {
        let body = r#"{"results":[
            {"name":"San Buenaventura","admin1":"Estado de Coahuila de Zaragoza","country":"México","latitude":27.06193,"longitude":-101.54891},
            {"name":"San Buenaventura","admin1":"Estado de Chihuahua","country":"México","latitude":29.84348,"longitude":-107.46078}
        ]}"#;
        let opts = parse_open_meteo_city_options(body);
        assert_eq!(opts.len(), 2);
        assert_eq!(opts[0].name, "San Buenaventura");
        assert_eq!(opts[0].region, "Estado de Coahuila de Zaragoza");
        assert_eq!(opts[1].region, "Estado de Chihuahua");
    }

    #[test]
    fn splits_and_ranks_city_queries_with_region_hint() {
        assert_eq!(
            split_city_and_region_hint("San Buenaventura, Coahuila"),
            ("San Buenaventura".to_string(), Some("Coahuila".to_string()))
        );
        assert_eq!(
            split_city_and_region_hint("San Buenaventura"),
            ("San Buenaventura".to_string(), None)
        );
        assert_eq!(
            split_city_and_region_hint("Ciudad de México, "),
            ("Ciudad de México".to_string(), None)
        );

        assert_eq!(fold_ascii_lower("Ciudad de México"), "ciudad de mexico");
        assert_eq!(fold_ascii_lower("São Paulo"), "sao paulo");
        assert_eq!(fold_ascii_lower("España · Güémez"), "espana · guemez");

        let body = r#"{"results":[
            {"name":"San Buenaventura","admin1":"Estado de Chihuahua","country":"México","latitude":29.84348,"longitude":-107.46078},
            {"name":"San Buenaventura","admin1":"Estado de Coahuila de Zaragoza","country":"México","latitude":27.06193,"longitude":-101.54891},
            {"name":"San Buenaventura","admin1":"Usulután","country":"El Salvador","latitude":13.53333,"longitude":-88.38333}
        ]}"#;
        let opts = parse_open_meteo_city_options(body);
        let ranked = rank_city_options_with_hint(opts.clone(), Some("Coahuila"));
        assert_eq!(ranked[0].region, "Estado de Coahuila de Zaragoza");
        assert_eq!(ranked[1].region, "Estado de Chihuahua");

        let ranked_no_hint = rank_city_options_with_hint(opts.clone(), None);
        assert_eq!(ranked_no_hint[0].region, "Estado de Chihuahua");

        let ranked_unmatched = rank_city_options_with_hint(opts, Some("Nuevo León"));
        assert_eq!(ranked_unmatched[0].region, "Estado de Chihuahua");

        let cdmx_body = r#"{"results":[
            {"name":"Ciudad de México","admin1":"Ciudad de México","country":"México","latitude":19.42847,"longitude":-99.12766}
        ]}"#;
        let cdmx = rank_city_options_with_hint(parse_open_meteo_city_options(cdmx_body), Some("Mexico"));
        assert_eq!(cdmx[0].name, "Ciudad de México");
    }

    #[test]
    fn clean_locality_name_handles_multibyte_utf8_safely() {
        assert_eq!(clean_locality_name("Alcaldía de Álvaro Obregón"), "Álvaro Obregón");
        assert_eq!(clean_locality_name("İstanbul"), "İstanbul");
        assert_eq!(clean_locality_name("Épila"), "Épila");
    }
}
