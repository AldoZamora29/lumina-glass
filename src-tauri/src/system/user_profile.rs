use crate::system::media_smtc::encode_base64;
use image::imageops::FilterType;
use image::ImageFormat;
use serde::Serialize;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HLOCAL, LocalFree};
use windows::Win32::Security::Authentication::Identity::{GetUserNameExW, NameDisplay};
use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows::Win32::Security::{GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER};
use windows::Win32::System::Registry::{
    RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_LOCAL_MACHINE, KEY_READ, REG_EXPAND_SZ,
    REG_SZ, REG_VALUE_TYPE,
};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserProfileDto {
    pub display_name: String,
    pub username: String,
    pub avatar_data_url: Option<String>,
}

static CACHED_PROFILE: OnceLock<UserProfileDto> = OnceLock::new();

pub fn get_cached_user_profile() -> UserProfileDto {
    CACHED_PROFILE.get_or_init(resolve_user_profile).clone()
}

fn resolve_user_profile() -> UserProfileDto {
    let username = std::env::var("USERNAME")
        .unwrap_or_default()
        .trim()
        .to_string();
    let display_name = resolve_display_name(&username);
    let avatar_data_url = resolve_avatar_data_url();

    UserProfileDto {
        display_name,
        username,
        avatar_data_url,
    }
}

fn resolve_display_name(username_fallback: &str) -> String {
    unsafe {
        let mut buf = vec![0u16; 256];
        let mut len = buf.len() as u32;
        let ok = GetUserNameExW(NameDisplay, PWSTR(buf.as_mut_ptr()), &mut len).as_bool();
        if !ok && len as usize > buf.len() && len <= 4096 {
            buf.resize(len as usize, 0);
            let ok_retry = GetUserNameExW(NameDisplay, PWSTR(buf.as_mut_ptr()), &mut len).as_bool();
            if ok_retry && len > 0 {
                let end = buf[..len as usize]
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(len as usize);
                let s = String::from_utf16_lossy(&buf[..end]).trim().to_string();
                if !s.is_empty() {
                    return s;
                }
            }
        } else if ok && len > 0 {
            let max_len = (len as usize).min(buf.len());
            let end = buf[..max_len]
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(max_len);
            let s = String::from_utf16_lossy(&buf[..end]).trim().to_string();
            if !s.is_empty() {
                return s;
            }
        }
    }

    if !username_fallback.is_empty() {
        username_fallback.to_string()
    } else {
        "Usuario".to_string()
    }
}

fn get_current_user_sid_string() -> Option<String> {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return None;
        }

        let mut needed = 0u32;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut needed);
        if needed == 0 || needed > 64 * 1024 {
            let _ = CloseHandle(token);
            return None;
        }

        let mut buffer = vec![0u8; needed as usize];
        let res = GetTokenInformation(
            token,
            TokenUser,
            Some(buffer.as_mut_ptr() as *mut _),
            needed,
            &mut needed,
        );
        let _ = CloseHandle(token);
        if res.is_err() {
            return None;
        }

        let token_user = &*(buffer.as_ptr() as *const TOKEN_USER);
        let mut sid_pwstr = PWSTR::null();
        if ConvertSidToStringSidW(token_user.User.Sid, &mut sid_pwstr).is_err()
            || sid_pwstr.0.is_null()
        {
            return None;
        }

        let mut len = 0usize;
        while *sid_pwstr.0.add(len) != 0 {
            len += 1;
        }
        let sid_str = String::from_utf16_lossy(std::slice::from_raw_parts(sid_pwstr.0, len));
        let _ = LocalFree(HLOCAL(sid_pwstr.0 as *mut _));
        if sid_str.is_empty() {
            None
        } else {
            Some(sid_str)
        }
    }
}

fn to_wide_z(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn read_registry_avatar_path(sid: &str) -> Option<PathBuf> {
    let subkey = format!(
        r"SOFTWARE\Microsoft\Windows\CurrentVersion\AccountPicture\Users\{sid}"
    );
    let subkey_w = to_wide_z(&subkey);
    let value_names = [
        "Image192", "Image200", "Image240", "Image96", "Image448", "Image40",
    ];

    unsafe {
        let mut hkey = HKEY::default();
        if RegOpenKeyExW(
            HKEY_LOCAL_MACHINE,
            PCWSTR(subkey_w.as_ptr()),
            0,
            KEY_READ,
            &mut hkey,
        )
        .is_err()
        {
            return None;
        }

        let mut found: Option<PathBuf> = None;
        for name in value_names {
            let name_w = to_wide_z(name);
            let mut val_type = REG_VALUE_TYPE::default();
            let mut byte_len = 0u32;
            let probe = RegQueryValueExW(
                hkey,
                PCWSTR(name_w.as_ptr()),
                None,
                Some(&mut val_type),
                None,
                Some(&mut byte_len),
            );
            if probe.is_err()
                || byte_len < 2
                || byte_len > 32 * 1024
                || (val_type != REG_SZ && val_type != REG_EXPAND_SZ)
            {
                continue;
            }
            let mut buf = vec![0u8; byte_len as usize];
            if RegQueryValueExW(
                hkey,
                PCWSTR(name_w.as_ptr()),
                None,
                Some(&mut val_type),
                Some(buf.as_mut_ptr()),
                Some(&mut byte_len),
            )
            .is_err()
            {
                continue;
            }
            let u16_len = (byte_len as usize) / 2;
            let u16_slice = std::slice::from_raw_parts(buf.as_ptr() as *const u16, u16_len);
            let end = u16_slice
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(u16_slice.len());
            let path_str = String::from_utf16_lossy(&u16_slice[..end]).trim().to_string();
            if path_str.is_empty() {
                continue;
            }
            let p = PathBuf::from(path_str);
            if p.is_file() {
                found = Some(p);
                break;
            }
        }

        let _ = RegCloseKey(hkey);
        found
    }
}

fn find_jpeg_end(data: &[u8], start: usize) -> Option<usize> {
    let len = data.len();
    if start + 3 > len {
        return None;
    }

    // First try walking real JPEG marker segments so embedded EXIF thumbnails inside APP1
    // don't terminate the outer image early.
    let mut pos = start + 2;
    let mut structured = false;
    while pos + 1 < len {
        if data[pos] != 0xFF {
            structured = false;
            break;
        }
        // Skip fill bytes
        while pos < len && data[pos] == 0xFF {
            pos += 1;
        }
        if pos >= len {
            break;
        }
        let marker = data[pos];
        pos += 1;

        if marker == 0xD9 {
            return Some(pos);
        }
        if marker == 0x00 || marker == 0x01 || (0xD0..=0xD8).contains(&marker) {
            continue;
        }
        if marker == 0xDA {
            // Start of Scan: entropy-coded stream ends at an unescaped 0xFF 0xD9 marker.
            let mut scan = pos;
            while scan + 1 < len {
                if data[scan] == 0xFF {
                    let next = data[scan + 1];
                    if next == 0xD9 {
                        return Some(scan + 2);
                    }
                    if next == 0x00 || (0xD0..=0xD7).contains(&next) {
                        scan += 2;
                        continue;
                    }
                }
                scan += 1;
            }
            return None;
        }
        if pos + 2 > len {
            structured = false;
            break;
        }
        let seg_len = u16::from_be_bytes([data[pos], data[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > len {
            structured = false;
            break;
        }
        structured = true;
        pos += seg_len;
        if pos < len && data[pos] != 0xFF {
            structured = false;
            break;
        }
    }

    if structured {
        return None;
    }

    // Fallback for minimal/synthetic slices without full JPEG segment framing.
    let mut i = start + 3;
    while i + 1 < len {
        if data[i] == 0xFF && data[i + 1] == 0xD9 {
            return Some(i + 2);
        }
        i += 1;
    }
    None
}

/// Scans an `.accountpicture-ms` or generic binary blob for embedded JPEG images
/// (`FF D8 FF` .. `FF D9`) and returns the largest slice found.
pub fn extract_largest_jpeg_from_blob(data: &[u8]) -> Option<&[u8]> {
    let mut best: Option<&[u8]> = None;
    let mut i = 0usize;
    while i + 4 < data.len() {
        if data[i] == 0xFF && data[i + 1] == 0xD8 && data[i + 2] == 0xFF {
            if let Some(end) = find_jpeg_end(data, i) {
                let candidate = &data[i..end];
                if best.is_none_or(|prev| candidate.len() > prev.len()) {
                    best = Some(candidate);
                }
                i = end;
                continue;
            }
        }
        i += 1;
    }
    best
}

fn encode_avatar_data_url_from_bytes(bytes: &[u8]) -> Option<String> {
    let img = image::load_from_memory(bytes).ok()?;
    let (w, h) = (img.width(), img.height());
    if w == 0 || h == 0 {
        return None;
    }
    let side = w.min(h);
    let crop_x = (w - side) / 2;
    let crop_y = (h - side) / 2;
    let cropped = img.crop_imm(crop_x, crop_y, side, side);
    let resized = cropped.resize_exact(96, 96, FilterType::Lanczos3);

    let mut png_bytes = Vec::new();
    resized
        .write_to(&mut Cursor::new(&mut png_bytes), ImageFormat::Png)
        .ok()?;
    if png_bytes.is_empty() {
        return None;
    }
    Some(format!("data:image/png;base64,{}", encode_base64(&png_bytes)))
}

fn try_load_avatar_file(path: &Path) -> Option<String> {
    let data = std::fs::read(path).ok()?;
    let is_account_pic = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("accountpicture-ms"));
    if is_account_pic {
        let jpeg = extract_largest_jpeg_from_blob(&data)?;
        encode_avatar_data_url_from_bytes(jpeg)
    } else {
        encode_avatar_data_url_from_bytes(&data)
    }
}

fn resolve_avatar_from_appdata_folder() -> Option<String> {
    let appdata = std::env::var_os("APPDATA")?;
    let dir = PathBuf::from(appdata)
        .join("Microsoft")
        .join("Windows")
        .join("AccountPictures");
    let entries = std::fs::read_dir(dir).ok()?;

    let mut candidates: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if matches!(
            ext.as_str(),
            "jpg" | "jpeg" | "png" | "bmp" | "accountpicture-ms"
        ) {
            let mtime = entry
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            candidates.push((mtime, path));
        }
    }

    candidates.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in candidates {
        if let Some(url) = try_load_avatar_file(&path) {
            return Some(url);
        }
    }
    None
}

fn resolve_avatar_from_programdata() -> Option<String> {
    let programdata = std::env::var_os("PROGRAMDATA")?;
    let base = PathBuf::from(programdata)
        .join("Microsoft")
        .join("User Account Pictures");
    for name in ["user-192.png", "user.png"] {
        let p = base.join(name);
        if p.is_file() {
            if let Some(url) = try_load_avatar_file(&p) {
                return Some(url);
            }
        }
    }
    None
}

fn resolve_avatar_data_url() -> Option<String> {
    if let Some(sid) = get_current_user_sid_string() {
        if let Some(path) = read_registry_avatar_path(&sid) {
            if let Some(url) = try_load_avatar_file(&path) {
                return Some(url);
            }
        }
    }

    if let Some(url) = resolve_avatar_from_appdata_folder() {
        return Some(url);
    }

    resolve_avatar_from_programdata()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_largest_jpeg_from_blob_picks_biggest_slice() {
        let small: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0x01, 0x02, 0xFF, 0xD9];
        let large: &[u8] = &[
            0xFF, 0xD8, 0xFF, 0xE0, 0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0x11, 0x22, 0xFF, 0xD9,
        ];
        let mut blob = Vec::new();
        blob.extend_from_slice(&[0x00, 0x12, 0x34, 0x56]);
        blob.extend_from_slice(small);
        blob.extend_from_slice(&[0x78, 0x9A]);
        blob.extend_from_slice(large);
        blob.extend_from_slice(&[0x00, 0xFF, 0xD8]); // truncated trailing marker

        let picked = extract_largest_jpeg_from_blob(&blob).expect("should find largest jpeg");
        assert_eq!(picked, large);

        assert!(extract_largest_jpeg_from_blob(&[0x00, 0x01, 0x02, 0xFF, 0xD8, 0xFF]).is_none());
    }

    #[test]
    fn extract_largest_jpeg_from_blob_handles_embedded_exif_thumbnail() {
        // Outer JPEG with an APP1 segment containing an embedded thumbnail JPEG (FF D8 FF .. FF D9),
        // followed by SOS (FF DA) and the outer EOI (FF D9).
        let mut outer = vec![0xFF, 0xD8];
        let exif_payload = vec![
            0x45, 0x78, 0x69, 0x66, 0xFF, 0xD8, 0xFF, 0xE0, 0x01, 0x02, 0xFF, 0xD9,
        ];
        let seg_len = (exif_payload.len() + 2) as u16;
        outer.extend_from_slice(&[0xFF, 0xE1]);
        outer.extend_from_slice(&seg_len.to_be_bytes());
        outer.extend_from_slice(&exif_payload);
        // SOS segment + stuffed 0xFF 0x00 + EOI
        outer.extend_from_slice(&[0xFF, 0xDA, 0x00, 0x04, 0x01, 0x00, 0xFF, 0x00, 0x42, 0xFF, 0xD9]);

        let picked = extract_largest_jpeg_from_blob(&outer).expect("should find outer jpeg");
        assert_eq!(picked, outer.as_slice());
    }
}
