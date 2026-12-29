use serde::Serialize;
use std::os::windows::process::CommandExt;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDrives, GetVolumeInformationW,
    FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows::Win32::System::Ioctl::{
    FSCTL_DISMOUNT_VOLUME, FSCTL_LOCK_VOLUME, FSCTL_UNLOCK_VOLUME, IOCTL_STORAGE_EJECT_MEDIA,
    IOCTL_STORAGE_MEDIA_REMOVAL, PREVENT_MEDIA_REMOVAL,
};
use windows::Win32::System::IO::DeviceIoControl;

const DRIVE_REMOVABLE_TYPE: u32 = 2;
const CREATE_NO_WINDOW_FLAG: u32 = 0x0800_0000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsbDriveDto {
    pub letter: String,
    pub root_path: String,
    pub label: String,
    pub file_system: String,
    pub total_bytes: u64,
    pub free_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsbLiveEventDto {
    pub action: String,
    pub drive: UsbDriveDto,
}

pub fn extract_drive_letters_from_mask(mask: u32) -> Vec<char> {
    let mut letters = Vec::new();
    for bit in 0..26u32 {
        if (mask & (1u32 << bit)) != 0 {
            letters.push((b'A' + bit as u8) as char);
        }
    }
    letters
}

pub fn normalize_drive_letter(raw: &str) -> Result<char, String> {
    let trimmed = raw.trim();
    let ch = trimmed
        .chars()
        .next()
        .ok_or_else(|| "Letra de unidad vacía.".to_string())?
        .to_ascii_uppercase();
    if !ch.is_ascii_uppercase() {
        return Err(format!("Letra de unidad inválida: {raw}"));
    }
    let rest = &trimmed[ch.len_utf8()..];
    if rest.is_empty() || rest == ":" || rest == ":\\" || rest == ":/" {
        Ok(ch)
    } else {
        Err(format!("Formato de unidad inválido: {raw}"))
    }
}

pub fn diff_usb_drives(prev: &[UsbDriveDto], next: &[UsbDriveDto]) -> Vec<UsbLiveEventDto> {
    let mut events = Vec::new();
    for drive in next {
        if !prev.iter().any(|p| p.letter == drive.letter) {
            events.push(UsbLiveEventDto {
                action: "connected".to_string(),
                drive: drive.clone(),
            });
        }
    }
    for drive in prev {
        if !next.iter().any(|n| n.letter == drive.letter) {
            events.push(UsbLiveEventDto {
                action: "disconnected".to_string(),
                drive: drive.clone(),
            });
        }
    }
    events
}

fn to_wide_z(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn utf16_buf_to_string(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end]).trim().to_string()
}

fn query_removable_drive_info(letter: char) -> Option<UsbDriveDto> {
    let root_path = format!("{letter}:\\");
    let root_w = to_wide_z(&root_path);
    let drive_type = unsafe { GetDriveTypeW(PCWSTR(root_w.as_ptr())) };
    if drive_type != DRIVE_REMOVABLE_TYPE {
        return None;
    }

    let mut label_buf = [0u16; 128];
    let mut fs_buf = [0u16; 64];
    let vol_ok = unsafe {
        GetVolumeInformationW(
            PCWSTR(root_w.as_ptr()),
            Some(&mut label_buf),
            None,
            None,
            None,
            Some(&mut fs_buf),
        )
        .is_ok()
    };

    let label = if vol_ok {
        utf16_buf_to_string(&label_buf)
    } else {
        String::new()
    };
    let file_system = if vol_ok {
        utf16_buf_to_string(&fs_buf)
    } else {
        String::new()
    };

    let mut free_bytes: u64 = 0;
    let mut total_bytes: u64 = 0;
    unsafe {
        let _ = GetDiskFreeSpaceExW(
            PCWSTR(root_w.as_ptr()),
            Some(&mut free_bytes),
            Some(&mut total_bytes),
            None,
        );
    }

    Some(UsbDriveDto {
        letter: letter.to_string(),
        root_path,
        label,
        file_system,
        total_bytes,
        free_bytes,
    })
}

pub fn scan_removable_drives() -> Vec<UsbDriveDto> {
    let mask = unsafe { GetLogicalDrives() };
    extract_drive_letters_from_mask(mask)
        .into_iter()
        .filter_map(query_removable_drive_info)
        .collect()
}

pub fn open_usb_drive_folder(raw_letter: &str) -> Result<(), String> {
    let letter = normalize_drive_letter(raw_letter)?;
    let root_path = format!("{letter}:\\");
    let root_w = to_wide_z(&root_path);
    let drive_type = unsafe { GetDriveTypeW(PCWSTR(root_w.as_ptr())) };
    if drive_type != DRIVE_REMOVABLE_TYPE {
        return Err(format!("La unidad {letter}: no es un dispositivo removible activo."));
    }
    Command::new("explorer.exe")
        .arg(&root_path)
        .creation_flags(CREATE_NO_WINDOW_FLAG)
        .spawn()
        .map_err(|e| format!("No se pudo abrir {root_path}: {e}"))?;
    Ok(())
}

pub fn eject_removable_drive(raw_letter: &str) -> Result<String, String> {
    let letter = normalize_drive_letter(raw_letter)?;
    let root_path = format!("{letter}:\\");
    let root_w = to_wide_z(&root_path);
    let drive_type = unsafe { GetDriveTypeW(PCWSTR(root_w.as_ptr())) };
    if drive_type != DRIVE_REMOVABLE_TYPE {
        return Err(format!("La unidad {letter}: no es removible o ya fue expulsada."));
    }

    let device_path = format!(r"\\.\{letter}:");
    let device_w = to_wide_z(&device_path);
    let handle: HANDLE = unsafe {
        CreateFileW(
            PCWSTR(device_w.as_ptr()),
            (FILE_GENERIC_READ | FILE_GENERIC_WRITE).0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            None,
            OPEN_EXISTING,
            Default::default(),
            None,
        )
        .map_err(|e| format!("No se pudo acceder a {letter}: ({e})"))?
    };

    let result = (|| -> Result<(), String> {
        let mut returned: u32 = 0;

        let mut locked = false;
        for _ in 0..3 {
            let ok = unsafe {
                DeviceIoControl(
                    handle,
                    FSCTL_LOCK_VOLUME,
                    None,
                    0,
                    None,
                    0,
                    Some(&mut returned),
                    None,
                )
                .is_ok()
            };
            if ok {
                locked = true;
                break;
            }
            thread::sleep(Duration::from_millis(150));
        }
        if !locked {
            return Err(format!(
                "La unidad {letter}: está siendo usada por otro programa."
            ));
        }

        let dismount_ok = unsafe {
            DeviceIoControl(
                handle,
                FSCTL_DISMOUNT_VOLUME,
                None,
                0,
                None,
                0,
                Some(&mut returned),
                None,
            )
            .is_ok()
        };
        if !dismount_ok {
            let _ = unsafe {
                DeviceIoControl(
                    handle,
                    FSCTL_UNLOCK_VOLUME,
                    None,
                    0,
                    None,
                    0,
                    Some(&mut returned),
                    None,
                )
            };
            return Err(format!("No se pudo desmontar la unidad {letter}:."));
        }

        let prevent = PREVENT_MEDIA_REMOVAL {
            PreventMediaRemoval: false.into(),
        };
        let _ = unsafe {
            DeviceIoControl(
                handle,
                IOCTL_STORAGE_MEDIA_REMOVAL,
                Some(&prevent as *const _ as *const _),
                std::mem::size_of::<PREVENT_MEDIA_REMOVAL>() as u32,
                None,
                0,
                Some(&mut returned),
                None,
            )
        };

        let _eject_ok = unsafe {
            DeviceIoControl(
                handle,
                IOCTL_STORAGE_EJECT_MEDIA,
                None,
                0,
                None,
                0,
                Some(&mut returned),
                None,
            )
            .is_ok()
        };
        let _ = unsafe {
            DeviceIoControl(
                handle,
                FSCTL_UNLOCK_VOLUME,
                None,
                0,
                None,
                0,
                Some(&mut returned),
                None,
            )
        };

        Ok(())
    })();

    unsafe {
        let _ = CloseHandle(handle);
    }
    result.map(|()| format!("{letter}:"))
}

pub struct UsbDevicesController {
    latest: Arc<RwLock<Vec<UsbDriveDto>>>,
    shutdown_flag: Arc<AtomicBool>,
}

impl UsbDevicesController {
    pub fn new(app: AppHandle) -> Arc<Self> {
        let initial = scan_removable_drives();
        let latest = Arc::new(RwLock::new(initial.clone()));
        let shutdown_flag = Arc::new(AtomicBool::new(false));

        let latest_worker = Arc::clone(&latest);
        let shutdown_worker = Arc::clone(&shutdown_flag);
        let _ = thread::Builder::new()
            .name("lumina-usb-watcher".to_string())
            .spawn(move || {
                let mut prev_mask = unsafe { GetLogicalDrives() };
                let mut prev_drives = initial;

                while !shutdown_worker.load(Ordering::Acquire) {
                    thread::sleep(Duration::from_millis(800));
                    if shutdown_worker.load(Ordering::Acquire) {
                        break;
                    }
                    let mask = unsafe { GetLogicalDrives() };
                    if mask == prev_mask {
                        continue;
                    }
                    prev_mask = mask;
                    let next_drives = extract_drive_letters_from_mask(mask)
                        .into_iter()
                        .filter_map(query_removable_drive_info)
                        .collect::<Vec<_>>();
                    let events = diff_usb_drives(&prev_drives, &next_drives);
                    prev_drives = next_drives.clone();
                    *latest_worker.write().unwrap_or_else(|e| e.into_inner()) = next_drives;
                    for ev in events {
                        let _ = app.emit("live:usb-device", ev);
                    }
                }
            });

        Arc::new(Self {
            latest,
            shutdown_flag,
        })
    }

    pub fn list_drives(&self) -> Vec<UsbDriveDto> {
        self.latest
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn shutdown(&self) {
        self.shutdown_flag.store(true, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_drive_letters_from_bitmask() {
        let mask = (1u32 << 2) | (1u32 << 4) | (1u32 << 25); // C, E, Z
        assert_eq!(extract_drive_letters_from_mask(mask), vec!['C', 'E', 'Z']);
        assert!(extract_drive_letters_from_mask(0).is_empty());
    }

    #[test]
    fn normalizes_valid_and_rejects_invalid_drive_letters() {
        assert_eq!(normalize_drive_letter("e").unwrap(), 'E');
        assert_eq!(normalize_drive_letter("E:").unwrap(), 'E');
        assert_eq!(normalize_drive_letter("f:\\").unwrap(), 'F');
        assert_eq!(normalize_drive_letter("G:/").unwrap(), 'G');
        assert!(normalize_drive_letter("").is_err());
        assert!(normalize_drive_letter("1:").is_err());
        assert!(normalize_drive_letter("C:\\Windows").is_err());
    }

    #[test]
    fn diffs_usb_connect_and_disconnect_events() {
        let d1 = UsbDriveDto {
            letter: "E".to_string(),
            root_path: "E:\\".to_string(),
            label: "KINGSTON".to_string(),
            file_system: "exFAT".to_string(),
            total_bytes: 32_000,
            free_bytes: 16_000,
        };
        let d2 = UsbDriveDto {
            letter: "F".to_string(),
            root_path: "F:\\".to_string(),
            label: "BACKUP".to_string(),
            file_system: "NTFS".to_string(),
            total_bytes: 64_000,
            free_bytes: 32_000,
        };
        let evs = diff_usb_drives(std::slice::from_ref(&d1), std::slice::from_ref(&d2));
        assert_eq!(evs.len(), 2);
        assert!(evs.iter().any(|e| e.action == "connected" && e.drive.letter == "F"));
        assert!(evs.iter().any(|e| e.action == "disconnected" && e.drive.letter == "E"));
    }
}
