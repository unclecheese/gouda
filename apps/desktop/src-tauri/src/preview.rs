// Adapted from acorn's host-owned webviews (apps/desktop/src-tauri/src/{webviews,webview_target}.rs @ 4311a678e),
// cut down to the preview pane: one private child webview per worktree, drawn over the rectangle the renderer gives it.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Runtime, Url, Webview, WebviewUrl};

/// What the renderer hears whenever a preview's address, loading or history changes.
pub const STATE_EVENT: &str = "preview-state";

/// A renderer bug that opens previews in a loop costs a refused call, not every webview the OS will give.
const MAX_PREVIEWS: usize = 16;

/// Whether a preview may load `url`: http or https with a host, and no credentials in the authority, which is how a
/// URL says one host and reaches another. Gouda's own pages are refused, since Tauri trusts them with its commands.
pub fn allowed(url: &str, app_url: Option<&Url>) -> bool {
    let Ok(parsed) = Url::parse(url) else { return false };
    if !parsed.username().is_empty() || parsed.password().is_some() || !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = parsed.host_str() else { return false };
    let own = app_url.is_some_and(|app| app.origin() == parsed.origin());
    !own && !host.eq_ignore_ascii_case("tauri.localhost")
}

/// A worktree id: the only key the renderer may name a preview by.
fn valid_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= 64 && key.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
}

/// Where a preview has been, so back and forward are offered honestly. wry has no history API. `on_navigation` sees
/// every navigation, the page's own too, and `traversing` marks the ones asked for here, so they move the cursor
/// instead of cutting off what's ahead.
#[derive(Default)]
struct Nav {
    entries: Vec<String>,
    index: usize,
    traversing: bool,
    loading: bool,
}

impl Nav {
    fn visited(&mut self, url: &str) {
        if self.traversing {
            self.traversing = false;
            return;
        }
        if self.entries.get(self.index).is_some_and(|current| current == url) {
            return;
        }
        if !self.entries.is_empty() {
            self.entries.truncate(self.index + 1);
        }
        self.entries.push(url.to_string());
        self.index = self.entries.len() - 1;
    }

    fn can_go_back(&self) -> bool {
        self.index > 0
    }

    fn can_go_forward(&self) -> bool {
        self.index + 1 < self.entries.len()
    }

    fn url(&self) -> String {
        self.entries.get(self.index).cloned().unwrap_or_default()
    }
}

struct Record<R: Runtime> {
    webview: Webview<R>,
    nav: Arc<Mutex<Nav>>,
    /// The address the pane last opened it at. Opening it there again keeps wherever it has browsed to since.
    home: Url,
}

pub struct Previews<R: Runtime> {
    /// Keeps opening and closing one at a time, without holding `records` across native webview calls.
    operations: Mutex<()>,
    records: Mutex<HashMap<String, Record<R>>>,
}

impl<R: Runtime> Default for Previews<R> {
    fn default() -> Self {
        Self { operations: Mutex::new(()), records: Mutex::new(HashMap::new()) }
    }
}

impl<R: Runtime> Previews<R> {
    /// Closes every preview, so none outlives the window it's drawn over.
    pub fn dispose(&self) {
        let _operation = self.operations.lock().unwrap();
        for (_, record) in self.records.lock().unwrap().drain() {
            let _ = record.webview.close();
        }
    }

    /// Hides every preview, as when the renderer reloads and its panes are gone until it draws them again.
    pub fn hide_all(&self) {
        for record in self.records.lock().unwrap().values() {
            let _ = record.webview.hide();
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StateEvent {
    key: String,
    url: String,
    loading: bool,
    can_go_back: bool,
    can_go_forward: bool,
}

fn emit_state<R: Runtime>(app: &AppHandle<R>, key: &str, nav: &Nav) {
    let state = StateEvent { key: key.to_string(), url: nav.url(), loading: nav.loading, can_go_back: nav.can_go_back(), can_go_forward: nav.can_go_forward() };
    let _ = app.emit_to("main", STATE_EVENT, state);
}

/// Gouda's own address, which a preview never loads: the dev server in development.
fn app_url<R: Runtime>(app: &AppHandle<R>) -> Option<Url> {
    app.config().build.dev_url.clone()
}

/// The pane's rectangle in CSS pixels, and the size of the viewport they're measured in.
#[derive(Deserialize)]
pub struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Deserialize)]
pub struct Viewport {
    width: f64,
    height: f64,
}

/// Opens the worktree's preview at `url`, hidden until shown. A preview already open stays where it has browsed to
/// unless `url` is a new address for it. False when the address isn't allowed or the preview can't be made.
#[tauri::command]
pub fn preview_open<R: Runtime>(app: AppHandle<R>, key: String, url: String) -> bool {
    if !valid_key(&key) || !allowed(&url, app_url(&app).as_ref()) {
        return false;
    }
    let Ok(home) = Url::parse(&url) else { return false };
    let state = app.state::<Previews<R>>();
    let _operation = state.operations.lock().unwrap();
    {
        let mut records = state.records.lock().unwrap();
        if let Some(record) = records.get_mut(&key) {
            if record.home != home {
                if record.webview.navigate(home.clone()).is_err() {
                    return false;
                }
                record.home = home;
            }
            emit_state(&app, &key, &record.nav.lock().unwrap());
            return true;
        }
        if records.len() >= MAX_PREVIEWS {
            eprintln!("gouda: refusing a preview, {MAX_PREVIEWS} are already open");
            return false;
        }
    }
    let Some(record) = create(&app, &key, home) else { return false };
    emit_state(&app, &key, &record.nav.lock().unwrap());
    state.records.lock().unwrap().insert(key, record);
    true
}

fn create<R: Runtime>(app: &AppHandle<R>, key: &str, home: Url) -> Option<Record<R>> {
    let window = app.get_window("main")?;
    let nav = Arc::new(Mutex::new(Nav::default()));
    let own = app_url(app);
    let (guard_nav, guard_app, guard_key) = (nav.clone(), app.clone(), key.to_string());
    let (load_nav, load_app, load_key, load_own) = (nav.clone(), app.clone(), key.to_string(), own.clone());

    let builder = WebviewBuilder::<R>::new(format!("preview-{key}"), WebviewUrl::External(Url::parse("about:blank").ok()?))
        // Private to this preview: nothing it stores outlives it, and no other preview sees it.
        .incognito(true)
        // Nothing drawn over Gouda may open a window. The page's `window.open` gets null.
        .on_new_window(|url, _features| {
            eprintln!("gouda: a preview's new window was refused: {url}");
            NewWindowResponse::Deny
        })
        .on_navigation(move |url| {
            let url = url.as_str();
            // The blank page the preview is made on, never history.
            if url == "about:blank" {
                return true;
            }
            if !allowed(url, own.as_ref()) {
                eprintln!("gouda: a preview's navigation was refused: {url}");
                return false;
            }
            let mut nav = guard_nav.lock().unwrap();
            nav.visited(url);
            emit_state(&guard_app, &guard_key, &nav);
            true
        })
        .on_page_load(move |_webview, payload| {
            if payload.url().as_str() == "about:blank" || !allowed(payload.url().as_str(), load_own.as_ref()) {
                return;
            }
            let mut nav = load_nav.lock().unwrap();
            nav.loading = matches!(payload.event(), PageLoadEvent::Started);
            emit_state(&load_app, &load_key, &nav);
        });

    let webview = window
        .add_child(builder, LogicalPosition::new(0.0, 0.0), LogicalSize::new(1.0, 1.0))
        .inspect_err(|error| eprintln!("gouda: couldn't make a preview: {error}"))
        .ok()?;
    // Hidden until the renderer has placed it, so a 1×1 view in the corner never shows.
    let _ = webview.hide();
    if let Err(error) = webview.navigate(home.clone()) {
        eprintln!("gouda: couldn't open the preview: {error}");
        let _ = webview.close();
        return None;
    }
    Some(Record { webview, nav, home })
}

/// Places the preview over the pane, converting the renderer's CSS pixels to the window's points.
#[tauri::command]
pub fn preview_bounds<R: Runtime>(app: AppHandle<R>, key: String, rect: Rect, viewport: Viewport) {
    let finite = [rect.x, rect.y, rect.width, rect.height, viewport.width, viewport.height].iter().all(|v| v.is_finite());
    if !finite || viewport.width <= 0.0 || viewport.height <= 0.0 {
        return;
    }
    let Some(window) = app.get_window("main") else { return };
    let (Ok(size), Ok(scale)) = (window.inner_size(), window.scale_factor()) else { return };
    let sx = size.width as f64 / scale / viewport.width;
    let sy = size.height as f64 / scale / viewport.height;
    with_record(&app, &key, |record| {
        let _ = record.webview.set_bounds(tauri::Rect {
            position: LogicalPosition::new(rect.x * sx, rect.y * sy).into(),
            size: LogicalSize::new(rect.width.max(0.0) * sx, rect.height.max(0.0) * sy).into(),
        });
    });
}

/// Shows the worktree's preview, and hides every other: one preview is on screen at a time.
#[tauri::command]
pub fn preview_show<R: Runtime>(app: AppHandle<R>, key: String) {
    let state = app.state::<Previews<R>>();
    let records = state.records.lock().unwrap();
    for (other, record) in records.iter() {
        if other != &key {
            let _ = record.webview.hide();
        }
    }
    if let Some(record) = records.get(&key) {
        let _ = record.webview.show();
    }
}

#[tauri::command]
pub fn preview_hide<R: Runtime>(app: AppHandle<R>, key: String) {
    with_record(&app, &key, |record| {
        let _ = record.webview.hide();
    });
}

/// Loads an address typed into the pane. False when it isn't allowed.
#[tauri::command]
pub fn preview_load<R: Runtime>(app: AppHandle<R>, key: String, url: String) -> bool {
    if !allowed(&url, app_url(&app).as_ref()) {
        return false;
    }
    let Ok(parsed) = Url::parse(&url) else { return false };
    let state = app.state::<Previews<R>>();
    let records = state.records.lock().unwrap();
    records.get(&key).is_some_and(|record| record.webview.navigate(parsed).is_ok())
}

/// Back, forward, reload or stop, and the developer tools in development builds.
#[tauri::command]
pub fn preview_command<R: Runtime>(app: AppHandle<R>, key: String, action: String) -> bool {
    let state = app.state::<Previews<R>>();
    let records = state.records.lock().unwrap();
    let Some(record) = records.get(&key) else { return false };
    let webview = &record.webview;
    match action.as_str() {
        // The page is asked to go back or forward, and the cursor moves to match. `traversing` stops the
        // navigation that follows from cutting off the history ahead.
        "back" | "forward" => {
            let mut nav = record.nav.lock().unwrap();
            let forward = action == "forward";
            if (forward && !nav.can_go_forward()) || (!forward && !nav.can_go_back()) {
                return false;
            }
            nav.traversing = true;
            nav.index = if forward { nav.index + 1 } else { nav.index - 1 };
            let _ = webview.eval(if forward { "history.forward()" } else { "history.back()" });
            emit_state(&app, &key, &nav);
            true
        }
        "reload" => webview.reload().is_ok(),
        "stop" => webview.eval("window.stop()").is_ok(),
        #[cfg(debug_assertions)]
        "devtools" => {
            if webview.is_devtools_open() {
                webview.close_devtools();
            } else {
                webview.open_devtools();
            }
            true
        }
        _ => false,
    }
}

/// Closes the worktree's preview, and with it everything it stored.
#[tauri::command]
pub fn preview_close<R: Runtime>(app: AppHandle<R>, key: String) {
    let state = app.state::<Previews<R>>();
    let _operation = state.operations.lock().unwrap();
    let record = state.records.lock().unwrap().remove(&key);
    if let Some(record) = record {
        let _ = record.webview.close();
    }
}

fn with_record<R: Runtime>(app: &AppHandle<R>, key: &str, action: impl FnOnce(&Record<R>)) {
    let state = app.state::<Previews<R>>();
    let records = state.records.lock().unwrap();
    if let Some(record) = records.get(key) {
        action(record);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_preview_loads_http_or_https_with_a_host_and_no_credentials() {
        assert!(allowed("http://localhost:5173/", None));
        assert!(allowed("http://127.0.0.1:3000/path?q=1", None));
        assert!(allowed("https://example.com/", None));
        assert!(!allowed("file:///etc/passwd", None));
        assert!(!allowed("tauri://localhost/", None));
        assert!(!allowed("javascript:alert(1)", None));
        assert!(!allowed("https://user:pass@example.com/", None));
        assert!(!allowed("https://user@example.com/", None));
        assert!(!allowed("not a url", None));
    }

    #[test]
    fn a_preview_never_loads_gouda_itself() {
        let dev = Url::parse("http://localhost:5199").unwrap();
        assert!(!allowed("http://localhost:5199/", Some(&dev)));
        assert!(!allowed("http://localhost:5199/index.html#x", Some(&dev)));
        assert!(allowed("http://localhost:5173/", Some(&dev)));
        assert!(allowed("https://localhost:5199/", Some(&dev)));
        assert!(!allowed("https://tauri.localhost/", None));
        assert!(!allowed("http://TAURI.localhost/", None));
    }

    #[test]
    fn only_a_worktree_id_names_a_preview() {
        assert!(valid_key("0b6f3c1e-2a4d-4c5e-9f00-123456789abc"));
        assert!(!valid_key(""));
        assert!(!valid_key("../main"));
        assert!(!valid_key("main window"));
        assert!(!valid_key(&"a".repeat(65)));
    }

    #[test]
    fn history_moves_forward_and_a_new_page_cuts_off_what_was_ahead() {
        let mut nav = Nav::default();
        assert!(!nav.can_go_back() && !nav.can_go_forward());
        nav.visited("http://localhost:3000/");
        nav.visited("http://localhost:3000/");
        nav.visited("http://localhost:3000/a");
        nav.visited("http://localhost:3000/b");
        assert_eq!((nav.url().as_str(), nav.can_go_back(), nav.can_go_forward()), ("http://localhost:3000/b", true, false));
        nav.traversing = true;
        nav.index -= 1;
        nav.visited("http://localhost:3000/a");
        assert_eq!((nav.url().as_str(), nav.can_go_forward()), ("http://localhost:3000/a", true));
        nav.visited("http://localhost:3000/c");
        assert_eq!(nav.entries, ["http://localhost:3000/", "http://localhost:3000/a", "http://localhost:3000/c"]);
        assert!(!nav.can_go_forward());
    }
}
