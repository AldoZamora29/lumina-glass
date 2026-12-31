use crate::app_state::AppState;
use crate::system::ai_agents::{focus_agent_hwnd, AiAgentActivityDto};
use crate::system::media_sessions::MediaSessionInfoDto;
use crate::system::media_smtc::MediaState;
use crate::system::usb_devices::{eject_removable_drive, open_usb_drive_folder, UsbDriveDto};
use crate::system::virtual_desktops::VirtualDesktopStateDto;
use tauri::State;

#[tauri::command]
pub fn get_usb_drives(state: State<'_, AppState>) -> Vec<UsbDriveDto> {
    state.usb_devices.list_drives()
}

#[tauri::command]
pub fn open_usb_drive(letter: String) -> Result<(), String> {
    open_usb_drive_folder(&letter)
}

#[tauri::command]
pub async fn eject_usb_drive(letter: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || eject_removable_drive(&letter))
        .await
        .map_err(|e| format!("USB eject task failed: {e}"))?
}

#[tauri::command]
pub fn get_media_sessions(state: State<'_, AppState>) -> Vec<MediaSessionInfoDto> {
    state.media.get_sessions()
}

#[tauri::command]
pub fn select_media_session(
    aumid: Option<String>,
    state: State<'_, AppState>,
) -> Result<MediaState, String> {
    state.media.select_session(aumid)
}

#[tauri::command]
pub fn get_virtual_desktop_state(state: State<'_, AppState>) -> VirtualDesktopStateDto {
    state.virtual_desktops.get_state()
}

#[tauri::command]
pub async fn switch_virtual_desktop(
    delta: i32,
    state: State<'_, AppState>,
) -> Result<VirtualDesktopStateDto, String> {
    let ctrl = std::sync::Arc::clone(&state.virtual_desktops);
    tauri::async_runtime::spawn_blocking(move || ctrl.switch_by_delta(delta))
        .await
        .map_err(|e| format!("Virtual desktop switch task failed: {e}"))?
}

#[tauri::command]
pub fn get_ai_agent_activity(state: State<'_, AppState>) -> AiAgentActivityDto {
    state.ai_agents.current()
}

#[tauri::command]
pub fn focus_ai_agent_window(hwnd: isize) -> bool {
    focus_agent_hwnd(hwnd)
}
