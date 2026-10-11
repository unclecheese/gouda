use std::sync::Mutex;

use serde::Deserialize;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{include_image, AppHandle, Emitter, Manager, Wry};

/// The ids of the menu items `on_menu_event` acts on.
pub const OPEN: &str = "tray-open";
pub const PAUSE: &str = "tray-pause";
pub const QUIT: &str = "tray-quit";

/// Whether no project, some or all have paused their triggers.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Paused {
    #[default]
    None,
    Some,
    All,
}

/// What the renderer pushes for the menu: the status line, the next schedule's line, and the pause state.
#[derive(Clone, Debug, Deserialize)]
pub struct TrayStatus {
    pub status: String,
    pub next: Option<String>,
    pub paused: Paused,
}

/// The menu items that change, and the pause state they last showed.
pub struct Tray {
    status: MenuItem<Wry>,
    next: MenuItem<Wry>,
    pause: CheckMenuItem<Wry>,
    paused: Mutex<Paused>,
}

/// The Pause schedules item's label, and whether it's ticked.
pub fn pause_item(paused: Paused) -> (&'static str, bool) {
    match paused {
        Paused::None => ("Pause schedules", false),
        Paused::Some => ("Pause schedules (some paused)", false),
        Paused::All => ("Pause schedules", true),
    }
}

/// Whether choosing Pause schedules pauses every project or lets them all back. Mixed pauses them all.
pub fn pause_target(paused: Paused) -> bool {
    paused != Paused::All
}

pub fn next_line(next: Option<&str>) -> &str {
    next.unwrap_or("Nothing scheduled")
}

/// The menu-bar icon and its menu. The renderer keeps its status current; the tray never calls the service.
pub fn build(app: &AppHandle) -> tauri::Result<()> {
    let (pause_label, paused) = pause_item(Paused::None);
    let status = MenuItem::with_id(app, "tray-status", "Nothing running", false, None::<&str>)?;
    let next = MenuItem::with_id(app, "tray-next", next_line(None), false, None::<&str>)?;
    let pause = CheckMenuItem::with_id(app, PAUSE, pause_label, true, paused, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &status,
            &next,
            &MenuItem::with_id(app, OPEN, "Open Gouda", true, None::<&str>)?,
            &pause,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, QUIT, "Quit Gouda", true, None::<&str>)?,
        ],
    )?;
    TrayIconBuilder::with_id("main")
        .icon(include_image!("icons/tray.png"))
        .icon_as_template(true)
        .tooltip("Gouda")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .build(app)?;
    app.manage(Tray { status, next, pause, paused: Mutex::new(Paused::None) });
    Ok(())
}

/// Whether the menu-bar icon is up, without which a hidden Gouda would be out of reach.
pub fn shown(app: &AppHandle) -> bool {
    app.try_state::<Tray>().is_some()
}

pub fn update(app: &AppHandle, status: &TrayStatus) {
    let Some(tray) = app.try_state::<Tray>() else { return };
    let (label, checked) = pause_item(status.paused);
    let _ = tray.status.set_text(&status.status);
    let _ = tray.next.set_text(next_line(status.next.as_deref()));
    let _ = tray.pause.set_text(label);
    let _ = tray.pause.set_checked(checked);
    *tray.paused.lock().unwrap() = status.paused;
}

/// Asks the renderer to pause or let back every project. The item ticks itself when chosen, so it's put back
/// until the renderer pushes the state that results.
pub fn toggle_pause(app: &AppHandle) {
    let Some(tray) = app.try_state::<Tray>() else { return };
    let paused = *tray.paused.lock().unwrap();
    let _ = tray.pause.set_checked(pause_item(paused).1);
    let _ = app.emit("tray-pause", pause_target(paused));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pause_schedules_is_ticked_only_when_every_project_is_paused() {
        assert_eq!(pause_item(Paused::None), ("Pause schedules", false));
        assert_eq!(pause_item(Paused::Some), ("Pause schedules (some paused)", false));
        assert_eq!(pause_item(Paused::All), ("Pause schedules", true));
    }

    #[test]
    fn choosing_pause_schedules_pauses_all_unless_all_are_paused() {
        assert!(pause_target(Paused::None));
        assert!(pause_target(Paused::Some));
        assert!(!pause_target(Paused::All));
    }

    #[test]
    fn the_next_line_says_when_nothing_is_scheduled() {
        assert_eq!(next_line(None), "Nothing scheduled");
        assert_eq!(next_line(Some("Next: Nightly at 09:00")), "Next: Nightly at 09:00");
    }

    #[test]
    fn the_pushed_status_reads_from_the_renderer_s_json() {
        let status: TrayStatus = serde_json::from_str(r#"{"status":"1 run working","next":null,"paused":"some"}"#).unwrap();
        assert_eq!((status.status.as_str(), status.next, status.paused), ("1 run working", None, Paused::Some));
    }
}
