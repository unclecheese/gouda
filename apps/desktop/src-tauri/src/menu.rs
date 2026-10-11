use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Runtime};

/// The macOS menu bar. It replaces Tauri's default, whose Close Window item would take ⌘W from the
/// session tabs. Custom items reach the renderer as a `menu` event carrying the item id. Quit is custom
/// too, since the predefined one terminates without asking the renderer.
pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let app_menu = Submenu::with_items(
        app,
        "Gouda",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("About Gouda"), Some(AboutMetadata::default()))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "settings", "Settings…", true, Some("CmdOrCtrl+,"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "quit", "Quit Gouda", true, Some("CmdOrCtrl+Q"))?,
        ],
    )?;
    let file_menu = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &MenuItem::with_id(app, "new-session", "New Session", true, Some("CmdOrCtrl+T"))?,
            &MenuItem::with_id(app, "close-session", "Close Session", true, Some("CmdOrCtrl+W"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "go-to-file", "Go to File…", true, Some("CmdOrCtrl+P"))?,
        ],
    )?;
    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "find-in-files", "Find in Files…", true, Some("CmdOrCtrl+Shift+F"))?,
        ],
    )?;
    let view_menu = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &MenuItem::with_id(app, "palette", "Command Palette…", true, Some("CmdOrCtrl+K"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "pull-request", "Pull Request", true, Some("CmdOrCtrl+Shift+R"))?,
            &MenuItem::with_id(app, "notes", "Notes", true, Some("CmdOrCtrl+Shift+D"))?,
            &MenuItem::with_id(app, "context", "Context", true, Some("CmdOrCtrl+Shift+X"))?,
            &MenuItem::with_id(app, "editor", "Editor", true, Some("CmdOrCtrl+Shift+E"))?,
            &MenuItem::with_id(app, "database", "Database", true, Some("CmdOrCtrl+Shift+J"))?,
        ],
    )?;
    let window_menu = Submenu::with_items(
        app,
        "Window",
        true,
        &[&PredefinedMenuItem::minimize(app, None)?, &PredefinedMenuItem::maximize(app, None)?, &PredefinedMenuItem::fullscreen(app, None)?],
    )?;
    Menu::with_items(app, &[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu])
}

pub fn forward<R: Runtime>(app: &AppHandle<R>, id: &str) {
    if matches!(id, "palette" | "settings" | "new-session" | "close-session" | "notes" | "pull-request" | "context" | "editor" | "database" | "go-to-file" | "find-in-files") {
        let _ = app.emit("menu", id);
    }
}
