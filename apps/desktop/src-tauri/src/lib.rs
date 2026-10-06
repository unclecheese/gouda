mod keychain;
mod menu;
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

/// True when the quit should go ahead now; otherwise asks the renderer.
fn request_quit(app: &AppHandle) -> bool {
    if QUIT_CONFIRMED.load(Ordering::SeqCst) {
        return true;
    }
    let now = now_ms();
    let last = LAST_QUIT_REQUEST.swap(now, Ordering::SeqCst);
    if now.saturating_sub(last) < QUIT_AGAIN_MS {
        return true;
    }
    let _ = app.emit("quit-requested", ());
    false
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

fn find_on_path(binary: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|dir| dir.join(binary))
        .find(|candidate| candidate.is_file())
}

// Phase 1 runs the service from source with the developer's Node. Packaging bundles both later.
fn service_config(data_dir: PathBuf, data_key: String) -> ServiceConfig {
    let node = std::env::var("GOUDA_NODE").map(PathBuf::from).ok().or_else(|| find_on_path("node"))
        .unwrap_or_else(|| PathBuf::from("node"));
    let entry = std::env::var("GOUDA_SERVICE_ENTRY").map(PathBuf::from).unwrap_or_else(|_| {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../service/src/main.ts")
    });
    ServiceConfig { node, entry, data_dir, data_key }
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
        .on_menu_event(|app, event| menu::forward(app, event.id().as_ref()))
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
