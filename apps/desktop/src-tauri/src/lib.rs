mod keychain;
mod menu;
mod node;
mod service;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use service::{Endpoint, ServiceConfig, Supervisor};
use tauri::{AppHandle, Emitter, Manager, RunEvent, WindowEvent};

// Quitting is deferred to the renderer, which warns when sessions are mid-turn. A second quit within
// a few seconds goes through regardless, so a wedged renderer can't hold the app open.
static QUIT_CONFIRMED: AtomicBool = AtomicBool::new(false);
static LAST_QUIT_REQUEST: AtomicU64 = AtomicU64::new(0);
const QUIT_AGAIN_MS: u64 = 3000;

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Whether a quit request goes through without asking: the renderer already confirmed, or the last
/// request was moments ago.
fn quit_goes_ahead(confirmed: bool, last_ms: u64, now_ms: u64) -> bool {
    confirmed || now_ms.saturating_sub(last_ms) < QUIT_AGAIN_MS
}

/// True when the quit should go ahead now; otherwise asks the renderer.
fn request_quit(app: &AppHandle) -> bool {
    let now = now_ms();
    let last = LAST_QUIT_REQUEST.swap(now, Ordering::SeqCst);
    if quit_goes_ahead(QUIT_CONFIRMED.load(Ordering::SeqCst), last, now) {
        return true;
    }
    let _ = app.emit("quit-requested", ());
    false
}

/// Quits, once the renderer agrees when it needs asking.
fn quit(app: &AppHandle) {
    if request_quit(app) {
        app.exit(0);
    }
}

#[tauri::command]
fn confirm_quit(app: AppHandle) {
    QUIT_CONFIRMED.store(true, Ordering::SeqCst);
    app.exit(0);
}

#[tauri::command]
fn service_endpoint(supervisor: tauri::State<'_, Supervisor>) -> Result<Option<Endpoint>, String> {
    supervisor.endpoint()
}

#[tauri::command]
fn retry_service(supervisor: tauri::State<'_, Supervisor>) {
    supervisor.retry();
}

fn data_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("GOUDA_DATA_DIR") {
        return PathBuf::from(dir);
    }
    let home = std::env::var("HOME").expect("HOME is set");
    PathBuf::from(home).join("Library/Application Support/Gouda")
}

// Phase 1 runs the service from source with the developer's Node. Packaging bundles both later.
fn service_config(data_dir: PathBuf, data_key: String) -> ServiceConfig {
    let preferred_node = std::env::var("GOUDA_NODE").map(PathBuf::from).ok();
    let entry = std::env::var("GOUDA_SERVICE_ENTRY").map(PathBuf::from).unwrap_or_else(|_| {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../service/src/main.ts")
    });
    let watch = cfg!(debug_assertions) && std::env::var("GOUDA_SERVICE_WATCH").map_or(true, |v| v != "0");
    ServiceConfig { preferred_node, watch, entry, data_dir, data_key }
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .menu(|app| menu::build(app))
        .on_menu_event(|app, event| match event.id().as_ref() {
            "quit" => quit(app),
            id => menu::forward(app, id),
        })
        .invoke_handler(tauri::generate_handler![service_endpoint, retry_service, confirm_quit])
        .setup(|app| {
            let dir = data_dir();
            std::fs::create_dir_all(&dir)?;
            let key = keychain::data_key(&dir, !cfg!(debug_assertions));
            let supervisor = Supervisor::start(app.handle().clone(), service_config(dir, key));
            app.manage(supervisor);
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if !request_quit(window.app_handle()) {
                    api.prevent_close();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Gouda");

    app.run(|handle, event| match event {
        RunEvent::ExitRequested { api, code, .. } => {
            if code.is_none() && !request_quit(handle) {
                api.prevent_exit();
            }
        }
        RunEvent::Exit => handle.state::<Supervisor>().stop(),
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_first_quit_request_asks() {
        assert!(!quit_goes_ahead(false, 0, 1_700_000_000_000));
    }

    #[test]
    fn a_second_request_within_a_few_seconds_goes_ahead() {
        let first = 1_700_000_000_000;
        assert!(quit_goes_ahead(false, first, first + QUIT_AGAIN_MS - 1));
        assert!(!quit_goes_ahead(false, first, first + QUIT_AGAIN_MS));
    }

    #[test]
    fn a_confirmed_quit_goes_ahead() {
        assert!(quit_goes_ahead(true, 0, 1_700_000_000_000));
    }

    #[test]
    fn a_clock_that_steps_back_counts_as_moments_ago() {
        assert!(quit_goes_ahead(false, 1_700_000_000_000, 1_699_999_999_000));
    }
}
