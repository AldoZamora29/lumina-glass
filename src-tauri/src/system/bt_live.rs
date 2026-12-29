use crate::system::connectivity::BluetoothDeviceDto;
use serde::Serialize;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BluetoothLiveEventDto {
    pub id: String,
    pub name: String,
    pub category: String,
    pub connected: bool,
    pub battery_pct: Option<u8>,
    #[serde(default)]
    pub case_battery_pct: Option<u8>,
    pub is_audio: bool,
}

/// Computes connect/disconnect transitions between two Bluetooth device snapshots.
/// Pure function so it can be unit tested without Windows radios.
/// Ignores battery-only updates on already-connected devices to prevent toast spam.
pub fn diff_bt_connections(
    prev: &[BluetoothDeviceDto],
    next: &[BluetoothDeviceDto],
) -> Vec<BluetoothLiveEventDto> {
    let mut prev_map: HashMap<&str, &BluetoothDeviceDto> = HashMap::with_capacity(prev.len());
    for dev in prev {
        let key = bt_device_key(dev);
        prev_map.insert(key, dev);
    }

    let mut events = Vec::new();
    let mut seen_keys = HashSet::with_capacity(next.len());

    for dev in next {
        let key = bt_device_key(dev);
        seen_keys.insert(key);
        match prev_map.get(key) {
            Some(old) if old.connected != dev.connected => {
                events.push(BluetoothLiveEventDto {
                    id: dev.id.clone(),
                    name: dev.name.clone(),
                    category: dev.category.clone(),
                    connected: dev.connected,
                    battery_pct: dev.battery_pct,
                    case_battery_pct: dev.case_battery_pct,
                    is_audio: dev.is_audio,
                });
            }
            None if dev.connected => {
                events.push(BluetoothLiveEventDto {
                    id: dev.id.clone(),
                    name: dev.name.clone(),
                    category: dev.category.clone(),
                    connected: true,
                    battery_pct: dev.battery_pct,
                    case_battery_pct: dev.case_battery_pct,
                    is_audio: dev.is_audio,
                });
            }
            _ => {}
        }
    }

    for old in prev {
        let key = bt_device_key(old);
        if !seen_keys.contains(key) && old.connected {
            events.push(BluetoothLiveEventDto {
                id: old.id.clone(),
                name: old.name.clone(),
                category: old.category.clone(),
                connected: false,
                battery_pct: old.battery_pct,
                case_battery_pct: old.case_battery_pct,
                is_audio: old.is_audio,
            });
        }
    }

    events
}

fn bt_device_key(dev: &BluetoothDeviceDto) -> &str {
    if !dev.container_id.is_empty() {
        dev.container_id.as_str()
    } else {
        dev.id.as_str()
    }
}

/// Extends `diff_bt_connections` to also emit an in-place update event when a device that
/// connected recently (`recent_connect_keys`) receives its delayed HFP/case battery percentage.
/// Outside that short window, battery-only changes remain suppressed to prevent toast spam.
pub fn diff_bt_live_events(
    prev: &[BluetoothDeviceDto],
    next: &[BluetoothDeviceDto],
    recent_connect_keys: &HashSet<String>,
) -> Vec<BluetoothLiveEventDto> {
    let mut events = diff_bt_connections(prev, next);
    if recent_connect_keys.is_empty() {
        return events;
    }

    let mut prev_map: HashMap<&str, &BluetoothDeviceDto> = HashMap::with_capacity(prev.len());
    for dev in prev {
        prev_map.insert(bt_device_key(dev), dev);
    }

    for dev in next {
        if !dev.connected || (dev.battery_pct.is_none() && dev.case_battery_pct.is_none()) {
            continue;
        }
        let key = bt_device_key(dev);
        if !recent_connect_keys.contains(key) {
            continue;
        }
        if let Some(old) = prev_map.get(key) {
            let battery_changed = old.battery_pct != dev.battery_pct
                || old.case_battery_pct != dev.case_battery_pct;
            if old.connected && battery_changed {
                events.push(BluetoothLiveEventDto {
                    id: dev.id.clone(),
                    name: dev.name.clone(),
                    category: dev.category.clone(),
                    connected: true,
                    battery_pct: dev.battery_pct,
                    case_battery_pct: dev.case_battery_pct,
                    is_audio: dev.is_audio,
                });
            }
        }
    }

    events
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dev(
        id: &str,
        cid: &str,
        name: &str,
        connected: bool,
        battery: Option<u8>,
        case_battery: Option<u8>,
    ) -> BluetoothDeviceDto {
        BluetoothDeviceDto {
            id: id.to_string(),
            container_id: cid.to_string(),
            name: name.to_string(),
            category: "audio".to_string(),
            connected,
            battery_pct: battery,
            case_battery_pct: case_battery,
            is_audio: true,
        }
    }

    #[test]
    fn detects_connect_disconnect_and_ignores_battery_only_change() {
        let prev = vec![
            dev("a", "cid-a", "AirPods Pro", false, Some(80), Some(90)),
            dev("b", "cid-b", "MX Master 3", true, Some(70), None),
        ];
        let next = vec![
            dev("a", "cid-a", "AirPods Pro", true, Some(78), Some(88)),
            dev("b", "cid-b", "MX Master 3", true, Some(65), None),
        ];
        let evs = diff_bt_connections(&prev, &next);
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].name, "AirPods Pro");
        assert!(evs[0].connected);
        assert_eq!(evs[0].battery_pct, Some(78));
        assert_eq!(evs[0].case_battery_pct, Some(88));

        let next_disc = vec![
            dev("a", "cid-a", "AirPods Pro", false, Some(75), Some(85)),
            dev("b", "cid-b", "MX Master 3", true, Some(65), None),
        ];
        let evs2 = diff_bt_connections(&next, &next_disc);
        assert_eq!(evs2.len(), 1);
        assert_eq!(evs2[0].name, "AirPods Pro");
        assert!(!evs2[0].connected);
    }

    #[test]
    fn detects_newly_appeared_connected_and_removed_connected_devices() {
        let prev = vec![dev("1", "cid-1", "Headset", true, None, None)];
        let next = vec![dev("2", "cid-2", "Speaker", true, Some(50), None)];
        let evs = diff_bt_connections(&prev, &next);
        assert_eq!(evs.len(), 2);
        assert!(evs.iter().any(|e| e.name == "Speaker" && e.connected));
        assert!(evs.iter().any(|e| e.name == "Headset" && !e.connected));
    }

    #[test]
    fn ignores_newly_appeared_disconnected_device() {
        let prev = vec![];
        let next = vec![dev("x", "cid-x", "Idle Keyboard", false, None, None)];
        assert!(diff_bt_connections(&prev, &next).is_empty());
    }

    #[test]
    fn emits_delayed_battery_and_case_battery_only_for_recent_connects() {
        let prev = vec![dev("a", "cid-a", "realme Buds Air 5 Pro", true, None, None)];
        let next = vec![dev("a", "cid-a", "realme Buds Air 5 Pro", true, Some(40), Some(85))];

        let empty: HashSet<String> = HashSet::new();
        assert!(diff_bt_live_events(&prev, &next, &empty).is_empty());

        let mut recent: HashSet<String> = HashSet::new();
        recent.insert("cid-a".to_string());
        let evs = diff_bt_live_events(&prev, &next, &recent);
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].name, "realme Buds Air 5 Pro");
        assert!(evs[0].connected);
        assert_eq!(evs[0].battery_pct, Some(40));
        assert_eq!(evs[0].case_battery_pct, Some(85));
    }
}
