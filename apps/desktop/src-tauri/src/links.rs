//! `gouda://` links, which macOS hands Gouda when one is opened elsewhere, such as from the GitHub extension. They wait
//! here until the renderer takes them, since one that launches Gouda arrives before the renderer is listening.

use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager, Url};

pub const SCHEME: &str = "gouda";
/// Emitted to the renderer when links are waiting.
pub const WAITING: &str = "links-waiting";

#[derive(Default)]
pub struct Links(Mutex<Vec<String>>);

/// The links among `urls` that are Gouda's.
fn ours<'a>(urls: impl IntoIterator<Item = &'a Url>) -> Vec<String> {
    urls.into_iter().filter(|url| url.scheme() == SCHEME).map(|url| url.to_string()).collect()
}

/// Keeps Gouda's links among `urls` for the renderer, brings the window forward and tells the renderer.
pub fn receive<'a>(app: &AppHandle, urls: impl IntoIterator<Item = &'a Url>) {
    let links = ours(urls);
    if links.is_empty() {
        return;
    }
    app.state::<Links>().0.lock().unwrap().extend(links);
    crate::show_main_window(app);
    let _ = app.emit_to("main", WAITING, ());
}

/// The links waiting, which are the renderer's from now on.
#[tauri::command]
pub fn take_links(links: tauri::State<'_, Links>) -> Vec<String> {
    std::mem::take(&mut *links.0.lock().unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_gouda_links_are_kept() {
        let urls = ["gouda://pull/acme/widgets/7", "https://github.com/acme/widgets/pull/7", "file:///tmp/notes.md"].map(|u| Url::parse(u).unwrap());
        assert_eq!(ours(&urls), vec!["gouda://pull/acme/widgets/7".to_string()]);
    }
}
