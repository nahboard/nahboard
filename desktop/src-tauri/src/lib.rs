use serde::Serialize;
use std::sync::OnceLock;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager,
};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_updater::UpdaterExt;

static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

#[cfg(target_os = "macos")]
mod macos_apns {
    use super::APP_HANDLE;
    use std::ffi::{CStr, CString};
    use std::os::raw::c_char;
    use tauri::{Emitter, Manager};

    type BoardsStrCallback = extern "C" fn(*const c_char);

    extern "C" {
        fn boards_macos_register_apns(
            token_cb: BoardsStrCallback,
            error_cb: BoardsStrCallback,
            tap_cb: BoardsStrCallback,
        );
        fn boards_macos_set_dock_badge(label: *const c_char);
    }

    extern "C" fn on_token(ptr: *const c_char) {
        if ptr.is_null() {
            return;
        }
        if let Ok(token) = unsafe { CStr::from_ptr(ptr) }.to_str() {
            if let Some(app) = APP_HANDLE.get() {
                let _ = app.emit("boards://apns-token", token.to_string());
            }
        }
    }

    extern "C" fn on_error(ptr: *const c_char) {
        if ptr.is_null() {
            return;
        }
        if let Ok(err) = unsafe { CStr::from_ptr(ptr) }.to_str() {
            if let Some(app) = APP_HANDLE.get() {
                let _ = app.emit("boards://apns-error", err.to_string());
            }
        }
    }

    extern "C" fn on_tap(ptr: *const c_char) {
        let ping_id = if ptr.is_null() {
            String::new()
        } else {
            unsafe { CStr::from_ptr(ptr) }
                .to_str()
                .unwrap_or("")
                .to_string()
        };
        if let Some(app) = APP_HANDLE.get() {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
            let _ = app.emit("boards://apns-tap", ping_id);
        }
    }

    pub fn register() {
        unsafe {
            boards_macos_register_apns(on_token, on_error, on_tap);
        }
    }

    pub fn set_dock_badge(label: &str) {
        if let Ok(cstr) = CString::new(label) {
            unsafe {
                boards_macos_set_dock_badge(cstr.as_ptr());
            }
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopInfo {
    platform: String,
    version: String,
    bundle_id: String,
    apns_environment: String,
    device_name: String,
    updater_configured: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateStatus {
    configured: bool,
    available: bool,
    current_version: String,
    version: Option<String>,
    notes: Option<String>,
}

fn updater_bearer_token() -> Option<String> {
    if let Ok(runtime) = std::env::var("BOARDS_UPDATER_TOKEN") {
        let trimmed = runtime.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    option_env!("BOARDS_UPDATER_TOKEN")
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(String::from)
}

fn apns_environment() -> &'static str {
    if let Some(env_val) = option_env!("BOARDS_APNS_ENV") {
        if env_val.trim().eq_ignore_ascii_case("sandbox") {
            return "sandbox";
        }
        if env_val.trim().eq_ignore_ascii_case("production") {
            return "production";
        }
    }
    if cfg!(debug_assertions) {
        "sandbox"
    } else {
        "production"
    }
}

fn machine_name() -> String {
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Mac".to_string())
}

#[tauri::command]
fn get_desktop_info(app: AppHandle) -> DesktopInfo {
    let pkg = app.package_info();
    DesktopInfo {
        platform: std::env::consts::OS.to_string(),
        version: pkg.version.to_string(),
        bundle_id: app.config().identifier.clone(),
        apns_environment: apns_environment().to_string(),
        device_name: machine_name(),
        updater_configured: updater_bearer_token().is_some(),
    }
}

#[tauri::command]
fn register_macos_apns() -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        macos_apns::register();
        Ok(apns_environment().to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("Native APNs is only available on macOS".to_string())
    }
}

#[tauri::command]
fn set_tray_badge(app: AppHandle, count: u32) {
    let label = if count > 0 {
        count.to_string()
    } else {
        String::new()
    };
    if let Some(tray) = app.tray_by_id("boards-tray") {
        let _ = tray.set_title(if count > 0 {
            Some(format!(" {}", label))
        } else {
            None
        });
    }
    #[cfg(target_os = "macos")]
    {
        macos_apns::set_dock_badge(&label);
    }
}

#[tauri::command]
fn send_local_notification(app: AppHandle, title: String, body: String) -> Result<(), String> {
    app.notification()
        .builder()
        .title(&title)
        .body(&body)
        .show()
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn check_for_updates(app: AppHandle) -> Result<UpdateStatus, String> {
    let current_version = app.package_info().version.to_string();
    let Some(token) = updater_bearer_token() else {
        return Ok(UpdateStatus {
            configured: false,
            available: false,
            current_version,
            version: None,
            notes: None,
        });
    };

    let updater = app
        .updater_builder()
        .header("Authorization", format!("Bearer {}", token))
        .map_err(|e| e.to_string())?
        .build()
        .map_err(|e| e.to_string())?;

    match updater.check().await.map_err(|e| e.to_string())? {
        Some(update) => Ok(UpdateStatus {
            configured: true,
            available: true,
            current_version,
            version: Some(update.version.clone()),
            notes: update.body.clone(),
        }),
        None => Ok(UpdateStatus {
            configured: true,
            available: false,
            current_version,
            version: None,
            notes: None,
        }),
    }
}

#[tauri::command]
async fn install_update(app: AppHandle) -> Result<bool, String> {
    let token = updater_bearer_token()
        .ok_or_else(|| "Updater token not embedded in this build".to_string())?;

    let updater = app
        .updater_builder()
        .header("Authorization", format!("Bearer {}", token))
        .map_err(|e| e.to_string())?
        .build()
        .map_err(|e| e.to_string())?;

    if let Some(update) = updater.check().await.map_err(|e| e.to_string())? {
        update
            .download_and_install(|_, _| {}, || {})
            .await
            .map_err(|e| e.to_string())?;
        app.restart();
    }
    Ok(false)
}

fn focus_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            get_desktop_info,
            register_macos_apns,
            set_tray_badge,
            send_local_notification,
            check_for_updates,
            install_update,
        ])
        .setup(|app| {
            let _ = APP_HANDLE.set(app.handle().clone());

            let open_item = MenuItem::with_id(app, "open", "Open Nahboard", true, None::<&str>)?;
            let update_item =
                MenuItem::with_id(app, "check-updates", "Check for Updates…", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit Nahboard", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_item, &update_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("boards-tray")
                .menu(&menu)
                .tooltip("Nahboard — Blocker Pager")
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => focus_main_window(app),
                    "check-updates" => {
                        focus_main_window(app);
                        let _ = app.emit("boards://menu-check-updates", ());
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        focus_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            let _ = tray_builder.build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // Keep Boards alive in the macOS menu bar when closing the main window so pings still alert.
            #[cfg(target_os = "macos")]
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running Boards desktop app");
}
