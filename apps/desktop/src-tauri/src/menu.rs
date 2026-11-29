use tauri::menu::{AboutMetadata, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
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
            &MenuItem::with_id(app, "home", "Home", true, Some("CmdOrCtrl+0"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "pull-request", "Pull Request", true, Some("CmdOrCtrl+Shift+R"))?,
            &MenuItem::with_id(app, "context", "Context", true, Some("CmdOrCtrl+Shift+X"))?,
            &MenuItem::with_id(app, "editor", "Editor", true, Some("CmdOrCtrl+Shift+E"))?,
            &MenuItem::with_id(app, "database", "Database", true, Some("CmdOrCtrl+Shift+J"))?,
            &MenuItem::with_id(app, "api", "API", true, Some("CmdOrCtrl+Shift+H"))?,
        ],
    )?;
    let minimize = PredefinedMenuItem::minimize(app, None)?;
    let maximize = PredefinedMenuItem::maximize(app, None)?;
    let fullscreen = PredefinedMenuItem::fullscreen(app, None)?;
    let separator = PredefinedMenuItem::separator(app)?;
    // ⌘1 to ⌘9 go to the project at that place in the projects rail, top to bottom.
    let projects = (1..=PROJECT_KEYS)
        .map(|place| MenuItem::with_id(app, format!("project-{place}"), format!("Project {place}"), true, Some(format!("CmdOrCtrl+{place}"))))
        .collect::<tauri::Result<Vec<_>>>()?;
    let mut window_items: Vec<&dyn IsMenuItem<R>> = vec![&minimize, &maximize, &fullscreen, &separator];
    window_items.extend(projects.iter().map(|item| item as &dyn IsMenuItem<R>));
    let window_menu = Submenu::with_items(app, "Window", true, &window_items)?;
    Menu::with_items(app, &[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu])
}

/// How many projects, from the top of the rail, have a ⌘ number.
const PROJECT_KEYS: u8 = 9;

pub fn forward<R: Runtime>(app: &AppHandle<R>, id: &str) {
    if forwarded(id) {
        let _ = app.emit("menu", id);
    }
}

/// Whether a menu item's id is one the renderer runs.
fn forwarded(id: &str) -> bool {
    matches!(id, "home" | "palette" | "settings" | "new-session" | "close-session" | "pull-request" | "context" | "editor" | "database" | "api" | "go-to-file" | "find-in-files")
        || id.strip_prefix("project-").and_then(|place| place.parse::<u8>().ok()).is_some_and(|place| (1..=PROJECT_KEYS).contains(&place))
}

#[cfg(test)]
mod tests {
    use super::forwarded;

    #[test]
    fn the_renderer_hears_its_shortcuts_and_each_project_number() {
        assert!(forwarded("palette"));
        assert!(forwarded("home"));
        assert!(forwarded("project-1"));
        assert!(forwarded("project-9"));
        assert!(!forwarded("project-0"));
        assert!(!forwarded("project-10"));
        assert!(!forwarded("project-x"));
        assert!(!forwarded("quit"));
    }
}
