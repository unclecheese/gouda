mod keychain;
mod links;
mod menu;
mod node;
mod notifications;
mod preview;
mod service;
mod tray;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use preview::Previews;
use service::{Endpoint, ServiceConfig, Supervisor};
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Emitter, Manager, RunEvent, Window, WindowEvent, Wry};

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

#[derive(Debug, PartialEq, Eq)]
enum CloseAction {
    Close,
    Hide,
    AskToQuit,
}

/// What closing the window does. It hides Gouda to the menu bar, so sessions, runs and schedules carry on.
/// Without a menu-bar icon a hidden Gouda would be out of reach, so closing asks to quit as ⌘Q does.
fn close_action(quit_confirmed: bool, tray_shown: bool) -> CloseAction {
    if quit_confirmed {
        CloseAction::Close
    } else if tray_shown {
        CloseAction::Hide
    } else {
        CloseAction::AskToQuit
    }
}

/// The argument the login item starts Gouda with.
const HIDDEN_ARG: &str = "--hidden";

/// Whether a launch with `args` stays in the menu bar rather than showing the window. Without a menu-bar icon a
/// hidden Gouda would be out of reach, so it shows anyway.
fn starts_hidden<S: AsRef<str>>(args: &[S], tray_shown: bool) -> bool {
    tray_shown && args.iter().any(|arg| arg.as_ref() == HIDDEN_ARG)
}

/// Takes Gouda out of the Dock and the app switcher, leaving it in the menu bar.
fn leave_dock(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
}

/// Hides the window and takes Gouda out of the Dock and the app switcher.
fn hide_window(window: &Window) {
    let _ = window.hide();
    leave_dock(window.app_handle());
}

/// Brings the window back, and Gouda back to the Dock.
pub(crate) fn show_main_window(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    if let Some(window) = app.get_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[tauri::command]
fn show_window(app: AppHandle) {
    show_main_window(&app);
}

#[tauri::command]
fn set_tray_status(app: AppHandle, status: tray::TrayStatus) {
    tray::update(&app, &status);
}

/// Shows a banner for a session. A click on it brings Gouda forward and says which session.
#[tauri::command]
fn show_notification(app: AppHandle, title: String, body: String, tag: String) -> bool {
    notifications::show(app, title, body, tag)
}

#[tauri::command]
fn set_badge(app: AppHandle, count: Option<i64>) {
    notifications::set_badge(&app, count);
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
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if !starts_hidden(&args, tray::shown(app)) {
                show_main_window(app);
            }
        }))
        .plugin(tauri_plugin_autostart::Builder::new().args([HIDDEN_ARG]).build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .menu(|app| menu::build(app))
        .on_menu_event(|app, event| match event.id().as_ref() {
            "quit" | tray::QUIT => quit(app),
            tray::OPEN => show_main_window(app),
            tray::PAUSE => tray::toggle_pause(app),
            id => menu::forward(app, id),
        })
        .manage(Previews::<Wry>::default())
        .manage(links::Links::default())
        // A reload takes the renderer's panes away until it draws them again, so the previews over them hide.
        .on_page_load(|webview, payload| {
            if webview.label() == "main" && payload.event() == PageLoadEvent::Started {
                webview.app_handle().state::<Previews<Wry>>().hide_all();
            }
        })
        .invoke_handler(tauri::generate_handler![
            service_endpoint,
            retry_service,
            confirm_quit,
            show_window,
            set_tray_status,
            show_notification,
            set_badge,
            links::take_links,
            preview::preview_open,
            preview::preview_bounds,
            preview::preview_show,
            preview::preview_hide,
            preview::preview_load,
            preview::preview_command,
            preview::preview_close
        ])
        .setup(|app| {
            let dir = data_dir();
            std::fs::create_dir_all(&dir)?;
            let key = keychain::data_key(&dir, !cfg!(debug_assertions));
            let supervisor = Supervisor::start(app.handle().clone(), service_config(dir, key));
            app.manage(supervisor);
            if let Err(error) = tray::build(app.handle()) {
                eprintln!("gouda: no menu-bar icon: {error}");
            }
            let args: Vec<String> = std::env::args().collect();
            if starts_hidden(&args, tray::shown(app.handle())) {
                leave_dock(app.handle());
            } else {
                show_main_window(app.handle());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                match close_action(QUIT_CONFIRMED.load(Ordering::SeqCst), tray::shown(app)) {
                    CloseAction::Close => {}
                    CloseAction::Hide => {
                        api.prevent_close();
                        hide_window(window);
                    }
                    CloseAction::AskToQuit => {
                        if !request_quit(app) {
                            api.prevent_close();
                        }
                    }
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
        RunEvent::Exit => {
            handle.state::<Previews<Wry>>().dispose();
            handle.state::<Supervisor>().stop();
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show_main_window(handle),
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => links::receive(handle, &urls),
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

    #[test]
    fn closing_the_window_hides_gouda_to_the_menu_bar() {
        assert_eq!(close_action(false, true), CloseAction::Hide);
    }

    #[test]
    fn closing_without_a_menu_bar_icon_asks_to_quit() {
        assert_eq!(close_action(false, false), CloseAction::AskToQuit);
    }

    #[test]
    fn the_login_item_starts_gouda_hidden_in_the_menu_bar() {
        assert!(starts_hidden(&["/Applications/Gouda.app/Contents/MacOS/gouda-desktop", "--hidden"], true));
    }

    #[test]
    fn an_ordinary_launch_shows_the_window() {
        assert!(!starts_hidden(&["/Applications/Gouda.app/Contents/MacOS/gouda-desktop"], true));
        assert!(!starts_hidden::<&str>(&[], true));
    }

    #[test]
    fn a_hidden_launch_without_a_menu_bar_icon_shows_the_window() {
        assert!(!starts_hidden(&["gouda-desktop", "--hidden"], false));
    }

    #[test]
    fn closing_once_a_quit_is_confirmed_closes() {
        assert_eq!(close_action(true, true), CloseAction::Close);
        assert_eq!(close_action(true, false), CloseAction::Close);
    }
}
