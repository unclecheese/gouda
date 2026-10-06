mod keychain;
mod service;

use std::path::PathBuf;

use service::{Endpoint, ServiceConfig, Supervisor};
use tauri::{Manager, RunEvent};

#[tauri::command]
fn service_endpoint(supervisor: tauri::State<'_, Supervisor>) -> Option<Endpoint> {
    supervisor.endpoint()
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
        .invoke_handler(tauri::generate_handler![service_endpoint])
        .setup(|app| {
            let dir = data_dir();
            std::fs::create_dir_all(&dir)?;
            let key = keychain::data_key(&dir, !cfg!(debug_assertions));
            let supervisor = Supervisor::start(app.handle().clone(), service_config(dir, key));
            app.manage(supervisor);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Gouda");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            handle.state::<Supervisor>().stop();
        }
    });
}
