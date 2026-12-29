#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use windows::core::w;
use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE};
use windows::Win32::System::Threading::CreateMutexW;

struct SingleInstanceGuard(HANDLE);

impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

fn main() {
    if std::env::args().any(|a| a == "--smoke-test") {
        match lumina_glass_lib::run_smoke_test() {
            Ok(json) => {
                println!("{json}");
                std::process::exit(0);
            }
            Err(err) => {
                eprintln!("SMOKE_TEST_FAILED: {err}");
                std::process::exit(1);
            }
        }
    }

    let _single_instance = unsafe {
        match CreateMutexW(None, false, w!("Local\\LuminaGlassSingleInstance")) {
            Ok(handle) => {
                if GetLastError() == ERROR_ALREADY_EXISTS {
                    let _ = CloseHandle(handle);
                    std::process::exit(0);
                }
                Some(SingleInstanceGuard(handle))
            }
            Err(_) => None,
        }
    };

    std::env::set_var("WEBVIEW2_DEFAULT_BACKGROUND_COLOR", "00000000");

    lumina_glass_lib::run();
}
