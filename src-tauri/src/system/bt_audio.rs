use crate::system::connectivity::{format_guid_lower, normalize_container_id};
use crate::system::logger::log_warn;
use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::mem::size_of;
use windows::core::{implement, Error, Interface, GUID, PCWSTR, PWSTR};
use windows::Win32::Devices::Properties::DEVPKEY_Device_ContainerId;
use windows::Win32::Media::Audio::{
    eAll, EDataFlow, IConnector, IDeviceTopology, IMMDeviceEnumerator, IMMNotificationClient,
    IMMNotificationClient_Impl, IPart, MMDeviceEnumerator, DEVICE_STATE, DEVICE_STATEMASK_ALL,
    DEVICE_STATE_ACTIVE, DEVICE_STATE_UNPLUGGED,
};
use windows::Win32::Media::KernelStreaming::{
    IKsControl, KSIDENTIFIER, KSIDENTIFIER_0, KSIDENTIFIER_0_0, KSPROPERTY_TYPE_GET,
};
use windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_ALL, STGM_READ};
use windows::Win32::UI::Shell::PropertiesSystem::PROPERTYKEY;

const BT_AUDIO_PROP_SET: GUID = GUID::from_u128(0x7fa06c40_b8f6_4c7e_8556_e8c33a12e54d);
const VT_BSTR: u16 = 8;
const VT_LPWSTR: u16 = 31;
const VT_CLSID: u16 = 72;

struct CoTaskPwstrGuard(PWSTR);

impl Drop for CoTaskPwstrGuard {
    fn drop(&mut self) {
        if !self.0 .0.is_null() {
            unsafe {
                CoTaskMemFree(Some(self.0 .0 as *const c_void));
            }
        }
    }
}

pub(crate) fn propvariant_to_container_id(pv: &windows::core::PROPVARIANT) -> Option<String> {
    unsafe {
        let raw = pv.as_raw();
        let vt = raw.Anonymous.Anonymous.vt;
        if vt == VT_CLSID {
            let ptr = raw.Anonymous.Anonymous.Anonymous.puuid;
            if !ptr.is_null() {
                let g = *ptr;
                return Some(format_guid_lower(&GUID::from_values(
                    g.data1, g.data2, g.data3, g.data4,
                )));
            }
            return None;
        }
        if vt == VT_LPWSTR || vt == VT_BSTR {
            let s = pv.to_string();
            let norm = normalize_container_id(&s);
            if !norm.is_empty() {
                return Some(norm);
            }
        }
    }
    None
}

pub(crate) fn read_audio_container_maps() -> (HashSet<String>, HashSet<String>) {
    let mut all_set = HashSet::new();
    let mut active_set = HashSet::new();
    let pkey = PROPERTYKEY {
        fmtid: DEVPKEY_Device_ContainerId.fmtid,
        pid: DEVPKEY_Device_ContainerId.pid,
    };

    unsafe {
        let Ok(enumerator) =
            CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL)
        else {
            return (all_set, active_set);
        };
        let Ok(collection) =
            enumerator.EnumAudioEndpoints(eAll, DEVICE_STATE(DEVICE_STATEMASK_ALL))
        else {
            return (all_set, active_set);
        };
        let Ok(count) = collection.GetCount() else {
            return (all_set, active_set);
        };
        for i in 0..count {
            let Ok(device) = collection.Item(i) else {
                continue;
            };
            let is_active = device.GetState().ok() == Some(DEVICE_STATE_ACTIVE);
            let Ok(store) = device.OpenPropertyStore(STGM_READ) else {
                continue;
            };
            let Ok(pv) = store.GetValue(&pkey) else {
                continue;
            };
            if let Some(cid) = propvariant_to_container_id(&pv) {
                if is_active {
                    active_set.insert(cid.clone());
                }
                all_set.insert(cid);
            }
        }
    }
    (all_set, active_set)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct BtAudioTarget {
    pub topo_dev_id: String,
    pub is_active: bool,
    pub is_a2dp: bool,
}

pub(crate) fn is_a2dp_topology_id(topo_dev_id: &str) -> bool {
    let low = topo_dev_id.to_ascii_lowercase();
    low.contains("0000110b") || !low.contains("bthhfenum")
}

/// Orders Bluetooth audio topology targets for connection or disconnection:
/// - `connect == true`: tries inactive endpoints first, prioritizing A2DP stereo (`0000110b`) over HFP.
/// - `connect == false`: tries active endpoints first, prioritizing A2DP before HFP.
pub(crate) fn sort_bt_audio_targets(targets: &mut [BtAudioTarget], connect: bool) {
    targets.sort_by(|a, b| {
        let state_ord = if connect {
            a.is_active.cmp(&b.is_active)
        } else {
            b.is_active.cmp(&a.is_active)
        };
        state_ord
            .then_with(|| b.is_a2dp.cmp(&a.is_a2dp))
            .then_with(|| a.topo_dev_id.cmp(&b.topo_dev_id))
    });
}

fn friendly_bt_connect_error(err: &Error, connect: bool) -> String {
    match err.code().0 as u32 {
        0x8007_0003 | 0x8007_0490 | 0x8007_0002 => {
            if connect {
                "El dispositivo Bluetooth no está presente o está fuera de alcance.".to_string()
            } else {
                "El dispositivo Bluetooth ya no está conectado o no está disponible.".to_string()
            }
        }
        0x8007_0015 | 0x8007_001F => {
            "El dispositivo Bluetooth está ocupado o fuera de alcance.".to_string()
        }
        0x8007_0005 => {
            "Windows denegó el acceso para cambiar la conexión Bluetooth.".to_string()
        }
        _ => {
            if connect {
                "No se pudo conectar el dispositivo Bluetooth. Comprueba que esté encendido y cerca.".to_string()
            } else {
                "No se pudo desconectar el dispositivo Bluetooth.".to_string()
            }
        }
    }
}

pub(crate) fn set_bluetooth_device_connected_on_mta(
    target: &str,
    connect: bool,
) -> Result<(), String> {
    unsafe {
        let pkey = PROPERTYKEY {
            fmtid: DEVPKEY_Device_ContainerId.fmtid,
            pid: DEVPKEY_Device_ContainerId.pid,
        };
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                .map_err(|_| "No se pudo acceder al subsistema de audio de Windows.".to_string())?;
        let collection = enumerator
            .EnumAudioEndpoints(
                eAll,
                DEVICE_STATE(DEVICE_STATE_ACTIVE.0 | DEVICE_STATE_UNPLUGGED.0),
            )
            .map_err(|_| "No se pudieron enumerar los dispositivos de audio.".to_string())?;
        let count = collection
            .GetCount()
            .map_err(|_| "No se pudo leer la lista de dispositivos de audio.".to_string())?;

        // Collect all matching topology device IDs, deduplicating while preserving is_active = true.
        let mut by_topo: HashMap<String, (BtAudioTarget, Vec<u16>)> = HashMap::new();
        let mut matched_any = false;

        for i in 0..count {
            let Ok(device) = collection.Item(i) else {
                continue;
            };
            let is_active = device.GetState().ok() == Some(DEVICE_STATE_ACTIVE);
            let Ok(store) = device.OpenPropertyStore(STGM_READ) else {
                continue;
            };
            let Ok(pv) = store.GetValue(&pkey) else {
                continue;
            };
            let Some(cid) = propvariant_to_container_id(&pv) else {
                continue;
            };
            if cid != target {
                continue;
            }
            matched_any = true;

            let topo_res = (|| -> windows::core::Result<String> {
                let topology: IDeviceTopology = device.Activate(CLSCTX_ALL, None)?;
                let connector: IConnector = topology.GetConnector(0)?;
                let dev_id_pwstr = CoTaskPwstrGuard(match connector.GetDeviceIdConnectedTo() {
                    Ok(pw) => pw,
                    Err(_) => {
                        let connected_to: IConnector = connector.GetConnectedTo()?;
                        let part: IPart = connected_to.cast()?;
                        let bt_topology: IDeviceTopology = part.GetTopologyObject()?;
                        bt_topology.GetDeviceId()?
                    }
                });
                Ok(dev_id_pwstr.0.to_string().unwrap_or_default())
            })();

            let Ok(raw_topo_id) = topo_res else {
                continue;
            };
            let topo_key = raw_topo_id.trim().to_ascii_lowercase();
            if topo_key.is_empty() {
                continue;
            }
            let wide: Vec<u16> = raw_topo_id
                .trim()
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect();
            let is_a2dp = is_a2dp_topology_id(&topo_key);
            by_topo
                .entry(topo_key.clone())
                .and_modify(|(meta, _)| {
                    meta.is_active = meta.is_active || is_active;
                })
                .or_insert((
                    BtAudioTarget {
                        topo_dev_id: topo_key,
                        is_active,
                        is_a2dp,
                    },
                    wide,
                ));
        }

        if !matched_any {
            log_warn(
                "bluetooth",
                &format!("bt_audio: no audio endpoints found for container={target} connect={connect}"),
            );
            return Err("El dispositivo Bluetooth no está presente o está fuera de alcance.".to_string());
        }

        let mut targets: Vec<BtAudioTarget> = by_topo.values().map(|(m, _)| m.clone()).collect();
        if connect && !targets.is_empty() && targets.iter().all(|t| t.is_active) {
            return Ok(());
        }
        sort_bt_audio_targets(&mut targets, connect);

        let mut succeeded_any = false;
        let mut last_err: Option<Error> = None;

        for item in &targets {
            let Some((_, wide_id)) = by_topo.get(&item.topo_dev_id) else {
                continue;
            };
            let step = (|| -> windows::core::Result<()> {
                let bt_device = enumerator.GetDevice(PCWSTR(wide_id.as_ptr()))?;
                let ks: IKsControl = bt_device.Activate(CLSCTX_ALL, None)?;
                let prop = KSIDENTIFIER {
                    Anonymous: KSIDENTIFIER_0 {
                        Anonymous: KSIDENTIFIER_0_0 {
                            Set: BT_AUDIO_PROP_SET,
                            Id: if connect { 0 } else { 1 },
                            Flags: KSPROPERTY_TYPE_GET,
                        },
                    },
                };
                let mut bytes_returned = 0u32;
                ks.KsProperty(
                    &prop,
                    size_of::<KSIDENTIFIER>() as u32,
                    std::ptr::null_mut(),
                    0,
                    &mut bytes_returned,
                )?;
                Ok(())
            })();

            match step {
                Ok(()) => {
                    succeeded_any = true;
                    // On connect, stop as soon as the primary profile (A2DP stereo first) succeeds
                    // to avoid double-paging delays on the Bluetooth radio.
                    if connect {
                        break;
                    }
                }
                Err(e) => {
                    log_warn(
                        "bluetooth",
                        &format!(
                            "bt_audio: KsProperty failed target={target} connect={connect} a2dp={} hr=0x{:08X}",
                            item.is_a2dp,
                            e.code().0 as u32
                        ),
                    );
                    last_err = Some(e);
                }
            }
        }

        if succeeded_any {
            Ok(())
        } else if let Some(err) = last_err {
            Err(friendly_bt_connect_error(&err, connect))
        } else {
            Err(if connect {
                "No se pudo conectar el dispositivo Bluetooth.".to_string()
            } else {
                "No se pudo desconectar el dispositivo Bluetooth.".to_string()
            })
        }
    }
}

#[implement(IMMNotificationClient)]
struct BtAudioNotifClient {
    on_change: Box<dyn Fn() + Send + Sync>,
}

impl IMMNotificationClient_Impl for BtAudioNotifClient_Impl {
    fn OnDeviceStateChanged(
        &self,
        _pwstrdeviceid: &PCWSTR,
        _dwnewstate: DEVICE_STATE,
    ) -> windows::core::Result<()> {
        (self.on_change)();
        Ok(())
    }

    fn OnDeviceAdded(&self, _pwstrdeviceid: &PCWSTR) -> windows::core::Result<()> {
        (self.on_change)();
        Ok(())
    }

    fn OnDeviceRemoved(&self, _pwstrdeviceid: &PCWSTR) -> windows::core::Result<()> {
        (self.on_change)();
        Ok(())
    }

    fn OnDefaultDeviceChanged(
        &self,
        _flow: EDataFlow,
        _role: windows::Win32::Media::Audio::ERole,
        _pwstrdefaultdeviceid: &PCWSTR,
    ) -> windows::core::Result<()> {
        Ok(())
    }

    fn OnPropertyValueChanged(
        &self,
        _pwstrdeviceid: &PCWSTR,
        _key: &PROPERTYKEY,
    ) -> windows::core::Result<()> {
        Ok(())
    }
}

/// Watches CoreAudio endpoint state changes (added / removed / active↔unplugged) so Bluetooth
/// headset connect/disconnect transitions trigger an immediate silent refresh even when the
/// WinRT `DeviceWatcher` delays or skips updates.
pub(crate) struct BtAudioEndpointWatcher {
    enumerator: IMMDeviceEnumerator,
    client: IMMNotificationClient,
}

impl BtAudioEndpointWatcher {
    pub fn register<F>(on_change: F) -> Option<Self>
    where
        F: Fn() + Send + Sync + 'static,
    {
        unsafe {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok()?;
            let client: IMMNotificationClient = BtAudioNotifClient {
                on_change: Box::new(on_change),
            }
            .into();
            enumerator
                .RegisterEndpointNotificationCallback(&client)
                .ok()?;
            Some(Self { enumerator, client })
        }
    }
}

impl Drop for BtAudioEndpointWatcher {
    fn drop(&mut self) {
        unsafe {
            let _ = self
                .enumerator
                .UnregisterEndpointNotificationCallback(&self.client);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sort_bt_audio_targets_prioritizes_a2dp_for_connect_and_active_for_disconnect() {
        let mut connect_list = vec![
            BtAudioTarget {
                topo_dev_id: "bthhfenum#wave".to_string(),
                is_active: false,
                is_a2dp: false,
            },
            BtAudioTarget {
                topo_dev_id: "bthenum#{0000110b-active}#src".to_string(),
                is_active: true,
                is_a2dp: true,
            },
            BtAudioTarget {
                topo_dev_id: "bthenum#{0000110b-inactive}#src".to_string(),
                is_active: false,
                is_a2dp: true,
            },
        ];
        sort_bt_audio_targets(&mut connect_list, true);
        assert_eq!(connect_list[0].topo_dev_id, "bthenum#{0000110b-inactive}#src");
        assert_eq!(connect_list[1].topo_dev_id, "bthhfenum#wave");
        assert_eq!(connect_list[2].topo_dev_id, "bthenum#{0000110b-active}#src");

        let mut disc_list = connect_list.clone();
        sort_bt_audio_targets(&mut disc_list, false);
        assert_eq!(disc_list[0].topo_dev_id, "bthenum#{0000110b-active}#src");
        assert_eq!(disc_list[1].topo_dev_id, "bthenum#{0000110b-inactive}#src");
        assert_eq!(disc_list[2].topo_dev_id, "bthhfenum#wave");
    }

    #[test]
    fn detects_a2dp_vs_hfp_topology_ids() {
        assert!(is_a2dp_topology_id(
            r"{2}.\\?\bthenum#{0000110b-0000-1000-8000-00805f9b34fb}_localmfg&0046#src"
        ));
        assert!(!is_a2dp_topology_id(
            r"{2}.\\?\bthhfenum#bthhfpaudio#a&1fa5138&0&97#wave"
        ));
    }
}
